import { z } from 'zod';

const GIBIBYTE = 1024 ** 3;

const apiConfigSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url(),
  RABBITMQ_URL: z.url(),
  IMPORTS_QUEUE: z.string().min(1).default('imports'),
  UPLOAD_DIR: z.string().min(1).default('/data/uploads'),
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * GIBIBYTE),
});

export type ApiConfig = z.infer<typeof apiConfigSchema>;

export const API_CONFIG = Symbol('API_CONFIG');

/** Valida as variáveis de ambiente na inicialização: falha cedo e com mensagem clara. */
export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const result = apiConfigSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Configuração inválida da api:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
