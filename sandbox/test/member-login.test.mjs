import { googleLogins, tokenFile } from "../src/google-login.ts";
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
    name: "fixture", projectSecrets: true,
    async create(lease) {
      const m = {
        id: lease.ticket, secret: lease.claudeSecret, expires: lease.expires,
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
            if (lease.claudeSecret) {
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

test("native profiles reject disk settings and prevent reuse of another member's secret", () => {
  const known = new Map();
  const p = {signIn:"claude-member",secret:"PERSONAL_CLAUDE"};
  assert.equal(nativeProfile(p,"a",known).start[0],"claude");
  assert.throws(()=>nativeProfile(p,"b",known),/already assigned/);
  assert.throws(()=>nativeProfile({...p,volume:"vol_fixture"},"a",known),/obsolete/);
  assert.throws(()=>nativeProfile({...p,signIn:"gemini-member"},"a",known),/Invalid/);
  assert.throws(()=>nativeProfile({...p,secret:"bad value"},"a",known),/secret name/);
});

test("native Claude sessions run concurrently, isolated from each other, with only a secret reference", async t => {
  const {sessions,machines} = fixture(t);
  const agent = nativeProfile({signIn:"claude-member",secret:"MY_CLAUDE"},"a",new Map());
  const dispatch = data => sessions.dispatch("a",{agent},data);
  const start = id => dispatch({action:"run",agent:"agent",input:"test",request:randomUUID(),id,secret:"MALICIOUS"});
  const {id} = start();
  const other = start();
  await sessions.drain();
  assert.equal(dispatch({action:"get",id}).status,"ready");
  assert.equal(dispatch({action:"get",id:other.id}).status,"ready");
  assert.equal(machines.length,2);
  assert.equal(machines[0].secret,"MY_CLAUDE");
  assert.equal(machines[1].secret,"MY_CLAUDE");
  assert.equal(JSON.stringify(dispatch({action:"list"})).includes("MY_CLAUDE"),false);
  assert.deepEqual(machines[0].argv.slice(-3),["claude","",""]);
  dispatch({action:"sleep",id});
  await sessions.drain();
  assert.throws(()=>sessions.dispatch("b",{agent},{action:"run",agent:"agent",request:randomUUID(),input:"test"}),/already assigned/);
  start(id);
  await sessions.drain();
  assert.deepEqual(machines[2].argv.slice(-3),["claude","12345678-1234-1234-1234-123456789012",""]);
  assert.equal(dispatch({action:"get",id}).tasks[1].output.trim(),"answer");
});

test("separate Codex sign-ins can overlap without copying the primary credential", async t => {
  const {sessions,provider,machines,db} = fixture(t);
  const agent = {signIn:"codex-member",start:["codex"]};
  const gate = Promise.withResolvers();
  provider.gate = gate.promise;
  for(const name of ["first","second"])
    sessions.dispatch("a",{first:agent,second:{...agent,loginSlot:"second"}},
      {action:"run",request:randomUUID(),agent:name,input:"test"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(machines.length,2);
  gate.resolve();
  await sessions.drain();
  assert.equal(db.prepare("SELECT * FROM codex_logins").all().length,2);
});

test("Google sessions share one login, retain the first rotation and reject a foreign account", async t => {
  const accounts = googleLogins(":memory:",randomBytes(32));
  t.after(()=>accounts.close());
  const token = (refresh,email="one@example.test") => Buffer.from(JSON.stringify({
    token:{refresh_token:refresh},auth_method:"consumer",id_token_email:email,
  }));
  const create = () => ({
    async put(path,bytes) {assert.equal(path,tokenFile);this.auth=bytes;},
    async get(path){assert.equal(path,tokenFile);return this.auth;},
    async run({argv}) {if(argv[2].includes("rm -f")) delete this.auth;return {exit:0,output:""};},
  });
  const a=create(), b=create();
  const id=accounts.connect("a","gemini-test",token("start"));
  const run=(machine,fn)=>accounts.run("a",id,machine,fn);
  await assert.rejects(accounts.run("b",id,b,async()=>{}),/changed/);
  await run(a,async model=>{
    assert.equal(model,"gemini-test");
    assert.deepEqual(a.auth,token("start"));
    await run(b,async()=>{
      assert.deepEqual(b.auth,token("start"));
      b.auth=token("new");
    });
    a.auth=token("late");
  });
  assert.equal(a.auth,undefined);
  assert.equal(b.auth,undefined);
  await assert.rejects(run(a,async()=>{
    assert.deepEqual(a.auth,token("new"));
    a.auth=token("bad","other@example.test");
  }),/verify/);
  assert.equal(a.auth,undefined);
  await run(a,async()=>{accounts.disconnect("a");a.auth=token("revoked");});
  assert.equal(accounts.connection("a"),undefined);
  accounts.connect("a","gemini-test",token("replacement"));
  await assert.rejects(run(a,async()=>{}),/changed/);
});

test("native runner uses explicit IDs for both CLIs and never emits account or diagnostic JSON", () => {
  const id = randomUUID();
  for (const cli of ["claude","agy"]) for (const development of [false,true]) {
    const lines = [];
    const calls = [];
    const spawnSync = (command,args,options) => {
      assert.equal(command, cli);
      calls.push({args,options});
      const data = args[0] === "auth"
        ? {loggedIn:true,authMethod:"oauth_token",apiProvider:"firstParty",email:"private"}
        : cli === "claude" ? {session_id:id,result:"response"} : {conversation_id:id,response:"response"};
      return {status:0,stdout:JSON.stringify(data),stderr:"private"};
    };
    let settings;
    runInNewContext(nativeRunner,{
      require: () => ({readFileSync:()=>"--user-input",spawnSync,
        writeFileSync:(_path,value,options)=>{assert.equal(options.flag,"wx");settings=JSON.parse(value);}}), Buffer,
      process:{argv:["node",cli,id,"gemini-test",development?"development":""],env:cli==="claude"?{CLAUDE_CODE_OAUTH_TOKEN:"fixture"}:{},getuid:()=>1000,exit:()=>assert.fail("unexpected exit")},
      console:{log:line=>lines.push(line)},
    });
    const {args,options} = calls.at(-1);
    assert.equal(args.includes("--allowedTools"), development && cli==="claude");
    assert.equal(args.includes("--mode=accept-edits"), development && cli==="agy");
    assert.equal(!!settings, development && cli==="agy");
    if (settings) assert.deepEqual(settings.permissions.allow,["command(*)"]);
    assert.ok(args.includes(id));
    assert.ok(args.includes(cli==="claude"?"--resume":"--conversation"));
    assert.ok(!args.includes("--continue"));
    if (cli==="claude") assert.equal(options.input,"--user-input");
    else assert.ok(args.includes("--print=--user-input"));
    assert.deepEqual(lines,[id,"response"]);
  }
});

test("a request cannot elevate an old session and revocation blocks a trusted checkpoint", async t => {
  const {sessions,machines,provider} = fixture(t);
  provider.attach = async lease => machines.find(m => m.id===lease.id);
  const p = {signIn:"claude-member",secret:"TEST_CLAUDE",start:["claude"]};
  const run = id => sessions.dispatch("a",{agent:p},{action:"run",agent:"agent",id,input:"test",
    request:randomUUID(),trustedDevelopment:true}).id;
  const old = run();
  await sessions.drain();
  assert.ok(!machines[0].argv.includes("development"));
  p.trustedDevelopment = true;
  run(old);
  await sessions.drain();
  assert.equal(sessions.dispatch("a",{agent:p},{action:"get",id:old}).version,2);
  assert.ok(!machines[0].argv.includes("development"));
  const fresh = run();
  await sessions.drain();
  assert.ok(machines.at(-1).argv.includes("development"));
  p.trustedDevelopment = false;
  assert.throws(() => run(fresh), /revoked/);
});
