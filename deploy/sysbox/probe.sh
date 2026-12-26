#!/bin/bash
# Run inside a disposable member workspace with an approved local BusyBox image.
set -euo pipefail
[[ $(id -un) == dev && ${AF_SYSBOX_WORKSPACE:-} == 1 ]]
[[ ${DOCKER_HOST:-} == unix:///var/run/docker.sock ]]
docker compose version
docker info --format '{{.DockerRootDir}}'
: "${PROBE_IMAGE:?Use a locally loaded BusyBox image}"
: "${PROBE_ID:?Choose a unique disposable identifier}"
[[ $PROBE_ID =~ ^[a-z0-9]{1,32}$ ]]
vol=af-probe-$PROBE_ID
case ${1:-} in
  write)
    if docker volume inspect "$vol" >/dev/null 2>&1; then exit 1; fi
    docker run --pull=never --rm --network none -v "$vol:/check" "$PROBE_IMAGE" sh -ec 'echo "$1" >/check/id' sh "$PROBE_ID"
    ;;
  read)
    docker volume inspect "$vol" >/dev/null
    [[ $(docker run --pull=never --rm --network none -v "$vol:/check:ro" "$PROBE_IMAGE" cat /check/id) == "$PROBE_ID" ]]
    ;;
  absent)
    volumes=$(docker volume ls -q)
    if grep -Fxq "$vol" <<< "$volumes"; then exit 1; fi
    ;;
  *) echo 'Use write, read or absent' >&2; exit 2 ;;
esac
echo "Passed: $1"
