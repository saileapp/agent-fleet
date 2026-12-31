import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daytona } from "@daytona/sdk";
import { DaytonaProvider } from "./daytona.ts";
import { Sessions } from "./sessions.ts";
import { server, type Grant } from "./server.ts";

process.umask(0o077);
function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing " + name);
  return value;
}

const socket = required("AF_SANDBOX_SOCKET");
const dir = dirname(socket);
const permissions = lstatSync(dir);
if (!isAbsolute(socket) || !permissions.isDirectory() || (permissions.mode & 0o077) !== 0 ||
    permissions.uid !== process.getuid?.()) throw new Error("Use a private broker directory");
if (process.env.DAYTONA_V2_API_URL || process.env.DAYTONA_API_URL)
  throw new Error("Remove Daytona endpoint overrides");
const grants: Grant[] = JSON.parse(readFileSync(join(dir, "members.json"), "utf8"));
for (const grant of grants) {
  if (!grant.tenant || !grant.member || !grant.programs) throw new Error("Invalid membership");
  for (const program of Object.values(grant.programs)) {
    if (!Array.isArray(program.start) || !program.start.length) throw new Error("Expected command argv");
  }
}

const client = new Daytona({ apiKey: required("DAYTONA_API_KEY"), events: { enabled: false } });
const image = required("AF_SANDBOX_IMAGE");
const provider = new DaytonaProvider(client.v2, image === "default" ? undefined : image);
const db = new DatabaseSync(join(dir, "sessions.sqlite"));
// Acquire the process lock before replacing a socket left by a crash.
db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
const sessions = new Sessions(db, provider);
if (existsSync(socket)) {
  if (!lstatSync(socket).isSocket()) throw new Error("Expected a stale socket");
  unlinkSync(socket);
}
const api = server(sessions, grants);
api.listen(socket, () => {
  sessions.sweep();
  const interval = setInterval(() => sessions.sweep(), 30_000);
  const shutdown = () => {
    clearInterval(interval);
    api.close(async () => {
      await sessions.drain();
      await client.close();
      db.close();
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
});
