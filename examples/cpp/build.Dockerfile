FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
# apt-get runs at docker build, with the default network: network: false applies to the build command only.
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang cmake ninja-build \
 && rm -rf /var/lib/apt/lists/*
