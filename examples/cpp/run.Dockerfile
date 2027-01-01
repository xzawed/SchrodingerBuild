FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
# The server links libstdc++6 and libgcc-s1, which this base already has (apt depends on both).
