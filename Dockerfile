FROM node:24-slim

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.26.1 --activate

COPY . .
RUN pnpm install --frozen-lockfile \
  && pnpm --filter @workspace/api-server run build

ENV NODE_ENV=production
ENV PORT=8080
ENV SERVE_WEB_APP=false
ENV DUTSTAR_SKIP_STARTUP_BACKFILL=true
ENV DUTSTAR_MANAGED_SCHEDULING=true

EXPOSE 8080
CMD ["pnpm", "--filter", "@workspace/api-server", "run", "start"]
