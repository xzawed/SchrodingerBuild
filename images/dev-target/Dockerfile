# The overlay that makes a target's build environment an editor container (M13 design 5.5). The editor builds it
# with images/ as the context; no RUN step runs in the user's image.
# The checked env image's ID, under a name (pin) only for this build. Global, before the first FROM, so FROM sees it.
ARG BASE_IMAGE
# Static tini and the empty folders, from the same Debian as the C/C++ image. The checksums pin tini's origin, and
# they are in this file, so the overlay tag changes with them.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS sbuild-tini
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && case "$(dpkg --print-architecture)" in \
      amd64) sum=80362ed0bcdac1fcfbf6614a205a3e399e0f1ae908cbc326d554771f16a513d4 ;; \
      arm64) sum=cfb556e16d88ffa2d1c6d41e2a661e1a52597b279eec234ff5f2002c562c35aa ;; \
      *) echo "no static tini checksum for this architecture" >&2; exit 1 ;; \
    esac \
 && echo "$sum  /usr/bin/tini-static" | sha256sum -c - \
 && mkdir -p /out/run/sbuild /out/repo /out/workspace \
 && rm -rf /var/lib/apt/lists/*
# On the checked env image.
FROM ${BASE_IMAGE}
COPY --from=sbuild-tini /usr/bin/tini-static /usr/bin/tini
COPY --from=sbuild-tini /out/ /
COPY --chmod=0755 common/sbuild-watch /usr/local/bin/sbuild-watch
COPY dev-target/sbuild-path.sh /etc/profile.d/sbuild-path.sh
# The cleanup scripts, the Maven settings and the editor server folders use /root.
ENV HOME=/root
ARG DEV_LANG
LABEL io.sbuild.dev-image=1 io.sbuild.lang=${DEV_LANG}
WORKDIR /workspace
