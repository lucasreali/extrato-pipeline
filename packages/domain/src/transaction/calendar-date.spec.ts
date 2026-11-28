import { describe, expect, it } from 'vitest';
import { isValidIsoDate } from './calendar-date';

describe('isValidIsoDate', () => {
  it.each(['2024-01-31', '2024-02-29', '2023-12-01'])('aceita %p', (raw) => {
    expect(isValidIsoDate(raw)).toBe(true);
  });

  it.each(['2023-02-29', '2024-02-30', '2024-13-01', '2024-00-10', '2024-1-01', '01/02/2024', ''])(
    'rejeita %p',
    (raw) => {
      expect(isValidIsoDate(raw)).toBe(false);
    },
  );
});
