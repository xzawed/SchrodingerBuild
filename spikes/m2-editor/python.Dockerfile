# Spike-only image. Not the M2-B dev-python image.
FROM python:3.12-slim-bookworm

# basedpyright CLI (bundles its own Node via nodejs-wheel) for CLI-side checks.
RUN pip install --no-cache-dir basedpyright==1.40.2

ENV HOME=/root \
    PYTHONDONTWRITEBYTECODE=1 \
    XDG_CACHE_HOME=/root/.cache

LABEL sbuild.spike=1
WORKDIR /workspace
CMD ["sleep", "infinity"]
