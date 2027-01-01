#!/bin/sh
# Run once in a fresh, isolated Debian sandbox before restoring user files.
# No repository script, checkpoint, provider key or user input is available.
set -eu
test "$(id -u)" = 0
test "$(uname -m)" = x86_64
grep -qx 'VERSION_CODENAME=trixie' /etc/os-release
export DEBIAN_FRONTEND=noninteractive
export HOME=/root
export PATH=/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin
engine=5:29.9.3-1~debian.13~trixie
compose=docker-compose-plugin=5.8.1-1~debian.13~trixie
buildx=docker-buildx-plugin=0.39.1-1~debian.13~trixie
containerd=containerd.io=2.4.3-1~debian.13~trixie
node_version=26.15.1
pnpm_version=12.21.0
supabase_version=2.122.1
# The image is built without a running daemon. Start one on every boot.
if [ -f /etc/fleet-dev-tools ]; then
  for spec in "docker-ce=$engine" "docker-ce-cli=$engine" "$compose" "$buildx" "$containerd"; do
    test "$(dpkg-query -W -f='${Version}' "${spec%%=*}")" = "${spec#*=}"
  done
  test "$(node -v)" = "v$node_version"
  test "$(pnpm -v)" = "$pnpm_version"
else
  install -m 0755 -d /etc/apt/keyrings
  key=/etc/apt/keyrings/docker.asc
  curl --proto '=https' -fsS --retry 2 --max-time 20 https://download.docker.com/linux/debian/gpg -o "$key"
  echo "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  $key" | sha256sum -c -
  chmod 0644 "$key"
  echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable' > /etc/apt/sources.list.d/docker.list
  apt-get update -qq -o Acquire::Retries=2
  apt-get install -y -qq --no-install-recommends \
    docker-ce="$engine" docker-ce-cli="$engine" "$containerd" \
    "$compose" "$buildx" \
    libatomic1 xz-utils
  apt-get clean
  if ! command -v node >/dev/null || [ "$(node -v)" != "v$node_version" ]; then
    cd /root
    curl --proto '=https' -fsS --retry 2 --max-time 45 "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-x64.tar.xz" -o node.tar.xz
    echo '382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae  node.tar.xz' | sha256sum -c -
    tar -xJf node.tar.xz --strip-components=1 -C /usr/local
    rm -f node.tar.xz
  fi
  npm install --global --prefix /usr/local --no-audit --no-fund --ignore-scripts pnpm@"$pnpm_version"
  node -v
  pnpm -v
  # Install the upstream binary inside the machine, outside any checkpoint.
  cd /root
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 50 \
    "https://github.com/supabase/cli/releases/download/v$supabase_version/supabase_linux_amd64.tar.gz" -o supabase.tar.gz
  echo '3e54b98e5ead7be0a3b0753526833d4cc9a55304e4d57da0d72f1efc342738ea  supabase.tar.gz' | sha256sum -c -
  tar -xzf supabase.tar.gz --no-same-owner -C /usr/local/bin supabase
  rm -f supabase.tar.gz
fi
test "$(supabase --version)" = "$supabase_version"
docker compose version
docker buildx version
# The single trusted user can administer Docker inside this disposable
# machine. Do not mount an external socket or expose a TCP listener.
if ! docker info >/dev/null 2>&1; then
  nohup dockerd --host=unix:///var/run/docker.sock >/var/log/fleet-docker.log 2>&1 </dev/null &
  for i in $(seq 1 30); do
    if docker info >/dev/null 2>&1; then break; fi
    sleep 1
  done
fi
docker info --format '{{.ServerVersion}}'
if [ "$1" != root ]; then
  chown "$1" /var/run/docker.sock
fi
