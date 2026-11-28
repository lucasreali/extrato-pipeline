import { IMPORT_REQUESTED_PATTERN, type ImportRequestedEvent } from '@extrato/domain';
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';
import { ImportEventPublisher } from '../ports/import-event.publisher';

export const IMPORTS_CLIENT = Symbol('IMPORTS_CLIENT');

@Injectable()
export class RmqImportEventPublisher
  extends ImportEventPublisher
  implements OnApplicationBootstrap
{
  constructor(@Inject(IMPORTS_CLIENT) private readonly client: ClientProxy) {
    super();
  }

  /** Conecta na subida: se o RabbitMQ estiver fora, a api falha logo em vez de no primeiro upload. */
  async onApplicationBootstrap(): Promise<void> {
    await this.client.connect();
  }

  async publishImportRequested(event: ImportRequestedEvent): Promise<void> {
    // emit() é "hot": publica mesmo sem subscribe. Aguardamos para saber se a publicação falhou.
    await lastValueFrom(this.client.emit(IMPORT_REQUESTED_PATTERN, event), {
      defaultValue: undefined,
    });
  }
}
