# What the arm64 machine gets besides images, as one tar: the repository at HEAD (the context is `git archive`), the
# built CLI, the guard, and node_modules with arm64 native packages. All of it is built here: the machine is too slow.
FROM node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 AS node

FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS guard
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY packages/cli /repo/packages/cli
RUN node /repo/packages/cli/scripts/build-guard.mjs

FROM node AS repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
COPY . .
RUN corepack enable \
 && pnpm install --frozen-lockfile --filter "@sbuild/cli..." \
 && pnpm --filter @sbuild/cli build
# The same lock file for the machine's architecture. Its install scripts would run arm64 programs here.
RUN rm -rf node_modules packages/*/node_modules \
 && pnpm install --frozen-lockfile --ignore-scripts --filter "@sbuild/cli..." --os=linux --cpu=arm64 --libc=glibc
COPY --from=guard /repo/packages/cli/dist/guard packages/cli/dist/guard

FROM scratch
COPY --from=repo /repo /repo
