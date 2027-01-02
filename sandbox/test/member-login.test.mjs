import { googleLogins, tokenFile } from "../src/google-login.ts";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { nativeProfile, nativeRunner } from "../src/native-profile.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { withMemberLogin } from "../src/member-login.ts";
import { sandboxTool } from "../src/mcp.ts";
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
  for (const cli of ["claude","agy"]) for (const mode of ["standard","development","shared"]) {
    const development = mode !== "standard";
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
    runInNewContext(nativeRunner(600),{
      require: () => ({readFileSync:()=>"--user-input",spawnSync,
        writeFileSync:(_path,value,options)=>{assert.equal(options.flag,"wx");settings=JSON.parse(value);}}), Buffer,
      process:{argv:["node",cli,id,"gemini-test",development?"development":"","",mode],env:cli==="claude" || mode==="shared"?{CLAUDE_CODE_OAUTH_TOKEN:"fixture"}:{},getuid:()=>1000,exit:()=>assert.fail("unexpected exit")},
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

function sharedFixture(t) {
  const db = new DatabaseSync(":memory:");
  const key = randomBytes(32);
  const google = googleLogins(":memory:", key);
  t.after(() => { db.close(); google.close(); });
  google.connect("a","gemini-example",Buffer.from(JSON.stringify({token:{refresh_token:"sample"}})));
  const repository = {name:"example/project", installation:1};
  const trusted = {trustedDevelopment:true,repository};
  const profiles = {
    claude: {...trusted,signIn:"claude-member",start:["claude"],secret:"TEST_CLAUDE"},
    codex: {...trusted,signIn:"codex-member",start:["codex"]},
    gemini: {...trusted,signIn:"gemini-member",start:["agy"]},
  };
  const calls = [], checkpoints = [], machines = new Map();
  const provider = {
    name:"fixture", projectSecrets:true,
    async create(lease) {
      const files = new Map();
      const m = {
        id:lease.ticket, expires:lease.expires,
        async put(path,value) { files.set(path,value); },
        async get(path) { return files.get(path) ?? Buffer.from("data"); },
        async run({argv,env}) {
          const [bin,,,action] = argv;
          if (action === "account" || action === "google") {
            if (argv[2].includes("rm -f")) files.delete(action === "account" ? auth : tokenFile);
            if (argv[2].includes("echo yes") && files.has(auth)) return {exit:0,output:"yes"};
          }
          if (action === "task") {
            calls.push({ input:files.get(argv[4]).toString(),env,argv,secret:lease.claudeSecret,
              codex:files.has(auth), google:files.has(tokenFile) });
            await provider.gate;
            if (argv[5] === "codex") files.set(auth,login("updated"));
            return {exit:0,output:randomUUID()+"\nanswer"};
          }
          if (bin === "tar") checkpoints.push([files.has(auth),files.has(tokenFile)]);
          return {exit:0,output:bin === "stat" ? "4" : ""};
        },
      };
      machines.set(m.id,m);
      return m;
    },
    async attach(lease) { return machines.get(lease.id); },
    async destroy(lease) { machines.delete(lease.id); },
  };
  const sessions = new Sessions(db,provider,Date.now,key,false,
    async () => ({token:"sample",revoke:async()=>{}}), google, {member:8,total:8});
  const send = body => sessions.dispatch("a",profiles,body);
  const run = (agent,options) => send({action:"run",request:randomUUID(),input:"review",agent,...options}).id;
  return {profiles,calls,checkpoints,sessions,send,run,provider};
}

test("trusted turns automatically offer the other two CLIs and remove member files before checkpointing", async t => {
  const {run,sessions,calls,checkpoints,send,profiles} = sharedFixture(t);
  const lead = run("claude");
  await sessions.drain();
  assert.equal(calls[0].codex,false);
  assert.equal(calls[0].google,false);
  run("codex");
  await sessions.drain();
  for (const agent of ["claude","codex","gemini"]) {
    const id = run(agent,agent === "claude" ? {id:lead} : {});
    await sessions.drain();
    assert.equal(send({action:"get",id}).status,"ready");
    const last = calls.at(-1);
    assert.ok(last.codex && last.google);
    assert.equal(last.secret,profiles.claude.secret);
    assert.equal(last.env.FLEET_GEMINI_MODEL,"gemini-example");
    assert.equal(last.env.CODEX_HOME,"/var/tmp/fleet/home/.codex");
    for (const [name,cmd] of Object.entries({claude:"claude -p",codex:"codex exec",gemini:"agy --"}))
      assert.equal(last.input.includes(cmd),name !== agent);
    if (agent !== "codex") assert.ok(last.argv.includes("shared"));
  }
  assert.deepEqual(checkpoints,Array(5).fill([false,false]));
  send({action:"sleep",id:lead});
  await sessions.drain();
  run("claude",{id:lead});
  await sessions.drain();
  assert.ok(calls.at(-1).codex && calls.at(-1).google);
  assert.throws(()=>run("claude",{id:lead,peers:"yes"}),/Invalid agent sharing/);
  profiles.codex.repository = {name:"example/other",installation:1};
  assert.throws(()=>run("claude",{id:lead}),/Matching trusted/);
  assert.equal(send({action:"list"}).profiles.claude.peers,undefined);
});

test("independent Codex, Claude and Gemini turns use the same saved login concurrently", async t => {
  const {run,sessions,calls,provider,checkpoints} = sharedFixture(t);
  const create = provider.create;
  provider.channels = true;
  let opened = 0, closed = 0;
  provider.create = async lease => {
    const machine = await create(lease);
    machine.channel = async () => ({
      async *output(signal) {
        yield String(4000 + ++opened) + "\n";
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, {once:true}));
      },
      async write() {},
      async close() { closed++; },
    });
    return machine;
  };
  run("codex");
  await sessions.drain();
  assert.equal(opened,0);
  const gate = Promise.withResolvers();
  provider.gate = gate.promise;
  try {
    for (const agent of ["claude","codex","gemini"]) run(agent);
    await new Promise(resolve => setImmediate(resolve));
    const turns = calls.slice(1);
    assert.equal(turns.length,3);
    assert.ok(turns.every(call => call.codex && call.google && call.secret));
    const endpoints = turns.map(call => call.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE);
    assert.equal(new Set(endpoints).size,3);
    assert.ok(endpoints.every(url => /^http:\/\/127\.0\.0\.1:400[123]\/refresh$/.test(url)));
  } finally {
    gate.resolve();
    await sessions.drain();
  }
  assert.equal(closed,3);
  assert.ok(checkpoints.every(files => files.every(present => !present)));
});

test("without private channels automatic sharing queues behind the primary login", async t => {
  const {run,sessions,calls,send,provider} = sharedFixture(t);
  const gate = Promise.withResolvers();
  provider.gate = gate.promise;
  const current = run("codex");
  run("gemini");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length,1);
  assert.equal(calls[0].codex,false);
  assert.equal(calls[0].google,true);
  gate.resolve();
  await sessions.drain();
  assert.equal(calls.length,2);
  assert.equal(calls[1].codex,true);
  assert.equal(send({action:"get",id:current}).peers,true);
});

