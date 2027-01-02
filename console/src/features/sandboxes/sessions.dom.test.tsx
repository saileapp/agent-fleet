import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "../../lib/i18n/index.ts";
import { WsBar } from "../../app/WsBar.tsx";
import { useTenantStore } from "../../core/store/tenant.ts";
import { useWorkspaceStore } from "../../core/store/workspace.ts";
import { useLayoutStore } from "../../layout/store.ts";
import { activePane } from "../../layout/ops.ts";
import { ConfirmProvider } from "../../ui/ConfirmProvider.tsx";
import { ToastProvider } from "../../ui/ToastProvider.tsx";
import { SandboxStartHost } from "./SandboxConsole.tsx";
import { useSessionsStore } from "../sessions/store.ts";
import { useLaunchSeed } from "../repos/store.ts";
import { SandboxAssistant, finalText } from "./SandboxAssistant.tsx";
import { SandboxPane } from "./SandboxPane.tsx";
import { SandboxProvider, SandboxRail, useSandboxLink } from "./sessions.tsx";

const id = "ba8aa330-b661-471e-9153-fe2fb370bffe";
const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;
let host: HTMLDivElement;

function Shell({ assistant }: {assistant?: boolean}) {
  useSandboxLink(true);
  const view = useLayoutStore(s => activePane(s.layout));
  return <>
    <WsBar />
    {assistant && <SandboxAssistant hidden={false} />}
    <SandboxRail />
    {view?.content.kind === "sandbox" && <SandboxPane paneId={view.id} id={view.content.sandboxId} />}
  </>;
}
async function mount(enabled = true, device = false, previews = false, launcher = false, older = false, running = false, assistant = false) {
  g.IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  useTenantStore.setState({ tenant: "test", resolved: true, notProvisioned: false, showPicker: false });
  useWorkspaceStore.setState({ state: "stopped" });
  useLayoutStore.getState().initSinglePane({ kind: "home" }, null, null, "split");
  let status = running ? "running" : "";
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!String(url).endsWith("api/sandbox-sessions")) return Response.json({});
    if (!enabled) return new Response("", { status: 403 });
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const preview = previews ? (status === "ready"
      ? { state: "ready", app: "https://app.example.org", mail: "https://mail.example.org" }
      : { state: "off" }) : undefined;
    const session = { id, preview, ...(running && {maxMinutes:120, turn:{request:"latest",quiet:true}}), title: "Test task", privateCheckpoint: device, agent: launcher && running ? "assistant" : device ? "Codex" : "shell", version: 1, status, changed: requests.length };
    if (body.action === "list") return Response.json({
      ...(launcher && {
        agents: ["device", "dev", "second", "assistant", "terminal"],
        memberLogin: ["dev", "second"],
        profiles: {
          device: { repository: "example/project", engine: "codex" },
          second: { repository: "example/project", engine: "codex" },
          dev: { repository: "example/project", engine: "codex", development: true, preview: true },
          assistant: { repository: "example/project", engine: "claude", development: true, peers: true },
          terminal: { repository: "example/project", engine: "shell" },
        },
        models: { codex: { alpha: ["low", "high"] }, claude: { sonnet: ["medium"] } },
      }),
      ...(assistant && {
        agents: ["personal", "dev", "terminal"],
        profiles: {
          personal: {engine:"claude",assistant:true},
          dev: {engine:"codex",repository:"example/project"},
          terminal: {engine:"shell"},
        },
      }),
      sessions: status ? [session] : [], ...(!launcher && !assistant && { agents: device ? ["Codex"] : ["shell", "builder"] }),
      compose: device, deviceLogin: device ? ["Codex"] : [],
      compute: { provider: "test", cpu: 2, memoryMib: 4096, diskMib: 20480 },
      computeByAgent: { builder: { provider: "test", cpu: 4, memoryMib: 12288, diskMib: 32768 } },
    });
    if (body.action === "get") return Response.json({ ...session,
      more: older && !body.before, tasks: body.before ? [{ request: "first", input: "before", output: "old answer", created: 0, exit: 0 }] :
      [{ request: "latest", input: "pwd", output: "saved output", created: 1, exit: 0 }] });
    status = body.action === "sleep" ? "sleeping" : "ready";
    return Response.json({ id });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<ToastProvider><ConfirmProvider><SandboxProvider>
    <Shell assistant={assistant} />
    <SandboxStartHost />
  </SandboxProvider></ConfirmProvider></ToastProvider>));
  return requests;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  g.IS_REACT_ACT_ENVIRONMENT = false;
});

