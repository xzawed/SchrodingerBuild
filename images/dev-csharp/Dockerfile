FROM mcr.microsoft.com/dotnet/sdk:10.0@sha256:aff8e56307cc2389d1b07d60a2d9512402361d445be6e24630e1edf89ae50bcd
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
# NuGet keeps downloads in its HTTP cache (the cache volume) and every restored package, the project's own from a
# local folder source included, in the global packages folder (tmpfs). Both are the SDK's defaults, written out so the
# volume's mount point does not follow a changed default (M5 language design 3.6). The base image's
# DOTNET_USE_POLLING_FILE_WATCHER=true (dotnet watch on a bind mount) and ASPNETCORE_HTTP_PORTS=8080 stay.
ENV HOME=/root DOTNET_CLI_TELEMETRY_OPTOUT=1 NUGET_PACKAGES=/root/.nuget/packages NUGET_HTTP_CACHE_PATH=/root/.local/share/NuGet/http-cache
LABEL io.sbuild.dev-image=1 io.sbuild.lang=csharp
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
