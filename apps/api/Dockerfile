# syntax=docker/dockerfile:1.7

FROM node:20-bookworm-slim AS base
WORKDIR /app

ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV NPM_CONFIG_FUND=false
ENV NPM_CONFIG_AUDIT=false

FROM base AS pruner
ARG TURBO_VERSION=2.5.6

RUN npm i -g turbo@${TURBO_VERSION}

COPY . .

RUN turbo prune api --docker

FROM base AS prod-deps
WORKDIR /app

COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/package-lock.json ./package-lock.json

RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev \
 && find . -path "*/node_modules/*" -type f \( \
  -name "*.md" -o \
  -name "*.markdown" -o \
  -name "*.ts" -o \
  -name "*.tsx" -o \
  -name "CHANGELOG*" -o \
  -name "LICENSE*" \
 \) -delete

FROM base AS builder
WORKDIR /app

COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/package-lock.json ./package-lock.json

RUN --mount=type=cache,target=/root/.npm npm ci

COPY --from=pruner /app/out/full/ ./

ARG DATABASE_URL
ENV DATABASE_URL=${DATABASE_URL}

RUN npm --workspace packages/db run prisma:generate \
 && npm --workspace packages/db run build \
 && npm --workspace packages/shared run build \
 && npm --workspace apps/api run build

FROM node:20-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV NPM_CONFIG_FUND=false
ENV NPM_CONFIG_AUDIT=false

# Copy toàn bộ production dependency tree.
# Quan trọng: giữ cả root node_modules và nested workspace node_modules nếu npm tạo ra.
COPY --from=prod-deps --chown=node:node /app ./

# Copy Prisma generated client từ builder.
COPY --from=builder --chown=node:node /app/node_modules/.prisma ./node_modules/.prisma

# Copy built app/package outputs.
COPY --from=builder --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /app/apps/api/package.json ./apps/api/package.json

COPY --from=builder --chown=node:node /app/packages/db/dist ./packages/db/dist
COPY --from=builder --chown=node:node /app/packages/db/package.json ./packages/db/package.json
COPY --from=builder --chown=node:node /app/packages/db/prisma ./packages/db/prisma
COPY --from=builder --chown=node:node /app/packages/db/prisma.config.ts ./packages/db/prisma.config.ts

COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json

# Fail ngay lúc build nếu runtime không resolve được module này.
RUN node -e "console.log(require.resolve('@keyv/redis', { paths: ['/app/apps/api/dist'] }))"

USER node

CMD ["node", "apps/api/dist/main.js"]