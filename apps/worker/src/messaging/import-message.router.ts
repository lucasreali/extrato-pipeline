import { Inject, Injectable } from '@nestjs/common';
import { type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { IMPORT_QUEUE_TOPOLOGY } from './import-messaging.tokens';
import { type ImportQueueTopology } from './import-queue-topology';

/** Header com o número de retentativas já agendadas para a mensagem. */
export const RETRY_COUNT_HEADER = 'x-retry-count';

const MAX_HEADER_TEXT_LENGTH = 1_000;

/**
 * Encaminha uma mensagem que falhou: para a fila de retry do próximo nível ou para a DLQ.
 * Republica e espera a confirmação do broker (publisher confirms) antes de o chamador
 * dar ack: se o worker cair entre os dois passos, a mensagem pode duplicar, mas
 * nunca se perde. A duplicata é inofensiva graças ao fencing e ao checkpoint.
 */
@Injectable()
export class ImportMessageRouter {
  constructor(@Inject(IMPORT_QUEUE_TOPOLOGY) private readonly topology: ImportQueueTopology) {}

  get maxRetries(): number {
    return this.topology.retries.length;
  }

  retryCountOf(message: ConsumeMessage): number {
    const value: unknown = message.properties.headers?.[RETRY_COUNT_HEADER];
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
  }

  /** Agenda a retentativa de número `retryNumber` (1 = primeira). */
  async scheduleRetry(
    channel: ConfirmChannel,
    message: ConsumeMessage,
    retryNumber: number,
    reason: string,
  ): Promise<{ queue: string; delayMs: number }> {
    const level = this.topology.retries[retryNumber - 1];
    if (!level) {
      throw new Error(`Retentativa ${retryNumber} além do máximo (${this.maxRetries})`);
    }
    await this.republish(channel, level.name, message, {
      [RETRY_COUNT_HEADER]: retryNumber,
      'x-last-error': truncate(reason),
    });
    return { queue: level.name, delayMs: level.delayMs };
  }

  async deadLetter(
    channel: ConfirmChannel,
    message: ConsumeMessage,
    reason: string,
  ): Promise<void> {
    await this.republish(channel, this.topology.deadLetter.name, message, {
      'x-dead-letter-reason': truncate(reason),
      'x-dead-lettered-at': new Date().toISOString(),
    });
  }

  private async republish(
    channel: ConfirmChannel,
    queue: string,
    message: ConsumeMessage,
    extraHeaders: Record<string, unknown>,
  ): Promise<void> {
    channel.sendToQueue(queue, message.content, {
      persistent: true,
      contentType: message.properties.contentType as string | undefined,
      headers: { ...message.properties.headers, ...extraHeaders },
    });
    await channel.waitForConfirms();
  }
}

function truncate(text: string): string {
  return text.slice(0, MAX_HEADER_TEXT_LENGTH);
}
