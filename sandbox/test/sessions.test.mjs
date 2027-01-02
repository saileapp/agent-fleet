import { sandboxTool } from "../src/mcp.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { PendingCreate } from "../src/provider.ts";
import { Sessions, sandboxLimits } from "../src/sessions.ts";
import { server } from "../src/server.ts";

const programs = { example: { start: ["first"], resume: ["resume"] } };

function setup(t, checkpointKey, limits) {
  let time = 1_000_000;
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const boxes = new Map();
  const calls = [];
  const provider = {
    name: "fixture",
    async create(lease) {
      const id = lease.ticket;
      let input = "", files = "";
      const machine = {
        id, expires: lease.expires,
        async put(path, data) {
          if (path.startsWith("/tmp/restore-")) files = Buffer.from(data).toString();
          else input = Buffer.from(data).toString();
        },
        async run({ argv }) {
          if (argv[0] === "tail" && provider.tail) return provider.tail(argv);
          if (argv[3] === "setup") return { exit: provider.failSetup ? 1 : 0, output: "" };
          if (argv[0] === "sh") {
            if (provider.wait) await provider.wait;
            calls.push([id,argv[5],input]);
            if (input === "disconnect") throw new Error("untrusted provider error");
            files += input;
          }
          return { exit: 0, output: files };
        },
        async get() {
          if (provider.beforeSave) await provider.beforeSave();
          if (provider.failSave) throw new Error("offline");
          return Buffer.from(files);
        },
      };
      boxes.set(id, machine);
      return machine;
    },
    async attach(lease) {
      if (provider.failAttach) throw new Error("connection unavailable");
      return boxes.get(lease.id) ?? null;
    },
    async destroy(lease) {
      if (provider.failDelete) throw new Error("retry");
      boxes.delete(lease.ticket);
    },
  };
  const open = () => new Sessions(db, provider, () => time, checkpointKey, false, undefined, undefined, limits);
  let sessions = open();
  const send = (body, owner = "A") => sessions.dispatch(owner, programs, body);
  const run = (input, id, request = randomUUID()) => send({ action: "run", input, id, agent: "example", request }).id;
  const get = id => send({ action: "get", id });
  const tick = async (mins = 0) => {
    time += mins * 60_000;
    sessions.sweep();
    await sessions.drain();
  };
  return { provider, get sessions() { return sessions; }, send, get, calls, boxes, run, tick, db,
    restart() { sessions = open(); }, drain: () => sessions.drain() };
}

test("reuse per session, persist across restart, sleep, restore and archive", async t => {
  const f = setup(t);
  const request = randomUUID();
  const id = f.run("one", undefined, request);
  assert.equal(f.run("one", undefined, request), id);
  assert.throws(() => f.run("conflict", undefined, request));
  assert.throws(() => f.run("two", id), /busy/);
  await f.drain();
  f.restart();
  f.run("two", id);
  await f.drain();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0][0], f.calls[1][0]);
  assert.equal(f.calls[1][1], "resume");
  await f.tick(14);
  assert.equal(f.boxes.size, 1);
  await f.tick(1);
  assert.equal(f.boxes.size, 0);
  assert.equal(f.get(id).status, "sleeping");
  f.run("three", id);
  await f.drain();
  assert.notEqual(f.calls[2][0], f.calls[0][0]);
  assert.equal(f.get(id).tasks[2].output, "onetwothree");
  f.send({ action: "archive", id });
  await f.drain();
  assert.equal(f.boxes.size, 0);
  assert.throws(() => f.run("blocked", id));
  assert.equal(Buffer.from(f.send({ action: "export", id })).toString(), "onetwothree");
  f.send({ action: "restore", id });
  assert.equal(f.get(id).status, "sleeping");
});

test("capacity and member isolation cover archive, export and task requests", async t => {
  const f = setup(t);
  const id = f.run("a");
  f.run("b");
  assert.throws(() => f.run("c"), /capacity/);
  await f.drain();
  assert.equal(f.boxes.size, 2);
  for (const action of ["get","export","archive","run"]) {
    assert.throws(() => f.send({ action,id,request: randomUUID(),input:"probe" }, "B"));
  }
  assert.deepEqual(f.send({action:"list"}, "B").sessions, []);
});

test("configured limits count reserved machines per member and across the broker", async t => {
  const f = setup(t, undefined, sandboxLimits("12", "20"));
  const start = owner => f.send({ action: "run", request: randomUUID(), agent: "example", input: "check" }, owner).id;
  const first = start("A");
  for (let i = 1; i < 12; i++) start("A");
  assert.throws(() => start("A"), /capacity/);
  for (let i = 0; i < 8; i++) start("B");
  assert.throws(() => start("C"), /capacity/);
  await f.drain();
  assert.equal(f.boxes.size, 20);
  f.run("reuse", first);
  await f.drain();
  f.send({ action: "sleep", id: first });
  await f.drain();
  start("C");
  await f.drain();
  assert.equal(f.boxes.size, 20);
});

