import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Sessions } from "../src/sessions.ts";
import { codexDevice, execute } from "../src/workspace.ts";
import { validSelection } from "../src/models.ts";
import { nativeProfile } from "../src/native-profile.ts";

const models = { codex: { alpha: ["high", "low"] }, claude: { sonnet: ["medium"] }, gemini: { "gemini-test": [] } };

test("validate agent model and effort before allocating a machine", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let created = 0;
  const provider = { name: "test", async create(){ created++; throw Error("offline"); } };
  const sessions = new Sessions(db, provider, Date.now, Buffer.alloc(32), false, undefined, undefined, undefined, undefined, models);
  const agents = { a: codexDevice, b: { start: ["sh"] } };
  const run = options => sessions.dispatch("member", agents, { action: "run", agent: "a", input: "hi", request: randomUUID(), ...options });
  for (const options of [{ model: "--help" }, { model: "sonnet" }, { model: "constructor" },
    { model: "alpha", effort: "max" }, { effort: "high" }, { agent: "b", model: "alpha" },
    { baseBranch: "../main" }, { title: "a\nb" }]) assert.throws(() => run(options));
  assert.equal(created, 0);
  const request = randomUUID();
  const launch = { model: "alpha", effort: "high", title: "Example", request };
  const { id } = run(launch);
  assert.equal(run(launch).id, id);
  assert.throws(() => run({ ...launch, effort: "low" }), /conflict/);
  const row = sessions.dispatch("member", agents, { action: "get", id });
  assert.deepEqual([row.title, row.model, row.effort], ["Example", "alpha", "high"]);
  await sessions.drain();
  assert.equal(created, 1);
});

test("model and effort reach fresh and resumed CLI calls independently of permissions", async () => {
  let args;
  const id = randomUUID();
  const machine = { async put(){}, async run({argv}) {
    args = argv.slice(5);
    return {exit:0, output:id+"\nok"};
  } };
  for (const resume of [false,true]) {
    for (const trustedDevelopment of [false,true]) {
      await execute(machine, {...codexDevice, signIn:"codex-member", trustedDevelopment, model:"alpha", effort:"high"}, "task", resume);
      assert.deepEqual(args.slice(-5), ["--model","alpha","-c",'model_reasoning_effort="high"',"-"]);
      assert.equal(args.includes("danger-full-access"),trustedDevelopment);
      assert.equal(args.includes("resume"),resume);
    }
    const claude = nativeProfile({signIn:"claude-member",secret:"EXAMPLE"},"member",new Map());
    await execute(machine, {...claude, model:"sonnet",effort:"medium"}, "task",resume,undefined,true,id);
    assert.deepEqual(args.slice(-5),["claude",id,"sonnet","","medium"]);
    const google = nativeProfile({signIn:"gemini-member"},"member",new Map());
    assert.equal(validSelection(models, google, "gemini-test", "high"), false);
    await execute(machine, {...google, model:"gemini-test"}, "task",resume,undefined,true,id);
    assert.deepEqual(args.slice(-3),["agy",id,"gemini-test"]);
  }
});
