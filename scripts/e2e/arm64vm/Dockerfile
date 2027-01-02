# The emulator of the arm64 machine (arm64vm.mjs). Runs without privileges: software emulation needs no /dev/kvm.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-system-arm qemu-utils genisoimage openssh-client \
 && rm -rf /var/lib/apt/lists/*
COPY vm.sh /usr/local/bin/vm.sh
ENTRYPOINT ["sh", "/usr/local/bin/vm.sh"]
