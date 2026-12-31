FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No package needs its install script here: better-sqlite3 brings ready-made binaries for x64 and arm64.
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build:web && npm run build:server

FROM node:24-slim AS packages
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:24-slim
ENV NODE_ENV=production \
    MAMAIL_DATA_DIR=/data \
    MAMAIL_HOST=0.0.0.0 \
    MAMAIL_PORT=8425
WORKDIR /app
COPY --from=packages /app/node_modules ./node_modules
COPY --from=build /app/out/web ./out/web
COPY --from=build /app/out/server ./out/server
COPY LICENSE ./
RUN mkdir /data && chown node:node /data && chmod 700 /data
USER node
VOLUME /data
EXPOSE 8425
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.MAMAIL_PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "out/server/index.mjs"]
