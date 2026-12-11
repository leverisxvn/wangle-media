import { useEffect, useId, useRef, useState } from "react";
import { MediaJobRow } from "./MediaJobRow";
import { Icon } from "../design/icons";
import { t } from "../lib/i18n";
import type { MediaJob } from "../lib/media";

interface Props {
  jobs: MediaJob[];
  loading?: boolean;
  latestExport?: { id: string; count: number };
  fetching?: { downloaded: number; total?: number | null } | null;
  onClear: () => void;
}

type QueueFilter = "all" | "pending" | "done" | "issue";

function jobRank(job: MediaJob) {
  if (job.state === "running" || job.state === "preparing") return 0;
  return job.state === "queued" ? 1 : 2;
}

export function ReupExportQueue({ jobs, loading, latestExport, fetching, onClear }: Props) {
  const [filter, setFilter] = useState<QueueFilter>("all");
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (latestExport) {
      setFilter("all");
      list.current?.scrollTo(0, 0);
    }
  }, [latestExport]);

  const pending = jobs.filter((job) => jobRank(job) < 2);
  const done = jobs.filter((job) => job.state === "done");
  const issues = jobs.filter((job) => job.state === "failed" || job.state === "cancelled");
  const groups = {
    all: { label: t("All"), jobs, icon: "list" },
    pending: { label: t("In progress"), jobs: pending, icon: "clock" },
    done: { label: t("Completed"), jobs: done, icon: "status-completed" },
    issue: { label: t("Failed or stopped"), jobs: issues, icon: "warning" },
  } as const;
  const shown = [...groups[filter].jobs].sort((a, b) => {
    const rank = jobRank(a);
    return rank - jobRank(b) || (rank === 2 ? (b.finishedAt ?? 0) - (a.finishedAt ?? 0) : a.createdAt - b.createdAt);
  });

  return (
    <section className="reup-queue" aria-label={t("Export queue")} data-expanded={expanded}>
      <span className="sr-only" role="status">
        {latestExport && <span key={latestExport.id}>{t("{count} exports added to the queue", { count: latestExport.count })}</span>}
      </span>
      <div className="reup-queue__head">
        <h2><Icon name="list" size={16} /> {t("Export queue")}</h2>
        {jobs.length > 0 && (
          <div className="reup-queue__filters" role="group" aria-label={t("Export queue")}>
            {(Object.keys(groups) as QueueFilter[]).map((key) => (
              <button key={key} type="button" className="chip" aria-pressed={filter === key}
                aria-label={groups[key].label + " · " + groups[key].jobs.length} data-tip={groups[key].label} onClick={() => {
                setFilter(key);
                list.current?.scrollTo(0, 0);
              }}>
                <Icon name={groups[key].icon} size={14} /> <em>{groups[key].jobs.length}</em>
              </button>
            ))}
          </div>
        )}
        <div className="reup-queue__actions">
          {(done.length > 0 || issues.length > 0) && (
            <button type="button" className="btn btn--sm btn--icon btn--ghost" aria-label={t("Clear finished")} data-tip={t("Clear finished")} onClick={onClear}><Icon name="delete-completed" size={15} /></button>
          )}
          {shown.length > 0 && (
            <button type="button" className="btn btn--icon btn--sm btn--ghost"
              aria-label={expanded ? t("Collapse") : t("Expand")}
              data-tip={expanded ? t("Collapse") : t("Expand")}
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => setExpanded(!expanded)}
            >
              <Icon name={expanded ? "chevron-down" : "chevron-up"} size={15} />
            </button>
          )}
        </div>
      </div>
      {shown.length > 0 ? (
        <div className="tjobs__list" id={listId} ref={list} tabIndex={0} role="group" aria-label={groups[filter].label}>
          {shown.map((job) => <MediaJobRow key={job.id} job={job} fetching={fetching} />)}
        </div>
      ) : (
        <p className="reup-queue__empty">{loading ? t("Loading…") : t("No exports to show")}</p>
      )}
    </section>
  );
}
