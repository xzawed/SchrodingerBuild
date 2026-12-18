# M13 e2e canary: m13-dockerfile-canary-5c1e9a7d3b2f
# Every tool the C/C++ editor features use (design 7.2): clangd, lldb and the lldb-dap link.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang clangd lldb cmake ninja-build libgtest-dev procps \
 && rm -rf /var/lib/apt/lists/*
# The lldb-dap extension reads lldb-dap.executable-path (/usr/local/bin/lldb-dap), not PATH.
RUN ln -s /usr/bin/lldb-dap-19 /usr/local/bin/lldb-dap
# E2: a tool only the image's ENV PATH finds; a login shell must find it too (sbuild-path.sh).
RUN mkdir -p /opt/m13/bin && printf '#!/bin/sh\necho m13-tool\n' > /opt/m13/bin/m13-tool && chmod 0775 /opt/m13/bin/m13-tool
ENV PATH=/opt/m13/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
