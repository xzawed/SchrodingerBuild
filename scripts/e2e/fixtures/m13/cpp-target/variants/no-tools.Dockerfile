# M13 e2e canary: m13-dockerfile-canary-5c1e9a7d3b2f
# E4: builds the project, but without clangd and lldb-dap (languageToolsMissing).
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang cmake ninja-build libgtest-dev \
 && rm -rf /var/lib/apt/lists/*
