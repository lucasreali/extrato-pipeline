import { type Options } from 'amqplib';

export interface QueueSpec {
  name: string;
  options: Options.AssertQueue;
}

export interface RetryQueueSpec extends QueueSpec {
  delayMs: number;
}

export interface ImportQueueTopology {
  main: QueueSpec;
  /** Um nível por retentativa: a N-ésima retentativa espera `retries[N-1].delayMs`. */
  retries: readonly RetryQueueSpec[];
  deadLetter: QueueSpec;
}

function formatDelay(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

/**
 * Topologia de retry com atraso usando só recursos nativos do RabbitMQ (sem plugin):
 *
 *   imports ──falha──> imports.retry.<atraso> ──TTL expira──> imports (de novo)
 *   imports ──esgotou as tentativas──> imports.dlq (parada, para análise e reprocesso)
 *
 * Cada fila de retry tem TTL fixo e dead-letter de volta para a fila principal.
 * Uma fila por atraso evita o bloqueio de cabeça de fila que uma fila única com TTL por
 * mensagem teria (uma mensagem de 2 min seguraria as de 5 s atrás dela).
 */
export function buildImportQueueTopology(
  mainQueue: string,
  retryDelaysMs: readonly number[],
): ImportQueueTopology {
  return {
    main: { name: mainQueue, options: { durable: true } },
    retries: retryDelaysMs.map((delayMs) => ({
      name: `${mainQueue}.retry.${formatDelay(delayMs)}`,
      delayMs,
      options: {
        durable: true,
        arguments: {
          'x-message-ttl': delayMs,
          // Exchange padrão ('') roteia pelo nome da fila: a mensagem volta para a principal.
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': mainQueue,
        },
      },
    })),
    deadLetter: { name: `${mainQueue}.dlq`, options: { durable: true } },
  };
}

export function allQueues(topology: ImportQueueTopology): QueueSpec[] {
  return [topology.main, ...topology.retries, topology.deadLetter];
}
