import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "../src/inspect.ts";

test("invalid checkout paths never reach a provider", async () => {
  let calls = 0;
  const machine = {run() { calls++; }};
  for (const path of [[".."], [".git"], ["a/b"], [""], [123], null, Array(33).fill("a")])
    await assert.rejects(inspect(machine, "files", path));
  assert.equal(calls, 0);
});

test("checkout reads and diffs stay scoped, bounded and link-free", {skip: process.platform !== "linux"}, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "fleet-view-"));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const machine = {run({argv}) {
    const [bin,...args] = argv.map(x => x.replace("'/var/tmp/fleet/work'", "'.'"));
    const result = spawnSync(bin, args, {cwd, encoding:"utf8", timeout:5000});
    return {exit: result.status ?? 1, output: result.stdout};
  }};
  const git = (...args) => execFileSync("git", args, {cwd, env:{PATH:process.env.PATH, GIT_CONFIG_NOSYSTEM:"1", HOME:cwd}});
  git("init","-q");
  mkdirSync(join(cwd,"src"));
  writeFileSync(join(cwd,"src/a.txt"),"original\n");
  writeFileSync(join(cwd,".env.local"),"private\n");
  writeFileSync(join(cwd,"src/test.KEY"),"private\n");
  git("add",".");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture");
  writeFileSync(join(cwd,"src/a.txt"),"changed\n");
  writeFileSync(join(cwd,".env.local"),"private changed\n");
  writeFileSync(join(cwd,"src/test.KEY"),"private new\n");
  symlinkSync("src",join(cwd,"link"));
  const page = await inspect(machine,"files",[]);
  assert.deepEqual(page.entries,[{name:"src",folder:true}]);
  assert.equal((await inspect(machine,"files",["src","a.txt"])).text,"changed\n");
  await assert.rejects(inspect(machine,"files",["link","a.txt"]));
  await assert.rejects(inspect(machine,"files",[".env.local"]));
  const diff = await inspect(machine,"changes",[]);
  assert.match(diff.text,/\+changed/);
  assert.doesNotMatch(diff.text,/private/);
  writeFileSync(join(cwd,"large"),"a".repeat(100000));
  const large = await inspect(machine,"files",["large"]);
  assert.equal(large.text.length,32768);
  assert.equal(large.more,true);
});
