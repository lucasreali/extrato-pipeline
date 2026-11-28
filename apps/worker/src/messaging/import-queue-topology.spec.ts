import { describe, expect, it } from 'vitest';
import { allQueues, buildImportQueueTopology } from './import-queue-topology';

describe('buildImportQueueTopology', () => {
  const topology = buildImportQueueTopology('imports', [5_000, 30_000, 120_000]);

  it('cria uma fila de retry por atraso, nomeada pelo atraso', () => {
    expect(topology.retries.map((queue) => queue.name)).toEqual([
      'imports.retry.5s',
      'imports.retry.30s',
      'imports.retry.2m',
    ]);
  });

  it('cada fila de retry expira por TTL de volta para a fila principal', () => {
    expect(topology.retries[0]?.options.arguments).toEqual({
      'x-message-ttl': 5_000,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': 'imports',
    });
  });

  it('declara principal, retries e DLQ, todas duráveis', () => {
    const queues = allQueues(topology);
    expect(queues.map((queue) => queue.name)).toEqual([
      'imports',
      'imports.retry.5s',
      'imports.retry.30s',
      'imports.retry.2m',
      'imports.dlq',
    ]);
    expect(queues.every((queue) => queue.options.durable)).toBe(true);
  });
});
