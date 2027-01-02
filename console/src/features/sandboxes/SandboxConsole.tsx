import { useEffect, useRef, useState } from "react";
import { identityScope, useTenantStore } from "../../core/store/tenant.ts";
import { assistantTarget } from "../assistant/open.ts";
import { useLayoutStore } from "../../layout/store.ts";
import { activePane, allViews } from "../../layout/ops.ts";
import { useT } from "../../lib/i18n/index.ts";
import { useIsMobile } from "../../lib/device.ts";
import { useLayoutButtons } from "../../app/wsbar/useLayoutButtons.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { PaneHost } from "../panes/PaneHost.tsx";
import { useSessionsStore } from "../sessions/store.ts";
import { useLaunchSeed } from "../repos/store.ts";
import { Modal } from "../../ui/Modal.tsx";
import { SandboxStart, active, label, sandboxTarget, useSandboxes, type Access } from "./sessions.tsx";

// A memo or work item can open Start too. Never send its draft to a
// shell, or silently skip an inbox assignment check or file transfer.
export function SandboxStartHost() {
  const tr = useT();
  const scope = useTenantStore(identityScope);
  const access = useSandboxes();
  const tick = useSessionsStore(s => s.startTick);
  const seen = useRef(tick);
  const [draft, setDraft] = useState<{ scope: string; prompt: string; title: string; blocked: boolean }>();
  useEffect(() => {
    if (seen.current === tick) return;
    seen.current = tick;
    const seed = useLaunchSeed.getState();
    const blocked = !!(seed.inboxItemId || seed.inboxMemoId || seed.handoffId || seed.handoffOfferId ||
      seed.attachments.length || seed.space || seed.onLaunched || useSessionsStore.getState().startStage);
    setDraft({ scope, prompt: seed.prompt, title: seed.title, blocked });
    seed.clear();
  }, [tick, scope]);
  useEffect(() => () => { useLaunchSeed.getState().clear(); setDraft(undefined); }, [scope]);
  if (!draft || draft.scope !== scope) return null;
  const close = () => setDraft(undefined);
  if (draft.blocked || !access?.profiles) return <Modal title={tr("sandbox.new_task")} onClose={close}>
    <p className="sb-options">{tr(draft.blocked ? "sandbox.unsupported_launch" : "sandbox.unavailable")}</p>
  </Modal>;
  return <SandboxStart key={tick} seed={draft} onClose={close} />;
}

export function SandboxBar() {
  const tr = useT();
  const access = useSandboxes();
  const mobile = useIsMobile();
  const { splitRightBtn, splitDownBtn, closeAllBtn } = useLayoutButtons(mobile);
  const current = useLayoutStore(s => activePane(s.layout)?.content);
  const session = current?.kind === "sandbox" && access?.sessions.find(s => s.id === current.sandboxId);
  const ready = session && (active(session) || session.status === "ready");
  return <div className="wsbar">
    {session && <>
      <span className={"ws-dot " + (ready ? "ws-dot--on" : "ws-dot--off")}>●</span>
      <span className="ws-state">{label(session)}</span>
    </>}
    <Button variant="ghost" className="ws-split ws-newsession" disabled={!access}
      aria-label={tr("wsbar.start_here")} title={tr("sandbox.new_task")}
      onClick={() => useSessionsStore.getState().openStart()}>
      <Icon name="add" /><span className="ws-lbl">{tr("wsbar.start_here")}</span>
    </Button>
    <span className="ws-panes" role="group" aria-label={tr("wsbar.panes_aria")}>
      {splitRightBtn}{splitDownBtn}{closeAllBtn}
    </span>
    <span className="ws-spacer" />
    {session && !mobile && <span className="sb-current">
      {session.baseBranch && <><Icon name="git-branch" /> {session.baseBranch} · </>}
      {session.model || session.agent}
    </span>}
    {session && session.preview?.app && <a className="ws-preview-btn" href={session.preview.app} target="_blank" rel="noopener noreferrer">
      <Icon name="globe" /> {tr("sandbox.preview_app")}
    </a>}
  </div>;
}

export function SandboxPanes({ booted }: { booted: boolean }) {
  const tr = useT();
  const access = useSandboxes();
  const [timeout, setTimeoutReached] = useState(false);
  useEffect(() => {
    if (access) return;
    const timer = window.setTimeout(() => setTimeoutReached(true), 8000);
    return () => window.clearTimeout(timer);
  }, [access]);
  if (!booted || !access) return <div className="sb-empty" role="status">
    {timeout ? <>{tr("sandbox.unavailable")} <Button onClick={() => location.reload()}>{tr("sandbox.refresh")}</Button></> : tr("sandbox.wait")}
  </div>;
  return <SessionPanes key={access.scope} access={access} />;
}

// App owns layout persistence and browser history. Scope deep links to a
// verified membership after its layout loads, before mounting any panes.
function SessionPanes({ access }: { access: Access }) {
  const [ready, setReady] = useState(false);
  const current = useLayoutStore(s => activePane(s.layout)?.content);
  const started = useRef(false);
  useEffect(() => {
    if (started.current || identityScope(useTenantStore.getState()) !== access.scope) return;
    const timer = window.setTimeout(() => {
      if (identityScope(useTenantStore.getState()) !== access.scope) return;
      started.current = true;
      const store = useLayoutStore.getState();
      const url = new URL(location.href);
      const link = url.searchParams.get("sandbox") ?? url.searchParams.get("session");
      const ids = new Set(access.sessions.map(s => s.id));
      const latest = access.sessions.filter(s => s.status !== "archived").sort((a,b) => b.changed - a.changed)[0];
      const target = link === "assistant" ? assistantTarget : sandboxTarget(link ? (ids.has(link) ? link : null) : latest?.id ?? null);
      const views = allViews(store.layout);
      if (!views.length || views.some(v => v.content.kind !== "assistant" && (v.content.kind !== "sandbox" || (v.content.sandboxId && !ids.has(v.content.sandboxId))))) {
        store.initSinglePane(target.content, null, null, store.layout.mode ?? "split");
      } else if (link) store.openTarget(target);
      setReady(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [access]);
  useEffect(() => {
    if (!ready) return;
    const url = new URL(location.href);
    url.searchParams.delete("session");
    if (current?.kind === "sandbox") url.searchParams.set("sandbox", current.sandboxId ?? "new");
    else if (current?.kind === "assistant") url.searchParams.set("sandbox", "assistant");
    else url.searchParams.delete("sandbox");
    history.replaceState(history.state, "", url);
  }, [current, ready]);
  return ready ? <PaneHost /> : null;
}
