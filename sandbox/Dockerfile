FROM ghcr.io/paperclipai/paperclip@sha256:44a97d91f39f463c365e251a331a5a0f31e69c098ecebaeda621f3494bb52470 AS paperclip
FROM node:26.15.1-trixie-slim
RUN set -eu; \
    test "$(uname -m)" = x86_64; \
    apt-get update; \
    apt-get install -y --no-install-recommends bash ca-certificates curl git openssh-client python3 ripgrep unzip xz-utils tar gzip coreutils libatomic1; \
    rm -rf /var/lib/apt/lists/*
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
    codex --version | grep -F '0.177.4'; \
    claude --version | grep -F '2.1.358'; \
    agy --version | grep -F '1.5.19'; \
    test "$(id -u)" != 0; test -w /tmp; git --version; tar --version
ENTRYPOINT []
CMD ["/bin/bash"]
