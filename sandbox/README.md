# Session sandboxes (opt-in pilot)

Use one disposable machine per active session. Follow-up tasks can use the same
working tree and running processes. Different sessions have separate machines,
even for the same user. The existing Fleet workspace path is unchanged.

The Console talks to `POST /api/sandbox-sessions`. Fleet resolves
the tenant and membership without creating a workspace. Only the selected
member's grants apply. Fleet forwards requests over a private Unix socket
to a single broker on the control-plane host. This process owns the Daytona
v2 client and the durable SQLite database. All task execution happens remotely.

## Choose the console mode

The normal Console build retains the Workspace interface and offers
sandboxes to members with access. To use a sandbox as the only execution
target in this Console, build from `console/` with
`VITE_SESSION_MODE=sandbox npm run build`. Both builds mount the upstream Console.
The sandbox build keeps the top bar, activity bar, settings, panes and
conversation renderer. Start opens the sandbox launcher, including for
text drafts from memos and work items. Workspace lifecycle actions,
worker polling and workspace-only views are disabled. Shell sessions
run commands through the broker. Give each member a broker grant first.
A member without access cannot fall back to the workspace launcher.

Select **New task** or open `/?sandbox=new`. The sidebar groups sessions
by repository. Filter by title, agent, model, base branch or repository.
The archive button switches between current and archived sessions. A link
with `?sandbox=<id>` opens an existing session without waking compute.
The list of previous Workspace sessions and their files is untouched.
This is a Console setting. It does not turn off separately exposed
Workspace APIs, migration tools or provisioned worker resources.

## Ask the Assistant

In the sandbox Console, open **Assistants → Assistant** or
`/?sandbox=assistant`. The To do tab reads the member's control-plane
facts. Opening the view, reviewing context or reading a saved chat does
not start compute. A new conversation needs a personal Claude, Codex or
Gemini profile without a repository or development access.

Choose an account and model, then optionally add a status snapshot or
a completed session's latest reply to the editable message. Review the
text before sending it. Sending starts a regular, billable session with
the selected login. Reopen a chat from the sidebar to continue it after
sleep. The session keeps its own history and counts toward storage limits.

**Review as new task** copies an answer to the normal task launcher.
Choose the target profile and review the instructions before launching.
The Assistant has no direct Fleet control tools or repository grant.
It uses the normal personal CLI sandbox permissions. Its planning prompt
is guidance, not a tool restriction. Background summaries, voice,
workspace MCP sources and custom assistant personas still require the
workspace agent.

## Run recurring agents and memo queues

Use the sandbox Console and set `AF_SANDBOX_AUTOMATION=1` on the control
plane with `AF_SANDBOX_SOCKET` pointing to the updated broker. Check existing
schedules and queues first. This switches their execution target for the
whole instance. Turn off the flag to restore workspace dispatch. Pause
automations before switching targets to avoid running work on another host.

- The Console asks `GET /api/task-targets` for the current membership's
  capabilities. The scheduler and queue runner use the same private task
  client. The broker selects a single matching account and repository at
  each launch. Missing permissions, ambiguous names and a missing broker
  fail closed. No sandbox provider SDK runs on the control plane.
- With the scheduler enabled, select **Schedules → New schedule**. Choose a
  primary subscription profile, optional model, time and prompt. Each slot
  creates a new session. Overlapping turns are refused. The Console requests
  sleep after a successful save. Review the output in the session. Reuse,
  custom routes, worktrees and external reports require a workspace.
- Enable memo queues for the tenant before configuring a category in
  **Memos**. Monitor deliveries under **Auto-run**. Use member-authored text
  and a matching repository. Attachments, references, custom spend caps and
  spaces are unsupported. Automated tasks use the profile's existing access
  to code and tools, including shared logins in eligible trusted checkouts.
- The broker persists delivery keys per member, so a retry after a lost
  response does not start a second session. Each new run still counts
  towards the 100 saved sessions per membership, including archives.
  Monitor storage, account usage and compute costs before using frequent
  schedules.

Providers implement the existing `Provider` and `Machine` interfaces. For
**Files**, advertise `inspection` only if attaching cannot wake compute
and the development image includes Python 3 and Git. The reader works
inside a running trusted checkout, skips links, limits folders to 200
entries and shows up to 32 KiB of text or tracked changes against HEAD.
Treat files and diffs as sensitive even with common credential files hidden.

