import { describe, expect, it } from 'vitest';
import { OutboxRelay } from './outbox.relay';
import { type OutboxRunResult, type PendingOutboxEvent } from './outbox-event';
import { EventPublisher } from './ports/event.publisher';
import { OutboxStore } from './ports/outbox.store';

/** Outbox em memória com a mesma semântica do Drizzle: para na primeira falha. */
class InMemoryOutboxStore extends OutboxStore {
  readonly pending: PendingOutboxEvent[] = [];
  readonly published: PendingOutboxEvent[] = [];
  runs = 0;

  constructor(count: number) {
    super();
    for (let id = 1; id <= count; id++) {
      this.pending.push({ id, eventType: 'import.requested', payload: { n: id } });
    }
  }

  async publishPending(
    limit: number,
    publish: (event: PendingOutboxEvent) => Promise<void>,
  ): Promise<OutboxRunResult> {
    this.runs++;
    let published = 0;
    for (const event of this.pending.slice(0, limit)) {
      try {
        await publish(event);
      } catch {
        return { published, failed: true };
      }
      this.pending.shift();
      this.published.push(event);
      published++;
    }
    return { published, failed: false };
  }
}

class FakePublisher extends EventPublisher {
  readonly sent: unknown[] = [];
  failOnCall?: number;
  private calls = 0;

  async publish(_eventType: string, payload: unknown): Promise<void> {
    this.calls++;
    if (this.calls === this.failOnCall) {
      throw new Error('broker fora');
    }
    this.sent.push(payload);
  }
}

function setup(pendingEvents: number, batchSize = 2) {
  const store = new InMemoryOutboxStore(pendingEvents);
  const publisher = new FakePublisher();
  const relay = new OutboxRelay(store, publisher, { pollIntervalMs: 60_000, batchSize });
  return { store, publisher, relay };
}

describe('OutboxRelay', () => {
  it('publica todos os pendentes em ordem, lote a lote, até esvaziar', async () => {
    const { store, publisher, relay } = setup(5, 2);

    await relay.drain();

    expect(publisher.sent).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    expect(store.pending).toHaveLength(0);
    expect(store.runs).toBe(3);
  });

  it('para na primeira falha e mantém o evento pendente para o próximo ciclo', async () => {
    const { store, publisher, relay } = setup(4, 10);
    publisher.failOnCall = 2;

    await relay.drain();

    expect(publisher.sent).toEqual([{ n: 1 }]);
    expect(store.pending.map((event) => event.id)).toEqual([2, 3, 4]);

    await relay.drain();
    expect(store.pending).toHaveLength(0);
  });

  it('não roda duas vezes em paralelo: avisos durante uma execução viram uma rodada a mais', async () => {
    const { store, relay } = setup(1);
    let release: () => void = () => {};
    const original = store.publishPending.bind(store);
    store.publishPending = async (limit, publish) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return original(limit, publish);
    };

    relay.notify();
    relay.notify();
    relay.notify();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await relay.onApplicationShutdown();

    expect(store.runs).toBe(2);
  });

  it('sobrevive a erro do banco: loga e tenta no próximo ciclo', async () => {
    const { store, relay } = setup(1);
    store.publishPending = async () => {
      throw new Error('ECONNREFUSED');
    };

    await expect(relay.drain()).resolves.toBeUndefined();
  });
});
