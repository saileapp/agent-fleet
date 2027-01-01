import test from "node:test";
import { runInNewContext } from "node:vm";
import { nativeProfile, nativeRunner } from "../src/native-profile.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { withMemberLogin } from "../src/member-login.ts";
import { Sessions } from "../src/sessions.ts";

const auth = "/var/tmp/fleet/home/.codex/auth.json";
const login = (refresh, id = "alice") => Buffer.from(JSON.stringify({
  auth_mode: "chatgpt", tokens: { access_token: "synthetic", refresh_token: refresh, account_id: id },
}));

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const key = randomBytes(32);
  const machines = [];
  const provider = {
    name: "fixture", profiles: true,
    async create(lease) {
      const m = {
        id: lease.ticket, volume: lease.profileVolume, expires: lease.expires,
        async put(path, bytes) { if (path === auth) m.auth = bytes; },
        async get(path) {
          if (path === auth) return m.auth;
          assert.equal(m.auth, undefined);
          return Buffer.from("checkpoint");
        },
        async run({argv}) {
          if (argv[3] === "account") {
            if (argv[2].includes("rm -f")) delete m.auth;
            if (argv[2].includes("echo yes") && m.auth) return { exit: 0, output: "yes" };
          }
          if (argv[3] === "task") {
            if (lease.profileVolume) {
              m.argv = argv;
              return {exit:0,output: "12345678-1234-1234-1234-123456789012\nanswer"};
            }
            m.initial = m.auth;
            await provider.gate;
            m.auth = login("rotated-" + m.id);
          }
          return {exit:0, output:""};
        },
      };
      machines.push(m);
      return m;
    },
    async destroy() {},
  };
  const sessions = new Sessions(db, provider, Date.now, key);
  return { db, key, provider, sessions, machines };
}

test("member login follows a member across fresh machines, serializes refresh and stays outside checkpoints", async t => {
  const {db, sessions, machines, provider} = fixture(t);
  const programs = {agent:{signIn:"codex-member",start:["codex"]}};
  const run = owner => sessions.dispatch(owner, programs, {action:"run",request:randomUUID(),agent:"agent",input:"test"});
  const gate = Promise.withResolvers();
  provider.gate = gate.promise;
  const first = run("a");
  const second = run("a");
  run("b");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(machines.length, 2);
  gate.resolve();
  await sessions.drain();
  assert.equal(machines.length, 3);
  for (const {id} of [first,second]) {
    assert.equal(sessions.dispatch("a", programs, {action:"get",id}).status,"ready");
    assert.throws(() => sessions.dispatch("a", programs, {action:"export",id}), /cannot be downloaded/);
  }
  assert.equal(machines[1].initial, undefined);
  assert.deepEqual(machines[2].initial, login("rotated-" + machines[0].id));
  for (const m of machines) assert.equal(m.auth, undefined);
  const rows = db.prepare("SELECT encrypted FROM codex_logins").all();
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(Buffer.from(row.encrypted).includes("rotated-"),false);
});

test("member login rejects alternate credentials and loses no login during failed setup", async t => {
  const {db,key,provider} = fixture(t);
  const m = await provider.create({ticket:"1"});
  const turn = fn => withMemberLogin(db,key,"alice",m,fn);
  await assert.rejects(turn(async () => {m.auth = Buffer.from('{"OPENAI_API_KEY":"synthetic"}');}),/ChatGPT/);
  assert.equal(m.auth,undefined);
  await turn(async () => {m.auth = login("old");});
  const put = m.put;
  m.put = async () => {throw Error("offline");};
  await assert.rejects(turn(async () => {}),/offline/);
  m.put = put;
  await assert.rejects(turn(async () => {
    assert.deepEqual(m.auth, login("old"));
    m.auth = login("other","bob");
  }),/account changed/);
  assert.equal(m.auth,undefined);
  assert.equal(db.prepare("SELECT * FROM codex_logins").get(),undefined);
});

test("native profile assigns disks only to a single provider and member", () => {
  const known = new Map();
  const p = {signIn:"claude-member",volume:"vol_fixture"};
  assert.equal(nativeProfile(p,"a",known).start[0],"claude");
  assert.throws(()=>nativeProfile(p,"b",known),/already assigned/);
  const g = {...p,signIn:"gemini-member",model:"gemini-test"};
  assert.throws(()=>nativeProfile(g,"a",known),/already assigned/);
  assert.throws(()=>nativeProfile({...g,volume:"other"},"a",known),/dedicated/);
  assert.throws(()=>nativeProfile({...g,volume:"vol_another",model:"other"},"a",known),/model/);
});

test("native profile keeps exclusive storage until sleep and resumes only the matching conversation", async t => {
  const {sessions,machines} = fixture(t);
  const agent = nativeProfile({signIn:"gemini-member",model:"gemini-test",volume:"vol_fixture"},"a",new Map());
  const dispatch = data => sessions.dispatch("a",{agent},data);
  const start = id => dispatch({action:"run",agent:"agent",input:"test",request:randomUUID(),id,volume:"vol_malicious"});
  const {id} = start();
  assert.throws(()=>start(),/Sleep/);
  await sessions.drain();
  assert.equal(dispatch({action:"get",id}).status, "ready");
  assert.throws(()=>start(),/Sleep/);
  assert.deepEqual(dispatch({action:"list"}).deviceLogin,[]);
  assert.deepEqual(dispatch({action:"list"}).nativeLogin,["agent"]);
  assert.equal(JSON.stringify(dispatch({action:"list"})).includes("vol_fixture"),false);
  assert.equal(machines[0].volume, "vol_fixture");
  assert.deepEqual(machines[0].argv.slice(-3),["agy","","gemini-test"]);
  dispatch({action:"sleep",id});
  await sessions.drain();
  assert.throws(()=>sessions.dispatch("b",{agent},{action:"run",agent:"agent",request:randomUUID(),input:"test"}),/already assigned/);
  start(id);
  await sessions.drain();
  assert.deepEqual(machines[1].argv.slice(-3),["agy","12345678-1234-1234-1234-123456789012","gemini-test"]);
  assert.equal(dispatch({action:"get",id}).tasks[1].output.trim(),"answer");
});

test("native runner uses explicit IDs for both CLIs and never emits account or diagnostic JSON", () => {
  const id = randomUUID();
  for (const cli of ["claude","agy"]) {
    const lines = [];
    const calls = [];
    const spawnSync = (command,args,options) => {
      assert.equal(command, cli);
      calls.push({args,options});
      const data = args[0] === "auth"
        ? {loggedIn:true,authMethod:"claude.ai",apiProvider:"firstParty",email:"private"}
        : cli === "claude" ? {session_id:id,result:"response"} : {conversation_id:id,response:"response"};
      return {status:0,stdout:JSON.stringify(data),stderr:"private"};
    };
    runInNewContext(nativeRunner,{
      require: () => ({readFileSync:()=>"--user-input",spawnSync}), Buffer,
      process:{argv:["node",cli,id,"gemini-test"],env:{},getuid:()=>1000,exit:()=>assert.fail("unexpected exit")},
      console:{log:line=>lines.push(line)},
    });
    const {args,options} = calls.at(-1);
    assert.ok(args.includes(id));
    assert.ok(args.includes(cli==="claude"?"--resume":"--conversation"));
    assert.ok(!args.includes("--continue"));
    if (cli==="claude") assert.equal(options.input,"--user-input");
    else assert.ok(args.includes("--print=--user-input"));
    assert.deepEqual(lines,[id,"response"]);
  }
});
