FROM golang:1.24-bookworm@sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
RUN GOFLAGS= go install golang.org/x/tools/gopls@v0.18.1 \
 && rm -rf /root/.cache /go/pkg/mod
# Delve for the Go extension's debugger. 1.25.x is the last line that builds with Go 1.24 (M3-B spike S1).
RUN GOFLAGS= GOBIN=/usr/local/bin go install github.com/go-delve/delve/cmd/dlv@v1.25.2 \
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
