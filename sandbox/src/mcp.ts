import { createHash, randomUUID } from "node:crypto";
import { engine } from "./models.ts";
import { Refusal, type Sessions } from "./sessions.ts";
import type { Program } from "./workspace.ts";

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Refusal(message);
}

// The caller supplies a tool name and its schema-checked arguments. Construct
// each action afresh so no client controls login slots, sharing or exports.
export function sandboxTool(sessions: Sessions, owner: string, programs: Record<string, Program>,
  request: { tool: string; kinds: string[]; args?: Record<string, unknown> | null }) {
  const { tool, kinds } = request;
  const args = request.args ?? {};
  check(Array.isArray(kinds) && typeof args === "object" && !Array.isArray(args) &&
    Object.values(args).every(v => typeof v === "string"), "Invalid sandbox arguments");
  // Match helper accounts only within the kinds allowed by the control plane.
  const profiles = Object.fromEntries(Object.entries(programs).filter(([, p]) =>
    (p.signIn === "codex-member" || p.signIn === "claude-member" || p.signIn === "gemini-member") &&
    kinds.includes(engine(p))));
  const visible = () => sessions.aiSessions(owner, profiles)
    .filter(s => s.status !== "archived")
    .map(s => {
      const profile = profiles[s.agent];
      const busy = ["starting","running","saving"].includes(s.status);
      return {
        name: s.id, display: s.title, kind: engine(profile), state: s.status,
        alive: busy || s.status === "ready", backgroundBusy: busy,
        repository: profile.repository?.name, branch: s.baseBranch, model: s.model,
        sharedAgents: !!s.peers,
      };
    });
  const lookup = (id: unknown) => {
    const session = visible().find(s => s.name === id);
    check(session, "Select an AI session from list_my_sessions");
    return session;
  };

  if (tool === "list_my_sessions") return {
    sessions: visible(),
    targets: Object.values(profiles).filter(p => !p.loginSlot)
      .map(p => ({ kind: engine(p), dir: p.repository?.name ?? "" })),
  };
  if (tool === "create_session") {
    const kind = args.kind === "agy" ? "gemini" : args.kind || "claude";
    const dir = String(args.dir ?? "").replace(/^\/home\/dev\/repos\//, "").replace(/\/$/, "");
    const entries = Object.entries(profiles).filter(([, p]) => !p.loginSlot && engine(p) === kind);
    const matches = entries.filter(([, p]) => dir ? p.repository &&
      (p.repository.name === dir || p.repository.name.split("/").at(-1) === dir) : !p.repository);
    check(matches.length === 1 && (!args.dir || dir), "Choose an available kind and exact repository from list_my_sessions");
    const draft = args.initial_prompt === undefined || args.initial_prompt === "";
    const result = sessions.dispatch(owner, profiles, {
      action: "run", request: randomUUID(), agent: matches[0][0], input: args.initial_prompt ?? "",
      title: args.title, baseBranch: args.branch || undefined, model: args.model,
    }, draft);
    check("id" in result, "Unable to start session");
    return lookup(result.id);
  }

  const session = lookup(args.name);
  const id = session.name;
  switch (tool) {
    case "get_session_status":
      return session;
    case "get_session_output": {
      const result = sessions.dispatch(owner, profiles, { action: "get", id });
      check("tasks" in result, "Output unavailable");
      const turn = result.tasks.at(-1);
      const text = String(turn?.output ?? "");
      const cursor = createHash("sha256").update(JSON.stringify([turn?.request, turn?.exit, text])).digest("hex");
      return { ...session, cursor, exit: turn?.exit, truncated: text.length > 32000,
        output: args.since === cursor ? "" : text.slice(-32000) };
    }
    case "send_to_session":
      sessions.dispatch(owner, profiles, { action: "run", id, input: args.prompt, request: randomUUID() });
      return lookup(id);
    case "resume_session":
      check(["ready","sleeping"].includes(session.state), "Session busy or unavailable");
      return { ...session, readyForPrompt: true, message: "Send a prompt to run the next turn." };
    case "stop_session":
      if (session.backgroundBusy) {
        sessions.stopAfterTurn(owner, id);
        return { ...session, sleepAfterTurn: true };
      }
      if (session.state !== "sleeping") sessions.dispatch(owner, profiles, { action: "sleep", id });
      return lookup(id);
    case "archive_session":
      check(session.state === "sleeping", "Only stopped AI sessions can be archived. Ask before stopping one.");
      sessions.dispatch(owner, profiles, { action: "archive", id });
      return { name: id, state: "archived" };
    default:
      throw new Refusal("Unsupported session tool");
  }
}
