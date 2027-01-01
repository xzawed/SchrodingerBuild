# The overlay that makes a target's build environment an editor container (M13 design 5.5). The editor builds it
# with images/ as the context; no RUN step runs in the user's image.
# The checked env image's ID, under a name (pin) only for this build. Global, before the first FROM, so FROM sees it.
ARG BASE_IMAGE
# Static tini and the empty folders, from the same Debian as the C/C++ image. The checksums pin tini's origin, and
# they are in this file, so the overlay tag changes with them. The live archive replaces a package when it is rebuilt,
# so apt reads only a dated copy of the archive that holds this exact version. http, like Debian's own list: apt checks
# the archive's signature, and the base has no CA certificates.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS sbuild-tini
RUN rm /etc/apt/sources.list.d/debian.sources \
 && echo 'deb [signed-by=/usr/share/keyrings/debian-archive-keyring.pgp] http://snapshot.debian.org/archive/debian/20261121T093758Z trixie main' > /etc/apt/sources.list \
 && apt-get -o Acquire::Retries=3 update \
 && apt-get -o Acquire::Retries=3 install -y --no-install-recommends tini=0.19.0-3+b8 \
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
