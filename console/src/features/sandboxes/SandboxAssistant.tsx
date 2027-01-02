import { useRef, useState } from "react";
import { identityScope, useTenantStore } from "../../core/store/tenant.ts";
import { useT } from "../../lib/i18n/index.ts";
import { Button } from "../../ui/Button.tsx";
import { factTitle } from "../assistant/facts.ts";
import type { Fact } from "../assistant/api.ts";
import { ModelFields, type Selection } from "./TaskLauncher.tsx";
import { active, label, openSandbox, request, useSandboxes, type Session } from "./sessions.tsx";

export function usageMarker(engine: string | undefined, output: string) {
  return engine === "codex" && /\ntokens used\r?\n[\d,]+\r?\n(?=\S)/.exec(output);
}

export function finalText(engine: string | undefined, output: string) {
  const marker = usageMarker(engine, output);
  if (marker) return output.slice(marker.index + marker[0].length);
  return engine === "codex" && /OpenAI Codex v/.test(output) ? "" : output;
}

interface ContextProps {
  facts?: Fact[];
  disabled: boolean;
  append: (text: string) => void;
}

// Put selected material in the visible composer. A read never sends it to a model.
export function AssistantContext({ facts, disabled, append }: ContextProps) {
  const access = useSandboxes();
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!access) return null;
  const { profiles, scope } = access;
  const rows = access.sessions.filter(s => s.origin !== "assistant" && s.status !== "archived" &&
    ["codex","claude","gemini"].includes(profiles?.[s.agent]?.engine ?? "")).sort((a,b) => b.changed - a.changed);
  const status = (s: Session) => [s.title, s.agent, label(s), s.baseBranch].filter(Boolean).join(" · ");
  async function include(id: string) {
    setFailed(false);
    if (id === "status") {
      const items = [...(facts ?? []).slice(0,10).map(factTitle), ...rows.slice(0,20).map(status)];
      append(tr("sandbox.context_label") + "\n" + items.map(item => "- " + item.slice(0,250)).join("\n"));
      return;
    }
    const row = rows.find(s => s.id === id);
    if (!row || active(row) || identityScope(useTenantStore.getState()) !== scope) return;
    setBusy(true);
    try {
      const res = await request<Session & {tasks: {exit:number|null; output?:string}[]}>({action:"get",id});
      if (identityScope(useTenantStore.getState()) !== scope) return;
      const task = res.tasks.at(-1);
      const text = task?.exit === 0 && finalText(profiles?.[row.agent]?.engine,task.output ?? "");
      if (!text || res.id !== row.id || res.agent !== row.agent) setFailed(true);
      else append(tr("sandbox.context_label") + "\n" + status(row) + "\n" + text.slice(0,8000) + (text.length > 8000 ? "…" : ""));
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  if (!rows.length && !facts?.length) return null;
  return <div className="sb-context">
    <select aria-label={tr("sandbox.include")} disabled={disabled || busy} value="" onChange={e => void include(e.target.value)}>
      <option value="" disabled>{tr(busy ? "sandbox.loading" : "sandbox.include")}</option>
      <option value="status">{tr("sandbox.overview")}</option>
      <optgroup label={tr("sandbox.last_reply")}>
        {rows.filter(s => !active(s)).map(s => <option key={s.id} value={s.id}>{status(s)}</option>)}
      </optgroup>
    </select>
    {failed && <small role="alert">{tr("sandbox.no_reply")}</small>}
  </div>;
}

export function SandboxAssistant({ hidden, facts }: { hidden: boolean; facts?: Fact[] }) {
  const tr = useT();
  const access = useSandboxes();
  const [choice, choose] = useState("");
  const [selection, setSelection] = useState<Selection>({model:"",effort:""});
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const retry = useRef<{ key:string; request:string } | null>(null);
  if (!access || hidden) return null;
  const { profiles, scope, refresh } = access;
  const chats = access.sessions.filter(s => s.origin === "assistant" && s.status !== "archived")
    .sort((a,b) => b.changed - a.changed);
  const options = access.agents.filter(name => profiles?.[name]?.assistant);
  const agent = choice || options[0];
  const available = options.includes(agent) && (profiles?.[agent]?.engine !== "gemini" || access.googleConnected);
  const ready = available && !!text.trim() && text.length <= 16000 && !busy;
  async function send() {
    if (!ready || scope !== identityScope(useTenantStore.getState())) return;
    setBusy(true);
    setError("");
    try {
      const body = {action:"run", assistant:true, agent, ...selection, input:text};
      const key = JSON.stringify(body);
      if (retry.current?.key !== key) retry.current = {key, request:crypto.randomUUID()};
      const result = await request<{id:string}>({...body, request:retry.current.request});
      if (scope !== identityScope(useTenantStore.getState())) return;
      retry.current = null;
      setText("");
      refresh();
      openSandbox(result.id);
    } catch (e) { setError(e instanceof Error ? e.message : tr("sandbox.failed")); }
    finally { setBusy(false); }
  }
  return <div className="asstmain-body">
    <section className="sb-ask">
      <h3>{tr("sandbox.ask")}</h3>
      <p className="asstmain-faint">{tr("sandbox.ask_hint")}</p>
      <form className="sb-composer" onSubmit={e => { e.preventDefault(); void send(); }}>
        <fieldset disabled={busy}>
          <label className="ui-field">{tr("sandbox.agent")}
            <select value={agent ?? ""} onChange={e => {choose(e.target.value); setSelection({model:"", effort:""});}}>
              {options.map(name => <option key={name}>{name}</option>)}
            </select>
          </label>
          {agent && <ModelFields access={access} agent={agent} value={selection} onChange={setSelection} />}
          <textarea rows={6} aria-label={tr("sandbox.message")} placeholder={tr("sandbox.ask_example")}
            value={text} maxLength={16000} onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault(); e.currentTarget.form?.requestSubmit();
            } }} />
          <AssistantContext facts={facts} disabled={busy} append={value => setText(t => [t,value].filter(Boolean).join("\n\n"))} />
          {!available && <small role="alert">{tr("sandbox.unavailable")}</small>}
          {text.length > 16000 && <small role="alert">{tr("sandbox.too_long")}</small>}
          {error && <small role="alert">{error}</small>}
          <Button type="submit" icon="send" variant="primary" disabled={!ready}>{tr("sandbox.send")}</Button>
        </fieldset>
      </form>
      {!!chats.length && <h3>{tr("sandbox.chats")}</h3>}
      {chats.slice(0,8).map(s => <Button key={s.id} variant="ghost" icon="comment-discussion" onClick={() => openSandbox(s.id)}>
        {s.title} · {s.agent} · {label(s)}
      </Button>)}
    </section>
  </div>;
}
