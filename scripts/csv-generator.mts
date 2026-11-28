/**
 * Gera linhas sintéticas de extrato bancário, de forma determinística (mesma seed = mesmo arquivo),
 * para que os benchmarks sejam reproduzíveis.
 */

export const CSV_HEADER = 'external_id,date,description,amount,currency,category';

export interface GeneratorOptions {
  rows: number;
  seed: number;
  /** Fração de transações em moeda estrangeira (completadas com PTAX na fase 3). */
  foreignRatio: number;
  /** Fração de linhas propositalmente inválidas, para exercitar o relatório de erros. */
  invalidRatio: number;
}

export const DEFAULT_OPTIONS: GeneratorOptions = {
  rows: 1_000_000,
  seed: 42,
  foreignRatio: 0.1,
  invalidRatio: 0.001,
};

/** Moedas com cotação PTAX publicada pelo Banco Central. */
const FOREIGN_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD'] as const;

const MERCHANTS = [
  'Supermercado Bom Preço',
  'Posto Shell',
  'Farmácia São João',
  'Uber *Trip',
  'iFood',
  'Amazon Marketplace',
  'Netflix.com',
  'Restaurante "Sabor Caseiro"',
  'Livraria Cultura, Loja 12',
  'Transferência PIX',
  'Pagamento de boleto',
  'Steam Purchase',
  'Airbnb, Inc.',
  'Hotel Lisboa Centro',
] as const;

const CATEGORIES = [
  'alimentação',
  'transporte',
  'saúde',
  'lazer',
  'compras',
  'serviços',
  'viagem',
  '',
] as const;

/** Cada tipo de erro corresponde a uma regra de validação do domínio. */
const INVALID_ROW_BUILDERS: readonly ((id: string) => string)[] = [
  (id) => `${id},2024-02-30,Data inexistente,10.00,BRL,`,
  (id) => `${id},2024-03-01,Valor com vírgula,"12,50",BRL,`,
  (id) => `${id},2024-03-01,Moeda inválida,10.00,REAL,`,
  (id) => `${id},2024-03-01`,
  (_id) => `,2024-03-01,Sem identificador,10.00,BRL,`,
];

const START_DATE_MS = Date.UTC(2023, 0, 1);
const DAYS_IN_RANGE = 730;
const MS_PER_DAY = 86_400_000;

/** PRNG mulberry32: rápido, sem dependência e determinístico a partir da seed. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)] as T;
}

function quote(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

export interface GeneratedRow {
  line: string;
  valid: boolean;
}

/** Gera as linhas de dados (sem cabeçalho), uma por vez: memória constante para qualquer volume. */
export function* generateRows(options: GeneratorOptions): Generator<GeneratedRow> {
  const random = createRandom(options.seed);

  for (let index = 1; index <= options.rows; index++) {
    const externalId = `TX-${String(index).padStart(9, '0')}`;

    if (random() < options.invalidRatio) {
      yield { line: pick(INVALID_ROW_BUILDERS, random)(externalId), valid: false };
      continue;
    }

    const date = new Date(START_DATE_MS + Math.floor(random() * DAYS_IN_RANGE) * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);
    const isForeign = random() < options.foreignRatio;
    const currency = isForeign ? pick(FOREIGN_CURRENCIES, random) : 'BRL';
    // 85% débitos de até R$ 2.000; 15% créditos de até R$ 10.000.
    const isCredit = random() < 0.15;
    const cents = Math.floor(random() * (isCredit ? 1_000_000 : 200_000)) + 1;

    const line = [
      externalId,
      date,
      quote(pick(MERCHANTS, random)),
      formatCents(isCredit ? cents : -cents),
      currency,
      quote(pick(CATEGORIES, random)),
    ].join(',');

    yield { line, valid: true };
  }
}