const click = async (title: string) => {
  const button = [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === title);
  expect(button, title).toBeTruthy();
  await act(async () => button!.click());
};

it("shows the selected profile's allocation before launch", async () => {
  history.replaceState({}, "", "/?sandbox=new");
  await mount();
  const select = host.querySelector<HTMLSelectElement>(".sb-toolbar select")!;
  expect(host.textContent).toContain("4 GiB RAM");
  await act(async () => {
    select.value = "builder";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.textContent).toContain("12 GiB RAM · 32 GiB disk");
});

it("launches a sandbox in a real layout tab and keeps its history after sleep without starting the worker", async () => {
  const requests = await mount();
  await act(async () => host.querySelector<HTMLButtonElement>(".ws-newsession")!.click());
  await click("New sandbox session");
  await click("Try a command");
  await click("Run");
  expect(requests.find(r => r.action === "run")).toMatchObject({ agent: "shell", input: "pwd && git --version" });
  expect(activePane(useLayoutStore.getState().layout)?.content).toEqual({ kind: "sandbox", sandboxId: id });
  expect(host.querySelector(".sb-row")?.textContent).toContain("Test task");
  await click("Sleep");
  expect(host.querySelector(".sb-toolbar")?.textContent).toContain("sleeping");
  expect(host.querySelector(".sb-history")?.textContent).toContain("saved output");
  expect(useWorkspaceStore.getState().state).toBe("stopped");
});

it("loads older tasks and preserves them across a status refresh", async () => {
  history.replaceState({}, "", "/?sandbox=new");
  const requests = await mount(true, false, false, false, true);
  await click("Try a command");
  await click("Run");
  await click("Load earlier messages");
  expect(requests.some(r => r.action === "get" && r.id === id && r.before === "latest")).toBe(true);
  await click("Sleep");
  const log = host.querySelector(".sb-history")?.textContent ?? "";
  expect(log).toContain("old answer");
  expect(log.indexOf("saved output")).toBeGreaterThan(log.indexOf("old answer"));
  expect(log).not.toContain("Load earlier messages");
});

it("opens the legacy launcher link after boot and consumes it once", async () => {
  history.replaceState({}, "", "/?sandbox=new&tenant=test");
  await mount();
  expect(host.querySelector(".sb-composer")).toBeTruthy();
  expect(location.search).toBe("?tenant=test");
});

it("leaves the workspace launcher alone when access is denied", async () => {
  await mount(false);
  expect(host.textContent).not.toContain("Sandbox sessions");
  expect(host.querySelector(".ws-newsession")).toBeTruthy();
});

it("explains device login before starting and hides private checkpoint downloads", async () => {
  history.replaceState({}, "", "/?sandbox=new");
  const requests = await mount(true, true);
  expect(host.textContent).toContain("ChatGPT device sign-in");
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "hello");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Send");
  expect(host.textContent).toContain("Checkpoint 1");
  expect(host.querySelector('[aria-label="Download checkpoint"]')).toBeNull();
  await click("Start services");
  expect(requests.some(r => r.action === "compose-up")).toBe(false);
  await click("Run Compose");
  expect(requests.find(r => r.action === "compose-up")).toMatchObject({ id, confirm: true });
});

