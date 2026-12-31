import { randomUUID } from "node:crypto";
import type { Machine } from "./provider.ts";

export interface Program {
  signIn?: "codex-device";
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

export const taskSeconds = 600;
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

export async function save(machine: Machine, privateSession = false) {
  const root = workspaceRoot(privateSession);
  const path = "/tmp/checkpoint-" + randomUUID();
  try {
    await checked(machine, ["tar", "-C", root, "-czf", path,
      "--exclude=node_modules", "--exclude=.cache",
      // Package stores can dwarf the checkpoint. Keep CLI config and
      // credentials, and only omit disposable caches in the user's HOME.
      "--anchored", "--exclude=home/.local/share/pnpm/store",
      "--exclude=home/.npm/_cacache", "work", "home"]);
    const data = await machine.get(path, maxBytes);
    if (!data.length || data.length > maxBytes) throw new Error("Checkpoint size invalid");
    return data;
  } finally {
    await checked(machine, ["rm", "-f", path]).catch(() => {});
  }
}

export async function execute(machine: Machine, program: Program, input: string, resume: boolean,
  watch?: (read: () => Promise<string>) => void, privateSession = !!program.signIn) {
  const root = workspaceRoot(privateSession);
  const file = "/tmp/input-" + randomUUID();
  const argv = resume && program.resume ? program.resume : program.start;
  await machine.put(file, Buffer.from(input));
  // A prompt is data on stdin. Only the explicitly configured shell profile
  // interprets it as a script. Limit output before it crosses the SDK.
  // Only the live owner may see the short-lived challenge. Never include
  // command output from login in the result or the task history. Login
  // cannot consume the pending prompt, even if stdin handling changes.
  const login = program.signIn === "codex-device" ? [
    'export PATH="/tmp/fleet-tools/bin:/tmp/fleet-tools/codex-path:$PATH"',
    'if [ "$(id -u)" = 0 ] || ! command -v codex >/dev/null; then echo "Codex requires a non-root agent image."; exit 1; fi',
    'if ! codex login status </dev/null >/dev/null 2>&1; then',
    '  codex login --device-auth </dev/null > "$out" 2>&1 || { echo "Sign-in did not complete. Enable device code login in ChatGPT and retry."; exit 1; }',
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
  watch?.(async () => {
    const part = await machine.run({ argv: ["tail", "-c", "32768", file + ".out"], seconds: 5 });
    return part.exit === 0 ? part.output.slice(-32768) : "";
  });
  const result = await machine.run({
    argv: ["sh", "-c", script, "task", file, ...argv],
    env: { ...program.env, HOME: root + "/home" }, cwd: root + "/work", seconds: taskSeconds,
  });
  return { exit: result.exit, output: result.output.slice(-32768) };
}
