import { useEffect, useState } from "react";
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

export function StartupSplash({ ready, reduceMotion }: { ready: boolean; reduceMotion: boolean }) {
  const [state, setState] = useState<"checking" | "intro" | "done">("checking");

  useEffect(() => {
    let alive = true;
    const fallback = window.setTimeout(() => setState("done"), 5000);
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
      setState("intro");
    }, () => { if (alive) setState("done"); });
    return () => { alive = false; window.clearTimeout(fallback); };
  }, []);

  useEffect(() => {
    if (!ready || state !== "intro") return;
    const timer = window.setTimeout(() => setState("done"), reduceMotion ? 120 : 1450);
    return () => window.clearTimeout(timer);
  }, [ready, reduceMotion, state]);

  if (state === "done") return null;
  return (
    <div className="startup-splash" data-play={ready && state === "intro"} aria-hidden="true">
      <div className="startup-splash__horizon" />
      <div className="startup-splash__mark">
        <svg viewBox="0 0 350 99" role="presentation">
          {SIGNATURE.map((d, i) => <path key={d} d={d} pathLength={1} style={{ animationDelay: [0, 190, 500, 540, 690][i] + "ms" }} />)}
        </svg>
        <span>MEDIA</span>
      </div>
    </div>
  );
}
