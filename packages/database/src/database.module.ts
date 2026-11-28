import { type DynamicModule, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { createDatabase, createPool } from './client';

/** Token do pool `pg`, para quem precisa de acesso de baixo nível (ex.: COPY). */
export const PG_POOL = Symbol('PG_POOL');
/** Token da instância Drizzle. */
export const DATABASE = Symbol('DATABASE');

export interface DatabaseModuleOptions {
  connectionString: string;
  maxConnections?: number;
}

@Module({})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  static register(options: DatabaseModuleOptions): DynamicModule {
    return {
      module: DatabaseModule,
      global: true,
      providers: [
        {
          provide: PG_POOL,
          useFactory: () =>
            createPool(options.connectionString, { max: options.maxConnections ?? 10 }),
        },
        { provide: DATABASE, inject: [PG_POOL], useFactory: createDatabase },
      ],
      exports: [PG_POOL, DATABASE],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
