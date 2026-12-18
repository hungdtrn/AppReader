# AppReader sync server. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t appreader-sync .
# Run (see docs/SYNC-SETUP.md):
#   docker run -d -p 8080:8080 -v appreader-data:/data appreader-sync

FROM node:22-slim AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --filter @appreader/server...
COPY packages/core packages/core
COPY apps/server apps/server
RUN pnpm --filter @appreader/server build

# The server is one self-contained file: the runtime needs only Node.
FROM node:22-slim
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    HOST=0.0.0.0
WORKDIR /app
COPY --from=build /src/apps/server/dist/server.mjs ./server.mjs
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/info').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--no-warnings", "server.mjs"]
