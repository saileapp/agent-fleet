import { existsSync, readFileSync } from "node:fs";
import type { Daytona } from "@daytona/sdk";
import type { Sandbox } from "@daytona/sdk/v2";
import { PendingCreate, type Lease, type Machine, type Provider } from "./provider.ts";
import { setTimeout as delay } from "node:timers/promises";

type Client = Pick<Daytona["v2"], "create" | "get" | "findByName">;
const name = (lease: Lease) => "fleet-" + lease.ticket;

function owned(s: Sandbox, lease: Lease) {
  if (!s.id || (lease.id && s.id !== lease.id) || s.name !== name(lease) ||
      s.labels?.["fleet-ticket"] !== lease.ticket) {
    throw new Error("Sandbox ownership mismatch");
  }
}

function machine(s: Sandbox, lease: Lease, setup?: string, prebuilt = false): Machine {
  owned(s, lease);
  const expires = Date.parse(s.lifecyclePolicy?.timeoutAt ?? "");
  if (s.state !== "started" || s.lifecyclePolicy?.onTimeout !== "delete" ||
      !Number.isFinite(expires) || expires > lease.expires + 10_000 || expires <= Date.now()) {
    throw new Error("Sandbox is unavailable or missing a bounded lifetime");
  }
  return {
    id: s.id, expires,
    async channel(argv, seconds) {
      const handle = await s.process.start({ argv }, {
        cwd: "/tmp", stdin: "open", executionTimeoutSeconds: seconds,
      });
      return {
        async *output(signal) {
          let cursor: string | undefined;
          while (!signal.aborted) {
            try {
              for await (const event of handle.streamLogs({ cursor, signal })) {
                if (event.type === "warning" || event.type === "eof" || event.type === "state") return;
                cursor = event.cursor;
                if (event.frame.channel === "stdout") yield event.frame.data;
              }
            } catch {
              // Retry transient transport errors from the last delivered frame.
            }
            // An intermediary can also close a stream without a terminal event.
            if (!signal.aborted) await delay(1000);
          }
        },
        write: data => handle.writeStdin(data),
        async close() {
          await handle.kill({ signal: "KILL" }).catch(async () => {
            if ((await handle.get()).state !== "terminal") throw Error("Helper cleanup failed");
          });
        },
      };
    },
    ...(prebuilt && { async prepareRepository() {
      const result = await s.exec({ argv: ["/usr/local/bin/fleet-prebuild"] }, {
        user: s.user, cwd: "/tmp", executionTimeoutSeconds: 180, timeoutSeconds: 195,
      });
      if (result.exitCode !== 0) throw Error("Repository prebuild setup failed");
    } }),
    ...(setup && { async prepare() {
      const user = lease.unprivileged ? (s.user || "nobody") : (s.user || "root");
      const result = await s.exec({ argv: ["sh", "-c", setup, "fleet-setup", user] }, {
        user: "root", cwd: "/tmp", executionTimeoutSeconds: 210, timeoutSeconds: 225,
      });
      if (result.exitCode !== 0) throw new Error("Development tools setup failed");
    } }),
    async preview(port) {
      const link = await s.ports.previewLink(port);
      if (!link.token) throw Error("Expected a private preview");
      return link;
    },
    async renew(seconds) {
      const policy = await s.updateLifecyclePolicy({ timeoutSeconds: seconds, onTimeout: "delete" });
      const until = Date.parse(policy.timeoutAt ?? "");
      if (policy.onTimeout !== "delete" || !Number.isFinite(until) ||
        Math.abs(until - Date.now() - seconds * 1000) > 30_000) throw Error("Lease renewal unconfirmed");
      return until;
    },
    async run({ argv, seconds, cwd, env, signal }) {
      if (signal) {
        const cancelled = { exit: 130, output: "Task cancelled. Check saved work before continuing." };
        if (signal.aborted) return cancelled;
        // Aborting exec only ends the HTTP request. Stop the exact process
        // tree and wait for termination before returning account credentials.
        const handle = await s.process.start({ argv }, { cwd, env, executionTimeoutSeconds: seconds });
        const stop = () => {
          void handle.kill({ signal: "TERM", escalateAfterSeconds: 5 }).catch(async () => {
            await handle.kill({ signal: "KILL" }).catch(() => {});
          });
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
          if (signal.aborted) stop();
          const end = await handle.wait({ timeoutSeconds: seconds + 30 });
          if (end.reason === "timed_out" && (await handle.get()).state !== "terminal") {
            await handle.kill({ signal: "KILL" });
            await handle.wait({ timeoutSeconds: 15 });
            if ((await handle.get()).state !== "terminal") throw Error("Process still running");
          }
          if (signal.aborted) return cancelled;
          if (end.reason === "timed_out") return { exit: 124, output: "Task time limit reached. Check saved work." };
          let output = "", cursor: string | undefined;
          for (let i = 0; i < 32; i++) {
            const page = await handle.logs({ cursor });
            output += page.items.map(item => item.data).join("");
            if (page.eof) return { exit: end.exitCode ?? 1, output };
            cursor = page.nextCursor;
          }
          throw Error("Task output exceeded capture limit");
        } finally { signal.removeEventListener("abort", stop); }
      }
      const result = await s.exec({ argv }, {
        cwd: cwd ?? (lease.unprivileged ? "/tmp" : undefined), env, executionTimeoutSeconds: seconds, timeoutSeconds: seconds + 15,
      });
      return { exit: result.exitCode ?? 1, output: result.stdout + result.stderr };
    },
    async put(path, bytes) {
      await s.fs.writeBytes(path, bytes, { atomic: true });
    },
    get: (path, limit) => s.fs.readBytes(path, { maxResponseBytes: limit }),
  };
}

