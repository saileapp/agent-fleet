#!/bin/bash
# Keep the root supervisor away from the member's working directory and PATH.
set -eu
cd /
agent_path=$PATH
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
if [[ ${AF_SYSBOX_WORKSPACE:-} != 1 || -S /var/run/docker.sock ]]; then
    echo "Expected a Sysbox workspace with no existing Docker socket" >&2
    exit 1
fi
read -r inside outside length < /proc/self/uid_map
if [[ $inside != 0 || $outside == 0 || $length -lt 65536 ]]; then
    echo "Expected a remapped workspace user namespace" >&2
    exit 1
fi
agent=
daemon=
stop_children() {
    trap - EXIT TERM INT
    for child in "$agent" "$daemon"; do
        if [[ -n $child ]]; then
            kill -TERM "$child" 2>/dev/null || true
            wait "$child" 2>/dev/null || true
        fi
    done
}
trap stop_children EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
# Never forward member credentials into the engine's environment.
env -i PATH="$PATH" HOME=/root dockerd --host=unix:///var/run/docker.sock --group=docker &
daemon=$!
as_dev=(setpriv --reuid=dev --regid=dev --init-groups /usr/bin/env PATH="$agent_path" HOME=/home/dev USER=dev LOGNAME=dev DOCKER_HOST=unix:///var/run/docker.sock)
for ((attempt=0; attempt<60; attempt++)); do
    kill -0 "$daemon" || exit 1
    if "${as_dev[@]}" /usr/bin/timeout 2 /usr/bin/docker info >/dev/null 2>&1; then
        (
            cd /home/dev
            exec "${as_dev[@]}" /usr/local/bin/entrypoint.sh "$@"
        ) &
        agent=$!
        # A lost engine must not leave a healthy-looking agent behind.
        status=0
        wait -n -p finished "$agent" "$daemon" || status=$?
        if [[ ${finished:-} == "$daemon" ]]; then
            daemon=
            exit 1
        fi
        agent=
        exit "$status"
    fi
    sleep 1
done
echo 'Workspace Docker engine never became ready' >&2
exit 1
