import { Automation } from "./automation.ts";
import { loadModels } from "./models.ts";
import { loadPreviews } from "./previews.ts";
import { googleLogins } from "./google-login.ts";
import { isNative, nativeProfile } from "./native-profile.ts";
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daytona } from "@daytona/sdk";
import { DaytonaProvider } from "./daytona.ts";
import { codexDevice, validateDevelopment } from "./workspace.ts";
import { googleSigner } from "./cloud-kms.ts";
import { githubApp, repositoryId } from "./repository.ts";
import { Sessions, sandboxLimits } from "./sessions.ts";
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
const image = required("AF_SANDBOX_IMAGE");
const devTools = process.env.AF_SANDBOX_DEV_TOOLS === "1";
const assigned = new Map<string,string>();
for (const grant of grants) {
  if (!grant.tenant || !grant.member || !grant.programs) throw new Error("Invalid membership");
  for (const [name, program] of Object.entries(grant.programs)) {
    validateDevelopment(program, devTools, image);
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
    if (isNative(program.signIn)) {
      if (required("AF_SANDBOX_IMAGE") === "default") throw Error("A native agent image is required");
      grant.programs[name] = nativeProfile(program, JSON.stringify([grant.tenant, grant.member]), assigned);
      continue;
    }
    if (program.secret !== undefined || Object.hasOwn(program, "volume")) throw Error("Invalid profile configuration");
    if (program.loginSlot !== undefined && (program.signIn !== "codex-member" ||
        typeof program.loginSlot !== "string" || !/^[a-z0-9-]{1,32}$/.test(program.loginSlot)))
      throw Error("Invalid Codex login slot");
    if (program.signIn !== undefined) {
      if (program.signIn !== "codex-device" && program.signIn !== "codex-member") throw new Error("Unsupported sign-in");
      if (required("AF_SANDBOX_IMAGE") === "default" && !bootstrapCodex) throw new Error("Use an agent image or enable Codex setup");
      grant.programs[name] = { ...codexDevice, trustedDevelopment: program.trustedDevelopment, signIn: program.signIn, loginSlot: program.loginSlot, repository: program.repository };
      if (program.signIn === "codex-member") {
        const fileStore = ["-c", 'cli_auth_credentials_store="file"'];
        grant.programs[name].start = ["codex", ...fileStore, ...codexDevice.start.slice(1)];
        grant.programs[name].resume = ["codex", ...fileStore, ...codexDevice.resume!.slice(1)];
      }
      continue;
    }
    if (!Array.isArray(program.start) || !program.start.length) throw new Error("Expected command argv");
  }
}

const client = new Daytona({ apiKey: required("DAYTONA_API_KEY"), events: { enabled: false } });
const provider = new DaytonaProvider(client.v2, image === "default" ? undefined : image, devTools,
  join(dir, "prebuild", "current.json"));
const db = new DatabaseSync(join(dir, "sessions.sqlite"));
// Acquire the process lock before replacing a socket left by a crash.
db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
const google = checkpointKey && grants.some(g => Object.values(g.programs).some(p => p.signIn === "gemini-member"))
  ? googleLogins(join(dir, "google.sqlite"), checkpointKey) : undefined;
const limits = sandboxLimits(process.env.AF_SANDBOX_MEMBER_LIMIT, process.env.AF_SANDBOX_TOTAL_LIMIT);
const models = loadModels(join(dir, "models.json"));
const sessions = new Sessions(db, provider, Date.now, checkpointKey, bootstrapCodex, authorize, google, limits, loadPreviews(dir, grants), models);
if (existsSync(socket)) {
  if (!lstatSync(socket).isSocket()) throw new Error("Expected a stale socket");
  unlinkSync(socket);
}
const api = server(sessions, grants, new Automation(db, sessions, models));
api.listen(socket, () => {
  sessions.sweep();
  const interval = setInterval(() => sessions.sweep(), 30_000);
  const shutdown = () => {
    clearInterval(interval);
    api.close(async () => {
      await sessions.drain();
      await client.close();
      google?.close();
      db.close();
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
});
