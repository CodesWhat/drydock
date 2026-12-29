# checkov:skip=CKV_DOCKER_3: entrypoint uses su-exec for runtime privilege drop
# checkov:skip=CKV_DOCKER_7: the hardened target's base comes from HARDENED_BASE_IMAGE, pinned by digest below
# Base of the opt-in `hardened` target (Docker Hardened Images Node 24 runtime). Pinned to
# the multi-arch index published in docker-hardened-images/log (dhi/node/24-alpine3.24);
# override with --build-arg HARDENED_BASE_IMAGE=... Must stay above the first FROM so it
# is visible to FROM lines.
ARG HARDENED_BASE_IMAGE=dhi.io/node:24-alpine3.24@sha256:1103ff956dbe308ef3341a73ab47dfdc008b429e75129dd9207da30ac039a840

# Common Stage
# Pin the image index digest, never a per-platform manifest digest: buildx
# resolves a digest the same for every --platform, so arm64 built amd64 (#1021).
FROM node:24-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS base
WORKDIR /home/node/app

LABEL maintainer="CodesWhat"
EXPOSE 3000

ENV WORKDIR=/home/node/app
ENV DD_LOG_FORMAT=text
# DD_VERSION intentionally omitted from base stage so the heavy install/
# build layers stay cacheable across release tags. The release stage at
# the bottom of this file reintroduces ARG/ENV DD_VERSION as the final
# layer, where only the metadata changes per build.

# Exec form, no shell: /bin/healthcheck reads DD_SERVER_ENABLED, DD_SERVER_PORT and
# DD_SERVER_TLS_ENABLED itself, and hands HTTPS to node dist/healthcheck.js.
HEALTHCHECK --interval=30s --timeout=5s CMD ["/bin/healthcheck"]

# Install system packages. Scanner and signature tooling (Trivy, Grype, Syft, cosign) is not
# baked into the image; Drydock runs them from pinned worker images (app/configuration/index.ts).
RUN apk add --no-cache \
    bash=5.3.9-r1 \
    git=2.54.1-r0 \
    jq=1.8.2-r0 \
    libcurl=8.23.0-r0 \
    libexpat=2.11.0-r0 \
    openssl=3.5.10-r0 \
    su-exec=0.3-r0 \
    tini=0.19.0-r3 \
    tzdata=2026f-r0 \
    zlib=1.4-r0 \
    && apk upgrade --no-cache libcrypto3 libssl3 \
    && apk add --no-cache --upgrade 'busybox-binsh>=1.37.0-r35' 'busybox>=1.37.0-r35' 'ssl_client>=1.37.0-r35' \
    && mkdir -m 0700 /store && chown node:node /store

# Build stage for healthcheck binary (~65KB static binary)
# Also an image index digest, never a per-platform manifest digest: a manifest
# pin would compile this C stage for the wrong architecture (#1021).
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS healthcheck-build
RUN apk add --no-cache gcc=15.2.0-r5 musl-dev=1.2.6-r3
COPY healthcheck.c /src/healthcheck.c
RUN gcc -Os -static -s -o /bin/healthcheck /src/healthcheck.c

# Build stage for backend app
FROM base AS app-build

# Copy app package.json
COPY app/package* ./

# Install dependencies (including dev)
RUN npm ci --include=dev --omit=optional --no-audit --no-fund --no-update-notifier

# Copy app source
COPY app/ ./

# Build and remove dev dependencies
RUN npm run build \
    && npm prune --omit=dev

# Build stage for frontend UI. Runs on the build host's own platform: the output
# (ui/dist) is static assets, identical for every target arch, so emulating it
# under QEMU for arm64 only made vite hang (v1.9.0-rc.1 release-cut timeout).
# Keep the same digest pin as base (#1021).
FROM --platform=$BUILDPLATFORM node:24-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS ui-build
WORKDIR /home/node/ui

# Copy ui package.json
COPY ui/package* ./

# Install ui dependencies
RUN npm ci --no-audit --no-fund --no-update-notifier

# Copy ui sources and build static assets
COPY ui/ ./
RUN npm run build

# ---------------------------------------------------------------------------
# Hardened target (opt-in): `docker build --target hardened .`
#
# Shell-less Docker Hardened Images Node 24 runtime, UID 1000, no package
# manager. The final stage is COPY-only, so nothing in it can need a shell and
# no RUN is ever emulated under QEMU for the target architecture. These stages
# sit above `release` on purpose: a plain `docker build` builds the LAST stage,
# and that has to stay the default image.
#
# dhi.io needs `docker login dhi.io`. The base is the HARDENED_BASE_IMAGE arg
# declared at the top of this file; the default build never touches dhi.io.
# ---------------------------------------------------------------------------

