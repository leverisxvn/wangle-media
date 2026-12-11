//! The Tools' jobs: convert, make smaller and pack into a ZIP (the work itself is in
//! `prism_video::media`).
//!
//! Jobs belong to the core, so they keep running when the Tools window closes, and every open
//! window sees them ([`CoreEvent::MediaJob`]). ffmpeg jobs run one at a time (ffmpeg already
//! uses every core); ZIPs run beside them. ffmpeg is downloaded on first use if there's none.
//! Results go next to the originals under a new name; a stopped or failed job leaves nothing.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use parking_lot::Mutex;
use prism_video::media::{self, MediaProgress, shrink};
pub use prism_video::media::{
    BlurMode, MediaInfo, MediaKind, MediaProblem, Quality, ReupFullConfig, ReupQuality,
    ReupReelSegment, ReupReelsConfig, ReupRegion, ShrinkPlan, Target, Verdict,
};
use prism_video::{CancellationToken, VideoError};
use serde::{Deserialize, Serialize};

use crate::events::CoreEvent;
use crate::manager::Core;
use crate::model::ReupStatus;

/// Finished jobs kept in the list (older ones drop off).
const KEEP_FINISHED: usize = 50;

/// Move within the export directory without replacing another file.
#[cfg(windows)]
fn move_export(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let dir = from
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let dir = dir.canonicalize()?;
    let from = dir.join(from.file_name().expect("export file name"));
    let to = dir.join(to.file_name().expect("export file name"));
    let from: Vec<_> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<_> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_export(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::hard_link(from, to)?;
    if let Err(error) = std::fs::remove_file(from) {
        let _ = std::fs::remove_file(to);
        return Err(error);
    }
    Ok(())
}

/// What the user asked for (one job per file, or one ZIP).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum MediaRequest {
    Convert {
        paths: Vec<PathBuf>,
        target: Target,
        #[serde(default)]
        quality: Quality,
    },
    Shrink {
        paths: Vec<PathBuf>,
        target_bytes: u64,
        /// Goes into the result's name: `clip (Discord).mp4`.
        label: String,
    },
    Zip {
        paths: Vec<PathBuf>,
    },
    ReupFull {
        #[serde(default)]
        path: Option<PathBuf>,
        #[serde(default)]
        paths: Vec<PathBuf>,
        config: ReupFullConfig,
    },
    ReupReels {
        #[serde(default)]
        path: Option<PathBuf>,
        #[serde(default)]
        paths: Vec<PathBuf>,
        config: ReupReelsConfig,
    },
}

/// What one job does.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MediaOp {
    Convert {
        target: Target,
        quality: Quality,
    },
    Shrink {
        target_bytes: u64,
        label: String,
    },
    Zip,
    ReupFull {
        #[serde(default)]
        config: Arc<ReupFullConfig>,
    },
    ReupReels {
        #[serde(default)]
        config: Arc<ReupReelsConfig>,
        #[serde(default)]
        segment: Arc<ReupReelSegment>,
        index: usize,
        total: usize,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    /// Waiting for the job before it.
    Queued,
    /// Getting ffmpeg (first use), reading the file.
    Preparing,
    Running,
    Done,
    Failed,
    Cancelled,
}

impl JobState {
    pub fn finished(self) -> bool {
        matches!(
            self,
            JobState::Done | JobState::Failed | JobState::Cancelled
        )
    }
}

impl MediaOp {
    fn is_reup(&self) -> bool {
        matches!(self, Self::ReupFull { .. } | Self::ReupReels { .. })
    }
}

