FROM rust:1.88-trixie@sha256:f2a17efbe58b00470be6e73dbea79705a789ee20ee8de2dcdaf73c0c6091f1db
# trixie, not bookworm: its LLVM 19 gives lldb-dap, the debug adapter the C/C++ image has too (M8 design 5.1).
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps lldb \
 && rm -rf /var/lib/apt/lists/*
# rust-analyzer needs the standard library sources of the toolchain.
RUN rustup component add rust-src
# The Rust value display scripts of the toolchain, at a path without the toolchain name or architecture.
RUN ln -s "$(rustc --print sysroot)/lib/rustlib/etc" /usr/local/share/sbuild-rust-lldb
# The lldb-dap extension reads lldb-dap.executable-path before it searches PATH, and that Machine setting names this
# path (LLDB_DAP_PATH in languages.ts). Here it is an entry script that loads the scripts above; /root, where lldb-dap
# looks for init files, is an empty tmpfs at run time (M8 spike S2).
COPY dev-rust/lldb-dap /usr/local/bin/lldb-dap
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/lldb-dap /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# The editor reads the environment through a login shell, and Debian's /etc/profile resets root's PATH.
RUN printf 'export PATH=/usr/local/cargo/bin:$PATH\n' > /etc/profile.d/sbuild-cargo-path.sh
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild). The toolchain stays in
# the read-only image (RUSTUP_HOME); downloads and builds go to CARGO_HOME and target/ on tmpfs.
ENV HOME=/root CARGO_HOME=/root/.cargo RUSTUP_HOME=/usr/local/rustup PATH=/usr/local/cargo/bin:$PATH
LABEL io.sbuild.dev-image=1 io.sbuild.lang=rust
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
