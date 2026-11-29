export abstract class EventPublisher {
  /** Resolve só quando o broker confirma o recebimento da mensagem. */
  abstract publish(eventType: string, payload: unknown): Promise<void>;
}
