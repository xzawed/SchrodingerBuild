# The sbuild helper (design 5.5): decrypts a clone into a tmpfs volume, seals build outputs, and
# unseals a bundle. The CLI builds this image from dist/helper (this file and helper.mjs) and tags it
# with their content hash. It runs as root with only DAC_OVERRIDE and no network (design 5.8).
# The base is pinned by digest (node 22.24.0, linux/amd64 and linux/arm64).
FROM node:22.24.0-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
LABEL io.sbuild=1
COPY helper.mjs /opt/sbuild/helper.mjs
ENTRYPOINT ["node", "/opt/sbuild/helper.mjs"]
