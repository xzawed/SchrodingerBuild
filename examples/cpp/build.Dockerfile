FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
# apt-get runs at docker build, with the default network: network: false applies to the build command only.
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang cmake ninja-build \
 && rm -rf /var/lib/apt/lists/*
