FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
RUN GOFLAGS= go install golang.org/x/tools/gopls@v0.25.0 \
 && rm -rf /root/.cache /go/pkg/mod
# Delve for the Go extension's debugger. A Delve release knows the Go lines of its time, so it moves with the base.
RUN GOFLAGS= GOBIN=/usr/local/bin go install github.com/go-delve/delve/cmd/dlv@v1.28.0 \
 && rm -rf /root/.cache /go/pkg/mod
# The editor and the language tool notice read PATH from a login shell, and Debian's /etc/profile resets root's PATH
# (M3-B spike S1): go and gopls are outside it. The Go extension finds them anyway; the notice would not (M13 Task 10).
RUN printf 'export PATH="/go/bin:/usr/local/go/bin:$PATH"\n' > /etc/profile.d/sbuild-go-path.sh
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
ENV HOME=/root GOTOOLCHAIN=local GOCACHE=/root/.cache/go-build GOMODCACHE=/root/go/pkg/mod GOFLAGS=-mod=mod
LABEL io.sbuild.dev-image=1 io.sbuild.lang=go
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
