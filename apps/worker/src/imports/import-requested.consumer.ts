import { IMPORT_REQUESTED_PATTERN, importRequestedEventSchema } from '@extrato/domain';
import { Controller, Logger } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { ImportProcessor } from './import-processor';

interface AckableChannel {
  ack(message: unknown): void;
}

@Controller()
export class ImportRequestedConsumer {
  private readonly logger = new Logger(ImportRequestedConsumer.name);

  constructor(private readonly processor: ImportProcessor) {}

  /**
   * Ack manual (`noAck: false`): a mensagem só sai da fila depois do processamento.
   * Se o worker cair no meio, o RabbitMQ reentrega a mensagem.
   */
  // `<string>` seleciona a sobrecarga sem mapa de eventos tipado, que aceita `@Ctx()` com tipo próprio.
  @EventPattern<string>(IMPORT_REQUESTED_PATTERN)
  async handle(@Payload() payload: unknown, @Ctx() context: RmqContext): Promise<void> {
    const channel = context.getChannelRef() as AckableChannel;
    const message: unknown = context.getMessage();

    try {
      const event = importRequestedEventSchema.safeParse(payload);
      if (!event.success) {
        // Payload malformado nunca vai dar certo: reprocessar não ajuda. (DLQ entra na fase 4.)
        this.logger.error(`Evento inválido descartado: ${event.error.message}`);
        return;
      }

      const outcome = await this.processor.process(event.data);
      this.logger.log(`Importação ${event.data.importId}: ${JSON.stringify(outcome)}`);
    } catch (error) {
      // Falha de infraestrutura (ex.: banco fora). Retry com backoff e DLQ entram na fase 4.
      this.logger.error(`Erro inesperado ao processar evento: ${String(error)}`);
    } finally {
      channel.ack(message);
    }
  }
}
