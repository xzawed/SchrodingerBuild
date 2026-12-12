FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
# trixie, not bookworm like the other images: its LLVM 19 gives clang, clangd and lldb-dap from one toolchain.
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang clangd lldb cmake ninja-build libgtest-dev git ca-certificates tini procps \
 && rm -rf /var/lib/apt/lists/*
# The lldb-dap extension finds this name on PATH before it reads lldb-dap.executable-path (M5 language design 3.5).
RUN ln -s /usr/bin/lldb-dap-19 /usr/local/bin/lldb-dap
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
# clangd keeps its background index in the workspace (.cache/clangd/index), not under HOME.
ENV HOME=/root
LABEL io.sbuild.dev-image=1 io.sbuild.lang=cpp
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
