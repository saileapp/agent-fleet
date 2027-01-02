import type { Turn } from "./turn.ts";
import { isNative, nativeRunner } from "./native-profile.ts";
import { randomUUID } from "node:crypto";
import type { Machine } from "./provider.ts";
import type { Repository } from "./repository.ts";

export interface Program {
  repository?: Repository;
  trustedDevelopment?: boolean;
  signIn?: "codex-device" | "codex-member" | "claude-member" | "gemini-member";
  secret?: string;
  loginSlot?: string;
  model?: string;
  // Set by the broker only for a shared turn, after opening the Google login.
  peerModel?: string;
  effort?: string;
  maxMinutes?: number;
  start: string[];
  resume?: string[];
  env?: Record<string, string>;
}
// Only a trusted operator can configure a profile. The browser supplies
// the prompt on stdin and never constructs a CLI command or a login URL.
export const codexDevice: Program = {
  signIn: "codex-device",
  start: ["codex", "exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"],
  resume: ["codex", "exec", "resume", "--last", "--skip-git-repo-check", "-"],
  env: { NO_COLOR: "1", TERM: "dumb" },
};

// Only the operator can opt a repository profile into the outer sandbox.
export function validateDevelopment(program: Program, devTools: boolean, image: string) {
  if (program.trustedDevelopment === undefined || program.trustedDevelopment === false) return;
  if (program.trustedDevelopment !== true || !program.repository || !devTools || !image || image === "default" ||
      !(program.signIn === "codex-member" || isNative(program.signIn))) {
    throw Error("Trusted development requires a repository, member login, agent image and isolated Docker");
  }
}

export function taskSeconds(program: Program) {
  if (!program.signIn) return 600;
  return (program.maxMinutes ?? (program.trustedDevelopment && program.repository ? 360 : 10)) * 60;
}
export const maxBytes = 32 * 1024 * 1024;
// Prepare a cold machine before sending any private checkpoint to it.
// The binary lives outside the checkpoint. Use the matching npm platform
// package and the SHA-512 digest of the pinned tarball on stock Linux.
export async function prepareCodex(machine: Machine, install: boolean) {
  const script = [
    'set -eu',
    'test "$(id -u)" -gt 0',
    'test "$(uname -m)" = x86_64',
    'if command -v codex >/dev/null; then',
    '  codex --version | grep -Fx "codex-cli 0.177.4"',
    '  exit 0',
    'fi',
    'test "$1" = install',
    'umask 077',
    'mkdir /tmp/fleet-tools',
    'cd /tmp/fleet-tools',
    'curl --proto =https -fsS --max-time 80 --max-filesize 180000000 -o codex.tgz https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-linux-x64.tgz',
    'echo "0d1bc20aa46de24ac3013cb17046151c79e20ac846912943380c995e9d003ded72f45dd91650e734a6529c656d41550f86347f879b7819e4fc8c2a7f9149df17  codex.tgz" | sha512sum -c -',
    'tar --no-same-owner -xzf codex.tgz --strip-components=3 package/vendor/x86_64-unknown-linux-musl',
    'rm -f codex.tgz',
    './bin/codex --version | grep -Fx "codex-cli 0.177.4"',
  ].join("\n");
  const result = await machine.run({
    argv: ["sh", "-c", script, "setup", install ? "install" : "verify"], cwd: "/tmp", seconds: 120,
  });
  if (result.exit !== 0) throw new Error("Codex setup failed");
}

// Codex cannot create its helper binaries under the system temp dir.
// Keep private sessions in their own mode-0700 tree on the sandbox.
const workspaceRoot = (privateSession: boolean) => privateSession ? "/var/tmp/fleet" : "/tmp/fleet";

async function checked(machine: Machine, argv: string[]) {
  const result = await machine.run({ argv, seconds: 60 });
  if (result.exit !== 0) throw new Error("Workspace transfer failed");
}

// The host treats the archive as untrusted, opaque bytes. Extraction and
// all paths originating inside the archive stay inside disposable compute.
export async function restore(machine: Machine, archive?: Uint8Array, privateSession = false) {
  const root = workspaceRoot(privateSession);
  await checked(machine, ["mkdir", "-m", "700", root]);
  if (!archive) {
    await checked(machine, ["mkdir", "-m", "700", root + "/home", root + "/work"]);
    return;
  }
  const path = "/tmp/restore-" + randomUUID();
  await machine.put(path, archive);
  await checked(machine, ["tar", "--no-same-owner", "-xzf", path, "-C", root]);
  await checked(machine, ["rm", "-f", path]);
}