# Static tini for the target architecture, fetched on the build host and
# checked against the sha256 published with the v0.19.0 release. Also builds
# the empty /store the process owns (the base has no mkdir to run later).
FROM --platform=$BUILDPLATFORM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS hardened-rootfs
ARG TARGETARCH
ARG TINI_VERSION=0.19.0
ARG TINI_SHA256_AMD64=c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee
ARG TINI_SHA256_ARM64=eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9
SHELL ["/bin/ash", "-eo", "pipefail", "-c"]
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) tini_sha256="${TINI_SHA256_AMD64}" ;; \
      arm64) tini_sha256="${TINI_SHA256_ARM64}" ;; \
      *) echo "hardened image: unsupported TARGETARCH '${TARGETARCH}'" >&2; exit 1 ;; \
    esac; \
    mkdir -p /rootfs/usr/bin /rootfs/store; \
    wget -q -O /rootfs/usr/bin/tini "https://github.com/krallin/tini/releases/download/v${TINI_VERSION}/tini-static-${TARGETARCH}"; \
    echo "${tini_sha256}  /rootfs/usr/bin/tini" | sha256sum -c -; \
    chmod 0755 /rootfs/usr/bin/tini; \
    chmod 0700 /rootfs/store

# healthcheck.c with the Node path of the DHI base (apk nodejs-24 lives in
# /usr/bin, not /usr/local/bin). Same source and flags as healthcheck-build.
FROM healthcheck-build AS hardened-healthcheck-build
RUN gcc -Os -static -s -DHEALTHCHECK_NODE_PATH='"/usr/bin/node"' -o /bin/healthcheck-hardened /src/healthcheck.c

FROM ${HARDENED_BASE_IMAGE} AS hardened
WORKDIR /home/node/app

LABEL maintainer="CodesWhat"
EXPOSE 3000

ENV WORKDIR=/home/node/app
ENV DD_LOG_FORMAT=text

# Exec form, no shell: same probe binary as the default image.
HEALTHCHECK --interval=30s --timeout=5s CMD ["/bin/healthcheck"]

COPY --from=hardened-healthcheck-build /bin/healthcheck-hardened /bin/healthcheck
COPY --from=hardened-rootfs /rootfs/usr/bin/tini /usr/bin/tini
COPY --from=hardened-rootfs --chown=1000:1000 --chmod=0700 /rootfs/store/ /store/

# License and attribution notices (MIT requires the upstream WUD copyright to travel with the image)
COPY LICENSE NOTICE /

COPY --from=app-build /home/node/app/node_modules ./node_modules
COPY --from=app-build /home/node/app/dist ./dist
COPY --from=app-build /home/node/app/package.json ./package.json
COPY --from=ui-build /home/node/ui/dist/ ./ui

# No privilege drop in this image: it starts as the node user, so Docker applies
# group_add directly. dist/entrypoint.js runs the startup checks, then the app.
USER 1000:1000
ENTRYPOINT ["tini", "-g", "--", "node", "dist/entrypoint.js"]

ARG DD_VERSION=unknown
ENV DD_VERSION=$DD_VERSION

# Release stage
FROM base AS release
ENV DD_LOG_FORMAT=text

# Remove unnecessary network utilities (busybox symlinks) and npm to reduce attack surface.
# curl was removed from the apk install list above in v1.7.0 (deprecated since
# v1.5.x, warned about through v1.6.0); the image healthcheck has used the
# compiled /bin/healthcheck binary since v1.5.0, so nothing in the image
# depends on curl anymore. User-defined HEALTHCHECK overrides that still shell
# out to curl will break — see DEPRECATIONS.md.
# Also strip root from every /etc/group member list (groups and GIDs stay).
# Docker's supplementary list for a root process is root's /etc/group memberships
# plus group_add; without this, group_add GIDs are indistinguishable from
# wheel/disk/adm, and the entrypoint can't safely carry them across the
# privilege drop.
RUN rm -f /usr/bin/wget /usr/bin/nc \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && awk -F: 'BEGIN { OFS = ":" } \
        { n = split($4, m, ","); o = ""; \
          for (i = 1; i <= n; i++) if (m[i] != "" && m[i] != "root") o = o (o == "" ? "" : ",") m[i]; \
          $4 = o; print }' /etc/group > /tmp/group.new \
    && cat /tmp/group.new > /etc/group \
    && rm /tmp/group.new

# Copy healthcheck binary (65KB static, default HEALTHCHECK probe)
COPY --from=healthcheck-build /bin/healthcheck /bin/healthcheck

# License and attribution notices (MIT requires the upstream WUD copyright to travel with the image)
COPY LICENSE NOTICE /

# Default entrypoint
COPY --chmod=755 Docker.entrypoint.sh /usr/bin/entrypoint.sh
ENTRYPOINT ["tini", "-g", "--", "/usr/bin/entrypoint.sh"]
CMD ["node", "dist/index.js"]

## Copy node_modules
COPY --from=app-build /home/node/app/node_modules ./node_modules

# Copy app (dist)
COPY --from=app-build /home/node/app/dist ./dist
COPY --from=app-build /home/node/app/package.json ./package.json

# Copy ui
COPY --from=ui-build /home/node/ui/dist/ ./ui

# DD_VERSION is the only per-build-tag layer — keep it last so every
# layer above remains cache-hittable across rc.N → rc.N+1 builds.
ARG DD_VERSION=unknown
ENV DD_VERSION=$DD_VERSION