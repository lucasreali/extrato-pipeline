import { ServiceUnavailableException } from '@nestjs/common';
import { type Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { HealthController } from './health.controller';

function poolThat(query: () => Promise<unknown>): Pick<Pool, 'query'> {
  return { query } as unknown as Pick<Pool, 'query'>;
}

describe('HealthController', () => {
  it('responde ok quando o banco responde', async () => {
    const controller = new HealthController(poolThat(async () => ({ rows: [] })));

    await expect(controller.check()).resolves.toEqual({ status: 'ok' });
  });

  it('responde 503 quando o banco não responde', async () => {
    const controller = new HealthController(
      poolThat(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );

    await expect(controller.check()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
