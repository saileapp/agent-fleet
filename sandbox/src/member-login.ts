import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Machine } from "./provider.ts";
import { relay } from "./codex-relay.ts";

const home = "/var/tmp/fleet/home";
const auth = home + "/.codex/auth.json";
type Tokens = { account_id: string; access_token: string; refresh_token: string; id_token?: string };
type Login = { auth_mode: "chatgpt"; tokens: Tokens; last_refresh?: string };

function check(data: Uint8Array): Login {
  if (!data.length || data.length > 65536) throw Error("Invalid Codex session size");
  let value;
  try { value = JSON.parse(Buffer.from(data).toString("utf8")); }
  catch { throw Error("Invalid Codex session"); }
  if (value?.auth_mode !== "chatgpt" || value.OPENAI_API_KEY ||
      ![value.tokens?.account_id, value.tokens?.access_token, value.tokens?.refresh_token].every(t => typeof t === "string" && t))
    throw Error("Expected a Codex ChatGPT login");
  return value;
}

function store(db: DatabaseSync, key: Buffer, owner: string) {
  const context = Buffer.from(JSON.stringify(["codex-member-v1", owner]));
  return {
    read() {
      const row = db.prepare("SELECT encrypted FROM codex_logins WHERE owner=?").get(owner);
      if (!row) return;
      const blob = row.encrypted as Uint8Array;
      const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
      decipher.setAAD(context);
      decipher.setAuthTag(blob.subarray(-16));
      return { blob, data: Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]) };
    },
    save(data: Uint8Array, previous?: Uint8Array) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(context);
      const encrypted = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
      if (!previous) db.prepare("INSERT INTO codex_logins(owner,encrypted) VALUES(?,?)").run(owner, encrypted);
      else if (db.prepare("UPDATE codex_logins SET encrypted=? WHERE owner=? AND encrypted=?")
        .run(encrypted, owner, previous).changes !== 1) throw Error("Login replaced during refresh");
    },
  };
}

// Match the native CLI's JSON OAuth exchange. The sandbox cannot select
// an issuer, client, account or grant. Never return upstream diagnostics.
async function exchange(refresh: string): Promise<Partial<Tokens>> {
  const response = await fetch("https://auth.openai.com/oauth/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(25_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      grant_type: "refresh_token", refresh_token: refresh }),
  });
  if (!response.ok) throw Error("Codex renewal failed");
  return await response.json() as Partial<Tokens>;
}

// One instance per broker. Coalesce just the exchange, including the
// encrypted commit, instead of locking a login for the lifetime of a job.
export class CodexBroker {
  private pending = new Map<string, Promise<Login>>();
  private exchange: typeof exchange;
  constructor(renew = exchange) { this.exchange = renew; }

  private async renew(owner: string, vault: ReturnType<typeof store>, seen: Login) {
    const row = vault.read();
    if (!row) throw Error("Login disconnected");
    const current = check(row.data);
    if (current.tokens.account_id !== seen.tokens.account_id) throw Error("Login changed");
    if (current.tokens.refresh_token !== seen.tokens.refresh_token ||
        current.tokens.access_token !== seen.tokens.access_token) return current;
    const active = this.pending.get(owner);
    if (active) return active;
    const work = (async () => {
      const next = await this.exchange(current.tokens.refresh_token);
      if (!next.access_token || (next.account_id && next.account_id !== current.tokens.account_id))
        throw Error("Invalid renewal");
      const data = Buffer.from(JSON.stringify({
        ...current, last_refresh: new Date().toISOString(),
        tokens: { ...current.tokens, access_token: next.access_token,
          id_token: next.id_token ?? current.tokens.id_token,
          refresh_token: next.refresh_token ?? current.tokens.refresh_token },
      }));
      const updated = check(data);
      vault.save(data, row.blob);
      return updated;
    })();
    this.pending.set(owner, work);
    try { return await work; }
    finally { this.pending.delete(owner); }
  }