## Use MCP with sandbox sessions

On an OAuth-enabled control plane set `AF_SANDBOX_MCP=1` alongside
`AF_SANDBOX_SOCKET` and restart it after upgrading the broker. This mode
replaces the operations catalog with eight OAuth session tools. Existing
read grants can list AI sessions and read status and latest output. Write
grants also allow creation, sending prompts, resuming, stopping and
archiving. The operations endpoint offers no PAT, shell, administration,
memory or deletion tools in this mode. Disable the flag to restore the
original catalog. Refresh cached tool descriptions after switching.

The control plane binds calls to the live membership and tenant. The
broker uses the same session records, repository grants, subscription
logins and limits as the Console. Write access can execute code, including
in trusted development sessions with Docker and shared logins.
Sharing respects the allowed agent kinds on each MCP request. Limit
grants to trusted callers.

Use `list_my_sessions` to find allowed targets. Give `create_session` a
`kind` and the target's `dir` (owner/repository). Omit the directory for a
non-repository session. Creation chooses the primary member login. An
optional `branch` selects the base of a fresh checkout. Without an
`initial_prompt` this only creates a sleeping session. Send a prompt to
allocate compute. Reading history and resuming readiness are free of
sandbox starts. Output is the last 32,000 characters of the latest turn.
A stop during a turn schedules sleep after a successful save. Archive
requires an already sleeping session. Restore archives through the Console.

## Keep a fork current

From the repository root in a disposable checkout with a trusted upstream
remote, recent Git, Go and Node installed, run the following.

```sh
git fetch upstream main
sh sandbox/check-upstream.sh upstream/main
```

The check builds a trial merge in a temporary directory. It fails on
source conflicts and checks that regenerating the route count preserves
the exact merged route list. It leaves the index and working tree alone.
For the actual update, merge the checked upstream revision into an
integration branch. If only the route count conflicts, run
`(cd control-plane && go test -run '^TestRouteTableGolden$' . -update-routes-golden)`,
inspect and stage `control-plane/testdata/routes.golden`, then finish the
merge and run CI. Keep provider dependencies under `sandbox/` and use
the membership relay as the control-plane integration point.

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
   CLIs. Leave /tmp/fleet absent. Docker support is opt-in.
   For a shell smoke test, `AF_SANDBOX_IMAGE=default` asks Daytona to use
   its default Linux image. Use a pinned agent image for actual CLI work.
5. Start one broker with `node --max-old-space-size=192 src/main.ts` from
   this directory. Bound the whole service separately, for example with
   systemd `CPUQuota=50%`, `MemoryMax=768M` and `TasksMax=48`. Allow running
   jobs to finish on shutdown. Restart to reload grants. Start the control
   plane with the same socket setting.
6. In the default Console, choose **Start → New sandbox session** or use the plus
   beside **Sandbox sessions**. No workspace power-up is required. The old
   `/sandboxes.html` bookmark forwards to `/?sandbox=new`. Tasks create
   billable resources. Choose **Shell** and run
   `echo hello > note && hostname`, wait for **ready**, select **Sleep**
   and wait for **sleeping**. Run `cat note && hostname` in the same session.
   Check that the file returned on fresh compute. Archive the session and
   confirm the machine was removed in Daytona.

The session pane polls for the most recent 32 KiB of combined output while
a task runs. Load earlier messages in pages of 20. It does not provide an interactive
terminal. Only explicitly configured agents are available. Workspace previews and existing workspace logins are separate.

## GitHub repositories

A broker operator can bind a profile in a member's `programs` to one
GitHub.com repository. The existing profile picker selects that grant.
The browser cannot provide a clone URL, installation ID or permission.
For example, use this program in a new test membership or a dedicated
test installation. Changing a grant disables new tasks in older sessions
using that profile, so keep existing profiles for unfinished work.

```json
{
  "shell": {
    "start": ["sh", "-s"],
    "repository": { "name": "example/project", "installation": 12345 }
  }
}
```

1. Install a private GitHub App on the selected repository. Grant
   **Contents** read access. Webhooks and user authorization are unnecessary.
   Set `AF_SANDBOX_GITHUB_APP_ID` on the broker. Use the installation's
   numeric ID in `members.json`. The app ID and installation ID differ.
