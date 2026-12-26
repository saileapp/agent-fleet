# Build against the matching upstream Debian trixie workspace image.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      docker.io docker-cli docker-compose iptables util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && usermod -aG docker dev \
 && find / -xdev -type f -perm /6000 ! -path /usr/lib/chromium/chrome-sandbox -exec chmod a-s {} + \
 && docker compose version && command -v dockerd && command -v setpriv
COPY --chmod=0755 start.sh /usr/local/sbin/af-inner-start
ENTRYPOINT ["/usr/local/sbin/af-inner-start"]
CMD ["/usr/local/bin/workspace-agent"]