test("reject invalid broker limits", () => {
  assert.deepEqual(sandboxLimits(), { member: 2, total: 4 });
  for (const bad of ["", "0", "-1", "1.5", "12x", "1e2", "9007199254740992"]) {
    assert.throws(() => sandboxLimits(bad, "10"), /Invalid sandbox limits/);
    assert.throws(() => sandboxLimits("1", bad), /Invalid sandbox limits/);
  }
  assert.throws(() => sandboxLimits("5", "4"));
  assert.throws(() => sandboxLimits("101", "200"));
});

test("commands overlap but checkpoint transfers queue and recover after errors", async t => {
  const f = setup(t);
  const gate = Promise.withResolvers();
  let saves = 0;
  f.provider.beforeSave = async () => {
    if (++saves === 1) {
      await gate.promise;
      throw Error("first save failed");
    }
  };
  const a = f.run("a");
  const b = f.run("b");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 2);
  assert.equal(saves, 1);
  gate.resolve();
  await f.drain();
  assert.equal(saves, 2);
  assert.equal(f.get(a).status, "save_failed");
  assert.equal(f.get(b).status, "ready");
});

test("a failed checkpoint cannot replace the last good version or trigger idle release", async t => {
  const f = setup(t);
  const id = f.run("ok");
  await f.drain();
  f.provider.failSave = true;
  f.run("more", id);
  await f.drain();
  await f.tick(16);
  assert.equal(f.get(id).status, "save_failed");
  assert.equal(f.boxes.size, 1);
  assert.equal(Buffer.from(f.send({action:"export",id})).toString(),"ok");
  f.provider.failSave = false;
  f.send({action:"retry-save",id});
  await f.drain();
  assert.equal(f.get(id).version, 2);
  assert.equal(f.calls.length, 2);
});

test("delete failures survive a restart and preserve archive intent", async t => {
  const f = setup(t);
  const id = f.run("once");
  await f.drain();
  f.provider.failDelete = true;
  f.send({ action:"archive", id });
  await f.drain();
  assert.equal(f.get(id).status, "cleanup_pending");
  f.restart();
  f.provider.failDelete = false;
  await f.tick();
  assert.equal(f.get(id).status, "archived");
  assert.equal(f.boxes.size, 0);
});

test("missing compute restores state, ambiguous execution never replays", async t => {
  const f = setup(t);
  const id = f.run("before");
  await f.drain();
  f.boxes.clear();
  f.run("after", id);
  await f.drain();
  assert.equal(f.get(id).tasks.at(-1).output, "beforeafter");
  f.run("disconnect", id);
  await f.drain();
  f.restart();
  assert.equal(f.get(id).status, "interrupted");
  assert.throws(() => f.run("another",id));
  assert.equal(f.calls.length, 3);
  f.send({action:"discard",id});
  await f.drain();
  assert.equal(f.get(id).version, 2);
});

test("discarding a failed first save does not resume missing CLI state", async t => {
  const f = setup(t);
  f.provider.failSave = true;
  const id = f.run("first task");
  await f.drain();
  assert.equal(f.get(id).status, "save_failed");
  f.send({ action: "discard", id });
  await f.drain();
  f.provider.failSave = false;
  f.run("second task", id);
  await f.drain();
  assert.equal(f.calls.at(-1)[1], "first");
  assert.equal(f.get(id).version, 1);
});

