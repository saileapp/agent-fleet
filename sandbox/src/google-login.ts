import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Machine } from "./provider.ts";

const dir = "/var/tmp/fleet/home/.gemini/antigravity-cli";
export const tokenFile = dir + "/antigravity-oauth-token";
const maxBytes = 65536;

// Only static, non-sensitive validation messages may reach the terminal.
export class GoogleLoginError extends Error {}

export function validateGoogleModel(model: string) {
  if (!/^gemini[-. ][a-z0-9 ._()-]{1,100}$/i.test(model))
    throw new GoogleLoginError("Enter only the Gemini model name printed by agy models.");
}

function parse(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > maxBytes) throw new GoogleLoginError("Google login file is empty or too large.");
  let login;
  try { login = JSON.parse(Buffer.from(bytes).toString("utf8")); }
  catch { throw new GoogleLoginError("Google login file is not valid JSON. Sign in again in this sandbox."); }
  // Native CLI files may omit the method. A non-consumer selection
  // or an API key is never accepted as a personal subscription.
  if ((login?.auth_method !== undefined && login.auth_method !== "consumer") || login?.api_key || login?.GEMINI_API_KEY)
    throw new GoogleLoginError("Unsupported Google login method. Use a personal Google sign-in.");
  if (typeof login?.token?.refresh_token !== "string" || !login.token.refresh_token.trim())
    throw new GoogleLoginError("The native Google file has no refresh token. Complete sign-in in agy.");
  if (login.id_token_email != null && typeof login.id_token_email !== "string")
    throw new GoogleLoginError("Unexpected account field in the Google login file.");
  return { refresh: login.token.refresh_token as string, email: login.id_token_email?.trim().toLowerCase() as string | undefined };
}

type Login = { connection: string; revision: string; model: string; encrypted: Uint8Array };

// A separate private store allows operator sign-in while the session DB
// holds its exclusive lock. A reconnect always gets a new connection ID.
export function googleLogins(file: string, key: Buffer) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=1500; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS google_logins (
      owner TEXT PRIMARY KEY, connection TEXT NOT NULL, revision TEXT NOT NULL,
      model TEXT NOT NULL, encrypted BLOB NOT NULL
    )`);
  const read = (owner: string) => db.prepare("SELECT * FROM google_logins WHERE owner=?").get(owner) as Login | undefined;
  function seal(owner: string, connection: string, model: string, bytes: Uint8Array) {
    const revision = randomUUID();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(["google-v1", owner, connection, revision, model])));
    const encrypted = Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    return { revision, encrypted };
  }
  function open(owner: string, row: Login) {
    const connection = row.connection;
    const {revision, model, encrypted} = row;
    const decipher = createDecipheriv("aes-256-gcm", key, encrypted.subarray(0,12));
    decipher.setAAD(Buffer.from(JSON.stringify(["google-v1", owner, connection, revision, model])));
    decipher.setAuthTag(encrypted.subarray(-16));
    return Buffer.concat([decipher.update(encrypted.subarray(12,-16)),decipher.final()]);
  }
  return {
    close: () => db.close(),
    connection: (owner: string) => read(owner)?.connection,
    disconnect: (owner: string) => db.prepare("DELETE FROM google_logins WHERE owner=?").run(owner),
    connect(owner: string, model: string, bytes: Uint8Array) {
      parse(bytes);
      validateGoogleModel(model);
      const connection = randomUUID();
      const {revision, encrypted} = seal(owner, connection, model, bytes);
      db.prepare("INSERT OR REPLACE INTO google_logins VALUES(?,?,?,?,?)").run(owner, connection, revision, model, encrypted);
      return connection;
    },
    async run<T>(owner: string, connection: string, machine: Machine, turn: (model: string) => Promise<T>): Promise<T> {
      const row = read(owner);
      if (!row || row.connection !== connection) throw Error("Google sign-in changed");
      const { revision, model } = row;
      const original = open(owner, row);
      const before = parse(original);
      const check = async (script: string) => {
        const guard = 'test ! -L /var/tmp/fleet/home; test ! -L /var/tmp/fleet/home/.gemini; test ! -L "$1"; ';
        const result = await machine.run({argv:["sh","-ec",guard + script,"google",dir,tokenFile], seconds:10});
        if (result.exit !== 0) throw Error("Could not isolate Google login");
      };
      await check('umask 077; mkdir -p "$1"; chmod 700 "$1"; rm -f -- "$2"');
      try {
        await machine.put(tokenFile,original);
        await check('chmod 600 "$2"');
        const result = await turn(model);
        await check('test -f "$2"; test ! -L "$2"');
        const incoming = await machine.get(tokenFile,maxBytes);
        const after = parse(incoming);
        if ((after.email && before.email && before.email !== after.email) ||
            (before.refresh !== after.refresh && (!before.email || before.email !== after.email)))
          throw Error("Cannot verify the refreshed Google account");
        if (!original.equals(incoming)) {
          // Access-only updates can race a refresh token rotation. A rotation
          // may supersede an access-only update, never a sibling rotation.
          const latest = read(owner);
          if (latest && latest.connection === connection &&
              (latest.revision === revision ||
               (before.refresh !== after.refresh && parse(open(owner,latest)).refresh === before.refresh))) {
            const updated = seal(owner, connection, model, incoming);
            db.prepare("UPDATE google_logins SET encrypted=?, revision=? WHERE owner=? AND connection=? AND revision=?")
              .run(updated.encrypted, updated.revision, owner, connection, latest.revision);
          }
        }
        return result;
      } finally { await check('rm -f -- "$2"'); }
    },
  };
}
export type GoogleLogins = ReturnType<typeof googleLogins>;
