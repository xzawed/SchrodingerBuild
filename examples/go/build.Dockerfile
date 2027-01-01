FROM golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa
ENV GOMODCACHE=/cache/gomod
ENV GOCACHE=/root/.cache/go-build
ENV CGO_ENABLED=0
ENV GOFLAGS=-trimpath
