import { useState } from "react";
import { ProgressBar } from "./Visuals";
import { Icon } from "../design/icons";
import { api } from "../lib/api";
import { formatBytes } from "../lib/format";
import { t } from "../lib/i18n";
import { baseName, beforeAfter, isReupJob, problemText, type MediaJob } from "../lib/media";
import { showInFolderLabel } from "../lib/platform";
import { attempt } from "../lib/ui";

export function MediaJobRow({ job: j, fetching }: { job: MediaJob; fetching?: { downloaded: number; total?: number | null } | null }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const pct = j.progress != null ? `${Math.round(j.progress * 100)}%` : "";
  const active = j.state === "queued" || j.state === "preparing" || j.state === "running";
  const shown = j.output && (j.state === "running" || j.state === "done") ? baseName(j.output) : j.name;
  let status: string;
  switch (j.state) {
    case "queued":
      status = t("Waiting…");
      break;
    case "preparing":
      status = fetching ? t("Getting the converter ready…") : t("Reading the file…");
      break;
    case "running":
      status = j.retrying && !isReupJob(j)
        ? t("Trying a little smaller… {percent}", { percent: pct })
        : j.op.type === "zip"
          ? t("Packing… {percent}", { percent: pct })
          : j.op.type === "shrink"
            ? t("Making it smaller… {percent}", { percent: pct })
            : j.op.type === "reupFull"
              ? t("Processing full reup… {percent}", { percent: pct })
              : j.op.type === "reupReels"
                ? t("Exporting Reel {index}/{total}… {percent}", { index: j.op.index, total: j.op.total, percent: pct })
                : t("Converting… {percent}", { percent: pct });
      break;
    case "done":
      status = isReupJob(j) ? `${t("Completed")} · ${formatBytes(j.after)}` : beforeAfter(j.before, j.after);
      break;
    case "failed":
      status = problemText(j.problem ?? "failed", { size: j.op.type === "shrink" ? j.op.targetBytes : undefined, target: j.op.type === "convert" ? j.op.target : undefined });
      break;
    default:
      status = t("Stopped");
  }
  const icon = j.state === "done" ? "status-completed" : j.state === "failed" ? "status-error" : j.state === "cancelled" ? "x-circle" : j.op.type === "shrink" ? "shrink" : j.op.type === "zip" ? "compressed" : j.op.type === "reupFull" || j.op.type === "reupReels" ? "video" : "convert";
  return (
    <div className="tjob" data-state={j.state}>
      <Icon name={icon} size={16} className="tjob__icon" />
      <div className="tjob__txt">
        {draft === null ? (
          <div className="tjob__name">
            <b className="ellipsis" title={j.output ?? j.inputs[0]}>{shown}</b>
            {j.state === "done" && j.output && isReupJob(j) && (
              <button type="button" className="btn btn--icon btn--ghost btn--sm" aria-label={t("Rename")} data-tip={t("Rename")}
                onClick={() => setDraft(shown.replace(/\.[^.]+$/, ""))}>
                <Icon name="rename" size={14} />
              </button>
            )}
          </div>
        ) : (
          <form className="tjob__name" onSubmit={async (event) => {
            event.preventDefault();
            if (saving || !draft.trim()) return;
            setSaving(true);
            const renamed = await attempt(api.mediaRenameOutput(j.id, draft), t("Could not rename the export"));
            setSaving(false);
            if (renamed) setDraft(null);
          }}>
            <input className="reup__input" aria-label={t("Rename")} value={draft} autoFocus
              onFocus={(e) => e.currentTarget.select()} onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape" && !saving) setDraft(null); }} disabled={saving} />
            <button type="submit" className="btn btn--icon btn--sm" aria-label={t("Save")} disabled={saving || !draft.trim()}><Icon name="check" size={14} /></button>
            <button type="button" className="btn btn--icon btn--ghost btn--sm" aria-label={t("Cancel")} disabled={saving} onClick={() => setDraft(null)}><Icon name="close" size={14} /></button>
          </form>
        )}
        {active && <ProgressBar value={j.state === "running" ? (j.progress ?? null) : null} state={j.state === "running" ? "active" : "queued"} size="thin" label={shown} />}
        <small className={`ellipsis${j.state === "failed" ? " text-danger" : ""}`} title={j.detail ?? undefined}>
          {status}
        </small>
      </div>
      <div className="tjob__actions">
        {active && (
          <button type="button" className="btn btn--icon btn--ghost btn--sm" aria-label={t("Stop")} data-tip={t("Stop")} onClick={() => void api.mediaCancel(j.id)}>
            <Icon name="close" size={13} />
          </button>
        )}
        {(j.state === "failed" || j.state === "cancelled") && isReupJob(j) && (
          <button type="button" className="btn btn--sm" onClick={(event) => {
            const button = event.currentTarget;
            button.disabled = true;
            void attempt(api.mediaRetry(j.id), t("Could not start")).finally(() => { button.disabled = false; });
          }}>
            <Icon name="retry" size={13} /> {t("Retry")}
          </button>
        )}
        {j.state === "done" && j.output && (
          <>
            <button type="button" className="btn btn--sm" onClick={() => void attempt(api.openFile(j.output!), t("Could not open the file"))}>
              {t("Open")}
            </button>
            <button type="button" className="btn btn--icon btn--sm" aria-label={showInFolderLabel()} data-tip={showInFolderLabel()} onClick={() => void attempt(api.revealPath(j.output!), t("Could not open the folder"))}>
              <Icon name="folder-open" size={14} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}