test("MCP, schedules and queued tasks share the matching development logins", async t => {
  const {run,sessions,calls,profiles} = sharedFixture(t);
  run("codex");
  await sessions.drain();
  const mcp = (tool,args) => sandboxTool(sessions, "a", profiles,
    { tool, args, kinds: ["claude","codex","gemini"] });
  const draft = mcp("create_session", {kind:"claude",dir:"example/project"});
  assert.equal(draft.sharedAgents,true);
  mcp("send_to_session",{name:draft.name,prompt:"review"});
  await sessions.drain();
  for (const origin of ["schedule","queue"]) {
    sessions.dispatch("a",profiles,{action:"run",agent:"gemini",request:randomUUID(),input:"review"},false,{origin});
    await sessions.drain();
  }
  assert.equal(calls.length,4);
  for (const call of calls.slice(1)) assert.ok(call.codex && call.google && call.secret);
});

test("MCP cannot add a hidden helper or resume a shared turn with reduced grants", async t => {
  const {run,sessions,calls,profiles} = sharedFixture(t);
  const id = run("codex");
  await sessions.drain();
  const restricted = (tool,args) => sandboxTool(sessions,"a",profiles,
    {tool,args,kinds:["codex","claude"]});
  const draft = restricted("create_session",{kind:"claude",dir:"example/project"});
  assert.equal(draft.sharedAgents,false);
  restricted("send_to_session",{name:draft.name,prompt:"review"});
  await sessions.drain();
  assert.equal(calls.at(-1).google,false);
  assert.equal(calls.at(-1).codex,false);
  assert.throws(() => restricted("send_to_session",{name:id,prompt:"review"}),/Matching trusted/);
});

