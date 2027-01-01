import type { Program } from "./workspace.ts";

export const isNative = (mode?: Program["signIn"]) => mode === "claude-member" || mode === "gemini-member";

// A reference names a user-controlled project secret. The provider, not
// the broker, attaches it to the member's Claude and explicitly shared sandboxes.
export function nativeProfile(program: Program, owner: string, assigned: Map<string,string>): Program {
  const { signIn, secret, repository, trustedDevelopment } = program;
  if (Object.hasOwn(program,"volume")) throw Error("Remove the obsolete profile disk setting");
  if (signIn === "claude-member") {
    if (typeof secret !== "string" || !/^[A-Z][A-Z0-9_]{2,100}$/.test(secret))
      throw Error("Expected a project secret name");
    if (assigned.has(secret) && assigned.get(secret) !== owner) throw Error("Secret already assigned");
    assigned.set(secret, owner);
    return { signIn, secret, repository, trustedDevelopment, start: ["claude"] };
  }
  if (signIn !== "gemini-member" || secret !== undefined) throw Error("Invalid native profile");
  return { signIn, repository, trustedDevelopment, start: ["agy"] };
}

// Runs *inside* the sandbox. Keep
// diagnostics, account details and raw JSON out of the broker and live tail.
// Each session resumes by explicit ID, even if another ran more recently.
export const nativeRunner = String.raw`
const {readFileSync} = require("node:fs");
const {spawnSync} = require("node:child_process");
const [cli, previous, model, mode, effort, peers] = process.argv.slice(1);
const claude = cli === "claude";
const fail = message => { console.log(message); process.exit(1); };
const login = claude ? "Check your personal Claude project secret." : "Check the saved Antigravity login and Gemini model.";
if (process.getuid() === 0) fail("A non-root image is required.");
for (const key of ["ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","CLAUDE_CONFIG_DIR","ANTHROPIC_BASE_URL","GEMINI_HOME",
  "CLAUDE_CODE_USE_BEDROCK","CLAUDE_CODE_USE_VERTEX","CLAUDE_CODE_USE_FOUNDRY",
  "GEMINI_API_KEY","GOOGLE_API_KEY","GOOGLE_APPLICATION_CREDENTIALS","GOOGLE_GENAI_USE_VERTEXAI"])
  if (process.env[key]) fail("Use a clean subscription profile.");
const options = { encoding:"utf8", maxBuffer:4*1024*1024, timeout:550000 };
if ((claude || peers === "shared") !== Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN)) fail(login);
if (claude) {
  const status = spawnSync(cli,["auth","status","--json"],{...options, timeout:15000});
  try {
    const auth = JSON.parse(status.stdout);
    if (status.status !== 0 || !auth.loggedIn || auth.authMethod !== "oauth_token" || auth.apiProvider !== "firstParty") fail(login);
  } catch { fail(login); }
}
const input = readFileSync(0,"utf8");
const args = ["--output-format","json"];
if (mode === "development") {
  if (claude) args.push("--allowedTools", "Bash", "Edit", "Write");
  else {
    // The login manager creates this private home before each turn.
    // Seed once. Keep subsequent user settings and explicit deny rules.
    const path = process.env.HOME + "/.gemini/antigravity-cli/settings.json";
    try {
      require("node:fs").writeFileSync(path, JSON.stringify({
        enableTerminalSandbox: false, permissions: { allow: ["command(*)"] },
      }), { flag: "wx", mode: 0o600 });
    } catch (err) {
      if (err.code !== "EEXIST") fail("Could not initialize development settings.");
    }
    args.push("--mode=accept-edits");
  }
}
if (previous) args.push(claude ? "--resume" : "--conversation", previous);
if (claude) {
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  args.push("--print");
}
else args.push("--disable-slash-commands", "--model", model, "--print=" + input);
const result = spawnSync(cli,args,{...options, input:claude ? input : ""});
if (result.status !== 0) fail("CLI request failed. " + login);
try {
  const data = JSON.parse(result.stdout);
  const id = claude ? data.session_id : data.conversation_id;
  const text = claude ? data.result : data.response;
  if (data.is_error || (!claude && data.status && data.status !== "SUCCESS") ||
      !/^[a-f0-9-]{36}$/i.test(id) || (previous && previous !== id) || typeof text !== "string")
    fail("Unexpected CLI result or conversation.");
  console.log(id);
  console.log(Buffer.from(text).subarray(-30000).toString());
} catch { fail("Unreadable CLI result."); }
`;
