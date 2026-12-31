import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute, restore, save } from "../src/workspace.ts";

// Only fixed test scripts and synthetic files. Map all sandbox paths to a
// fresh private directory and never inherit credentials from the runner.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "fleet-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = path => path.replace(/^\/tmp\//, dir + "/");
  return {
    put: async (path, data) => writeFileSync(local(path), data),
    get: async path => readFileSync(local(path)),
    async run({ argv: [command, ...args], env, cwd }) {
      const output = execFileSync(command, args.map(local), {
        cwd: cwd ? local(cwd) : dir,
        env: { PATH: "/usr/bin:/bin", HOME: env ? local(env.HOME) : dir },
        timeout: 2000, encoding: "utf8",
      });
      return { exit: 0, output };
    },
  };
}

test("a cold restore preserves files and CLI home, excludes caches and passes literal stdin", async t => {
  const first = fixture(t);
  const program = {
    start: ["sh", "-ec", 'cat > note && cp note "$HOME/state" && mkdir node_modules .cache'],
    resume: ["sh", "-ec", 'test ! -e node_modules && test ! -e .cache && cat note "$HOME/state"'],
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
