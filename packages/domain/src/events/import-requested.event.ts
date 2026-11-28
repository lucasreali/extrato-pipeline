import { z } from 'zod';

/** Padrão (routing) do evento publicado pela api quando um arquivo é recebido. */
export const IMPORT_REQUESTED_PATTERN = 'import.requested';

/**
 * Contrato do evento. Carrega só referências (id e chave do arquivo), nunca os dados:
 * a mensagem fica pequena e o estado da importação vive no banco.
 */
export const importRequestedEventSchema = z.object({
  importId: z.uuid(),
  storageKey: z.string().min(1),
  requestedAt: z.iso.datetime(),
});

export type ImportRequestedEvent = z.infer<typeof importRequestedEventSchema>;
