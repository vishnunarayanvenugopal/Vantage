FROM node:22-bookworm-slim AS build

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json vitest.config.ts eslint.config.js ./
COPY apps ./apps
COPY packages ./packages
COPY tests ./tests
COPY tooling ./tooling
COPY governance ./governance

RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV LIFE_OS_WEB_PORT=8080
RUN corepack enable

COPY --from=build /app ./

EXPOSE 8080
CMD ["pnpm", "web"]
