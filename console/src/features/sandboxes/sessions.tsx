import { TaskLauncher, engineIcon, type Profile } from "./TaskLauncher.tsx";
import { t, useT } from "../../lib/i18n/index.ts";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { raw } from "../../core/api/client.ts";
import { identityScope, useTenantStore } from "../../core/store/tenant.ts";
import { useLayoutStore } from "../../layout/store.ts";
import { activePane } from "../../layout/ops.ts";
import { Section } from "../../ui/Section.tsx";
import { Button, IconButton } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Modal } from "../../ui/Modal.tsx";
import "./sandbox.css";

export interface Session {
  id: string;
  title: string;
  model?: string;
  effort?: string;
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
function open(id: string | null) {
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
export interface Access extends Catalog { refresh: () => void; scope: string }
const Context = createContext<Access | null>(null);
export const useSandboxes = () => useContext(Context);

// The broker can be present for just one member. Clear previous results on
// account changes and never let a delayed list response cross a tenant switch.
export function SandboxProvider({ children }: { children: ReactNode }) {
  const scope = useTenantStore(identityScope);
  const ready = useTenantStore(s => s.resolved && !s.notProvisioned && !s.showPicker);
  const [catalog, setCatalog] = useState<(Catalog & { scope: string }) | null>(null);
  const [tick, setTick] = useState(0);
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
  return <Context.Provider value={ready && catalog?.scope === scope ? { ...catalog, refresh } : null}>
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
      open(id === "new" ? null : id);
      const url = new URL(location.href);
      url.searchParams.delete("sandbox");
      history.replaceState(history.state, "", url);
    }
  }, [access, booted]);
}

export function SandboxStart({ onClose, onWorkspace }: { onClose: () => void; onWorkspace: () => void }) {
  const tr = useT();
  const access = useSandboxes();
  const [locked, setLocked] = useState(false);
  if (access?.profiles) return <Modal title={tr("sandbox.new_task")} className="sb-launch" onClose={onClose} lockClose={locked}>
    <TaskLauncher key={access.scope} access={access} setLocked={setLocked}
      workspace={() => { onClose(); onWorkspace(); }}
      submit={async body => {
        const result = await request<{ id: string }>(body);
        if (access.scope !== identityScope(useTenantStore.getState())) return;
        access.refresh();
        onClose();
        open(result.id);
      }} />
  </Modal>;
  return <Modal title={tr("sandbox.launch")} onClose={onClose} className="sb-launch">
    <div className="sb-options">
      <Button icon="cloud" onClick={() => { onClose(); open(null); }}>{tr("sandbox.new")}</Button>
      <Button icon="repo" onClick={() => { onClose(); onWorkspace(); }}>{tr("sandbox.workspace")}</Button>
    </div>
  </Modal>;
}

export function SandboxRail() {
  const tr = useT();
  const access = useSandboxes();
  const selected = useLayoutStore(s => activePane(s.layout)?.content);
  const [archived, setArchived] = useState(false);
  if (!access) return null;
  const visible = access.sessions.filter(s => (s.status === "archived") === archived).sort((a, b) => b.changed - a.changed);
  return <Section id="sandbox-sessions" title={archived ? tr("sandbox.archives") : tr("sandbox.sessions")}
    icon="cloud" count={visible.length} actions={<>
      <IconButton icon="add" label={tr("sandbox.new")} onClick={() => { setArchived(false); open(null); }} />
      <IconButton icon={archived ? "arrow-left" : "archive"} label={archived ? tr("sandbox.current") : tr("sandbox.past")}
        onClick={() => setArchived(!archived)} />
    </>}>
    {!visible.length && <div className="section-empty">{archived ? tr("sandbox.empty") :
      <Button small variant="ghost" icon="add" onClick={() => open(null)}>{tr("sandbox.start")}</Button>}</div>}
    {visible.map(s => {
      const current = selected?.kind === "sandbox" && selected.sandboxId === s.id;
      return <div key={s.id} className={"sess-row" + (current ? " sess-row--active" : "")}>
        <Button variant="ghost" className="sess-btn sb-row" title={s.title} aria-current={current} onClick={() => open(s.id)}>
          <Icon name={active(s) ? "loading" : engineIcon(access.profiles?.[s.agent]?.engine ?? (s.agent === "shell" ? "shell" : undefined))} spin={active(s)} />
          <span className="sess-l1">{s.title}
            {access.profiles?.[s.agent] && <small className="sb-row-model">{s.model || s.agent}{s.effort && " · " + s.effort}</small>}
          </span>
          <small>{label(s)}</small>
        </Button>
      </div>;
    })}
  </Section>;
}
