import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {googleLogins,tokenFile} from "../src/google-login.ts";
import {finishEnrollment,prepareEnrollment} from "../src/google-enrollment.ts";

const model = "gemini-4-neon-high";
const fixture = Buffer.from(JSON.stringify({token:{refresh_token:"fake-private-token"}}));

test("Google enrollment retries in the same machine and never echoes provider errors", async t => {
  const accounts = googleLogins(":memory:",randomBytes(32));
  t.after(()=>accounts.close());
  let attempt = 0;
  const messages = [];
  const machine = {
    async run({argv}) {
      assert.equal(argv.at(-1),tokenFile);
      if (attempt === 2) return {exit:12};
      if (attempt === 3) return {exit:13};
      return {exit:0};
    },
    async get(path,limit) {
      assert.equal(path,tokenFile);
      assert.equal(limit,65536);
      if (attempt === 4) throw Error("fake-private-token");
      if (attempt === 5) return Buffer.from('{"auth_method":"enterprise"}');
      if (attempt === 6) return Buffer.from('{"token":{}}');
      return fixture;
    },
  };
  const result = await finishEnrollment(machine,async()=>{
    assert.ok(++attempt <= 8);
    return attempt===1 ? "fake-private-token" : model;
  },(name,bytes)=>{
    if (attempt===7) throw Error("fake-private-token");
    accounts.connect("owner",name,bytes);
  },m=>messages.push(m));
  assert.ok(result);
  assert.ok(accounts.connection("owner"));
  assert.equal(messages.length,7);
  assert.doesNotMatch(messages.join(" "),/fake-private-token/);
  for(const [i,pattern] of [/model/,/missing/,/readable/,/transfer/,/method/,/refresh token/,/store/].entries())
    assert.match(messages[i],pattern);
});

test("Google enrollment installs a private login command and supports cancellation", async () => {
  const machine = {
    async run(){return {exit:0,output:"node\n"};},
    async put(path,bytes){
      assert.equal(path,"/var/tmp/fleet/login");
      const script = bytes.toString();
      assert.match(script,/runuser -u node/);
      assert.ok(script.includes(tokenFile));
      assert.ok(script.includes("export HOME=/var/tmp/fleet/home"));
    },
  };
  await prepareEnrollment(machine);
  assert.equal(await finishEnrollment(machine,async()=>"cancel",assert.fail,assert.fail),false);
  await assert.rejects(prepareEnrollment({...machine,run:async()=>({exit:0,output:"bad;command"})}));
});

test("Google enrollment rejects explicit API keys even if token fields are present", t => {
  const store = googleLogins(":memory:",randomBytes(32));
  t.after(()=>store.close());
  assert.throws(()=>store.connect("owner",model,Buffer.from(JSON.stringify({
    api_key:"fixture",token:{refresh_token:"fixture"},
  }))),/method/);
  assert.equal(store.connection("owner"),undefined);
});
