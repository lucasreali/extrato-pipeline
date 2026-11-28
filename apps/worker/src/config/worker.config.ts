import { z } from 'zod';

const workerConfigSchema = z.object({
  DATABASE_URL: z.url(),
  RABBITMQ_URL: z.url(),
  IMPORTS_QUEUE: z.string().min(1).default('imports'),
  UPLOAD_DIR: z.string().min(1).default('/data/uploads'),
  /** Linhas por COPY. Limita a memória do worker, independente do tamanho do arquivo. */
  COPY_BATCH_SIZE: z.coerce.number().int().positive().default(10_000),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;

export const WORKER_CONFIG = Symbol('WORKER_CONFIG');

/** Valida as variáveis de ambiente na inicialização: falha cedo e com mensagem clara. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const result = workerConfigSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Configuração inválida do worker:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
