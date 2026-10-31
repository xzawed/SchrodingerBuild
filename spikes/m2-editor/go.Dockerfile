# Spike-only image. Not the M2-B dev-go image.
FROM golang:1.24-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends procps \
 && rm -rf /var/lib/apt/lists/*

# gopls is installed at build time into /go/bin (image layer, read-only at run time).
RUN GOFLAGS= go install golang.org/x/tools/gopls@v0.18.1 \
 && rm -rf /root/.cache /go/pkg/mod

# Everything written at run time must land on tmpfs (/workspace, /root, /tmp).
ENV HOME=/root \
    GOTOOLCHAIN=local \
    GOCACHE=/root/.cache/go-build \
    GOMODCACHE=/root/go/pkg/mod \
    GOFLAGS=-mod=mod

LABEL sbuild.spike=1
WORKDIR /workspace
CMD ["sleep", "infinity"]