const partBytes = 4 * 1024 * 1024;
const maxParts = 128;
const suffix = (i: number) => "." + String(i).padStart(3, "0");

export async function restoreRepository(machine: Machine, count: number, read: (i: number) => Uint8Array) {
  if (!Number.isInteger(count) || count < 1 || count > maxParts) throw Error("Missing repository checkpoint");
  const dest = "/tmp/restore-" + randomUUID();
  await checked(machine, ["mkdir", "-m", "700", workspaceRoot(true)]);
  for (let i = 0; i < count; i++) await machine.put(dest + suffix(i), read(i));
  await checked(machine, ["sh", "-ec",
    'cat "$1".??? > "$1" && tar --no-same-owner -xzf "$1" -C "$2" && rm -f "$1" "$1".???',
    "restore", dest, workspaceRoot(true)]);
}

async function pack(machine: Machine, path: string, privateSession: boolean, shared = false) {
  await checked(machine, ["tar", "-C", workspaceRoot(privateSession), "-czf", path,
    "--exclude=node_modules", "--exclude=.cache",
    "--anchored", "--exclude=home/.local/share/pnpm/store",
    ...(shared ? ["--exclude=home/.codex/auth.json*"] : []),
    "--exclude=home/.npm/_cacache", "--exclude=home/.gemini/antigravity-cli/antigravity-oauth-token*", "work", "home"]);
}

// The management host never assembles or unpacks a repository archive.
// Staging a new version must leave the last completed version readable.
export async function saveRepository(machine: Machine, write: (i: number, data: Uint8Array) => void, shared = false) {
  const path = "/tmp/checkpoint-" + randomUUID();
  try {
    await pack(machine, path, true, shared);
    const result = await machine.run({ argv: ["stat", "-c", "%s", path], seconds: 10 });
    const size = Number(result.output);
    if (result.exit || !Number.isSafeInteger(size) || size <= 0 || size > maxParts * partBytes)
      throw Error("Repository checkpoint size invalid");
    const count = Math.ceil(size / partBytes);
    await checked(machine, ["split", "-d", "-a", "3", "-b", String(partBytes), path, path + "."]);
    for (let i = 0; i < count; i++) {
      const data = await machine.get(path + suffix(i), partBytes);
      if (data.length !== Math.min(partBytes, size - i * partBytes)) throw Error("Incomplete checkpoint");
      write(i, data);
    }
    return count;
  } finally {
    await checked(machine, ["sh", "-c", 'rm -f "$1" "$1".???', "clean", path]).catch(() => {});
  }
}

export async function save(machine: Machine, privateSession = false, excludeLogin = false) {
  const path = "/tmp/checkpoint-" + randomUUID();
  try {
    await pack(machine, path, privateSession, excludeLogin);
    const data = await machine.get(path, maxBytes);
    if (!data.length || data.length > maxBytes) throw new Error("Checkpoint size invalid");
    return data;
  } finally {
    await checked(machine, ["rm", "-f", path]).catch(() => {});
  }
}

