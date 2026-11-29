/**
 * Benchmark de ponta a ponta na stack do docker compose: importa arquivos, mede tempo, vazão
 * e a memória (RSS) do processo do worker ao longo da importação, e gera tabela e gráfico SVG.
 *
 * Cada rodada recria o container do worker: o processo novo garante que o pico de memória
 * (VmHWM) medido é só daquela importação.
 *
 * Uso:
 *   node scripts/benchmark.mts --run data/extrato-1000000.csv \
 *     --run data/extrato-5000000.csv --run data/extrato-5000000.csv:batch=1000:mem=256m
 *   node scripts/benchmark.mts --from docs/benchmark/results.json   (só regera tabela e gráficos)
 *
 * Cada --run é `arquivo[:batch=N][:mem=LIMITE]`. Requer a stack no ar (docker compose up).
 */
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);

interface RunSpec {
  file: string;
  batchSize: number;
  memoryLimit?: string;
}

interface Sample {
  seconds: number;
  rssMb: number;
  rows: number;
}

interface RunResult extends RunSpec {
  label: string;
  rows: number;
  fileMb: number;
  uploadSeconds: number;
  processingSeconds: number;
  rowsPerSecond: number;
  peakRssMb: number;
  idleRssMb: number;
  status: string;
  loadAverage: number;
  samples: Sample[];
}

const DEFAULT_BATCH = 10_000;

function parseRun(value: string): RunSpec {
  const [file = '', ...options] = value.split(':');
  const spec: RunSpec = { file, batchSize: DEFAULT_BATCH };
  for (const option of options) {
    const [key, raw = ''] = option.split('=');
    if (key === 'batch') spec.batchSize = Number(raw);
    else if (key === 'mem') spec.memoryLimit = raw;
    else throw new Error(`Opção desconhecida em --run: ${option}`);
  }
  return spec;
}

