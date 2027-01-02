import { useId, useRef, useState } from "react";
import { useT } from "../../lib/i18n/index.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ModelCombo } from "../../ui/ModelCombo.tsx";
import type { Access } from "./sessions.tsx";

export interface Profile {
  engine: "codex" | "claude" | "gemini" | "shell" | "command";
  repository?: string;
  access?: "read" | "write";
  peers?: boolean;
  development: boolean;
  inspect?: boolean;
  assistant?: boolean;
  preview: boolean;
}

type Engine = Profile["engine"];
export function TaskLimit({ minutes, choose }: { minutes: number; choose: (value: number) => void }) {
  const tr = useT();
  const options = [...new Set([5, 10, 30, 60, 120, 240, 360, minutes])].sort((a,b) => a-b);
  return <label className="ui-field">
    <span className="ui-field-label">{tr("sandbox.task_limit")}</span>
    <select value={minutes} onChange={event => choose(Number(event.target.value))}>
      {options.map(n => <option key={n} value={n}>
        {n % 60 === 0 ? tr("sandbox.hours", { n: n / 60 }) : tr("sandbox.minutes", { n })}
      </option>)}
    </select>
  </label>;
}

export interface Selection { model: string; effort: string }
const engines: Engine[] = ["codex", "claude", "gemini", "shell", "command"];
const auto = { model: "", effort: "" };
const pretty = (name: string) => name.slice(0, 1).toUpperCase() + name.slice(1);
export function engineIcon(kind?: Engine) {
  return kind === "shell" ? "terminal" : !kind || kind === "command" ? "hubot" : "brand:" + (kind === "gemini" ? "google" : kind);
}

function read(key: string) {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}

function restored(access: Access, agent: string): Selection {
  const kind = access.profiles?.[agent]?.engine;
  const catalog = kind && access.models?.[kind];
  if (!catalog) return auto;
  try {
    const { model, effort } = JSON.parse(read("af.sandbox.choice." + JSON.stringify([access.scope, agent])));
    if (typeof model === "string" && Object.hasOwn(catalog, model)) {
      return { model, effort: catalog[model].includes(effort) ? effort : "" };
    }
  } catch { /* First launch or unavailable storage. */ }
  return auto;
}

export function ModelFields({ access, agent, value, onChange }: {
  access: Access; agent: string; value: Selection; onChange: (next: Selection) => void;
}) {
  const tr = useT();
  const kind = access.profiles?.[agent]?.engine;
  const catalog = kind && access.models?.[kind];
  if (!catalog || !kind || !Object.keys(catalog).length) return null;
  const valid = !value.model || Object.hasOwn(catalog, value.model);
  const levels = valid ? catalog[value.model] ?? [] : [];
  return <div className="sb-model-fields">
    <div className="ui-field">
      <span className="ui-field-label">{tr("sandbox.model")}</span>
      <ModelCombo kind={kind} key={agent} value={value.model}
        options={[["", tr("sandbox.auto_model")], ...Object.keys(catalog).map((id): [string,string] =>
          [id, kind === "claude" ? pretty(id) : id])]}
        onChange={model => onChange({ model, effort: "" })} />
      {!valid && <span role="alert">{tr("sandbox.model_gone")}</span>}
    </div>
    {kind !== "gemini" && <label className="ui-field">
      <span className="ui-field-label">{tr("sandbox.effort")}</span>
      <select value={value.effort} disabled={!levels.length}
        title={!levels.length ? tr("sandbox.choose_model") : undefined}
        onChange={e => onChange({ ...value, effort: e.target.value })}>
        <option value="">{tr("sandbox.auto")}</option>
        {levels.map(level => <option key={level} value={level}>{level === "xhigh" ? tr("sandbox.extra_high") : pretty(level)}</option>)}
      </select>
    </label>}
  </div>;
}

export function AgentSharing({ checked, toggle, needsSleep, disabled }: {
  checked: boolean; toggle: (next: boolean) => void; needsSleep?: boolean; disabled?: boolean;
}) {
  const tr = useT();
  return <label className="sb-peers">
    <input type="checkbox" checked={checked} disabled={disabled || needsSleep}
      onChange={e => toggle(e.target.checked)} />
    <span>{tr("sandbox.peers")}<small>{tr(needsSleep ? "sandbox.peers_sleep" : "sandbox.peers_hint")}</small></span>
  </label>;
}

interface Props {
  access: Access;
  submit: (body: Record<string, unknown>) => Promise<void>;
  workspace?: () => void;
  seed?: { prompt: string; title: string; aiOnly?: boolean };
  setLocked?: (busy: boolean) => void;
}

