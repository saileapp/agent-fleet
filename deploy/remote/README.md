# Remote machine pilot

Read the [design](../../docs/design/remote-machines.md) first. Use an isolated test deployment with synthetic accounts. One dedicated Linux machine serves one Fleet membership. Existing Docker and ECS installations need no changes. There is no automatic migration.

## Build

From the repository root on a build host with the Go version in control-plane/go.mod and Docker, run

```sh
(cd control-plane && CGO_ENABLED=0 go build -mod=readonly -o ../af-machine ./cmd/af-machine)
docker build -f control-plane/Dockerfile -t af-control:remote .
```

Use matching builds of the control plane, worker and workspace image. Preload the workspace image on the worker and obtain its repository digest from the trusted registry. Keep provider keys out of the build context.

## Control plane

Use a fresh, authenticated Fleet configuration with OAuth, durable database, key material and private access. The following Linux Compose fragment assumes the private host IP is 10.20.0.2 and an existing OAuth configuration in a protected file. Substitute your own IP. Host networking lets the listener bind directly to that address and preserve peer IPs. Check all other Fleet listeners before startup. Keep the dashboard on loopback behind the existing authenticated endpoint.

```yaml
services:
  control:
    image: af-control:remote
    user: "1000:1000"
    network_mode: host
    restart: unless-stopped
    env_file: [./fleet-auth.env]
    environment:
      AUTH: oauth
      CP_ADDR: 127.0.0.1:8099
      WS_DATA: /data
      AF_RUNTIME: remote
      AF_MACHINE_PROVIDER: manual
      AF_MACHINE_LISTEN: 10.20.0.2:9443
      AF_MACHINE_CERT: /etc/fleet/server.pem
      AF_MACHINE_KEY: /etc/fleet/server.key
      AF_MACHINE_REGISTRY: /registry
    volumes:
      - ./data:/data
      - ./registry:/registry
      - ./private:/etc/fleet:ro
```

Precreate the data and registry directories with mode 0700 owned by the service UID. Give that UID read access to the TLS certificate chain and private key. Restrict the machine port to workers on the private network. Use a private CA and include the server hostname in the certificate SAN. The machine listener carries Fleet-to-agent traffic. Workspace callbacks need a separately reachable authenticated Fleet HTTPS endpoint with trusted certificates. Review AF_CP_INTERNAL_URL and AF_CP_INTERNAL_LISTEN if using a separate callback listener. Keep Docker access, administrator credentials and cloud metadata unavailable to workspace processes. Do not put provider secrets in WS_ENV.

## Dedicated worker

Prepare a Linux worker with systemd, Docker, util-linux, GNU coreutils, and a dedicated service account with UID and GID 1000 matching the workspace image. The runner gets the docker group, which grants host-level privileges on this worker. Reserve loopback port 17700 for the workspace. Restrict outbound access to management services and block container access to instance metadata at the host firewall. The standard Docker adapter includes SYS_ADMIN for browser support. Treat the worker VM as the security boundary. This pilot does not implement the optional Docker egress gateway.

Install these files as an operator on the worker from a trusted copy of the build

```sh
install -d -m 0755 /etc/af-machine /usr/local/libexec
install -m 0755 af-machine /usr/local/bin/
install -m 0755 deploy/remote/af-machine-prepare /usr/local/libexec/
install -m 0644 deploy/remote/af-machine.service /etc/systemd/system/
install -m 0644 ca.pem /etc/af-machine/ca.pem
systemctl daemon-reload
```

Set /etc/af-machine/worker.env, owned by root, replacing the example address and digest

```ini
AF_SERVER=fleet.internal.example:9443
AF_IMAGE=registry.example/workspace@sha256:REPLACE_WITH_64_HEX_DIGITS
AF_STORAGE=manual
```

For an existing machine, ensure /srv/af-workspaces is persistent and owned by 1000:1000 with mode 0700. On the control plane, run the operator utility as the registry owner from the Compose directory. Set MEMBER to the 32-character lowercase membership ID from Fleet's memberships table. Each membership has its own ID even when a person belongs to several teams.

```sh
./af-machine invite -registry "$PWD/registry" -member "$MEMBER" -identity "$PWD/invitation.json"
```

Transfer the file privately to /etc/af-machine/invitation.json on that worker, root-owned with mode 0600. Remove the transfer copy. Run `systemctl enable --now af-machine.service` on the worker within 15 minutes. Inspect `journalctl -u af-machine.service` for errors. Preserve /var/lib/af-machine/identity.json through restarts and keep it outside developer storage. To rotate a manual identity, stop the workspace, runner and controller, quarantine both identity and membership registry record, then re-enroll. Never use this procedure for cloud records.

## Optional DigitalOcean provider

**Starting a workspace in this mode can incur charges.** Use a separate, single-writer registry and deployment, with no manual invitations. Configure spending alerts. Only enable this mode after approving the image, region, costs and member list. Review automatic start policies before enabling access.

Prepare a clean private snapshot with the worker prerequisites above, AF_STORAGE=digitalocean, cloud-init active, service installed and disabled, and no identity, invitation, user data, host keys or existing workspace mounts. Disable competing volume automounts. The supplied helper checks for the expected by-id device and ext4 filesystem before mounting. It never formats a disk. Verify this on a test image before using real data.

Use a dedicated VPC, project and firewall tag. Require no inbound rules on the tag firewall and check for overlapping firewalls. Allow outbound TLS to the private control plane and required dependencies. Keep the private source IP intact. Keep the cloud token in a separate file readable only by the control-plane service. Limit it to firewall reads, volume creation and reads, attachment, Droplet creation, reads and deletion, tag operations, project assignment and associated resource reads. Isolate the cloud account from management resources where possible.

Change AF_MACHINE_PROVIDER to digitalocean and set AF_MACHINE_DO_CONFIG to /etc/fleet/ocean.json. Replace every placeholder, including the numeric IDs. This example targets 4 vCPUs and 8 GiB. Confirm regional availability before enabling it.

```json
{
  "Deployment": "pilot", "Region": "sfo3", "Size": "s-4vcpu-8gb-intel",
  "VPC": "<vpc-uuid>", "Project": "<project-uuid>", "Firewall": "<firewall-uuid>",
  "Tag": "fleet-workers", "TokenFile": "/etc/fleet/do-token",
  "Snapshot": 0, "SSHKey": 0, "HomeGiB": 50,
  "Members": ["<approved-membership-id>"]
}
```

## Verification and recovery

1. Start two test members. In each workspace create a different marker in home, open a terminal and run the same application port. Confirm each authenticated preview reaches only its owner. Verify a third member cannot start a machine.
2. Stop one through Fleet and verify its peer remains available. On manual hosts confirm container removal. On DigitalOcean confirm Droplet deletion and volume detachment directly. Storage and snapshot charges continue. Restart and check the marker, workspace identity and app login behavior. A persisted home cannot guarantee third-party token validity.
3. Back up the registry, database, encryption keys and volumes together. A failed start, disconnection or controller restart can leave billable compute. There is no background orphan collector. Retry Stop for a known machine after restoring connectivity. Resolve uncertain creation manually by comparing the recorded IDs, tags, VPC and provider inventory. The resource name is af- followed by the first 28 lowercase hex digits of SHA-256 of deployment/member. Freeze starts during recovery. Never clear a pending record to force another purchase.
4. To roll back, stop all workspaces and confirm cloud inventory before shutting down the controller. Preserve storage and registry backups. Revert to the previous deployment with its own database. Permanent erasure requires a separate operator decision.
