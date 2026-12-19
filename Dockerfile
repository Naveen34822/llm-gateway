FROM node:20-slim

# Native build tools for better-sqlite3 fallback compilation (in case prebuild isn't matched)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

# Run as the non-root `node` user (UID 1000).
# Pre-create /data (Fly.io persistent volume mountpoint) and /app/data owned by `node:node`
# so the non-root process can create/write the SQLite DB and WAL sidecar files (-wal / -shm).
# Note: Fly initializes a newly mounted volume's directory ownership from the image's /data.
# If attaching a pre-existing root-owned volume, chown it once via `fly ssh console`.
RUN mkdir -p /app/data /data && chown -R node:node /app /data
USER node

ENV NODE_ENV=production
ENV PORT=8080
ENV DB_PATH=/data/gateway.db

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
