# The sbuild helper (design 5.5): decrypts a clone into a tmpfs volume, seals build outputs, and
# unseals a bundle. The CLI builds this image from dist/helper (this file and helper.mjs) and tags it
# with their content hash. It runs as root with only DAC_OVERRIDE and no network (design 5.8).
# The base is pinned by digest (node 22.23.5, linux/amd64 and linux/arm64).
FROM node:22.23.5-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
LABEL io.sbuild=1
COPY helper.mjs /opt/sbuild/helper.mjs
ENTRYPOINT ["node", "/opt/sbuild/helper.mjs"]
