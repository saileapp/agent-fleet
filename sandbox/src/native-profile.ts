import type { Program } from "./workspace.ts";

export const profileMount = "/mnt/fleet-profile";
export const profileHome = profileMount + "/home";
export const isNative = (mode?: Program["signIn"]) => mode === "claude-member" || mode === "gemini-member";

// The operator supplies a dedicated disk ID, never a path or a credential.
// Reject aliases so one disk cannot be granted to two memberships or CLIs.
export function nativeProfile(program: Program, owner: string, assigned: Map<string,string>): Program {
  const { signIn, volume, model, repository } = program;
  if (!isNative(signIn) || typeof volume !== "string" || !/^vol_[a-zA-Z0-9_-]{6,100}$/.test(volume))
    throw Error("Expected a dedicated profile volume ID");
  const account = JSON.stringify([owner,signIn]);
  if (assigned.has(volume) && assigned.get(volume) !== account) throw Error("Profile already assigned");
  assigned.set(volume, account);
  if (signIn === "gemini-member" && (typeof model !== "string" || !/^gemini[-. ][a-z0-9 ._()-]{1,100}$/i.test(model)))
    throw Error("Select an available Gemini model from agy models");
  return { signIn, volume, repository, model, start: [signIn === "claude-member" ? "claude" : "agy"] };
}

// Runs *inside* the sandbox. The CLI alone reads the native profile. Keep
// diagnostics, account details and raw JSON out of the broker and live tail.
// Each session resumes by explicit ID, even if another ran more recently.
export const nativeRunner = String.raw`
const {readFileSync} = require("node:fs");
const {spawnSync} = require("node:child_process");
const [cli, previous, model] = process.argv.slice(1);
const claude = cli === "claude";
const fail = message => { console.log(message); process.exit(1); };
const login = claude ? "Sign in with Claude Code in your private profile." : "Sign in with Antigravity in your private profile and check the Gemini model.";
if (process.getuid() === 0) fail("A non-root image is required.");
for (const key of ["ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK","CLAUDE_CODE_USE_VERTEX","CLAUDE_CODE_USE_FOUNDRY",
  "GEMINI_API_KEY","GOOGLE_API_KEY","GOOGLE_APPLICATION_CREDENTIALS","GOOGLE_GENAI_USE_VERTEXAI"])
  if (process.env[key]) fail("Use a clean subscription profile.");
const options = { encoding:"utf8", maxBuffer:4*1024*1024, timeout:550000 };
if (claude) {
  const status = spawnSync(cli,["auth","status","--json"],{...options, timeout:15000});
  try {
    const auth = JSON.parse(status.stdout);
    if (status.status !== 0 || !auth.loggedIn || auth.authMethod !== "claude.ai" || auth.apiProvider !== "firstParty") fail(login);
  } catch { fail(login); }
}
const input = readFileSync(0,"utf8");
const args = ["--output-format","json"];
if (previous) args.push(claude ? "--resume" : "--conversation", previous);
if (claude) args.push("--print");
else args.push("--model", model, "--print=" + input);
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
