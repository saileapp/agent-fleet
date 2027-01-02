import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CodexBroker, withMemberLogin } from "../src/member-login.ts";

function machine() {
  return {
    async put(_,data) { this.login = JSON.parse(data); },
    async get() { return Buffer.from(JSON.stringify(this.login)); },
    async run({argv}) {
      if (argv[2].includes("rm -f")) delete this.login;
      return {exit:0,output:this.login && argv[2].includes("echo yes") ? "yes" : ""};
    },
    async channel(argv) {
      const child = spawn(process.execPath,argv.slice(1),{stdio:["pipe","pipe","inherit"]});
      return {
        output: () => child.stdout,
        async write(line) { child.stdin.write(line); },
        async close() { child.kill(); },
      };
    },
  };
}

async function fixture(t,exchange) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE codex_logins(owner TEXT PRIMARY KEY, encrypted BLOB NOT NULL)");
  const key = randomBytes(32), broker = new CodexBroker(exchange);
  const m = machine();
  await withMemberLogin(db,key,"member",m,async () => {
    m.login = {auth_mode:"chatgpt", tokens:{account_id:"acct",access_token:"first",refresh_token:"original"},
      extra:{refresh_token:"other"}};
  });
  const run = async fn => {
    const sandbox = machine();
    try {
      return await withMemberLogin(db,key,"member",sandbox,url => fn(url,sandbox.login),broker);
    } finally { assert.equal(sandbox.login,undefined); }
  };
  return {db,run};
}

const post = (url,handle) => fetch(url, {method:"POST",
  body:JSON.stringify({grant_type:"refresh_token",refresh_token:handle})});

test("parallel tasks have separate handles and reuse one encrypted rotation", async t => {
  const rotated = Promise.withResolvers();
  let calls = 0;
  const {db,run} = await fixture(t,async token => {
    calls++;
    assert.equal(token,"original");
    await rotated.promise;
    return {access_token:"second",refresh_token:"rotated",id_token:"identity"};
  });
  const both = Promise.withResolvers(), handles = [];
  await Promise.all([0,1].map(i => run(async (url,login) => {
    assert.equal(login.extra,undefined);
    const handle = login.tokens.refresh_token;
    assert.notEqual(handle,"original");
    handles[i] = handle;
    if (handles.filter(Boolean).length === 2) both.resolve();
    await both.promise;
    assert.equal((await post(url,handles[1-i])).status,403);
    const response = post(url,handle);
    if (i === 1) setTimeout(rotated.resolve,50);
    assert.deepEqual(await (await response).json(),
      {access_token:"second",id_token:"identity",refresh_token:handle});
  })));
  assert.equal(calls,1);
  const record = db.prepare("SELECT encrypted FROM codex_logins").get();
  assert.ok(!Buffer.from(record.encrypted).includes("rotated"));
  await run(async (_,login) => {
    assert.equal(login.tokens.access_token,"second");
    assert.notEqual(login.tokens.refresh_token,"rotated");
  });
});

test("failure stays private and a disconnect during renewal cannot resurrect the login", async t => {
  let calls = 0;
  const {db,run} = await fixture(t,async () => {
    if (++calls === 1) throw Error("private upstream diagnostics");
    db.exec("DELETE FROM codex_logins");
    return {access_token:"second",refresh_token:"rotated"};
  });
  await run(async (url,login) => {
    for (let i=0;i<2;i++) {
      const response = await post(url,login.tokens.refresh_token);
      assert.equal(response.status,503);
      assert.deepEqual(await response.json(),{error:"temporarily_unavailable"});
    }
  });
  assert.equal(calls,2);
  assert.equal(db.prepare("SELECT * FROM codex_logins").get(),undefined);
});
