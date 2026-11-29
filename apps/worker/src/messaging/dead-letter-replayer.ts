import { importRequestedEventSchema } from '@extrato/domain';
import { type ConfirmChannel, type Message } from 'amqplib';
import { type ImportReplayRepository } from '../imports/ports/import-replay.repository';
import { RETRY_COUNT_HEADER } from './import-message.router';
import { type ImportQueueTopology } from './import-queue-topology';

/** Headers de falha que não devem acompanhar a mensagem reprocessada. */
const FAILURE_HEADERS = [
  RETRY_COUNT_HEADER,
  'x-last-error',
  'x-dead-letter-reason',
  'x-dead-lettered-at',
];

export type ReplayChannel = Pick<
  ConfirmChannel,
  'checkQueue' | 'get' | 'sendToQueue' | 'waitForConfirms' | 'ack' | 'nack'
>;

export interface ReplayOptions {
  /** Só lista o que seria reprocessado; nada muda. */
  dryRun: boolean;
  limit?: number;
  /** Reprocessa só a mensagem desta importação. */
  importId?: string;
}

export interface ReplayEntry {
  importId: string | null;
  reason: string;
  outcome:
    | 'reprocessada'
    | 'seria reprocessada'
    | 'descartada: importação já concluída'
    | 'descartada: importação não existe'
    | 'mantida: importação em andamento'
    | 'mantida: payload inválido'
    | 'mantida: fora do filtro';
}

/**
 * Devolve mensagens da DLQ para a fila principal depois que a causa foi resolvida
 * (ex.: a API do Banco Central voltou).
 *
 * Ordem que garante não perder nada:
 * 1. importação volta para `pending` (mantendo o checkpoint);
 * 2. mensagem é republicada na fila principal, com a contagem de retentativas zerada,
 *    e o broker confirma;
 * 3. só então a mensagem sai da DLQ (ack).
 * Se cair entre 1 e 3, rodar de novo resolve: `pending` também é considerado pronto.
 * Mensagens que não reprocessamos voltam para a DLQ (nack com requeue) no fim.
 */
export class DeadLetterReplayer {
  constructor(
    private readonly channel: ReplayChannel,
    private readonly imports: ImportReplayRepository,
    private readonly topology: ImportQueueTopology,
  ) {}

  async replay(options: ReplayOptions): Promise<ReplayEntry[]> {
    const deadLetterQueue = this.topology.deadLetter.name;
    const { messageCount } = await this.channel.checkQueue(deadLetterQueue);
    const toInspect = Math.min(messageCount, options.limit ?? Number.POSITIVE_INFINITY);

    const report: ReplayEntry[] = [];
    // Mensagens lidas e não reprocessadas ficam sem ack até o fim: assim o `get` seguinte
    // traz a próxima mensagem em vez de devolver a mesma.
    const kept: Message[] = [];
    try {
      for (let inspected = 0; inspected < toInspect; inspected++) {
        const message = await this.channel.get(deadLetterQueue, { noAck: false });
        if (!message) break;

        const entry = await this.handle(message, options);
        report.push(entry);
        if (entry.outcome === 'reprocessada' || entry.outcome.startsWith('descartada')) {
          this.channel.ack(message);
        } else {
          kept.push(message);
        }
      }
    } finally {
      for (const message of kept) {
        this.channel.nack(message, false, true);
      }
    }
    return report;
  }

  private async handle(message: Message, options: ReplayOptions): Promise<ReplayEntry> {
    const reason = String(message.properties.headers?.['x-dead-letter-reason'] ?? 'desconhecido');
    const event = importRequestedEventSchema.safeParse(parseData(message));
    if (!event.success) {
      return { importId: null, reason, outcome: 'mantida: payload inválido' };
    }

    const { importId } = event.data;
    if (options.importId && options.importId !== importId) {
      return { importId, reason, outcome: 'mantida: fora do filtro' };
    }
    if (options.dryRun) {
      return { importId, reason, outcome: 'seria reprocessada' };
    }

    const readiness = await this.imports.prepareForReplay(importId);
    if (readiness === 'finished') {
      return { importId, reason, outcome: 'descartada: importação já concluída' };
    }
    if (readiness === 'not-found') {
      return { importId, reason, outcome: 'descartada: importação não existe' };
    }
    if (readiness === 'busy') {
      return { importId, reason, outcome: 'mantida: importação em andamento' };
    }

    this.channel.sendToQueue(this.topology.main.name, message.content, {
      persistent: true,
      contentType: message.properties.contentType as string | undefined,
      headers: { ...withoutFailureHeaders(message), 'x-replayed-at': new Date().toISOString() },
    });
    await this.channel.waitForConfirms();
    return { importId, reason, outcome: 'reprocessada' };
  }
}

/** O conteúdo segue o formato do Nest: { pattern, data }. */
function parseData(message: Message): unknown {
  try {
    return (JSON.parse(message.content.toString()) as { data?: unknown }).data;
  } catch {
    return undefined;
  }
}

function withoutFailureHeaders(message: Message): Record<string, unknown> {
  const headers = { ...(message.properties.headers ?? {}) };
  for (const header of FAILURE_HEADERS) {
    delete headers[header];
  }
  return headers;
}
