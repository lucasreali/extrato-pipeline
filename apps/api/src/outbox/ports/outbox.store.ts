import { type OutboxRunResult, type PendingOutboxEvent } from '../outbox-event';

export abstract class OutboxStore {
  /**
   * Trava até `limit` eventos pendentes (sem bloquear outras réplicas da api, que pegam
   * outros eventos), chama `publish` em ordem e marca cada um como publicado. Na primeira
   * falha, registra o erro naquele evento e para.
   */
  abstract publishPending(
    limit: number,
    publish: (event: PendingOutboxEvent) => Promise<void>,
  ): Promise<OutboxRunResult>;
}
