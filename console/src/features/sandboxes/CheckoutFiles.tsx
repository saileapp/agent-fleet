import { useEffect, useState } from "react";
import { activePane } from "../../layout/ops.ts";
import { useLayoutStore } from "../../layout/store.ts";
import { useT } from "../../lib/i18n/index.ts";
import { Section } from "../../ui/Section.tsx";
import { Button, IconButton } from "../../ui/Button.tsx";
import { Modal } from "../../ui/Modal.tsx";
import { request, useSandboxes } from "./sessions.tsx";

interface Page { entries?: {name:string; folder:boolean}[]; text?: string; more: boolean }

export function CheckoutFiles() {
  const access = useSandboxes();
  const pane = useLayoutStore(s => activePane(s.layout)?.content);
  const session = pane?.kind === "sandbox" && access?.sessions.find(s => s.id === pane.sandboxId);
  const available = session && access?.profiles?.[session.agent]?.inspect && ["running","ready"].includes(session.status);
  const tr = useT();
  if (!available || !session) return <Section id="sandbox-files" title={tr("ui.files")} icon="files">
    <div className="pane-empty">{tr("sandbox.files_select")}</div>
  </Section>;
  return <Browser key={session.id} id={session.id} title={session.title} />;
}

function Browser({ id, title }: {id:string; title:string}) {
  const tr = useT();
  const [path,setPath] = useState<string[]>([]);
  const [tick,refresh] = useState(0);
  const [page,setPage] = useState<Page>();
  const [error,setError] = useState(false);
  const [changes,setChanges] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    setPage(undefined);
    setError(false);
    void request<Page>({action:"inspect",id,path,view:changes ? "changes" : "files"},abort.signal)
      .then(p => { if (!abort.signal.aborted) setPage(p); })
      .catch(() => { if (!abort.signal.aborted) setError(true); });
    return () => abort.abort();
  },[id,path,tick,changes]);
  const back = () => changes ? setChanges(false) : setPath(path.slice(0,-1));
  return <Section id="sandbox-files" title={tr("ui.files")} icon="files"
    actions={<IconButton icon="refresh" label={tr("sandbox.refresh")} onClick={() => refresh(tick+1)} />}>
    <div className="sb-file-list">
      <strong>{title}</strong>
      <Button small icon="git-branch" variant="ghost" onClick={() => setChanges(true)}>{tr("sandbox.files_changes")}</Button>
      {!!path.length && <Button small icon="arrow-left" variant="ghost" onClick={back}>{path.join("/")}</Button>}
      {error && <span role="alert">{tr("sandbox.files_error")}</span>}
      {!error && !page && <small>{tr("sandbox.wait")}</small>}
      {page?.entries?.map(e => <Button small variant="ghost" key={e.name} icon={e.folder ? "folder" : "file"}
        onClick={() => setPath([...path,e.name])}>{e.name}</Button>)}
      {page?.entries && page.more && <small>{tr("sandbox.files_more")}</small>}
    </div>
    {(changes || page?.text !== undefined) && <Modal className="sb-read" onClose={back}
      title={changes ? tr("sandbox.files_changes") : path.join("/")}>
      {error ? <div role="alert">{tr("sandbox.files_error")}</div> : <pre>{page?.text === undefined
        ? tr("sandbox.wait") : page.text || (changes ? tr("sandbox.files_clean") : "")}</pre>}
      {page?.more && <small>{tr("sandbox.files_more")}</small>}
    </Modal>}
  </Section>;
}
