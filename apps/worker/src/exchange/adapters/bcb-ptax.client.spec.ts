import { describe, expect, it } from 'vitest';
import { PtaxUnavailableError } from '../ports/ptax-quote.source';
import { BcbPtaxClient } from './bcb-ptax.client';

const BASE_URL = 'https://olinda.test/odata';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Resposta real da API (CotacaoMoedaPeriodo, EUR, 08 e 11/03/2024), reduzida. */
const PERIOD_RESPONSE = {
  value: [
    {
      cotacaoCompra: 5.4401,
      cotacaoVenda: 5.4417,
      dataHoraCotacao: '2024-03-08 10:04:28.8',
      tipoBoletim: 'Abertura',
    },
    {
      cotacaoCompra: 5.4521,
      cotacaoVenda: 5.4537,
      dataHoraCotacao: '2024-03-08 15:00:11.918',
      tipoBoletim: 'Fechamento',
    },
    {
      cotacaoCompra: 5.4375,
      cotacaoVenda: 5.4401,
      dataHoraCotacao: '2024-03-11 13:09:28.1',
      tipoBoletim: 'Intermediário',
    },
    {
      cotacaoCompra: 5.4375,
      cotacaoVenda: 5.4401,
      dataHoraCotacao: '2024-03-11 15:31:13.971',
      tipoBoletim: 'Fechamento PTAX',
    },
  ],
};

function createClient(responses: (() => Response | Promise<Response>)[]) {
  const requests: string[] = [];
  const sleeps: number[] = [];
  const client = new BcbPtaxClient({
    baseUrl: BASE_URL,
    timeoutMs: 50,
    retry: {
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      random: () => 1,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
    fetch: async (input, init) => {
      requests.push(String(input));
      const next = responses.shift();
      if (!next) throw new Error('sem resposta configurada');
      // Respeita o AbortSignal para o teste de timeout.
      return Promise.race([
        Promise.resolve(next()),
        new Promise<never>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      ]);
    },
  });
  return { client, requests, sleeps };
}

describe('BcbPtaxClient', () => {
  it('monta a URL OData com datas MM-DD-YYYY e retorna só os boletins de fechamento', async () => {
    const { client, requests } = createClient([() => jsonResponse(PERIOD_RESPONSE)]);

    const quotes = await client.fetchClosingQuotes('EUR', '2024-03-08', '2024-03-11');

    expect(decodeURIComponent(requests[0] ?? '')).toContain(
      "CotacaoMoedaPeriodo(moeda=@moeda,dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)?@moeda='EUR'&@dataInicial='03-08-2024'&@dataFinalCotacao='03-11-2024'",
    );
    expect(quotes).toEqual([
      { currency: 'EUR', quotedOn: '2024-03-08', buyRate: '5.45210000', sellRate: '5.45370000' },
      { currency: 'EUR', quotedOn: '2024-03-11', buyRate: '5.43750000', sellRate: '5.44010000' },
    ]);
  });

  it('repete em erro 5xx com backoff e devolve a resposta quando a API volta', async () => {
    const { client, sleeps } = createClient([
      () => jsonResponse({}, 503),
      () => jsonResponse({}, 500),
      () => jsonResponse(PERIOD_RESPONSE),
    ]);

    await expect(
      client.fetchClosingQuotes('EUR', '2024-03-08', '2024-03-11'),
    ).resolves.toHaveLength(2);
    expect(sleeps).toEqual([100, 200]);
  });

  it('repete quando a tentativa estoura o timeout', async () => {
    const { client, requests } = createClient([
      () => new Promise<Response>(() => {}), // nunca responde
      () => jsonResponse(PERIOD_RESPONSE),
    ]);

    await expect(
      client.fetchClosingQuotes('EUR', '2024-03-08', '2024-03-11'),
    ).resolves.toHaveLength(2);
    expect(requests).toHaveLength(2);
  });

  it('desiste após o máximo de tentativas com PtaxUnavailableError', async () => {
    const { client, requests } = createClient([
      () => jsonResponse({}, 503),
      () => jsonResponse({}, 503),
      () => jsonResponse({}, 503),
    ]);

    await expect(
      client.fetchClosingQuotes('USD', '2024-03-08', '2024-03-11'),
    ).rejects.toBeInstanceOf(PtaxUnavailableError);
    expect(requests).toHaveLength(3);
  });

  it('não repete erro 4xx (requisição inválida não melhora tentando de novo)', async () => {
    const { client, requests } = createClient([() => jsonResponse({}, 400)]);

    await expect(client.fetchClosingQuotes('USD', '2024-03-08', '2024-03-11')).rejects.toThrow(
      'HTTP 400',
    );
    expect(requests).toHaveLength(1);
  });

  it('rejeita resposta fora do formato esperado', async () => {
    const { client } = createClient([() => jsonResponse({ value: [{ cotacaoVenda: 'abc' }] })]);

    await expect(
      client.fetchClosingQuotes('USD', '2024-03-08', '2024-03-11'),
    ).rejects.toBeInstanceOf(PtaxUnavailableError);
  });
});
