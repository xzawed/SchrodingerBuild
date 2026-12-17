FROM python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89
# sbuild test only: pytest and what it needs, pinned. The app's own dependency (six) still comes from the build.
RUN pip install --no-cache-dir pytest==8.3.5 iniconfig==2.0.0 packaging==24.2 pluggy==1.5.0
