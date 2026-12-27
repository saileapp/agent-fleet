# Remote machines for Agent Fleet

**Proposal and experimental reference implementation.** This design is independent of the Sysbox branch and of any cloud vendor. Maintainers can take the design, adapt individual components or evaluate the complete pilot. Existing profiles keep their behavior.

## Why

A team wants one dashboard and one durable workspace per member, with compute on a different Linux machine. A developer can run several agents and worktrees in that workspace. Processes there share the developer's privileges. Tasks requiring separate trust boundaries need separate workspaces.

## Boundaries

    Browser / MCP → existing control plane → remote Runtime → provider
                                            ⇅ TLS, worker dials out
                                          af-machine → local Docker → workspace-agent
                                                                       ├ home
                                                                       └ Claude state

Keep RuntimeFactory and Runtime as the public integration points. The provider ensures capacity, tracks its identity and releases it. A runner executes only the known workspace lifecycle on a dedicated machine. Its local adapter owns container naming, mounts, image and loopback agent port. Provider credentials and Docker sockets never cross the connection. ECS keeps its existing executor, placement and recovery policies. A future provider can use a different executor or a separate volume service when the lifecycle actually differs.

**First milestone.** An operator binds one existing Linux host to one membership and enrolls it once. Stopping removes its workspace container while retaining home data. No cloud API call occurs. A replacement machine needs explicit enrollment. An unassigned member cannot consume a machine.

**Second milestone.** A DigitalOcean provider creates disposable compute from an operator-built image and reuses one block volume per membership. The permanent resource identity is independent of the IP, display name and container. Stop must preserve the disk. Billing for compute ends only after confirmed destruction. A missing or ambiguous disk is an operator incident. Never format an existing disk or turn a timeout into an unverified second purchase.

## Protocol

One deployment, one active control-plane process and one private TLS listener. The worker authenticates the server using its configured CA and hostname. A short-lived single-use invitation binds a locally generated persistent credential. The server stores hashes, consumes the invitation before acknowledging, and replaces a stale connection only after authenticating the new one. A runner restart can recover from a lost acknowledgement. Protect registry files and runner credentials like operator credentials.

Use independent streams over the authenticated connection. A lifecycle stream accepts one bounded request and a short response. An agent stream carries the existing HTTP or WebSocket traffic to a single loopback target. The controller cannot request an arbitrary port, shell command, mount or container image. Each stream belongs to a single membership and workspace. Disconnection closes its streams. Unknown endpoints fail closed and bypass DNS and proxy environment variables.

## Lifecycle and limitations

Serialize conflicting operations. Distinguish unreachable, starting, running and stopped. On cold starts the caller returns after accepting an operation and health determines readiness. Never store workspace decryption keys in provisioning state. Stop during boot must cancel pending starts. Explicit permanent data erasure, quotas, cost reporting, snapshots and multi-controller failover require separate policy and tests. Existing login, MCP and preview authorization remain at the control plane. Verify the complete user journey before production.

Pilot tests should cover missing assignment, duplicate or expired enrollment, reconnect, simultaneous members, process failure, stop during creation, controller restart, repeated requests, stale machine identity, retained data and authenticated previews. Use synthetic members and synthetic data. See the deployment guide for the supported subset.

## Adoption and evaluation

The [operator guide](../../deploy/remote/README.md) covers both modes. The smallest useful adoption is the manual runner and the remote runtime. The DigitalOcean adapter is independently optional. The provider interface has three operations. Ensure records the decision to create capacity, Ready verifies attachment and placement, and Release takes a stop acknowledgement and retains the volume. A new provider must define its own identity checks, reconciliation and failure semantics. A scheduler such as ECS can continue implementing Runtime directly.

| Failure | Expected operator-visible result |
| --- | --- |
| Unregistered host or expired invitation | No worker connection |
| Duplicate Start in one process | One active launch |
| Lost response to a purchase | Durable pending record blocks another purchase |
| Verified Stop | Container removed and filesystem flushed, managed VM released |
| Enrolled worker offline during Stop | Release refused pending recovery |
| Controller restart during provisioning | Operator checks inventory and retries Start or Stop |

The automated tests exercise loopback TLS, concurrent identities, HTTP and WebSocket streams, simulated Docker arguments and a local DigitalOcean API double. Real VM boot, browser previews, identity-provider login persistence, automatic idle shutdown and recovery from a live network partition remain deployment acceptance tests. A private pilot should precede any production rollout.
