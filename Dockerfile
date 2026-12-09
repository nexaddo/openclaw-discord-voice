FROM node:22-alpine AS builder
WORKDIR /build

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY plugins/ ./plugins/
COPY src/ ./src/
RUN npm run build && test -s dist/src/main.mjs && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000

COPY --from=builder --chown=node:node /build/dist ./dist
COPY --from=builder --chown=node:node /build/node_modules ./node_modules
COPY --from=builder --chown=node:node /build/package*.json ./

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health?detail=0', { signal: AbortSignal.timeout(4000) }).then(response => { if (response.status !== 200) process.exitCode = 1; }).catch(() => { process.exitCode = 1; });"]
CMD ["node", "dist/src/main.mjs"]
