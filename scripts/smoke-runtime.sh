#!/usr/bin/env bash
set -euo pipefail

readonly image="galley-la-renovate:smoke"
container=""

cleanup() {
  if [[ -n "${container}" ]]; then
    docker rm --force "${container}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

docker build \
  --file containers/renovate/Dockerfile \
  --platform linux/amd64 \
  --tag "${image}" \
  .

container=$(docker run \
  --detach \
  --platform linux/amd64 \
  --publish 127.0.0.1::3000 \
  "${image}")
readonly container

readonly port=$(docker port "${container}" 3000/tcp | awk -F: '{ print $NF }')
readonly base_url="http://127.0.0.1:${port}"

for _ in {1..30}; do
  if curl --fail --max-time 2 --silent "${base_url}/api/ping" >/dev/null; then
    break
  fi
  sleep 0.5
done

curl --fail --max-time 5 --silent "${base_url}/api/ping" \
  | grep --quiet '"status":"healthy"'

readonly renovate_result=$(curl \
  --fail \
  --max-time 35 \
  --silent \
  --header 'content-type: application/json' \
  --data '{"command":"renovate --version","timeoutMs":30000}' \
  "${base_url}/api/execute")

grep --quiet '"success":true' <<<"${renovate_result}"
grep --quiet '43\.279\.0' <<<"${renovate_result}"

readonly backup_tools_result=$(curl \
  --fail \
  --max-time 35 \
  --silent \
  --header 'content-type: application/json' \
  --data '{"command":"for tool in mksquashfs squashfuse fuse-overlayfs s3fs; do command -v \"$tool\" || exit 1; done","timeoutMs":30000}' \
  "${base_url}/api/execute")

grep --quiet '"success":true' <<<"${backup_tools_result}"

printf 'Renovate runtime smoke test passed.\n'
