# syntax=docker/dockerfile:1

FROM docker.io/cloudflare/sandbox:0.12.4@sha256:e83bb4d6d9748b93a4b876ce0852b5e93d8e0893da10c59d425770aef0d73738 AS sandbox-supervisor

FROM ghcr.io/renovatebot/renovate:43.279.0@sha256:12ff9ccbded485ab4187f0b56713ca3514fd5802e347441236a9153efa033aeb

USER root

RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    file \
    fuse-overlayfs \
    fuse3 \
    s3fs \
    squashfs-tools \
    squashfuse \
  && rm -rf /var/lib/apt/lists/* \
  && sed -i 's/#user_allow_other/user_allow_other/' /etc/fuse.conf \
  && ln -sf /proc/mounts /etc/mtab \
  && mkdir -p /workspace/cache/containerbase /workspace/cache/renovate

COPY --from=sandbox-supervisor /container-server/sandbox /sandbox

ENV RENOVATE_BINARY_SOURCE=install \
  RENOVATE_CACHE_DIR=/workspace/cache/renovate \
  RENOVATE_CONTAINERBASE_DIR=/workspace/cache/containerbase

WORKDIR /workspace

EXPOSE 3000

ENTRYPOINT ["/sandbox"]
CMD ["/bin/true"]