export async function execute(machine: Machine, program: Program, input: string, resume: boolean,
  watch?: (read: () => Promise<string>) => void, privateSession = !!program.signIn, conversation?: string,
  turn?: Turn, reserved?: string) {
  const root = workspaceRoot(privateSession);
  const file = "/tmp/input-" + randomUUID();
  const native = isNative(program.signIn);
  const seconds = taskSeconds(program);
  if (native && resume && !conversation) throw Error("Missing conversation ID");
  let argv = resume && program.resume ? program.resume : program.start;
  if (native) {
    argv = ["node", "-e", nativeRunner(seconds, reserved), program.start[0], conversation ?? "", program.model ?? ""];
    if (program.trustedDevelopment || program.effort) argv.push(program.trustedDevelopment ? "development" : "");
    if (program.effort || program.peerModel) argv.push(program.effort ?? "");
    if (program.peerModel) argv.push("shared");
  } else if (program.signIn === "codex-member" && program.trustedDevelopment) {
    argv = ["codex", "-c", 'cli_auth_credentials_store="file"', "-c", 'approval_policy="never"',
      "exec", "--sandbox", "danger-full-access", ...(resume ? ["resume", "--last"] : []),
      "--skip-git-repo-check", "-"];
  }
  if (program.signIn?.startsWith("codex-") && program.model) {
    const options = ["--model", program.model];
    if (program.effort) options.push("-c", "model_reasoning_effort=" + JSON.stringify(program.effort));
    argv = [...argv.slice(0, -1), ...options, "-"];
  }
  if (program.signIn && program.repository?.pullRequests) {
    input = [
      'Fleet: use git push for authorized branch updates. Use node "$FLEET_PR" list [branch] to find open PRs,',
      'or node "$FLEET_PR" create with GitHub PR JSON on stdin (head, base, title, body) when authorized.',
      'Never display credentials.', '', input,
    ].join("\n");
  }
  if (program.peerModel) {
    const commands = [
      !native ? "" : "Codex: codex exec --ephemeral - (prompt on stdin)",
      program.signIn === "claude-member" ? "" : "Claude: claude -p (prompt on stdin)",
      program.signIn === "gemini-member" ? "" : 'Gemini: agy --disable-slash-commands --model "$FLEET_GEMINI_MODEL" --print="prompt"',
    ].filter(Boolean);
    input = [
      "Fleet session: you may ask these signed-in CLIs for help in this checkout when needed.",
      "Run one at a time. Do not request further delegation or print credentials.",
      ...commands, "", input,
    ].join("\n");
  }
  await machine.put(file, Buffer.from(input));
  // A prompt is data on stdin. Only the explicitly configured shell profile
  // interprets it as a script. Limit output before it crosses the SDK.
  // Only the live owner may see the short-lived challenge. Never include
  // command output from login in the result or the task history. Login
  // cannot consume the pending prompt, even if stdin handling changes.
  const cli = program.signIn === "codex-member" ? "codex -c 'cli_auth_credentials_store=\"file\"'" : "codex";
  const login = program.signIn && !native ? [
    'export PATH="/tmp/fleet-tools/bin:/tmp/fleet-tools/codex-path:$PATH"',
    'if [ "$(id -u)" = 0 ] || ! command -v codex >/dev/null; then echo "Codex requires a non-root agent image."; exit 1; fi',
    'if ! ' + cli + ' login status </dev/null >/dev/null 2>&1; then',
    '  if [ -n "${CODEX_REFRESH_TOKEN_URL_OVERRIDE:-}" ]; then echo "Saved ChatGPT login unavailable."; exit 1; fi',
    '  ' + cli + ' login --device-auth </dev/null > "$out" 2>&1 || { echo "Sign-in did not complete. Enable device code login in ChatGPT and retry."; exit 1; }',
    '  : > "$out"',
    'fi',
  ] : [];
  const script = [
    'umask 077', 'in=$1', 'shift', 'out="$in.out"',
    'trap \'rm -f "$in" "$out"\' EXIT',
    ...login,
    '"$@" < "$in" > "$out" 2>&1', 'rc=$?',
    'tail -c 32768 "$out"', 'exit "$rc"',
  ].join("\n");
  // A watcher only samples the bounded tail while the task is running.
  // The command's own exit status and final output remain authoritative.
  if (!native) watch?.(async () => {
    const part = await machine.run({ argv: ["tail", "-c", "32768", file + ".out"], seconds: 5 });
    return part.exit === 0 ? part.output.slice(-32768) : "";
  });
  // Native JSON arrives only at exit. Sample file metadata, never logins,
  // conversation contents or the prompt, to warn about quiet turns.
  turn?.observe(async () => {
    const sample = await machine.run({
      argv: ["sh", "-c", [
        'stat -c "%Y:%s" "$1.out" 2>/dev/null',
        'for f in "$2"/.claude/projects/-var-tmp-fleet-work/*.jsonl "$2"/.gemini/antigravity-cli/conversations/* "$2"/.codex/sessions/*/*/*/*.jsonl; do',
        '  if [ -f "$f" ]; then stat -c "%Y:%s" "$f"; fi',
        'done | sort -rn | head -1',
      ].join("\n"), "progress", file, root + "/home"], seconds: 8,
    });
    return sample.output.slice(0, 100);
  });
  const result = await machine.run({
    signal: turn?.controller.signal,
    argv: ["sh", "-c", script, "task", file, ...argv],
    env: { ...program.env, HOME: root + "/home",
      ...(program.peerModel && { FLEET_GEMINI_MODEL: program.peerModel }),
      ...((program.signIn === "codex-member" || program.peerModel) && { CODEX_HOME: root + "/home/.codex" }) }, cwd: root + "/work", seconds,
  });
  if (turn?.leaseExpired && result.exit === 130)
    return { exit: 124, output: "Could not extend sandbox lifetime. Stopped early to save work." };
  if (native && (result.exit === 0 || (program.signIn === "claude-member" && result.exit === 124))) {
    const match = /^([0-9a-f-]{36})\n/i.exec(result.output);
    if (match) return { exit: result.exit, output: result.output.slice(match[0].length), conversation: match[1] };
    if (result.exit === 0) throw Error("Missing native conversation");
  }
  return { exit: result.exit, output: result.output.slice(-32768) };
}
