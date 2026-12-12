FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
# The server links libstdc++6 and libgcc-s1, which this base already has (apt depends on both).
