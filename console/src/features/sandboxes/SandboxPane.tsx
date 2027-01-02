import { TaskLimit, AgentSharing, TaskLauncher, ModelFields, engineIcon, type Selection } from "./TaskLauncher.tsx";
import { t, useT } from "../../lib/i18n/index.ts";
import { TranscriptTurn } from "../mirror/transcript/TranscriptTurn.tsx";
import { groupTurns } from "../mirror/transcript/model.ts";
import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from "react";
import { identityScope, useTenantStore } from "../../core/store/tenant.ts";
import { useLayoutStore } from "../../layout/store.ts";
import { viewById } from "../../layout/ops.ts";
import { ViewHead } from "../../ui/ViewHead.tsx";
import { Button, IconButton } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useConfirm } from "../../ui/ConfirmProvider.tsx";
import { AssistantContext, usageMarker } from "./SandboxAssistant.tsx";
import { active, label, request, sandboxTarget, SandboxStart, useSandboxes, type Session } from "./sessions.tsx";

interface Task { request: string; input: string; output: string | null; exit: number | null; created: number }
interface Detail extends Session { tasks: Task[]; more?: boolean }

function Exchange({ task, engine, agent, working, draft }: {
  task: Task; engine?: string; agent: string; working: boolean; draft?: (text: string) => void;
}) {
  const tr = useT();
  const output = task.output ?? "";
  const ai = engine === "claude" || engine === "gemini" || engine === "codex";
  // Only the text after the Codex usage footer is a completed assistant
  // message. Keep the preceding CLI transcript available verbatim.
  const marker = task.exit === 0 && usageMarker(engine, output);
  const reply = marker ? output.slice(marker.index + marker[0].length) : output;
  const complete = ai && task.exit === 0 && (marker || engine !== "codex" || !/OpenAI Codex v/.test(output));
  const ts = new Date(task.created);
  const caps = { agentName: agent, userName: tr("sandbox.you") };
  const [prompt] = ai ? groupTurns([{ role: "user", text: task.input, ts: ts.toISOString() }]) : [];
  const [answer] = complete && reply ? groupTurns([{ role: "assistant", text: reply }]) : [];
  return <div>
    {prompt ? <TranscriptTurn turn={prompt} caps={caps} foldWork defaultWorkOpen={false} /> :
      <div className="mirror-turn user"><strong className="mt-who">{caps.userName}</strong><pre>{task.input}</pre></div>}
    {marker && <details className="sb-log"><summary>{tr("sandbox.log")}</summary>
      <pre>{output.slice(0, marker.index + marker[0].length)}</pre></details>}
    {answer ? <TranscriptTurn turn={answer} caps={caps} foldWork defaultWorkOpen={false} /> :
      <div className="mirror-turn assistant">
        <strong className="mt-who">{agent}</strong>
        <pre>{output || (task.exit === null ? tr(working ? "sandbox.working" : "sandbox.unknown") : tr("sandbox.silent"))}</pre>
        <small>{ts.toLocaleString()}{task.exit !== null && " · " + tr("sandbox.exit", { n: task.exit })}</small>
      </div>}
    {draft && answer && <Button small variant="ghost" icon="add" onClick={() => draft(reply)}>{tr("sandbox.delegate")}</Button>}
  </div>;
}
interface Props { paneId: string; id: string | null; headerActions?: ReactNode }
const errorText = (err: unknown) => err instanceof Error ? err.message : t("sandbox.failed");

export function SandboxPane(props: Props) {
  const tr = useT();
  const scope = useTenantStore(identityScope);
  const access = useSandboxes();
  if (access?.profiles && !props.id) return <div className="mirrorview sb-pane">
    <ViewHead actions={props.headerActions}><Icon name="cloud" /><span className="view-title">{tr("sandbox.new_task")}</span></ViewHead>
    <div className="sb-task-page"><TaskLauncher key={scope} access={access} submit={async body => {
      const { id } = await request<{ id: string }>(body);
      if (scope !== identityScope(useTenantStore.getState())) return;
      access.refresh();
      const store = useLayoutStore.getState();
      const view = viewById(store.layout, props.paneId);
      if (view?.content.kind === "sandbox" && !view.content.sandboxId) store.setPaneTarget(props.paneId, sandboxTarget(id));
    }} /></div>
  </div>;
  if (!access) return <div className="section-empty">{tr("sandbox.wait")}</div>;
  return <SessionView key={JSON.stringify([scope, props.id])} {...props} access={access} />;
}

