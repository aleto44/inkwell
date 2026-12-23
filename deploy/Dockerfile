# syntax=docker/dockerfile:1
# Inkwell's image. On the author's server it's built from the commit on main (docs/deployment.md).

# 0. The server's own packages only. Cached until package-lock.json changes, so deploys never have
#    to delete the build tools (`npm prune` took 6 minutes of every deploy on this disk).
FROM node:24-bookworm-slim AS deps
WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 1. Build the PWA. `npm run build` type-checks first and the tests run, so a broken commit never deploys.
FROM node:24-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG INKWELL_UI=dev
ENV VITE_UI_VERSION=$INKWELL_UI
RUN npm run build && npm test

# 2. The runtime: Node runs the TypeScript server directly, as uid 1000.
FROM node:24-bookworm-slim
# jemalloc instead of glibc's allocator: glibc kept ~80 MB the first download had freed (parsing
# 11,000 messages), jemalloc hands freed memory back within a second (MALLOC_CONF below).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libjemalloc2 \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s "$(find /usr/lib -name libjemalloc.so.2 | head -1)" /usr/local/lib/libjemalloc.so.2 \
    && mkdir -p /data && chown node:node /data \
    && printf '#!/bin/sh\nexec node --no-warnings /app/src/server/main.ts "$@"\n' >/usr/local/bin/inkwell \
    && chmod 755 /usr/local/bin/inkwell
WORKDIR /app
COPY --from=build /build/package.json ./
COPY --from=deps /deps/node_modules ./node_modules
COPY --from=build /build/src ./src
COPY --from=build /build/dist ./web
USER node
ENV INKWELL_DATA=/data INKWELL_ACCOUNT_FILE=/secrets/account.env NODE_ENV=production \
    LD_PRELOAD=/usr/local/lib/libjemalloc.so.2 \
    MALLOC_CONF=narenas:2,background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:0
EXPOSE 8785
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS -o /dev/null http://127.0.0.1:8785/api/ping || exit 1
CMD ["inkwell", "serve", "--port", "8785", "--web", "/app/web"]