test("unconfirmed startup frees the session but keeps reconciling the original ticket", async t => {
  const f = setup(t, undefined, sandboxLimits("2", "2"));
  const id = f.run("initial");
  await f.drain();
  f.send({ action: "sleep", id });
  await f.drain();
  const { create, destroy } = f.provider;
  let missing;
  f.provider.create = async lease => {
    missing = lease.ticket;
    await create(lease);
    throw Object.assign(Error("private detail"), { statusCode: 503 });
  };
  f.provider.destroy = async () => { throw new PendingCreate("not visible"); };
  f.run("missed", id);
  await f.drain();
  const task = f.get(id).tasks.at(-1);
  assert.equal(task.exit, 1);
  assert.match(task.output, /creation failed .*503/);
  assert.doesNotMatch(task.output, /private detail/);
  assert.equal(f.calls.length, 1);
  // Simulate recovery from a broker version with no startup diagnostics.
  f.db.prepare("UPDATE tasks SET output=NULL,exit=NULL WHERE request=?").run(task.request);
  f.restart();
  await f.tick();
  assert.equal(f.get(id).status, "sleeping");
  assert.equal(f.get(id).version, 1);
  assert.match(f.get(id).tasks.at(-1).output, /task did not start/);
  assert.equal(f.get(id).tasks.at(-1).input, "missed");
  f.restart();
  f.provider.create = create;
  f.run("retry", id);
  await f.drain();
  assert.equal(f.get(id).version, 2);
  assert.equal(f.get(id).tasks.at(-1).output, "initialretry");
  assert.throws(() => f.run("no spare slot"), /capacity/);
  await f.tick();
  assert.equal(f.boxes.size, 2);
  f.provider.destroy = destroy;
  await f.tick();
  assert.equal(f.boxes.has(missing), false);
  assert.equal(f.boxes.size, 1);
  assert.equal(f.get(id).status, "ready");
  f.run("spare slot");
  await f.drain();
  assert.equal(f.boxes.size, 2);
});

test("no speculative replacement after transient lookup failure", async t => {
  const f = setup(t);
  const id = f.run("once");
  await f.drain();
  f.provider.failAttach = true;
  f.run("never",id);
  await f.drain();
  assert.equal(f.calls.length,1);
  assert.equal(f.get(id).status,"cleanup_pending");
  await f.tick();
  assert.equal(f.boxes.size,0);
});

test("broker grants are bound to both authenticated identifiers", async t => {
  const f = setup(t);
  const api = server(f.sessions, [{tenant:"t", member:"m", programs}]);
  api.listen(0,"127.0.0.1");
  await once(api,"listening");
  t.after(() => api.close());
  const send = (tenant, data = {action:"list",tenant:"t"}) => fetch("http://127.0.0.1:" + api.address().port + "/dispatch", {
    method:"POST", headers:{"x-fleet-tenant":tenant,"x-fleet-member":"m"},
    body:JSON.stringify(data),
  });
  assert.equal((await send("forged")).status,403);
  assert.deepEqual(await (await send("t")).json(), {
    agents:["example"], sessions:[], models:{},
    profiles:{example:{engine:"command",development:false,preview:false}},
  });
  const { id } = await (await send("t", {
    action: "run", agent: "example", input: "checkpoint", request: randomUUID(),
  })).json();
  await f.drain();
  for (let i = 0; i < 2; i++) {
    const download = await send("t", { action: "export", id });
    assert.equal(download.headers.get("content-type"), "application/gzip");
    assert.equal(await download.text(), "checkpoint");
  }
});

test("only the owner can request a live tail and late samples never overwrite the result", async t => {
  const f = setup(t);
  const gate = Promise.withResolvers();
  let reads = 0;
  f.provider.wait = gate.promise;
  f.provider.tail = argv => {
    assert.deepEqual(argv.slice(0, 3), ["tail", "-c", "32768"]);
    reads++;
    return { exit: 0, output: "progress" };
  };
  const id = f.run("done");
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => f.send({ action: "get", id }, "B"));
  assert.equal(reads, 0);
  assert.equal(f.get(id).tasks[0].exit, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.get(id).tasks[0].output, "progress");
  assert.equal(reads, 1);
  gate.resolve();
  await f.drain();
  assert.equal(f.get(id).tasks[0].output, "done");
});

test("device profiles require a key and protect checkpoints even after a profile change", async t => {
  const profiles = { example: { ...programs.example, signIn: "codex-device" } };
  const task = { action: "run", agent: "example", input: "synthetic-private-home", request: randomUUID() };
  const missing = setup(t);
  assert.throws(() => missing.sessions.dispatch("A", profiles, task), /key unavailable/);
  assert.equal(missing.boxes.size, 0);
  const f = setup(t, Buffer.alloc(32, 9));
  const send = data => f.sessions.dispatch("A", profiles, data);
  const { id } = send(task);
  await f.drain();
  assert.deepEqual(send({action:"list"}).deviceLogin, ["example"]);
  assert.equal(f.get(id).privateCheckpoint, true);
  const blob = f.db.prepare("SELECT archive FROM checkpoints WHERE session=?").get(id).archive;
  assert.equal(Buffer.from(blob).includes(Buffer.from(task.input)), false);
  assert.throws(() => f.send({action:"export",id}), /cannot be downloaded/);
  assert.throws(() => f.run("ordinary", id), /Profile changed/);
  send({ action: "sleep", id });
  await f.drain();
  f.restart();
  send({ ...task, id, request: randomUUID(), input: "again" });
  await f.drain();
  assert.equal(f.get(id).tasks.at(-1).output, task.input + "again");
  assert.equal(f.calls.at(-1)[1], "resume");
  send({ action: "archive", id });
  await f.drain();
  assert.throws(() => send({action:"export",id}), /cannot be downloaded/);
});

