# syntax=docker/dockerfile:1

FROM node:22-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/crypto/package.json packages/crypto/
COPY packages/edit-client/package.json packages/edit-client/
COPY packages/server/package.json packages/server/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/crypto packages/crypto
COPY packages/server packages/server
RUN pnpm --filter @sbuild/crypto build && pnpm --filter @sbuild/server build

FROM base AS runtime
ENV NODE_ENV=production
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/packages/crypto/dist packages/crypto/dist
COPY --from=build /app/packages/server/dist packages/server/dist
# The built-in "node" user (uid 1000) must be able to read the root key secret file.
USER node
EXPOSE 8080
CMD ["node","packages/server/dist/main.js"]
