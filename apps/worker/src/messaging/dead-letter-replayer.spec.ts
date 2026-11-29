import { type Message } from 'amqplib';
import { describe, expect, it } from 'vitest';
import {
  ImportReplayRepository,
  type ReplayReadiness,
} from '../imports/ports/import-replay.repository';
import { DeadLetterReplayer, type ReplayChannel } from './dead-letter-replayer';
import { RETRY_COUNT_HEADER } from './import-message.router';
import { buildImportQueueTopology } from './import-queue-topology';

const topology = buildImportQueueTopology('imports', [5_000]);

function deadLetter(importId: string | null, reason = 'API PTAX indisponível'): Message {
  const data = importId
    ? { importId, storageKey: `${importId}.csv`, requestedAt: '2024-03-15T10:00:00.000Z' }
    : { importId: 'lixo' };
  return {
    content: Buffer.from(JSON.stringify({ pattern: 'import.requested', data })),
    fields: {},
    properties: {
      contentType: undefined,
      headers: { [RETRY_COUNT_HEADER]: 3, 'x-dead-letter-reason': reason, 'x-origem': 'mantido' },
    },
  } as unknown as Message;
}

/** Fila em memória com a semântica do RabbitMQ: get sem ack "segura" a mensagem; nack devolve. */
class FakeChannel {
  queue: Message[];
  readonly held = new Set<Message>();
  readonly published: { queue: string; data: unknown; headers: Record<string, unknown> }[] = [];

  constructor(messages: Message[]) {
    this.queue = [...messages];
  }
  async checkQueue() {
    return { queue: 'imports.dlq', messageCount: this.queue.length, consumerCount: 0 };
  }
  async get() {
    const message = this.queue.shift();
    if (!message) return false as const;
    this.held.add(message);
    return message;
  }
  sendToQueue(
    queue: string,
    content: Buffer,
    options: { headers: Record<string, unknown> },
  ): boolean {
    this.published.push({
      queue,
      data: JSON.parse(content.toString()).data,
      headers: options.headers,
    });
    return true;
  }
  async waitForConfirms(): Promise<void> {}
  ack(message: Message): void {
    this.held.delete(message);
  }
  nack(message: Message): void {
    this.held.delete(message);
    this.queue.push(message);
  }
}

class FakeImports extends ImportReplayRepository {
  readonly prepared: string[] = [];
  constructor(private readonly readiness: Record<string, ReplayReadiness> = {}) {
    super();
  }
  async prepareForReplay(importId: string): Promise<ReplayReadiness> {
    this.prepared.push(importId);
    return this.readiness[importId] ?? 'ready';
  }
}

const A = '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f';
const B = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';

function setup(messages: Message[], readiness: Record<string, ReplayReadiness> = {}) {
  const channel = new FakeChannel(messages);
  const imports = new FakeImports(readiness);
  const replayer = new DeadLetterReplayer(channel as unknown as ReplayChannel, imports, topology);
  return { channel, imports, replayer };
}

describe('DeadLetterReplayer', () => {
  it('prepara a importação, republica sem os headers de falha e tira da DLQ', async () => {
    const { channel, imports, replayer } = setup([deadLetter(A)]);

    const report = await replayer.replay({ dryRun: false });

    expect(report).toEqual([
      { importId: A, reason: 'API PTAX indisponível', outcome: 'reprocessada' },
    ]);
    expect(imports.prepared).toEqual([A]);
    expect(channel.published).toEqual([
      {
        queue: 'imports',
        data: expect.objectContaining({ importId: A }),
        headers: { 'x-origem': 'mantido', 'x-replayed-at': expect.any(String) },
      },
    ]);
    expect(channel.queue).toEqual([]);
  });

  it('dry-run não muda nada: nem banco, nem filas', async () => {
    const { channel, imports, replayer } = setup([deadLetter(A), deadLetter(B)]);

    const report = await replayer.replay({ dryRun: true });

    expect(report.map((entry) => entry.outcome)).toEqual([
      'seria reprocessada',
      'seria reprocessada',
    ]);
    expect(imports.prepared).toEqual([]);
    expect(channel.published).toEqual([]);
    expect(channel.queue).toHaveLength(2);
  });

  it('mantém payload inválido e mensagens fora do filtro na DLQ', async () => {
    const { channel, replayer } = setup([deadLetter(null), deadLetter(A), deadLetter(B)]);

    const report = await replayer.replay({ dryRun: false, importId: B });

    expect(report.map((entry) => [entry.importId, entry.outcome])).toEqual([
      [null, 'mantida: payload inválido'],
      [A, 'mantida: fora do filtro'],
      [B, 'reprocessada'],
    ]);
    expect(channel.queue).toHaveLength(2);
    expect(channel.held.size).toBe(0);
  });

  it('descarta evento de importação já concluída ou inexistente e mantém a que está em andamento', async () => {
    const { channel, replayer } = setup([deadLetter(A), deadLetter(B), deadLetter(A)], {
      [A]: 'finished',
      [B]: 'not-found',
    });
    const imports = new FakeImports({ [A]: 'busy' });
    const busyReplayer = new DeadLetterReplayer(
      new FakeChannel([deadLetter(A)]) as unknown as ReplayChannel,
      imports,
      topology,
    );

    const report = await replayer.replay({ dryRun: false });
    const busy = await busyReplayer.replay({ dryRun: false });

    expect(report.map((entry) => entry.outcome)).toEqual([
      'descartada: importação já concluída',
      'descartada: importação não existe',
      'descartada: importação já concluída',
    ]);
    expect(channel.published).toEqual([]);
    expect(channel.queue).toEqual([]);
    expect(busy.map((entry) => entry.outcome)).toEqual(['mantida: importação em andamento']);
  });

  it('respeita o limite e não lê mais do que havia no início', async () => {
    const { channel, replayer } = setup([deadLetter(A), deadLetter(B)]);

    const report = await replayer.replay({ dryRun: false, limit: 1 });

    expect(report).toHaveLength(1);
    expect(channel.queue).toHaveLength(1);
  });

  it('devolve as mensagens mantidas para a DLQ mesmo se algo falhar no meio', async () => {
    const { channel, replayer } = setup([deadLetter(null), deadLetter(A)]);
    channel.waitForConfirms = async () => {
      throw new Error('broker não confirmou');
    };

    await expect(replayer.replay({ dryRun: false })).rejects.toThrow('broker não confirmou');

    // A inválida foi devolvida no finally; a de A não teve ack e o broker a devolve
    // quando a conexão do CLI fecha (aqui, segue "segurada" pelo fake).
    expect(channel.queue).toHaveLength(1);
    expect(channel.held.size).toBe(1);
  });
});
