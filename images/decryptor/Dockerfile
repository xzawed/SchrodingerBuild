# syntax=docker/dockerfile:1
# One-shot decryptor. The build token is read from stdin, never from an environment
# variable or an argument, because `docker inspect` shows both. DEK and the name key
# stay in memory and are zeroed before exit.
#
#   docker build -f images/decryptor/Dockerfile -t sbuild-decryptor .
#   printf '%s\n' "$TOKEN" | docker run --rm -i --read-only \
#     --tmpfs /tmp \
#     --mount type=bind,src="$CIPHER",dst=/cipher,readonly \
#     --mount type=tmpfs,dst=/plain \
#     -e SBUILD_SERVER=https://sbuild.example \
#     sbuild-decryptor

FROM node:22-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/crypto/package.json packages/crypto/
COPY packages/edit-client/package.json packages/edit-client/
COPY packages/decryptor/package.json packages/decryptor/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/crypto packages/crypto
COPY packages/edit-client packages/edit-client
COPY packages/decryptor packages/decryptor
RUN pnpm --filter @sbuild/crypto build \
  && pnpm --filter @sbuild/edit-client build \
  && pnpm --filter @sbuild/decryptor build

FROM base AS runtime
ENV NODE_ENV=production
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/packages/crypto/dist packages/crypto/dist
COPY --from=build /app/packages/edit-client/dist packages/edit-client/dist
COPY --from=build /app/packages/decryptor/dist packages/decryptor/dist
USER node
ENTRYPOINT ["node", "packages/decryptor/dist/main.js"]
