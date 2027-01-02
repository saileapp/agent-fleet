import { TaskLauncher, engineIcon, type Profile } from "./TaskLauncher.tsx";
import { t, useT } from "../../lib/i18n/index.ts";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { raw } from "../../core/api/client.ts";
import { identityScope, useTenantStore } from "../../core/store/tenant.ts";
import { useLayoutStore } from "../../layout/store.ts";
import { activePane } from "../../layout/ops.ts";
import type { RailView } from "../../core/store/leftRail.ts";
import { Section } from "../../ui/Section.tsx";
import { Button, IconButton } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Modal } from "../../ui/Modal.tsx";
import "./sandbox.css";

export interface Session {
  origin?: "queue" | "schedule" | "assistant";
  queueCategoryId?: string;
  scheduleId?: string;
  id: string;
  title: string;
  model?: string;
  effort?: string;
  maxMinutes?: number;
  turn?: { request: string; started?: number; lastSave?: number; quiet: boolean; cancelling: boolean;
    gitWarning: boolean; leaseWarning: boolean; saveWarning: boolean };
  baseBranch?: string;
  agent: string;
  version: number;
  peers?: boolean;
  privateCheckpoint?: boolean;
  preview?: { state: "off" | "starting" | "ready" | "failed"; app?: string; mail?: string };
  changed: number;
  status: "starting" | "running" | "saving" | "ready" | "releasing" | "sleeping" | "archived"
    | "interrupted" | "save_failed" | "cleanup_pending";
}
export const label = (s: Session) => t(`sandbox.${s.status}` as const);
export const active = (s: Session) => ["starting", "running", "saving", "releasing", "cleanup_pending"].includes(s.status);
export const sandboxTarget = (id: string | null) => ({
  content: { kind: "sandbox" as const, sandboxId: id }, session: null,
});
export function openSandbox(id: string | null) {
  useLayoutStore.getState().openTarget(sandboxTarget(id));
}

export async function request<T>(data: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await raw("api/sandbox-sessions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });
  if (data.action === "export" && response.ok && response.headers.get("content-type") === "application/gzip") {
    return await response.blob() as T;
  }
  if (data.action === "list" && [401, 403, 404, 405].includes(response.status)) return null as T;
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.error || data.action === "export") {
    throw new Error(typeof result?.error === "string" ? result.error : t("sandbox.unavailable"));
  }
  return result;
}

interface Compute { provider: string; cpu: number; memoryMib: number; diskMib: number }
interface Catalog {
  profiles?: Record<string, Profile>;
  models?: Record<string, Record<string, string[]>>;
  agents: string[];
  deviceLogin?: string[];
  memberLogin?: string[];
  claudeLogin?: string[];
  googleLogin?: string[];
  googleConnected?: boolean;
  compose?: boolean;
  sessions: Session[];
  compute?: Compute;
  computeByAgent?: Record<string, Compute>;
}
export interface TaskCapabilities {
  schedules?: boolean;
  queues?: boolean;
  targets: { agent: string; kind: string; repo: string }[];
}
export interface Access extends Catalog { tasks?: TaskCapabilities; standalone?: boolean; refresh: () => void; scope: string }
const Context = createContext<Access | null>(null);
export const useSandboxes = () => useContext(Context);

