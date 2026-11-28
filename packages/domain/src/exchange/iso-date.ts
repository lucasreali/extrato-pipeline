const MS_PER_DAY = 86_400_000;

/** Soma dias a uma data YYYY-MM-DD (em UTC, sem efeito de horário de verão). */
export function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/** Datas YYYY-MM-DD se comparam corretamente como texto. */
export function minDate(a: string, b: string): string {
  return a < b ? a : b;
}
