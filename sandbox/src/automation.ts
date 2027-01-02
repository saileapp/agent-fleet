import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { engine, validSelection, type Catalog } from "./models.ts";
import { Refusal, type Sessions } from "./sessions.ts";
import type { Program } from "./workspace.ts";

type Programs = Record<string, Program>;
type Input = Record<string, unknown>;
type Reply = (status: number, body: unknown, key?: string, outcome?: string) => void;

function check(test: unknown, reason: string): asserts test {
  if (!test) throw new Refusal(reason);
}

function targets(programs: Programs) {
  return Object.entries(programs).flatMap(([agent, p]) => {
    if (p.loginSlot || !["claude-member", "codex-member", "gemini-member"].includes(p.signIn ?? "")) return [];
    const kind = engine(p);
    return [{ agent, kind: kind === "gemini" ? "agy" : kind, repo: p.repository?.name ?? "" }];
  });
}

function select(programs: Programs, models: Catalog, body: Input) {
  const dir = body.dir ?? "";
  check(typeof dir === "string", "Invalid directory");
  const short = dir.replace(/^(?:\/home\/dev\/)?repos\//, "");
  const matches = targets(programs).filter(t => t.kind === body.kind &&
    (dir === t.repo || (t.repo && short === t.repo.split("/").at(-1))));
  check(matches.length === 1, "Select one allowed account and repository");
  const agent = matches[0].agent;
  check(validSelection(models, programs[agent], body.model ?? "", body.effort ?? ""), "Model or effort unavailable");
  return agent;
}

function queuePrompt(q: Input) {
  check(Array.isArray(q.items) && q.items.length && typeof q.instruction === "string", "Invalid queue delivery");
  const messages = q.items.map(item => {
    check(item?.provenance === "member" && !item.refPath && !item.reference &&
      Array.isArray(item.attachments) && !item.attachments.length &&
      typeof item.body === "string" && item.body.trim(), "Only member-authored text memos can run unattended");
    return item.body;
  });
  return [q.instruction, ...messages].filter(Boolean).join("\n\n");
}

// The queue reserves a key before posting. Remember it across a lost HTTP
// response or broker restart. An abandon must fence even a delayed create.
export class Automation {
  private db: DatabaseSync;
  private sessions: Sessions;
  private models: Catalog;
  constructor(db: DatabaseSync, sessions: Sessions, models: Catalog) {
    this.db = db;
    this.sessions = sessions;
    this.models = models;
    db.exec(`CREATE TABLE IF NOT EXISTS task_keys (
      owner TEXT NOT NULL, key TEXT NOT NULL, request TEXT NOT NULL,
      abandoned INTEGER DEFAULT 0, PRIMARY KEY(owner,key), UNIQUE(owner,request)
    )`);
  }

  private reserve(owner: string, key: string) {
    this.db.prepare("INSERT OR IGNORE INTO task_keys(owner,key,request) VALUES(?,?,?)")
      .run(owner, key, randomUUID());
  }

  private find(owner: string, key: string) {
    return this.db.prepare(`SELECT k.request,k.abandoned,t.session FROM task_keys k
      LEFT JOIN tasks t ON t.owner=k.owner AND t.request=k.request WHERE k.owner=? AND k.key=?`).get(owner,key);
  }

  private list(owner: string, programs: Programs) {
    const latest = this.db.prepare(`SELECT t.created,t.exit,k.key FROM tasks t
      LEFT JOIN task_keys k ON k.owner=t.owner AND k.request=t.request
      WHERE t.owner=? AND t.session=? ORDER BY t.rowid DESC LIMIT 1`);
    const first = this.db.prepare(`SELECT k.key,t.exit,t.created FROM tasks t JOIN task_keys k
      ON k.owner=t.owner AND k.request=t.request WHERE t.owner=? AND t.session=? ORDER BY t.rowid LIMIT 1`);
    return this.sessions.aiSessions(owner,programs).map(s => {
      const task = latest.get(owner,s.id);
      const initial = first.get(owner,s.id);
      const key = String(initial?.key ?? "");
      const busy = ["starting","running","saving"].includes(s.status);
      const failed = task && (task.exit !== 0 || ["interrupted","save_failed","cleanup_pending"].includes(s.status));
      const row = {
        name: s.id, display: s.title, kind: engine(programs[s.agent]), archived: s.status === "archived",
        state: busy ? "working" : "idle", alive: busy || s.status === "ready",
        origin: s.origin, queueCategoryId: s.queueCategoryId,
        lastTurnStartAt: task && new Date(Number(task.created)).toISOString(),
        lastTurnEndAt: !busy && task ? new Date(s.changed).toISOString() : "",
        lastTurnEndReason: !busy && failed ? "turn-failed" : "",
      };
      if (!key.startsWith("q_")) return row;
      return { ...row, queueDelivery: key.slice(2),
        ...(!busy && initial && { queueTurn: {
          outcome: initial.exit === 0 ? "clean" : "turn-failed",
          ms: Math.max(0,s.changed-Number(initial.created)), endedAt: row.lastTurnEndAt,
        } }) };
    });
  }

  handle(owner: string, programs: Programs, method: string, path: string, body: Input, reply: Reply) {
    if (method === "GET" && path === "/targets") {
      return reply(200, { schedules: true, queues: true, targets: targets(programs) });
    }
    if (method === "GET" && path === "/sessions") return reply(200,{queueReport: 1, sessions: this.list(owner,programs)});
    if (method !== "POST") return reply(404,{});
    if (path === "/validate") {
      select(programs,this.models,body);
      return reply(200,{});
    }
    const route = /^\/sessions-idempotency\/(q_[\w-]{1,160})\/(reserve|abandon)$/.exec(path);
    if (route) {
      const key = route[1];
      this.reserve(owner,key);
      const row = this.find(owner,key)!;
      if (row.session) return reply(200,{name:row.session},key,"created");
      if (route[2] === "reserve" && !row.abandoned) return reply(200,{},key);
      this.db.prepare("UPDATE task_keys SET abandoned=1 WHERE owner=? AND key=?").run(owner,key);
      return reply(404,{error:{code:"not_created"}},key);
    }
    if (path !== "/sessions") return reply(404,{});
    const key = body.idempotency_key;
    const queue = body.source === "queue";
    check(typeof key === "string" && (queue ? /^q_[\w-]{1,160}$/ : /^sch_[\w-]+@[\dTZ:-]+$/).test(key), "Invalid task key");
    const existing = this.find(owner,key);
    if (existing?.session) return reply(200,{name:existing.session},key,"created");
    try {
      check(!existing?.abandoned && (!queue || existing), "Task key not reserved");
      check(!body.route && !body.space && !body.spend_cap_usd && !body.work_item &&
        !body.teams_run && !body.report_to && !body.schedule_delivery, "Unsupported task options");
      const agent = select(programs,this.models,body);
      let input = body.initial_prompt;
      if (queue) {
        const envelope = body.queue_delivery as Input;
        check(envelope && key === "q_"+envelope.id && body.idempotency_durable, "Invalid queue key");
        input = queuePrompt(envelope);
      } else {
        check((body.source === "schedule" || body.source === "schedule-manual") &&
          key === "sch_"+body.schedule_id+"@"+body.schedule_slot, "Invalid schedule key");
        const prefix = "sch_"+body.schedule_id+"@";
        const inFlight = this.db.prepare(`SELECT 1 FROM task_keys k JOIN tasks t USING(owner,request)
          JOIN sessions s ON s.id=t.session AND s.owner=t.owner
          WHERE k.owner=? AND substr(k.key,1,?)=? AND json_extract(s.meta,'$.status') IN ('starting','running','saving') LIMIT 1`)
          .get(owner,prefix.length,prefix);
        check(!inFlight, "Previous run still active");
        this.reserve(owner,key);
      }
      const result = this.sessions.dispatch(owner,programs,{action:"run",agent,input,
        model:body.model,effort:body.effort,request:this.find(owner,key)!.request},false,queue ?
        {origin:"queue",queueCategoryId:String((body.queue_delivery as Input).queue)} :
        {origin:"schedule",scheduleId:String(body.schedule_id)});
      check("id" in result && typeof result.id === "string","Task failed to start");
      if (queue || body.stop_after_turn) this.sessions.stopAfterTurn(owner,result.id);
      return reply(201,{name:result.id},key,"created");
    } catch(e) {
      if (!(e instanceof Refusal)) throw e;
      return reply(409,{error:{code:"task_unavailable",message:e.message}},key,"refused");
    }
  }
}
