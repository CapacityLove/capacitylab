# CapacityLab offline runner: the local commands and the engine in one image, for a closed network.
# Zero egress to CapacityLab SaaS: compiles LOAD/, runs the plan with the CapacityLab engine
# (`capacitylab-engine run --plan --summary`, generator/engine) inside the client's perimeter, compares against
# local summary JSON baselines, evaluates --gate, and renders HTML/Markdown locally. No third-party load generator in this image.
#
# Base images are pinned by digest (multi-arch index, looked up 2026-12-12); bump tag and digest together.
#
# Build from repository root:
#   docker build -f enterprise/Dockerfile -t capacitylab-enterprise:0.18.0 .

# The engine: Go, external modules are github.com/gorilla/websocket and the OpenTelemetry Go SDK with its OTLP/HTTP
# exporters (versions and hashes pinned in go.mod and go.sum, downloaded at build time, never at run time). Same Go
# as generator/Dockerfile.
FROM golang:1.27.5-alpine3.24@sha256:73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868 AS engine
# Ровно этот Go и go.sum: без подмены тулчейна и без правки go.mod при сборке.
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly
WORKDIR /src
COPY generator/engine/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /tmp/capacitylab-engine ./cmd/capacitylab-engine \
  && /tmp/capacitylab-engine version

# The bun that wrote bun.lock and runs CI (deploy.yml): an older one may not read the lockfile.
FROM oven/bun:1.4.3-alpine@sha256:629e17411f1f129dbec3af78d5af9c9f2a937435c80349437206c6b0b7422373 AS builder
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY cli ./cli
COPY shared ./shared
# The report embeds the cabinet's stylesheet (cli/report.ts).
COPY public/ui.css ./public/ui.css
COPY public/report-view.js ./public/report-view.js
COPY landing/site/skill.md ./landing/site/skill.md
# musl, not the default glibc target: the final image is Alpine, and a glibc binary does not start there.
RUN bun build cli/enterprise-cli.ts --compile --target=bun-linux-x64-musl --outfile=/build/capacitylab-load-enterprise

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache ca-certificates libstdc++ libgcc \
    && adduser -D -u 1000 -g 1000 capacitylab
COPY --from=engine /tmp/capacitylab-engine /usr/bin/capacitylab-engine
COPY --from=builder /build/capacitylab-load-enterprise /usr/local/bin/capacitylab-load-enterprise
RUN chmod 0555 /usr/local/bin/capacitylab-load-enterprise /usr/bin/capacitylab-engine
ENV CAPACITYLAB_ENGINE_BIN=/usr/bin/capacitylab-engine
WORKDIR /work
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/capacitylab-load-enterprise"]
