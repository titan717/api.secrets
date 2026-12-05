# syntax=docker/dockerfile:1.7
# Mercury API image. The web client (titan717/mercury) is hosted separately.
ARG NODE_VERSION=22.12.0

FROM node:${NODE_VERSION}-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @secrets/api... --filter @secrets/shared \
 && pnpm --filter @secrets/api build \
 && pnpm --filter @secrets/api deploy --prod /out \
 && rm -rf /out/src /out/test /out/e2e

FROM node:${NODE_VERSION}-slim AS runtime
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/api/dist ./dist
COPY --from=build --chown=node:node /repo/apps/api/migrations ./migrations
# PGlite fallback writes to /app/data when DATABASE_URL is unset.
RUN mkdir -p /app/data && chown node:node /app /app/data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "dist/index.js"]
