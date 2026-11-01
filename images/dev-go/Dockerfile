FROM golang:1.24-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
RUN GOFLAGS= go install golang.org/x/tools/gopls@v0.18.1 \
 && rm -rf /root/.cache /go/pkg/mod
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
ENV HOME=/root GOTOOLCHAIN=local GOCACHE=/root/.cache/go-build GOMODCACHE=/root/go/pkg/mod GOFLAGS=-mod=mod
LABEL io.sbuild.dev-image=1 io.sbuild.lang=go
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
