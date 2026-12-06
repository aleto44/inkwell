# syntax=docker/dockerfile:1
# Inkwell's image. On laptop-server it's built by deploy/auto-deploy.sh from the commit on main.

# 1. Build the PWA. `npm run build` type-checks first and the tests run, so a broken commit never deploys.
FROM node:24-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG INKWELL_UI=dev
ENV VITE_UI_VERSION=$INKWELL_UI
RUN npm run build && npm test && npm prune --omit=dev

# 2. The runtime: Node runs the TypeScript server directly, as uid 1000.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data \
    && printf '#!/bin/sh\nexec node --no-warnings /app/src/server/main.ts "$@"\n' >/usr/local/bin/inkwell \
    && chmod 755 /usr/local/bin/inkwell
WORKDIR /app
COPY --from=build /build/package.json ./
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/src ./src
COPY --from=build /build/dist ./web
USER node
ENV INKWELL_DATA=/data INKWELL_ACCOUNT_FILE=/secrets/account.env NODE_ENV=production
EXPOSE 8785
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS -o /dev/null http://127.0.0.1:8785/api/ping || exit 1
CMD ["inkwell", "serve", "--port", "8785", "--web", "/app/web"]