export function TaskLauncher({ access, submit, workspace, setLocked, seed }: Props) {
  const tr = useT();
  const profiles = access.profiles!;
  const names = access.agents.filter(name => Object.hasOwn(profiles, name) &&
    (!seed?.aiOnly || ["codex", "claude", "gemini"].includes(profiles[name].engine)));
  const pref = "af.sandbox.agent." + access.scope;
  const preferred = (candidates: string[]) => candidates.find(k => profiles[k].development && profiles[k].engine === "codex")
    ?? candidates.find(k => access.memberLogin?.includes(k)) ?? candidates.find(k => profiles[k].engine !== "shell") ?? candidates[0];
  const [agent, setAgent] = useState(() => {
    const choices = seed?.prompt ? names.filter(k => ["codex", "claude", "gemini"].includes(profiles[k].engine)) : names;
    return choices.find(k => k === read(pref)) ?? preferred(choices.length ? choices : names);
  });
  const loginGroup = useId();
  const [connections, setConnections] = useState<Record<string, string>>(() => {
    const initial = profiles[agent];
    return initial ? { [JSON.stringify([initial.repository ?? "", initial.engine])]: agent } : {};
  });
  const [choices, setChoices] = useState<Record<string, Selection>>({});
  const [minutes, setMinutes] = useState<number>();
  const [peers, setPeers] = useState(false);
  const [task, setTask] = useState(seed?.prompt ?? "");
  const [command, setCommand] = useState("");
  const [title, setTitle] = useState(seed?.title ?? "");
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ key: string; request: string } | null>(null);
  const current = profiles[agent];
  if (!current) return <div role="alert">{tr("sandbox.unavailable")}</div>;
  const kind = current.engine;
  const shell = kind === "shell" || kind === "command";
  const input = shell ? command : task;
  const repo = current.repository ?? "";
  const repositories = [...new Set(names.map(k => profiles[k].repository ?? ""))].sort((a,b) => Number(!a) - Number(!b));
  const group = names.filter(k => (profiles[k].repository ?? "") === repo);
  const available = engines.filter(e => group.some(k => profiles[k].engine === e));
  const accounts = group.filter(k => profiles[k].engine === kind);
  const compute = access.computeByAgent?.[agent] ?? access.compute;
  const selection = choices[agent] ?? restored(access, agent);
  const timed = kind !== "shell" && kind !== "command";
  const unavailable = kind === "gemini" && !access.googleConnected;
  const select = (name: string) => {
    setPeers(false);
    setAgent(name);
    const p = profiles[name];
    setConnections({ ...connections, [JSON.stringify([p.repository ?? "", p.engine])]: name });
    setError("");
  };
  const pick = (candidates: string[], repository: string, engine: Engine) => {
    const last = connections[JSON.stringify([repository, engine])];
    select(candidates.includes(last) ? last : preferred(candidates));
  };
  const switchRepo = (next: string) => {
    setBranch("");
    const candidates = names.filter(k => (profiles[k].repository ?? "") === next);
    const same = candidates.filter(k => profiles[k].engine === kind);
    pick(same.length ? same : candidates, next, kind);
  };
  const codexLogins = accounts.filter(k => access.memberLogin?.includes(k));
  const primary = preferred(codexLogins);
  const account = (name: string) => {
    if (!codexLogins.includes(name)) return tr("sandbox.device_account");
    if (name === primary) return tr("sandbox.main_account");
    return codexLogins.length === 2 ? tr("sandbox.other_account") : name;
  };
  const changeLogin = (name: string) => {
    setChoices({ ...choices, [name]: selection });
    select(name);
  };
  const canSubmit = !!input.trim() && input.length <= 16000 && !busy && !unavailable &&
    (!selection.model || Object.hasOwn(access.models?.[kind] ?? {}, selection.model));
  async function launch() {
    if (!canSubmit) return;
    const body = { action: "run", agent, input, title: title.trim() || undefined,
      baseBranch: repo ? branch.trim() || undefined : undefined, ...selection,
      ...(timed && minutes && { maxMinutes: minutes }),
      ...(current.peers && peers && { peers: true }) };
    const key = JSON.stringify(body);
    if (pending.current?.key !== key) pending.current = { key, request: crypto.randomUUID() };
    setError("");
    setBusy(true);
    setLocked?.(true);
    try {
      await submit({ ...body, request: pending.current.request });
      try {
        localStorage.setItem(pref, agent);
        localStorage.setItem("af.sandbox.choice." + JSON.stringify([access.scope, agent]), JSON.stringify(selection));
      } catch { /* Preferences are optional. */ }
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("sandbox.failed"));
    } finally { setBusy(false); setLocked?.(false); }
  }

  return <form className="sb-task" onSubmit={e => { e.preventDefault(); void launch(); }}>
    <div className="sb-task-scroll"><fieldset disabled={busy}>
      <div className="sb-task-top">
        <label className="ui-field">
          <span className="ui-field-label">{tr("sandbox.repository")}</span>
          <select value={repo} onChange={e => switchRepo(e.target.value)}>
            {repositories.map(name => <option key={name} value={name}>{name || tr("sandbox.no_repo")}</option>)}
          </select>
        </label>
        {kind !== "codex" && accounts.length > 1 && <label className="ui-field">
          <span className="ui-field-label">{tr("sandbox.account")}</span>
          <select value={agent} onChange={e => select(e.target.value)}>
            {accounts.map(k => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>}
      </div>
      <div className="sb-engines" role="group" aria-label={tr("sandbox.agent")}>
        {available.map(e => <Button key={e} variant="ghost" aria-pressed={kind === e}
          onClick={() => { if (kind !== e) pick(group.filter(k => profiles[k].engine === e), repo, e); }}>
          <Icon name={engineIcon(e)} />{e === "shell" ? tr("sandbox.shell") : pretty(e)}
        </Button>)}
      </div>
      {kind === "codex" && accounts.length > 1 && <details className="sb-login" key={repo}>
        <summary>
          <Icon name="account" />
          <span>{account(agent)}</span>
          <span className="sb-login-change">{tr("sandbox.change_login")}</span>
          <Icon name="chevron-down" />
        </summary>
        <div role="radiogroup" aria-label={tr("sandbox.codex_login")}>
          {[...codexLogins, ...accounts.filter(k => !codexLogins.includes(k))].map(name =>
            <label key={name}>
              <input type="radio" name={loginGroup} value={name} checked={agent === name}
                onChange={() => changeLogin(name)} />
              <span>{account(name)}
                <small>
                  {!codexLogins.includes(name) ? tr("sandbox.device_hint") :
                    name === primary ? tr("sandbox.main_hint") : tr("sandbox.other_hint")}
                  {accounts.some(k => profiles[k].preview) && " " + tr(profiles[name].preview ? "sandbox.with_preview" : "sandbox.no_preview")}
                </small>
              </span>
            </label>)}
        </div>
      </details>}
      <ModelFields access={access} agent={agent} value={selection}
        onChange={next => setChoices({ ...choices, [agent]: next })} />
      {timed && <TaskLimit minutes={minutes ?? (current.development && repo ? 360 : 10)} choose={setMinutes} />}
      {current.peers && <AgentSharing checked={peers} toggle={setPeers} />}
      <label className="ui-field sb-task-text">
        <span className="ui-field-label">{shell ? tr("sandbox.command") : tr("sandbox.task")}</span>
        <textarea autoFocus rows={5} value={input} maxLength={16000} spellCheck={!shell}
          onChange={e => (shell ? setCommand : setTask)(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
            e.preventDefault(); e.currentTarget.form?.requestSubmit();
          } }}
          placeholder={shell ? tr("sandbox.enter") : tr("sandbox.task_hint")} />
      </label>
      {shell && <Button small variant="ghost" icon="terminal" onClick={() => setCommand("pwd && git --version")}>{tr("sandbox.try")}</Button>}
      <details>
        <summary>{repo ? tr("sandbox.details") : tr("sandbox.task_title")}</summary>
        <div className="sb-task-top">
          <label className="ui-field"><span className="ui-field-label">{tr("sandbox.task_title")}</span>
            <input type="text" value={title} maxLength={100} placeholder={tr("sandbox.title_hint")} onChange={e => setTitle(e.target.value)} /></label>
          {repo && <label className="ui-field"><span className="ui-field-label">{tr("sandbox.branch")}</span>
            <input type="text" value={branch} maxLength={200} placeholder={tr("sandbox.default_branch")} onChange={e => setBranch(e.target.value)} /></label>}
        </div>
        <p>{agent} · {tr("sandbox.info")}</p>
      </details>
      <div className="sb-facts">
        {compute && <span><Icon name="server" />{compute.cpu} CPU · {compute.memoryMib / 1024} GiB RAM</span>}
        {repo && <span><Icon name="repo" />{current.access === "write" ? tr("sandbox.git_write") : tr("sandbox.git_read")}</span>}
        {current.preview && <span><Icon name="globe" />{tr("sandbox.previews")}</span>}
      </div>
      <small>{unavailable ? tr("sandbox.google_setup") : shell ? tr("sandbox.shell_note") :
        kind === "codex" && !access.memberLogin?.includes(agent) ? tr("sandbox.device_login") :
        current.development ? tr("sandbox.trusted") : tr("sandbox.personal")}</small>
      {error && <span role="alert">{error}</span>}
    </fieldset></div>
    <div className="sb-task-actions">
      {workspace && <Button variant="ghost" small icon="repo" disabled={busy} onClick={workspace}>{tr("sandbox.workspace_short")}</Button>}
      <span className="sb-fill" />
      <small>Ctrl / Cmd + Enter</small>
      <Button variant="primary" type="submit" icon="play" disabled={!canSubmit}>
        {busy ? tr("sandbox.starting") : shell ? tr("sandbox.run") : tr("sandbox.start_task")}
      </Button>
    </div>
  </form>;
}
