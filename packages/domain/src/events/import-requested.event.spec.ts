import { describe, expect, it } from 'vitest';
import { importRequestedEventSchema } from './import-requested.event';

describe('importRequestedEventSchema', () => {
  const event = {
    importId: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f',
    storageKey: '3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f.csv',
    requestedAt: '2024-03-15T10:00:00.000Z',
  };

  it('aceita um evento válido', () => {
    expect(importRequestedEventSchema.safeParse(event).success).toBe(true);
  });

  it.each([
    ['importId não-uuid', { ...event, importId: '123' }],
    ['storageKey vazia', { ...event, storageKey: '' }],
    ['requestedAt fora do ISO', { ...event, requestedAt: 'ontem' }],
    ['campo ausente', { importId: event.importId }],
  ])('rejeita %s', (_case, payload) => {
    expect(importRequestedEventSchema.safeParse(payload).success).toBe(false);
  });
});