2. Configure Google Cloud KMS signing as described below. Supply the same
   private `checkpoint.key` required for signed-in profiles. Never put an
   app private key, workload certificate key or checkpoint key in a
   sandbox, Docker image, task or Git remote URL.
3. Use an isolated Linux machine with Git, GNU tar, split, stat, gzip,
   a non-root user and HTTPS access to GitHub. Restart the idle broker.
   A fresh session clones the default branch, tracks all remote branches
   and starts on `fleet/<session ID>`. Blobs are fetched on demand.
4. In a Shell session try `git fetch origin`, `git branch -r`,
   `git switch topic` and `git diff origin/main...HEAD`. Sleep the
   session and check `git status` after waking it. Fleet restores the
   Git directory and working tree together. The same repository field
   can accompany `signIn` on a Codex profile. The CLI's own networking and
   Git metadata write restrictions still apply.

The broker requests a fresh [installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
for each agent task and checks the returned repository and permissions.
The helper serves only the configured HTTPS path. The broker removes
the temporary credentials and requests revocation when the task ends.
A broker crash or revocation failure can leave a token valid until expiry.
Treat the entire machine, its user and the code it runs as trusted with
that token. Output filtering cannot prevent deliberate disclosure.

Remote writes require both an app with Contents write and explicit
`"access": "write"` in the repository grant. This permits repository-wide
Git writes subject to GitHub rules. Before enabling it, configure
[GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
to restrict updates to protected branches, require human reviews and
block deletions and force pushes. Give the app no bypass. The helper
does not enforce branch policy.

To also allow pull requests, grant the app Pull requests write and set
`"pullRequests": "write"` alongside `"access": "write"` on trusted profiles.
Use `node "$FLEET_PR" list topic/branch` to check for an open PR. After
pushing the branch, pipe a JSON object with `head`, `base`, `title` and
`body` to `node "$FLEET_PR" create`. The helper uses the rotating GitHub
App credential. Changing the grant changes the session identity.
An operator can explicitly share a clean read-only prebuild with a writer
for that same installation and repository by including the writer's exact
repository ID in the registry entry's `additionalGrants` array.

Repository checkpoints are private, encrypted and excluded from download.
Their compressed size limit is 512 MiB per session, transferred in 4 MiB
parts. Allow disk space for the previous version, the next save, SQLite
journals and archived sessions. Apply a storage quota before rollout.
Regular sessions keep the smaller limit described below.

### GitHub App signing on a non-Google host

The broker requires remote signing for repository profiles. The previous
local `github-app.pem` option is removed. Migrate before upgrading an
installation that already uses it. Plain profiles need no Google account.

1. On a trusted administrator machine, [import](https://cloud.google.com/kms/docs/importing-a-key)
   a new GitHub App RSA key as an asymmetric signing key with
   RSA PKCS#1 v1.5 and SHA-256. Match the algorithm to the key size.
   Compare the KMS public key with the original public key. Pin the
   exact version in `AF_SANDBOX_GITHUB_KMS_VERSION`, in the form
   `projects/PROJECT/locations/global/keyRings/RING/cryptoKeys/KEY/cryptoKeyVersions/1`.
   Delete temporary private copies after verification. Revoke obsolete
   keys in the GitHub App settings when no other integration uses them.
2. Configure a dedicated [X.509 workload identity pool](https://cloud.google.com/iam/docs/workload-identity-federation-with-x509-certificates)
   with a trusted root signing the client certificate directly. Restrict
   the provider to this workload. Set `AF_SANDBOX_GITHUB_WIF_PROVIDER` to
   `projects/NUMBER/locations/global/workloadIdentityPools/POOL/providers/PROVIDER`.
   Grant the workload subject `roles/cloudkms.signer` on just this key.
3. Provision `/run/user/<broker UID>/fleet-kms.json` on tmpfs, mode 0600,
   owned by the broker. Use a JSON object with `cert` (PEM client leaf),
   `key` (PEM client private key) and `publicKey` (PEM public key of the
   GitHub App signing key). Keep the client credential out of backups,
   disable swap or use encrypted swap and disable core dumps. Renew it
   before expiry and after reboot or runtime directory removal. Replace
   atomically. The broker reads the identity for each signature.
4. Allow outbound HTTPS from the broker to `sts.mtls.googleapis.com`,
   `cloudkms.googleapis.com` and `api.github.com`. Test a read-only
   profile before enabling writes. A missing credential, bad signature
   or denied request stops authorization without a local fallback.

A compromised broker or stolen workload identity can request signatures
as the app until access is removed. Restrict the app's installation and
permissions, isolate the broker UID and monitor signing activity. Revoke
a compromised workload's IAM binding and disable the affected KMS key
version. Also revoke the app key on GitHub if needed. Existing installation
tokens can remain valid until revoked or expired.

## Development tools and Docker Compose

Set `AF_SANDBOX_DEV_TOOLS=1` for dedicated Debian 13 amd64 Daytona
machines with 2 CPUs, 4 GiB RAM and 20 GiB disk. The agent image includes
Node 26, pnpm, Supabase CLI, Docker Engine, Buildx and Compose. Keep
`AF_SANDBOX_DEV_TOOLS=1` to start the daemon on each boot. In images with
`/etc/fleet-dev-tools`, `src/dev-tools.sh` checks the pinned versions and
skips installation. Rebuild the image when the pins change. The default
image still needs outbound package access to install them. Setup runs as
root inside the sandbox before any workspace restore. Never
run that script on a control-plane host. It starts a private Docker
daemon inside the sandbox. There is no external Docker socket.

For a repository that needs more memory to build and run its services,
set `"size": "full-stack"` inside that profile's `repository` object in
`members.json`. Daytona reserves 4 cores, 12 GiB RAM and 32 GiB disk for
each new machine on this profile. Restart the idle broker after editing.
Warm machines keep their size until released. Removing the setting restores
the default on the next allocation. Sizing leaves repository permissions,
Docker access and checkpoint identity unchanged. The list response reports
overrides in `computeByAgent`, keyed by profile name.

### Optional repository image

An operator can publish a private `prebuild/current.json` beside the broker
socket. Write a temporary file with mode 0600 and rename it after verifying
a fresh boot. Set `base` to the active image ID, `image` to the captured
Daytona image ID and `repository` to the string returned by `repositoryId`
for the exact installation, name and access. This single entry applies to
full-stack profiles with Docker enabled. Removing it restores the base
image for new machines. Existing machines keep their disks.

Use an isolated builder with no sign-ins, user checkpoints or production
data. Keep image permissions separate from the runtime. A matching image
must boot as a non-root user and supply `/usr/local/bin/fleet-prebuild`.
Fleet runs that helper once as the image user after checkout or restore,
before the first command. Keep it independent of checkout scripts and
ignore stale dependencies when lockfiles differ. Only promote trusted
images. They receive private checkpoints and may contain private artifacts.

Only enable this for trusted members. Docker access is effectively
administrative access to the disposable machine, including its files
and login. In a Shell session use `docker compose` directly. In a Codex
session use **Start services** or **Stop services** to explicitly approve
`docker compose up -d --wait` or `docker compose down` in the workspace
root. Put the Compose file there and inspect it before granting access.
Agent text never triggers either operation. The CLI's workspace-write
policy remains enabled. Docker containers, volumes and images are
ephemeral. Recreate services after sleep. Use disposable development data.

### Trusted development profiles

An operator can add `"trustedDevelopment": true` to a repository program
in the private `members.json` and restart the broker. This requires
`AF_SANDBOX_DEV_TOOLS=1`, a custom Daytona image and a Codex, Claude or
Gemini member login. The setting applies to new sessions. Existing
restricted sessions stay restricted. Revoking the setting blocks further
tasks on trusted sessions. Release those machines after revocation.

Enable this only for a trusted user working on trusted code. The agent can
run shell commands without a human prompt and control Docker inside the
disposable machine. This includes access to credentials and files there.
Never mount a host socket or run untrusted pull requests in this profile.
Codex uses full access inside Daytona for both new and resumed tasks.
Claude preapproves Bash, Edit and Write. Gemini uses accept-edits mode
and a private command allow rule. No other member profile inherits this
setting. The explicit Compose buttons remain available.

For a project with its own startup sequence, use a **Shell** session
and run its documented setup and build scripts there. **Start services**
only runs Compose. It won't generate an environment file, launch a
separate Supabase stack or build a prerequisite image outside Compose.
Keep services in the same session. Use local test data and avoid printing
credentials in task output, including the output of `supabase start`.

### Updates

Run `npm run tools:outdated` in `sandbox/` to compare the pins with
published versions. The session sandbox CI workflow reports this on
branch pushes too. Version lookups are advisory. A pin mismatch between
the image and the bootstrap script fails the check. Review Antigravity
with its pinned Paperclip source digest. Use `npm outdated` for ordinary
npm dependencies, update the lockfile, and review updates in a PR.
Keep Node on major 26 and match pnpm to the application. Verify new
checksums before changing pins, run the broker and Console tests, and
test Compose and cold restore in a disposable sandbox. Rebuild pinned
images separately. Redeploy the broker after jobs finish. Existing
machines retain installed tools until they are released.

## Agent image

The default Linux image may run as root and lack the agent tools. For a
dedicated Linux amd64 image, submit [the Dockerfile](Dockerfile) to Daytona's
image builder. It installs Git, Node, Codex and Claude Code, then copies the
Antigravity CLI from a pinned Paperclip image and verifies its checksum.
It runs version checks as the unprivileged node user. The build takes
only the Dockerfile, with an empty context. The session sandbox workflow
tests the resulting image without network access. No repository,
provider key or model login belongs in the image.

Use a separate build credential with image read and write permissions.
Wait until the build is ready, set `AF_SANDBOX_IMAGE` to the returned image
ID and restart the broker. The runtime key only needs the sandbox permissions
above. Use a fresh session to check `id -u`, `codex --version`,
`claude --version` and `agy --version`. Verify that the UID is nonzero and
repeat the sleep and restore test before configuring any model credentials.

## Personal subscriptions across sessions

Add separate entries to the member's `programs` in the private grant file.
Keep existing profile names intact so their sessions can still resume.
These entries require the private checkpoint key described below.
Use a clean image with no account credentials or API keys. Only enable
these profiles for trusted repositories and trusted private compute.
Code inside a sandbox can access its active account, including through
Docker. Avoid printing credentials. Task input and output are retained.

```json
{
  "ChatGPT": { "signIn": "codex-member" },
  "ChatGPT-2": { "signIn": "codex-member", "loginSlot": "second" },
  "Claude": { "signIn": "claude-member", "secret": "PERSONAL_CLAUDE" },
  "Gemini": { "signIn": "gemini-member" }
}
```

### Calling other agents in a trusted checkout

Fleet automatically makes Codex, Claude and Gemini available to one
another on trusted development turns. The same rules apply to Console,
MCP, scheduled and queued tasks. Personal profiles, Assistant chats,
shells and alternate Codex accounts remain separate. Existing trusted
sessions pick up sharing on their next task. A running machine without
the Claude secret keeps its checkout until sleep, then picks it up on
the next launch. Sleep stops previews and discards ephemeral containers
and volumes.

Only use this with trusted repositories and processes. All code in the
sandbox can use all three accounts during the turn. The Claude secret
alias remains attached for the machine lifetime. The broker excludes
ChatGPT and Google login files from checkpoints and removes them at
the end of the turn. This cannot
prevent a process in the sandbox from copying them. Use a personal
profile for isolated work.

The same member needs matching trusted development profiles for the
same repository grant, a primary Codex login, a single Claude secret
and a connected Google account. Primary Codex can
complete device sign-in during its first turn. Until that login is
available, new Claude and Gemini tasks can still run independently.
The broker rechecks grants on subsequent tasks. It supplies the lead CLI
with instructions for calling the other two in the current checkout.
The agents share working files, not conversation IDs. Helper calls use
subscription quota and share the original turn's timeout.

### ChatGPT

Use Codex device sign-in on the first task. Omit `loginSlot` for the
primary login. Each slot belongs to one tenant and member. A second slot
can use another account. Never copy a refresh token between slots.

With the Daytona development image, sessions can use a saved login in
parallel. Each task receives an access token and a temporary handle.
The pinned Codex CLI sends renewal requests to a task-local loopback
endpoint via `CODEX_REFRESH_TOKEN_URL_OVERRIDE`. A Node helper requests
renewal over the private provider process channel. No public callback or
new inbound port is required. Only the broker uses the stored refresh
token. It combines simultaneous requests for the same login and saves
the encrypted result before returning updated credentials. Run one broker
per database. Code in the sandbox can use the account during the task.
The login file is removed at the end and excluded from checkpoints.

Initial device enrollment still takes an exclusive turn. Providers
without private process channels retain exclusive checkout of the full
login for each turn. An interrupted checkout may require sign-in again.

Archive retains the account. To disconnect, revoke the login with OpenAI,
stop the broker and remove the member's record from `codex_logins` in the
private database. See [OpenAI's guidance for trusted runners](https://learn.chatgpt.com/docs/auth/ci-cd-auth).

### Claude Code

Use an isolated Daytona project. Its runtime key needs `read:secrets`
to attach a secret and can potentially attach others in the same project.
Keep unrelated secrets elsewhere. Each member should use the unmodified
Claude CLI's `claude setup-token` flow and enter their own result directly
in a Daytona HTTPS project secret restricted to `api.anthropic.com`.
Check [Anthropic's hosting conditions](https://code.claude.com/docs/en/legal-and-compliance)
before enabling this integration. Never put a credential in Fleet or the image.

Configure only the project secret name in `secret`. The provider attaches
it as `CLAUDE_CODE_OAUTH_TOKEN` to that member's Claude and shared machines.
Use a separate name per member. Session homes and conversations stay
separate, even for simultaneous tasks. The provider must support secret
aliases and HTTPS substitution for the CLI. Verify a signed-in request
before relying on this feature. Revoke the credential and retire active
machines before removing or changing a grant.

### Gemini via Antigravity

The operator signs in on a clean, short-lived Daytona machine using the
agent image, without a repository. Reserve this for a trusted operator
with access to that private Daytona project. From the broker directory
with its normal environment and private socket configuration, run
`node src/connect-google.ts connect`. Append the tenant and member IDs
when more than one membership is configured. The helper prints the
machine name. Run `bash /var/tmp/fleet/login` in that Daytona terminal,
sign in directly through `agy`,
exit, then enter the exact Gemini model from `agy models` in the helper.
If a validation check fails, correct it in the same sandbox and retry
at the prompt. Type `cancel` to abort. The helper removes the machine
on completion, cancellation or timeout. No profile disk is needed.

Fleet stores the selected model and encrypted personal login in
`google.sqlite` alongside the broker database. Each turn receives its
own copy. Fleet excludes the token from live saves and removes it before the final save. A late
task cannot replace a newer refresh token or undo a disconnect.
Native CLI history remains in the encrypted session checkpoint. If
Google requires a new sign-in, reconnect and start a new session.
Use `status` or `disconnect` in place of `connect` to check or remove
the central login. Revoke access with Google to invalidate active copies.

### Checking isolation

Run two new sessions with different harmless prompts, sleep each,
then resume in reverse order. Verify they recall only their respective
conversation. No task should require sleeping a sibling to release
profile storage. The ordinary sandbox capacity limits still apply.

## Codex with ChatGPT

For a trusted test user, add this entry alongside `shell` in that
membership's `programs` object.

```json
"Codex": { "signIn": "codex-device" }
```

Create a random 32-byte binary file named `checkpoint.key` beside
`members.json`, owned by the broker, mode 0600. Generate it once. Keep
it out of the repository and back it up separately from the database.
Replacing or losing the key makes existing private checkpoints unreadable.

Choose either of these setups before restarting the broker.

- With the pinned image above, keep `AF_SANDBOX_CODEX_BOOTSTRAP` unset.
  The non-root user must be able to create `/var/tmp/fleet`.
- For Daytona's standard amd64 Linux image, set `AF_SANDBOX_IMAGE=default`
  and `AF_SANDBOX_CODEX_BOOTSTRAP=1`. Only the Codex session uses
  the non-root `nobody` user on this image. On a cold start, the broker
  downloads the pinned Linux CLI inside the sandbox, verifies the archive
  against its SHA-512 digest and checks the CLI version before restoring
  the session. This requires access to the npm registry. The tools stay
  outside the checkpoint. Warm tasks reuse them.

Choose **Codex** in a new sandbox session. On the first prompt the
[official CLI](https://developers.openai.com/codex/auth/) starts device
sign-in. Enable device code login in ChatGPT security settings first.
Complete the request you initiated in your browser. Never send a code,
token or password as a task. The original prompt runs after sign-in.
Subsequent successful turns use the CLI's native resume command.

With `codex-device`, each session signs in independently. Fleet encrypts its checkpoint,
including the CLI home, with AES-256-GCM. The checkpoint remains after
sleep and archive. Neither action signs you out. Checkpoint downloads
are blocked for this profile. Task prompts, titles and results are still
ordinary broker records. Model access is available to that sandbox,
so run only trusted tasks and use a trusted sandbox provider. No other
member's credentials or existing worker login are imported.

## Durability and limits

- Fleet records the request and lease before dispatch. Request IDs deduplicate
  retries. Each session runs one task at a time. At most 100 sessions per
  membership including archives. There is no automatic purge.
- Set `AF_SANDBOX_MEMBER_LIMIT` (default 2) and `AF_SANDBOX_TOTAL_LIMIT`
  (default 4) on the broker and restart it. For example, use 12 and 20 for
  twelve concurrent sandboxes per member and twenty across the broker.
  Use positive integers. The member limit cannot exceed 100 or the total.
  Active jobs, warm machines and pending cleanup reserve slots. Sleeping
  and archived sessions release them. Lowering a limit preserves existing
  machines and blocks new reservations until enough slots are free.
- Check provider quotas and cost limits before increasing capacity. The
  broker transfers one checkpoint at a time to bound memory usage. Commands
  can run concurrently, subject to any shared login restrictions.
- **Time limit per message** applies to each AI turn in a session, including
  later MCP messages. Choose 5 to 360 minutes with `maxMinutes` on a run.
  Trusted development repositories default to six hours. Other AI turns
  default to ten minutes. Shell and Compose commands stay at ten minutes.
  The clock starts with the CLI command. Claude and Gemini reserve the last
  50 seconds to report a timeout (exit 124). Longer runs can increase spend.
- **Cancel task** targets the request ID of the current turn. Cancellation
  during setup or while waiting for a login prevents the CLI from starting.
  A running process is stopped before the final save. Cancellation does
  not undo external actions. Check the saved state before sending the next
  message. No automatic replay occurs. MCP stop still sleeps after the turn.
- The broker attempts an encrypted checkpoint every 15 minutes during AI
  work, retries failed saves after five minutes and saves again at the end.
  A live archive can contain in-progress edits. This is file recovery, not
  an atomic snapshot of a running database. The previous complete checkpoint
  remains usable until all parts of its replacement have been saved.
- The open console warns after 15 minutes without a change in CLI output
  or observed transcript metadata. Browser notifications require existing
  permission. Quiet builds can trigger this warning. Fleet never ends a
  task solely because it is quiet.
- The broker refreshes GitHub installation tokens for the original grant
  every 45 minutes and retries failures every two minutes. It revokes the
  old grant after swapping the helper file. This cannot add permissions.
- Fleet stores the input, exit status and last
  32 KiB of combined output. The UI loads 20 tasks per page.
- After each completed command, including a nonzero exit, Fleet atomically
  replaces the last checkpoint with up to 32 MiB by default of compressed work and HOME
  under `/tmp/fleet`. This includes Git metadata, CLI state and potentially
  sensitive files. Entries named node_modules and .cache are excluded,
  along with ~/.local/share/pnpm/store and ~/.npm/_cacache. Run the
  lockfile install again after a cold restore.
  Extract downloaded checkpoints only in isolation. The broker never unpacks
  them. Background changes after a checkpoint and live processes are temporary.
- Idle cleanup runs every 30 seconds and releases ready machines after 15
  minutes. Archive also releases compute. Reopening restores on the next task.
  Default Daytona machines request 1 CPU, 2 GiB RAM, 10 GiB disk and deletion after
  one hour. While an AI command runs, Fleet renews the one-hour lifetime
  when 35 minutes remain. If renewal fails and only eight minutes remain,
  Fleet stops the command to make time for saving. A broker outage leaves
  the last server-side deletion deadline in force.
- A failed save keeps the previous checkpoint. Retry saving before the
  provider deadline or discard unsaved work. An interrupted task may have
  external effects. Inspect them before discarding or resubmitting.
  Daytona retries temporary capacity refusals for up to 90 seconds with
  the original allocation ticket. If creation fails before Fleet receives
  a machine and the ticket lookup is empty, the session returns to sleep.
  Resubmit the request to retry. Fleet keeps checking the original ticket
  separately and counts it against capacity until cleanup is confirmed.
  It never replays the prompt automatically. Inspect the provider dashboard
  if cleanup persists.
- To disable, let tasks finish, resolve failed saves, archive active sessions,
  verify cleanup and remove the socket setting from Fleet. Stop the broker
  and retain the private directory. Back up the database with the broker stopped.

## Launch a task

Use **Start** to choose a repository, agent and connection. Open the
workspace launcher from the same dialog for an ordinary workspace.
A blank base branch starts from the repository default. Providing an
existing remote branch starts a new isolated working branch at its tip.
Only select a trusted base if the profile runs startup scripts. Checkout
uses the configured GitHub grant. Model selection cannot change that
grant, the login slot or the sandbox permissions.

The optional private `models.json` next to the broker socket maps CLI
model IDs to allowed reasoning levels. Use the IDs available to your
installation. For example, this permits Claude's Sonnet alias at its
default effort or two explicit effort levels.

```json
{ "claude": { "sonnet": ["medium", "high"] } }
```

Populate `codex` from visible entries in `codex debug models`, and
`gemini` from the names returned by `agy models` with empty effort arrays.
Gemini effort variants are distinct models. Refresh the file when the CLI
image or subscription changes and restart the idle broker. This is a
deployment allowlist. Provider account availability can vary. Without it
Fleet keeps the CLI defaults and the model selected at Google enrollment.

The browser remembers the most recently launched profile and its selected
model and effort on this device for the current identity. Task text, titles
and branch names are excluded from these preferences. Within a session,
explicit choices carry forward until changed. The default option omits
overrides, so resumed threads can retain their provider settings.

## Private application previews

An operator can opt selected full-stack repository profiles into automatic
startup. This runs code from the checkout before the agent starts, including
on a restored branch. Use only trusted repositories with disposable local
data. Signed-in agents require trusted development on both the session and
its current grant. Keep both files below private beside the broker socket.

- `preview.json` selects one gateway identity, repository, profiles, domain
  and ports. For example, a gateway for the member in the following grant
  could offer an app and a mail viewer.

  ```json
  {
    "tenant": "example", "member": "developer", "repository": "org/project",
    "agents": ["dev"], "domain": "apps.example.org",
    "ports": { "app": 5173, "mail": 54324 }
  }
  ```

- `preview.sh` is an idempotent Bash script. Run services in the background
  with detached standard streams, keep logs outside the checkpoint and
  exit successfully only after health checks. It runs in the repository as
  the image user with a seven-minute deadline. `FLEET_APP_ORIGIN` is the
  external origin. `FLEET_APP_HOST` is the private upstream host to allow
  on the development server. `FLEET_PREBUILD_COMMIT` is empty without a
  known base commit. Refresh changed images or dependencies as needed.

Provide a separate authenticated HTTPS gateway for
`sbx-<session UUID>-<port>.<domain>`. Verify the configured member and
origin on every request, including upgrades. Resolve only allowed hosts
through `GET /preview/<session UUID>/<port>` on the private broker socket.
The gateway must trust the broker and have exclusive access alongside the
control plane. Never expose this endpoint or its response to the browser.
For Daytona, validate the returned HTTPS destination against the provider's
preview hosts, replace upstream Host, strip client-supplied gateway and
provider credentials and set `X-Daytona-Preview-Token` from the returned
token. Keep ports private. Do not log credentials or follow redirects.
Keep application cookies host-only and isolate previews from the console.
Never share this single-member gateway with another identity.

Use **Open app** and **Open mail** for a running session. **Refresh app**
reruns the startup script. **Start app** restores a sleeping session without
running the model. Both actions take a new checkpoint. Viewing a preview
does not extend the idle timer. Sleep and archive release the machine,
including its live processes and Docker volumes. The same links work again
after the app starts on a new machine.

## Add another provider

Implement [Provider and Machine](src/provider.ts) and select that adapter in
[src/main.ts](src/main.ts). Use the lease ticket as a unique, recoverable create
key, verify ownership on attach and deletion, enforce expiry independently of
the broker, and bound file reads and command execution. Leave the same provider
configured until its leases are gone. No provider SDK belongs in session logic.
Run `npm ci --ignore-scripts`, `npm run check` and `npm test` in CI. The tests
use synthetic data, private temporary directories and loopback HTTP fixtures.
