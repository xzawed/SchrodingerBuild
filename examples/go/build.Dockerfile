FROM golang:1.24-alpine@sha256:8bee1901f1e530bfb4a7850aa7a479d17ae3a18beb6e09064ed54cfd245b7191
ENV GOMODCACHE=/cache/gomod
ENV GOCACHE=/root/.cache/go-build
ENV CGO_ENABLED=0
ENV GOFLAGS=-trimpath
