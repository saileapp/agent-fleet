const $ = id => document.getElementById(id);
const form = document.querySelector("form");
const tenant = new URLSearchParams(location.search).get("tenant");
let current, busy = false, revision, retry;
function text(tag, value) {
  const el = document.createElement(tag);
  el.textContent = value;
  return el;
}

async function api(data) {
  const response = await fetch("./api/sandbox-sessions", {
    method: "POST",
    headers: {"Content-Type":"application/json", ...(tenant ? {"X-AF-Tenant": tenant} : {})},
    body: JSON.stringify(data),
  });
  if (response.ok && data.action === "export") return response.blob();
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new Error("Sandbox service unavailable. Check your Fleet login and broker configuration.");
  }
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.message || value.error || "Request failed");
  return value;
}

const actions = {
  ready: ["sleep", "archive"], sleeping: ["archive"], archived: ["restore"],
  interrupted: ["discard"], save_failed: ["retry-save", "discard"],
};
const labels = {
  sleep:"Sleep now", archive:"Archive", restore:"Reopen", "retry-save":"Retry save",
  discard:"Discard unsaved changes", export:"Download checkpoint",
};
function button(label, handle) {
  const b = text("button", label);
  b.onclick = handle;
  return b;
}
function draw(s) {
  $("title").textContent = s?.title ?? "New session";
  $("status").textContent = s?.status.replaceAll("_"," ") ?? "";
  $("picker").hidden = !!s;
  form.hidden = !!s && !["ready","sleeping"].includes(s.status);
  $("send").disabled = busy || !$("agent").value;
  $("info").textContent = s ? s.agent + " · Checkpoint " + s.version : "Choose a profile and send a task to start an isolated sandbox.";
  if (s && ["interrupted","save_failed"].includes(s.status)) {
    $("info").textContent += " · Changes since the last checkpoint may be lost. Automatic cleanup is paused until the provider lifetime expires.";
  }
  const next = [...(actions[s?.status] ?? [])];
  if (s?.version) next.push("export");
  $("actions").replaceChildren(...next.map(key => button(labels[key], () => change(key))));
  const key = s ? s.id + s.status + s.changed : "";
  if (revision === key) return;
  revision = key;
  $("history").replaceChildren();
  for (const task of s?.tasks ?? []) {
    const result = task.exit === null ? "No confirmed result" : "Exit " + task.exit;
    $("history").append(text("strong", task.input), text("pre", task.output || result),
      text("small", new Date(task.created).toLocaleString() + " · " + result));
  }
}
async function refresh() {
  if (busy) return;
  const id = current;
  try {
    const list = await api({action:"list"});
    const session = id ? await api({action:"get",id}) : null;
    if (id !== current || busy) return;
    const agent = $("agent");
    const selected = agent.value;
    agent.replaceChildren(...list.agents.map(a => new Option(a,a)));
    if (list.agents.includes(selected)) agent.value = selected;
    $("sessions").replaceChildren(...list.sessions.sort((a,b) => b.changed - a.changed).map(s => {
      const b = button("",() => select(s.id));
      b.append(text("span",s.title), text("small",s.agent + " · " + s.status.replaceAll("_"," ")));
      b.setAttribute("aria-current", String(id === s.id));
      return b;
    }));
    draw(session);
  } catch (error) { $("error").textContent = error.message; }
}
function select(id) {
  if (busy) return;
  current = id;
  retry = null;
  $("error").textContent = "";
  $("input").value = "";
  form.hidden = true;
  $("actions").replaceChildren();
  refresh();
}
async function change(action) {
  if (busy) return;
  if (action === "discard" && !confirm("Discard changes since the last successful checkpoint?")) return;
  busy = true;
  $("send").disabled = true;
  $("error").textContent = "";
  try {
    const data = {action, id:current};
    if (action === "run") {
      data.input = $("input").value;
      data.agent = $("agent").value;
      const key = JSON.stringify(data);
      if (retry?.key !== key) retry = { key, request:crypto.randomUUID() };
      data.request = retry.request;
    }
    const result = await api(data);
    if (action === "export") {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(result);
      a.download = "workspace.tar.gz";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } else if (action === "run") {
      current = result.id;
      retry = null;
      $("input").value = "";
    }
  } catch (error) { $("error").textContent = error.message; }
  finally { busy = false; await refresh(); }
}
$("new").onclick = () => select(undefined);
form.onsubmit = event => { event.preventDefault(); change("run"); };
refresh();
setInterval(() => { if (current && !document.hidden) refresh(); }, 3000);
