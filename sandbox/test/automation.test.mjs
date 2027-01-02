import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Automation } from "../src/automation.ts";
import { Sessions } from "../src/sessions.ts";

const profiles = {
  Standard: {start: ["codex"], signIn: "codex-member"},
  Alternate: {start: ["codex"], signIn: "codex-member", loginSlot: "second"},
  Terminal: {start: ["sh"]},
};
const slot = "2027-01-01T00:00:00Z";
const schedule = {
  kind: "codex", source: "schedule", schedule_id: "sch_1", schedule_slot: slot,
  idempotency_key: "sch_sch_1@" + slot, initial_prompt: "Review tests", stop_after_turn: true,
};
const queue = {
  kind: "codex", source: "queue", idempotency_key: "q_one", idempotency_durable: true,
  queue_delivery: {id: "one", queue: "cat", instruction: "Review", items: [
    {provenance: "member", body: "tests", attachments: []},
  ]},
};

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const provider = {name:"example", async create(){ throw Error("offline"); }};
  const sessions = new Sessions(db, provider, Date.now, Buffer.alloc(32));
  const request = (path, body, owner = "one", programs = profiles) => {
    let response;
    new Automation(db, sessions, {}).handle(owner, programs, body ? "POST" : "GET", path, body ?? {},
      (status,json,key,outcome) => { response = {status,json,key,outcome}; });
    return response;
  };
  return { sessions, request, count: () => db.prepare("SELECT count(*) AS n FROM tasks").get().n };
}

test("recurring runs use exact grants and one durable request per member and slot", async t => {
  const {sessions,request,count} = setup(t);
  assert.deepEqual(request("/targets").json.targets,[{agent:"Standard",kind:"codex",repo:""}]);
  for (const invalid of [{kind:"shell"}, {dir:"missing"}, {route:{}}, {model:"missing"}, {spend_cap_usd:1}])
    assert.equal(request("/sessions",{...schedule,...invalid}).status,409);
  assert.equal(count(),0);
  const first = request("/sessions",schedule);
  assert.equal(first.status,201);
  assert.equal(request("/sessions",schedule).json.name,first.json.name);
  assert.equal(request("/sessions",schedule,"two",{}).status,409);
  assert.equal(request("/sessions",{...schedule,schedule_slot:slot.replace("01T","02T"),
    idempotency_key:schedule.idempotency_key.replace("01T","02T")}).status,409);
  assert.equal(count(),1);
  assert.equal(request("/sessions",null,"two").json.sessions.length,0);
  assert.equal(request("/sessions").json.sessions[0].origin,"schedule");
  await sessions.drain();
  assert.equal(request("/sessions").json.sessions[0].lastTurnEndReason,"turn-failed");
});

test("a queue key must be reserved, and abandon fences a create after a restart", t => {
  const { request, count } = setup(t);
  assert.equal(request("/sessions",queue).status,409);
  assert.equal(request("/sessions-idempotency/q_one/reserve",{}).key,"q_one");
  assert.equal(request("/sessions-idempotency/q_one/abandon",{}).status,404);
  assert.equal(request("/sessions",queue).status,409);
  assert.equal(count(),0);
});

test("queue reconciliation recovers the same task and reports its failure", async t => {
  const {sessions,request,count} = setup(t);
  request("/sessions-idempotency/q_one/reserve",{});
  const invalid = structuredClone(queue);
  invalid.queue_delivery.items[0].attachments.push({});
  assert.equal(request("/sessions",invalid).status,409);
  const first = request("/sessions",queue);
  assert.equal(first.outcome,"created");
  assert.equal(request("/sessions-idempotency/q_one/abandon",{}).json.name, first.json.name);
  assert.equal(request("/sessions",queue).json.name,first.json.name);
  assert.equal(count(),1);
  assert.equal(request("/sessions").json.sessions[0].state,"working");
  await sessions.drain();
  const row = request("/sessions").json.sessions[0];
  assert.equal(row.queueCategoryId,"cat");
  assert.equal(row.queueDelivery,"one");
  assert.equal(row.queueTurn.outcome,"turn-failed");
});
