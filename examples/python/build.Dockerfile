FROM python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc
# sbuild test only: pytest and what it needs, pinned. The app's own dependency (six) still comes from the build.
RUN pip install --no-cache-dir pytest==8.3.5 iniconfig==2.0.0 packaging==24.2 pluggy==1.5.0
