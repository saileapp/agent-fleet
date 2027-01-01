import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Machine, Lease } from "./provider.ts";
import { repositoryId } from "./repository.ts";
import type { Grant } from "./server.ts";

export interface PreviewSession {
  owner: string;
  id: string;
  agent: string;
  repository?: string;
  signIn?: string;
  trustedDevelopment?: boolean;
  lease?: Lease;
  application?: "starting" | "ready" | "failed";
}

interface Settings {
  tenant: string;
  member: string;
  repository: string;
  agents: string[];
  domain: string;
  ports: { app: number; mail?: number };
}

type Link = Awaited<ReturnType<NonNullable<Machine["preview"]>>>;

// One gateway identity per broker. The operator must bind that identity
// to the same Fleet member in both the gateway and this private file.
export function loadPreviews(dir: string, grants: Grant[]) {
  const path = join(dir, "preview.json");
  if (!existsSync(path)) return;
  const settings: Settings = JSON.parse(readFileSync(path, "utf8"));
  const grant = grants.find(g => g.tenant === settings.tenant && g.member === settings.member);
  if (!grant || !Array.isArray(settings.agents) || !settings.agents.length ||
      !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$/.test(settings.domain) ||
      !settings.ports.app || !Object.values(settings.ports).every(p => Number.isInteger(p) && p > 0 && p <= 65535)) {
    throw Error("Invalid preview configuration");
  }
  return new Previews(settings, grant, readFileSync(join(dir, "preview.sh"), "utf8"));
}

export class Previews {
  readonly owner: string;
  private settings: Settings;
  private script: string;
  private grant: Grant;
  private cache = new Map<string, { until: number; pending: Promise<Link> }>();

  constructor(settings: Settings, grant: Grant, script: string) {
    this.owner = JSON.stringify([grant.tenant, grant.member]);
    this.settings = settings;
    this.grant = grant;
    this.script = script;
  }

  allows(s: PreviewSession) {
    const p = this.grant.programs[s.agent];
    return s.owner === this.owner && this.settings.agents.includes(s.agent) &&
      p?.repository?.size === "full-stack" && p.repository.name === this.settings.repository &&
      repositoryId(p.repository) === s.repository && p.signIn === s.signIn &&
      (!s.signIn || (s.trustedDevelopment === true && p.trustedDevelopment === true));
  }

  links(s: PreviewSession) {
    const { domain, ports } = this.settings;
    const link = (port: number) => "https://sbx-" + s.id + "-" + port + "." + domain;
    return { app: link(ports.app), ...(ports.mail && { mail: link(ports.mail) }) };
  }

  async start(machine: Machine, s: PreviewSession) {
    if (!this.allows(s) || !machine.preview) throw Error("Preview unavailable");
    const ports = this.settings.ports;
    const app = await this.endpoint(s, ports.app, async () => machine);
    if (ports.mail) await this.endpoint(s, ports.mail, async () => machine);
    const result = await machine.run({
      argv: ["bash", "-ec", this.script], seconds: 420, cwd: "/var/tmp/fleet/work",
      env: { HOME: "/var/tmp/fleet/home", FLEET_APP_HOST: new URL(app.url).hostname,
        FLEET_APP_ORIGIN: this.links(s).app, FLEET_PREBUILD_COMMIT: s.lease?.prebuildCommit ?? "" },
    });
    // Bootstrap logs may contain generated service credentials.
    if (result.exit !== 0) throw Error("Application startup failed");
  }

  async endpoint(s: PreviewSession, port: number, attach: () => Promise<Machine | null>) {
    const ports = this.settings.ports;
    if (!this.allows(s) || !s.lease?.id || (port !== ports.app && port !== ports.mail))
      throw Error("Preview unavailable");
    const key = s.lease.ticket + ":" + port;
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
    const cached = this.cache.get(key);
    if (cached) return cached.pending;
    const pending = (async () => {
      const link = await (await attach())?.preview?.(port);
      if (!link?.token || new URL(link.url).protocol !== "https:") throw Error("Private endpoint required");
      return { url: link.url, token: link.token, expiresAt: link.expiresAt };
    })();
    const entry = { pending, until: Math.min(s.lease.expires, now + 60_000) };
    this.cache.set(key, entry);
    try {
      const link = await pending;
      if (link.expiresAt) entry.until = Math.min(entry.until, Date.parse(link.expiresAt) - 10_000 || now);
      return link;
    } catch (e) {
      if (this.cache.get(key) === entry) this.cache.delete(key);
      throw e;
    }
  }
}
