import { describe, expect, it } from 'vitest';
import { retryWithBackoff } from './retry';

function options(overrides: Partial<Parameters<typeof retryWithBackoff>[1]> = {}) {
  const delays: number[] = [];
  return {
    delays,
    options: {
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      shouldRetry: () => true,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
      random: () => 1,
      ...overrides,
    },
  };
}

describe('retryWithBackoff', () => {
  it('retorna o resultado após falhas transitórias, com espera exponencial', async () => {
    const { delays, options: opts } = options();
    let calls = 0;

    const result = await retryWithBackoff(async () => {
      calls++;
      if (calls < 4) throw new Error('falha transitória');
      return 'ok';
    }, opts);

    expect(result).toBe('ok');
    expect(delays).toEqual([100, 200, 400]);
  });

  it('limita a espera ao maxDelayMs', async () => {
    const { delays, options: opts } = options({ maxAttempts: 6, maxDelayMs: 300 });

    await expect(
      retryWithBackoff(async () => {
        throw new Error('sempre falha');
      }, opts),
    ).rejects.toThrow('sempre falha');
    expect(delays).toEqual([100, 200, 300, 300, 300]);
  });

  it('aplica jitter: a espera é uma fração aleatória do teto', async () => {
    const { delays, options: opts } = options({ maxAttempts: 2, random: () => 0.25 });

    await expect(
      retryWithBackoff(async () => {
        throw new Error('x');
      }, opts),
    ).rejects.toThrow();
    expect(delays).toEqual([25]);
  });

  it('não repete erro definitivo', async () => {
    const { delays, options: opts } = options({ shouldRetry: () => false });
    let calls = 0;

    await expect(
      retryWithBackoff(async () => {
        calls++;
        throw new Error('400');
      }, opts),
    ).rejects.toThrow('400');
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });
});
