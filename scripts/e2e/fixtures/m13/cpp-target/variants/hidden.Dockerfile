# M13 e2e canary: m13-dockerfile-canary-5c1e9a7d3b2f
# E5: image content at the cache path, which the tmpfs would hide (devTargetHiddenContent).
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN mkdir -p /cache/deps && echo kept > /cache/deps/m13-kept
