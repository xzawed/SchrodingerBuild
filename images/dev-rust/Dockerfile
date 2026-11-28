FROM rust:1.88-bookworm@sha256:af306cfa71d987911a781c37b59d7d67d934f49684058f96cf72079c3626bfe0
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
# rust-analyzer needs the standard library sources of the toolchain.
RUN rustup component add rust-src
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# The editor reads the environment through a login shell, and Debian's /etc/profile resets root's PATH.
RUN printf 'export PATH=/usr/local/cargo/bin:$PATH\n' > /etc/profile.d/sbuild-cargo-path.sh
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild). The toolchain stays in
# the read-only image (RUSTUP_HOME); downloads and builds go to CARGO_HOME and target/ on tmpfs.
ENV HOME=/root CARGO_HOME=/root/.cargo RUSTUP_HOME=/usr/local/rustup PATH=/usr/local/cargo/bin:$PATH
LABEL io.sbuild.dev-image=1 io.sbuild.lang=rust
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
