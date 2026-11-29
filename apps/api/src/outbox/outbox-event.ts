/** Evento a gravar no outbox, na mesma transação da mudança de estado que o originou. */
export interface NewOutboxEvent {
  eventType: string;
  payload: unknown;
}

export interface PendingOutboxEvent extends NewOutboxEvent {
  id: number;
}

export interface OutboxRunResult {
  published: number;
  /** A publicação de um evento falhou: o ciclo parou para não insistir com o broker fora. */
  failed: boolean;
}
