# Session sandboxes (opt-in pilot)

Use one disposable machine per active session. Follow-up tasks can use the same
working tree and running processes. Different sessions have separate machines,
even for the same user. The existing Fleet workspace path is unchanged.

The Console talks to `POST /api/sandbox-sessions`. Fleet resolves
the tenant and membership without creating a workspace. Only the selected
member's grants apply. Fleet forwards requests over a private Unix socket
to a single broker on the control-plane host. This process owns the Daytona
v2 client and the durable SQLite database. All task execution happens remotely.

## Try it on a separate test installation

1. Build the Console and control plane from this branch in CI. Deploy the
   Console assets including `sandboxes.html`, its JS and CSS. For the broker,
   use Linux, Node 24.12+ and `npm ci --omit=dev --ignore-scripts` in this
   directory on a build machine. Copy this directory with production modules
   to the test installation.
2. Give the broker a private persistent directory such as
   `/var/lib/fleet-sandbox`, mode 0700. Run it as the same unprivileged UID
   as the control plane. For separate containers, mount the socket directory
   into both at the same path. Never mount it into agent machines. Protect
   the storage and backups as credentials. Use a dedicated volume with a
   quota, free-space alerts and room for SQLite rollback journals.
3. Create `members.json` there with mode 0600. Replace both placeholders
   with the tenant ID and membership ID from the Fleet store. The member
   ID is specific to this tenant. For a first smoke test, grant a trusted
   test account a shell in a dedicated Daytona project with no sensitive
   network access or secrets.

```json
[
  {
    "tenant": "<tenant ID>",
    "member": "<membership ID>",
    "programs": {
      "shell": { "start": ["sh", "-s"] }
    }
  }
]
```

4. Set `AF_SANDBOX_SOCKET=/var/lib/fleet-sandbox/broker.sock` on the broker
   and control plane. Without this switch the route is absent. Keep normal
   Fleet authentication enabled. Only the broker receives `DAYTONA_API_KEY`
   and `AF_SANDBOX_IMAGE`. Use a dedicated v2 project with sandbox create,
   read and delete access, spending limits and a trusted Linux image with a
   non-root user, writable /tmp, sh, GNU tar, gzip, coreutils and any agent
   CLIs. Leave /tmp/fleet absent. No Docker daemon is provisioned.
   For a shell smoke test, `AF_SANDBOX_IMAGE=default` asks Daytona to use
   its default Linux image. Use a pinned agent image for actual CLI work.
5. Start one broker with `node --max-old-space-size=192 src/main.ts` from
   this directory. Bound the whole service separately, for example with
   systemd `CPUQuota=50%`, `MemoryMax=768M` and `TasksMax=48`. Allow running
   jobs to finish on shutdown. Restart to reload grants. Start the control
   plane with the same socket setting.
6. In the Console, choose **Start → New sandbox session** or use the plus
   beside **Sandbox sessions**. No workspace power-up is required. The old
   `/sandboxes.html` bookmark forwards to `/?sandbox=new`. Tasks create
   billable resources. Choose **Shell** and run
   `echo hello > note && hostname`, wait for **ready**, select **Sleep**
   and wait for **sleeping**. Run `cat note && hostname` in the same session.
   Check that the file returned on fresh compute. Archive the session and
   confirm the machine was removed in Daytona.

The session pane polls for the most recent 32 KiB of combined output while
a task runs and shows the last 20 tasks. It does not provide an interactive
terminal. Only explicitly configured agents are available. The workspace
preview menu and subscription accounts still belong to the workspace.

## Agent image

The default Linux image may run as root and lack the agent tools. For a
dedicated Linux amd64 image, submit [the Dockerfile](Dockerfile) to Daytona's
image builder. It installs Git, Node, Codex and Claude Code, then copies the
Antigravity CLI from a pinned Paperclip image and verifies its checksum.
It runs version checks as the unprivileged node user. No repository,
provider key or model login belongs in the image.

Use a separate build credential with image read and write permissions.
Wait until the build is ready, set `AF_SANDBOX_IMAGE` to the returned image
ID and restart the broker. The runtime key only needs the sandbox permissions
above. Use a fresh session to check `id -u`, `codex --version`,
`claude --version` and `agy --version`. Verify that the UID is nonzero and
repeat the sleep and restore test before configuring any model credentials.

For a CLI profile replace the shell entry with, for example,

```json
"codex": {
  "start": ["codex", "exec", "--skip-git-repo-check", "-"],
  "resume": ["codex", "exec", "resume", "--last", "--skip-git-repo-check", "-"]
}
```

Use an image with a compatible CLI and configure its authentication separately.
Programs accept stdin and optional per-profile `env`. Treat every program and
its environment as fully accessible to the member and their tasks. Use only
dedicated, scoped test credentials. Never supply provider administration keys
or shared credentials to a program. No existing subscription, repo checkout,
preview URL, MCP session or worker is imported. Start with a small test repo.

## Durability and limits

- Fleet records the request and lease before dispatch. Request IDs deduplicate
  retries. One task per session, two leases per member and four total. At most
  100 sessions per membership including archives. There is no automatic purge.
- Tasks have a 10-minute timeout. Fleet stores the input, exit status and last
  32 KiB of combined output. The UI shows the latest 20 tasks.
- After each completed command, including a nonzero exit, Fleet atomically
  replaces the last checkpoint with up to 32 MiB of compressed work and HOME
  under `/tmp/fleet`. This includes Git metadata, CLI state and potentially
  sensitive files. Entries named node_modules and .cache are excluded.
  Extract downloaded checkpoints only in isolation. The broker never unpacks
  them. Background changes after a checkpoint and live processes are temporary.
- Idle cleanup runs every 30 seconds and releases ready machines after 15
  minutes. Archive also releases compute. Reopening restores on the next task.
  Daytona machines request 1 CPU, 2 GiB RAM, 10 GiB disk and deletion after
  one hour. Fleet rotates before a task if too little time remains.
- A failed save keeps the previous checkpoint. Retry saving before the
  provider deadline or discard unsaved work. An interrupted task may have
  external effects. Inspect them before discarding or resubmitting.
  Unconfirmed cleanup reserves capacity and retries. Inspect the provider
  dashboard on persistent failures, especially after a lost create response.
- To disable, let tasks finish, resolve failed saves, archive active sessions,
  verify cleanup and remove the socket setting from Fleet. Stop the broker
  and retain the private directory. Back up the database with the broker stopped.

## Add another provider

Implement [Provider and Machine](src/provider.ts) and select that adapter in
[src/main.ts](src/main.ts). Use the lease ticket as a unique, recoverable create
key, verify ownership on attach and deletion, enforce expiry independently of
the broker, and bound file reads and command execution. Leave the same provider
configured until its leases are gone. No provider SDK belongs in session logic.
Run `npm ci --ignore-scripts`, `npm run check` and `npm test` in CI. The tests
use synthetic data, private temporary directories and loopback HTTP fixtures.
