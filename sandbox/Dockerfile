FROM ghcr.io/paperclipai/paperclip@sha256:44a97d91f39f463c365e251a331a5a0f31e69c098ecebaeda621f3494bb52470 AS paperclip
FROM node:26.15.1-trixie-slim
RUN set -eu; \
    test "$(uname -m)" = x86_64; \
    apt-get update; \
    apt-get install -y --no-install-recommends bash ca-certificates curl git openssh-client python3 ripgrep unzip xz-utils tar gzip coreutils libatomic1; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl --proto '=https' -fsS --retry 2 --max-time 30 https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc; \
    echo '1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  /etc/apt/keyrings/docker.asc' | sha256sum -c -; \
    echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable' > /etc/apt/sources.list.d/docker.list; \
    apt-get update -o Acquire::Retries=2; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      docker-ce=5:29.9.3-1~debian.13~trixie docker-ce-cli=5:29.9.3-1~debian.13~trixie \
      containerd.io=2.4.3-1~debian.13~trixie docker-compose-plugin=5.8.1-1~debian.13~trixie \
      docker-buildx-plugin=0.39.1-1~debian.13~trixie; \
    rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 90 \
      https://github.com/supabase/cli/releases/download/v2.122.1/supabase_linux_amd64.tar.gz -o /tmp/supabase.tar.gz; \
    echo '3e54b98e5ead7be0a3b0753526833d4cc9a55304e4d57da0d72f1efc342738ea  /tmp/supabase.tar.gz' | sha256sum -c -; \
    tar -xzf /tmp/supabase.tar.gz --no-same-owner -C /usr/local/bin supabase; \
    rm /tmp/supabase.tar.gz; \
    touch /etc/fleet-dev-tools
RUN set -eu; \
    npm install --global --prefix /usr/local --include=optional --ignore-scripts --omit=dev --no-audit --no-fund \
        pnpm@12.21.0 @openai/codex@0.177.4 @anthropic-ai/claude-code@2.1.358; \
    (cd /usr/local/lib/node_modules/@anthropic-ai/claude-code && node ./install.cjs); \
    npm cache clean --force
COPY --from=paperclip /opt/paperclip-runner/provider-pack/provider-assets/antigravity/linux-x64/ /opt/paperclip-runner/provider-pack/provider-assets/antigravity/linux-x64/
RUN set -eu; \
    ln -s /opt/paperclip-runner/provider-pack/provider-assets/antigravity/linux-x64/agy /usr/local/bin/agy; \
    echo '1030610322de110757a2e4b811187ba06ff14a81a8f1cb10ac66935690250cbe  /usr/local/bin/agy' | sha256sum -c -
ENV AGY_CLI_DISABLE_AUTO_UPDATE=1 DISABLE_AUTOUPDATER=1 HOME=/home/node
USER node
WORKDIR /home/node
RUN set -eu; \
    node --version | grep -Fx 'v26.15.1'; pnpm --version | grep -Fx '12.21.0'; npm --version; \
    docker --version; dockerd --version; docker compose version; docker buildx version; \
    supabase --version | grep -Fx '2.122.1'; \
    codex --version | grep -F '0.177.4'; \
    claude --version | grep -F '2.1.358'; \
    agy --version | grep -F '1.5.19'; \
    test "$(id -u)" != 0; test -w /tmp; git --version; tar --version
ENTRYPOINT []
CMD ["/bin/bash"]