test("a machine that fails setup never receives a private checkpoint", async t => {
  const f = setup(t, Buffer.alloc(32, 7));
  const profiles = { example: { ...programs.example, signIn: "codex-device" } };
  const run = id => f.sessions.dispatch("A", profiles, {
    action: "run", agent: "example", input: "test", request: randomUUID(), id,
  });
  const { id } = run();
  await f.drain();
  f.send({ action: "sleep", id });
  await f.drain();
  f.provider.failSetup = true;
  const create = f.provider.create;
  let uploaded = false;
  f.provider.create = async lease => {
    assert.equal(lease.unprivileged, true);
    const machine = await create(lease);
    machine.put = async () => { uploaded = true; };
    return machine;
  };
  run(id);
  await f.drain();
  assert.equal(uploaded, false);
  assert.equal(f.get(id).version, 1);
  assert.equal(f.get(id).status, "cleanup_pending");
  await f.tick(1);
  assert.equal(f.boxes.size, 0);
});

test("Compose requires explicit owner confirmation and leaves the agent resume state intact", async t => {
  const f = setup(t, Buffer.alloc(32, 7));
  const profiles = { example: { ...programs.example, signIn: "codex-device" } };
  const send = data => f.sessions.dispatch("A", profiles, data);
  const { id } = send({ action:"run", agent:"example", request: randomUUID(), input:"docker compose down" });
  await f.drain();
  assert.equal(f.calls[0][1], "first");
  const up = {action:"compose-up", id, request:randomUUID(), confirm:true};
  assert.throws(() => send(up));
  f.provider.compose = true;
  assert.throws(() => send({...up, confirm:false}));
  assert.throws(() => f.sessions.dispatch("B", profiles, up));
  send(up);
  await f.drain();
  assert.deepEqual(f.calls[1].slice(1), ["docker", ""]);
  assert.equal(f.get(id).tasks.at(-1).input, "docker compose up -d --wait");
  send({action:"run", id, request:randomUUID(), input:"next"});
  await f.drain();
  assert.equal(f.calls[2][1], "resume");
});

test("history pages stay scoped and stable when new tasks arrive with the same timestamp", async t => {
  const f = setup(t);
  const id = f.run("1");
  await f.drain();
  for (let i = 2; i <= 41; ++i) {
    f.run(String(i),id);
    await f.drain();
  }
  const latest = f.get(id);
  assert.equal(latest.tasks.length,20);
  assert.equal(latest.more,true);
  f.run("42",id);
  await f.drain();
  const before = latest.tasks[0].request;
  const middle = f.send({action:"get",id,before});
  const oldest = f.send({action:"get",id,before:middle.tasks[0].request});
  assert.equal(oldest.more,false);
  assert.deepEqual([...oldest.tasks,...middle.tasks,...latest.tasks].map(x=>x.input),
    Array.from({length:41},(_,i)=>String(i+1)));
  const other = f.run("other");
  await f.drain();
  assert.throws(()=>f.send({action:"get",id:other,before}),/Invalid history cursor/);
  assert.throws(()=>f.send({action:"get",id,before},"other"),/Session unavailable/);
});

