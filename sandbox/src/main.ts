import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daytona } from "@daytona/sdk";
import { DaytonaProvider } from "./daytona.ts";
import { codexDevice } from "./workspace.ts";
import { googleSigner } from "./cloud-kms.ts";
import { githubApp, repositoryId } from "./repository.ts";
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
const bootstrapCodex = process.env.AF_SANDBOX_CODEX_BOOTSTRAP === "1";
let checkpointKey: Buffer | undefined;
let authorize: ReturnType<typeof githubApp> | undefined;
for (const grant of grants) {
  if (!grant.tenant || !grant.member || !grant.programs) throw new Error("Invalid membership");
  for (const [name, program] of Object.entries(grant.programs)) {
    if (program.repository !== undefined) {
      repositoryId(program.repository);
      authorize ??= githubApp(required("AF_SANDBOX_GITHUB_APP_ID"), googleSigner(
        required("AF_SANDBOX_GITHUB_KMS_VERSION"), required("AF_SANDBOX_GITHUB_WIF_PROVIDER")));
    }
    if (program.signIn !== undefined || program.repository) {
      const path = join(dir, "checkpoint.key");
      const info = lstatSync(path);
      if (!info.isFile() || info.size !== 32 || (info.mode & 0o077) || info.uid !== process.getuid?.())
        throw new Error("Expected a private 32-byte checkpoint key");
      checkpointKey ??= readFileSync(path);
    }
    if (program.signIn !== undefined) {
      if (program.signIn !== "codex-device") throw new Error("Unsupported sign-in");
      if (required("AF_SANDBOX_IMAGE") === "default" && !bootstrapCodex) throw new Error("Use an agent image or enable Codex setup");
      grant.programs[name] = { ...codexDevice, repository: program.repository };
      continue;
    }
    if (!Array.isArray(program.start) || !program.start.length) throw new Error("Expected command argv");
  }
}

const client = new Daytona({ apiKey: required("DAYTONA_API_KEY"), events: { enabled: false } });
const image = required("AF_SANDBOX_IMAGE");
const provider = new DaytonaProvider(client.v2, image === "default" ? undefined : image,
  process.env.AF_SANDBOX_DEV_TOOLS === "1");
const db = new DatabaseSync(join(dir, "sessions.sqlite"));
// Acquire the process lock before replacing a socket left by a crash.
db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
const sessions = new Sessions(db, provider, Date.now, checkpointKey, bootstrapCodex, authorize);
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