it("opens private previews and wakes services without submitting a prompt", async () => {
  history.replaceState({}, "", "/?sandbox=new");
  const requests = await mount(true, false, true);
  await click("Try a command");
  await click("Run");
  const links = () => [...host.querySelectorAll<HTMLAnchorElement>(".sb-toolbar a")];
  expect(links().map(a => a.hostname)).toEqual(["app.example.org", "mail.example.org"]);
  expect(links().every(a => a.target === "_blank" && a.rel.includes("noopener"))).toBe(true);
  await click("Sleep");
  expect(links()).toHaveLength(0);
  await click("Start app");
  const wake = requests.find(r => r.action === "start-app");
  expect(wake).toMatchObject({ id });
  expect(wake).not.toHaveProperty("input");
  expect(links()).toHaveLength(2);
});

it("starts a named task from the Start dialog and keeps the prompt away from shell input", async () => {
  history.replaceState({}, "", "/");
  const requests = await mount(true, false, false, true);
  await act(async () => host.querySelector<HTMLButtonElement>(".ws-newsession")!.click());
  const prompt = () => document.querySelector<HTMLTextAreaElement>(".sb-task textarea")!;
  async function type(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const login = () => document.querySelector<HTMLDetailsElement>(".sb-login")!;
  expect(login().open).toBe(false);
  expect(login().querySelector("summary")?.textContent).toContain("Primary ChatGPT login");
  expect(document.querySelectorAll(".sb-task-top select")).toHaveLength(1);
  await type(prompt(), "Explain the project");
  await click("Shell");
  expect(prompt().value).toBe("");
  expect(login()).toBeNull();
  await click("Claude");
  expect(prompt().value).toBe("Explain the project");
  await click("Codex");
  const combo = document.querySelector<HTMLInputElement>(".sb-task [role=combobox]")!;
  await act(async () => combo.focus());
  await act(async () => {
    combo.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true}));
  });
  await act(async () => {
    combo.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true}));
  });
  expect(combo.value).toBe("alpha");
  const limit = [...document.querySelectorAll<HTMLSelectElement>(".sb-task select")].find(s =>
    [...s.options].some(opt => opt.value === "360"))!;
  expect(limit.value).toBe("360");
  await act(async () => {
    limit.value = "120";
    limit.dispatchEvent(new Event("change", {bubbles:true}));
  });
  const effort = document.querySelector<HTMLSelectElement>(".sb-model-fields select")!;
  await act(async () => {
    effort.value = "high";
    effort.dispatchEvent(new Event("change", {bubbles:true}));
  });
  const fields = document.querySelectorAll<HTMLInputElement>('.sb-task details input[type="text"]');
  await type(fields[0], "Named task");
  await type(fields[1], "feature/one");
  await click("Start task");
  expect(requests.filter(r => r.action === "run")).toMatchObject([{
    agent:"dev", maxMinutes:120, title:"Named task", input:"Explain the project", model:"alpha", effort:"high", baseBranch:"feature/one",
  }]);
  expect(activePane(useLayoutStore.getState().layout)?.content).toEqual({ kind:"sandbox", sandboxId:id });
});

it("explains Codex logins and retains the alternate login when switching agents", async () => {
  history.replaceState({}, "", "/?sandbox=new");
  const requests = await mount(true, false, false, true);
  const login = () => host.querySelector<HTMLDetailsElement>(".sb-login")!;
  await act(async () => login().querySelector("summary")!.click());
  const options = login().querySelectorAll("label");
  expect(options).toHaveLength(3);
  expect(options[0].textContent).toContain("Includes app and mail previews");
  expect(options[1].textContent).toContain("No app or mail previews");
  expect(options[2].textContent).toContain("device code");
  await act(async () => options[1].click());
  await click("Claude");
  await click("Codex");
  expect(login().querySelector("summary")?.textContent).toContain("Alternate ChatGPT login");
  expect(login().querySelector<HTMLInputElement>("input:checked")?.value).toBe("second");
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "hello");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Start task");
  expect(requests.find(r => r.action === "run")).toMatchObject({ agent: "second", input: "hello" });
});