// The operation is stored separately from the summary. Progress events need only the
// operation's name and clip number, not the source settings or rasterized banner images.
fn media_op_summary<S: serde::Serializer>(op: &MediaOp, serializer: S) -> Result<S::Ok, S::Error> {
    match op {
        MediaOp::ReupFull { .. } => serde_json::json!({"type": "reupFull"}).serialize(serializer),
        MediaOp::ReupReels { index, total, .. } => {
            serde_json::json!({"type": "reupReels", "index": index, "total": total})
                .serialize(serializer)
        }
        _ => op.serialize(serializer),
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaJob {
    pub id: String,
    #[serde(serialize_with = "media_op_summary")]
    pub op: MediaOp,
    pub inputs: Vec<PathBuf>,
    /// The original's name (a ZIP: the archive's).
    pub name: String,
    /// Where the result goes (known once the job starts), then where it went.
    pub output: Option<PathBuf>,
    pub state: JobState,
    /// 0–1 when known.
    pub progress: Option<f64>,
    /// A second, smaller try (it came out over the limit).
    pub retrying: bool,
    pub problem: Option<MediaProblem>,
    /// ffmpeg's own words, for the log and a tooltip.
    pub detail: Option<String>,
    /// Bytes of the original(s).
    pub before: u64,
    /// Bytes of the result.
    pub after: Option<u64>,
    /// Milliseconds since the epoch.
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
}

#[derive(Default)]
pub(crate) struct MediaJobs {
    jobs: Mutex<Vec<MediaJob>>,
    cancels: Mutex<HashMap<String, CancellationToken>>,
    /// Result names taken by running jobs (two jobs never pick the same one).
    reserved: Mutex<HashSet<PathBuf>>,
    /// A single worker drains this queue in submission order. ZIP work runs independently.
    pending: Mutex<VecDeque<(String, CancellationToken)>>,
    ffmpeg: tokio::sync::Mutex<()>,
    closing: AtomicBool,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn file_size(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

fn reup_sources(path: Option<PathBuf>, paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    path.into_iter()
        .chain(paths)
        .filter(|p| !p.as_os_str().is_empty() && seen.insert(p.clone()))
        .collect()
}

impl Core {
    fn media(&self) -> &MediaJobs {
        &self.0.media
    }

    /// ffmpeg + ffprobe, downloaded now if there are none (progress as `ToolsProgress`).
    async fn ensure_ffmpeg(&self) -> Result<()> {
        if self.0.video.ffmpeg_ready() {
            return Ok(());
        }
        let c = self.clone();
        self.0
            .video
            .ensure_ffmpeg(move |p| {
                c.emit(CoreEvent::ToolsProgress {
                    tool: format!("{:?}", p.tool).to_lowercase(),
                    downloaded: p.downloaded,
                    total: p.total,
                })
            })
            .await
            .map_err(|e| anyhow!("{e}"))?;
        self.sync_ffmpeg_path().await;
        Ok(())
    }

    /// Read files for the Tools window. ffmpeg is downloaded first if there's none; a file
    /// that can't be read comes back with its problem.
    pub async fn media_inspect(&self, paths: Vec<PathBuf>) -> Vec<MediaInfo> {
        let needs_probe = paths
            .iter()
            .any(|p| media::kind_by_name(p) != MediaKind::Other);
        let ready = !needs_probe || self.ensure_ffmpeg().await.is_ok();
        let mut out = Vec::with_capacity(paths.len());
        for p in paths {
            let info = if media::kind_by_name(&p) == MediaKind::Other {
                // Not a picture, music or a video (a ZIP takes any file): nothing to probe, so
                // no ffmpeg is needed either.
                MediaInfo::other(&p, file_size(&p))
            } else if !ready {
                let mut i = MediaInfo::other(&p, file_size(&p));
                i.kind = media::kind_by_name(&p);
                i.problem = Some(MediaProblem::Converter);
                i
            } else {
                match self.0.video.media_inspect(&p).await {
                    Ok(i) => i,
                    Err(e) => {
                        let mut i = MediaInfo::other(&p, file_size(&p));
                        i.kind = media::kind_by_name(&p);
                        i.problem = Some(MediaProblem::of(&e, &i.ext));
                        i
                    }
                }
            };
            out.push(info);
        }
        out
    }

    /// The "Make smaller" estimate for each file (no work done).
    pub fn media_plan(&self, files: &[MediaInfo], target_bytes: u64) -> Vec<ShrinkPlan> {
        files
            .iter()
            .map(|f| shrink::plan(f, target_bytes))
            .collect()
    }

    /// Extract a JPEG preview frame as a data URL for the Reup Studio scrubber.
    pub async fn media_preview_frame(&self, path: PathBuf, time_sec: f64) -> Result<String> {
        self.ensure_ffmpeg().await?;
        self.0
            .video
            .media_preview_frame(&path, time_sec)
            .await
            .map_err(|e| anyhow!("{e}"))
    }

    pub fn media_jobs(&self) -> Vec<MediaJob> {
        self.media().jobs.lock().clone()
    }

    pub fn media_rename_output(&self, id: &str, name: &str) -> Result<MediaJob> {
        let mut jobs = self.media().jobs.lock();
        let entry = jobs
            .iter_mut()
            .find(|job| job.id == id && job.state == JobState::Done && job.op.is_reup())
            .ok_or_else(|| anyhow!("Only completed video exports can be renamed"))?;
        let from = entry
            .output
            .as_ref()
            .ok_or_else(|| anyhow!("The export has no file"))?;
        let ext = from
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("mp4");
        let suffix = format!(".{ext}");
        let name = name.trim();
        let stem = name
            .get(..name.len().saturating_sub(suffix.len()))
            .filter(|prefix| name[prefix.len()..].eq_ignore_ascii_case(&suffix))
            .unwrap_or(name);
        let file_name = format!("{stem}{suffix}");
        if stem.is_empty()
            || stem.ends_with([' ', '.'])
            || crate::manager::sanitize_name(&file_name) != file_name
        {
            return Err(anyhow!("Enter a valid file name"));
        }
        let to = from.with_file_name(&file_name);
        if &to == from {
            return Ok(entry.clone());
        }
        let reserved = self.media().reserved.lock();
        if reserved.contains(&to) {
            return Err(anyhow!("This name is already in use"));
        }
        let mut updated = entry.clone();
        updated.output = Some(to.clone());
        let summary = serde_json::to_string(&updated)?;
        let mut state = self.0.state.lock();
        let downloads = state
            .items
            .values()
            .filter(|item| item.reup_outputs.contains(from))
            .map(|item| {
                let mut item = item.clone();
                for path in &mut item.reup_outputs {
                    if path == from {
                        *path = to.clone();
                    }
                }
                item
            })
            .collect::<Vec<_>>();
        move_export(from, &to)?;
        if let Err(error) = self.0.db.rename_reup_output(id, &summary, &downloads) {
            if let Err(rollback) = move_export(&to, from) {
                return Err(anyhow!(
                    "Could not save the new name ({error}) or restore the old file ({rollback})"
                ));
            }
            return Err(error.into());
        }
        *entry = updated.clone();
        for item in &downloads {
            state.items.insert(item.id.clone(), item.clone());
        }
        drop(state);
        drop(reserved);
        drop(jobs);
        for item in downloads {
            self.emit(CoreEvent::ItemUpdated(item));
        }
        self.emit(CoreEvent::MediaJob(updated.clone()));
        Ok(updated)
    }

    pub(crate) fn restore_reup_jobs(&self) -> Result<()> {
        let mut jobs = self.media().jobs.lock();
        for (summary, operation) in self.0.db.load_reup_jobs()? {
            let (Ok(mut job), Ok(op)) = (
                serde_json::from_str::<MediaJob>(&summary),
                serde_json::from_str::<MediaOp>(&operation),
            ) else {
                tracing::warn!("Invalid saved export job");
                continue;
            };
            job.op = op;
            if matches!(job.state, JobState::Preparing | JobState::Running) {
                job.state = JobState::Cancelled;
                job.progress = None;
                job.output = None;
                job.retrying = false;
                job.finished_at = Some(now_ms());
                self.save_media_state(&job)?;
            }
            jobs.push(job);
        }
        let queued: Vec<_> = jobs
            .iter()
            .filter(|j| j.state == JobState::Queued)
            .cloned()
            .collect();
        drop(jobs);
        self.dispatch_media_jobs(&queued);
        Ok(())
    }

    fn save_media_state(&self, job: &MediaJob) -> Result<()> {
        self.0
            .db
            .update_reup_job(&job.id, &serde_json::to_string(job)?)?;
        Ok(())
    }

    /// Start jobs for a request; they run in the background.
    pub fn media_start(&self, req: MediaRequest) -> Result<Vec<MediaJob>> {
        let jobs_spec: Vec<(Vec<PathBuf>, MediaOp)> = match req {
            MediaRequest::Convert {
                paths,
                target,
                quality,
            } => paths
                .into_iter()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| (vec![p], MediaOp::Convert { target, quality }))
                .collect(),
            MediaRequest::Shrink {
                paths,
                target_bytes,
                label,
            } => {
                if target_bytes < 10_000 {
                    return Err(anyhow!("the size limit is too small"));
                }
                paths
                    .into_iter()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(|p| {
                        (
                            vec![p],
                            MediaOp::Shrink {
                                target_bytes,
                                label: label.clone(),
                            },
                        )
                    })
                    .collect()
            }
            MediaRequest::Zip { paths } => {
                if paths.is_empty() {
                    Vec::new()
                } else {
                    vec![(paths, MediaOp::Zip)]
                }
            }
            MediaRequest::ReupFull {
                path,
                paths,
                config,
            } => {
                let config = Arc::new(config);
                reup_sources(path, paths)
                    .into_iter()
                    .map(|p| {
                        (
                            vec![p],
                            MediaOp::ReupFull {
                                config: config.clone(),
                            },
                        )
                    })
                    .collect()
            }
            MediaRequest::ReupReels {
                path,
                paths,
                mut config,
            } => {
                let segments = std::mem::take(&mut config.segments);
                if segments.is_empty() {
                    return Err(anyhow!("no reel segments"));
                }
                if segments.iter().any(|s| !s.valid_range()) {
                    return Err(anyhow!("invalid reel timestamp range"));
                }
                let config = Arc::new(config);
                let total = segments.len();
                let segments = segments.into_iter().map(Arc::new).collect::<Vec<_>>();
                reup_sources(path, paths)
                    .into_iter()
                    .flat_map(|path| {
                        segments
                            .iter()
                            .enumerate()
                            .map(move |(idx, seg)| (vec![path.clone()], idx, seg))
                    })
                    .map(|(inputs, idx, segment)| {
                        (
                            inputs,
                            MediaOp::ReupReels {
                                config: config.clone(),
                                segment: segment.clone(),
                                index: idx + 1,
                                total,
                            },
                        )
                    })
                    .collect()
            }
        };
        if jobs_spec.is_empty() {
            return Err(anyhow!("no files"));
        }
        self.enqueue_media_jobs(jobs_spec)
    }

    pub fn media_retry(&self, id: &str) -> Result<MediaJob> {
        let job = self
            .media()
            .jobs
            .lock()
            .iter()
            .find(|j| j.id == id)
            .cloned()
            .filter(|j| matches!(j.state, JobState::Failed | JobState::Cancelled))
            .ok_or_else(|| anyhow!("Only failed or stopped jobs can be retried"))?;
        Ok(self
            .enqueue_media_jobs(vec![(job.inputs, job.op)])?
            .remove(0))
    }

    fn enqueue_media_jobs(&self, jobs_spec: Vec<(Vec<PathBuf>, MediaOp)>) -> Result<Vec<MediaJob>> {
        let mut started = Vec::with_capacity(jobs_spec.len());
        for (inputs, ops) in jobs_spec {
            let name = match &ops {
                MediaOp::Zip => media::pack::zip_path(&inputs)
                    .map(|p| media::file_name(&p))
                    .unwrap_or_default(),
                MediaOp::ReupReels {
                    segment,
                    index,
                    total,
                    ..
                } => {
                    let base = inputs[0]
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let tag = segment
                        .label
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("Reel {index:02}/{total:02}"));
                    format!("{base} · {tag}")
                }
                _ => inputs[0]
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            };
            let job = MediaJob {
                id: uuid::Uuid::new_v4().to_string(),
                op: ops,
                before: media::pack::total_size(&inputs),
                inputs,
                name,
                output: None,
                state: JobState::Queued,
                progress: None,
                retrying: false,
                problem: None,
                detail: None,
                after: None,
                created_at: now_ms(),
                started_at: None,
                finished_at: None,
            };
            started.push(job);
        }
        let records = started
            .iter()
            .filter(|j| j.op.is_reup())
            .map(|j| {
                Ok((
                    j.id.clone(),
                    serde_json::to_string(j)?,
                    serde_json::to_string(&j.op)?,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut jobs = self.media().jobs.lock();
        if self.media().closing.load(Ordering::Relaxed) {
            return Err(anyhow!("The export queue is closing"));
        }
        if !records.is_empty() {
            self.0.db.insert_reup_jobs(&records)?;
        }
        jobs.extend(started.iter().cloned());
        self.dispatch_media_jobs(&started);
        Ok(started)
    }

    fn dispatch_media_jobs(&self, jobs: &[MediaJob]) {
        if jobs.is_empty() {
            return;
        }
        let _rt = crate::rt::enter();
        let mut pending = self.media().pending.lock();
        let mut cancels = self.media().cancels.lock();
        for job in jobs {
            let id = job.id.clone();
            let cancel = CancellationToken::new();
            cancels.insert(id.clone(), cancel.clone());
            self.emit(CoreEvent::MediaJob(job.clone()));
            if job.op == MediaOp::Zip {
                let core = self.clone();
                tokio::spawn(async move { core.run_media_job(id, cancel).await });
            } else {
                pending.push_back((id, cancel));
            }
        }
        let core = self.clone();
        tokio::spawn(async move { core.drain_ffmpeg_queue().await });
    }

    async fn drain_ffmpeg_queue(self) {
        let Ok(worker) = self.media().ffmpeg.try_lock() else {
            return;
        };
        loop {
            if self.media().closing.load(Ordering::Relaxed) {
                return;
            }
            let next = {
                let mut pending = self.media().pending.lock();
                let Some(next) = pending.pop_front() else {
                    drop(worker);
                    return;
                };
                next
            };
            self.clone().run_media_job(next.0, next.1).await;
        }
    }

    pub(crate) async fn shutdown_media(&self) {
        {
            let jobs = self.media().jobs.lock();
            self.media().closing.store(true, Ordering::Relaxed);
            let cancels = self.media().cancels.lock();
            for job in jobs
                .iter()
                .filter(|j| matches!(j.state, JobState::Preparing | JobState::Running))
            {
                if let Some(c) = cancels.get(&job.id) {
                    c.cancel();
                }
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), self.media().ffmpeg.lock()).await;
    }

    /// Stop a job (a queued one doesn't start).
    pub fn media_cancel(&self, id: &str) {
        let cancel = self.media().cancels.lock().get(id).cloned();
        if let Some(c) = cancel {
            c.cancel();
            self.update_job(id, |j| {
                if j.state == JobState::Queued {
                    j.state = JobState::Cancelled;
                    j.finished_at = Some(now_ms());
                }
            });
        }
    }

    /// Remove finished jobs from the list.
    pub fn media_clear(&self) -> Vec<MediaJob> {
        self.media_clear_finished(false).unwrap_or_else(|e| {
            tracing::error!("Could not clear the media jobs: {e:#}");
            self.media_jobs()
        })
    }

    pub fn media_clear_finished(&self, reup_only: bool) -> Result<Vec<MediaJob>> {
        let mut jobs = self.media().jobs.lock();
        let removed = jobs
            .iter()
            .filter(|j| j.state.finished() && j.op.is_reup())
            .map(|j| j.id.clone())
            .collect::<Vec<_>>();
        self.0.db.remove_reup_jobs(&removed)?;
        jobs.retain(|j| !(j.state.finished() && (!reup_only || j.op.is_reup())));
        Ok(jobs.clone())
    }

    fn update_job(&self, id: &str, f: impl FnOnce(&mut MediaJob)) -> Option<MediaJob> {
        let job = {
            let mut jobs = self.media().jobs.lock();
            let j = jobs.iter_mut().find(|j| j.id == id)?;
            let before = j.state;
            f(j);
            if j.op.is_reup()
                && j.state != before
                && let Err(e) = self.save_media_state(j)
            {
                tracing::error!("Could not save export job: {e:#}");
            }
            j.clone()
        };
        self.emit(CoreEvent::MediaJob(job.clone()));
        Some(job)
    }

    async fn run_media_job(self, id: String, cancel: CancellationToken) {
        let job = self.update_job(&id, |j| {
            if j.state == JobState::Queued
                && !cancel.is_cancelled()
                && !self.media().closing.load(Ordering::Relaxed)
            {
                j.state = JobState::Preparing;
                j.started_at = Some(now_ms());
            }
        });
        let Some(job) = job.filter(|j| j.state == JobState::Preparing) else {
            self.media().cancels.lock().remove(&id);
            return;
        };
        let res = if cancel.is_cancelled() {
            Err(VideoError::Cancelled)
        } else if job.op == MediaOp::Zip {
            self.run_zip(&job, &cancel).await
        } else {
            self.run_ffmpeg_job(&job, &cancel).await
        };
        self.media().cancels.lock().remove(&id);
        if let (Some(input), Ok((output, _))) = (job.inputs.first(), &res) {
            match &job.op {
                MediaOp::ReupFull { .. } => {
                    self.record_reup_output(input, ReupStatus::Full, output)
                }
                MediaOp::ReupReels { .. } => {
                    self.record_reup_output(input, ReupStatus::Reels, output)
                }
                _ => {}
            }
        }
        let ext = job
            .inputs
            .first()
            .map(|p| media::extension(p))
            .unwrap_or_default();
        let finished = self.update_job(&id, |j| {
            j.finished_at = Some(now_ms());
            j.retrying = false;
            match res {
                Ok((path, size)) => {
                    j.state = JobState::Done;
                    j.progress = Some(1.0);
                    j.output = Some(path);
                    j.after = Some(size);
                }
                Err(VideoError::Cancelled) => {
                    j.state = JobState::Cancelled;
                    j.output = None;
                    j.progress = None;
                }
                Err(e) => {
                    j.state = JobState::Failed;
                    j.output = None;
                    j.progress = None;
                    j.problem = Some(MediaProblem::of(&e, &ext));
                    j.detail = Some(e.to_string());
                }
            }
        });
        if let Some(j) = finished {
            match j.state {
                JobState::Failed => tracing::warn!(
                    "{} failed ({:?}): {}",
                    j.name,
                    j.problem,
                    j.detail.as_deref().unwrap_or("")
                ),
                JobState::Done => {
                    tracing::info!(
                        "{} → {} ({} → {} bytes)",
                        j.name,
                        j.output.as_deref().unwrap_or(Path::new("")).display(),
                        j.before,
                        j.after.unwrap_or(0)
                    );
                }
                _ => {}
            }
        }
        prune(&mut self.media().jobs.lock());
    }

    /// Reserve a free name for the result (on disk and among running jobs).
    fn reserve_output(&self, wanted: PathBuf) -> PathBuf {
        let mut reserved = self.media().reserved.lock();
        let path = media::unique_path(wanted, |p| p.exists() || reserved.contains(p));
        reserved.insert(path.clone());
        path
    }

    async fn run_ffmpeg_job(
        &self,
        job: &MediaJob,
        cancel: &CancellationToken,
    ) -> Result<(PathBuf, u64), VideoError> {
        let input = job.inputs[0].clone();
        if !input.is_file() {
            return Err(VideoError::MissingInput(input));
        }
        if !self.0.video.ffmpeg_ready() {
            tokio::select! {
                r = self.ensure_ffmpeg() => r.map_err(|e| {
                    tracing::warn!("ffmpeg isn't available: {e:#}");
                    VideoError::Media(MediaProblem::Converter)
                })?,
                _ = cancel.cancelled() => return Err(VideoError::Cancelled),
            }
        }
        let info = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(VideoError::Cancelled),
            r = self.0.video.media_inspect(&input) => r?,
        };
        if let Some(p) = info.problem {
            return Err(VideoError::Media(p));
        }
        let wanted = match &job.op {
            MediaOp::Convert { target, .. } => {
                if !convertible(&info, *target) {
                    return Err(VideoError::Media(if info.kind == MediaKind::Video {
                        MediaProblem::NoAudio
                    } else {
                        MediaProblem::Unreadable
                    }));
                }
                media::output_path(&input, target.ext(), None)
            }
            MediaOp::Shrink {
                target_bytes,
                label,
            } => {
                let plan = shrink::plan(&info, *target_bytes);
                if let Some(p) = shrink::verdict_problem(&plan) {
                    return Err(VideoError::Media(p));
                }
                media::output_path(&input, &plan.ext, Some(label))
            }
            MediaOp::ReupFull { config } => {
                let mut p = media::output_path(&input, "mp4", Some("Reup Full"));
                if let Some(dir) = &config.output_dir
                    && let Some(fname) = p.file_name()
                {
                    p = dir.join(fname);
                }
                p
            }
            MediaOp::ReupReels {
                config,
                segment,
                index,
                ..
            } => {
                let label = segment
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("Reel {index:02}"));
                let mut p = media::output_path(&input, "mp4", Some(&label));
                if let Some(dir) = &config.output_dir
                    && let Some(fname) = p.file_name()
                {
                    p = dir.join(fname);
                }
                p
            }
            MediaOp::Zip => unreachable!("ZIPs don't run ffmpeg"),
        };
        let out = self.reserve_output(wanted);
        self.update_job(&job.id, |j| {
            j.state = JobState::Running;
            j.output = Some(out.clone());
            j.progress = Some(0.0);
        });
        let progress = self.progress_reporter(&job.id);
        let res = match &job.op {
            MediaOp::Convert { target, quality } => self
                .0
                .video
                .media_convert(&info, *target, *quality, &out, &progress, cancel)
                .await
                .map(|p| {
                    let size = file_size(&p);
                    (p, size)
                }),
            MediaOp::Shrink { target_bytes, .. } => self
                .0
                .video
                .media_shrink(&info, *target_bytes, &out, &progress, cancel)
                .await
                .map(|o| (o.path, o.size)),
            MediaOp::ReupFull { config } => self
                .0
                .video
                .media_reup_full(&info, config, &out, &progress, cancel)
                .await
                .map(|p| {
                    let size = file_size(&p);
                    (p, size)
                }),
            MediaOp::ReupReels {
                config, segment, ..
            } => self
                .0
                .video
                .media_reup_reel(&info, config, segment, &out, &progress, cancel)
                .await
                .map(|p| {
                    let size = file_size(&p);
                    (p, size)
                }),
            MediaOp::Zip => unreachable!(),
        };
        self.media().reserved.lock().remove(&out);
        res
    }

    async fn run_zip(
        &self,
        job: &MediaJob,
        cancel: &CancellationToken,
    ) -> Result<(PathBuf, u64), VideoError> {
        let wanted =
            media::pack::zip_path(&job.inputs).ok_or(VideoError::Media(MediaProblem::Missing))?;
        let out = self.reserve_output(wanted);
        self.update_job(&job.id, |j| {
            j.state = JobState::Running;
            j.started_at = Some(now_ms());
            j.output = Some(out.clone());
            j.name = media::file_name(&out);
            j.progress = Some(0.0);
        });
        let progress = self.progress_reporter(&job.id);
        let inputs = job.inputs.clone();
        let cancel = cancel.clone();
        let target = out.clone();
        let res = tokio::task::spawn_blocking(move || {
            media::pack::pack_zip(&inputs, &target, &progress, &cancel)
        })
        .await;
        self.media().reserved.lock().remove(&out);
        res.map_err(|e| VideoError::Other(e.to_string()))?
    }

    /// Progress for a job, sent at most ~5 times a second.
    fn progress_reporter(&self, id: &str) -> impl Fn(MediaProgress) + Send + Sync + 'static {
        let core = self.clone();
        let id = id.to_string();
        let last = Arc::new(Mutex::new((Instant::now() - Duration::from_secs(1), false)));
        move |p: MediaProgress| {
            let mut l = last.lock();
            if l.0.elapsed() < Duration::from_millis(200) && l.1 == p.retrying {
                return;
            }
            *l = (Instant::now(), p.retrying);
            drop(l);
            core.update_job(&id, |j| {
                if j.state == JobState::Running {
                    j.progress = p.fraction;
                    j.retrying = p.retrying;
                }
            });
        }
    }
}

/// Any audio/video/picture target fits a file of that kind (a request from the menu may ask
/// for a file's own format, e.g. an MP4 that's already H.264: it's made again).
fn convertible(info: &MediaInfo, target: Target) -> bool {
    match info.kind {
        MediaKind::Image => target.is_image(),
        MediaKind::Audio => target.is_audio(),
        MediaKind::Video => !target.is_image() && (!target.is_audio() || info.has_audio),
        MediaKind::Other => false,
    }
}

/// Keep the newest finished utility jobs. Export history stays available until cleared.
fn prune(jobs: &mut Vec<MediaJob>) {
    let finished = jobs
        .iter()
        .filter(|j| j.state.finished() && !j.op.is_reup())
        .count();
    if finished <= KEEP_FINISHED {
        return;
    }
    let mut drop = finished - KEEP_FINISHED;
    jobs.retain(|j| {
        if drop > 0 && j.state.finished() && !j.op.is_reup() {
            drop -= 1;
            false
        } else {
            true
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manager::CoreOptions;

    #[test]
    fn requests_from_the_ui() {
        let r: MediaRequest = serde_json::from_str(
            r#"{"op":"shrink","paths":["C:\\a.mp4"],"targetBytes":20000000,"label":"Discord"}"#,
        )
        .unwrap();
        assert_eq!(
            r,
            MediaRequest::Shrink {
                paths: vec![PathBuf::from("C:\\a.mp4")],
                target_bytes: 20_000_000,
                label: "Discord".into()
            }
        );
        let r: MediaRequest =
            serde_json::from_str(r#"{"op":"convert","paths":["/a.flac"],"target":"mp3"}"#).unwrap();
        assert!(matches!(
            r,
            MediaRequest::Convert {
                target: Target::Mp3,
                quality: Quality::Standard,
                ..
            }
        ));
        let op = serde_json::to_value(MediaOp::Shrink {
            target_bytes: 5,
            label: "x".into(),
        })
        .unwrap();
        assert_eq!(
            op,
            serde_json::json!({"type": "shrink", "targetBytes": 5, "label": "x"})
        );
    }

    #[test]
    fn old_finished_jobs_drop_off() {
        let job = |i: usize, state| MediaJob {
            id: i.to_string(),
            op: MediaOp::Zip,
            inputs: vec![],
            name: String::new(),
            output: None,
            state,
            progress: None,
            retrying: false,
            problem: None,
            detail: None,
            before: 0,
            after: None,
            created_at: 0,
            started_at: None,
            finished_at: None,
        };
        let mut jobs: Vec<MediaJob> = (0..KEEP_FINISHED + 5)
            .map(|i| job(i, JobState::Done))
            .collect();
        jobs.insert(2, job(999, JobState::Running));
        prune(&mut jobs);
        assert_eq!(jobs.len(), KEEP_FINISHED + 1);
        assert!(jobs.iter().any(|j| j.id == "999"));
        assert_eq!(jobs.last().unwrap().id, (KEEP_FINISHED + 4).to_string());
    }

    #[tokio::test]
    async fn export_settings_restore_without_leaking_into_progress_payloads() {
        let dir = tempfile::tempdir().unwrap();
        let options = || CoreOptions {
            data_dir: dir.path().to_path_buf(),
            ipc: false,
            clipboard: false,
        };
        let core = Core::start(options()).await.unwrap();
        let op = MediaOp::ReupReels {
            config: Arc::new(ReupReelsConfig {
                output_dir: Some(dir.path().join("exports")),
                ..Default::default()
            }),
            segment: Arc::new(ReupReelSegment {
                start: 0.0,
                end: 5.0,
                hook_png_base64: Some("image bytes".into()),
                ..Default::default()
            }),
            index: 1,
            total: 2,
        };
        let job = MediaJob {
            id: "interrupted".into(),
            op: op.clone(),
            inputs: vec!["input.mp4".into()],
            name: "Clip".into(),
            output: Some("partial.mp4".into()),
            state: JobState::Running,
            progress: Some(0.25),
            retrying: false,
            problem: None,
            detail: None,
            before: 100,
            after: None,
            created_at: 0,
            started_at: Some(1),
            finished_at: None,
        };
        let summary = serde_json::to_string(&job).unwrap();
        assert!(!summary.contains("image bytes"));
        let queued = MediaJob {
            id: "waiting".into(),
            output: None,
            state: JobState::Queued,
            started_at: None,
            progress: None,
            ..job.clone()
        };
        let payload = serde_json::to_string(&op).unwrap();
        core.0
            .db
            .insert_reup_jobs(&[
                (job.id, summary, payload.clone()),
                (
                    queued.id.clone(),
                    serde_json::to_string(&queued).unwrap(),
                    payload,
                ),
            ])
            .unwrap();
        core.shutdown().await;

        let reopened = Core::start(options()).await.unwrap();
        let restored = reopened
            .media_jobs()
            .into_iter()
            .find(|j| j.id == "interrupted")
            .unwrap();
        assert_eq!(restored.op, op);
        assert_eq!(restored.state, JobState::Cancelled);
        assert!(restored.output.is_none());
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if reopened
                    .media_jobs()
                    .iter()
                    .any(|j| j.id == queued.id && j.problem == Some(MediaProblem::Missing))
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(reopened.media_clear_finished(true).unwrap().is_empty());
        assert!(reopened.0.db.load_reup_jobs().unwrap().is_empty());
        reopened.shutdown().await;
    }

    #[tokio::test]
    #[ignore = "requires installed FFmpeg and FFprobe (PRISM_TEST_FFMPEG or PATH)"]
    async fn a_reel_batch_keeps_running_after_a_source_is_too_short() {
        let ffmpeg = std::env::var_os("PRISM_TEST_FFMPEG")
            .map(PathBuf::from)
            .unwrap_or_else(|| "ffmpeg".into());
        let temp = tempfile::tempdir().unwrap();
        let core = Core::start(CoreOptions {
            data_dir: temp.path().join("data"),
            ipc: false,
            clipboard: false,
        })
        .await
        .unwrap();
        if ffmpeg.is_absolute() {
            core.update_settings(&serde_json::json!({"video": {"ffmpegPath": ffmpeg}}))
                .unwrap();
        }
        assert!(core.0.video.ffmpeg_ready());
        let mut paths = Vec::new();
        for (name, length) in [("short.mp4", "0.4"), ("long.mp4", "1.5")] {
            let path = temp.path().join(name);
            let result = tokio::process::Command::new(&ffmpeg)
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc2=size=320x192:rate=30",
                    "-c:v",
                    "libx264",
                    "-t",
                    length,
                ])
                .arg(&path)
                .output()
                .await
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            paths.push(path);
        }
        paths.push(paths[1].clone());
        let output_dir = temp.path().join("ready");
        let started = core
            .media_start(MediaRequest::ReupReels {
                path: None,
                paths,
                config: ReupReelsConfig {
                    use_gpu: false,
                    output_dir: Some(output_dir.clone()),
                    segments: vec![ReupReelSegment {
                        start: 0.0,
                        end: 1.0,
                        ..Default::default()
                    }],
                    ..Default::default()
                },
            })
            .unwrap();
        assert_eq!(started.len(), 2);
        tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                if core.media_jobs().iter().all(|j| j.state.finished()) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        })
        .await
        .unwrap();
        let jobs = core.media_jobs();
        assert_eq!(jobs[0].problem, Some(MediaProblem::ClipRange));
        assert_eq!(jobs[1].state, JobState::Done, "{:?}", jobs[1].detail);
        assert!(
            jobs[1]
                .output
                .as_ref()
                .is_some_and(|p| p.starts_with(&output_dir) && p.is_file())
        );
        assert_eq!(std::fs::read_dir(&output_dir).unwrap().count(), 1);
        assert_eq!(core.0.db.load_reup_jobs().unwrap().len(), 2);
        core.shutdown().await;
    }
}
