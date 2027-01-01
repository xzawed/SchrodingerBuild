FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be
# The full image, not slim: native module builds (node-gyp) need its python3, make and g++, git dependencies its git.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild); npm's cache is /root/.npm.
# The TypeScript server and the JavaScript debugger come with the editor. npm does not ask the registry for a newer npm.
ENV HOME=/root NPM_CONFIG_UPDATE_NOTIFIER=false
LABEL io.sbuild.dev-image=1 io.sbuild.lang=node
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
