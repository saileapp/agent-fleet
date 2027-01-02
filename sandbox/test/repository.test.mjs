import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { githubApp, repositoryId, gitEnv, helper, pullHelper, withRepository } from "../src/repository.ts";
import { Sessions } from "../src/sessions.ts";

const repo = { name: "fixture/project", installation: 123 };
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "repo-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("installation tokens require one matching repository and only requested permissions", async t => {
  for (const name of ["https://github.com/a/b", "a/..", "-o/x", "a/b\n", "a/b/c"])
    assert.throws(() => repositoryId({ ...repo, name }));
  const requests = [];
  assert.throws(() => repositoryId({ ...repo, size: "unknown" }), /Invalid repository/);
  let result;
  const issue = githubApp("123", async () => Buffer.from("test-signature"), async (url, options) => {
    requests.push({ url, ...options });
    return options.method === "POST" ? Response.json({ token: "example", ...result }) : new Response(null, { status: 204 });
  });
  const permissions = { metadata: "read", contents: "read" };
  const repositories = [{ full_name: repo.name }];
  for (result of [{ permissions }, { permissions, repositories: [{ full_name: "other/project" }] },
    { permissions, repositories: [...repositories, ...repositories] },
    { permissions: { contents: "write" }, repositories }, { permissions: { ...permissions, issues: "read" }, repositories }]) {
    await assert.rejects(issue(repo), /unexpected/);
    assert.equal(requests.at(-1).method, "DELETE");
  }
  result = { permissions, repositories };
  const grant = await issue(repo);
  assert.equal(requests.at(-1).url, "https://api.github.com/app/installations/123/access_tokens");
  assert.deepEqual(JSON.parse(requests.at(-1).body), { repositories: ["project"], permissions: { contents: "read" } });
  await grant.revoke();
  assert.equal(requests.at(-1).headers.Authorization, "Bearer example");

  const git = { ...repo, access: "write" };
  const writer = { ...git, pullRequests: "write" };
  assert.throws(() => repositoryId({ ...repo, pullRequests: "write" }));
  assert.equal(repositoryId(git), JSON.stringify([123, repo.name, "write"]));
  assert.notEqual(repositoryId(git), repositoryId(writer));
  result = { permissions: { contents: "write" }, repositories };
  await assert.rejects(issue(writer), /unexpected/);
  assert.equal(requests.at(-1).method, "DELETE");
  result.permissions.pull_requests = "write";
  await assert.rejects(issue(git), /unexpected/);
  assert.equal(requests.at(-1).method, "DELETE");
  const scoped = await issue(writer);
  assert.deepEqual(JSON.parse(requests.at(-1).body).permissions, result.permissions);
  await scoped.revoke();
});

test("PR helper lists by head and creates using the current private credential", t => {
  const dir = directory(t);
  const script = join(dir, "pr.mjs");
  const mock = join(dir, "mock.mjs");
  writeFileSync(script, pullHelper);
  writeFileSync(mock, `
    import assert from "node:assert/strict";
    globalThis.fetch = async (url, options) => {
      const post = process.argv[2] === "create";
      assert.equal(url.href, "https://api.github.com/repos/fixture/project/pulls" +
        (post ? "" : "?head=fixture%3Atopic%2Fone"));
      assert.equal(options.redirect, "error");
      assert.equal(options.method, post ? "POST" : "GET");
      assert.equal(options.headers.Authorization, post ? "Bearer next" : "Bearer first");
      if (post) assert.equal(JSON.parse(options.body).title, "Example");
      const pr = { html_url: "https://example.invalid/1", head: { ref: "topic/one" } };
      return Response.json(post ? pr : [pr]);
    };
  `);
  for (const action of ["list", "create"]) {
    writeFileSync(join(dir, "helper.token"), action === "list" ? "first" : "next");
    const output = execFileSync(process.execPath, ["--import", mock, script, action, "topic/one"], {
      env: { FLEET_GIT_REPO: repo.name }, input: JSON.stringify({ title: "Example" }), encoding: "utf8",
    });
    assert.equal(output.trim(), "https://example.invalid/1 topic/one");
  }
});

test("Git only receives credentials for the exact HTTPS repository", t => {
  const dir = directory(t);
  const path = join(dir, "helper");
  writeFileSync(path, helper, { mode: 0o700 });
  writeFileSync(path + ".token", "test-value");
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ...gitEnv(path, repo.name) };
  const fill = url => execFileSync("git", ["credential", "fill"], {
    env, encoding: "utf8", input: "url=" + url + "\n\n", stdio: "pipe", timeout: 2000,
  });
  assert.match(fill("https://github.com/fixture/project.git"), /password=test-value/);
  for (const url of ["http://github.com/fixture/project", "https://github.com/fixture/project2",
    "https://example.invalid/fixture/project", "https://github.com:9000/fixture/project"])
    assert.throws(() => fill(url));
});

