import { useState } from "react";
import { raw } from "../../core/api/client.ts";
import { useT } from "../../lib/i18n/index.ts";
import { Button } from "../../ui/Button.tsx";
import { Modal } from "../../ui/Modal.tsx";
import { useSandboxes } from "./sessions.tsx";

export function ScheduleStart({ onCreated }: { onCreated: () => void }) {
  const access = useSandboxes();
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [agent, setAgent] = useState("");
  const [cadence, setCadence] = useState("daily");
  const [clock, setClock] = useState("09:00");
  const targets = access?.tasks?.targets ?? [];
  const target = targets.find(t => t.agent === agent);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const engine = target && access?.profiles?.[target.agent]?.engine;
  const models = Object.keys((engine && access?.models?.[engine]) || {});
  if (!access?.standalone || !access.tasks?.schedules) return null;

  async function save(form: HTMLFormElement) {
    if (!target || busy) return;
    const data = new FormData(form);
    const [h,m] = clock.split(":").map(Number);
    const spec = cadence === "cron" ? data.get("cron") : cadence === "hourly" ? "0 * * * *" :
      [m,h,"*","*",cadence === "weekdays" ? "1-5" : "*"].join(" ");
    setBusy(true);
    setError("");
    try {
      const response = await raw("api/schedules", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spec_kind: "cron", spec, tz: zone, spec_label: data.get("label"),
          agent_kind: target.kind, repo: target.repo, model: data.get("model"), prompt: data.get("prompt"),
          session_mode: "new", wake_policy: "wake", stop_after_run: true, show_in_sessions: true }),
      });
      const result = await response.json();
      if (response.status !== 201 || !result.id) {
        setError(result.error?.message || tr("sandbox.schedule_error"));
        return;
      }
      setOpen(false);
      onCreated();
    } catch { setError(tr("sandbox.schedule_error")); }
    finally { setBusy(false); }
  }
  return <>
    <Button small variant="ghost" icon="add" disabled={!targets.length} onClick={() => {
      setOpen(true); setError(""); setAgent(""); setCadence("daily"); setClock("09:00");
    }}>{tr("sandbox.schedule_add")}</Button>
    {open && <Modal title={tr("sandbox.schedule_add")} onClose={() => setOpen(false)} lockClose={busy} className="sb-launch">
      <form className="sb-task" onSubmit={e => { e.preventDefault(); void save(e.currentTarget); }}>
        <div className="sb-task-scroll"><fieldset disabled={busy}>
          <label className="ui-field">{tr("sandbox.schedule_label")}<input name="label" required maxLength={80} /></label>
          <div className="sb-task-top">
            <label className="ui-field">{tr("sandbox.agent")}
              <select required value={agent} onChange={e => setAgent(e.target.value)}>
                <option value="">—</option>
                {targets.map(t => <option value={t.agent} key={t.agent}>{t.agent} · {t.repo || tr("sandbox.no_repo")}</option>)}
              </select>
            </label>
            <label className="ui-field">{tr("sandbox.model")}
              <select name="model" key={agent}>
                <option value="">{tr("sandbox.schedule_default")}</option>
                {models.map(x => <option key={x} value={x}>{x}</option>)}
              </select>
            </label>
          </div>
          <div className="sb-task-top">
            <label className="ui-field">{tr("sandbox.schedule_repeat")}
              <select value={cadence} onChange={e => setCadence(e.target.value)}>
                {(["daily","weekdays","hourly","cron"] as const).map(k =>
                  <option key={k} value={k}>{tr(`sandbox.schedule_${k}`)}</option>)}
              </select>
            </label>
            {cadence === "cron" ? <label className="ui-field">{zone}
              <input name="cron" required placeholder="0 9 * * 1-5" />
            </label> : cadence !== "hourly" ? <label className="ui-field">{zone}
              <input type="time" required value={clock} onChange={e => setClock(e.target.value)} />
            </label> : <small>{zone}</small>}
          </div>
          <label className="ui-field sb-task-text">{tr("sandbox.schedule_task")}
            <textarea name="prompt" rows={4} required maxLength={15000} />
          </label>
          <small>{tr("sandbox.schedule_cost")}</small>
          {error && <div role="alert">{error}</div>}
        </fieldset></div>
        <div className="sb-task-actions"><Button variant="primary" type="submit" disabled={!target || busy}>{tr("sandbox.schedule_save")}</Button></div>
      </form>
    </Modal>}
  </>;
}
