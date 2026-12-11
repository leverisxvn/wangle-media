import { useEffect, useMemo, useRef, useState } from "react";
import { Checkbox, TextField } from "../components/Controls";
import { ReupExportQueue } from "../components/ReupExportQueue";
import { ReupStudio } from "../components/ReupStudio";
import { Icon } from "../design/icons";
import { api, inTauri, onCoreEvent } from "../lib/api";
import { formatBytes } from "../lib/format";
import { t } from "../lib/i18n";
import { baseName, describe, isReupJob, kindByName, problemText, type MediaFile, type MediaJob, type MediaRequest } from "../lib/media";
import { fullPath } from "../lib/paths";
import { useApp } from "../lib/store";
import { attempt, useUi } from "../lib/ui";
import { Caption } from "./Toolbar";

const VIDEO_EXTS = ["mp4", "m4v", "mkv", "webm", "mov", "avi", "wmv", "flv", "mpg", "mpeg", "ts", "mts", "m2ts", "3gp", "ogv", "vob", "f4v"];

export function ReupWorkspace() {
  const view = useApp((s) => s.view);
  const items = useApp((s) => s.items);
  const requestedPath = view.kind === "reup" ? view.path : undefined;
  const requestedBatch = view.kind === "reup" ? view.paths : undefined;

  const downloads = useMemo(() => {
    return Object.values(items)
      .filter((i) => !i.trashed && i.status === "completed" && kindByName(i.fileName) === "video")
      .sort((a, b) => (b.finishedAt ?? b.addedAt) - (a.finishedAt ?? a.addedAt));
  }, [items]);

  const [imported, setImported] = useState<string[]>([]);
  const sources = useMemo(() => [...new Set([
    ...imported,
    ...downloads.map((d) => fullPath(d.saveDir, d.fileName)),
    ...(requestedPath ? [requestedPath] : []),
    ...(requestedBatch ?? []),
  ])], [downloads, imported, requestedPath, requestedBatch]);

  const [pickedPath, setPickedPath] = useState(requestedPath ?? "");
  const path = pickedPath || sources[0] || "";
  const [selected, setSelected] = useState(() => new Set(requestedBatch ?? []));
  const [library, setLibrary] = useState(false);
  const [query, setQuery] = useState("");
  const [file, setFile] = useState<MediaFile | null>(null);
  const [failedPath, setFailedPath] = useState("");
  const [jobs, setJobs] = useState<MediaJob[]>([]);
  const [latestExport, setLatestExport] = useState<{ id: string; count: number }>();
  const [busy, setBusy] = useState(false);
  const [loadingJobs, setLoadingJobs] = useState(true);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (requestedPath) setPickedPath(requestedPath);
    if (requestedBatch?.length) {
      setSelected(new Set(requestedBatch));
    }
  }, [requestedPath, requestedBatch]);

  useEffect(() => {
    if (!path) return;
    let alive = true;
    setFailedPath("");
    void api.mediaInspect([path]).then(([result]) => {
      if (!alive) return;
      if (result) setFile(result);
      else setFailedPath(path);
    }).catch(() => {
      if (alive) setFailedPath(path);
    });
    return () => { alive = false; };
  }, [path]);

  useEffect(() => {
    let gone = false;
    let off: (() => void) | undefined;
    let timer: number | undefined;
    let refreshing = false;
    let requested = false;
    async function refresh() {
      if (gone || refreshing) return;
      refreshing = true;
      requested = false;
      try {
        const snapshot = await api.mediaJobs();
        if (!gone) setJobs(snapshot.filter(isReupJob));
      } catch {
        // A later event or the next refresh can recover from a transient window error.
      } finally {
        refreshing = false;
        if (!gone) setLoadingJobs(false);
        if (requested && !gone) schedule();
      }
    }
    function schedule() {
      requested = true;
      if (timer !== undefined || refreshing) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 120);
    }
    void onCoreEvent((e) => {
      if (e.type === "mediaJob" && isReupJob(e.payload)) schedule();
    }).then((unsubscribe) => {
      if (gone) unsubscribe();
      else off = unsubscribe;
    }).catch(() => undefined).finally(() => void refresh());
    const interval = window.setInterval(schedule, 4000);
    return () => {
      gone = true;
      off?.();
      window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, []);

  const importVideos = (paths: string[]) => {
    if (!paths.length) return;
    setImported((prev) => [...new Set([...prev, ...paths])]);
    if (paths.length > 1 || selected.size > 0) setSelected((prev) => new Set([...prev, ...paths]));
    setPickedPath(paths[0]);
  };

  const chooseVideos = async () => {
    if (!inTauri) {
      input.current?.click();
      return;
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const result = await attempt(open({
      multiple: true,
      directory: false,
      filters: [{ name: t("Video"), extensions: VIDEO_EXTS }],
    }), t("Could not read the files"));
    importVideos(typeof result === "string" ? [result] : result ?? []);
  };

  const startJob = async (request: MediaRequest) => {
    setBusy(true);
    try {
      const started = await attempt(api.mediaStart(request), t("Could not start"));
      if (started?.length) {
        setJobs((current) => [...current, ...started.filter((j) => !current.some((x) => x.id === j.id))]);
        setLatestExport({ id: started[0].id, count: started.length });
      }
    } finally {
      setBusy(false);
    }
  };

  const batchPaths = sources.filter((p) => selected.has(p));
  const shownSources = sources.filter((p) => baseName(p).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const toggleSources = (paths: string[], checked: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    paths.forEach((p) => checked ? next.add(p) : next.delete(p));
    return next;
  });
  const allShown = shownSources.length > 0 && shownSources.every((p) => selected.has(p));
  const currentFile = file?.path === path ? file : null;
  const editable = file?.kind === "video" && !file.problem;
  const editorVisible = Boolean(currentFile && editable && failedPath !== path);
  const loadingSource = path && !currentFile && failedPath !== path;
  const pasteLinks = () => useUi.getState().openDialog({ kind: "batch", source: "text" });

  return (
    <div className="reup-ws">
      <header className="reup-ws__bar" data-tauri-drag-region="deep">
        <div className="reup-ws__title">
          <button type="button" className="btn btn--icon btn--sm btn--ghost" aria-label={t("Back to list")} data-tip={t("Back to list")} onClick={() => useApp.getState().setView({ kind: "all" })}>
            <Icon name="arrow-left" size={16} />
          </button>
          <h1>{t("Reup Studio")}</h1>
        </div>
        <div className="reup-ws__actions">
          <button type="button" className="btn btn--sm btn--icon" aria-label={t("Paste links")} data-tip={t("Paste links")} onClick={pasteLinks}><Icon name="link" size={16} /></button>
          <button type="button" className="btn btn--sm btn--icon" aria-label={t("Choose files…")} data-tip={t("Choose files…")} onClick={() => void chooseVideos()}><Icon name="folder-open" size={16} /></button>
          {!inTauri && <input ref={input} hidden type="file" multiple accept="video/*" onChange={(e) => {
            importVideos(Array.from(e.target.files ?? [], (f) => f.name));
            e.target.value = "";
          }} />}
          <Caption />
        </div>
      </header>

      <div className="reup-ws__body">
        <section className="reup-ws__editor" aria-label={t("Edit video")}>
          <div className="reup-ws__source">
            <label className="reup-ws__picker">
              <span className="field__label">{t("Source video")}</span>
              <select value={path} onChange={(e) => setPickedPath(e.target.value)} className="reup-ws__select">
                {!sources.length && <option value="">{t("No downloaded videos yet")}</option>}
                {sources.map((p) => <option value={p} key={p} title={p}>{baseName(p)}</option>)}
              </select>
            </label>
            {currentFile && <small className="text-tertiary">{describe(currentFile)} · {formatBytes(currentFile.size)}</small>}
            <button type="button" className="btn btn--sm" disabled={!sources.length} aria-expanded={library} onClick={() => setLibrary(!library)}
              aria-label={batchPaths.length ? t("{count} videos selected", { count: batchPaths.length }) : t("Select batch sources")}
              data-tip={t("Select batch sources")}>
              <Icon name="batch" size={16} /> {batchPaths.length || null}
            </button>
          </div>

          {library && (
            <div className="reup-ws__library">
              <div className="reup-ws__list-head">
                <Checkbox checked={allShown} indeterminate={!allShown && shownSources.some((p) => selected.has(p))} onChange={(checked) => toggleSources(shownSources, checked)}>{t("Select all shown")}</Checkbox>
                <TextField value={query} onChange={setQuery} label={t("Find a source video")} placeholder={t("Find a source video")} icon="search" />
                {batchPaths.length > 0 && <button type="button" className="btn btn--sm btn--ghost" onClick={() => setSelected(new Set())}>{t("Select none")}</button>}
              </div>
              <div className="reup-ws__source-list">
                {shownSources.map((p) => (
                  <div className="reup-ws__source-row" key={p} title={p}>
                    <Checkbox checked={selected.has(p)} onChange={(checked) => toggleSources([p], checked)}>{baseName(p)}</Checkbox>
                    {p !== path && <button type="button" className="btn btn--sm btn--ghost" onClick={() => setPickedPath(p)}>{t("Preview")}</button>}
                  </div>
                ))}
                {!shownSources.length && <p className="field__hint">{t("No matching videos")}</p>}
              </div>
            </div>
          )}

          {editable && file && (
            <div hidden={!editorVisible}>
              <ReupStudio file={file} busy={busy || !editorVisible} batchPaths={batchPaths} onStart={startJob} />
            </div>
          )}
          {!editorVisible && (
            <div className="reup-ws__empty" aria-live="polite">
              <Icon name={loadingSource ? "retry" : "video"} size={26} className={loadingSource ? "anim-spin text-accent" : "text-tertiary"} />
              <b>{loadingSource ? t("Reading the file…") : currentFile?.problem ? problemText(currentFile.problem) : path ? t("Could not read the files") : t("Pick a video file to edit in Reup Studio.")}</b>
              {!path && <p className="field__hint">{t("Paste video links to download them in bulk, or choose videos already on your device.")}</p>}
            </div>
          )}
        </section>

      </div>
      <ReupExportQueue jobs={jobs} loading={loadingJobs} latestExport={latestExport} onClear={() => {
        void attempt(api.mediaClear(true)).then((remaining) => { if (remaining) setJobs(remaining.filter(isReupJob)); });
      }} />
    </div>
  );
}