export class DaytonaProvider implements Provider {
  readonly inspection = true;
  readonly name = "daytona-v2";
  readonly renewable = true;
  readonly projectSecrets = true;
  readonly resources;
  readonly fullStackResources = { cpu: 4, memoryMib: 12288, diskMib: 32768 };
  readonly compose: boolean;
  readonly channels: boolean;
  private setup?: string;
  private client: Client;
  private image: string | undefined;
  private registry?: string;

  constructor(client: Client, image: string | undefined, devTools = false, registry?: string) {
    this.registry = registry;
    this.compose = devTools;
    this.channels = devTools && !!image;
    this.resources = devTools ? { cpu: 2, memoryMib: 4096, diskMib: 20480 } : { cpu: 1, memoryMib: 2048, diskMib: 10240 };
    if (devTools) this.setup = readFileSync(new URL("./dev-tools.sh", import.meta.url), "utf8");
    this.client = client;
    this.image = image;
  }

  private prebuild(lease: Lease, repository?: string): string | undefined {
    if (!this.compose || !this.image || !this.registry || !repository ||
        !lease.unprivileged || lease.size !== "full-stack" || !existsSync(this.registry)) return;
    // Only a clean, operator-approved read-only image can be shared
    // with an explicitly listed writer for the same installation and repo.
    const entry = JSON.parse(readFileSync(this.registry, "utf8"));
    if (entry.base !== this.image) return;
    if (entry.repository !== repository) {
      if (!Array.isArray(entry.additionalGrants) || !entry.additionalGrants.includes(repository)) return;
      const [installation, name, access] = JSON.parse(repository);
      if (access !== "write" || entry.repository !== JSON.stringify([installation, name, "read"])) return;
    }
    if (typeof entry.image !== "string" || !/^img_[a-zA-Z0-9_-]+$/.test(entry.image))
      throw Error("Invalid repository image");
    if (typeof entry.commit === "string" && /^[a-f0-9]{40}$/.test(entry.commit)) lease.prebuildCommit = entry.commit;
    return entry.image;
  }

  async create(lease: Lease, repository?: string) {
    const resources = lease.size === "full-stack" ? this.fullStackResources : this.resources;
    const prebuilt = this.prebuild(lease, repository);
    const deadline = Date.now() + 120_000;
    const s = await this.client.create(prebuilt ?? this.image, {
      // The standard Linux image defaults to root. A custom image
      // supplies its own non-root user, verified before private restore.
      ...(lease.unprivileged && !this.image && { user: "nobody" }),
      ...(lease.claudeSecret && { secrets: [{ name: lease.claudeSecret, env: "CLAUDE_CODE_OAUTH_TOKEN" }] }),
      name: name(lease), idempotencyKey: lease.ticket,
      labels: { "fleet-ticket": lease.ticket },
      resources: { ...resources, cpuMax: resources.cpu, memoryMaxMib: resources.memoryMib,
        diskMaxMib: resources.diskMib },
      lifecyclePolicy: { timeoutSeconds: Math.floor((lease.expires - Date.now()) / 1000),
        onTimeout: "delete", wakeOnRequest: false },
      // A zero budget also disables SDK retries on temporary capacity
      // refusals. Reuse the ticket and exact body for every attempt.
      waitSeconds: 90, createTimeoutSeconds: 120,
    });
    if (s.state !== "started") {
      await s.wait({ until: "started", timeoutSeconds: Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) });
    }
    // Detail reads carrying labels and expiry can lag the batch wait endpoint.
    do {
      await s.refreshData();
      if (s.state === "started") {
        if (prebuilt && (!s.user || s.user === "root" || s.user === "0" || s.image?.id !== prebuilt))
          throw Error("Unexpected prebuilt machine");
        // Admission retries reuse the original relative timeout. Shorten
        // a late allocation to the durable deadline before handing it off.
        const remaining = Math.floor((lease.expires - Date.now()) / 1000);
        if (remaining > 0 && s.lifecyclePolicy?.onTimeout === "delete" &&
            Date.parse(s.lifecyclePolicy.timeoutAt ?? "") > lease.expires + 10_000) {
          owned(s, lease);
          await s.updateLifecyclePolicy({ timeoutSeconds: remaining, onTimeout: "delete" });
        }
        return machine(s, lease, this.setup, !!prebuilt);
      }
      await delay(500);
    } while (Date.now() < deadline);
    throw new Error("Startup timed out");
  }

  private async lookup(lease: Lease) {
    let id = lease.id;
    if (!id) {
      const matches = await this.client.findByName(name(lease));
      if (matches.length !== 1) {
        // An empty list immediately after a lost create is not authoritative.
        if (!matches.length) {
          if (Date.now() > lease.expires + 180_000) return null;
          throw new PendingCreate("Create outcome uncertain");
        }
        throw new Error("Create outcome uncertain");
      }
      id = matches[0].id;
    }
    try {
      const s = await this.client.get(id);
      owned(s, { ...lease, id });
      return s;
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 404) return null;
      throw error;
    }
  }

  async attach(lease: Lease) {
    const s = await this.lookup(lease);
    return s ? machine(s, lease) : null;
  }

  async destroy(lease: Lease) {
    const s = await this.lookup(lease);
    if (s) await s.delete({ timeoutSeconds: 30 });
  }
}