async function compose(args: string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await exec('docker', ['compose', ...args], {
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** RSS atual e pico (high-water mark) do processo Node, que é o PID 1 do container. */
async function workerMemory(): Promise<{ rssMb: number; peakMb: number }> {
  const status = await compose(['exec', '-T', 'worker', 'cat', '/proc/1/status']);
  const kb = (field: string) => Number(new RegExp(`${field}:\\s+(\\d+) kB`).exec(status)?.[1] ?? 0);
  return { rssMb: kb('VmRSS') / 1024, peakMb: kb('VmHWM') / 1024 };
}

async function restartWorker(spec: RunSpec): Promise<string> {
  // O limite vale desde a criação do container: o Node dimensiona o heap do V8 pelo limite
  // do cgroup na inicialização. Aplicá-lo depois (docker update) não muda o heap.
  await compose(['up', '-d', '--force-recreate', '--no-deps', 'worker'], {
    COPY_BATCH_SIZE: String(spec.batchSize),
    WORKER_MEMORY_LIMIT: spec.memoryLimit ?? '0',
  });
  const container = (await compose(['ps', '-q', 'worker'])).trim();
  for (let attempt = 0; attempt < 120; attempt++) {
    const logs = await compose(['logs', 'worker']);
    if (logs.includes('Nest microservice successfully started')) return container;
    await sleep(500);
  }
  throw new Error('Worker não subiu a tempo');
}

async function wasRestarted(container: string): Promise<boolean> {
  const { stdout } = await exec('docker', [
    'inspect',
    '-f',
    '{{.RestartCount}} {{.State.OOMKilled}}',
    container,
  ]);
  const [restarts = '0', oomKilled = 'false'] = stdout.trim().split(' ');
  return Number(restarts) > 0 || oomKilled === 'true';
}

async function upload(apiUrl: string, file: string): Promise<string> {
  const response = await fetch(
    `${apiUrl}/imports?filename=${encodeURIComponent(path.basename(file))}`,
    {
      method: 'POST',
      headers: { 'content-type': 'text/csv' },
      // Envia em stream: o benchmark também não carrega o arquivo em memória.
      body: Readable.toWeb(createReadStream(file)) as ReadableStream,
      duplex: 'half',
    } as RequestInit,
  );
  if (response.status !== 202) {
    throw new Error(`Upload falhou: HTTP ${response.status} ${await response.text()}`);
  }
  return ((await response.json()) as { id: string }).id;
}

interface ImportStatus {
  status: string;
  totalRows: number;
  startedAt: string | null;
  finishedAt: string | null;
}

async function run(apiUrl: string, spec: RunSpec, intervalMs: number): Promise<RunResult> {
  const label = [
    path.basename(spec.file, '.csv'),
    `lote ${spec.batchSize.toLocaleString('pt-BR')}`,
    spec.memoryLimit ? `limite ${spec.memoryLimit}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  console.log(`\n▶ ${label}`);

  const container = await restartWorker(spec);
  await sleep(1_000);
  const idle = await workerMemory();

  const uploadStart = performance.now();
  const importId = await upload(apiUrl, spec.file);
  const uploadSeconds = (performance.now() - uploadStart) / 1000;

  const samples: Sample[] = [];
  const start = performance.now();
  let current: ImportStatus = {
    status: 'pending',
    totalRows: 0,
    startedAt: null,
    finishedAt: null,
  };
  let killedByOom = false;
  for (;;) {
    // O kernel mata o processo que passa do limite do cgroup (OOM) e o Docker o reinicia.
    if (await wasRestarted(container)) {
      killedByOom = true;
      break;
    }
    const [memory, response] = await Promise.all([
      workerMemory(),
      fetch(`${apiUrl}/imports/${importId}`),
    ]);
    current = (await response.json()) as ImportStatus;
    samples.push({
      seconds: (performance.now() - start) / 1000,
      rssMb: memory.rssMb,
      rows: current.totalRows,
    });
    if (current.status === 'completed' || current.status === 'failed') break;
    await sleep(intervalMs);
  }
  // Após um OOM o processo é outro: o pico vale só pelas amostras do processo original.
  const peakMb = killedByOom
    ? Math.max(...samples.map((sample) => sample.rssMb))
    : (await workerMemory()).peakMb;

  const processingSeconds =
    current.startedAt && current.finishedAt
      ? (Date.parse(current.finishedAt) - Date.parse(current.startedAt)) / 1000
      : Number.NaN;
  const result: RunResult = {
    ...spec,
    label,
    rows: current.totalRows,
    fileMb: (await stat(spec.file)).size / 1024 ** 2,
    uploadSeconds,
    processingSeconds,
    rowsPerSecond: current.totalRows / processingSeconds,
    peakRssMb: peakMb,
    idleRssMb: idle.rssMb,
    status: killedByOom ? 'oom (morto pelo kernel)' : current.status,
    loadAverage: loadavg()[0] ?? 0,
    samples,
  };
  console.log(
    `  ${result.status}: ${result.rows} linhas em ${processingSeconds.toFixed(1)} s ` +
      `(${Math.round(result.rowsPerSecond).toLocaleString('pt-BR')} linhas/s), pico de RSS ${peakMb.toFixed(0)} MB`,
  );
  return result;
}

const PALETTE = ['#2563eb', '#dc2626', '#16a34a', '#9333ea', '#ea580c', '#0891b2'];

interface ChartSeries {
  label: string;
  samples: Sample[];
}

interface ChartOptions {
  title: string;
  subtitle: string;
  series: ChartSeries[];
  /** Linha horizontal de referência (ex.: limite de memória do container). */
  reference?: { mb: number; label: string };
}

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Gráfico de linhas em SVG puro (sem dependências): RSS do worker ao longo do tempo.
 * Texto em cinza médio e fundo transparente para funcionar no tema claro e no escuro do GitHub.
 */
function renderMemoryChart(options: ChartOptions): string {
  const width = 900;
  const height = 440;
  const margin = { top: 76, right: 250, bottom: 52, left: 64 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;

  const allSamples = options.series.flatMap((series) => series.samples);
  const maxSeconds = Math.max(...allSamples.map((sample) => sample.seconds), 1);
  const maxMb = Math.max(
    ...allSamples.map((sample) => sample.rssMb),
    options.reference?.mb ?? 0,
    1,
  );
  const yMax = Math.ceil((maxMb * 1.1) / 50) * 50;
  const x = (seconds: number) => margin.left + (seconds / maxSeconds) * plotWidth;
  const y = (mb: number) => margin.top + plotHeight - (mb / yMax) * plotHeight;
  const text = (tx: number, ty: number, content: string, attributes = '') =>
    `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" ${attributes}>${escapeXml(content)}</text>`;

  const parts: string[] = [
    text(margin.left, 26, options.title, 'class="title"'),
    text(margin.left, 46, options.subtitle),
  ];

  const yStep = yMax / 5;
  for (let mb = 0; mb <= yMax; mb += yStep) {
    parts.push(
      `<line x1="${margin.left}" x2="${margin.left + plotWidth}" y1="${y(mb).toFixed(1)}" y2="${y(mb).toFixed(1)}" class="grid"/>`,
      text(margin.left - 8, y(mb) + 4, `${Math.round(mb)}`, 'text-anchor="end"'),
    );
  }
  const xStep = maxSeconds > 120 ? 30 : maxSeconds > 40 ? 10 : 5;
  for (let seconds = 0; seconds <= maxSeconds; seconds += xStep) {
    parts.push(
      text(x(seconds), margin.top + plotHeight + 18, `${seconds}`, 'text-anchor="middle"'),
    );
  }

  if (options.reference) {
    const refY = y(options.reference.mb);
    parts.push(
      `<line x1="${margin.left}" x2="${margin.left + plotWidth}" y1="${refY.toFixed(1)}" y2="${refY.toFixed(1)}" class="reference"/>`,
      text(margin.left + plotWidth - 4, refY - 6, options.reference.label, 'text-anchor="end"'),
    );
  }

  options.series.forEach((series, index) => {
    const color = PALETTE[index % PALETTE.length];
    const points = series.samples
      .map((sample) => `${x(sample.seconds).toFixed(1)},${y(sample.rssMb).toFixed(1)}`)
      .join(' ');
    parts.push(
      `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"/>`,
    );
    const legendX = margin.left + plotWidth + 24;
    const legendY = margin.top + 8 + index * 24;
    parts.push(
      `<rect x="${legendX}" y="${legendY - 10}" width="14" height="14" rx="3" fill="${color}"/>`,
      text(legendX + 22, legendY + 1, series.label),
    );
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif" font-size="13" role="img">
  <title>${escapeXml(`${options.title}. ${options.subtitle}`)}</title>
  <style>
    text { fill: #6b7280; }
    .title { font-size: 17px; font-weight: 600; }
    .axis { font-size: 13px; }
    .grid { stroke: #9ca3af; stroke-opacity: 0.25; }
    .reference { stroke: #6b7280; stroke-dasharray: 6 4; stroke-width: 1.5; }
  </style>
  ${parts.join('\n  ')}
  <text x="${margin.left + plotWidth / 2}" y="${height - 10}" text-anchor="middle" class="axis">tempo de processamento (s)</text>
  <text transform="translate(18 ${margin.top + plotHeight / 2}) rotate(-90)" text-anchor="middle" class="axis">RSS do worker (MB)</text>
</svg>
`;
}

function millions(rows: number): string {
  return `${(rows / 1_000_000).toLocaleString('pt-BR')}M linhas`;
}

/** Dois gráficos, cada um respondendo uma pergunta: tamanho do arquivo e tamanho do lote. */
function renderCharts(results: RunResult[]): { name: string; svg: string }[] {
  const charts: { name: string; svg: string }[] = [];

  const byFileSize = results.filter((result) => result.batchSize === DEFAULT_BATCH);
  if (byFileSize.length > 0) {
    const limit = byFileSize.find((result) => result.memoryLimit)?.memoryLimit;
    charts.push({
      name: 'memory-by-file-size.svg',
      svg: renderMemoryChart({
        title: 'A memória não cresce com o tamanho do arquivo',
        subtitle: `Lote de ${DEFAULT_BATCH.toLocaleString('pt-BR')} linhas; com e sem limite de memória no container`,
        series: byFileSize.map((result) => ({
          label: `${millions(result.rows)}, ${result.memoryLimit ? `limite ${result.memoryLimit}` : 'sem limite'}`,
          samples: result.samples,
        })),
        ...(limit
          ? {
              reference: { mb: Number.parseInt(limit, 10), label: `limite do container: ${limit}` },
            }
          : {}),
      }),
    });
  }

  const byBatch = results
    .filter(
      (result) => result.memoryLimit && result.rows === Math.min(...results.map((r) => r.rows)),
    )
    .sort((a, b) => a.batchSize - b.batchSize);
  if (byBatch.length > 1) {
    charts.push({
      name: 'memory-by-batch-size.svg',
      svg: renderMemoryChart({
        title: 'Quem define a memória é o tamanho do lote',
        subtitle: `Mesmo arquivo (${millions(byBatch[0]?.rows ?? 0)}), limite ${byBatch[0]?.memoryLimit} no container`,
        series: byBatch.map((result) => ({
          label: `lote de ${result.batchSize.toLocaleString('pt-BR')}`,
          samples: result.samples,
        })),
      }),
    });
  }
  return charts;
}

function renderTable(results: RunResult[]): string {
  const rows = results.map((r) =>
    [
      r.label,
      r.rows.toLocaleString('pt-BR'),
      `${r.fileMb.toFixed(0)} MB`,
      `${r.processingSeconds.toFixed(1)} s`,
      Math.round(r.rowsPerSecond).toLocaleString('pt-BR'),
      `${r.idleRssMb.toFixed(0)} MB`,
      `${r.peakRssMb.toFixed(0)} MB`,
      r.status,
      r.loadAverage.toFixed(1),
    ].join(' | '),
  );
  return [
    '| Rodada | Linhas | Arquivo | Processamento | Linhas/s | RSS parado | Pico de RSS | Status | Load avg |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |',
    ...rows.map((row) => `| ${row} |`),
  ].join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      run: { type: 'string', multiple: true },
      api: { type: 'string', default: process.env.API_URL ?? 'http://localhost:3000' },
      interval: { type: 'string', default: '500' },
      out: { type: 'string', default: path.join('docs', 'benchmark') },
      /** Regera tabela e gráficos a partir de um results.json, sem rodar o benchmark. */
      from: { type: 'string' },
    },
  });

  const results: RunResult[] = values.from
    ? (JSON.parse(await readFile(values.from, 'utf8')) as RunResult[])
    : await runAll(values.run, values.api, Number(values.interval));

  await mkdir(values.out, { recursive: true });
  const table = renderTable(results);
  await writeFile(path.join(values.out, 'results.md'), `${table}\n`);
  await writeFile(path.join(values.out, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  for (const chart of renderCharts(results)) {
    await writeFile(path.join(values.out, chart.name), chart.svg);
  }
  console.log(`\n${table}\n\nArquivos em ${values.out}/`);
}

async function runAll(
  runs: string[] | undefined,
  apiUrl: string,
  intervalMs: number,
): Promise<RunResult[]> {
  const specs = (runs ?? ['data/extrato-1000000.csv', 'data/extrato-5000000.csv']).map(parseRun);
  const results: RunResult[] = [];
  try {
    for (const spec of specs) {
      results.push(await run(apiUrl, spec, intervalMs));
    }
  } finally {
    // Devolve o worker à configuração padrão do compose, sem limite de memória.
    await compose(['up', '-d', '--force-recreate', '--no-deps', 'worker']);
  }
  return results;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
