import { type ImportRequestedEvent } from '@extrato/domain';
import { type RmqContext } from '@nestjs/microservices';
import { type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { describe, expect, it } from 'vitest';
import { ImportMessageRouter, RETRY_COUNT_HEADER } from '../messaging/import-message.router';
import { buildImportQueueTopology } from '../messaging/import-queue-topology';
import { type ImportOutcome, type ImportProcessor, type ProcessOptions } from './import-processor';
import { ImportRequestedConsumer } from './import-requested.consumer';

const event: ImportRequestedEvent = {
  importId: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f',
  storageKey: 'arquivo.csv',
  requestedAt: '2024-03-15T10:00:00.000Z',
};

class FakeChannel {
  readonly published: { queue: string; headers: Record<string, unknown> }[] = [];
  readonly acked: ConsumeMessage[] = [];
  readonly nacked: { requeue: boolean | undefined }[] = [];
  failPublish = false;

  sendToQueue(
    queue: string,
    _content: Buffer,
    options: { headers: Record<string, unknown> },
  ): boolean {
    this.published.push({ queue, headers: options.headers });
    return true;
  }
  async waitForConfirms(): Promise<void> {
    if (this.failPublish) throw new Error('broker não confirmou');
  }
  ack(message: ConsumeMessage): void {
    this.acked.push(message);
  }
  nack(_message: ConsumeMessage, _allUpTo?: boolean, requeue?: boolean): void {
    this.nacked.push({ requeue });
  }
}

function message(retryCount?: number): ConsumeMessage {
  return {
    content: Buffer.from('{}'),
    fields: {},
    properties: { headers: retryCount === undefined ? {} : { [RETRY_COUNT_HEADER]: retryCount } },
  } as unknown as ConsumeMessage;
}

function setup(outcome: ImportOutcome | (() => never)) {
  const calls: ProcessOptions[] = [];
  const processor = {
    process: async (_event: ImportRequestedEvent, options: ProcessOptions) => {
      calls.push(options);
      return typeof outcome === 'function' ? outcome() : outcome;
    },
  } as unknown as ImportProcessor;
  const router = new ImportMessageRouter(buildImportQueueTopology('imports', [5_000, 30_000]));
  const consumer = new ImportRequestedConsumer(processor, router);
  const channel = new FakeChannel();

  const handle = (payload: unknown, msg: ConsumeMessage) =>
    consumer.handle(payload, {
      getChannelRef: () => channel as unknown as ConfirmChannel,
      getMessage: () => msg,
    } as unknown as RmqContext);

  return { handle, channel, calls };
}

describe('ImportRequestedConsumer', () => {
  it('dá ack sem republicar quando a importação conclui', async () => {
    const { handle, channel } = setup({
      status: 'completed',
      totalRows: 1,
      validRows: 1,
      invalidRows: 0,
    });
    const msg = message();

    await handle(event, msg);

    expect(channel.published).toEqual([]);
    expect(channel.acked).toEqual([msg]);
  });

  it('agenda a 1ª retentativa na fila de 5s e só então dá ack', async () => {
    const { handle, channel, calls } = setup({ status: 'retry', errorMessage: 'PTAX fora' });

    await handle(event, message());

    expect(calls).toEqual([{ isLastAttempt: false }]);
    expect(channel.published).toEqual([
      {
        queue: 'imports.retry.5s',
        headers: { [RETRY_COUNT_HEADER]: 1, 'x-last-error': 'PTAX fora' },
      },
    ]);
    expect(channel.acked).toHaveLength(1);
  });

  it('usa a fila do próximo nível na 2ª retentativa', async () => {
    const { handle, channel } = setup({ status: 'retry', errorMessage: 'PTAX fora' });

    await handle(event, message(1));

    expect(channel.published[0]?.queue).toBe('imports.retry.30s');
  });

  it('avisa o processador quando é a última tentativa', async () => {
    const { handle, calls } = setup({
      status: 'completed',
      totalRows: 0,
      validRows: 0,
      invalidRows: 0,
    });

    await handle(event, message(2));

    expect(calls).toEqual([{ isLastAttempt: true }]);
  });

  it('envia para a DLQ a falha transitória que esgotou as tentativas', async () => {
    const { handle, channel } = setup({
      status: 'failed',
      errorMessage: 'PTAX fora',
      retryable: true,
    });

    await handle(event, message(2));

    expect(channel.published.map((p) => p.queue)).toEqual(['imports.dlq']);
    expect(channel.published[0]?.headers['x-dead-letter-reason']).toBe('PTAX fora');
  });

  it('não envia para a DLQ falha permanente: o status failed no banco já explica', async () => {
    const { handle, channel } = setup({
      status: 'failed',
      errorMessage: 'Cabeçalho inválido',
      retryable: false,
    });

    await handle(event, message());

    expect(channel.published).toEqual([]);
    expect(channel.acked).toHaveLength(1);
  });

  it('manda payload inválido direto para a DLQ, sem processar', async () => {
    const { handle, channel, calls } = setup({
      status: 'completed',
      totalRows: 0,
      validRows: 0,
      invalidRows: 0,
    });

    await handle({ importId: 'não-é-uuid' }, message());

    expect(calls).toEqual([]);
    expect(channel.published.map((p) => p.queue)).toEqual(['imports.dlq']);
  });

  it('agenda retentativa quando o processador lança antes de assumir (ex.: banco fora)', async () => {
    const { handle, channel } = setup(() => {
      throw new Error('ECONNREFUSED');
    });

    await handle(event, message());

    expect(channel.published.map((p) => p.queue)).toEqual(['imports.retry.5s']);
  });

  it('devolve a mensagem para a fila (nack com requeue) se o broker não confirmar a republicação', async () => {
    const { handle, channel } = setup({ status: 'retry', errorMessage: 'PTAX fora' });
    channel.failPublish = true;

    await handle(event, message());

    expect(channel.acked).toEqual([]);
    expect(channel.nacked).toEqual([{ requeue: true }]);
  });
});
