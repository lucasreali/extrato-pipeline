# syntax=docker/dockerfile:1

# Um Dockerfile, três alvos: api, worker e migrate (docker compose escolhe o `target`).

FROM node:24-alpine AS base
RUN npm install --global pnpm@12.18.0
WORKDIR /repo

FROM base AS build
# Baixa as dependências só a partir do lockfile: esta camada fica em cache
# enquanto o lockfile não mudar, mesmo com o código mudando.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm build
# `pnpm deploy` gera, para cada app, uma pasta com apenas suas dependências de produção.
RUN pnpm --filter @extrato/api deploy --prod /out/api \
 && pnpm --filter @extrato/worker deploy --prod /out/worker \
 && pnpm --filter @extrato/database deploy --prod /out/migrate

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
# Diretório do volume compartilhado de uploads, já com o dono certo para o usuário sem root.
RUN mkdir -p /data/uploads && chown node:node /data/uploads
USER node
WORKDIR /app

FROM runtime AS api
COPY --from=build --chown=node:node /out/api ./
EXPOSE 3000
CMD ["node", "dist/main.js"]

FROM runtime AS worker
COPY --from=build --chown=node:node /out/worker ./
CMD ["node", "dist/main.js"]

FROM runtime AS migrate
COPY --from=build --chown=node:node /out/migrate ./
CMD ["node", "dist/migrate.cli.js"]
