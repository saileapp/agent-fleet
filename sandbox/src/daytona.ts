import { profileHome, profileMount } from "./native-profile.ts";
import { readFileSync } from "node:fs";
import type { Daytona } from "@daytona/sdk";
import type { Sandbox } from "@daytona/sdk/v2";
import type { Lease, Machine, Provider } from "./provider.ts";
import { setTimeout as delay } from "node:timers/promises";

type Client = Pick<Daytona["v2"], "create" | "get" | "findByName">;
const name = (lease: Lease) => "fleet-" + lease.ticket;

function owned(s: Sandbox, lease: Lease) {
  if (!s.id || (lease.id && s.id !== lease.id) || s.name !== name(lease) ||
      s.labels?.["fleet-ticket"] !== lease.ticket) {
    throw new Error("Sandbox ownership mismatch");
  }
}

function machine(s: Sandbox, lease: Lease, setup?: string): Machine {
  owned(s, lease);
  const expires = Date.parse(s.lifecyclePolicy?.timeoutAt ?? "");
  if (s.state !== "started" || s.lifecyclePolicy?.onTimeout !== "delete" ||
      !Number.isFinite(expires) || expires > lease.expires + 10_000 || expires <= Date.now()) {
    throw new Error("Sandbox is unavailable or missing a bounded lifetime");
  }
  return {
    id: s.id, expires,
    ...((setup || lease.profileVolume) && { async prepare() {
      if (lease.profileVolume) {
        const user = s.user;
        if (!user || user === "root") throw Error("Missing image user");
        const init = await s.exec({ argv: ["sh", "-ec",
          'mountpoint -q "$1"; test ! -L "$2"; install -d -m 700 -o "$3" "$2"',
          "profile", profileMount, profileHome, user] },
          { user: "root", cwd: "/tmp", executionTimeoutSeconds: 15, timeoutSeconds: 30 });
        if (init.exitCode !== 0) throw Error("Native profile unavailable");
      }
      if (!setup) return;
      const user = lease.unprivileged ? (s.user || "nobody") : (s.user || "root");
      const result = await s.exec({ argv: ["sh", "-c", setup, "fleet-setup", user] }, {
        user: "root", cwd: "/tmp", executionTimeoutSeconds: 210, timeoutSeconds: 225,
      });
      if (result.exitCode !== 0) throw new Error("Development tools setup failed");
    } }),
    async run({ argv, seconds, cwd, env }) {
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
  readonly name = "daytona-v2";
  readonly profiles = true;
  readonly resources;
  readonly compose: boolean;
  private setup?: string;
  private client: Client;
  private image: string | undefined;

  constructor(client: Client, image: string | undefined, devTools = false) {
    this.compose = devTools;
    this.resources = devTools ? { cpu: 2, memoryMib: 4096, diskMib: 20480 } : { cpu: 1, memoryMib: 2048, diskMib: 10240 };
    if (devTools) this.setup = readFileSync(new URL("./dev-tools.sh", import.meta.url), "utf8");
    this.client = client;
    this.image = image;
  }

  async create(lease: Lease) {
    const deadline = Date.now() + 120_000;
    const s = await this.client.create(this.image, {
      // The standard Linux image defaults to root. A custom image
      // supplies its own non-root user, verified before private restore.
      ...(lease.unprivileged && !this.image && { user: "nobody" }),
      ...(lease.profileVolume && { volumes: [{ volumeId: lease.profileVolume, mountPath: profileMount }] }),
      name: name(lease), idempotencyKey: lease.ticket,
      labels: { "fleet-ticket": lease.ticket },
      resources: { ...this.resources, cpuMax: this.resources.cpu, memoryMaxMib: this.resources.memoryMib,
        diskMaxMib: this.resources.diskMib },
      lifecyclePolicy: { timeoutSeconds: Math.floor((lease.expires - Date.now()) / 1000),
        onTimeout: "delete", wakeOnRequest: false },
      waitSeconds: 0, createTimeoutSeconds: 120,
    });
    if (s.state !== "started") {
      await s.wait({ until: "started", timeoutSeconds: 120 });
    }
    // Detail reads carrying labels and expiry can lag the batch wait endpoint.
    do {
      await s.refreshData();
      if (s.state === "started") return machine(s, lease, this.setup);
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
        if (!matches.length && Date.now() > lease.expires + 180_000) return null;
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
