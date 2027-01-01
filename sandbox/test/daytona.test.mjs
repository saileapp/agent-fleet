import test from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Daytona } from "@daytona/sdk";
import { DaytonaProvider } from "../src/daytona.ts";

test("full-stack leases raise both reservations and limits without changing other machines", async () => {
  const requests = [];
  const client = { async create(_, opts) {
    requests.push(opts.resources);
    throw Error("captured");
  } };
  const provider = new DaytonaProvider(client, "fixture", true);
  for (const size of ["full-stack", undefined]) {
    await assert.rejects(provider.create({ size, ticket: randomUUID(), expires: Date.now() + 3600000 }), /captured/);
  }
  assert.deepEqual(requests, [
    { cpu: 4, cpuMax: 4, memoryMib: 12288, memoryMaxMib: 12288, diskMib: 32768, diskMaxMib: 32768 },
    { cpu: 2, cpuMax: 2, memoryMib: 4096, memoryMaxMib: 4096, diskMib: 20480, diskMaxMib: 20480 },
  ]);
});

test("v2 SDK creates, waits, executes, transfers and verifies ownership before deletion", async t => {
  const lease = { provider: "daytona-v2", ticket: randomUUID(), expires: Date.now() + 3600000 };
  const id = "sbx_fixture";
  const path = "/sandboxes/" + id;
  const toolbox = "/toolbox/" + id;
  let record, deleted = false, upload, key;
  const routes = [];
  const api = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = request.url.split("?")[0];
    routes.push(request.method + " " + url);
    const reply = (data, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(data));
    };
    if (url === "/sandboxes" && request.method === "POST") {
      key = request.headers["idempotency-key"];
      const input = JSON.parse(body);
      record = { ...input, id, status: "running", class:"linux", region_id:"test-region", port_map: [],
        image: { id: "img_fixture", name: input.image },
        toolbox_proxy_url: base + "/toolbox",
        lifecycle_policy: { ...input.lifecycle_policy, timeout_at: new Date(lease.expires).toISOString() } };
      return reply({ ...record, status:"pending", access_token:"synthetic" }, 201);
    }
    if (url === path && request.method === "DELETE") {
      deleted = true;
      return reply({});
    }
    if (url === path) return reply(record);
    if (url === "/sandboxes/batch-wait") return reply({ sandboxes: deleted ? [] : [record] });
    if (url.startsWith(toolbox + "/files/")) {
      if (request.method === "GET") return response.end("checkpoint");
      upload = body;
      return reply({});
    }
    if (url === toolbox + "/processes") {
      return reply({ id:"p", kind:"exec", state:"terminal", stdin:"closed", keepLogs:"on_exit_ttl",
        cwd:"/tmp", truncatedHead:false, createdAt:new Date().toISOString(), exitCode:0, reason:"exited",
        logs:{ frames:[{cursor:"1",timestamp:100,channel:"stdout",data:"done"}],
          nextCursor:"1",truncatedHead:false,eof:true } });
    }
    reply({},404);
  });
  api.listen(0,"127.0.0.1");
  await once(api,"listening");
  const base = "http://127.0.0.1:" + api.address().port;
  t.after(() => {api.close();api.closeAllConnections();});
  process.env.DAYTONA_V2_API_URL = base;
  const sdk = new Daytona({apiKey:"offline-test",events:{enabled:false}});
  const provider = new DaytonaProvider(sdk.v2, "fleet-test-image");
  delete process.env.DAYTONA_V2_API_URL;
  t.after(() => sdk.close());
  try {
    lease.claudeSecret = "PERSONAL_CLAUDE";
    const machine = await provider.create(lease);
    assert.ok(JSON.stringify(record.secrets).includes("PERSONAL_CLAUDE"));
    assert.ok(JSON.stringify(record.secrets).includes("CLAUDE_CODE_OAUTH_TOKEN"));
    assert.equal(key, lease.ticket);
    assert.equal(machine.id,id);
    assert.equal(record.image.name, "fleet-test-image");
    assert.equal(record.lifecycle_policy.on_timeout,"delete");
    await machine.put("/tmp/task",Buffer.from("prompt"));
    assert.ok(upload.includes("prompt"));
    assert.equal(Buffer.from(await machine.get("/tmp/out",1024)).toString(),"checkpoint");
    assert.deepEqual(await machine.run({argv:["true"],seconds:10}), {exit:0,output:"done"});
    lease.id = id;
    assert.equal((await provider.attach(lease)).id,id);
    await assert.rejects(provider.destroy({...lease,ticket:randomUUID()}), /ownership/);
    assert.equal(deleted,false);
    await provider.destroy(lease);
    assert.ok(deleted);
    deleted = false;
    const defaultImage = new DaytonaProvider(sdk.v2, undefined);
    const second = { ...lease, claudeSecret: undefined, ticket: randomUUID(), id: undefined };
    const fresh = await defaultImage.create(second);
    assert.ok(!record.secrets?.length);
    assert.equal(record.image.name, undefined);
    await defaultImage.destroy({ ...second, id: fresh.id });
    assert.ok(deleted);
  } catch (e) {
    t.diagnostic(JSON.stringify(routes));
    throw e;
  }
});

test("lost create response cannot delete another sandbox or an ambiguous match", async () => {
  const lease = {ticket:randomUUID(),expires:Date.now()+60000};
  let deleted = false;
  const data = {id:"abc", name:"fleet-"+lease.ticket, labels:{"fleet-ticket":lease.ticket},
    async delete(){ deleted = true; }};
  const api = { findByName:async()=>[data,data], get:async()=>data };
  const provider = new DaytonaProvider(api,"image");
  await assert.rejects(provider.destroy(lease),/uncertain/);
  assert.equal(deleted,false);
  api.findByName = async()=>[data];
  await provider.destroy(lease);
  assert.equal(deleted,true);
});
