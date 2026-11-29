import { DATABASE, type Database, outboxEvents } from '@extrato/database';
import { Inject, Injectable } from '@nestjs/common';
import { asc, eq, isNull, sql } from 'drizzle-orm';
import { type OutboxRunResult, type PendingOutboxEvent } from '../outbox-event';
import { OutboxStore } from '../ports/outbox.store';

const MAX_ERROR_LENGTH = 1_000;

@Injectable()
export class DrizzleOutboxStore extends OutboxStore {
  constructor(@Inject(DATABASE) private readonly db: Database) {
    super();
  }

  async publishPending(
    limit: number,
    publish: (event: PendingOutboxEvent) => Promise<void>,
  ): Promise<OutboxRunResult> {
    return this.db.transaction(async (tx) => {
      // FOR UPDATE SKIP LOCKED: cada réplica da api trava um lote diferente; nenhuma espera
      // pela outra e nenhum evento é publicado por duas réplicas ao mesmo tempo.
      const pending = await tx
        .select({
          id: outboxEvents.id,
          eventType: outboxEvents.eventType,
          payload: outboxEvents.payload,
        })
        .from(outboxEvents)
        .where(isNull(outboxEvents.publishedAt))
        .orderBy(asc(outboxEvents.id))
        .limit(limit)
        .for('update', { skipLocked: true });

      let published = 0;
      for (const event of pending) {
        try {
          await publish(event);
        } catch (error) {
          await tx
            .update(outboxEvents)
            .set({
              attempts: sql`${outboxEvents.attempts} + 1`,
              lastError: String(error).slice(0, MAX_ERROR_LENGTH),
            })
            .where(eq(outboxEvents.id, event.id));
          return { published, failed: true };
        }
        await tx
          .update(outboxEvents)
          .set({ publishedAt: new Date(), attempts: sql`${outboxEvents.attempts} + 1` })
          .where(eq(outboxEvents.id, event.id));
        published++;
      }
      return { published, failed: false };
    });
  }
}
