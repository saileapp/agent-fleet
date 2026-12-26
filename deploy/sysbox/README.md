# Sysbox workspace pilot

Experimental Docker adapter extension for Agent Fleet v0.62.0. The control plane still uses host Docker. Only developer workspaces opt into Sysbox, each with one inner Docker engine. This is a deployment-wide workspace setting. Leave both flags unset and keep the upstream workspace image for ordinary Docker.

## Trust boundary

Use a disposable Linux test host with a compatible Docker Engine and [Sysbox](https://github.com/nestybox/sysbox/blob/master/docs/quickstart/dind.md). Keep it separate from production, management networks, real credentials and private source. Preserve the default host runtime. Use private access and synthetic member accounts. The host socket belongs only in the trusted control plane.

The new image starts a root supervisor inside the remapped namespace. It starts a private Unix-socket daemon and drops to dev for the upstream agent. A member with Docker access effectively controls their entire workspace including credentials and other sessions. Use equally trusted projects only. Per-project Compose names and distinct published ports separate services, not secrets. Never grant a workspace host Docker access. Do not use this image without Sysbox.

## Build on the test host

From the fork root, first prepare the usual private [Compose configuration](../../guide/operate/compose/install.md) and a fresh data directory. Keep the checkout pinned. Use a reviewed upstream workspace image matching the fork base. Verify its digest independently before supplying it. Builds fetch upstream packages. Record the exact dependency versions and built image IDs before any wider use.

Add these settings to deploy/compose/.env, replacing any existing values. The local control-plane tag prevents overwriting a published image.

```dotenv
REGISTRY=local/af-pilot
VERSION=sysbox-test
WS_IMAGE=local/af-pilot/workspace:sysbox-test
AF_DOCKER_RUNTIME=sysbox-runc
AF_DOCKER_PERSIST_STORAGE=true
AF_MCP_CATALOG=off
```

```sh
docker info --format '{{json .Runtimes}}' | grep -F sysbox-runc
docker build --build-arg BASE_IMAGE="${BASE_IMAGE:?Set the verified workspace image with digest}" \
  -t local/af-pilot/workspace:sysbox-test deploy/sysbox
cd deploy/compose
docker compose build cp
docker compose up -d --pull never cp
curl --fail http://127.0.0.1:8099/healthz
```

The control plane binds loopback by default. Complete private TLS and authenticated sign-in per the upstream guide. Do not expose the pilot publicly. Recreate stopped workspaces through the console for settings changes. Missing runtime registration should fail the launch. Do not switch to privileged mode to work around failures.

## Live acceptance checks

1. Create two disposable members. Inspect their workspace containers from the test host. Confirm sysbox-runc, distinct networks, distinct af-inner-* volumes and no host socket. Verify both can write their own home and restart the agent.
2. Copy probe.sh into both workspaces. In A load a reviewed BusyBox image into the inner engine. Export PROBE_IMAGE as its local tag and PROBE_ID as a fresh lowercase alphanumeric string in both terminals. Run bash probe.sh write in A and bash probe.sh absent in B.
3. Stop A through Agent Fleet. Start A, re-export the same values and run bash probe.sh read without reloading the image. Check B still runs. Confirm ownership and contents of a dummy home file. Check Playwright and preview routing.
4. Run two independent Compose projects using separate names and ports. Check distinct test data, preview sign-in, simultaneous resource usage and a clean shutdown. Test Supabase separately with distinct project IDs and nonoverlapping ports.
5. Only for disposable data, verify permanent removal through the adapter's Destroy path deletes A's af-inner volume and preserves B's. Check host volumes independently. Never prune a stopped workspace's volume.

## Lifecycle and rollback

With persistence on, a random ID in inner-docker-volume under the control-plane workspace data directory selects a named Docker volume mounted at /var/lib/docker. Ordinary Stop retains it. Destroy tries to remove it before deleting the directory and returns an error on removal failure. Disabling persistence detaches the old volume. Re-enabling it reuses the marker. Clean home does not clear the volume. Do not manually delete or copy markers between deployments. The volume is separate from home backups. Stop the engine and back up or retire its data independently. Monitor disk usage. No disk quota is added.

To roll back, stop pilot workspaces, record retained volumes, restore the original image settings and unset both flags. Recreate the control plane from the original version. Upstream code does not manage the additional volumes. Account for retained data before deleting anything.

## Local verification

From control-plane with Go 1.27.5, run:

```sh
go build ./internal/runtime
go test -run '^(TestSysboxAdapter|TestWorkspaceDockerArgs|TestInnerDockerLifecycle)$' ./internal/runtime
```

The adapter tests simulate Docker. Image builds, Sysbox startup, real volume persistence, shutdown, networking and application behavior still need the live checks above.
