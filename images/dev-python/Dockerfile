FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps git \
 && rm -rf /var/lib/apt/lists/*
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
ENV HOME=/root PYTHONDONTWRITEBYTECODE=1 XDG_CACHE_HOME=/root/.cache PIP_CACHE_DIR=/root/.cache/pip
LABEL io.sbuild.dev-image=1 io.sbuild.lang=python
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