test("MCP and console share owned AI sessions without waking idle machines", async t => {
  const f = setup(t, Buffer.alloc(32, 2));
  const profiles = { ...programs, primary: { start: ["first"], signIn: "codex-member" },
    alt: { start: ["first"], signIn: "codex-member", loginSlot: "alt" } };
  const call = (tool, args, owner = "A", kinds = ["codex"]) =>
    sandboxTool(f.sessions, owner, profiles, { tool, args, kinds });
  assert.throws(() => call("create_session", { kind: "shell" }));
  assert.throws(() => call("create_session", { kind: "codex", dir: "org/other" }));
  assert.throws(() => call("create_session", { kind: "codex" }, "A", []));
  const { name } = call("create_session", { kind: "codex", title: "Draft" });
  assert.equal(f.get(name).agent, "primary");
  assert.equal(f.get(name).tasks.length, 0);
  assert.deepEqual(call("list_my_sessions").sessions.map(s => s.name), [name]);
  assert.equal(call("resume_session", { name }).readyForPrompt, true);
  assert.equal(f.boxes.size, 0);
  assert.throws(() => call("get_session_output", { name }, "B"));
  assert.throws(() => call("send_to_session", { name, prompt: "no" }, "B"));
  assert.throws(() => call("get_session_status", { name }, "A", []));
  assert.throws(() => call("export", { name }));
  const pending = Promise.withResolvers();
  f.provider.wait = pending.promise;
  call("send_to_session", { name, prompt: "work" });
  assert.throws(() => call("archive_session", { name }));
  assert.equal(call("stop_session", { name }).sleepAfterTurn, true);
  pending.resolve();
  await f.drain();
  assert.equal(f.get(name).status, "sleeping");
  assert.equal(f.get(name).version, 1);
  const { output, cursor } = call("get_session_output", { name });
  assert.match(output, /work/);
  assert.equal(call("get_session_output", { name, since: cursor }).output, "");
  assert.equal(f.boxes.size, 0);
  call("send_to_session", { name, prompt: "follow up" });
  await f.drain();
  assert.equal(f.get(name).version, 2);
  assert.throws(() => call("archive_session", { name }));
  call("stop_session", { name });
  await f.drain();
  call("archive_session", { name });
  await f.drain();
  assert.equal(f.get(name).status, "archived");
  assert.equal(call("list_my_sessions").sessions.length, 0);
  assert.equal(f.boxes.size, 0);
});

test("the private MCP route requires the grant and excludes previously configured shell sessions", async t => {
  const f = setup(t, Buffer.alloc(32, 3));
  const owner = JSON.stringify(["t","m"]);
  const { id } = f.sessions.dispatch(owner, programs, { action: "run", agent: "example",
    input: "private", request: randomUUID() });
  await f.drain();
  const renamed = { example: { start: ["first"], signIn: "codex-member" } };
  const api = server(f.sessions, [{ tenant: "t", member: "m", programs: renamed }]);
  api.listen(0,"127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const post = (member, tool, args) => fetch("http://127.0.0.1:" + api.address().port + "/mcp", {
    method: "POST", headers: { "x-fleet-tenant":"t","x-fleet-member":member },
    body: JSON.stringify({ tool, args, kinds: ["codex"], member: "m" }),
  });
  assert.equal((await post("forged","list_my_sessions")).status, 403);
  assert.equal((await post("m","get_session_output",{name:id})).status, 409);
  assert.equal((await (await post("m","list_my_sessions")).json()).sessions.length, 0);
  const created = await (await post("m","create_session",{ kind:"codex",initial_prompt:"hello" })).json();
  await f.drain();
  assert.equal(f.sessions.dispatch(owner,renamed,{action:"get",id:created.name}).tasks[0].input,"hello");
});

test("Assistant chats use personal grants, survive sleep and reject privileged profiles", async t => {
  const f = setup(t, Buffer.alloc(32, 3));
  const profiles = {
    personal: { start:["first"], resume:["resume"], signIn:"codex-member" },
    claude: { start:["claude"], signIn:"claude-member" },
    google: { start:["agy"], signIn:"gemini-member" },
    dev: { start:["first"], signIn:"codex-member", trustedDevelopment:true },
    project: { start:["first"], signIn:"codex-member", repository:{name:"org/project",installation:1} },
    shell: { start:["sh"] },
  };
  const send = body => f.sessions.dispatch("A",profiles,body);
  const list = send({action:"list"});
  assert.deepEqual(Object.keys(list.profiles).filter(k => list.profiles[k].assistant),["personal","claude","google"]);
  assert.equal(f.boxes.size,0);
  const first = {action:"run",agent:"personal",assistant:true,request:randomUUID(),input:"Help me plan"};
  for (const agent of ["dev","project","shell","unknown"])
    assert.throws(() => send({...first,agent}),/personal assistant/);
  assert.throws(() => send({...first,peers:true}));
  const {id} = send(first);
  assert.equal(send(first).id,id);
  assert.throws(() => send({...first,assistant:undefined}),/conflict/);
  await f.drain();
  assert.equal(f.get(id).origin,"assistant");
  assert.equal(f.get(id).tasks[0].input,first.input);
  assert.match(f.get(id).tasks[0].output,/Fleet Assistant/);
  assert.throws(() => f.send({action:"get", id},"B"));
  assert.throws(() => send({action:"compose-up",id,confirm:true}));
  send({action:"sleep",id});
  await f.drain();
  f.restart();
  assert.equal(send({action:"list"}).sessions[0].origin,"assistant");
  assert.equal(f.boxes.size,0);
  send({action:"run",id,input:"And then?",request:randomUUID()});
  await f.drain();
  assert.equal(f.get(id).tasks.length,2);
  assert.match(f.get(id).tasks[1].output,/And then/);
});