test("real Git branches, commits, staged and dirty files survive a machine replacement", async t => {
  const origin = directory(t);
  const base = { PATH: "/usr/bin:/bin", HOME: origin, GIT_ALLOW_PROTOCOL: "file" };
  const git = (...args) => execFileSync("git", args, { env: base, cwd: origin, stdio: "pipe", timeout: 3000 });
  git("init", "-b", "main");
  writeFileSync(join(origin, "note"), "start\n");
  git("add", "note");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "initial");
  git("switch", "-c", "topic");
  writeFileSync(join(origin, "branch-only"), "present");
  git("add", "branch-only");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "topic");
  git("switch", "main");
  let box, issued = 0, revoked = 0, fail = false;
  const sizes = [];
  const provider = {
    name: "test",
    fullStackResources: { cpu: 4, memoryMib: 12288, diskMib: 32768 },
    async create(lease) {
      sizes.push(lease.size);
      assert.ok(lease.unprivileged);
      const dir = directory(t);
      const local = path => path.replace(/^\/(?:var\/)?tmp\//, dir + "/");
      return box = {
        id: lease.ticket, expires: lease.expires,
        async put(path, data) { writeFileSync(local(path), data); },
        async get(path) {
          if (fail) throw Error("interrupted transfer");
          return readFileSync(local(path));
        },
        async run({ argv, env, cwd }) {
          const vars = { ...base, ...env, HOME: env?.HOME ? local(env.HOME) : dir };
          if (env?.GIT_CONFIG_COUNT) {
            vars.GIT_CONFIG_VALUE_2 = local(vars.GIT_CONFIG_VALUE_2);
            Object.assign(vars, { GIT_CONFIG_COUNT: "5", GIT_CONFIG_KEY_4: "url." + origin + ".insteadOf",
              GIT_CONFIG_VALUE_4: "https://github.com/fixture/project.git" });
          }
          const output = execFileSync(argv[0], argv.slice(1).map(local),
            { env: vars, cwd: cwd ? local(cwd) : dir, encoding: "utf8", timeout: 5000, stdio: "pipe" });
          return { exit: 0, output };
        },
      };
    },
    async attach() { return box; },
    async destroy() { box = null; },
  };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sessions = new Sessions(db, provider, Date.now, Buffer.alloc(32), false,
    async () => ({ token: "fixture-" + ++issued, revoke: async () => { revoked++; } }));
  const programs = { shell: { start: ["sh", "-es"], repository: repo } };
  let id;
  const send = (action, input) => sessions.dispatch("A", programs, { action, agent: "shell", input, id, baseBranch: id ? undefined : "topic", request: randomUUID() });
  id = send("run", `
    test -f branch-only || exit 1
    git branch --show-current
    git fetch origin
    git switch topic
    echo committed >> note
    git commit -am local
    echo staged > staged
    git add staged
    echo dirty >> note
    echo extra > extra
    cat "$GIT_CONFIG_VALUE_2.token"
  `).id;
  await sessions.drain();
  const first = send("get");
  assert.equal(first.status, "ready");
  assert.match(first.tasks[0].output, new RegExp("fleet/" + id));
  assert.match(first.tasks[0].output, /redacted/);
  assert.equal(issued, revoked);
  assert.throws(() => send("export"), /cannot be downloaded/);
  programs.shell.repository = { ...repo, name: "fixture/other" };
  assert.throws(() => send("run", "echo changed"), /grant changed/);
  programs.shell.repository = repo;
  fail = true;
  send("run", "echo lost > other");
  await sessions.drain();
  assert.equal(send("get").status, "save_failed");
  assert.equal(send("get").version, 1);
  send("discard");
  await sessions.drain();
  fail = false;
  const check = `
    test "$(git branch --show-current)" = topic
    test "$(git log -1 --pretty=%s)" = local
    git show origin/main:note | grep -x start
    git diff --cached --name-only | grep -x staged
    git diff --name-only | grep -x note
    test -e extra
    test ! -e other
    echo preserved
  `;
  send("run", check);
  await sessions.drain();
  assert.match(send("get").tasks.at(-1).output, /preserved/);
  send("sleep");
  await sessions.drain();
  programs.shell.repository = { ...repo, size: "full-stack" };
  assert.equal(send("list").computeByAgent.shell.memoryMib, 12288);
  send("run", check);
  await sessions.drain();
  assert.deepEqual(sizes, [undefined, undefined, "full-stack"]);
  assert.equal(send("get").status, "ready");
  assert.match(send("get").tasks.at(-1).output, /preserved/);
  assert.equal(issued, 4);
  assert.equal(revoked, issued);
  assert.equal(db.prepare("SELECT count(*) AS n FROM repository_parts").get().n, 1);
});

test("long turns renew the same repository grant, scrub every token and stop renewal on completion", async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const revoked=[],tokens=[],warnings=[];
  let calls=0;
  const authorize=async r=>{
    assert.equal(r,repo);
    if(++calls===2) throw Error("temporary outage");
    const token=randomUUID();
    return {token,revoke:async()=>{revoked.push(token);}};
  };
  const machine={run:async()=>({exit:0,output:""}),put:async(path,data)=>{
    if(path.endsWith(".token")) tokens.push(data.toString());
  }};
  const tick=async n=>{t.mock.timers.tick(n*60000); await new Promise(resolve=>setImmediate(resolve));};
  await withRepository(machine,repo,authorize,undefined,async (_,scrub)=>{
    await tick(45);
    assert.equal(tokens.length,1);
    assert.equal(revoked.length,0);
    await tick(2);
    for(let i=0;i<6;i++) await tick(45);
    assert.equal(tokens.length,8);
    assert.deepEqual(revoked,tokens.slice(0,-1));
    assert.equal(warnings[0],true);
    assert.equal(warnings[1],false);
    for(const token of tokens) {
      assert.equal(scrub(token),"[redacted]");
      assert.equal(scrub(Buffer.from("x-access-token:"+token).toString("base64")),"[redacted]");
    }
  },undefined,x=>warnings.push(x));
  assert.deepEqual(revoked,tokens);
  await tick(120);
  assert.equal(calls,9);
});