  async run<T>(owner: string, vault: ReturnType<typeof store>, login: Login, machine: Machine,
    seconds: number, turn: (endpoint?: string) => Promise<T>) {
    if (!machine.channel) throw Error("Private channel unavailable");
    const handle = randomUUID();
    const control = new AbortController();
    let resolve!: (url: string) => void, reject!: (err: Error) => void;
    const ready = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
    void ready.catch(() => {});
    const channel = await machine.channel(["node", "-e", relay], seconds + 120);
    const send = (value: object) => channel.write(JSON.stringify(value) + "\n");
    let seen = login;
    const tokens = () => ({ access_token: seen.tokens.access_token,
      id_token: seen.tokens.id_token, refresh_token: handle });
    let last = 0;
    const pump = (async () => {
      let buffer = "", started = false;
      for await (const chunk of channel.output(control.signal)) {
        buffer += chunk;
        if (buffer.length > 128) break;
        while (buffer.includes("\n")) {
          const cut = buffer.indexOf("\n");
          const line = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 1);
          if (!started && /^[1-9]\d{0,4}$/.test(line) && Number(line) <= 65535) {
            started = true;
            resolve("http://127.0.0.1:" + line + "/refresh");
          } else if (started && line === "refresh" && !control.signal.aborted) {
            if (Date.now() - last >= 30_000) {
              try { seen = await this.renew(owner, vault, seen); }
              catch {
                if (!control.signal.aborted) await send({ error: "temporarily_unavailable" });
                continue;
              }
              last = Date.now();
            }
            if (!control.signal.aborted) await send(tokens());
          } else return;
        }
      }
    })().catch(() => {}).finally(() => reject(Error("Codex relay stopped")));
    const timer = setTimeout(() => reject(Error("Codex relay timed out")), 15_000);
    try {
      await channel.write(handle + "\n");
      const endpoint = await ready;
      // Explicit allowlist: never forward a stored refresh token or
      // additional accounts in a newer CLI's auth file.
      const staged = { auth_mode: "chatgpt", last_refresh: login.last_refresh,
        tokens: { account_id: login.tokens.account_id, ...tokens() } };
      await machine.put(auth, Buffer.from(JSON.stringify(staged)));
      return await turn(endpoint);
    } finally {
      clearTimeout(timer);
      control.abort();
      await channel.close().finally(() => pump);
    }
  }
}

// Native device enrollment still requires one initial interactive turn.
// Providers without channels retain the exclusive legacy checkout path.
export async function withMemberLogin<T>(db: DatabaseSync, key: Buffer, owner: string,
  machine: Machine, turn: (endpoint?: string) => Promise<T>, broker?: CodexBroker, seconds = 600): Promise<T> {
  const run = async (script: string) => {
    const result = await machine.run({ argv: ["sh", "-ec", script, "account", home], seconds: 10 });
    if (result.exit !== 0) throw Error("Could not isolate Codex login");
    return result.output.trim();
  };
  const guard = 'test ! -L "$1" && test ! -L "$1/.codex" || exit 1; ';
  const remove = 'rm -f -- "$1/.codex/auth.json"';
  await run(guard + 'umask 077; mkdir -p "$1/.codex"; chmod 700 "$1/.codex"; ' + remove);
  const vault = store(db, key, owner);
  const row = vault.read();
  let account: string | undefined;
  let cleaned = false;
  try {
    if (row) {
      const saved = check(row.data);
      if (broker) return await broker.run(owner, vault, saved, machine, seconds, async endpoint => {
        await run(guard + 'chmod 600 "$1/.codex/auth.json"');
        return turn(endpoint);
      });
      account = saved.tokens.account_id;
      await machine.put(auth, row.data);
      await run(guard + 'chmod 600 "$1/.codex/auth.json"');
      db.prepare("DELETE FROM codex_logins WHERE owner=?").run(owner);
    }
    const result = await turn();
    const present = await run(guard + 'f="$1/.codex/auth.json"; test ! -L "$f"; if test -f "$f"; then echo yes; fi');
    if (present === "yes") {
      const latest = await machine.get(auth, 65536);
      const current = check(latest);
      if (account && account !== current.tokens.account_id) throw Error("Codex account changed");
      await run(guard + remove);
      cleaned = true;
      vault.save(latest);
    }
    return result;
  } finally {
    if (!cleaned) await run(guard + remove);
  }
}
