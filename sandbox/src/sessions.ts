import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Lease, Machine, Provider } from "./provider.ts";
import { execute, restore, save, taskSeconds, type Program } from "./workspace.ts";

type Status = "sleeping" | "starting" | "running" | "saving" | "ready" | "archived"
  | "save_failed" | "interrupted" | "releasing" | "cleanup_pending";
interface Session {
  id: string;
  owner: string;
  agent: string;
  title: string;
  status: Status;
  changed: number;
  version: number;
  resume: boolean;
  pendingResume?: boolean;
  lease?: Lease;
  target?: "sleeping" | "archived";
}
type Programs = Record<string, Program>;
const minute = 60_000;
export class Refusal extends Error {}
function requireThat(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refusal(reason);
}

export class Sessions {
  private db: DatabaseSync;
  private provider: Provider;
  private now: () => number;
  private tails = new Map<string, () => string>();
  private jobs = new Map<string, Promise<void>>();

  constructor(db: DatabaseSync, provider: Provider, now = Date.now) {
    this.db = db;
    this.provider = provider;
    this.now = now;
    db.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA synchronous=FULL;
      PRAGMA cache_size=-4096;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, meta TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        session TEXT PRIMARY KEY, archive BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_owner ON sessions(owner);
      CREATE TABLE IF NOT EXISTS tasks (
        owner TEXT NOT NULL, request TEXT NOT NULL, session TEXT NOT NULL,
        input TEXT NOT NULL, output TEXT, exit INTEGER, created INTEGER NOT NULL,
        PRIMARY KEY (owner, request)
      );
      CREATE INDEX IF NOT EXISTS history ON tasks(session, created);
    `);
    // An interrupted network call might have produced side effects. Never
    // replay a prompt or claim a partial checkpoint after a process restart.
    for (const s of this.all()) {
      if (s.status === "running") this.update(s, "interrupted");
      if (s.status === "saving") this.update(s, "save_failed");
      if (s.status === "starting" || s.status === "releasing") this.update(s, "cleanup_pending");
    }
  }

  private all(owner?: string): Session[] {
    const rows = owner ? this.db.prepare("SELECT meta FROM sessions WHERE owner=?").all(owner)
      : this.db.prepare("SELECT meta FROM sessions").all();
    return rows.map(row => JSON.parse(String(row.meta)));
  }

  private update(s: Session, status: Status) {
    s.status = status;
    s.changed = this.now();
    this.db.prepare(`INSERT INTO sessions(id,owner,meta) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET meta=excluded.meta`)
      .run(s.id, s.owner, JSON.stringify(s));
  }

  private snapshot(s: Session) {
    return this.db.prepare("SELECT archive FROM checkpoints JOIN sessions ON session=id WHERE id=? AND owner=?")
      .get(s.id, s.owner)?.archive as Uint8Array | null;
  }

  private launch(s: Session, action: () => Promise<void>) {
    requireThat(!this.jobs.has(s.id), "Session busy");
    const job = action().catch(() => {
      // Provider exceptions can contain credentials. Only report the phase.
      if (s.status === "saving") this.update(s, "save_failed");
      else if (s.status === "running") this.update(s, "interrupted");
      else this.update(s, "cleanup_pending");
    }).finally(() => this.jobs.delete(s.id));
    this.jobs.set(s.id, job);
  }

  async drain() { await Promise.all(this.jobs.values()); }

  private async release(s: Session, target: "sleeping" | "archived") {
    s.target = target;
    this.update(s, "releasing");
    if (s.lease) {
      requireThat(s.lease.provider === this.provider.name, "Provider unavailable");
      await this.provider.destroy(s.lease);
    }
    delete s.lease;
    delete s.target;
    delete s.pendingResume;
    this.update(s, target);
  }

  sweep() {
    for (const s of this.all()) {
      if (this.jobs.has(s.id)) continue;
      if (s.status === "cleanup_pending" ||
          (s.status === "ready" && (this.now() - s.changed >= 15 * minute ||
          (s.lease?.expires ?? 0) <= this.now() + minute))) {
        this.launch(s, () => this.release(s, s.target ?? "sleeping"));
      }
    }
  }

  private async acquire(s: Session) {
    if (s.lease) {
      requireThat(s.lease.provider === this.provider.name, "Provider unavailable");
      if (s.lease.expires > this.now() + (taskSeconds + 120) * 1000) {
        const warm = await this.provider.attach(s.lease);
        if (warm) return warm;
      } else {
        await this.provider.destroy(s.lease);
      }
    }
    s.lease = { provider: this.provider.name, ticket: randomUUID(), expires: this.now() + 60 * minute };
    this.update(s, "starting");
    const machine = await this.provider.create(s.lease);
    s.lease.id = machine.id;
    s.lease.expires = machine.expires;
    this.update(s, "starting");
    const archive = this.snapshot(s);
    if (s.version && !archive) throw new Error("Missing checkpoint");
    await restore(machine, archive ?? undefined);
    return machine;
  }

  private async checkpoint(s: Session, machine?: Machine) {
    this.update(s, "saving");
    if (!machine && s.lease?.provider === this.provider.name) machine = (await this.provider.attach(s.lease)) ?? undefined;
    if (!machine) throw new Error("Sandbox unavailable");
    const archive = await save(machine);
    const next = { ...s, version: s.version + 1, resume: s.pendingResume ?? s.resume };
    delete next.pendingResume;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT OR REPLACE INTO checkpoints(session,archive) VALUES(?,?)")
        .run(s.id, archive);
      this.update(next, "ready");
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private async run(s: Session, request: string, input: string, program: Program) {
    this.update(s, "starting");
    const machine = await this.acquire(s);
    this.update(s, "running");
    let result;
    try {
      result = await execute(machine, program, input, s.resume, read => {
        let output = "";
        let next = 0;
        // Demand-driven and shared across viewing tabs. A late sample only
        // mutates this task's closure, never a subsequent task or checkpoint.
        this.tails.set(s.id, () => {
          if (this.now() >= next) {
            next = Infinity;
            void read().then(text => { if (text) output = text; }, () => {})
              .finally(() => { next = this.now() + 1200; });
          }
          return output;
        });
      });
    } finally {
      this.tails.delete(s.id);
    }
    this.db.prepare("UPDATE tasks SET output=?, exit=? WHERE owner=? AND request=?")
      .run(result.output, result.exit, s.owner, request);
    if (result.exit === 0) s.pendingResume = true;
    await this.checkpoint(s, machine);
  }

  dispatch(owner: string, programs: Programs, data: Record<string, unknown>) {
    const { action, id, agent, input, request } = data;
    const rows = this.all(owner);
    if (action === "list") return {
      agents: Object.keys(programs), sessions: rows.map(summary),
      ...(this.provider.resources && { compute: { provider: this.provider.name, ...this.provider.resources } }),
    };
    let s = rows.find(item => item.id === id);
    if (action === "run") {
      requireThat(typeof request === "string" && /^[0-9a-f-]{36}$/.test(request), "Missing request ID");
      requireThat(typeof input === "string" && input.trim() && input.length <= 16000, "Invalid input");
      const old = this.db.prepare("SELECT session,input FROM tasks WHERE owner=? AND request=?").get(owner, request);
      if (old) {
        requireThat(old.input === input && (!id || old.session === id), "Request ID conflict");
        return { id: old.session };
      }
      if (id === undefined) {
        requireThat(typeof agent === "string" && Object.hasOwn(programs, agent), "Agent unavailable");
        requireThat(rows.length < 100, "Session storage limit reached");
        s = { id: randomUUID(), owner, agent, title: input.trim().split("\n")[0].slice(0, 72),
          version: 0, resume: false, status: "sleeping", changed: this.now() };
      }
      requireThat(s && Object.hasOwn(programs, s.agent), "Session or agent unavailable");
      requireThat(["ready","sleeping"].includes(s.status) && !this.jobs.has(s.id), "Session busy or inactive");
      const session = s;
      const reserved = (x: Session) => x.lease || this.jobs.has(x.id);
      if (!s.lease) {
        requireThat(rows.filter(reserved).length < 2 && this.all().filter(reserved).length < 4, "Sandbox capacity reached");
      }
      this.db.exec("BEGIN");
      try {
        this.update(s, "starting");
        this.db.prepare("INSERT INTO tasks(owner,request,session,input,created) VALUES(?,?,?,?,?)")
          .run(owner, request, s.id, input, this.now());
        this.db.exec("COMMIT");
      } catch (e) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw e;
      }
      this.launch(session, () => this.run(session, request, input, programs[session.agent]));
      return { id: s.id };
    }
    requireThat(s, "Session unavailable");
    const session = s;
    if (action === "get") {
      const tasks = this.db.prepare("SELECT input,output,exit,created FROM tasks WHERE session=? AND owner=? ORDER BY rowid DESC LIMIT 20")
        .all(s.id, owner).reverse();
      const last = tasks.at(-1);
      if (s.status === "running" && last?.exit === null) last.output = this.tails.get(s.id)?.() || null;
      return { ...summary(s), tasks };
    }
    if (action === "export") {
      const bytes = this.snapshot(s);
      requireThat(bytes, "No saved checkpoint");
      return bytes;
    }
    requireThat(!this.jobs.has(s.id), "Session busy");
    if (action === "restore" && s.status === "archived") this.update(s, "sleeping");
    else if (action === "retry-save" && s.status === "save_failed") {
      this.launch(s, () => this.checkpoint(session));
    } else if (action === "discard" && ["interrupted","save_failed"].includes(s.status)) {
      this.launch(s, () => this.release(session, "sleeping"));
    } else if ((action === "sleep" || action === "archive") && ["ready","sleeping"].includes(s.status)) {
      this.launch(s, () => this.release(session, action === "archive" ? "archived" : "sleeping"));
    } else throw new Refusal("Action unavailable");
    return { id: s.id };
  }
}

function summary(s: Session) {
  const { id, title, agent, status, version, changed } = s;
  return { id, title, agent, status, version, changed };
}