test("old machines keep their checkout until sleep and untrusted or alternate profiles stay isolated", async t => {
  const {run,sessions,calls,send,profiles} = sharedFixture(t);
  const secret = profiles.claude.secret;
  delete profiles.claude.secret;
  const id = run("codex");
  await sessions.drain();
  profiles.claude.secret = secret;
  run("codex",{id});
  await sessions.drain();
  assert.equal(calls.at(-1).google,false);
  send({action:"sleep",id});
  await sessions.drain();
  run("codex",{id});
  await sessions.drain();
  assert.ok(calls.at(-1).google && calls.at(-1).secret);
  profiles.alt = {...profiles.codex,loginSlot:"second"};
  profiles.isolated = {...profiles.claude,trustedDevelopment:false};
  for (const agent of ["alt","isolated"]) {
    const other = run(agent);
    await sessions.drain();
    assert.equal(send({action:"get",id:other}).peers,undefined);
    assert.equal(calls.at(-1).google,false);
  }
  profiles.codex.loginSlot = "second";
  assert.throws(()=>run("claude",{peers:true}),/Matching trusted/);
});

test("native failures keep diagnostics private and timeouts preserve only an existing transcript", () => {
  const id = randomUUID();
  for (const [result, hasFile, expected, code] of [
    [{error:{code:"ETIMEDOUT"}},true,/timed out after 1750 seconds/,124],
    [{error:{code:"ETIMEDOUT"}},false,/timed out/,124],
    [{error:{code:"ENOBUFS"}},true,/capture limit/,1],
    [{status:1},true,/exit 1/,1],
    [{signal:"SIGKILL"},true,/signal/,1],
  ]) {
    const lines = [];
    const spawnSync = (_,args,options) => {
      if (args[0] === "auth") return {status:0,stdout:JSON.stringify({
        loggedIn:true, authMethod:"oauth_token", apiProvider:"firstParty",
      })};
      assert.equal(options.timeout,1750000);
      assert.equal(args[args.indexOf("--session-id")+1],id);
      return {...result,stdout:"private",stderr:"private"};
    };
    const stop = new Error("exit");
    assert.throws(()=>runInNewContext(nativeRunner(1800), {
      require:()=>({readFileSync:()=>"input",randomUUID:()=>id,spawnSync,
        lstatSync:path=>({isFile:()=>path==="/home/.claude/projects/-var-tmp-fleet-work/"+id+".jsonl",size:hasFile?99:0})}),
      process:{cwd:()=>"/var/tmp/fleet/work",argv:["node","claude","","","development"],env:{HOME:"/home",CLAUDE_CODE_OAUTH_TOKEN:"fixture"},
        getuid:()=>1000,exit:status=>{assert.equal(status,code); throw stop;}},
      console:{log:line=>lines.push(line)},
    }),err=>err===stop);
    assert.match(lines.pop(),expected);
    assert.deepEqual(lines,hasFile && code===124?[id]:[]);
  }
});

test("first Claude timeout stays failed but the next turn resumes its exact ID after sleep", async t => {
  const {sessions,provider,machines} = fixture(t);
  const agent={signIn:"claude-member",secret:"TEST_CLAUDE",start:["claude"],trustedDevelopment:true};
  const conversation=randomUUID();
  const dispatch=data=>sessions.dispatch("a",{agent},data);
  const start=id=>dispatch({action:"run",agent:"agent",input:"test",request:randomUUID(),id,maxMinutes:30});
  const create=provider.create;
  provider.create=async lease=>{
    const m=await create(lease);
    const run=m.run;
    m.run=async opts=>{
      if (opts.argv[3]==="task" && machines.length===1) {
        assert.equal(opts.seconds,1800);
        return {exit:124,output:conversation+"\nCLI timed out"};
      }
      return run(opts);
    };
    return m;
  };
  const {id}=start();
  await sessions.drain();
  const [task]=dispatch({action:"get",id}).tasks;
  assert.equal(task.exit,124);
  assert.equal(task.output,"CLI timed out");
  dispatch({action:"sleep",id});
  await sessions.drain();
  start(id);
  await sessions.drain();
  assert.deepEqual(machines[1].argv.slice(-4),["claude",conversation,"","development"]);
});


test("a six hour development turn checkpoints, renews and warns without replaying", async t => {
  t.mock.timers.enable({apis:["Date","setInterval","setTimeout"],now:1000000});
  const {provider,sessions,send,run,calls,checkpoints}=sharedFixture(t);
  provider.renewable=true;
  let renewals=0, seconds=0, sample="A";
  const create=provider.create;
  const gate=Promise.withResolvers();
  provider.gate=gate.promise;
  provider.create=async lease=>{
    const m=await create(lease);
    const execute=m.run;
    m.renew=async duration=>{renewals++;return Date.now()+duration*1000;};
    m.run=async cmd=>{
      if (cmd.argv[3]==="progress") return {exit:0,output:sample};
      if (cmd.argv[3]==="task") seconds=cmd.seconds;
      return execute(cmd);
    };
    return m;
  };
  const id=run("claude");
  const read=()=>send({action:"get",id});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  await flush();
  assert.equal(seconds,21600);
  for(let i=1;i<360;i++) {
    t.mock.timers.tick(60000);
    await flush();
    if(i===17) {
      assert.equal(read().turn.quiet,true);
      sample="B";
    }
    if(i===18) assert.equal(read().turn.quiet,false);
    if(i===31) {
      assert.equal(read().status,"running");
      assert.equal(read().version,2);
      assert.ok(read().turn.lastSave);
      assert.throws(()=>run("claude",{id}),/busy/);
    }
  }
  assert.ok(renewals>=10);
  assert.equal(read().version,23);
  gate.resolve();
  await sessions.drain();
  assert.equal(read().status,"ready");
  assert.equal(read().version,24);
  assert.equal(read().turn,undefined);
  assert.equal(checkpoints.length,24);
  assert.equal(calls.length,1);
  t.mock.timers.tick(15*60000);
  sessions.sweep();
  await sessions.drain();
  assert.equal(read().status,"sleeping");
});