// The broker can be present for just one member. Clear previous results on
// account changes and never let a delayed list response cross a tenant switch.
export function SandboxProvider({ children, standalone = false }: { children: ReactNode; standalone?: boolean }) {
  const scope = useTenantStore(identityScope);
  const ready = useTenantStore(s => s.resolved && !s.notProvisioned && (!s.showPicker || (standalone && !!s.tenant)));
  const [catalog, setCatalog] = useState<(Catalog & { scope: string }) | null>(null);
  const [tick, setTick] = useState(0);
  const [tasks, setTasks] = useState<{ scope: string; value: TaskCapabilities }>();
  useEffect(() => {
    if (!standalone || !ready) return;
    const controller = new AbortController();
    const update = async () => {
      try {
        const res = await raw("api/task-targets", {signal: controller.signal});
        const value = res.ok && await res.json();
        if (!controller.signal.aborted) setTasks(Array.isArray(value?.targets) ? {scope,value} : undefined);
      } catch { /* Retain the last confirmed capability set during a reconnect. */ }
    };
    void update();
    const timer = window.setInterval(update, 60000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [scope, standalone, ready]);
  const notified = useRef(new Set<string>());
  const refresh = useCallback(() => setTick(n => n + 1), []);
  useEffect(() => {
    if (!ready) { setCatalog(null); return; }
    const controller = new AbortController();
    let timer: number;
    async function update() {
      let delay = 15000;
      try {
        const list = await request<Catalog | null>({ action: "list" }, controller.signal);
        if (controller.signal.aborted) return;
        if (!list || !Array.isArray(list.sessions) || !list.agents?.length) {
          setCatalog(null);
          return;
        }
        for (const { turn } of list.sessions) {
          if (!turn?.quiet || turn.cancelling || notified.current.has(turn.request)) continue;
          notified.current.add(turn.request);
          if ("Notification" in window && Notification.permission === "granted") {
            try { new Notification(t("sandbox.quiet_hint"), { tag: "fleet-" + turn.request }); }
            catch { /* Mobile browsers may only support service worker notifications. */ }
          }
        }
        setCatalog({ ...list, scope });
        if (list.sessions.some(active)) delay = 2500;
      } catch {
        if (controller.signal.aborted) return;
        // Keep the composer and any draft mounted across transient outages.
        delay = 10000;
      }
      if (!controller.signal.aborted) timer = window.setTimeout(update, delay);
    }
    void update();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [scope, ready, tick]);
  return <Context.Provider value={ready && catalog?.scope === scope ? { ...catalog, refresh, standalone, tasks: tasks?.scope === scope ? tasks.value : undefined } : null}>
    {children}
  </Context.Provider>;
}

// Run only after the shell has restored the user's saved layout.
export function useSandboxLink(booted: boolean) {
  const access = useSandboxes();
  const link = useRef(new URL(location.href).searchParams.get("sandbox"));
  useEffect(() => {
    if (!booted || !access || !link.current) return;
    const id = link.current;
    link.current = null;
    if (id === "new" || access.sessions.some(s => s.id === id)) {
      openSandbox(id === "new" ? null : id);
      const url = new URL(location.href);
      url.searchParams.delete("sandbox");
      history.replaceState(history.state, "", url);
    }
  }, [access, booted]);
}

export function SandboxStart({ onClose, onWorkspace, seed }: {
  onClose: () => void;
  onWorkspace?: () => void;
  seed?: { prompt: string; title: string; aiOnly?: boolean };
}) {
  const tr = useT();
  const access = useSandboxes();
  const [locked, setLocked] = useState(false);
  if (access?.profiles) return <Modal title={tr("sandbox.new_task")} className="sb-launch" onClose={onClose} lockClose={locked}>
    <TaskLauncher key={access.scope} access={access} setLocked={setLocked}
      seed={seed} workspace={onWorkspace && (() => { onClose(); onWorkspace(); })}
      submit={async body => {
        const result = await request<{ id: string }>(body);
        if (access.scope !== identityScope(useTenantStore.getState())) return;
        access.refresh();
        onClose();
        openSandbox(result.id);
      }} />
  </Modal>;
  return <Modal title={tr("sandbox.launch")} onClose={onClose} className="sb-launch">
    <div className="sb-options">
      <Button icon="cloud" onClick={() => { onClose(); openSandbox(null); }}>{tr("sandbox.new")}</Button>
      {onWorkspace && <Button icon="repo" onClick={() => { onClose(); onWorkspace(); }}>{tr("sandbox.workspace")}</Button>}
    </div>
  </Modal>;
}

const baseViews: RailView[] = ["sessions", "active", "terminals", "workitems", "memo"];
export function sandboxView(id: RailView, access?: Access | null) {
  if (id === "assistant") return Object.values(access?.profiles ?? {}).some(p => p.assistant);
  if (id === "files") return Object.values(access?.profiles ?? {}).some(p => p.inspect);
  const tasks = access?.tasks;
  return baseViews.includes(id) || (id === "autorun" && !!tasks?.queues) || (id === "schedules" && !!tasks?.schedules);
}

export function SandboxRail({ onOpen = openSandbox, view = "sessions" }: {
  onOpen?: (id: string | null) => void;
  view?: "sessions" | "active" | "terminals" | "assistant";
}) {
  const tr = useT();
  const access = useSandboxes();
  const selected = useLayoutStore(s => activePane(s.layout)?.content);
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState("");
  const selectedId = selected?.kind === "sandbox" ? selected.sandboxId : null;
  const status = access?.sessions.find(s => s.id === selectedId)?.status;
  useEffect(() => {
    if (status && view === "sessions") setArchived(status === "archived");
  }, [selectedId, status === "archived", view]);
  if (!access) return null;
  const filter = query.trim().toLocaleLowerCase();
  const repo = (s: Session) => access.profiles?.[s.agent]?.repository ?? "";
  const subset = (s: Session) => view === "active" ? active(s) || s.status === "ready" :
    view === "assistant" ? s.origin === "assistant" :
    view === "terminals" ? access.profiles?.[s.agent]?.engine === "shell" : true;
  const visible = access.sessions.filter(s => subset(s) && (s.status === "archived") === archived &&
    [s.title, s.model, s.agent, s.baseBranch, repo(s), label(s)].join(" ").toLocaleLowerCase().includes(filter))
    .sort((a,b) => b.changed - a.changed);
  const groups = new Map<string, Session[]>();
  for (const s of visible) {
    const key = repo(s);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  const heading = view === "assistant" ? tr("sandbox.chats") : view === "active" ? tr("rail.view.active") : view === "terminals" ? tr("rail.view.terminals") :
    archived ? tr("sandbox.past") : tr(access.standalone ? "ui.repositories" : "sandbox.sessions");
  return <Section id={"sandbox-" + view} title={heading}
    icon={view === "assistant" ? "comment-discussion" : view === "terminals" ? "terminal" : view === "active" ? "pulse" : "repo"} count={visible.length} actions={<>
      {view === "sessions" && <IconButton icon="add" label={tr("sandbox.new")} onClick={() => { setArchived(false); onOpen(null); }} />}
      {view === "sessions" && <IconButton icon={archived ? "arrow-left" : "archive"} label={archived ? tr("sandbox.current") : tr("sandbox.past")}
        onClick={() => { setQuery(""); setArchived(!archived); }} />}
    </>}>
    <input className="sb-filter" type="search" value={query} aria-label={tr("sandbox.filter")}
      placeholder={tr("sandbox.filter")} onChange={e => setQuery(e.target.value)} />
    {!visible.length && <div className="section-empty">{filter ? tr("sandbox.no_results") : archived || view === "assistant" ? tr("sandbox.empty") :
      <Button small variant="ghost" icon="add" onClick={() => onOpen(null)}>{tr("sandbox.new_task")}</Button>}</div>}
    {[...groups].map(([name, items]) => <details key={name} className="sb-group" open>
      <summary><Icon name={name ? "repo" : "folder"} /><span>{name || tr("sandbox.no_repo")}</span><small>{items.length}</small></summary>
      {items.map(s => {
        const current = selected?.kind === "sandbox" && selected.sandboxId === s.id;
        return <div key={s.id} className={"sess-row" + (current ? " sess-row--active" : "")}>
          <Button variant="ghost" className="sess-btn sb-row" title={s.title} aria-current={current} onClick={() => onOpen(s.id)}>
            <Icon name={active(s) ? "loading" : engineIcon(access.profiles?.[s.agent]?.engine ?? (s.agent === "shell" ? "shell" : undefined))} spin={active(s)} />
            <span className="sess-l1">{s.title}
              {access.profiles?.[s.agent] && <small className="sb-row-model">{s.model || s.agent}{s.baseBranch && " · " + s.baseBranch}{s.effort && " · " + s.effort}</small>}
            </span>
            <small>{s.turn?.quiet ? tr("sandbox.quiet") : label(s)}</small>
          </Button>
        </div>;
      })}
    </details>)}
  </Section>;
}
