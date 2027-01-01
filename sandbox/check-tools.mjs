// Read-only update report. Never replace pins or execute downloaded code.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
const read = file => readFileSync(new URL(file, import.meta.url), "utf8");
const dockerfile = read("Dockerfile");
const setup = read("src/dev-tools.sh");
const cli = read("src/workspace.ts");
const pick = (s, regex) => {
  const v = s.match(regex)?.[1];
  if (!v) throw Error("Missing pin " + regex);
  return v;
};
const node = pick(setup, /node_version=([\d.]+)/);
const pnpm = pick(setup, /pnpm_version=([\d.]+)/);
const codex = pick(cli, /codex-([\d.]+)-linux-x64/);
const engine = pick(setup, /engine=(\S+)/);
const supabase = pick(setup, /supabase_version=([\d.]+)/);
for (const pin of [
  "FROM node:" + node + "-", "pnpm@" + pnpm, "@openai/codex@" + codex,
  "docker-ce=" + engine, "docker-ce-cli=" + engine, "/v" + supabase + "/supabase_linux_amd64",
  ...["compose", "buildx", "containerd"].map(key => pick(setup, new RegExp("^" + key + "=(\\S+)", "m"))),
  ...Array.from(setup.matchAll(/([a-f0-9]{64})  (?:\$key|supabase\.tar\.gz)/g), m => m[1]),
]) {
  if (!dockerfile.includes(pin)) throw Error("Image and sandbox versions disagree for " + pin);
}
const get = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error(String(response.status));
  return response;
};
const sort = new Intl.Collator("en", {numeric:true});
const report = (name, pin, latest) => {
  if (!latest || !/^[0-9][\w.+:~-]*$/.test(latest)) throw Error("Bad version");
  console.log(name, pin, pin === latest ? "current" : "available " + latest);
};
const packages = {
  supabase,
  pnpm,
  "@openai/codex": codex,
  "@anthropic-ai/claude-code": pick(dockerfile, /claude-code@([\d.]+)/),
  "@daytona/sdk": JSON.parse(read("package.json")).dependencies["@daytona/sdk"],
};
const inspect = async (name, fn) => {
  try { await fn(); } catch { console.log(name, "version lookup unavailable"); }
};
for (const [name, pin] of Object.entries(packages)) {
  await inspect(name, async () => report(name, pin,
    (await (await get("https://registry.npmjs.org/" + name + "/latest")).json()).version));
}
await inspect("Node", async () => {
  const releases = await (await get("https://nodejs.org/dist/index.json")).json();
  const candidates = releases.map(r => r.version.slice(1)).filter(v => v.startsWith("26."));
  report("Node 26", node, candidates.sort(sort.compare).at(-1));
});
await inspect("Docker", async () => {
  const r = await get("https://download.docker.com/linux/debian/dists/trixie/stable/binary-amd64/Packages.gz");
  const records = gunzipSync(await r.arrayBuffer()).toString().split("\n\n");
  for (const name of ["docker-ce", "docker-compose-plugin", "docker-buildx-plugin", "containerd.io"]) {
    const available = records.filter(s => s.startsWith("Package: " + name + "\n"))
      .map(s => pick(s, /^Version: (\S+)/m));
    const key = name === "docker-ce" ? "engine" : name;
    const pin = setup.split(key + "=")[1].split(/\s/)[0];
    report(name, pin, available.sort(sort.compare).at(-1));
  }
});
console.log("Antigravity", pick(dockerfile, /agy --version .*?'([\d.]+)'/), "review the Paperclip digest and binary checksum together");