function SessionView({ paneId, id, headerActions, access }: Props & { access: NonNullable<ReturnType<typeof useSandboxes>> }) {
  const { agents, scope, refresh } = access;
  const tr = useT();
  const confirm = useConfirm();
  const [session, setSession] = useState<Detail>();
  const [agent, setAgent] = useState(agents[0]);
  const [peers, setPeers] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [input, setInput] = useState("");
  const [draft, setDraft] = useState("");
  const assistant = session?.origin === "assistant";
  const [minutes, setMinutes] = useState<number>();
  const [selection, setSelection] = useState<Selection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const history = useRef<HTMLDivElement>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const prepend = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (history.current && prepend.current !== null) {
      history.current.scrollTop = history.current.scrollHeight - prepend.current;
      prepend.current = null;
    }
  }, [session?.tasks[0]?.request]);
  async function earlier() {
    const before = session?.tasks[0]?.request;
    if (!before || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await request<Detail>({ action: "get", id, before });
      if (!current() || page.id !== id || !history.current) return;
      follow.current = false;
      prepend.current = history.current.scrollHeight - history.current.scrollTop;
      setSession(latest => latest?.tasks[0]?.request === before ?
        { ...latest, tasks: [...page.tasks, ...latest.tasks], more: page.more } : latest);
    } catch (e) { setError(errorText(e)); }
    finally { setLoadingOlder(false); }
  }
  const follow = useRef(true);
  const retry = useRef<{ key: string; request: string } | null>(null);
  const changed = access.sessions.find(s => s.id === id)?.changed;
  const current = () => scope === identityScope(useTenantStore.getState());
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let timer: number;
    async function load() {
      try {
        const next = await request<Detail>({ action: "get", id }, controller.signal);
        if (controller.signal.aborted) return;
        setSession(prev => {
          const start = next.tasks[0]?.request;
          const overlap = start && prev ? prev.tasks.findIndex(task => task.request === start) : -1;
          return prev && overlap > 0 ? { ...next, tasks: [...prev.tasks.slice(0,overlap), ...next.tasks], more: prev.more } : next;
        });
        if (active(next)) timer = window.setTimeout(load, 1600);
      } catch (e) { if (!controller.signal.aborted) setError(errorText(e)); }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, changed, tick]);
  useEffect(() => {
    if (history.current && follow.current) history.current.scrollTop = history.current.scrollHeight;
  }, [session?.tasks.at(-1)?.created, session?.tasks.at(-1)?.exit, session?.tasks.at(-1)?.output]);

  async function act(action: string) {
    if (busy) return;
    const compose = action === "compose-up" || action === "compose-down";
    if (compose && !await confirm({
      title: tr(action === "compose-up" ? "sandbox.start_services" : "sandbox.stop_services"),
      body: tr("sandbox.compose_warning"), confirmLabel: tr("sandbox.confirm"),
    })) return;
    if (action === "cancel" && !await confirm({ title: tr("sandbox.cancel_task"), danger: true,
      body: tr("sandbox.cancel_hint"), confirmLabel: tr("sandbox.cancel_task") })) return;
    if (action === "discard" && !await confirm({ title: tr("sandbox.discard_title"), danger: true,
      body: tr("sandbox.discard_hint"), confirmLabel: tr("sandbox.discard") })) return;
    if (!current()) return;
    setBusy(true);
    setError("");
    try {
      if (action === "export") {
        const blob = await request<Blob>({ action, id });
        if (!current()) return;
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = "workspace.tar.gz";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        return;
      }
      if (action === "run" || compose || action === "start-app") {
        const options = action === "run" ? { input, ...selection, ...(minutes && { maxMinutes: minutes }), ...(peers && !session?.peers && { peers: true }) } : {};
        const key = JSON.stringify([action, id, agent, options]);
        if (retry.current?.key !== key) retry.current = { key, request: crypto.randomUUID() };
        const result = await request<{ id: string }>({ action, id: id ?? undefined, agent, ...(compose ? { confirm: true } : options), request: retry.current.request });
        if (!current()) return;
        retry.current = null;
        follow.current = true;
        if (action === "run") { setInput(""); setSelection(undefined); setMinutes(undefined); setPeers(false); }
        const store = useLayoutStore.getState();
        const view = viewById(store.layout, paneId);
        if (!id && view?.content.kind === "sandbox" && !view.content.sandboxId) {
          store.setPaneTarget(paneId, sandboxTarget(result.id));
        }
      } else await request({ action, id, ...(action === "cancel" && { request: session?.turn?.request }) });
      if (current()) { refresh(); setTick(t => t + 1); }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  const canRun = !id || (session && (!assistant || access.profiles?.[session.agent]?.assistant) && ["ready", "sleeping"].includes(session.status) && agents.includes(session.agent));
  const selected = session?.agent ?? agent;
  const compute = access.computeByAgent?.[selected] ?? access.compute;
  const profile = access.profiles?.[selected];
  const shell = profile?.engine === "shell" || selected === "shell";
  const title = session?.title ?? (id ? tr("sandbox.loading") : tr("sandbox.new"));
  const lost = session && ["interrupted", "save_failed"].includes(session.status);
  return <div className="mirrorview sb-pane">
    <ViewHead actions={headerActions}>
      <Icon name={engineIcon(profile?.engine ?? (shell ? "shell" : undefined))} />
      <span className="view-title" title={title}>{title}</span>
      {session && canRun && !shell && <Button small variant="ghost" icon="settings-gear"
        aria-expanded={optionsOpen} onClick={() => setOptionsOpen(!optionsOpen)}>{tr("sandbox.exec_settings")}</Button>}
    </ViewHead>
    <div className="sb-toolbar">
      {compute && <span>{tr("sandbox.compute", { provider: compute.provider, cpu: compute.cpu, ram: compute.memoryMib / 1024, disk: compute.diskMib / 1024 })}</span>}
      {!id && <select aria-label={tr("sandbox.agent")} value={agent} disabled={busy} onChange={e => setAgent(e.target.value)}>
        {agents.map(a => <option key={a} value={a}>{a === "shell" ? tr("sandbox.shell") : a}</option>)}
      </select>}
      {session && <>
        <strong>{session.agent}</strong>
        {session.peers && <span title={tr("sandbox.peers_hint")}>{tr("sandbox.peers_on")}</span>}
        {session.model && <span>{session.model}{session.effort && " · " + session.effort}</span>}
        {session.baseBranch && <span title={tr("sandbox.branch")}><Icon name="git-branch" /> {session.baseBranch}</span>}
        <span role="status">{active(session) && <Icon name="loading" spin />} {label(session)}</span>
        <span>{tr("sandbox.checkpoint", { n: session.version })}</span>
        <span className="sb-fill" />
        {session.preview?.state === "starting" && <span>{tr("sandbox.app_starting")}</span>}
        {session.preview?.state === "failed" && <span role="alert">{tr("sandbox.app_failed")}</span>}
        {session.preview?.app && <a target="_blank" rel="noopener noreferrer" href={session.preview.app}>{tr("sandbox.preview_app")}</a>}
        {session.preview?.mail && <a target="_blank" rel="noopener noreferrer" href={session.preview.mail}>{tr("sandbox.preview_mail")}</a>}
        {canRun && session.preview && session.version > 0 &&
          <Button small variant="ghost" disabled={busy} onClick={() => act("start-app")}>
            {tr(session.preview.app ? "sandbox.refresh_app" : "sandbox.start_app")}
          </Button>}
        {canRun && !assistant && !shell && !session.preview && access.compose && session.privateCheckpoint && <>
          <Button small variant="ghost" disabled={busy} onClick={() => act("compose-up")}>{tr("sandbox.start_services")}</Button>
          {session.status === "ready" && <Button small variant="ghost" disabled={busy} onClick={() => act("compose-down")}>{tr("sandbox.stop_services")}</Button>}
        </>}
        {session.status === "ready" && <Button small variant="ghost" icon="debug-pause" disabled={busy} onClick={() => act("sleep")}>{tr("sandbox.sleep")}</Button>}
        {["ready", "sleeping"].includes(session.status) && <Button small variant="ghost" icon="archive" disabled={busy} onClick={() => act("archive")}>{tr("sandbox.archive")}</Button>}
        {session.status === "archived" && <Button small icon="history" disabled={busy} onClick={() => act("restore")}>{tr("sandbox.reopen")}</Button>}
        {session.version > 0 && !session.privateCheckpoint && <IconButton disabled={busy} label={tr("sandbox.download")} icon="cloud-download" onClick={() => act("export")} />}
      </>}
    </div>
    {session?.turn && <div className="sb-toolbar" role="status">
      {session.maxMinutes && <span>{tr("sandbox.task_limit")} · {tr("sandbox.minutes", { n: session.maxMinutes })}</span>}
      {session.turn.lastSave && <span>{tr("sandbox.saved_at", { time: new Date(session.turn.lastSave).toLocaleTimeString() })}</span>}
      {session.turn.quiet && <strong role="alert">{tr("sandbox.quiet_hint")}</strong>}
      {session.turn.leaseWarning && <strong role="alert">{tr("sandbox.lease_warning")}</strong>}
      {session.turn.gitWarning && <strong role="alert">{tr("sandbox.git_warning")}</strong>}
      {session.turn.saveWarning && <strong role="alert">{tr("sandbox.save_warning")}</strong>}
      <span className="sb-fill" />
      {["starting","running"].includes(session.status) && <Button small variant="danger"
        disabled={busy || session.turn.cancelling} onClick={() => act("cancel")}>
        {tr(session.turn.cancelling ? "sandbox.cancelling" : "sandbox.cancel_task")}
      </Button>}
    </div>}
    <div className="sb-history" ref={history} onScroll={({ currentTarget: el }) => {
      follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
    }}>
      {!id && <div className="sb-empty">
        <Icon name="cloud" />
        <strong>{shell ? tr("sandbox.prompt") : tr("sandbox.chat")}</strong>
        <p>{tr("sandbox.info")}</p>
        {access.claudeLogin?.includes(agent) ? <p>{tr("sandbox.claude_login")}</p> :
          access.googleLogin?.includes(agent) ? <p>{access.googleConnected ? tr("sandbox.google_login") : tr("sandbox.google_setup")}</p> :
          access.memberLogin?.includes(agent) ? <p>{tr("sandbox.member_login")}</p> :
          access.deviceLogin?.includes(agent) && <p>{tr("sandbox.device_login")}</p>}
        {shell && <Button small icon="terminal" onClick={() => setInput("pwd && git --version")}>{tr("sandbox.try")}</Button>}
      </div>}
      {session && access.deviceLogin?.includes(session.agent) && session.status === "running" && (!session.version || access.memberLogin?.includes(session.agent)) &&
        <div className="sb-toolbar">{tr("sandbox.device_help")}</div>}
      {session?.more && <Button small className="sb-older" disabled={loadingOlder} onClick={earlier}>
        {tr("sandbox.older")}
      </Button>}
      {session?.tasks.map((task, i) => <Exchange key={task.request || task.created + "-" + i}
        task={task} engine={profile?.engine} agent={session.agent}
        draft={assistant ? setDraft : undefined}
        working={i === session.tasks.length - 1 && active(session)} />)}
    </div>
    {lost && <div className="sb-toolbar">{tr("sandbox.lost")}
      {session.status === "save_failed" && <Button small disabled={busy} onClick={() => act("retry-save")}>{tr("sandbox.save")}</Button>}
      <Button small variant="danger" disabled={busy} onClick={() => act("discard")}>{tr("sandbox.drop")}</Button>
    </div>}
    {error && <div className="sb-toolbar" role="alert">{error}
      <Button small onClick={() => { setError(""); setTick(t => t + 1); refresh(); }}>{tr("sandbox.refresh")}</Button>
    </div>}
    {draft && <SandboxStart seed={{prompt:draft, title:"", aiOnly:true}} onClose={() => setDraft("")} />}
    {canRun && <form className="sb-composer" onSubmit={e => { e.preventDefault(); if (input.trim() && input.length <= 16000) void act("run"); }}>
      {optionsOpen && session?.maxMinutes && <TaskLimit minutes={minutes ?? session.maxMinutes} choose={setMinutes} />}
      {optionsOpen && session && <ModelFields access={access} agent={session.agent} onChange={setSelection}
        value={selection ?? { model: session.model ?? "", effort: session.effort ?? "" }} />}
      {optionsOpen && session && profile?.peers && !session.peers && <AgentSharing checked={peers} toggle={setPeers}
        disabled={busy} needsSleep={session.status === "ready" && profile.engine !== "claude"} />}
      {assistant && <AssistantContext disabled={busy} append={text => setInput(t => [t,text].filter(Boolean).join("\n\n"))} />}
      {input.length > 16000 && <small role="alert">{tr("sandbox.too_long")}</small>}
      <textarea aria-label={shell ? tr("sandbox.command") : tr("sandbox.message")} maxLength={16000} rows={3} value={input} disabled={busy}
        placeholder={shell ? tr("sandbox.enter") : tr("sandbox.send_message")} onChange={e => setInput(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
          e.preventDefault(); e.currentTarget.form?.requestSubmit();
        } }} />
      <div>{session && !shell ? <Button small variant="ghost" icon="chevron-down" aria-expanded={optionsOpen} onClick={() => setOptionsOpen(!optionsOpen)}>
        {selection?.model || session.model || tr("sandbox.auto_model")} · {selection?.effort ?? session.effort ?? tr("sandbox.auto")}
      </Button> : <small>Ctrl / ⌘ + Enter</small>}
        <Button variant="primary" icon="send" type="submit" disabled={busy || !input.trim() || input.length > 16000}>{shell ? tr("sandbox.run") : tr("sandbox.send")}</Button>
      </div>
    </form>}
  </div>;
}
