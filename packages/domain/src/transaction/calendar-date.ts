const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Indica se o texto é uma data de calendário real no formato YYYY-MM-DD (ex.: rejeita 2024-02-30). */
export function isValidIsoDate(raw: string): boolean {
  const match = ISO_DATE_PATTERN.exec(raw);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function daysInMonth(year: number, month: number): number {
  // Dia 0 do mês seguinte é o último dia do mês desejado.
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
