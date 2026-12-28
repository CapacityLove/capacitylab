# The public CLI as an image: one program, no shell, no package manager, no engine (runs go to CapacityLab Cloud).
#   docker run --rm -v "$PWD:/work" ghcr.io/<owner>/capacitylab-load:1.8.2 check ./LOAD
# scripts/release-image.sh builds both platforms, attaches the SBOM and the provenance and signs the image.
# Base images are the ones of enterprise/Dockerfile, pinned by digest: bump tag and digest in both.
#
# Build from the repository root: docker build -f cli/Dockerfile -t capacitylab-load .
FROM --platform=$BUILDPLATFORM oven/bun:1.4.3-alpine@sha256:629e17411f1f129dbec3af78d5af9c9f2a937435c80349437206c6b0b7422373 AS builder
ARG TARGETARCH
ARG CLI_COMMIT=
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY cli ./cli
COPY shared ./shared
# The report embeds the cabinet's stylesheet (cli/report.ts).
COPY public/ui.css ./public/ui.css
COPY landing/site/skill.md ./landing/site/skill.md
RUN case "$TARGETARCH" in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac \
  && CLI_COMMIT="$CLI_COMMIT" bun cli/build-cli.mjs --binary "linux-$ARCH-musl" /build/capacitylab-load

# What the program links to: Alpine's C library and the C++ runtime.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS libs
RUN apk add --no-cache libstdc++ libgcc && mkdir -p /out/lib /out/usr/lib /out/work /out/tmp && chmod 1777 /out/tmp \
  && cp /lib/ld-musl-*.so.1 /out/lib/ && cp -L /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /out/usr/lib/

FROM scratch
COPY --from=libs /out/ /
COPY --from=builder /build/capacitylab-load /usr/local/bin/capacitylab-load
# There is no such folder: the key comes from CAPACITYLAB_API_KEY, not from `login`.
ENV HOME=/home/nonroot PATH=/usr/local/bin
WORKDIR /work
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/capacitylab-load"]
