# Extrato Pipeline

[![CI](https://github.com/lucasreali/extrato-pipeline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lucasreali/extrato-pipeline/actions/workflows/ci.yml)

Importa extratos bancários grandes (CSV com milhões de transações) em stream, com
**NestJS**, **RabbitMQ** e **PostgreSQL**: a api recebe o arquivo sem carregá-lo em memória e
um worker o processa linha a linha, gravando em lotes com `COPY`.

> Em construção. Arquitetura, benchmark, otimização de queries e resiliência
> serão documentados aqui ao longo das próximas fases.

## Como rodar

Requer Docker.

```bash
docker compose up --build
```

Sobe postgres, rabbitmq, aplica as migrações e inicia `api` (porta 3000) e `worker`.
Se a porta 3000 estiver ocupada: `API_PORT=3001 docker compose up --build`.

### Importar um extrato

```bash
# Gera um CSV sintético (seed fixa: o mesmo arquivo a cada execução)
pnpm install
pnpm generate:csv --rows 1000000 --out data/extrato-1m.csv

# Envia em stream (curl -T não carrega o arquivo em memória)
curl -T data/extrato-1m.csv -H 'Content-Type: text/csv' 'http://localhost:3000/imports?filename=extrato-1m.csv'

# Acompanha o progresso
curl http://localhost:3000/imports/<id>
```

Formato esperado do CSV:

```csv
external_id,date,description,amount,currency,category
TX-1,2024-03-15,Mercado,-150.75,BRL,alimentação
TX-2,2024-03-16,"Hotel, Lisboa",-320.00,EUR,viagem
```

Moedas aceitas: `BRL` e as 10 com PTAX publicada pelo Banco Central (`AUD`, `CAD`, `CHF`,
`DKK`, `EUR`, `GBP`, `JPY`, `NOK`, `SEK`, `USD`). Transações estrangeiras são convertidas
para reais pela PTAX de venda do dia; em fim de semana e feriado vale a do último dia útil.

## Desenvolvimento

| Comando                 | O que faz                                                  |
| ----------------------- | ---------------------------------------------------------- |
| `pnpm lint`             | Biome (lint + formatação)                                  |
| `pnpm typecheck`        | TypeScript strict em todos os pacotes                      |
| `pnpm test`             | Testes unitários (Vitest)                                  |
| `pnpm test:integration` | Testes de integração com Postgres real (Testcontainers)    |
| `pnpm build`            | Compila os pacotes na ordem das dependências               |
| `pnpm generate:csv`     | Gera CSV sintético (`--rows`, `--seed`, `--invalid-ratio`) |

## Estrutura

```
apps/api           NestJS HTTP: upload em stream, status da importação
apps/worker        NestJS microservice (RabbitMQ): parse, validação, COPY em lotes
packages/domain    Regras de negócio e contratos de eventos, sem framework
packages/database  Schema Drizzle, migrações e DatabaseModule compartilhado
scripts            Gerador de CSV sintético
```
