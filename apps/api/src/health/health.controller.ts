import { PG_POOL } from '@extrato/database';
import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { Pool } from 'pg';

/**
 * Prontidão da api: responder já prova que o Nest aceita conexões, e o `SELECT 1`
 * prova que o banco responde. O RabbitMQ é verificado na subida: sem ele a api nem inicia.
 * Usado pelo healthcheck do docker compose.
 */
@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pick<Pool, 'query'>) {}

  @Get()
  async check(): Promise<{ status: 'ok' }> {
    try {
      await this.pool.query('SELECT 1');
    } catch {
      throw new ServiceUnavailableException('Banco de dados indisponível');
    }
    return { status: 'ok' };
  }
}
