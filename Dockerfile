# Stage 1: Install dependencies
FROM oven/bun:1-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# Stage 2: Build the Next.js app
FROM oven/bun:1-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun build src/lib/ai/server/chatgpt/cli.ts --target=bun --outfile=/tmp/chatgpt.js
RUN bun run build
# The demo seed as one file, for a public demo (DEMO_MODE=true) to rebuild its
# own database when the schema or seed changes (scripts/db/demo-sync.ts).
# Never fails the build: without the bundle a demo just keeps its data.
RUN bun scripts/db/build-demo-seed.ts demo-seed || (echo "demo seed not bundled" && mkdir -p demo-seed)

# Stage 3: Lean production image
FROM oven/bun:1-alpine AS runner
WORKDIR /app

LABEL org.opencontainers.image.title="AgentSDR" \
      org.opencontainers.image.description="Open-source AI sales development platform" \
      org.opencontainers.image.source="https://github.com/Kandid-ai/AgentSDR" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# The scheduled jobs run inside the app. curl stays for an external cron that
# calls their endpoints from inside this container (Dokploy Schedule Jobs,
# `docker exec ... curl ...`).
RUN apk add --no-cache curl

RUN addgroup -S -g 1001 nodejs && adduser -S -u 1001 -G nodejs nextjs

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
# Fresh-install schema and its setup script (`bun scripts/db/setup.ts
# --if-empty`, run by the entrypoint before the app starts), and the
# scheduler's migration for installs upgrading to it. Both use Bun's built-in
# PostgreSQL client, so they need no packages.
COPY --from=builder --chown=nextjs:nodejs /app/db ./db
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/setup.ts ./scripts/db/setup.ts
COPY --from=builder --chown=nextjs:nodejs /app/scripts/create-scheduled-job-runs.ts ./scripts/create-scheduled-job-runs.ts
# A public demo's self-rebuild: the entrypoint runs demo-sync.ts when
# DEMO_MODE=true; it runs the bundled seed only when the fingerprint changed.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/demo-sync.ts ./scripts/db/demo-sync.ts
COPY --from=builder --chown=nextjs:nodejs /app/demo-seed ./demo-seed

# Entrypoint: maps APP_URL, builds DATABASE_URL for the bundled database,
# refuses placeholder secrets on a public address and creates the schema in an
# empty database (see docker/entrypoint.sh).
COPY docker/entrypoint.sh /usr/local/bin/agentsdr-entrypoint
RUN chmod 755 /usr/local/bin/agentsdr-entrypoint

COPY --from=builder /tmp/chatgpt.js ./chatgpt.js
RUN mkdir -m 700 /var/lib/agentsdr-chatgpt && chown nextjs:nodejs /var/lib/agentsdr-chatgpt

USER nextjs
EXPOSE 3000

ENTRYPOINT ["agentsdr-entrypoint"]
CMD ["bun", "server.js"]