test("only the current task can be cancelled and the next one retains the limit", async t => {
  const {provider,sessions,send,run}=sharedFixture(t);
  for (const maxMinutes of [0,1,361,"60",6.2]) assert.throws(()=>run("claude",{maxMinutes}),/limit/);
  const create=provider.create;
  let attempts=0;
  provider.create=async lease=>{
    const m=await create(lease);
    const exec=m.run;
    m.run=async cmd=>{
      if(cmd.argv[3]==="task"){
        assert.equal(cmd.seconds,7200);
        if(++attempts===1) {
          await new Promise(resolve=>cmd.signal.addEventListener("abort",resolve,{once:true}));
          return {exit:130,output:"cancelled"};
        }
      }
      return exec(cmd);
    };
    return m;
  };
  const request=randomUUID();
  const id=run("claude",{maxMinutes:120,request});
  await new Promise(resolve=>setImmediate(resolve));
  const cancel={action:"cancel",id,request};
  assert.throws(()=>send({...cancel,request:randomUUID()}),/no longer active/);
  send(cancel);
  await sessions.drain();
  const first=send({action:"get",id});
  assert.equal(first.version,1);
  assert.equal(first.tasks[0].exit,130);
  assert.equal(first.maxMinutes,120);
  run("claude",{id});
  assert.throws(()=>send(cancel),/no longer active/);
  await sessions.drain();
  assert.equal(attempts,2);
  assert.equal(send({action:"get",id}).tasks[1].exit,0);
});

test("an unsuccessful periodic save retains the last checkpoint and retries", async t=>{
  t.mock.timers.enable({apis:["Date","setInterval","setTimeout"],now:1000000});
  const {provider,sessions,send,run}=sharedFixture(t);
  const gate=Promise.withResolvers();
  provider.gate=gate.promise;
  const create=provider.create;
  let saves=0;
  provider.create=async lease=>{
    const m=await create(lease);
    const exec=m.run;
    m.run=async cmd=>{
      if(cmd.argv[0]==="tar" && ++saves===2) throw Error("file changed");
      return exec(cmd);
    };
    return m;
  };
  const id=run("claude");
  const read=()=>send({action:"get",id});
  const tick=async n=>{t.mock.timers.tick(n*60000);await new Promise(resolve=>setImmediate(resolve));};
  await tick(0);
  await tick(15);
  assert.equal(read().version,1);
  await tick(15);
  assert.equal(read().turn.saveWarning,true);
  assert.equal(read().version,1);
  await tick(5);
  assert.equal(read().version,2);
  assert.equal(read().turn.saveWarning,false);
  gate.resolve();
  await sessions.drain();
});

test("a provider outage stops the turn with time to save", async t=>{
  t.mock.timers.enable({apis:["Date","setInterval","setTimeout"],now:1000000});
  const {provider,sessions,send,run}=sharedFixture(t);
  provider.renewable=true;
  const create=provider.create;
  provider.create=async lease=>{
    const machine=await create(lease);
    machine.renew=async()=>{throw Error("outage");};
    const exec=machine.run;
    machine.run=async cmd=>{
      if(cmd.argv[3]!=="task") return exec(cmd);
      await new Promise(resolve=>cmd.signal.addEventListener("abort",resolve,{once:true}));
      return {exit:130,output:"cancelled"};
    };
    return machine;
  };
  const id=run("claude");
  const tick=async n=>{t.mock.timers.tick(n*60000);await new Promise(resolve=>setImmediate(resolve));};
  await tick(0);
  await tick(26);
  assert.equal(send({action:"get",id}).turn.leaseWarning,true);
  await tick(26);
  await sessions.drain();
  const state=send({action:"get",id});
  assert.equal(state.status,"ready");
  assert.equal(state.tasks[0].exit,124);
  assert.match(state.tasks[0].output,/extend sandbox/);
});
