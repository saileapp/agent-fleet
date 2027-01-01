import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Machine } from "./provider.ts";

const home = "/var/tmp/fleet/home";
const auth = home + "/.codex/auth.json";

// Only the native CLI authenticates and refreshes. Never accept an API key
// or an externally managed session as a reusable ChatGPT subscription.
function check(data: Uint8Array) {
  if (!data.length || data.length > 65536) throw Error("Invalid Codex session size");
  let value;
  try { value = JSON.parse(Buffer.from(data).toString("utf8")); }
  catch { throw Error("Invalid Codex session"); }
  if (value?.auth_mode !== "chatgpt" || value.OPENAI_API_KEY ||
      ![value.tokens?.account_id, value.tokens?.access_token, value.tokens?.refresh_token].every(t => typeof t === "string" && t))
    throw Error("Expected a Codex ChatGPT login");
  return value.tokens.account_id as string;
}

export async function withMemberLogin<T>(db: DatabaseSync, key: Buffer, owner: string,
  machine: Machine, turn: () => Promise<T>): Promise<T> {
  const run = async (script: string) => {
    const result = await machine.run({ argv: ["sh", "-ec", script, "account", home], seconds: 10 });
    if (result.exit !== 0) throw Error("Could not isolate Codex login");
    return result.output.trim();
  };
  const guard = 'test ! -L "$1" && test ! -L "$1/.codex" || exit 1; ';
  const remove = 'rm -f -- "$1/.codex/auth.json"';
  await run(guard + 'umask 077; mkdir -p "$1/.codex"; chmod 700 "$1/.codex"; ' + remove);
  const context = Buffer.from(JSON.stringify(["codex-member-v1", owner]));
  const row = db.prepare("SELECT encrypted FROM codex_logins WHERE owner=?").get(owner);
  let account: string | undefined;
  let cleaned = false;
  try {
    if (row) {
      const blob = row.encrypted as Uint8Array;
      const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
      decipher.setAAD(context);
      decipher.setAuthTag(blob.subarray(-16));
      const cached = Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]);
      account = check(cached);
      await machine.put(auth, cached);
      await run(guard + 'chmod 600 "$1/.codex/auth.json"');
    }
    // Once handed to a running CLI the refresh token can rotate. Keep
    // the old copy until setup succeeds, then fail closed on interruption.
    if (row) db.prepare("DELETE FROM codex_logins WHERE owner=?").run(owner);
    const result = await turn();
    const present = await run(guard + 'f="$1/.codex/auth.json"; test ! -L "$f"; if test -f "$f"; then echo yes; fi');
    if (present === "yes") {
      const latest = await machine.get(auth, 65536);
      const current = check(latest);
      if (account && account !== current) throw Error("Codex account changed");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(context);
      const encrypted = Buffer.concat([iv, cipher.update(latest), cipher.final(), cipher.getAuthTag()]);
      // Clear the warm machine before allowing another session to use it.
      await run(guard + remove);
      cleaned = true;
      db.prepare("INSERT INTO codex_logins(owner, encrypted) VALUES(?,?)").run(owner, encrypted);
    }
    return result;
  } finally {
    if (!cleaned) await run(guard + remove);
  }
}
