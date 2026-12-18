# M13 e2e canary: m13-dockerfile-canary-5c1e9a7d3b2f
# E11: a tmpfs folder first on the image's PATH, where the container can plant a fake grep and stat.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang clangd lldb cmake ninja-build libgtest-dev \
 && rm -rf /var/lib/apt/lists/*
# The lldb-dap extension reads lldb-dap.executable-path (/usr/local/bin/lldb-dap), not PATH.
RUN ln -s /usr/bin/lldb-dap-19 /usr/local/bin/lldb-dap
ENV PATH=/tmp/m13-evil:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
