import { randomUUID } from "node:crypto";
import type { Machine } from "./provider.ts";

export interface Program {
  start: string[];
  resume?: string[];
  env?: Record<string, string>;
}
export const taskSeconds = 600;
export const maxBytes = 32 * 1024 * 1024;
const root = "/tmp/fleet";
const home = root + "/home";
const work = root + "/work";

async function checked(machine: Machine, argv: string[]) {
  const result = await machine.run({ argv, seconds: 60 });
  if (result.exit !== 0) throw new Error("Workspace transfer failed");
}

// The host treats the archive as untrusted, opaque bytes. Extraction and
// all paths originating inside the archive stay inside disposable compute.
export async function restore(machine: Machine, archive?: Uint8Array) {
  await checked(machine, ["mkdir", "-m", "700", root]);
  if (!archive) {
    await checked(machine, ["mkdir", "-m", "700", home, work]);
    return;
  }
  const path = "/tmp/restore-" + randomUUID();
  await machine.put(path, archive);
  await checked(machine, ["tar", "--no-same-owner", "-xzf", path, "-C", root]);
  await checked(machine, ["rm", "-f", path]);
}

export async function save(machine: Machine) {
  const path = "/tmp/checkpoint-" + randomUUID();
  try {
    await checked(machine, ["tar", "-C", root, "-czf", path,
      "--exclude=node_modules", "--exclude=.cache", "work", "home"]);
    const data = await machine.get(path, maxBytes);
    if (!data.length || data.length > maxBytes) throw new Error("Checkpoint size invalid");
    return data;
  } finally {
    await checked(machine, ["rm", "-f", path]).catch(() => {});
  }
}

export async function execute(machine: Machine, program: Program, input: string, resume: boolean,
  watch?: (read: () => Promise<string>) => void) {
  const file = "/tmp/input-" + randomUUID();
  const argv = resume && program.resume ? program.resume : program.start;
  await machine.put(file, Buffer.from(input));
  // A prompt is data on stdin. Only the explicitly configured shell profile
  // interprets it as a script. Limit output before it crosses the SDK.
  const script = [
    'umask 077', 'in=$1', 'shift', 'out="$in.out"',
    'trap \'rm -f "$in" "$out"\' EXIT',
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
    env: { ...program.env, HOME: home }, cwd: work, seconds: taskSeconds,
  });
  return { exit: result.exit, output: result.output.slice(-32768) };
}
