import { z } from 'zod';

const workerConfigSchema = z.object({
  DATABASE_URL: z.url(),
  RABBITMQ_URL: z.url(),
  IMPORTS_QUEUE: z.string().min(1).default('imports'),
  UPLOAD_DIR: z.string().min(1).default('/data/uploads'),
  /** Linhas por COPY. Limita a memória do worker, independente do tamanho do arquivo. */
  COPY_BATCH_SIZE: z.coerce.number().int().positive().default(10_000),
  PTAX_BASE_URL: z.url().default('https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata'),
  /** Timeout de cada tentativa: a API do BC às vezes demora; sem limite, o worker trava. */
  PTAX_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  PTAX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(4),
  PTAX_RETRY_BASE_DELAY_MS: z.coerce.number().int().positive().default(500),
  PTAX_WINDOW_DAYS: z.coerce.number().int().positive().default(120),
  /**
   * Espera antes de cada retentativa após falha transitória ("5000,30000,120000" =
   * 3 retentativas: 5 s, 30 s e 2 min). Esgotadas, a mensagem vai para a DLQ.
   */
  IMPORT_RETRY_DELAYS_MS: z
    .string()
    .default('5000,30000,120000')
    .transform((value) => value.split(',').map((delay) => Number(delay.trim())))
    .pipe(z.array(z.number().int().positive()).min(1)),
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
