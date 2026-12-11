import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openMenuAt } from "./MenuHost";
import { defaultBannerLayout, paintOutput, renderBanner, type BannerKind, type BannerLayout } from "./reupCanvas";
import { Icon } from "../design/icons";
import type { IconName } from "../design/icons";
import { api, inTauri } from "../lib/api";
import { formatClock } from "../lib/format";
import { t, tk } from "../lib/i18n";
import type {
  BlurMode,
  MediaFile,
  MediaRequest,
  ReelBgStyle,
  ReupQuality,
  ReupCrop,
  ReupReelSegment,
  ReupRegion,
} from "../lib/media";

interface Props {
  file: MediaFile;
  busy: boolean;
  onStart: (req: MediaRequest) => Promise<void>;
  batchPaths?: string[];
  compact?: boolean;
}

type ReupMode = "reels" | "full";
type Handle = "move" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

function Tool({ icon, label, pressed, disabled, onClick }: {
  icon: IconName | "crop" | "trim-in" | "trim-out" | "scissors" | "flip" | "gpu";
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const paths = {
    crop: "M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14",
    "trim-in": "M9 3H5v18h4m4-13 4 4-4 4m-5-4h9",
    "trim-out": "M15 3h4v18h-4m-4-13 4 4-4 4m-5-4h9",
    scissors: "M6 6 19 19M6 18 19 5M9 6a3 3 0 1 0-6 0 3 3 0 0 0 6 0Zm0 12a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z",
    flip: "M12 3v18M9 5 3 17h6Zm6 0 6 12h-6Z",
    gpu: "M6 6h12v12H6zM9 9h6v6H9zM9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3",
  };
  return (
    <button type="button" className="btn btn--icon btn--ghost reup-tool" aria-label={label}
      data-tip={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      {icon in paths ? (
        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d={paths[icon as keyof typeof paths]} />
        </svg>
      ) : <Icon name={icon as IconName} size={17} />}
    </button>
  );
}

function PlatformGuide({ platform }: { platform: "reels" | "shorts" }) {
  const shorts = platform === "shorts";
  const actions = [
    "M8 10V6l3-4c2 0 3 2 2 5h6a2 2 0 0 1 2 2l-2 9a2 2 0 0 1-2 2H8m0-10H3v10h5z",
    ...(shorts ? ["M8 14v4l3 4c2 0 3-2 2-5h6a2 2 0 0 0 2-2l-2-9a2 2 0 0 0-2-2H8m0 10H3V4h5z"] : []),
    "M20 11a8 8 0 0 1-8 8H4l1.5-3.5A8 8 0 1 1 20 11Z",
    "M21 10 13 3v5c-6 0-9 4-10 11 3-4 6-6 10-6v5Z",
  ];
  return (
    <div className="reup-studio__guide" data-platform={platform} aria-hidden="true">
      <div className="reup-studio__safe" />
      <div className="reup-studio__guide-header">
        <Icon name="chevron-left" size={14} /> <strong>{shorts ? "Shorts" : "Reels"}</strong>
        <Icon name={shorts ? "search" : "video"} size={14} />
      </div>
      <div className="reup-studio__guide-actions">
        {actions.map((d) => <svg key={d} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>)}
        <Icon name={shorts ? "music-note" : "more"} size={14} />
      </div>
      <div className="reup-studio__guide-caption"><i /><b /><b /><span /></div>
      {shorts && <div className="reup-studio__guide-bottom"><i /><i /><i /><i /><i /></div>}
    </div>
  );
}

const OPTIONS_KEY = "prism.reup.options";

function readOptions(): Record<string, unknown> {
  try {
    const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "null");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

function parseClock(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number.isFinite(Number(s)) ? Number(s) : null;
  if (!/^\d+(?::\d+){1,2}(?:\.\d+)?$/.test(s)) return null;
  const parts = s.split(":").map((x) => Number(x.trim()));
  if (parts.some((n, i) => !Number.isFinite(n) || (i > 0 && n >= 60))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

const MODE_LABEL: Record<BlurMode, string> = {
  blur: tk("Blur"),
  cover: tk("Cover"),
  delogo: tk("Delogo"),
};

const MIN_CLIP = 0.1;
const WHOLE_FRAME = { x: 0, y: 0, w: 1, h: 1 };

function seekVideo(video: HTMLVideoElement, time: number) {
  video.currentTime = Math.max(0, Math.min(video.duration || time, time));
}

function newClip(start: number, end: number, index: number): ReupReelSegment {
  return { start, end, label: `Reel ${String(index + 1).padStart(2, "0")}`, hookText: "", ctaText: "", freezeSec: 0, ctaTailSec: 4 };
}

function clipClock(seconds: number) {
  const ms = Math.round(seconds * 1000);
  const fraction = String(ms % 1000).padStart(3, "0").replace(/0+$/, "");
  return `${formatClock(Math.floor(ms / 1000))}${fraction && `.${fraction}`}`;
}

async function pickOutputFolder(): Promise<string | null> {
  if (!inTauri) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ directory: true, multiple: false });
  return typeof r === "string" ? r : null;
}

function ClockInput({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (sec: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);

  return (
    <input
      type="text"
      value={text ?? clipClock(value)}
      onChange={(e) => {
        const next = e.target.value;
        setText(next);
        const parsed = parseClock(next);
        if (parsed != null) onCommit(parsed);
      }}
      onBlur={() => setText(null)}
      className="reup__input reup__input--time tnum"
    />
  );
}

export function ReupStudio(props: Props) {
  return <StudioEditor key={props.file.path} {...props} />;
}

function StudioEditor({ file, busy, onStart, batchPaths = [] }: Props) {
  const duration = file.duration ?? 0;
  const lastFrame = Math.max(0, duration - 1 / (file.fps || 30));
  const [saved] = useState(readOptions);
  const [mode, setMode] = useState<ReupMode>(saved.mode === "full" ? "full" : "reels");
  const [scrub, setScrub] = useState(() => Math.min(30, Math.floor(duration / 4)));
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const [playable, setPlayable] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [playError, setPlayError] = useState(false);
  const sourceVideo = useRef<HTMLVideoElement>(null);
  const sourceFrame = useRef<HTMLImageElement>(null);
  const targetCanvas = useRef<HTMLCanvasElement>(null);
  const paint = useRef(() => {});
  const freezeTimer = useRef<number | null>(null);

  // Shared transform + logo regions
  const [regions, setRegions] = useState<ReupRegion[]>([]);
  const [selectedReg, setSelectedReg] = useState<number | null>(null);
  const [drawMode, setDrawMode] = useState<BlurMode>("blur");
  const [crop, setCrop] = useState<ReupCrop | null>(null);
  const [stageMode, setStageMode] = useState<"mask" | "crop" | null>(null);
  const [overlay, setOverlay] = useState<"clean" | "reels" | "shorts">("reels");
  const [hflip, setHflip] = useState(saved.hflip === true);
  const [zoom, setZoom] = useState(typeof saved.zoom === "number" && saved.zoom >= 1 && saved.zoom <= 2 ? saved.zoom : 1);
  const [speed, setSpeed] = useState(typeof saved.speed === "number" && saved.speed >= 0.9 && saved.speed <= 1.2 ? saved.speed : 1);
  const [bgStyle, setBgStyle] = useState<ReelBgStyle>(saved.bgStyle === "black" || saved.bgStyle === "dark" ? saved.bgStyle : "blur");
  const [quality, setQuality] = useState<ReupQuality>(saved.quality === "high" || saved.quality === "fast" ? saved.quality : "balanced");
  const [useGpu, setUseGpu] = useState(saved.useGpu !== false);
  const [outputDir, setOutputDir] = useState(typeof saved.outputDir === "string" ? saved.outputDir : "");

  useEffect(() => {
    try {
      localStorage.setItem(OPTIONS_KEY, JSON.stringify({ mode, hflip, zoom, speed, bgStyle, quality, useGpu, outputDir }));
    } catch { /* storage is optional */ }
  }, [mode, hflip, zoom, speed, bgStyle, quality, useGpu, outputDir]);

  // Reels segments
  const [activeIdx, setActiveIdx] = useState(0);
  const bannerInput = useRef<HTMLTextAreaElement>(null);
  const [bannerKind, setBannerKind] = useState<BannerKind>("hook");
  const [bannerLayouts, setBannerLayouts] = useState<Record<number, Partial<Record<BannerKind, BannerLayout>>>>({});
  const trimDrag = useRef<{ edge: "start" | "end"; x: number; initial: number }>(null);
  const [segments, setSegments] = useState(() => [newClip(0, Math.min(90, duration), 0)]);

  // Interactive draw / move / resize state
  const stageRef = useRef<HTMLDivElement>(null);
  const [dragBox, setDragBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [editAction, setEditAction] = useState<{
    idx: number;
    handle: Handle;
    startPt: { x: number; y: number };
    orig: ReupRegion;
  } | null>(null);

  useEffect(() => {
    if (playable) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setFrameLoading(true);
      void api
        .mediaPreviewFrame(file.path, Math.min(scrub, lastFrame))
        .then((url) => {
          if (!cancelled) setFrameUrl(url);
        })
        .catch(() => {
          if (!cancelled) setFrameUrl(null);
        })
        .finally(() => {
          if (!cancelled) setFrameLoading(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [file.path, scrub, lastFrame, playable]);

  const seek = (time: number) => {
    if (freezeTimer.current !== null) {
      window.clearTimeout(freezeTimer.current);
      freezeTimer.current = null;
      setPlaying(false);
    }
    const target = Math.max(0, Math.min(duration, time));
    setScrub(target);
    const video = sourceVideo.current;
    if (video?.readyState) seekVideo(video, Math.min(target, lastFrame));
  };
  const jump = (delta: number) => seek(scrub + delta);

  const relPoint = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const startBoxEdit = (e: React.PointerEvent, idx: number, handle: Handle) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    setSelectedReg(idx);
    const pt = relPoint(e.clientX, e.clientY);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setEditAction({ idx, handle, startPt: pt, orig: { ...regions[idx]! } });
  };

  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!stageMode || (!frameUrl && !playable) || e.button !== 0 || (e.target as HTMLElement).closest(".reup-box")) return;
    sourceVideo.current?.pause();
    setSelectedReg(null);
    const pt = relPoint(e.clientX, e.clientY);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragBox({ x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
  };

  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pt = relPoint(e.clientX, e.clientY);
    if (editAction) {
      const { idx, handle, startPt, orig } = editAction;
      const dx = pt.x - startPt.x;
      const dy = pt.y - startPt.y;
      const minSize = 0.02;
      let { x, y, w, h } = orig;

      if (handle === "move") {
        x = Math.max(0, Math.min(1 - w, orig.x + dx));
        y = Math.max(0, Math.min(1 - h, orig.y + dy));
      } else {
        let left = orig.x;
        let top = orig.y;
        let right = orig.x + orig.w;
        let bottom = orig.y + orig.h;
        if (handle.includes("w")) left = Math.max(0, Math.min(right - minSize, orig.x + dx));
        if (handle.includes("e")) right = Math.min(1, Math.max(left + minSize, right + dx));
        if (handle.includes("n")) top = Math.max(0, Math.min(bottom - minSize, orig.y + dy));
        if (handle.includes("s")) bottom = Math.min(1, Math.max(top + minSize, bottom + dy));
        x = left;
        y = top;
        w = right - left;
        h = bottom - top;
      }
      setRegions((list) => list.map((r, i) => (i === idx ? { ...r, x, y, w, h } : r)));
      return;
    }
    if (dragBox) {
      setDragBox((b) => (b ? { ...b, x1: pt.x, y1: pt.y } : null));
    }
  };

  const onStagePointerUp = () => {
    if (editAction) {
      setEditAction(null);
      return;
    }
    if (!dragBox) return;
    const x = Math.min(dragBox.x0, dragBox.x1);
    const y = Math.min(dragBox.y0, dragBox.y1);
    const w = Math.abs(dragBox.x1 - dragBox.x0);
    const h = Math.abs(dragBox.y1 - dragBox.y0);
    setDragBox(null);
    if (w >= 0.02 && h >= 0.02) {
      if (stageMode === "crop") {
        setCrop({ x, y, w, h });
        return;
      }
      setRegions((r) => {
        const next = [...r, { x, y, w, h, mode: drawMode }];
        setSelectedReg(next.length - 1);
        return next;
      });
    }
  };

  const updateSeg = (idx: number, patch: Partial<ReupReelSegment>) => {
    setSegments((list) => list.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const addQuickReel = (lenSec: number) => {
    const start = Math.max(0, Math.min(duration - MIN_CLIP, scrub));
    const end = Math.min(duration, start + lenSec);
    setSegments((list) => {
      const next = [
        ...list,
        newClip(start, end, list.length),
      ];
      setActiveIdx(next.length - 1);
      return next;
    });
  };

  const setActiveRangeFromCursor = (kind: "start" | "end" | "90s") => {
    const idx = Math.min(activeIdx, Math.max(0, segments.length - 1));
    const cur = segments[idx];
    if (!cur) return;
    if (kind === "90s") {
      const start = Math.max(0, Math.min(duration - MIN_CLIP, scrub));
      const end = Math.min(duration, start + 90);
      updateSeg(idx, { start, end });
    } else if (kind === "start") {
      const start = Math.max(0, Math.min(duration - MIN_CLIP, scrub));
      const end = cur.end <= start ? Math.min(duration, start + 90) : cur.end;
      updateSeg(idx, { start, end });
    } else {
      const end = Math.min(duration, Math.max(MIN_CLIP, scrub));
      const start = cur.start >= end ? Math.max(0, end - 90) : cur.start;
      updateSeg(idx, { start, end });
    }
  };

  const validReels = segments.length > 0 && segments.every((s) => s.start >= 0 && s.end <= duration && s.end - s.start >= MIN_CLIP - 1e-8);
  const nextStart = Math.max(0, ...segments.map((s) => s.end));
  const splitRemaining = () => {
    const next = [...segments];
    for (let start = nextStart; duration - start >= MIN_CLIP; start += 90) {
      next.push(newClip(start, Math.min(start + 90, duration), next.length));
    }
    setSegments(next);
    setActiveIdx(segments.length);
  };
  const activeSeg = segments[Math.min(activeIdx, Math.max(0, segments.length - 1))];
  const selectedIndex = Math.min(activeIdx, Math.max(0, segments.length - 1));
  const clipOnTimeline = mode === "reels" && activeSeg && duration > 0 &&
    activeSeg.start >= 0 && activeSeg.end <= duration && activeSeg.start < activeSeg.end ? activeSeg : null;
  const layouts = bannerLayouts[selectedIndex];
  const hookLayout = layouts?.hook ?? defaultBannerLayout("hook");
  const ctaLayout = layouts?.cta ?? defaultBannerLayout("cta");
  const bannerLayout = bannerKind === "hook" ? hookLayout : ctaLayout;
  const hookBanner = useMemo(() => renderBanner(activeSeg?.hookText ?? "", "hook", hookLayout),
    [activeSeg?.hookText, layouts?.hook]);
  const ctaBanner = useMemo(() => renderBanner(activeSeg?.ctaText ?? "", "cta", ctaLayout),
    [activeSeg?.ctaText, layouts?.cta]);
  const updateBanner = (kind: BannerKind, patch: Partial<BannerLayout>) => {
    setBannerLayouts((all) => ({
      ...all,
      [selectedIndex]: {
        ...all[selectedIndex],
        [kind]: { ...defaultBannerLayout(kind), ...all[selectedIndex]?.[kind], ...patch },
      },
    }));
  };

  const removeClip = () => {
    sourceVideo.current?.pause();
    setSegments((list) => list.filter((_, index) => index !== selectedIndex));
    setBannerLayouts((all) => {
      const next: typeof all = {};
      for (const [key, layout] of Object.entries(all)) {
        const index = Number(key);
        if (index !== selectedIndex) next[index > selectedIndex ? index - 1 : index] = layout;
      }
      return next;
    });
    setActiveIdx(Math.min(selectedIndex, Math.max(0, segments.length - 2)));
  };

  const exportNow = async (paths: string[]) => {
    const dir = outputDir.trim() ? outputDir.trim() : null;
    if (mode === "full") {
      await onStart({
        op: "reupFull",
        paths,
        config: { hflip, zoom, speed, regions, crop, quality, useGpu, outputDir: dir },
      });
    } else if (validReels) {
      const renderedSegments: ReupReelSegment[] = segments.map((seg, index) => {
        const hook = renderBanner(seg.hookText, "hook", bannerLayouts[index]?.hook ?? defaultBannerLayout("hook"));
        const cta = renderBanner(seg.ctaText, "cta", bannerLayouts[index]?.cta ?? defaultBannerLayout("cta"));
        return {
          ...seg,
          hookPngBase64: hook?.url,
          ctaPngBase64: cta?.url,
          hookPosition: hook?.position,
          ctaPosition: cta?.position,
        };
      });
      await onStart({
        op: "reupReels",
        paths,
        config: {
          segments: renderedSegments,
          hflip,
          zoom,
          regions,
          crop,
          bgStyle,
          quality,
          useGpu,
          outputDir: dir,
        },
      });
    }
  };

  const trim = (edge: "start" | "end", time: number) => {
    if (!activeSeg) return;
    const start = Math.min(duration, Math.max(0, activeSeg.start));
    const end = Math.min(duration, Math.max(0, activeSeg.end));
    const target = edge === "start"
      ? Math.max(0, Math.min(end - MIN_CLIP, time))
      : Math.min(duration, Math.max(start + MIN_CLIP, time));
    updateSeg(selectedIndex, { [edge]: target });
    sourceVideo.current?.pause();
    seek(target);
  };
  const percent = (time: number) => 100 * time / duration + "%";
  const toggleStage = (tool: "mask" | "crop") => {
    setStageMode(stageMode === tool ? null : tool);
    setSelectedReg(null);
  };
  const addHookClip = () => {
    addQuickReel(30);
    setBannerKind("hook");
    requestAnimationFrame(() => bannerInput.current?.focus());
  };
  const frameCrop = crop ?? WHOLE_FRAME;
  const video = sourceVideo.current;
  const sourceRatio = playable && video?.videoHeight ? video.videoWidth / video.videoHeight : (file.width || 16) / (file.height || 9);
  const croppedRatio = sourceRatio * frameCrop.w / frameCrop.h;
  const hasReels = mode === "reels";
  const targetRatio = hasReels ? 9 / 16 : croppedRatio;
  const hasFrame = playable || !!frameUrl;
  const canTrim = hasReels && duration >= MIN_CLIP;
  const outputs = (hasReels ? segments.length : 1) * batchPaths.length;
  const draggingBanner = useRef<{ kind: BannerKind; offsetX: number; offsetY: number }>(null);

  const paintPreview = () => {
    const canvas = targetCanvas.current;
    const source = playable ? sourceVideo.current : sourceFrame.current;
    if (canvas && source && (source instanceof HTMLVideoElement ? source.readyState >= 2 : source.complete)) {
      paintOutput(canvas, source, { sourceRatio, crop: frameCrop, flip: hflip, zoom, background: hasReels ? bgStyle : null, regions });
    }
  };
  useEffect(() => {
    paint.current = paintPreview;
    paintPreview();
  });
  useEffect(() => {
    const video = sourceVideo.current;
    if (video) video.playbackRate = hasReels ? 1 : speed;
  }, [hasReels, speed, playable]);
  useEffect(() => () => {
    if (freezeTimer.current !== null) window.clearTimeout(freezeTimer.current);
  }, []);

  function finishClip(video: HTMLVideoElement, clip: ReupReelSegment) {
    if (freezeTimer.current !== null) return;
    const freezeMs = Math.round(clip.freezeSec * 30) * 1000 / 30;
    if (freezeMs > 0) {
      freezeTimer.current = window.setTimeout(() => {
        freezeTimer.current = null;
        setPlaying(false);
      }, freezeMs);
    } else {
      setPlaying(false);
    }
    video.pause();
    seekVideo(video, Math.min(lastFrame, Math.max(clip.start, clip.end - 1 / (file.fps || 30))));
    setScrub(clip.end);
  }

  useEffect(() => {
    const video = sourceVideo.current;
    if (!video || !playable || !playing) return;
    let next = 0;
    const tick = () => {
      const time = video.currentTime;
      if (clipOnTimeline && time >= clipOnTimeline.end) {
        finishClip(video, clipOnTimeline);
        return;
      }
      paint.current();
      next = video.requestVideoFrameCallback(tick);
    };
    next = video.requestVideoFrameCallback(tick);
    return () => video.cancelVideoFrameCallback(next);
  }, [clipOnTimeline?.start, clipOnTimeline?.end, clipOnTimeline?.freezeSec, file.fps, lastFrame, playable, playing]);

  function togglePlayback() {
    const video = sourceVideo.current;
    if (!video || !playable) return;
    if (freezeTimer.current !== null) {
      seek(scrub);
      return;
    }
    if (!video.paused) {
      video.pause();
      return;
    }
    if (clipOnTimeline && (scrub < clipOnTimeline.start || scrub >= clipOnTimeline.end - 1 / (file.fps || 30))) {
      seek(clipOnTimeline.start);
    } else if (!clipOnTimeline && (video.ended || scrub >= duration)) {
      seek(0);
    }
    void video.play().catch((error: DOMException) => {
      if (error.name !== "AbortError") setPlayError(true);
    });
  }

  function renderPreviewBanner(kind: BannerKind, banner: ReturnType<typeof renderBanner>, layout: BannerLayout) {
    if (!banner) return null;
    return <button type="button" className="reup-studio__banner" style={banner.style} aria-label={kind === "hook" ? t("Hook") : "CTA"}
      onClick={() => setBannerKind(kind)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const rect = e.currentTarget.parentElement!.getBoundingClientRect();
        draggingBanner.current = { kind,
          offsetX: (e.clientX - rect.left) / rect.width * 100 - layout.x,
          offsetY: (e.clientY - rect.top) / rect.height * 100 - layout.y };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const drag = draggingBanner.current;
        if (!drag || drag.kind !== kind) return;
        const rect = e.currentTarget.parentElement!.getBoundingClientRect();
        updateBanner(kind, {
          x: Math.round(Math.max(0, Math.min(100, (e.clientX - rect.left) / rect.width * 100 - drag.offsetX))),
          y: Math.round(Math.max(0, Math.min(100, (e.clientY - rect.top) / rect.height * 100 - drag.offsetY))),
        });
      }}
      onLostPointerCapture={() => { draggingBanner.current = null; }}>
      <img src={banner.url} alt="" draggable={false} />
    </button>;
  }

  return (
    <div className="reup-studio">
      <div className="reup-studio__source">
        <div className="reup-studio__bar">
          <div className="reup-studio__tools" role="group" aria-label={t("Source video")}>
            <Tool icon="crop" label={t("Crop frame")} pressed={stageMode === "crop"} disabled={!hasFrame} onClick={() => toggleStage("crop")} />
            <Tool icon="shield" label={t("Mask regions")} pressed={stageMode === "mask"} disabled={!hasFrame} onClick={() => toggleStage("mask")} />
            {stageMode === "crop" && crop && <Tool icon="retry" label={t("Reset crop")} onClick={() => setCrop(null)} />}
            {stageMode === "mask" && (
              <>
                <select className="reup-ws__select" aria-label={t("Brush:")} value={selectedReg == null ? drawMode : regions[selectedReg]?.mode ?? drawMode} onChange={(e) => {
                  const next = e.target.value as BlurMode;
                  setDrawMode(next);
                  if (selectedReg != null) setRegions((list) => list.map((r, i) => i === selectedReg ? { ...r, mode: next } : r));
                }}>
                  {(["blur", "cover", "delogo"] as const).map((mode) => <option key={mode} value={mode}>{t(MODE_LABEL[mode])}</option>)}
                </select>
                <Tool icon="trash" label={t("Clear boxes")} disabled={!regions.length} onClick={() => { setRegions([]); setSelectedReg(null); }} />
              </>
            )}
          </div>
          <span className="reup-studio__hint" role="status">
            {stageMode === "crop" ? t("Drag over the area to keep.") : stageMode === "mask" ? t("Drag on the frame to mask a region. Drag its edges to resize.") : ""}
          </span>
        </div>
        <div className="reup__opts">
          <Tool icon="flip" label={t("Flip horizontal")} pressed={hflip} onClick={() => setHflip(!hflip)} />
          <label className="reup__num reup-studio__zoom" data-tip={t("Zoom")}>
            <Icon name="search" size={15} />
            <input type="range" min={1} max={1.4} step={0.02} value={zoom} aria-label={t("Zoom")}
              onChange={(e) => setZoom(Number(e.target.value))} />
            <b className="tnum">{zoom.toFixed(2)}×</b>
          </label>
          {mode === "full" && (
            <label className="reup__num" data-tip={t("Speed")}>
              <Icon name="speed-limiter" size={15} />
              <select aria-label={t("Speed")} value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
                {[1, 1.02, 1.04, 1.06].map((rate) => <option key={rate} value={rate}>{rate.toFixed(2)}×</option>)}
              </select>
            </label>
          )}
          <label className="reup__num" data-tip={t("Quality")}>
            <Icon name="settings" size={15} />
            <select aria-label={t("Quality")} value={quality} onChange={(e) => setQuality(e.target.value as ReupQuality)}>
              <option value="fast">{t("Fast")}</option>
              <option value="balanced">{t("Balanced")}</option>
              <option value="high">{t("High")}</option>
            </select>
          </label>
          <Tool icon="gpu" label={t("GPU encode")} pressed={useGpu} onClick={() => setUseGpu(!useGpu)} />
        </div>
          <div className="reup__stage-wrap">
            <div
              ref={stageRef}
              className="reup__stage" data-tool={stageMode ?? "none"} style={{ aspectRatio: sourceRatio, width: `min(100%, calc(var(--reup-stage-max) * ${sourceRatio}))` }}
              onPointerDown={onStagePointerDown}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
              onPointerCancel={() => { setDragBox(null); setEditAction(null); }}
            >
              {inTauri && <video ref={sourceVideo} src={convertFileSrc(file.path)} className="reup__img" hidden={!playable}
                preload="auto" playsInline muted={muted}
                onLoadedMetadata={(e) => { seekVideo(e.currentTarget, Math.min(scrub, lastFrame)); }}
                onLoadedData={() => { setPlayable(true); setPlayError(false); }}
                onSeeked={() => paint.current()}
                onTimeUpdate={(e) => { if (!e.currentTarget.paused) setScrub(Math.min(clipOnTimeline?.end ?? duration, e.currentTarget.currentTime)); }}
                onPlay={() => { setPlaying(true); setPlayError(false); }}
                onPause={() => { if (freezeTimer.current === null) setPlaying(false); }}
                onEnded={(e) => {
                  if (clipOnTimeline) finishClip(e.currentTarget, clipOnTimeline);
                  else { setPlaying(false); setScrub(duration); }
                }}
                onError={() => { setPlayable(false); setPlaying(false); setPlayError(true); }} />}
              {!playable && (frameUrl ? (
                <img ref={sourceFrame} src={frameUrl} alt={file.name} draggable={false} className="reup__img" onLoad={() => paint.current()} />
              ) : (
                <div className="reup__placeholder t-small text-tertiary">
                  {frameLoading ? t("Reading frame…") : t("Preview frame unavailable")}
                </div>
              ))}

              {stageMode !== "crop" && regions.map((reg, i) => {
                const isSel = selectedReg === i;
                return (
                  <div
                    key={i}
                    className={`reup-box reup-box--${reg.mode}${isSel ? " is-active" : ""}`}
                    style={{
                      left: `${reg.x * 100}%`,
                      top: `${reg.y * 100}%`,
                      width: `${reg.w * 100}%`,
                      height: `${reg.h * 100}%`,
                    }}
                    onPointerDown={(e) => startBoxEdit(e, i, "move")}
                  >
                    <span className="reup-box__tag">
                      #{i + 1} {t(MODE_LABEL[reg.mode])}
                    </span>
                    <button
                      type="button"
                      className="reup-box__del"
                      aria-label={t("Remove")}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setRegions((list) => list.filter((_, idx) => idx !== i));
                        if (selectedReg === i) setSelectedReg(null);
                      }}
                    >
                      ×
                    </button>
                    {(["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const).map((h) => (
                      <span
                        key={h}
                        className={`reup-handle reup-handle--${h}`}
                        onPointerDown={(e) => startBoxEdit(e, i, h)}
                      />
                    ))}
                  </div>
                );
              })}

              {crop && !dragBox && (
                <div className="reup__crop-box" style={{ left: crop.x * 100 + "%", top: crop.y * 100 + "%",
                  width: crop.w * 100 + "%", height: crop.h * 100 + "%" }} />
              )}
              {dragBox && (
                <div
                  className={stageMode === "crop" ? "reup__crop-box" : "reup-box reup-box--draft"}
                  style={{
                    left: `${Math.min(dragBox.x0, dragBox.x1) * 100}%`,
                    top: `${Math.min(dragBox.y0, dragBox.y1) * 100}%`,
                    width: `${Math.abs(dragBox.x1 - dragBox.x0) * 100}%`,
                    height: `${Math.abs(dragBox.y1 - dragBox.y0) * 100}%`,
                  }}
                />
              )}
            </div>
          </div>
        <div className="reup__scrub">
          <div className="reup__clock-row tnum">
            <b>{clipClock(scrub)}</b>
            {clipOnTimeline && <span className="reup__clip-range">{clipClock(clipOnTimeline.start)} – {clipClock(clipOnTimeline.end)}</span>}
            <span className="text-tertiary">{clipClock(duration)}</span>
          </div>
          <div className="reup__scrub-rail" dir="ltr">
            <div className="reup__scrub-track" aria-hidden="true">
              {clipOnTimeline && <span className="reup__scrub-selection" style={{ left: percent(clipOnTimeline.start), width: percent(clipOnTimeline.end - clipOnTimeline.start) }} />}
            </div>
            <input type="range" min={0} max={duration} step="any" value={scrub}
              disabled={!duration} onChange={(e) => seek(Number(e.target.value))}
              aria-label={t("Timeline")} aria-valuetext={clipClock(scrub)} />
            {clipOnTimeline && (["start", "end"] as const).map((edge) => (
              <button key={edge} type="button" className="reup__trim-handle" data-edge={edge}
                aria-label={edge === "start" ? t("Start") : t("End")}
                data-tip={edge === "start" ? t("Start") : t("End")}
                aria-valuemin={0} aria-valuemax={duration} aria-valuenow={clipOnTimeline[edge]} role="slider"
                style={{ left: "calc(7px + (100% - 14px) * " + clipOnTimeline[edge] / duration + ")" }}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  const rect = e.currentTarget.parentElement!.getBoundingClientRect();
                  const midpoint = rect.left + 7 + (rect.width - 14) * (clipOnTimeline.start + clipOnTimeline.end) / (2 * duration);
                  // Expanded targets can overlap for a short clip. Grab the nearer boundary.
                  const nearest = e.clientX < midpoint ? "start" : "end";
                  trimDrag.current = { edge: nearest, x: e.clientX, initial: clipOnTimeline[nearest] };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  const drag = trimDrag.current;
                  if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
                  const rect = e.currentTarget.parentElement!.getBoundingClientRect();
                  const time = drag.initial + (e.clientX - drag.x) * duration / (rect.width - 14);
                  trim(drag.edge, Math.round(10 * time) / 10);
                }}
                onLostPointerCapture={() => { trimDrag.current = null; }}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  trim(edge, clipOnTimeline[edge] + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 0.1));
                }}
              />
            ))}
          </div>
          {hasReels && duration > 0 && segments.length > 1 && (
            <div className="reup-studio__clip-track" dir="ltr" role="group" aria-label={t("Reels clips ({count})", { count: segments.length })}>
              {segments.map((segment, index) => {
                const start = Math.min(duration, Math.max(0, segment.start));
                const end = Math.min(duration, Math.max(start, segment.end));
                if (end <= start) return null;
                const label = segment.label || "Reel " + (index + 1);
                return <button key={index} type="button" aria-pressed={index === selectedIndex}
                  aria-label={label} data-tip={label}
                  style={{ left: percent(start), width: percent(end - start) }}
                  onClick={() => { sourceVideo.current?.pause(); setActiveIdx(index); seek(start); }} />;
              })}
            </div>
          )}
        </div>
        <div className="reup-studio__bar reup-studio__transport">
          <div className="reup-studio__tools">
            <Tool icon={playing ? "pause" : "play"} label={playing ? t("Pause") : t("Play")} disabled={!playable} onClick={togglePlayback} />
            <Tool icon={muted ? "sound-off" : "sound"} label={t("Mute preview")} pressed={muted} disabled={!playable} onClick={() => setMuted(!muted)} />
            <Tool icon="chevron-left" label={t("Back 10 seconds")} disabled={!duration} onClick={() => jump(-10)} />
            <Tool icon="chevron-right" label={t("Forward 10 seconds")} disabled={!duration} onClick={() => jump(10)} />
            {hasReels && <>
              <Tool icon="trim-in" label={t("Set Start ({time})", { time: formatClock(scrub) })} disabled={!activeSeg || !canTrim} onClick={() => setActiveRangeFromCursor("start")} />
              <Tool icon="trim-out" label={t("Set End ({time})", { time: formatClock(scrub) })} disabled={!activeSeg || !canTrim} onClick={() => setActiveRangeFromCursor("end")} />
              <Tool icon="scissors" label={t("Cut 90s from cursor ({time})", { time: formatClock(scrub) })} disabled={!activeSeg || !canTrim} onClick={() => setActiveRangeFromCursor("90s")} />
              <Tool icon="bolt" label={t("Create a hook clip from this moment")} disabled={!canTrim} onClick={addHookClip} />
            </>}
          </div>
          {hasReels && <div className="reup-studio__tools">
            <Tool icon="playlist" label={t("Split remaining into 90s clips")} disabled={duration - nextStart < MIN_CLIP} onClick={splitRemaining} />
            <Tool icon="plus" label={t("New 90s clip")} disabled={!canTrim} onClick={() => addQuickReel(90)} />
            <Tool icon="trash" label={t("Remove")} disabled={!activeSeg} onClick={removeClip} />
          </div>}
        </div>
        {playError && <small className="text-tertiary" role="status">{t("This video cannot play in the preview. You can still scrub the timeline.")}</small>}
        {hasReels && activeSeg && (
          <div className="reup-studio__clip" key={selectedIndex}>
            <div className="reup-studio__clip-head">
              <select className="reup-ws__select" aria-label={t("Reels clips ({count})", { count: segments.length })} value={selectedIndex}
                onChange={(e) => { const index = Number(e.target.value); sourceVideo.current?.pause(); setActiveIdx(index); seek(segments[index].start); }}>
                {segments.map((seg, i) => <option key={i} value={i}>{i + 1}/{segments.length} · {seg.label || "Reel " + (i + 1)}</option>)}
              </select>
              <input className="reup__input" type="text" aria-label={t("Clip name")} maxLength={60} value={activeSeg.label ?? ""}
                onChange={(e) => updateSeg(selectedIndex, { label: e.target.value })} />
              <span className="reup-studio__times">
                <label><span className="sr-only">{t("Start")}</span><ClockInput value={activeSeg.start} onCommit={(v) => trim("start", v)} /></label>
                <span aria-hidden="true">–</span>
                <label><span className="sr-only">{t("End")}</span><ClockInput value={activeSeg.end} onCommit={(v) => trim("end", v)} /></label>
              </span>
              <label className="reup-studio__freeze" data-tip={t("Freeze (s)")}>
                <Icon name="pause" size={14} /><span className="sr-only">{t("Freeze (s)")}</span>
                <input className="reup__input reup__input--xs" type="number" min={0} max={6} step={0.5}
                  value={activeSeg.freezeSec} onChange={(e) => updateSeg(selectedIndex, { freezeSec: Math.min(6, Math.max(0, Number(e.target.value))) })} />
              </label>
            </div>
            <div className="reup-studio__banner-editor">
              <div className="reup-studio__text-tabs" role="group" aria-label={t("Banner layout")}>
                <button type="button" className="btn btn--sm" aria-pressed={bannerKind === "hook"} onClick={() => setBannerKind("hook")}>{t("Hook")}</button>
                <button type="button" className="btn btn--sm" aria-pressed={bannerKind === "cta"} onClick={() => setBannerKind("cta")}>CTA</button>
                <Tool icon="retry" label={t("Reset banner layout")} onClick={() => updateBanner(bannerKind, defaultBannerLayout(bannerKind))} />
              </div>
              <textarea ref={bannerInput} className="reup__input" aria-label={bannerKind === "hook" ? t("Top hook banner…") : t("Cliffhanger CTA (e.g. Watch part 2 in comments)…")}
                placeholder={bannerKind === "hook" ? t("Top hook banner…") : t("Cliffhanger CTA (e.g. Watch part 2 in comments)…")} rows={2} maxLength={160}
                value={bannerKind === "hook" ? activeSeg.hookText : activeSeg.ctaText}
                onChange={(e) => updateSeg(selectedIndex, { [bannerKind === "hook" ? "hookText" : "ctaText"]: e.target.value })} />
              <div className="reup-studio__banner-controls">
                {([
                  ["x", t("Horizontal position"), 0, 100, "%"],
                  ["y", t("Vertical position"), 0, 100, "%"],
                  ["width", t("Banner width"), 25, 90, "%"],
                  ["spacing", t("Line spacing"), 0, 40, "px"],
                ] as const).map(([key, label, min, max, unit]) => (
                  <label key={key} className="reup-studio__banner-control">
                    {key === "x" || key === "y" ? key.toUpperCase() : label}
                    <span><input className="reup__input" type="number" min={min} max={max} aria-label={label} value={bannerLayout[key]}
                      onChange={(e) => updateBanner(bannerKind, { [key]: Math.max(min, Math.min(max, Number(e.target.value))) })} />{unit}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <aside className="reup-studio__output" aria-label={t("Export")}>
        <div className="reup-studio__bar">
          <div className="reup-studio__tools">
            <Tool icon="mini-mode" label={t("Facebook Reels (9:16)")} pressed={hasReels} onClick={() => setMode("reels")} />
            <Tool icon="monitor" label={t("Full video")} pressed={!hasReels} onClick={() => setMode("full")} />
          </div>
          <span className="reup-studio__hint tnum">{hasReels ? "1080 × 1920 · 9:16" : t("Full video")}</span>
        </div>
        <div className="reup-studio__canvas">
          <div className={hasReels ? "reup__phone" : "reup__phone reup__phone--full"}
            style={{ aspectRatio: targetRatio, "--target-ratio": targetRatio } as React.CSSProperties}>
            <canvas ref={targetCanvas} width={Math.max(1, Math.round(360 * Math.min(1, targetRatio)))}
              height={Math.max(1, Math.round(360 * Math.min(1, 1 / targetRatio)))} />
            {hasReels && renderPreviewBanner("hook", hookBanner, hookLayout)}
            {hasReels && (!playing || (clipOnTimeline && scrub >= clipOnTimeline.end - activeSeg.ctaTailSec))
              && renderPreviewBanner("cta", ctaBanner, ctaLayout)}
            {hasReels && overlay !== "clean" && <PlatformGuide key={overlay} platform={overlay} />}
          </div>
        </div>
        {hasReels && <div className="reup-studio__overlay">
          <button type="button" className="btn btn--sm reup-studio__overlay-button" aria-haspopup="menu"
            aria-label={t("9:16 layout preview")}
            onClick={(e) => openMenuAt(e.currentTarget, [
              { heading: t("9:16 layout preview") },
              { label: t("Clean preview"), checked: overlay === "clean", onSelect: () => setOverlay("clean") },
              { label: "YouTube Shorts", checked: overlay === "shorts", onSelect: () => setOverlay("shorts") },
              { label: "Facebook Reels", checked: overlay === "reels", onSelect: () => setOverlay("reels") },
            ], true)}>
            <Icon name="mini-mode" size={14} />
            {overlay === "reels" ? "Facebook Reels" : overlay === "shorts" ? "YouTube Shorts" : t("Clean preview")}
            <Icon name="chevron-up" size={13} />
          </button>
        </div>}
        <div className="reup-studio__bar reup-studio__export">
          {hasReels && (
            <select className="reup-ws__select" aria-label={t("Background")} value={bgStyle} onChange={(e) => setBgStyle(e.target.value as ReelBgStyle)}>
              <option value="blur">{t("Video blur")}</option>
              <option value="black">{t("Pure black")}</option>
              <option value="dark">{t("Dark slate")}</option>
            </select>
          )}
          <Tool icon="folder-open" label={outputDir || t("Save next to original")} onClick={() => void pickOutputFolder().then((d) => d && setOutputDir(d))} />
          {outputDir && <Tool icon="close" label={t("Save next to original")} onClick={() => setOutputDir("")} />}
          <button type="button" className="btn btn--primary reup-studio__queue"
            aria-label={hasReels ? t("Queue {count} Reels", { count: segments.length }) : t("Queue full video")}
            data-tip={hasReels ? t("Queue {count} Reels", { count: segments.length }) : t("Queue full video")}
            disabled={busy || (hasReels && !validReels)} onClick={() => void exportNow([file.path])}>
            <Icon name="export" size={16} /> {hasReels ? segments.length : 1}
          </button>
          {batchPaths.length > 0 && (
            <button type="button" className="btn btn--primary reup-studio__queue"
              aria-label={t("Queue {outputs} exports from {count} videos", { outputs, count: batchPaths.length })}
              data-tip={t("Queue {outputs} exports from {count} videos", { outputs, count: batchPaths.length })}
              disabled={busy || (hasReels && !validReels)} onClick={() => void exportNow(batchPaths)}>
              <Icon name="batch" size={16} /> {outputs}
            </button>
          )}
        </div>
        {hasReels && !validReels && <p className="field__hint">{t("Each clip needs a start and end within the source, at least 0.1 seconds apart.")}</p>}
      </aside>
    </div>
  );
}
