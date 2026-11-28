# Stage 1: Build stage
FROM node:22-alpine AS builder

WORKDIR /app

RUN corepack enable

# Copy workspace configuration & manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/config/package.json ./packages/config/
COPY packages/ai-capacity/package.json ./packages/ai-capacity/
COPY packages/github/package.json ./packages/github/
COPY packages/orchestrator/package.json ./packages/orchestrator/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
COPY apps/agent/package.json ./apps/agent/

RUN pnpm install --frozen-lockfile

# Copy source trees needed for build
COPY packages/ ./packages/
COPY apps/ ./apps/
COPY config/ ./config/
COPY db/ ./db/
COPY scripts/ ./scripts/

# Build shared packages and apps
RUN pnpm build:packages && \
    pnpm --filter @sonoran-hub/api build && \
    pnpm --filter @sonoran-hub/web build

# Stage 2: Production runtime
FROM node:22-alpine AS runtime

WORKDIR /app

RUN corepack enable

# Copy workspace configuration & manifests for production install
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/config/package.json ./packages/config/
COPY packages/ai-capacity/package.json ./packages/ai-capacity/
COPY packages/github/package.json ./packages/github/
COPY packages/orchestrator/package.json ./packages/orchestrator/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
COPY apps/agent/package.json ./apps/agent/

# Install production dependencies only
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# Copy compiled artifacts from builder
COPY --from=builder /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=builder /app/packages/config/dist ./packages/config/dist
COPY --from=builder /app/packages/ai-capacity/dist ./packages/ai-capacity/dist
COPY --from=builder /app/packages/github/dist ./packages/github/dist
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist

# Copy migrations, config, and operational scripts
COPY db/migrations ./db/migrations
COPY config/projects.json ./config/projects.json
COPY scripts/migrate-db.mjs scripts/set-owner-password.mjs* ./scripts/

# Ensure all files are owned by the unprivileged node user
RUN chown -R node:node /app

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    WEB_DIST_DIR=/app/apps/web/dist

EXPOSE 3000

CMD ["node", "apps/api/dist/server.js"]
