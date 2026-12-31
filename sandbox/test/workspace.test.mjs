import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexDevice, execute, restore, save } from "../src/workspace.ts";

// Only fixed test scripts and synthetic files. Map all sandbox paths to a
// fresh private directory and never inherit credentials from the runner.
function fixture(t, commands = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fleet-test-"));
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(join(dir, name), "#!/bin/sh\n" + script, { mode: 0o700 });
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = path => path.replace(/^\/(?:var\/)?tmp\//, dir + "/");
  return {
    put: async (path, data) => writeFileSync(local(path), data),
    get: async path => readFileSync(local(path)),
    async run({ argv: [command, ...args], env, cwd }) {
      const output = execFileSync(command, args.map(local), {
        cwd: cwd ? local(cwd) : dir,
        env: { PATH: dir + ":/usr/bin:/bin", HOME: env ? local(env.HOME) : dir },
        timeout: 2000, encoding: "utf8",
      });
      return { exit: 0, output };
    },
  };
}

test("a cold restore preserves files and CLI home, excludes caches and passes literal stdin", async t => {
  const first = fixture(t);
  const program = {
    start: ["sh", "-ec", `
      cat > note
      cp note "$HOME/state"
      mkdir node_modules .cache
      mkdir -p "$HOME/.local/share/pnpm/store" "$HOME/.npm/_cacache" home/.npm/_cacache
      touch "$HOME/.npmrc"
    `],
    resume: ["sh", "-ec", `
      test ! -e node_modules
      test ! -e .cache
      test ! -e "$HOME/.local/share/pnpm/store"
      test ! -e "$HOME/.npm/_cacache"
      test -f "$HOME/.npmrc"
      test -d home/.npm/_cacache
      cat note "$HOME/state"
    `],
  };
  const input = "literal $(echo shell) ' &\n";
  await restore(first);
  await execute(first, program, input, false);
  const checkpoint = await save(first);
  const second = fixture(t);
  await restore(second, checkpoint);
  const result = await execute(second, program, "continue", true);
  assert.equal(result.output, input + input);
});

test("device login does not consume a prompt or put the device code in the result", async t => {
  const machine = fixture(t, {
    id: "echo 1000",
    codex: `case "$1 $2" in
      "login status") test -f "$HOME/login" ;;
      "login --device-auth") echo "one-time-code"; cat; touch "$HOME/login" ;;
      "exec resume") printf 'resumed '; cat ;;
      "exec --sandbox") cat ;;
      *) exit 2 ;;
    esac`,
  });
  await restore(machine, undefined, true);
  const first = await execute(machine, codexDevice, "literal $HOME", false);
  assert.equal(first.output, "literal $HOME");
  const second = await execute(machine, codexDevice, "hello", true);
  assert.equal(second.output, "resumed hello");
});

test("failed sign-in never runs a prompt and does not return the login transcript", async t => {
  const machine = fixture(t, {
    id: "echo 1000",
    codex: 'echo one-time-code; exit 1',
  });
  await restore(machine, undefined, true);
  await assert.rejects(execute(machine, codexDevice, "hello", false), e => {
    assert.match(e.stdout, /Sign-in did not complete/);
    assert.doesNotMatch(e.stdout, /one-time-code/);
    return true;
  });
});
