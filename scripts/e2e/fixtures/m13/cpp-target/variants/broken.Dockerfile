# M13 e2e canary: m13-dockerfile-canary-5c1e9a7d3b2f
# E5, E6, E10: a build that fails (devTargetBuildFailed). The canary is in its output.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN echo m13-dockerfile-canary-5c1e9a7d3b2f && exit 3
