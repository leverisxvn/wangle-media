import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api";

// The Wangle.AI signature artwork from leverisxvn/wangle-prism.
const SIGNATURE = [
  "M13 43 Q24 20 34 19 Q40 17 35 34 L26 63 Q25 73 33 64 L57 29 Q62 22 58 38 L52 60 Q49 76 61 62 Q76 41 78 26 Q80 18 75 23 Q67 43 83 46",
  "M99 43 C86 36 73 57 79 63 Q86 70 100 43 Q91 69 103 62 L116 44 L111 62 Q135 32 130 49 Q117 76 139 55 Q150 37 160 44 C149 38 136 51 138 61 C141 73 156 53 161 44 C157 60 151 81 139 86 C126 91 133 78 145 71 C165 60 181 49 188 28 C192 13 182 17 176 32 C169 48 162 70 178 63 C188 59 200 51 200 45 C199 38 187 44 184 55 C180 69 196 70 211 55",
  "M220 62 l.8 -.5",
  "M224 66 Q244 34 270 19 Q263 40 253 66 M229 52 Q248 47 266 47",
  "M279 27 Q295 22 308 21 M295 24 L277 64 M267 67 Q286 63 310 62 Q326 61 336 55",
];
const SEEN_KEY = "wangle.media.splashRun";
const clamp = (n: number) => Math.max(0, Math.min(1, n));

export function StartupSplash({ ready, reduceMotion }: { ready: boolean; reduceMotion: boolean }) {
  const [state, setState] = useState<"checking" | "intro" | "opening" | "done">("checking");
  const clipId = useId();
  const layer = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const track = useRef<SVGPathElement>(null);
  const head = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    void Promise.all([api.appRunId(), api.mainWindowStartsVisible()]).then(([run, visible]) => {
      if (!alive) return;
      if (!visible) {
        setState("done");
        return;
      }
      const value = String(run);
      try {
        if (localStorage.getItem(SEEN_KEY) === value) {
          setState("done");
          return;
        }
        localStorage.setItem(SEEN_KEY, value);
      } catch { /* Storage is optional. */ }
      setState((current) => current === "checking" ? "intro" : current);
    }, () => { if (alive) setState("done"); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if ((state === "intro" && !ready) || state === "checking") {
      const fallback = window.setTimeout(() => setState("done"), 5000);
      return () => window.clearTimeout(fallback);
    }
    if (state !== "intro") return;
    const timer = window.setTimeout(() => setState(reduceMotion ? "done" : "opening"), reduceMotion ? 120 : 1200);
    return () => window.clearTimeout(timer);
  }, [ready, reduceMotion, state]);

  useEffect(() => {
    if (state !== "opening") return;
    const windowLayer = layer.current;
    const cover = surface.current;
    const path = track.current;
    const arrow = head.current;
    if (!windowLayer || !cover || !path || !arrow || reduceMotion) {
      setState("done");
      return;
    }
    let frame = 0;
    let start: number | undefined;
    const paint = (now: number) => {
      start ??= now;
      const elapsed = now - start;
      const width = windowLayer.clientWidth || 1;
      const height = windowLayer.clientHeight || 1;
      const rise = clamp(elapsed / 820);
      const spread = clamp((elapsed - 320) / 680);
      const radius = 24 + (width * 0.58 - 24) * (1 - Math.sqrt(1 - spread ** 2));
      const y = height + 28 - (height + 86) * rise ** 2;
      const rx = radius / width;
      const ry = radius / height;
      const tip = y / height;
      // The even-odd cutout exposes the workspace as the track grows.
      path.setAttribute("d", `M0 0H1V1H0Z M${0.5 - rx} 2V${tip} A${rx} ${ry} 0 0 1 ${0.5 + rx} ${tip} V2Z`);
      arrow.style.transform = `translate(-50%, ${y - 20}px)`;
      const opacity = String(1 - clamp((elapsed - 900) / 220));
      arrow.style.opacity = opacity;
      cover.style.opacity = opacity;
      windowLayer.style.setProperty("--reveal-blur", `${8 * (1 - clamp(elapsed / 970)) ** 2}px`);
      if (elapsed < 1120) frame = requestAnimationFrame(paint);
      else setState("done");
    };
    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, [reduceMotion, state]);

  if (state === "done") return null;
  const opening = state === "opening";
  return (
    <div ref={layer} className="startup-splash" data-play={ready && state !== "checking"} data-opening={opening} aria-hidden="true">
      <svg className="startup-splash__mask" width="0" height="0">
        <clipPath id={clipId} clipPathUnits="objectBoundingBox">
          <path ref={track} d="M0 0H1V1H0Z" clipRule="evenodd" />
        </clipPath>
      </svg>
      {opening && <div className="startup-splash__blur" />}
      <div ref={surface} className="startup-splash__surface" style={opening ? { clipPath: `url(#${clipId})` } : undefined}>
        <div className="startup-splash__horizon" />
      </div>
      <div className="startup-splash__mark">
        <svg viewBox="0 0 350 99" role="presentation">
          {SIGNATURE.map((d, i) => <path key={d} d={d} pathLength={1} style={{ animationDelay: [0, 190, 500, 540, 690][i] + "ms" }} />)}
        </svg>
        <span>MEDIA</span>
      </div>
      {opening && (
        <div ref={head} className="startup-splash__arrow">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12l7-7 7 7M12 5v15" />
          </svg>
        </div>
      )}
    </div>
  );
}
