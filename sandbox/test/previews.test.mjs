import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Previews } from "../src/previews.ts";
import { Sessions } from "../src/sessions.ts";
import { repositoryId } from "../src/repository.ts";

const repo = { name: "org/project", installation: 42, size: "full-stack" };
const programs = { dev: { start: ["shell"], repository: repo } };
const grant = { tenant: "t", member: "m", programs };
const settings = { ...grant, repository: repo.name, agents: ["dev"], domain: "apps.example.org", ports: { app: 5173, mail: 54324 } };

test("preview scope never elevates a restricted profile or another installation", () => {
  const p = new Previews(settings, grant, "start");
  const row = { owner: p.owner, agent: "dev", repository: repositoryId(repo) };
  assert.equal(p.allows(row), true);
  assert.equal(p.allows({ ...row, owner: "other" }), false);
  assert.equal(p.allows({ ...row, repository: repositoryId({ ...repo, installation: 11 }) }), false);
  const restricted = new Previews(settings, { ...grant, programs: { dev: { ...programs.dev, signIn: "codex-member", trustedDevelopment: true } } }, "");
  assert.equal(restricted.allows({ ...row, signIn: "codex-member" }), false);
});

test("private routes follow the current lease, wake without login and disappear on archive", async t => {
  const p = new Previews(settings, grant, "bootstrap");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const token = randomUUID();
  let signed = 0, starts = 0, auth = 0, active = false;
  const provider = {
    name: "fixture", fullStackResources: {},
    async create(lease) {
      return {
        id: lease.ticket, expires: lease.expires, async put() {}, async get() { return Buffer.from("x"); },
        async preview(port) { return { url: "https://box.example.org", token: token + port + ++signed }; },
        async run({ argv }) {
          if (argv.includes("bootstrap")) {
            starts++;
            assert.equal(active, false);
            return { exit: starts === 3 ? 1 : 0, output: token };
          }
          return { exit: 0, output: argv[0] === "stat" ? "1" : "" };
        },
      };
    },
    async attach(lease) { return this.create(lease); },
    async destroy() {},
  };
  const authorize = async () => {
    auth++;
    active = true;
    return { token, revoke: async () => { active = false; } };
  };
  const service = new Sessions(db, provider, Date.now, randomBytes(32), false, authorize, undefined, undefined, p);
  const call = (action, id) => service.dispatch(p.owner, programs, { action, id, agent: "dev", request: randomUUID(), input: "check" });
  const { id } = call("run");
  await service.drain();
  const info = call("get", id);
  assert.equal(info.status, "ready");
  assert.equal(info.preview.app, "https://sbx-" + id + "-5173.apps.example.org");
  assert.ok(!JSON.stringify(info).includes(token));
  const first = await service.preview(id, 5173);
  assert.ok(first.token.startsWith(token));
  await assert.rejects(service.preview(id, 3000));
  const initial = auth;
  call("sleep", id);
  await service.drain();
  assert.equal(await service.preview(id, 5173), undefined);
  call("start-app", id);
  await service.drain();
  assert.equal(initial, auth);
  assert.equal(call("get", id).preview.app, info.preview.app);
  assert.notEqual((await service.preview(id, 5173)).token, first.token);
  call("start-app", id);
  await service.drain();
  assert.equal(call("get", id).preview.state, "failed");
  assert.equal(await service.preview(id, 5173), undefined);
  assert.ok(!JSON.stringify(call("get", id)).includes(token));
  call("archive", id);
  await service.drain();
  assert.throws(() => call("start-app", id));
});
