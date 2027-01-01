/// <reference types="vite/client" />
import { useEffect, useRef, useState } from "react";
import { identityScope, useTenantStore } from "../../core/store/tenant.ts";
import { clearLocalState, rel } from "../../core/api/client.ts";
import { releasePushForSignOut } from "../push/webPush.ts";
import { LOCALES, THEMES, useSettings, setSetting } from "../../lib/settings.ts";
import { Modal } from "../../ui/Modal.tsx";
import { useLayoutStore } from "../../layout/store.ts";
import { activeCell, activePane, allViews } from "../../layout/ops.ts";
import { useT } from "../../lib/i18n/index.ts";
import { useIsMobile } from "../../lib/device.ts";
import { Button, IconButton } from "../../ui/Button.tsx";
import { AuthExpiredModal } from "../auth/AuthExpiredModal.tsx";
import { NotProvisioned } from "../auth/NotProvisioned.tsx";
import { PaneHost } from "../panes/PaneHost.tsx";
import { SandboxRail, sandboxTarget, useSandboxes, type Access } from "./sessions.tsx";

export function SandboxConsole() {
  const tr = useT();
  const access = useSandboxes();
  const tenant = useTenantStore();
  const init = useRef(false);
  const [timeout, setTimeoutReached] = useState(false);
  useEffect(() => {
    if (!init.current) {
      init.current = true;
      void useTenantStore.getState().init();
    }
    const timer = window.setTimeout(() => setTimeoutReached(true), 8000);
    return () => window.clearTimeout(timer);
  }, []);
  if (tenant.notProvisioned) return <NotProvisioned />;
  return <>
    {access ? <ConsoleLayout key={access.scope} access={access} /> :
      <div className="sb-empty" role="status">
        {timeout ? <>{tr("sandbox.unavailable")} <Button onClick={() => location.reload()}>{tr("sandbox.refresh")}</Button></> : tr("sandbox.wait")}
        <TenantSelect />
      </div>}
    <AuthExpiredModal />
  </>;
}

function TenantSelect() {
  const { tenant, tenants, select } = useTenantStore();
  return tenants.length > 1 ? <select value={tenant} onChange={e => void select(e.target.value)}>
    {tenants.map(t => <option key={t.slug} value={t.slug}>{t.name || t.slug}</option>)}
  </select> : null;
}

function Account() {
  const tr = useT();
  const settings = useSettings();
  const who = useTenantStore(s => s.whoami);
  const [open, setOpen] = useState(false);
  return <>
    <IconButton icon="account" label={tr("sandbox.account_menu")} onClick={() => setOpen(true)} />
    {open && <Modal title={tr("sandbox.account_menu")} onClose={() => setOpen(false)}>
      <div className="sb-options">
        <strong>{who?.email || who?.user}</strong>
        <label className="ui-field">{tr("settings.language")}
          <select value={settings.locale} onChange={e => setSetting("locale", e.target.value as typeof settings.locale)}>
            {LOCALES.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>
        </label>
        <label className="ui-field">{tr("display.theme")}
          <select value={settings.theme} onChange={e => setSetting("theme", e.target.value as typeof settings.theme)}>
            {THEMES.map(t => <option key={t.id} value={t.id}>{tr(t.labelKey)}</option>)}
          </select>
        </label>
        {who?.auth_mode === "oauth" && <Button icon="sign-out" onClick={async () => {
          await releasePushForSignOut().catch(() => {});
          clearLocalState();
          location.assign(rel("oauth2/logout"));
        }}>{tr("topbar.logout")}</Button>}
      </div>
    </Modal>}
  </>;
}

function ConsoleLayout({ access }: { access: Access }) {
  const tr = useT();
  const mobile = useIsMobile();
  const [folded, setFolded] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [ready, setReady] = useState(false);
  const layout = useLayoutStore(s => s.layout);
  const store = useLayoutStore.getState();
  const current = activePane(layout)?.content;
  const started = useRef(false);
  const show = mobile ? drawer : !folded;
  const open = (id: string | null) => {
    store.openTarget(sandboxTarget(id));
    setDrawer(false);
  };
  useEffect(() => {
    if (started.current || identityScope(useTenantStore.getState()) !== access.scope) return;
    started.current = true;
    const store = useLayoutStore.getState();
    const url = new URL(location.href);
    const link = url.searchParams.get("sandbox");
    const ids = new Set(access.sessions.map(s => s.id));
    const latest = access.sessions.filter(s => s.status !== "archived").sort((a,b) => b.changed - a.changed)[0];
    const initial = link === "new" ? null : link && ids.has(link) ? link : latest?.id ?? null;
    store.loadMode(useTenantStore.getState().tenant, "tabs");
    const views = allViews(useLayoutStore.getState().layout);
    if (!views.length || views.some(v => v.content.kind !== "sandbox" || (v.content.sandboxId && !ids.has(v.content.sandboxId)))) {
      store.initSinglePane(sandboxTarget(initial).content, null, null, "tabs");
    } else if (link) store.openTarget(sandboxTarget(initial));
    setReady(true);
  }, [access]);
  useEffect(() => {
    if (!ready || current?.kind !== "sandbox") return;
    const url = new URL(location.href);
    url.searchParams.delete("session");
    url.searchParams.set("sandbox", current.sandboxId ?? "new");
    history.replaceState({ ...history.state, scope: access.scope, layout }, "", url);
  }, [current, ready, layout, access.scope]);
  useEffect(() => {
    const navigate = (event: PopStateEvent) => {
      const previous = event.state;
      if (previous?.scope === access.scope && previous.layout &&
          allViews(previous.layout).every(view => view.content.kind === "sandbox")) {
        useLayoutStore.getState().setFromHistory(previous.layout);
      }
    };
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawer(false); };
    window.addEventListener("popstate", navigate);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("popstate", navigate);
      window.removeEventListener("keydown", close);
    };
  }, [access]);
  if (!ready) return null;
  return <div className="app-shell sb-console">
    <header className="sb-heading">
      <IconButton icon={mobile ? "menu" : "layout-sidebar-left"} label={tr("sandbox.list")}
        aria-expanded={show} onClick={() => mobile ? setDrawer(!drawer) : setFolded(!folded)} />
      <strong>Agent Fleet</strong>
      <TenantSelect />
      <span className="sb-fill" />
      {!mobile && <>
        <IconButton icon="split-horizontal" label={tr("sandbox.split_right")} onClick={store.splitRight} />
        <IconButton icon="split-vertical" label={tr("sandbox.split_down")} onClick={() => store.splitDown(activeCell(layout)!.id)} />
      </>}
      <Account />
      <Button variant="primary" icon="add" onClick={() => open(null)}>{tr("sandbox.new_task")}</Button>
    </header>
    <div className="app-body">
      {mobile && drawer && <button type="button" aria-label={tr("sandbox.close_list")} className="sb-backdrop" onClick={() => setDrawer(false)} />}
      <nav className={"sb-nav" + (mobile ? " sb-drawer" : "")} hidden={!show}>
        <SandboxRail onOpen={open} />
      </nav>
      <main className="app-main"><PaneHost /></main>
    </div>
  </div>;
}