it("requires a fresh opt-in for sharing when the selected profile changes", async () => {
  history.replaceState({}, "", "/?sandbox=new");
  const requests = await mount(true, false, false, true);
  const checkbox = () => host.querySelector<HTMLInputElement>(".sb-peers input");
  expect(checkbox()).toBeNull();
  await click("Claude");
  expect(checkbox()?.checked).toBe(false);
  await act(async () => checkbox()!.click());
  await click("Codex");
  expect(checkbox()).toBeNull();
  await click("Claude");
  expect(checkbox()?.checked).toBe(false);
  await act(async () => {
    checkbox()!.click();
    const input = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "review");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Start task");
  expect(requests.find(r => r.action === "run")).toMatchObject({ agent: "assistant", input: "review", peers: true });
});

it("warns about a quiet turn and sends cancellation for the displayed request only", async () => {
  history.replaceState({}, "", "/?sandbox="+id);
  const requests=await mount(true,true,false,false,false,true);
  expect(host.textContent).toContain("No activity detected");
  await click("Cancel task");
  expect(requests.some(r=>r.action==="cancel")).toBe(false);
  const confirm=[...document.querySelectorAll("button")].filter(b=>b.textContent?.trim()==="Cancel task").at(-1)!;
  await act(async()=>confirm.click());
  expect(requests.find(r=>r.action==="cancel")).toMatchObject({id,request:"latest"});
});

it("uses Fleet transcript turns without waking the workspace", async () => {
  history.replaceState({}, "", "/?sandbox=" + id);
  const requests = await mount(true, false, false, true, false, true);
  expect(host.querySelector(".mirror-turn.user .mirror-turn-body")?.textContent).toContain("pwd");
  expect(host.querySelector(".mirror-turn.assistant .mirror-turn-body")?.textContent).toContain("saved output");
  expect(requests.every(r => r.action === "get" || r.action === "list")).toBe(true);
});

it("opens a shared Start draft for review without executing it as a command", async () => {
  history.replaceState({}, "", "/");
  const requests = await mount(true, false, false, true);
  await act(async () => {
    useLaunchSeed.getState().set("Review this memo", "From memo");
    useSessionsStore.getState().openStart();
  });
  const prompt = () => document.querySelector<HTMLTextAreaElement>(".sb-task textarea")!;
  expect(prompt().value).toBe("Review this memo");
  await click("Shell");
  expect(prompt().value).toBe("");
  expect(requests.every(r => r.action === "list")).toBe(true);
});


it("keeps the Assistant idle until the member submits using a personal profile", async () => {
  history.replaceState({}, "", "/");
  const requests = await mount(true, false, false, false, false, false, true);
  const form = host.querySelector<HTMLFormElement>(".sb-ask form")!;
  expect([...form.querySelectorAll("select option")].map(o => o.textContent)).toEqual(["personal"]);
  expect(requests.every(r => r.action === "list")).toBe(true);
  const question = form.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(question),"value")!.set!.call(question,"Plan the review");
    question.dispatchEvent(new Event("input", {bubbles:true}));
  });
  expect(requests.every(r => r.action === "list")).toBe(true);
  await act(async () => form.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
  expect(requests.filter(r => r.action === "run")).toEqual([
    expect.objectContaining({assistant:true,agent:"personal",input:"Plan the review"}),
  ]);
  expect(activePane(useLayoutStore.getState().layout)?.content).toMatchObject({kind:"sandbox",sandboxId:id});
});

it("keeps CLI transcripts out of context drafts", () => {
  expect(finalText("codex","OpenAI Codex v1\nlog")).toBe("");
  expect(finalText("codex","OpenAI Codex v1\nlog\ntokens used\n1,024\nDraft")).toBe("Draft");
  expect(finalText("claude","Draft")).toBe("Draft");
});
