# Extrato Pipeline

[![CI](https://github.com/lucasreali/extrato-pipeline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lucasreali/extrato-pipeline/actions/workflows/ci.yml)
![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=white)
![NestJS 12](https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white)
![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)
![RabbitMQ 4](https://img.shields.io/badge/RabbitMQ-4-FF6600?logo=rabbitmq&logoColor=white)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)

Sistema que importa **extratos bancários grandes** (CSV com milhões de transações), converte cada
transação em moeda estrangeira para reais pela **cotação PTAX do Banco Central** e guarda tudo no
PostgreSQL. O arquivo nunca é carregado inteiro em memória: ele passa em **stream** da requisição
HTTP até o `COPY` do banco.

O projeto foi feito para estudo e portfólio. Este README explica **como** o sistema funciona e
**por que** cada decisão foi tomada, para servir de material de revisão.

> **Status:** as 6 fases do plano estão concluídas (pipeline, CI, PTAX, resiliência, relatórios
> com otimização de queries e benchmark). Veja o [roadmap](#roadmap) e as
> [limitações conhecidas](#limitações-conhecidas).

---

## Sumário

- [O que este projeto demonstra](#o-que-este-projeto-demonstra)
- [Como rodar](#como-rodar)
- [Arquitetura](#arquitetura)
- [O caminho de uma importação](#o-caminho-de-uma-importação)
- [Streaming e memória constante](#streaming-e-memória-constante)
- [Ciclo de vida de uma importação](#ciclo-de-vida-de-uma-importação)
- [Cotação PTAX](#cotação-ptax)
- [Resiliência](#resiliência)
- [Relatórios](#relatórios)
- [Otimização de queries](#otimização-de-queries)
- [Benchmark](#benchmark)
- [Modelo de dados](#modelo-de-dados)
- [API HTTP](#api-http)
- [Organização do código](#organização-do-código)
- [Testes](#testes)
- [CI e Docker](#ci-e-docker)
- [Decisões técnicas](#decisões-técnicas)
- [Perguntas de entrevista](#perguntas-de-entrevista)
- [Limitações conhecidas](#limitações-conhecidas)
- [Roadmap](#roadmap)
- [Glossário](#glossário)

---

## O que este projeto demonstra

| Requisito                           | Onde está                                                                                                                                                                                                         |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js + NestJS com microsserviços | `apps/api` (HTTP) e `apps/worker` (microsserviço RabbitMQ), dois processos independentes                                                                                                                          |
| RabbitMQ e processamento assíncrono | [Outbox transacional](#outbox-transacional), ack manual, [filas de retry com atraso e DLQ](#retry-em-dois-níveis), [comando de reprocessamento da DLQ](#reprocessar-a-dlq)                                        |
| Grandes volumes com streaming       | Upload e leitura em stream com backpressure. [Benchmark](#benchmark): 5M de linhas (298 MB) com pico de 143 MB de RSS no worker, o mesmo patamar de 1M                                                            |
| PostgreSQL e desempenho             | `COPY FROM STDIN` em lotes, [checkpoint transacional](#checkpoint-transacional), `GROUPING SETS`, `COPY TO STDOUT` em stream, paginação keyset e [índice escolhido por `EXPLAIN ANALYZE`](#otimização-de-queries) |
| Integração de APIs                  | [Cliente da API PTAX](#cotação-ptax) com timeout, retry com backoff e jitter, validação de resposta e cache em três camadas                                                                                       |
| Clean Code e arquitetura            | Domínio sem framework, portas e adapters, [decisões registradas](#decisões-técnicas)                                                                                                                              |
| Testes                              | 159 testes unitários (Vitest) e testes de integração com Postgres e RabbitMQ reais (Testcontainers)                                                                                                               |
| Git, Docker e CI                    | Commits pequenos e descritivos, Docker multi-stage, `docker compose up` sobe tudo, GitHub Actions a cada push                                                                                                     |

---

## Como rodar

Requisitos: Docker. Para rodar os testes e o gerador de CSV fora do Docker: Node.js 24 e pnpm 12.

```bash
docker compose up --build
```

Isso sobe PostgreSQL, RabbitMQ, aplica as migrações e inicia a `api` (porta 3000) e o `worker`.
Se a porta 3000 estiver ocupada: `API_PORT=3001 docker compose up --build`.
O painel do RabbitMQ fica em <http://localhost:15672> (usuário e senha `extrato`).

### Importar um extrato

```bash
pnpm install

# Gera um CSV sintético. A seed é fixa: o mesmo comando gera sempre o mesmo arquivo.
pnpm generate:csv --rows 1000000 --out data/extrato-1m.csv

# Envia em stream (curl -T não carrega o arquivo em memória)
curl -T data/extrato-1m.csv -H 'Content-Type: text/csv' \
  'http://localhost:3000/imports?filename=extrato-1m.csv'

# Acompanha o progresso e consulta os erros
curl http://localhost:3000/imports/<id>
curl 'http://localhost:3000/imports/<id>/errors?limit=20'
```

### Formato do CSV

```csv
external_id,date,description,amount,currency,category
TX-1,2024-03-15,Mercado,-150.75,BRL,alimentação
TX-2,2024-03-16,"Hotel, Lisboa",-320.00,EUR,viagem
```

| Coluna        | Regra                                                                          |
| ------------- | ------------------------------------------------------------------------------ |
| `external_id` | obrigatório, até 64 caracteres                                                 |
| `date`        | data real no formato `YYYY-MM-DD` (rejeita `2024-02-30`)                       |
| `description` | obrigatório, até 500 caracteres; pode ter vírgula, aspas e quebra de linha     |
| `amount`      | ponto decimal, até 2 casas, negativo para débito (`-1234.56`)                  |
| `currency`    | `BRL` ou uma das 10 moedas com PTAX: `AUD CAD CHF DKK EUR GBP JPY NOK SEK USD` |
| `category`    | opcional, até 64 caracteres                                                    |

As colunas podem vir em qualquer ordem e o arquivo pode ter BOM. Uma linha inválida não derruba
a importação: ela é contada e cada campo com problema vai para o [relatório de erros](#api-http).

### Demonstração: a API do Banco Central fora do ar

```bash
# 1. Aponta o worker para um endereço que não existe e acelera as retentativas
PTAX_BASE_URL=http://ptax.invalid IMPORT_RETRY_DELAYS_MS=1000,2000,3000 \
  docker compose up -d worker

# 2. Importa um arquivo com moeda estrangeira e acompanha o status
#    processing -> retrying -> processing -> ... -> failed
pnpm generate:csv --rows 2000 --seed 7 --out data/queda.csv
curl -T data/queda.csv -H 'Content-Type: text/csv' http://localhost:3000/imports

# 3. A mensagem esgotou as tentativas e está na DLQ
docker compose exec rabbitmq rabbitmqctl list_queues name messages

# 4. Volta ao normal e reprocessa o que ficou na DLQ (retoma do checkpoint)
docker compose up -d worker
pnpm replay:dlq --dry-run   # lista o que seria reprocessado
pnpm replay:dlq
```

> Se o cache de cotações no Postgres já tiver as datas do arquivo, o worker nem chama a API e a
> importação conclui normalmente. Isso é o [cache persistente](#cache-em-três-camadas)
> funcionando. Para ver a queda, use datas novas ou esvazie a tabela:
> `docker compose exec postgres psql -U extrato -c 'truncate ptax_rates'` e reinicie o worker.

### Comandos de desenvolvimento

| Comando                 | O que faz                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`             | Biome (lint e formatação), falhando também com warnings                                                       |
| `pnpm format`           | Aplica a formatação e as correções seguras do Biome                                                           |
| `pnpm typecheck`        | TypeScript strict em todos os pacotes e scripts                                                               |
| `pnpm test`             | Testes unitários (Vitest), sem Docker                                                                         |
| `pnpm test:integration` | Testes de integração com Postgres e RabbitMQ reais (precisa Docker)                                           |
| `pnpm build`            | Compila os pacotes na ordem das dependências (`tsc -b`)                                                       |
| `pnpm db:generate`      | Gera uma migração a partir do schema Drizzle                                                                  |
| `pnpm generate:csv`     | Gera CSV sintético (`--rows`, `--seed`, `--foreign-ratio`, `--invalid-ratio`)                                 |
| `pnpm explain:report`   | Mede a consulta do relatório com `EXPLAIN ANALYZE` em 3 cenários de índice                                    |
| `pnpm benchmark`        | Importa arquivos pela stack e mede tempo, vazão e memória do worker ([detalhes](#benchmark))                  |
| `pnpm replay:dlq`       | Devolve mensagens da DLQ para a fila (`--dry-run`, `--limit`, `--import-id`) ([detalhes](#reprocessar-a-dlq)) |

---

## Arquitetura

```mermaid
flowchart LR
    client([Cliente<br/>curl / sistema])

    subgraph api["apps/api (NestJS HTTP)"]
        upload["POST /imports<br/>upload em stream"]
        status["GET /imports/:id<br/>/errors, /report, /report.csv"]
        relay["OutboxRelay<br/>publica eventos pendentes"]
    end

    subgraph worker["apps/worker (NestJS microservice)"]
        consumer["Consumer<br/>import.requested"]
        pipeline["Pipeline em stream<br/>parse, valida, converte"]
    end

    disk[("Volume<br/>/data/uploads")]
    pg[("PostgreSQL<br/>imports, transactions, outbox_events,<br/>import_errors, import_summary_lines, ptax_rates")]
    mq{{"RabbitMQ<br/>imports, retry, dlq"}}
    bcb["API PTAX<br/>Banco Central"]

    client -->|CSV| upload
    client --> status
    upload -->|grava em stream| disk
    upload -->|"importação + evento<br/>(uma transação)"| pg
    relay -->|lê pendentes| pg
    relay -->|publica| mq
    status --> pg
    mq -->|entrega| consumer
    consumer --> pipeline
    pipeline -->|lê linha a linha| disk
    pipeline -->|cotações em cache| pg
    pipeline -->|cotações que faltam| bcb
    pipeline -->|COPY em lotes| pg
    consumer -->|retry ou DLQ| mq
```

**Por que dois processos?** O upload e o processamento têm perfis diferentes. A api precisa
responder rápido e aceitar muitos uploads simultâneos. O worker faz trabalho pesado e demorado. Separados:

- **Resposta imediata:** a api responde `202 Accepted` em milissegundos, independente do tamanho do arquivo.
- **Escala independente:** dá para subir mais workers sem mexer na api. Cada worker processa um arquivo por vez (`prefetchCount: 1`).
- **Absorção de picos:** se o worker cair, os uploads continuam funcionando e as mensagens esperam na fila.

**Por que o evento carrega só o `importId` e a chave do arquivo?** Mensagens pequenas são rápidas
e baratas no broker. O estado vive no banco, então qualquer worker consegue retomar o trabalho a partir dele.
O arquivo fica num volume compartilhado; em produção seria um object storage como S3. A interface
`FileStorage` existe para essa troca não afetar o resto do código.

---

## O caminho de uma importação

```mermaid
sequenceDiagram
    autonumber
    actor C as Cliente
    participant A as api
    participant D as Disco
    participant P as PostgreSQL
    participant Q as RabbitMQ
    participant W as worker
    participant B as API PTAX

    C->>A: POST /imports (text/csv, em stream)
    A->>D: pipeline(request, limite de bytes, arquivo)
    A->>P: BEGIN, INSERT imports (pending), INSERT outbox_events, COMMIT
    A-->>C: 202 Accepted { id, status: pending }
    A->>Q: relay publica import.requested { importId, storageKey }
    A->>P: outbox_events.published_at = now()

    Q->>W: entrega a mensagem (ack manual)
    W->>P: claim: status processing + token novo
    loop a cada lote de 10.000 linhas
        W->>D: lê e faz parse em stream
        W->>W: valida cada linha
        W->>P: busca cotações em cache
        opt cotação que falta
            W->>B: busca uma janela de dias
            W->>P: salva cotações em ptax_rates
        end
        W->>P: BEGIN, COPY transactions, COPY import_errors, checkpoint, COMMIT
    end
    W->>P: BEGIN, status completed, INSERT import_summary_lines, COMMIT
    W->>Q: ack

    C->>A: GET /imports/:id
    A-->>C: { status: completed, totalRows, validRows, invalidRows }
```

Pontos para notar:

1. **Passos 1 a 3:** a api não lê o conteúdo do arquivo. Ela só conta bytes para aplicar o limite (2 GiB por padrão). A importação e o evento entram no banco na mesma transação ([outbox](#outbox-transacional)); a publicação no RabbitMQ acontece depois do `202`.
2. **Passo 7 (claim):** o _claim_ é um `UPDATE ... WHERE status IN (...) RETURNING`, uma operação atômica. É ele que decide quem processa e de onde retomar.
3. **Laço:** o `COPY` do lote, o `COPY` dos erros e o checkpoint são gravados **na mesma transação**. Veja [checkpoint transacional](#checkpoint-transacional).
4. **Conclusão:** o status `completed` e o [resumo dos relatórios](#resumo-pré-calculado) são gravados na mesma transação.
5. **Ack:** a mensagem só sai da fila no fim, depois que o resultado está gravado no banco.

---

## Streaming e memória constante

```mermaid
flowchart LR
    file[("arquivo<br/>no disco")] -->|createReadStream<br/>chunks de 64 KiB| parser["csv-parse<br/>registro a registro"]
    parser -->|for await| validate["validateTransactionRow"]
    validate --> batch["lote<br/>até 10.000 itens"]
    batch -->|lote cheio| convert["conversão PTAX<br/>uma consulta por lote"]
    convert --> copy["COPY FROM STDIN<br/>+ checkpoint"]
    copy -.->|"só depois do COMMIT<br/>o for await pede a<br/>próxima linha"| parser
```

O trecho central de [`import-processor.ts`](apps/worker/src/imports/import-processor.ts):

```ts
for await (const row of rows) {
  // pede a próxima linha ao parser
  // ...valida e acumula no lote
  if (pending.length + errors.length >= this.batchSize) {
    await this.flush(claim, pending, errors, counters); // espera o COMMIT
    pending = [];
    errors = [];
  }
}
```

**Backpressure** é o mecanismo que impede uma etapa rápida de inundar uma lenta. Aqui ele acontece sozinho:

- **No worker:** enquanto o `await this.flush(...)` não termina, o `for await` não pede outra linha. O `csv-parse` então para de consumir o stream do arquivo, e o `createReadStream` para de ler do disco. Por isso a memória fica limitada a **um lote** (`COPY_BATCH_SIZE`), seja o arquivo de 1 MB ou de 5 GB. O [benchmark](#benchmark) confirma: 1M e 5M de linhas atingem o mesmo pico de memória.
- **No upload:** o `pipeline(request, contador, arquivo)` faz o mesmo. Se o disco ficar lento, o Node para de ler o socket, e o TCP faz o cliente desacelerar.

**Por que `COPY` e não `INSERT`?**

- **Custo por linha:** cada `INSERT` passa por parse, planejamento e uma ida e volta na rede. O `COPY FROM STDIN` abre um canal e recebe um fluxo contínuo de linhas, sem esse custo por linha. Em carga em massa, costuma ser uma ordem de grandeza mais rápido que `INSERT` linha a linha.
- **Encaixe com o stream:** o `pg-copy-streams` expõe o `COPY` como um stream gravável, então ele se liga direto ao pipeline com backpressure.
- **Formato:** usamos `FORMAT csv` e sempre colocamos campos de texto entre aspas. Assim vírgulas, aspas e quebras de linha na descrição são seguras. Campo vazio sem aspas vira `NULL`.

**Por que lotes e não um `COPY` só para o arquivo inteiro?**

- **Transação longa:** um `COPY` único seria uma transação gigante. Ela segura recursos do banco por minutos e, se falhar na linha 4.999.999, desfaz tudo.
- **Progresso:** com lotes, o progresso fica visível em `GET /imports/:id`.
- **Retomada:** uma retentativa recomeça do último lote confirmado, e não do zero.

---

## Ciclo de vida de uma importação

```mermaid
stateDiagram-v2
    [*] --> pending: upload recebido
    pending --> processing: worker assume (claim)
    processing --> completed: arquivo processado
    processing --> retrying: falha transitória com tentativas restantes
    retrying --> processing: TTL da fila de retry expira
    processing --> processing: reentrega após queda do worker
    processing --> failed: falha permanente ou tentativas esgotadas
    failed --> pending: reprocessamento da DLQ, mantendo o checkpoint
    completed --> [*]
    failed --> [*]
```

- **`pending`:** o arquivo está salvo e o evento foi publicado.
- **`processing`:** um worker tem o _token_ da importação e está gravando lotes.
- **`retrying`:** a última tentativa falhou por um motivo transitório e a mensagem está esperando numa fila de retry. O campo `errorMessage` mostra o motivo.
- **`completed` e `failed`:** são estados finais. Um evento reentregue para uma importação nesses estados é ignorado.

O campo `attempts` conta quantas vezes o processamento começou.

---

## Cotação PTAX

A PTAX é a taxa de câmbio de referência calculada pelo Banco Central a partir das operações do
dia. Ela é publicada em vários boletins por dia útil; a oficial é o **boletim de fechamento**. A
API é pública e não pede chave: `olinda.bcb.gov.br`, serviço PTAX, recurso `CotacaoMoedaPeriodo`.

### Regras de negócio

| Situação                       | Regra                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Transação em BRL               | Não consulta nada: `amount_brl_cents = amount_cents`, `ptax_rate` nulo                                                |
| Dia útil                       | Usa a PTAX de fechamento do próprio dia                                                                               |
| Fim de semana ou feriado       | Usa a do **último dia útil anterior**; `ptax_quoted_on` mostra qual dia foi usado                                     |
| Data de hoje ou futura         | A PTAX ainda não fechou: a linha vira **inválida** ("cotação PTAX indisponível")                                      |
| API fora do ar após os retries | A **importação** falha e entra no [retry da fila](#retry-em-dois-níveis): o problema é de infraestrutura, não do dado |

Usamos a **PTAX de venda** para converter. A de compra também fica salva no cache.

A distinção entre as duas últimas linhas é importante. "Não existe cotação para esta data" é um
fato sobre o dado e não muda se tentarmos de novo. "Não consegui perguntar" é um problema
momentâneo e merece retentativa.

### Cache em três camadas

```mermaid
flowchart TD
    req["lote com N transações estrangeiras<br/>chaves (moeda, data) únicas"] --> mem{"memória<br/>do worker"}
    mem -->|todas encontradas| done([converte o lote])
    mem -->|faltam algumas| db{"tabela<br/>ptax_rates"}
    db -->|todas encontradas| done
    db -->|faltam algumas| api["API do Banco Central<br/>1 requisição por janela"]
    api --> resolve["resolveApplicableRates<br/>resolve cada dia da janela"]
    resolve --> save["salva em ptax_rates<br/>ON CONFLICT DO NOTHING"]
    save --> done
```

- **Memória:** cada processo do worker tem um cache próprio. É a camada mais rápida e evita até a ida ao banco.
- **Postgres (`ptax_rates`):** é compartilhado por todos os workers e sobrevive a reinícios. A tabela guarda fatos imutáveis ("a PTAX aplicável ao dia X é a publicada no dia Q"), então **nunca precisa ser invalidada**.
- **API:** só é chamada para o que falta. Uma falta para (USD, d) busca a janela `[d − 10 dias, d + 120 dias]` numa única requisição e resolve todos os dias dela. Um extrato com 2 anos em 7 moedas custou **49 requisições** no teste com a API real, em vez de ~5 mil.
  - Os 10 dias para trás cobrem fim de semana e feriado prolongado: o maior intervalo sem PTAX é o Carnaval.
  - A janela nunca passa de ontem, porque a PTAX de hoje ainda pode mudar.

### Conversão exata

[`convertToBrlCents`](packages/domain/src/exchange/exchange-rate.ts) multiplica centavos por
uma taxa com até 8 casas usando `BigInt` e arredonda _half-up_, afastando do zero.

- **Por que não `float`:** `0.29 * 100` dá `28.999999999999996` em ponto flutuante. Em valores grandes o erro aparece nos centavos.
- **Como o dinheiro é guardado:** sempre em **centavos inteiros**, `bigint` no banco.
- **Como a taxa é guardada:** como texto decimal, `numeric(18,8)` no banco. Ela nunca passa por `number`.

---

## Resiliência

### Retry em dois níveis

```mermaid
flowchart LR
    subgraph n1["Nível 1: dentro da tentativa (blips de segundos)"]
        direction LR
        http["fetch PTAX<br/>timeout 10 s"] -->|"falha transitória"| backoff["backoff exponencial<br/>com jitter<br/>até 4 tentativas"]
        backoff --> http
    end
    subgraph n2["Nível 2: na fila (quedas de minutos)"]
        direction LR
        main[["imports"]] -->|"falha transitória"| r1[["imports.retry.5s"]]
        r1 -->|"TTL expira"| main
        main -->|"2ª falha"| r2[["imports.retry.30s"]]
        r2 -->|"TTL expira"| main
        main -->|"3ª falha"| r3[["imports.retry.2m"]]
        r3 -->|"TTL expira"| main
        main -->|"esgotou"| dlq[["imports.dlq"]]
    end
    n1 -->|"esgotou: PtaxUnavailableError"| n2
```

**Nível 1, em processo** ([`retry.ts`](apps/worker/src/common/retry.ts) e [`bcb-ptax.client.ts`](apps/worker/src/exchange/adapters/bcb-ptax.client.ts)):

- **Tentativas:** cada chamada HTTP tem timeout próprio (`AbortSignal.timeout`) e é repetida até 4 vezes.
- **Espera:** cresce exponencialmente com _full jitter_, um valor aleatório entre 0 e `min(10 s, 500 ms × 2^n)`. O jitter evita que vários workers que falharam juntos voltem a bater na API no mesmo instante, o chamado "thundering herd".
- **O que é repetido:** só erros transitórios (rede, timeout, 5xx, 429). Um 4xx ou uma resposta fora do formato (validada com Zod) não melhora tentando de novo.

**Nível 2, na fila** ([`import-queue-topology.ts`](apps/worker/src/messaging/import-queue-topology.ts)): para quedas mais longas, segurar a
mensagem dentro do worker por minutos seria ruim, porque ele ficaria parado. Em vez disso, a mensagem vai
para uma **fila de retry com TTL**:

- **Como volta:** cada fila de retry tem `x-message-ttl` e `x-dead-letter-routing-key: imports`. Quando o TTL expira, o próprio RabbitMQ devolve a mensagem para a fila principal. Não precisa de plugin nem de agendador.
- **Por que uma fila por nível de atraso:** com uma fila só e TTL por mensagem, o RabbitMQ só expira a mensagem da **cabeça** da fila. Uma mensagem de 2 min seguraria as de 5 s que chegaram depois dela (_head-of-line blocking_).
- **Contagem:** o número de retentativas viaja no header `x-retry-count`. Os atrasos são configuráveis em `IMPORT_RETRY_DELAYS_MS`.

### Transitório ou permanente?

[`isTransientError`](apps/worker/src/common/transient-error.ts) decide o destino de cada falha:

| Falha                                                    | Tipo        | Destino                                                              |
| -------------------------------------------------------- | ----------- | -------------------------------------------------------------------- |
| API PTAX fora do ar (após o nível 1)                     | transitória | fila de retry; esgotou: `failed` e DLQ                               |
| Conexão com o Postgres caiu (SQLSTATE `08xxx`, `57P01`)  | transitória | fila de retry                                                        |
| Excesso de conexões, deadlock (`53300`, `40P01`)         | transitória | fila de retry                                                        |
| Cabeçalho do CSV sem colunas obrigatórias                | permanente  | `failed` na hora                                                     |
| CSV malformado (aspas não fechadas), arquivo inexistente | permanente  | `failed` na hora                                                     |
| Payload do evento inválido                               | permanente  | DLQ na hora (não dá nem para achar a importação)                     |
| Linha inválida                                           | dado        | conta como inválida, vai para `import_errors`, a importação continua |

**Por que falha permanente não vai para a DLQ?** A DLQ é para o que **pode** dar certo se for
reprocessado depois, como quando a API voltar. Um cabeçalho errado vai falhar sempre. Para esse caso, o status
`failed` com a mensagem no banco já é a informação que o usuário precisa.

### Checkpoint transacional

```mermaid
sequenceDiagram
    participant W as worker (tentativa 1)
    participant P as PostgreSQL
    participant W2 as worker (tentativa 2)

    W->>P: BEGIN, COPY lote 1 (linhas 1-10.000), checkpoint total_rows = 10.000, COMMIT
    W->>P: BEGIN, COPY lote 2 (linhas 10.001-20.000), checkpoint total_rows = 20.000, COMMIT
    W->>P: BEGIN, COPY lote 3...
    Note over W: API PTAX cai, ROLLBACK do lote 3
    W->>P: status retrying
    Note over W2: 5 s depois, a mensagem volta da fila de retry
    W2->>P: claim, devolve checkpoint total_rows = 20.000
    W2->>W2: pula as linhas 1 a 20.000 do arquivo
    W2->>P: BEGIN, COPY lote 3 (linhas 20.001-30.000), checkpoint, COMMIT
    W2->>P: status completed
```

[`pg-copy-import-batch.writer.ts`](apps/worker/src/imports/adapters/pg-copy-import-batch.writer.ts) grava cada lote assim:

```sql
BEGIN;
COPY transactions (...) FROM STDIN;      -- linhas válidas do lote
COPY import_errors (...) FROM STDIN;     -- erros do lote
UPDATE imports SET total_rows = $3, valid_rows = $4, invalid_rows = $5
 WHERE id = $1 AND processing_token = $2; -- checkpoint (com fencing)
COMMIT;
```

Como os três passos são atômicos, o checkpoint **sempre** corresponde exatamente às linhas gravadas.
Se o worker morrer no meio, o banco desfaz o lote incompleto, e a próxima tentativa pula as linhas
já confirmadas.

- **O resultado:** retomar não duplica nem perde linhas.
- **Por que isso dispensa outras soluções:** não precisa apagar dados parciais (`DELETE`) nem de restrição única com `ON CONFLICT`, que o `COPY` não suporta.

### Token de fencing

O RabbitMQ garante entrega **pelo menos uma vez** (_at-least-once_), então uma mensagem pode chegar duas vezes. Os
casos possíveis:

- **Worker morreu antes do ack:** o broker reentrega a mensagem para outro worker.
- **Worker caiu entre republicar na fila de retry e dar ack:** a mensagem fica duplicada.

Para isso não corromper dados, cada _claim_ gera um `processing_token` novo, e o checkpoint só
grava se o token no banco ainda for o da tentativa:

```mermaid
sequenceDiagram
    participant A as tentativa A
    participant P as PostgreSQL
    participant B as tentativa B (entrega duplicada)

    A->>P: claim, token = t1
    A->>P: lote 1 com token t1: grava
    B->>P: claim, token = t2 (A perdeu a posse)
    A->>P: lote 2 com token t1: 0 linhas afetadas
    Note over A: ProcessingSupersededError, ROLLBACK e A para sem tocar no estado
    B->>P: retoma do checkpoint do lote 1 e conclui
```

O nome vem de sistemas distribuídos: o token é uma "cerca" que impede um processo antigo, que
ainda acha que é dono do recurso, de escrever por cima do novo.

### Publisher confirms e ordem do ack

Quando uma tentativa falha, o worker:

1. publica a cópia da mensagem na fila de retry ou na DLQ;
2. **espera a confirmação do broker** (`waitForConfirms` num `ConfirmChannel`);
3. só então dá `ack` na mensagem original.

Se o worker cair entre 2 e 3, a mensagem fica **duplicada**, o que é inofensivo graças ao fencing e
ao checkpoint. Na ordem inversa (ack antes de publicar), uma queda no meio **perderia** a mensagem.
Entre duplicar e perder, a escolha é duplicar. Se a própria republicação falhar, o worker faz
`nack` com `requeue` e a mensagem volta para a fila.

### Outbox transacional

O problema que ele resolve: gravar a importação no banco e publicar o evento no RabbitMQ são duas
operações em sistemas diferentes, sem transação que abranja os dois. Se o broker cair entre elas,
a importação fica gravada e o evento nunca sai.

```mermaid
sequenceDiagram
    participant A as api (upload)
    participant P as PostgreSQL
    participant R as OutboxRelay (na api)
    participant Q as RabbitMQ

    A->>P: BEGIN, INSERT imports, INSERT outbox_events, COMMIT
    Note over A,P: os dois entram ou nenhum entra
    A->>R: notify() (sem esperar)
    R->>P: SELECT ... WHERE published_at IS NULL FOR UPDATE SKIP LOCKED
    R->>Q: publica e espera a confirmação do broker
    alt broker confirmou
        R->>P: published_at = now()
    else broker fora ou timeout (5 s)
        R->>P: attempts + 1, last_error
        Note over R: tenta de novo no próximo ciclo (polling a cada 1 s)
    end
```

- **A garantia:** importação e evento são gravados na **mesma transação** ([`drizzle-import.repository.ts`](apps/api/src/imports/adapters/drizzle-import.repository.ts)). Ou os dois existem, ou nenhum.
- **Quem publica:** o [`OutboxRelay`](apps/api/src/outbox/outbox.relay.ts), dentro da api, é acionado logo após cada upload (latência mínima) e também por polling, que recupera o que ficou para trás se o broker estava fora ou a api reiniciou.
- **Várias réplicas da api:** `FOR UPDATE SKIP LOCKED` faz cada uma travar um lote diferente de eventos, sem esperar a outra e sem publicar o mesmo evento duas vezes. Há um teste de integração com dois relays concorrentes publicando 200 eventos.
- **Confirmação do broker:** o evento só é marcado como publicado depois que o RabbitMQ confirma. Com o broker fora, o cliente guarda a mensagem em memória e a promise fica pendente, então há um timeout de 5 s.
- **Consequência para o usuário:** com o RabbitMQ fora do ar, o upload **continua sendo aceito** (`202`) e a importação fica `pending` até o broker voltar. Testado na stack: broker parado, upload aceito, evento com tentativas e `last_error` registrados, e importação concluída quando o broker voltou.
- **Entrega pelo menos uma vez:** se a api cair depois de publicar e antes de marcar `published_at`, o evento sai de novo. É inofensivo, porque o worker já trata duplicatas (claim e fencing).

### Reprocessar a DLQ

Quando a causa de uma falha transitória é resolvida (a API do Banco Central voltou, por exemplo), as
mensagens paradas na DLQ podem ser devolvidas à fila:

```bash
pnpm replay:dlq --dry-run                # lista o que seria reprocessado, sem mudar nada
pnpm replay:dlq                          # reprocessa tudo
pnpm replay:dlq --import-id <uuid>       # só uma importação
pnpm replay:dlq --limit 10
```

O comando ([`dead-letter-replayer.ts`](apps/worker/src/messaging/dead-letter-replayer.ts)) faz, para cada mensagem, nesta ordem:

1. volta a importação de `failed` para `pending` **mantendo o checkpoint**, então ela retoma de onde parou;
2. republica na fila principal, sem os headers de falha e com a contagem de retentativas zerada, e espera a confirmação do broker;
3. só então tira a mensagem da DLQ (ack).

Por que essa ordem:

- **Se republicasse antes de voltar o status:** o worker poderia consumir a mensagem enquanto a importação ainda estava `failed`, ignorá-la como "já terminou", e o evento se perderia.
- **Se cair no meio:** a importação fica `pending` e a mensagem continua na DLQ. Como `pending` também conta como "pronta", rodar o comando de novo resolve, ou seja, o comando é idempotente.

Mensagens que não fazem sentido reprocessar são tratadas assim:

| Situação da mensagem         | O que acontece                             |
| ---------------------------- | ------------------------------------------ |
| Importação já concluída      | Descartada da DLQ (o evento é obsoleto)    |
| Importação não existe mais   | Descartada da DLQ                          |
| Importação em andamento      | Mantida na DLQ                             |
| Payload inválido             | Mantida na DLQ (precisa de análise humana) |
| Fora do filtro `--import-id` | Mantida na DLQ                             |

Na stack real, a importação que eu deixei falhar na demonstração de queda (4 tentativas, na DLQ)
foi reprocessada e **concluiu na 5ª tentativa**. Há também um teste de integração do ciclo
completo: falha, DLQ, API volta, reprocessamento e conclusão com as linhas certas, sem duplicata.

### O que acontece quando...

| Cenário                                           | Comportamento                                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A API do BC fica fora por segundos                | Nível 1 resolve: a importação nem percebe                                                                                    |
| A API do BC fica fora por minutos                 | Status `retrying`; retentativas em 5 s, 30 s e 2 min, retomando do checkpoint                                                |
| A API do BC fica fora por horas                   | Esgota as tentativas: `failed`, com a mensagem na `imports.dlq`; quando a API voltar, `pnpm replay:dlq` retoma do checkpoint |
| O worker morre no meio de um arquivo              | O lote em andamento sofre rollback; o RabbitMQ reentrega a mensagem; o novo claim retoma do checkpoint                       |
| O mesmo evento chega duas vezes                   | Se a importação já terminou, a cópia é ignorada; se está em andamento, o fencing impede gravação dupla                       |
| O RabbitMQ está fora quando a api recebe o upload | Upload aceito (`202`); o evento fica no [outbox](#outbox-transacional) e é publicado quando o broker voltar                  |
| O RabbitMQ ainda não aceita conexões na subida    | O healthcheck `check_port_connectivity` segura api e worker até a porta AMQP estar pronta                                    |
| O Postgres cai durante o processamento            | Erro de conexão é transitório: a mensagem vai para a fila de retry                                                           |
| O arquivo tem linhas inválidas                    | Cada campo com problema vira um registro em `import_errors`; as linhas válidas são gravadas                                  |
| O arquivo é todo inválido                         | Os erros também contam para o tamanho do lote, então a memória continua limitada                                             |
| O upload passa do limite (2 GiB)                  | O stream é abortado, o arquivo parcial é apagado e a api responde `413`                                                      |

---

## Relatórios

Depois que uma importação termina, dois relatórios ficam disponíveis. Antes disso a api responde
`409`, porque os totais de uma importação em andamento ainda vão mudar e o relatório seria
enganoso. Os dois leem um resumo pré-calculado, e não as transações.

### Resumo pré-calculado

Uma importação concluída é imutável. Então, em vez de agregar milhões de transações a cada
chamada, o worker agrega **uma vez**, ao concluir, e grava o resultado em `import_summary_lines`:
uma linha por mês × categoria × moeda, cerca de 1.500 linhas por importação.

- **Atomicidade:** o resumo é gravado **na mesma transação** que marca a importação como `completed`, protegida pelo token de fencing ([`drizzle-import-status.repository.ts`](apps/worker/src/imports/adapters/drizzle-import-status.repository.ts)). Por isso "concluída" e "resumo existe" nunca divergem.
- **Por que créditos e débitos ficam separados:** eles são **somáveis** entre linhas. O total de créditos de um mês é a soma das linhas daquele mês, o que não daria para calcular guardando só o saldo.
- **Categoria nula:** a chave única usa `NULLS NOT DISTINCT` (Postgres 15+), então categoria nula conta como "sem categoria" e não como valor desconhecido.
- **Migração:** ela faz o backfill do resumo das importações concluídas antes dela existir.

| Relatório da importação de 5M de linhas | Antes (agregando transações) | Depois (lendo o resumo) |
| --------------------------------------- | ---------------------------: | ----------------------: |
| `GET /imports/:id/report`               |                  3,3 a 5,7 s |               7 a 25 ms |
| `GET /imports/:id/report.csv`           |                       ~0,8 s |                   25 ms |

Os totais conferem com a versão anterior, centavo por centavo. O custo foi movido para o worker,
que agrega uma vez no fim do processamento. A seção de [otimização de queries](#otimização-de-queries)
mede essa agregação.

### Consolidado em JSON: uma passada com `GROUPING SETS`

`GET /imports/:id/report` devolve os totais em reais (créditos, débitos e saldo) por mês, por
categoria, por moeda e no geral. Em vez de quatro consultas, uma só calcula os quatro
agrupamentos sobre o resumo ([`report-queries.ts`](apps/api/src/imports/reports/adapters/report-queries.ts)):

```sql
SELECT GROUPING(month) AS without_month, GROUPING(category) AS without_category, ...,
       sum(transactions), sum(credits_brl_cents) AS credits, sum(debits_brl_cents) AS debits
FROM import_summary_lines
WHERE import_id = $1
GROUP BY GROUPING SETS ((month), (category), (currency), ())
```

A agregação feita pelo worker, sobre as transações, usa `FILTER` para separar créditos e débitos
numa passada só:

```sql
SELECT date_trunc('month', occurred_on)::date AS month, category, currency, count(*),
       sum(amount_brl_cents) FILTER (WHERE amount_brl_cents > 0) AS credits_brl_cents,
       sum(amount_brl_cents) FILTER (WHERE amount_brl_cents < 0) AS debits_brl_cents,
       sum(amount_cents) AS net_original_cents
FROM transactions WHERE import_id = $1
GROUP BY 1, 2, 3
```

- **`GROUPING SETS`:** o Postgres lê as linhas **uma vez** e mantém uma tabela hash por agrupamento. No plano isso aparece como `MixedAggregate`. O conjunto vazio `()` é o total geral.
- **`GROUPING(coluna)`:** retorna `1` quando a coluna não faz parte do agrupamento daquela linha. É assim que o código separa as linhas do resultado em mês, categoria, moeda e total.
- **`FILTER (WHERE ...)`:** soma créditos e débitos na mesma passada, sem `CASE WHEN` nem subconsultas.
- **Números grandes:** somas de `bigint` chegam do driver `pg` como texto, para não perder precisão. O código só converte para `number` se o valor couber em `Number.MAX_SAFE_INTEGER`; senão lança erro.

### Detalhado em CSV: `COPY ... TO STDOUT` direto para a resposta

`GET /imports/:id/report.csv` traz uma linha por mês × categoria × moeda, com valores em reais
com 2 casas, pronta para planilha. O caminho dos dados:

```mermaid
flowchart LR
    pg[("PostgreSQL<br/>COPY (SELECT ...) TO STDOUT")] -->|pg-copy-streams| api["api<br/>pipeline(copyStream, response)"]
    api -->|"Transfer-Encoding: chunked"| client([cliente])
```

- **Memória na api:** nada é montado nela. O Postgres gera o CSV (com cabeçalho, aspas e `NULL` corretos) e os bytes passam pela api em stream, com backpressure se o cliente for lento.
- **Ordem das validações:** a importação é validada **antes** do primeiro byte (404 e 409). Depois que os cabeçalhos HTTP saem, um erro só pode interromper a conexão.
- **Cliente que desconecta no meio:** o `pipeline` falha, o `COPY` fica pela metade e a conexão é **descartada** (`client.release(erro)`), em vez de voltar ao pool num estado incerto.
- **`COPY` não aceita parâmetros (`$1`):** o id entra como literal escapado pelo driver (`client.escapeLiteral`), além de já chegar validado como UUID. Um teste de integração tenta `x' OR '1'='1` e confirma que vira apenas um UUID inválido.

---

## Otimização de queries

A pergunta: **qual índice a tabela `transactions` precisa?** Toda consulta pesada nela filtra por
`import_id`. Medi três vezes, com a tabela crescendo, e cada rodada ensinou algo diferente.

### Método

[`scripts/explain-report.mts`](scripts/explain-report.mts) (`pnpm explain:report`) mede a consulta real, importada do mesmo módulo que
o código usa. Hoje é a agregação do resumo, que o worker roda ao concluir uma importação.

- **Isolamento:** cada cenário roda numa transação terminada em `ROLLBACK`. O índice em teste existe só durante a medição.
- **Preparação:** antes de medir, `VACUUM (ANALYZE)` atualiza as estatísticas do planner e o mapa de visibilidade, que o index-only scan precisa.
- **Repetição:** uma execução de aquecimento e depois 5 com `EXPLAIN (ANALYZE, BUFFERS)`. O tempo reportado é a mediana.
- **Parâmetros do planner:** `--set random_page_cost=1.1` aplica um ajuste só na sessão da medição.
- **Métrica principal: páginas lidas.** A máquina estava sob carga de outros processos (load average entre 20 e 40), então os tempos oscilam. O número de páginas de 8 KB que o Postgres leu não depende disso.

Os cenários comparados são: sem índice, B-tree `(import_id)` e um índice de cobertura
`(import_id, occurred_on) INCLUDE (category, currency, amount_cents, amount_brl_cents)`, que
permite responder só pelo índice (index-only scan).

### Rodada 1: 7M e 13M de linhas, consulta de 1M

Primeira versão, quando o relatório agregava as transações a cada chamada (planos no commit
[`38c3126`](https://github.com/lucasreali/extrato-pipeline/tree/38c3126/docs/explain)):

| Cenário    | Leitura          | Páginas (7M na tabela) | Páginas (13M) | Tamanho do índice (13M) |
| ---------- | ---------------- | ---------------------: | ------------: | ----------------------: |
| Sem índice | Seq Scan         |                119.533 |       221.672 |                       — |
| B-tree     | Bitmap Heap Scan |                 17.882 |        17.882 |                   87 MB |
| Cobertura  | Index Only Scan  |                 10.097 |        10.097 |                  885 MB |

- **Sem índice:** o custo cresce com **todas** as importações. Com 13M de linhas, o Postgres leu a tabela inteira e descartou 12 milhões (`Rows Removed by Filter`).
- **Com o B-tree:** o custo só depende da importação consultada. O `COPY` grava cada importação em páginas contíguas, e o bitmap scan lê ~17 mil delas.
- **Cobertura:** lê menos páginas, mas ocupa 10 vezes mais espaço que o B-tree e quase não ganha tempo. Depois de achar as linhas, o custo que domina é agregar 1M delas.

### Rodada 2: 41M de linhas, e o planner deixou de usar o índice

Com a tabela em 41M de linhas, a mesma consulta para a mesma importação de 1M **ignorou o
B-tree** e leu a tabela inteira ([planos](docs/explain/importacao-1m/)). Forçando o índice
(`enable_seqscan = off`) para entender:

| Plano                        | Custo estimado pelo planner | Páginas lidas |    Tempo |
| ---------------------------- | --------------------------: | ------------: | -------: |
| Escolha do planner: Seq Scan |                     983.923 |       699.192 | 7.165 ms |
| Índice forçado: Bitmap Scan  |                   1.019.210 |        17.969 |   384 ms |

O planner estimou o caminho pelo índice como 4% mais caro quando ele era **18 vezes mais rápido**. Dois motivos:

- **Linhas supostamente espalhadas:** o modelo de custo supõe que as linhas encontradas estão espalhadas pela tabela. Os UUIDs aleatórios dão `correlation` de 0,19 entre o valor e a posição física, e o planner não enxerga que o `COPY` gravou cada importação em sequência.
- **`random_page_cost` padrão de 4:** esse valor diz ao planner que uma leitura aleatória custa 4 vezes uma sequencial. Faz sentido em disco magnético, não em SSD.

Com **`random_page_cost = 1.1`**, o valor usual para SSD, o planner passou a escolher o índice
sozinho ([planos](docs/explain/importacao-1m-ssd/)):

| Importação medida   | Cenário    | `random_page_cost` 4 (padrão) | `random_page_cost` 1.1                   |
| ------------------- | ---------- | ----------------------------- | ---------------------------------------- |
| 1M (2,4% da tabela) | Sem índice | Seq Scan, 699 mil páginas     | Seq Scan, 699 mil páginas, 2,1 s         |
| 1M                  | B-tree     | **Seq Scan**, 699 mil páginas | **Index Scan, 18,7 mil páginas, 298 ms** |
| 1M                  | Cobertura  | Index Only, 12,1 mil páginas  | Index Only, 12,3 mil páginas, 358 ms     |
| 5M (12% da tabela)  | B-tree     | Seq Scan, 699 mil páginas     | Seq Scan, 699 mil páginas, 2,7 s         |
| 5M                  | Cobertura  | Index Only, 49,8 mil páginas  | Index Only, 49,7 mil páginas, 467 ms     |

O compose agora sobe o Postgres com `random_page_cost=1.1`.

Para uma importação de 5M, que é 12% da tabela, o planner ainda prefere ler tudo. Quando a
consulta precisa de uma fração grande da tabela, ler em sequência compete com ir pelo índice.
Só o índice de cobertura acelera esse caso, e ele já ocupa **2,8 GB** com 41M de linhas.

### O custo do outro lado: índice encarece a escrita

Cada linha gravada por `COPY` também precisa entrar em cada índice da tabela. Importando o mesmo
arquivo de 1M de linhas, alternando os cenários em duas rodadas:

| Índices em `transactions` | Rodada 1 | Rodada 2 | Custo na ingestão |
| ------------------------- | -------: | -------: | ----------------: |
| Nenhum                    |   17,5 s |   17,5 s |                 — |
| B-tree `(import_id)`      |   17,4 s |   17,9 s |               ~1% |
| Cobertura                 |   20,7 s |   23,1 s |              ~25% |

### Decisão

Fica **só o B-tree `(import_id)`**
([migração `0003`](packages/database/drizzle/0003_transactions_import_id_idx.sql)), com
`random_page_cost=1.1`:

- **Frequência da consulta:** a agregação pesada roda **uma vez por importação**, no fim do processamento, porque o relatório lê o [resumo pré-calculado](#resumo-pré-calculado). Numa importação de 5M, que leva ~2 minutos, os 2,7 s do pior caso são ~2% do total.
- **O que o de cobertura custaria:** ~25% em **toda** ingestão e 2,8 GB de disco, para acelerar algo que roda uma vez.
- **Escala:** com o B-tree, consultas por importação escalam com o tamanho dela, e não com o da tabela.
- **Delete em cascata:** o índice também atende o `ON DELETE CASCADE` de `imports`. Sem ele, apagar uma importação varreria a tabela inteira.

---

## Benchmark

A pergunta: **a memória do worker realmente fica constante, qualquer que seja o tamanho do arquivo?**
A resposta é sim, mas o primeiro número medido enganava, e entender por quê foi a parte mais
instrutiva do projeto.

### Método

[`scripts/benchmark.mts`](scripts/benchmark.mts) (`pnpm benchmark`) roda na stack do `docker compose`:

1. **Processo novo:** recria o container do worker, para o pico de memória ser só daquela rodada.
2. **Upload:** envia o arquivo pela api em stream, como um cliente real.
3. **Amostragem:** a cada 500 ms, lê o **RSS do processo Node** (`VmRSS` em `/proc/1/status`) e o progresso da importação.
4. **Pico:** no fim, lê o `VmHWM`, o pico de RSS registrado pelo kernel, e gera a tabela e os gráficos SVG em [`docs/benchmark/`](docs/benchmark/).

**Por que RSS do processo e não a memória do container:** a memória do container inclui o cache
de páginas do kernel, que cresce ao ler um arquivo de 298 MB e não é memória do Node. O RSS é a
memória física de fato ocupada pelo processo.

Arquivos gerados com `pnpm generate:csv` (seed 42, 10% em moeda estrangeira, 0,1% de linhas
inválidas). O cache de cotações já estava no Postgres, então o benchmark mede o pipeline e não a
API do Banco Central.

### Resultados

| Rodada                         |    Linhas | Arquivo | Processamento | Linhas/s | RSS parado | Pico de RSS |
| ------------------------------ | --------: | ------: | ------------: | -------: | ---------: | ----------: |
| 1M, lote 10.000, sem limite    | 1.000.000 |   60 MB |        23,0 s |   43.537 |     114 MB |      327 MB |
| 5M, lote 10.000, sem limite    | 5.000.000 |  298 MB |       125,1 s |   39.981 |     115 MB |      333 MB |
| 1M, lote 10.000, limite 256 MB | 1.000.000 |   60 MB |        28,5 s |   35.148 |     101 MB |      135 MB |
| 5M, lote 10.000, limite 256 MB | 5.000.000 |  298 MB |       138,2 s |   36.172 |     101 MB |      143 MB |
| 1M, lote 1.000, limite 256 MB  | 1.000.000 |   60 MB |        31,6 s |   31.673 |     100 MB |      116 MB |
| 1M, lote 50.000, limite 256 MB | 1.000.000 |   60 MB |        22,9 s |   43.706 |     100 MB |      176 MB |

![A memória não cresce com o tamanho do arquivo](docs/benchmark/memory-by-file-size.svg)

**1. A memória não cresce com o arquivo.** Com 5 vezes mais linhas (298 MB de CSV), o pico subiu
6 MB sem limite e 8 MB com limite. As linhas do gráfico sobem no começo e ficam planas até o fim.
É o [backpressure](#streaming-e-memória-constante) funcionando: nunca há mais de um lote em memória.

**2. Os 330 MB sem limite não são o que o worker precisa.** Rodando o mesmo arquivo com o
container limitado a 256 MB, o pico foi **135 MB, 34 MB acima do worker parado**. A diferença
está no V8:

```bash
$ docker compose exec worker node -p 'require("v8").getHeapStatistics().heap_size_limit / 2**20'
2240   # sem limite no container
259    # com WORKER_MEMORY_LIMIT=256m
```

- **O que o V8 decide na subida:** o Node dimensiona o heap pelo limite de memória do cgroup **no momento em que inicia**. Sem limite, ele se permite 2,2 GB.
- **Consequência:** com tanto espaço, o coletor de lixo é preguiçoso e deixa lixo acumular até ~330 MB antes de limpar. Não é vazamento, porque a linha fica plana. É o V8 usando memória que acredita estar sobrando.
- **Com o limite na subida:** o heap máximo cai para 259 MB, a coleta fica mais frequente e o consumo real aparece.

**Um erro meu no primeiro desenho do teste:** apliquei o limite com `docker update` com o worker
já rodando. O V8 já tinha decidido 2,2 GB de heap, passou de 256 MB e foi **morto pelo kernel
(OOM)**. Por isso o compose aceita `WORKER_MEMORY_LIMIT`, aplicado na criação do container. Em
produção, o limite de memória do container (ou `--max-old-space-size`) deve estar definido
**desde a subida**, senão o processo não sabe que precisa economizar.

![Quem define a memória é o tamanho do lote](docs/benchmark/memory-by-batch-size.svg)

**3. Quem define a memória é o tamanho do lote.** Mesmo arquivo de 1M de linhas, mesmo limite:

| Lote   | Acima do worker parado | Linhas/s |
| ------ | ---------------------: | -------: |
| 1.000  |                 +16 MB |   31.673 |
| 10.000 |                 +34 MB |   35.148 |
| 50.000 |                 +76 MB |   43.706 |

É uma troca: lotes maiores fazem menos transações e idas ao banco, então tendem a dar mais vazão,
mas ocupam mais memória e uma retentativa refaz mais linhas. O padrão de 10.000 fica no meio.
`COPY_BATCH_SIZE` é configurável.

### Ressalva sobre os tempos

A máquina das medições (10 CPUs) estava sob carga de outros processos, com load average entre 28
e 57 durante as rodadas. Por isso **os tempos e as vazões são pessimistas e ruidosos**: a mesma
rodada de 1M variou de 16 s a 23 s em execuções diferentes ao longo do projeto. As conclusões
sobre **memória** não dependem disso, porque o RSS não muda com a carga da CPU. Já as diferenças
de vazão entre linhas da tabela (por exemplo, com e sem limite) estão dentro do ruído e não devem
ser lidas como efeito do limite.

### Como reproduzir

```bash
docker compose up -d --build --wait
pnpm generate:csv --rows 1000000 --out data/extrato-1000000.csv
pnpm generate:csv --rows 5000000 --out data/extrato-5000000.csv

# Cada --run é arquivo[:batch=N][:mem=LIMITE]
pnpm benchmark --run data/extrato-1000000.csv --run data/extrato-5000000.csv \
  --run data/extrato-1000000.csv:mem=256m --run data/extrato-5000000.csv:mem=256m \
  --run data/extrato-1000000.csv:batch=1000:mem=256m --run data/extrato-1000000.csv:batch=50000:mem=256m

# Só regerar tabela e gráficos a partir de um resultado salvo
pnpm benchmark --from docs/benchmark/results.json
```

---

## Modelo de dados

```mermaid
erDiagram
    imports ||--o{ transactions : "tem"
    imports ||--o{ import_errors : "tem"
    imports ||--o{ import_summary_lines : "resumo"
    transactions }o--o| ptax_rates : "convertida por (moeda, data)"

    imports {
        uuid id PK
        varchar original_filename
        text storage_key "chave no armazenamento (não exposta)"
        bigint size_bytes
        enum status "pending, processing, retrying, completed, failed"
        int total_rows "checkpoint"
        int valid_rows "checkpoint"
        int invalid_rows "checkpoint"
        int attempts
        uuid processing_token "fencing (não exposto)"
        text error_message
        timestamptz created_at
        timestamptz started_at
        timestamptz finished_at
    }

    transactions {
        bigint id PK "identity"
        uuid import_id FK
        int row_number "linha no arquivo"
        varchar external_id
        date occurred_on
        text description
        bigint amount_cents "moeda original"
        char currency
        varchar category
        bigint amount_brl_cents "convertido"
        numeric ptax_rate "18,8; nulo para BRL"
        date ptax_quoted_on "dia da cotação usada"
    }

    import_errors {
        bigint id PK "identity"
        uuid import_id FK
        int row_number
        varchar field
        text value "até 200 caracteres"
        text reason
    }

    ptax_rates {
        char currency PK
        date reference_date PK "dia consultado"
        date quoted_on "dia útil cuja PTAX vale"
        numeric buy_rate
        numeric sell_rate
    }

    import_summary_lines {
        uuid import_id FK
        date month
        varchar category "nula = sem categoria"
        char currency
        int transactions
        bigint credits_brl_cents
        bigint debits_brl_cents
        bigint net_original_cents
    }

    outbox_events {
        bigint id PK
        varchar event_type
        jsonb payload
        timestamptz created_at
        timestamptz published_at "nulo = pendente"
        int attempts
        text last_error
    }
```

Escolhas de modelagem:

- **Dinheiro em `bigint` de centavos:** soma e comparação exatas, sem os problemas de `float`. `numeric` também seria exato, mas é mais lento em agregações.
- **Taxa em `numeric(18,8)`:** exata e com precisão suficiente para o iene (`0.03374`).
- **`GENERATED ALWAYS AS IDENTITY`:** é a forma padrão SQL de gerar ids e substitui o antigo `serial`.
- **`row_number`:** permite apontar ao usuário a linha exata do arquivo que gerou cada transação ou erro.
- **Índices mínimos:** `transactions` tem um único índice secundário, `(import_id)`, escolhido por medição (veja [otimização de queries](#otimização-de-queries)). `import_errors` tem `(import_id, id)`, que é o que a paginação usa. Numa tabela que recebe milhões de linhas por `COPY`, cada índice é custo em toda escrita, então só entra o que se paga.
- **Migrações:** são geradas pelo `drizzle-kit` a partir do schema em TypeScript e aplicadas por um container `migrate` antes de api e worker subirem.

---

## API HTTP

### `POST /imports`

Recebe o CSV como **corpo bruto** `text/csv`, sem multipart. O próprio request é o stream que vai para o disco.

```bash
curl -T extrato.csv -H 'Content-Type: text/csv' 'http://localhost:3000/imports?filename=extrato.csv'
```

```json
{
  "id": "e765f1bf-385b-4694-b22e-c0a1cc551c6f",
  "status": "pending",
  "originalFilename": "extrato.csv",
  "sizeBytes": 11788324,
  "totalRows": 0,
  "validRows": 0,
  "invalidRows": 0,
  "attempts": 0,
  "errorMessage": null,
  "createdAt": "2026-11-28T22:55:32.793Z",
  "startedAt": null,
  "finishedAt": null
}
```

| Status | Quando                                                    |
| ------ | --------------------------------------------------------- |
| `202`  | Arquivo aceito; o processamento acontece em segundo plano |
| `400`  | Arquivo vazio                                             |
| `413`  | Arquivo acima de `MAX_UPLOAD_BYTES` (2 GiB por padrão)    |
| `415`  | `Content-Type` diferente de `text/csv`                    |

### `GET /health`

`200 {"status":"ok"}` quando a api aceita conexões e o Postgres responde; `503` se o banco não responder. Usado pelo healthcheck do compose.

### `GET /imports/:id`

Status e contadores. Durante o processamento, os contadores avançam a cada lote gravado.

### `GET /imports/:id/errors?limit=100&cursor=0`

```json
{
  "items": [
    {
      "rowNumber": 82,
      "field": "date",
      "value": "2024-02-30",
      "reason": "data inválida, use YYYY-MM-DD"
    },
    {
      "rowNumber": 84,
      "field": "currency",
      "value": "REAL",
      "reason": "moeda não suportada (sem cotação PTAX)"
    }
  ],
  "nextCursor": "2"
}
```

A paginação é por **cursor (keyset)**: `WHERE import_id = $1 AND id > $cursor ORDER BY id LIMIT n`,
servida pelo índice `(import_id, id)`.

- **Por que não `OFFSET`:** a página 1.000 de um relatório grande faria o banco ler e descartar 100 mil linhas. Com o cursor, o índice vai direto ao ponto e o custo por página é constante.
- **Como saber se há próxima página:** buscamos `limit + 1` registros, o que evita um `COUNT(*)`.

### `GET /imports/:id/report`

Totais em centavos de real. Responde `409` se a importação não estiver `completed`. Trecho real
da resposta para a importação de 5M de linhas, com um item de cada lista:

```json
{
  "importId": "5da8951b-20ce-45aa-8e61-4cde79beca31",
  "totals": {
    "transactions": 4994945,
    "creditsBrlCents": 499592844896,
    "debitsBrlCents": -567258136196,
    "netBrlCents": -67665291300
  },
  "byMonth": [
    {
      "month": "2023-01",
      "transactions": 212441,
      "creditsBrlCents": 21242565677,
      "debitsBrlCents": -24076710524,
      "netBrlCents": -2834144847
    }
  ],
  "byCategory": [
    {
      "category": "alimentação",
      "transactions": 624747,
      "creditsBrlCents": 62215786364,
      "debitsBrlCents": -71011654801,
      "netBrlCents": -8795868437
    }
  ],
  "byCurrency": [
    {
      "currency": "USD",
      "transactions": 71928,
      "creditsBrlCents": 27599643249,
      "debitsBrlCents": -31780190116,
      "netBrlCents": -4180546867,
      "netOriginalCents": -800950418
    }
  ]
}
```

Em USD, o saldo na moeda original (`netOriginalCents`: US$ -8,0 milhões) e o convertido
(`netBrlCents`: R$ -41,8 milhões) dão uma taxa média de ~5,22: cada transação foi convertida pela
PTAX do próprio dia, e não por uma taxa única.

### `GET /imports/:id/report.csv`

Mês × categoria × moeda, em reais com 2 casas, em stream. Responde `409` se a importação não estiver `completed`.

```csv
month,category,currency,transactions,amount_original,amount_brl
2023-01,,AUD,411,-48680.78,-175429.45
2023-01,,BRL,23713,-2402589.32,-2402589.32
2023-01,,CAD,398,-132011.92,-509776.44
```

---

## Organização do código

```
apps/
  api/                 NestJS HTTP
    src/imports/       controller, service, portas e adapters (Drizzle, RabbitMQ), relatórios
    src/storage/       FileStorage: gravação do upload em stream com limite de bytes
  worker/              NestJS microservice (RabbitMQ)
    src/imports/       consumer, ImportProcessor (pipeline), checkpoint e COPY
    src/exchange/      PTAX: cliente HTTP, cache em camadas, conversor BRL
    src/messaging/     topologia de filas, retry e DLQ
    src/common/        retry com backoff, classificação de erros
packages/
  domain/              regras de negócio puras, sem framework (validação, câmbio, contratos)
  database/            schema Drizzle, migrações, DatabaseModule compartilhado
scripts/               gerador de CSV sintético
```

### Camadas e dependências

```mermaid
flowchart TD
    subgraph app["apps (NestJS)"]
        controller["controllers e consumers<br/>(entrada: HTTP, RabbitMQ)"]
        service["serviços de aplicação<br/>ImportsService, ImportProcessor"]
        ports["portas (classes abstratas)<br/>ImportBatchWriter, PtaxQuoteSource, ..."]
        adapters["adapters<br/>Drizzle, pg-copy-streams, fetch, amqplib"]
    end
    domain["packages/domain<br/>validação, câmbio, contratos de evento<br/>zero dependência de framework"]

    controller --> service
    service --> ports
    adapters -.->|implementa| ports
    service --> domain
    adapters --> domain
```

- **Domínio sem framework:** o `package.json` do `domain` só depende de `zod`, usado no contrato do evento. As regras rodam e são testadas em milissegundos, sem subir Nest nem banco. O pnpm em modo estrito garante que ninguém importe por acidente algo não declarado. Isso aconteceu duas vezes durante o desenvolvimento e o build falhou nas duas.
- **Portas como classes abstratas:** no Nest, uma classe abstrata serve ao mesmo tempo de interface e de token de injeção (`{ provide: ImportBatchWriter, useClass: PgCopyImportBatchWriter }`). Nos testes unitários, os fakes estendem a mesma classe, sem mocks frágeis.
- **Validação escrita à mão no caminho quente:** `validateTransactionRow` roda milhões de vezes por importação e valida e converte numa passada só. O Zod fica nas fronteiras de baixo volume: variáveis de ambiente, payload do evento e resposta da API PTAX.

---

## Testes

```mermaid
flowchart TB
    e2e["Integração com RabbitMQ + Postgres reais<br/>worker Nest de verdade, API PTAX simulada por HTTP local<br/>retry, DLQ, retomada sem duplicar"]
    int["Integração com Postgres real<br/>COPY, checkpoint, import_errors, cache PTAX, paginação, relatórios"]
    unit["Unitários (159)<br/>domínio, processador, consumer, cliente HTTP, retry, cache, relatórios"]
    e2e --- int --- unit
```

| Nível          | Ferramenta              | O que garante                                                                                              |
| -------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| Unitário       | Vitest                  | Regras de domínio, roteamento de retry e DLQ, retomada do checkpoint, fencing, backoff, parse da API       |
| Integração     | Testcontainers Postgres | SQL de verdade: `COPY` com aspas e quebras de linha, transação do checkpoint, cache PTAX persistido        |
| Integração E2E | Testcontainers RabbitMQ | Mensagem passando pelas filas de retry com TTL de verdade, DLQ com headers, worker subido como em produção |

Alguns testes que valem a leitura:

- [`import-processor.spec.ts`](apps/worker/src/imports/import-processor.spec.ts): retomada após falha no 3º lote e entrega duplicada assumindo no meio (fencing).
- [`retry-flow.int-spec.ts`](apps/worker/src/messaging/retry-flow.int-spec.ts): a API PTAX responde 503 duas vezes; a importação passa por duas filas de retry e conclui com as 4 linhas, sem duplicata.
- [`exchange-rate.spec.ts`](packages/domain/src/exchange/exchange-rate.spec.ts): fim de semana, Carnaval e arredondamento exato onde `float` erraria.
- [`csv-generator.spec.ts`](scripts/csv-generator.spec.ts): o domínio classifica cada linha gerada exatamente como o gerador marcou.

**Por que Testcontainers e não mocks de banco?** Os bugs que importam aqui estão justamente na
integração. Exemplos: o escape de aspas no `COPY`, a semântica de `NULL` no formato CSV, o
`x-dead-letter-routing-key` devolvendo a mensagem à fila certa. Um mock só repetiria o que eu
acho que o Postgres e o RabbitMQ fazem.

---

## CI e Docker

**GitHub Actions** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) roda três jobs em paralelo a cada push:

1. **Qualidade:** Biome com `--error-on-warnings` (anotações no PR), `typecheck`, testes unitários e build.
2. **Integração:** Testcontainers, usando o Docker que já vem no runner.
3. **Docker:** `docker compose build` das imagens.

**Dockerfile multi-stage** com três alvos (`api`, `worker`, `migrate`):

- **Cache de dependências:** `pnpm fetch` baixa as dependências só a partir do lockfile. Essa camada fica em cache enquanto o lockfile não muda, mesmo com o código mudando.
- **Imagens enxutas:** `pnpm deploy --prod` gera, para cada app, uma pasta só com as dependências de produção dele.
- **Segurança:** os containers rodam como o usuário `node`, sem root.

**Compose**:

- **Ordem de subida:** `migrate` roda antes de api e worker (`service_completed_successfully`).
- **Healthchecks reais:** `pg_isready` no Postgres, `check_port_connectivity` no RabbitMQ e `GET /health` na api (Nest aceitando conexões e banco respondendo). Assim `docker compose up --wait` só retorna quando a api pode receber upload. Sem o da api, o primeiro upload logo após a subida chegava a falhar.
- **Arquivos:** um volume compartilhado guarda os uploads.
- **Variáveis para experimentos:** `API_PORT`, `POSTGRES_PORT`, `PTAX_BASE_URL`, `IMPORT_RETRY_DELAYS_MS`, `COPY_BATCH_SIZE` e `WORKER_MEMORY_LIMIT` podem ser sobrescritas na linha de comando, por exemplo `WORKER_MEMORY_LIMIT=256m docker compose up -d worker`.

---

## Decisões técnicas

Cada decisão com as alternativas consideradas e o motivo da escolha.

| Decisão                                                       | Alternativas                                                     | Por quê                                                                                                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload como corpo bruto `text/csv`                            | multipart (multer)                                               | O request já é o stream; sem dependência e sem buffer intermediário. Multipart só faz sentido com vários campos                              |
| `COPY FROM STDIN` em lotes                                    | `INSERT` em lote, `COPY` único                                   | Ordem de grandeza mais rápido que `INSERT`; lotes dão progresso, transações curtas e retomada                                                |
| Checkpoint na mesma transação do lote                         | `DELETE` dos parciais, `ON CONFLICT`                             | Retomada exata sem apagar nada; `COPY` não suporta `ON CONFLICT`; `DELETE` precisaria de índice e varreria milhões de linhas                 |
| Token de fencing                                              | lock pessimista, lease com expiração                             | Simples, sem relógio nem heartbeat; protege contra entrega duplicada do RabbitMQ                                                             |
| Fila de retry por nível com TTL                               | plugin delayed-message, TTL por mensagem, `setTimeout` no worker | Recurso nativo do RabbitMQ; sem head-of-line blocking; o worker não fica parado esperando                                                    |
| DLQ só para falha transitória esgotada                        | DLQ para toda falha                                              | A DLQ é para o que pode ser reprocessado; falha permanente já está explicada no status                                                       |
| PTAX por janela com cache persistente                         | uma requisição por dia, cache só em memória                      | 49 requisições em vez de ~5 mil; cotação publicada é imutável, então o cache nunca invalida                                                  |
| Dinheiro em centavos `bigint` e conversão com `BigInt`        | `float`, `numeric` em tudo                                       | Exato e rápido; `float` erra centavos                                                                                                        |
| Validação escrita à mão no caminho quente, Zod nas fronteiras | Zod em tudo, TypeBox                                             | Validação e conversão numa passada, sem alocação extra por linha; Zod onde o volume é baixo e a clareza importa                              |
| Monorepo com pnpm workspaces                                  | modo monorepo do Nest CLI                                        | `node_modules` estrito prova que o domínio não depende de framework; cada pacote declara o que usa                                           |
| Drizzle + SQL puro                                            | TypeORM, Prisma                                                  | Schema tipado e migrações geradas; SQL puro onde o desempenho importa (`COPY`, agregações)                                                   |
| Vitest e Biome                                                | Jest, ESLint + Prettier                                          | Mais rápidos, menos configuração; o Vite 8 (Oxc) suporta os decorators com metadados que o Nest usa                                          |
| Só o índice B-tree `(import_id)` em `transactions`            | índice de cobertura com `INCLUDE`, nenhum índice                 | Medido: escala com a importação e não com a tabela, custa ~1% no `COPY`; o de cobertura é 10x maior, custa ~25% na escrita e quase não ganha |
| `GROUPING SETS` para o relatório                              | quatro consultas, agregação em JavaScript                        | Uma leitura da tabela para os quatro agrupamentos; nenhum dado sai do banco além do resultado                                                |
| CSV via `COPY ... TO STDOUT`                                  | montar o CSV na api, biblioteca de CSV                           | O Postgres gera o CSV corretamente escapado e os bytes passam em stream, sem ocupar memória na api                                           |
| Lote padrão de 10.000 linhas                                  | 1.000, 50.000                                                    | Medido: +34 MB de memória contra +16 MB (1.000) e +76 MB (50.000); vazão intermediária e retentativa refazendo no máximo 10.000 linhas       |
| Outbox transacional                                           | publicar direto após o INSERT, two-phase commit                  | Garante que importação e evento existem juntos usando só a transação do Postgres; com o broker fora, o upload segue aceito                   |
| Relay dentro da api, com `SKIP LOCKED`                        | processo separado, CDC (Debezium)                                | Simples e suficiente para o volume (um evento por upload); várias réplicas não publicam o mesmo evento                                       |
| Resumo pré-calculado na conclusão                             | agregar a cada chamada, view materializada                       | Importação concluída é imutável; calculado uma vez, na mesma transação do `completed`. Relatório de 5M: 3,3–5,7 s para 7–25 ms               |
| `random_page_cost = 1.1`                                      | padrão 4, forçar índice no código                                | Valor usual para SSD; com o padrão, o planner ignorava o índice e lia 41M de linhas                                                          |
| Relatório só de importação concluída (`409`)                  | relatório parcial                                                | Totais de uma importação em andamento ainda vão mudar; um número parcial seria enganoso                                                      |

---

## Perguntas de entrevista

<details>
<summary><b>Como você garante que a memória não cresce com o tamanho do arquivo?</b></summary>

Tudo é stream com backpressure. No upload, `pipeline(request, contador, arquivo)` deixa de ler o
socket quando o disco não acompanha. No worker, o `for await` sobre o parser só pede a próxima
linha depois que o lote anterior foi gravado (`await flush`), e isso propaga a pausa até a leitura do
disco. O máximo em memória é um lote (`COPY_BATCH_SIZE`, padrão 10.000). Erros também contam para o
lote, então nem um arquivo 100% inválido acumula. Veja [streaming](#streaming-e-memória-constante).
</details>

<details>
<summary><b>Por que COPY e não INSERT? E por que em lotes?</b></summary>

O `INSERT` tem custo fixo por comando (parse, planejamento, ida e volta). O `COPY` recebe um fluxo
contínuo. Lotes porque um `COPY` único seria uma transação de minutos, sem progresso visível, que
se perderia inteira numa falha. Com lotes, cada um é uma transação curta com seu checkpoint.
</details>

<details>
<summary><b>O que acontece se o worker morrer no meio de uma importação?</b></summary>

O lote em andamento estava numa transação aberta, então o Postgres desfaz. A mensagem não teve ack,
então o RabbitMQ a reentrega quando a conexão do worker cai. O próximo worker faz o _claim_, recebe
o checkpoint (o total de linhas confirmadas) e pula essas linhas do arquivo. Nada se perde e nada
duplica.
</details>

<details>
<summary><b>RabbitMQ entrega "pelo menos uma vez". Como você lida com mensagens duplicadas?</b></summary>

Duas proteções. Se a importação já está `completed` ou `failed`, o _claim_ não a assume e o evento
é ignorado. Se está em andamento, cada claim gera um `processing_token` novo, e o checkpoint só
grava `WHERE processing_token = <meu token>`. A tentativa antiga recebe 0 linhas afetadas, faz
rollback e para. Isso é _fencing_. Veja [token de fencing](#token-de-fencing).
</details>

<details>
<summary><b>Como funciona o retry com atraso no RabbitMQ, se ele não tem "delay" nativo?</b></summary>

Com TTL e dead-letter. A mensagem que falhou é publicada numa fila sem consumidor, com
`x-message-ttl`. Quando o tempo expira, o RabbitMQ manda a mensagem para o `x-dead-letter-exchange`
(o exchange padrão) com a routing key da fila principal, e ela volta a ser consumida. Uso uma fila por
nível de atraso porque, com TTL por mensagem numa fila só, uma mensagem longa na frente bloqueia as
curtas atrás.
</details>

<details>
<summary><b>Por que dar ack só depois de publicar na fila de retry?</b></summary>

Se der ack antes e o worker cair, a mensagem some. Publicando antes (e esperando o _publisher
confirm_), o pior caso é ela existir duas vezes, o que o fencing torna inofensivo. Entre perder e
duplicar, escolho duplicar e tornar o processamento idempotente.
</details>

<details>
<summary><b>Como você diferencia um erro que vale retentar de um que não vale?</b></summary>

[`isTransientError`](apps/worker/src/common/transient-error.ts): `PtaxUnavailableError`, erros de rede do Node e
SQLSTATEs de conexão e concorrência do Postgres são transitórios. Erro no conteúdo do arquivo é
permanente: reprocessar daria o mesmo resultado. No cliente HTTP, 5xx, 429 e timeout são repetidos e
4xx não. Veja a [tabela](#transitório-ou-permanente).
</details>

<details>
<summary><b>Como você reduziu o número de chamadas à API do Banco Central?</b></summary>

Três camadas de cache (memória, Postgres e API) e busca por janela. Uma falta busca ~130 dias numa
requisição e resolve todos de uma vez, inclusive fins de semana. Como uma PTAX publicada nunca muda,
o cache no banco nunca precisa ser invalidado e é compartilhado por todos os workers. No teste real,
1M de linhas com 7 moedas em 2 anos custou 49 requisições.
</details>

<details>
<summary><b>E se a transação for de um sábado? E de hoje?</b></summary>

Sábado usa a PTAX de sexta (o último dia útil anterior), e a transação guarda `ptax_quoted_on` para
deixar isso explícito. A PTAX de hoje ainda não fechou, então a linha é marcada como inválida com
"cotação PTAX indisponível". Não chamamos a API para datas a partir de hoje.
</details>

<details>
<summary><b>Por que guardar dinheiro em centavos inteiros?</b></summary>

`float` não representa decimais com exatidão: `0.29 * 100` dá `28.999999999999996`. Em centavos
inteiros, soma e comparação são exatas. Na conversão de câmbio uso `BigInt` para a multiplicação, com
arredondamento _half-up_ explícito.
</details>

<details>
<summary><b>Por que paginação por cursor e não OFFSET?</b></summary>

`OFFSET 100000` faz o banco ler e descartar 100 mil linhas. Com `WHERE id > cursor ORDER BY id LIMIT n` e um índice
`(import_id, id)`, cada página custa o mesmo. Busco `limit + 1` para saber se há próxima página
sem `COUNT(*)`.
</details>

<details>
<summary><b>Como o domínio fica independente do NestJS?</b></summary>

`packages/domain` é TypeScript puro, sem `@nestjs/*` no `package.json`, e o pnpm estrito barra
imports não declarados. Os apps dependem do domínio, nunca o contrário. As portas são classes abstratas
nos apps e os adapters (Drizzle, `pg-copy-streams`, `fetch`) as implementam.
</details>

<details>
<summary><b>Como você decidiu qual índice criar?</b></summary>

Medindo. Rodei `EXPLAIN (ANALYZE, BUFFERS)` na consulta do relatório em três cenários: sem
índice, B-tree em `import_id` e índice de cobertura com `INCLUDE`. Sem índice, o seq scan lia a
tabela inteira e o custo crescia com todas as importações (de 119 mil para 221 mil páginas quando a
tabela foi de 7M para 13M de linhas). Com o B-tree ficou em 17,9 mil páginas nos dois casos. O de
cobertura leu menos páginas, mas era 10x maior e deixava o `COPY` ~25% mais lento, para quase
nenhum ganho, porque o custo restante é agregar 1M de linhas. Veja
[otimização de queries](#otimização-de-queries).
</details>

<details>
<summary><b>Por que olhar buffers e não só o tempo do EXPLAIN ANALYZE?</b></summary>

O tempo depende do cache e da carga da máquina. Nas minhas medições, a carga variava muito por
causa de outros processos, e o mesmo plano com B-tree oscilou entre 351 ms e 930 ms. As páginas lidas (`BUFFERS`)
medem o trabalho que o plano exige e são estáveis, então mostram de verdade se um índice reduz o
trabalho.
</details>

<details>
<summary><b>Um índice sempre deixa tudo mais rápido?</b></summary>

Não. Ele acelera leituras que filtram pelas colunas dele e cobra em toda escrita: cada linha
inserida também entra no índice. Numa tabela que recebe milhões de linhas por `COPY`, o índice de
cobertura custou ~25% na ingestão. Além disso, ocupa espaço e disputa cache com os dados.
</details>

<details>
<summary><b>Como você exporta um relatório grande sem estourar a memória da api?</b></summary>

Com `COPY (SELECT ...) TO STDOUT` e `pg-copy-streams`: o Postgres gera o CSV e eu faço
`pipeline(copyStream, response)`. Os bytes passam pela api em pedaços, com backpressure se o cliente
for lento. A validação (404 e 409) acontece antes do primeiro byte. Se o cliente desconectar no meio,
descarto a conexão do pool, porque ela ficou com um `COPY` pela metade.
</details>

<details>
<summary><b>Como você provou que a memória fica constante?</b></summary>

Medindo o RSS do processo do worker a cada 500 ms durante importações de 1M e 5M de linhas. Com 5
vezes mais dados o pico subiu 6 a 8 MB, e as curvas ficam planas do início ao fim. Também variei o
tamanho do lote: o pico acompanha o lote (+16 MB com 1.000, +76 MB com 50.000), não o arquivo.
Medi o RSS do processo, e não a memória do container, porque esta inclui o cache de páginas do
kernel ao ler o arquivo. Veja o [benchmark](#benchmark).
</details>

<details>
<summary><b>Sem limite, o worker chegou a 330 MB. Isso é vazamento?</b></summary>

Não: a curva fica plana, e vazamento cresceria sem parar. É o V8 dimensionando o heap pelo limite
de memória do container na inicialização. Sem limite, ele se permitiu 2,2 GB e coletou lixo tarde.
Com o container limitado a 256 MB desde a subida, o heap máximo caiu para 259 MB e o pico real foi
135 MB. Descobri isso porque meu primeiro teste aplicou o limite com o processo já rodando, e o
kernel o matou por OOM: o V8 continuava achando que tinha 2,2 GB.
</details>

<details>
<summary><b>Como você garante que o evento não se perde entre gravar no banco e publicar na fila?</b></summary>

Com um outbox transacional. A importação e o evento são gravados na mesma transação do Postgres.
Um relay publica os eventos pendentes e só os marca como publicados depois da confirmação do broker.
Se o RabbitMQ estiver fora, o upload continua sendo aceito e o evento sai quando ele voltar. Com
várias réplicas da api, `FOR UPDATE SKIP LOCKED` evita que duas publiquem o mesmo evento. Se a api
cair entre publicar e marcar, o evento sai de novo, e o worker já trata duplicatas.
</details>

<details>
<summary><b>Por que o planner não usava o índice, se ele era 18 vezes mais rápido?</b></summary>

O planner decide por custo estimado, não por tempo real. Ele supõe que as linhas encontradas pelo
índice estão espalhadas pela tabela, porque a `correlation` dos UUIDs aleatórios é baixa, e com o
`random_page_cost` padrão (4, pensado para disco magnético) cada leitura fora de ordem fica cara.
Na prática, o `COPY` grava cada importação em páginas contíguas. Confirmei forçando o índice com
`enable_seqscan = off`: 18 mil páginas contra 699 mil. Ajustei `random_page_cost` para 1.1, o
valor usual em SSD, e o planner passou a escolher o índice sozinho.
</details>

<details>
<summary><b>Como você reprocessa mensagens da DLQ sem perder nem duplicar?</b></summary>

`pnpm replay:dlq`. Para cada mensagem: primeiro volto a importação para `pending` mantendo o
checkpoint, depois republico na fila principal esperando a confirmação do broker, e só então tiro
a mensagem da DLQ. Se republicasse antes, o worker poderia ver a importação ainda `failed` e
descartar o evento. Se o comando cair no meio, `pending` também conta como pronto, então rodar de
novo resolve. O worker retoma do checkpoint, sem duplicar linhas.
</details>

<details>
<summary><b>O que você faria diferente em produção?</b></summary>

Veja [limitações conhecidas](#limitações-conhecidas): S3 no lugar do volume, métricas e tracing,
limpeza do outbox e migrações em etapas (expand/contract) para não travar tabelas grandes.
</details>

---

## Limitações conhecidas

Coisas que eu sei que existem e como resolveria:

- **Volume local em vez de object storage.** Funciona com vários workers numa mesma máquina. Em
  vários hosts, trocar `FileStorage` e `ImportFileReader` por S3 (as portas já existem para isso).
- **Leitura e gravação não se sobrepõem.** O worker espera o `COPY` de um lote terminar antes de
  ler o próximo, então nenhum dos dois processos chega a 100% de CPU. Um _double buffering_
  (parsear o lote N+1 enquanto o N grava) deve aumentar a vazão, ao custo de até dois lotes em
  memória.
- **Worker sem limite de memória por padrão.** O [benchmark](#benchmark) mostrou que, sem limite,
  o V8 se permite 2,2 GB de heap e ocupa ~330 MB por preguiça do coletor de lixo, contra ~140 MB
  com limite. Em produção eu definiria o limite do container (`WORKER_MEMORY_LIMIT`) desde a subida.
- **Sem limite de erros armazenados.** Um arquivo de 5M de linhas inválidas gera 5M de registros em
  `import_errors`. Um teto configurável (mantendo a contagem exata) seria prudente.
- **Migrações diretas.** `ADD COLUMN ... NOT NULL` em tabela grande trava a tabela. Em produção,
  faria em etapas (expand/contract): coluna nula, backfill em lotes e só depois `NOT NULL`.
- **Observabilidade.** Só há logs. Faltam métricas (linhas/s, latência da PTAX, profundidade das
  filas) e tracing entre api e worker.
- **Outbox sem limpeza.** Eventos publicados ficam em `outbox_events` como histórico. Com volume
  real, uma rotina apagaria os publicados há mais de alguns dias (o índice parcial já mantém a
  consulta do relay rápida, independente do tamanho da tabela).
- **Reprocessar a DLQ é um comando manual.** É de propósito, porque a causa da falha precisa ser
  resolvida antes. Um alerta sobre o tamanho da DLQ faria sentido junto com a observabilidade.
- **Índice criado sem `CONCURRENTLY`.** A migração `0003` trava a escrita em `transactions` enquanto
  cria o índice, o que numa tabela de milhões de linhas leva dezenas de segundos. Em produção usaria
  `CREATE INDEX CONCURRENTLY`, que não bloqueia, mas não pode rodar dentro da transação da migração.

---

## Roadmap

| Fase | Entrega                                                                                         | Status    |
| ---- | ----------------------------------------------------------------------------------------------- | --------- |
| 1    | Upload em stream, evento, worker com `COPY` em lotes, Docker Compose, testes                    | Concluída |
| 2    | GitHub Actions, gerador de CSV sintético determinístico                                         | Concluída |
| 3    | Cotação PTAX com timeout, retry e cache em três camadas                                         | Concluída |
| 4    | Retry com backoff na fila, DLQ, checkpoint transacional, fencing, relatório de erros            | Concluída |
| 5    | Relatórios consolidados, exportação CSV em stream, `EXPLAIN ANALYZE` antes e depois dos índices | Concluída |
| 6    | Benchmark de 1M e 5M de linhas: tempo, linhas/s e pico de memória do worker                     | Concluída |

---

## Glossário

| Termo                    | Significado                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| **PTAX**                 | Taxa de câmbio de referência do Banco Central, publicada por dia útil                                     |
| **Stream**               | Processar dados em pedaços conforme chegam, em vez de carregar tudo antes                                 |
| **Backpressure**         | Mecanismo pelo qual a etapa lenta faz a rápida esperar, limitando a memória                               |
| **COPY**                 | Comando do PostgreSQL para carga em massa a partir de um fluxo de dados                                   |
| **Ack / Nack**           | Confirmação (ou recusa) de que uma mensagem foi tratada; sem ack, o RabbitMQ reentrega                    |
| **At-least-once**        | Garantia de entrega em que uma mensagem pode chegar mais de uma vez, mas nunca se perde                   |
| **Idempotência**         | Processar a mesma coisa duas vezes tem o mesmo efeito que processar uma                                   |
| **DLQ**                  | _Dead letter queue_: fila para mensagens que não puderam ser processadas                                  |
| **TTL**                  | _Time to live_: tempo após o qual uma mensagem expira                                                     |
| **Dead-letter exchange** | Para onde o RabbitMQ manda uma mensagem expirada ou rejeitada                                             |
| **Publisher confirm**    | Confirmação do broker de que uma mensagem publicada foi aceita                                            |
| **Backoff exponencial**  | Esperar cada vez mais entre tentativas (500 ms, 1 s, 2 s...)                                              |
| **Jitter**               | Aleatoriedade na espera para que clientes não tentem todos ao mesmo tempo                                 |
| **Checkpoint**           | Marca do último ponto confirmado, de onde uma retentativa recomeça                                        |
| **Fencing token**        | Identificador que impede um processo antigo de escrever depois que outro assumiu                          |
| **Keyset pagination**    | Paginação por "depois do último id visto", em vez de pular N linhas                                       |
| **Testcontainers**       | Biblioteca que sobe containers reais (Postgres, RabbitMQ) durante os testes                               |
| **Outbox transacional**  | Gravar o evento numa tabela na mesma transação da mudança de estado, e publicá-lo depois                  |
| **SKIP LOCKED**          | Cláusula do `SELECT ... FOR UPDATE` que pula linhas travadas por outra transação, em vez de esperar       |
| **random_page_cost**     | Custo que o planner do Postgres atribui a ler uma página fora de ordem, relativo a uma leitura sequencial |
