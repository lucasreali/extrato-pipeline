import { IMPORT_REQUESTED_PATTERN, importRequestedEventSchema } from '@extrato/domain';
import { Controller, Logger } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { ImportMessageRouter } from '../messaging/import-message.router';
import { type ImportOutcome, ImportProcessor } from './import-processor';

@Controller()
export class ImportRequestedConsumer {
  private readonly logger = new Logger(ImportRequestedConsumer.name);

  constructor(
    private readonly processor: ImportProcessor,
    private readonly router: ImportMessageRouter,
  ) {}

  /**
   * Ack manual (`noAck: false`): a mensagem só sai da fila depois de processada ou
   * encaminhada (retry/DLQ). Se o worker cair antes, o RabbitMQ a reentrega.
   */
  // `<string>` seleciona a sobrecarga sem mapa de eventos tipado, que aceita `@Ctx()` com tipo próprio.
  @EventPattern<string>(IMPORT_REQUESTED_PATTERN)
  async handle(@Payload() payload: unknown, @Ctx() context: RmqContext): Promise<void> {
    // O Nest cria o canal via amqp-connection-manager, que usa ConfirmChannel por padrão.
    const channel = context.getChannelRef() as ConfirmChannel;
    const message = context.getMessage() as ConsumeMessage;

    try {
      await this.route(payload, channel, message);
      channel.ack(message);
    } catch (error) {
      // Nem o encaminhamento funcionou (ex.: broker instável): devolve para a fila.
      this.logger.error(`Falha ao encaminhar mensagem; devolvida à fila: ${String(error)}`);
      channel.nack(message, false, true);
    }
  }

  private async route(
    payload: unknown,
    channel: ConfirmChannel,
    message: ConsumeMessage,
  ): Promise<void> {
    const event = importRequestedEventSchema.safeParse(payload);
    if (!event.success) {
      // Mensagem venenosa: reprocessar nunca vai dar certo. Vai direto para a DLQ.
      this.logger.error(`Evento inválido enviado para a DLQ: ${event.error.message}`);
      await this.router.deadLetter(channel, message, `payload inválido: ${event.error.message}`);
      return;
    }

    const { importId } = event.data;
    const retriesSoFar = this.router.retryCountOf(message);
    const isLastAttempt = retriesSoFar >= this.router.maxRetries;

    let outcome: ImportOutcome;
    try {
      outcome = await this.processor.process(event.data, { isLastAttempt });
    } catch (error) {
      // Falha antes mesmo de assumir a importação (ex.: banco fora do ar no claim).
      const errorMessage = String(error);
      outcome = isLastAttempt
        ? { status: 'failed', errorMessage, retryable: true }
        : { status: 'retry', errorMessage };
    }

    if (outcome.status === 'retry') {
      const { queue, delayMs } = await this.router.scheduleRetry(
        channel,
        message,
        retriesSoFar + 1,
        outcome.errorMessage,
      );
      this.logger.warn(
        `Importação ${importId}: retentativa ${retriesSoFar + 1}/${this.router.maxRetries} em ${delayMs}ms (${queue})`,
      );
      return;
    }

    if (outcome.status === 'failed' && outcome.retryable) {
      await this.router.deadLetter(channel, message, outcome.errorMessage);
      this.logger.error(
        `Importação ${importId}: tentativas esgotadas, mensagem enviada para a DLQ`,
      );
      return;
    }

    this.logger.log(`Importação ${importId}: ${JSON.stringify(outcome)}`);
  }
}
