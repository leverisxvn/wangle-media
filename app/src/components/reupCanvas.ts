import type { ReupCrop, ReupRegion } from "../lib/media";

export type BannerKind = "hook" | "cta";
export interface BannerLayout {
  x: number;
  y: number;
  width: number;
  spacing: number;
}

export function defaultBannerLayout(kind: BannerKind): BannerLayout {
  return { x: 46, y: kind === "hook" ? 22 : 57, width: 76, spacing: 8 };
}

const REEL_WIDTH = 1080;
const REEL_HEIGHT = 1920;

export function renderBanner(text: string, kind: BannerKind, layout: BannerLayout) {
  if (!text.trim()) return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const padX = 32;
  const padY = 18;
  const fontSize = kind === "hook" ? 44 : 40;
  const lineHeight = fontSize + layout.spacing;
  const maxTextWidth = REEL_WIDTH * layout.width / 100 - padX * 2;
  const font = `700 ${fontSize}px "Segoe UI", "Inter", Arial, sans-serif`;
  ctx.font = font;

  const lines: string[] = [];
  for (const paragraph of text.trim().split(/\r?\n/)) {
    let line = "";
    for (const word of paragraph.trim().split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxTextWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const char of new Intl.Segmenter().segment(word)) {
        if (line && ctx.measureText(line + char.segment).width > maxTextWidth) {
          lines.push(line);
          line = "";
        }
        line += char.segment;
      }
    }
    lines.push(line);
  }

  const width = Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width)) + padX * 2);
  const height = Math.ceil(lines.length * lineHeight + padY * 2);
  // Scale very long multiline input down as a unit so every line stays on the output canvas.
  const scale = Math.min(1, REEL_HEIGHT * 0.9 / height);
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  ctx.scale(scale, scale);
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.beginPath();
  ctx.roundRect(2, 2, width - 4, height - 4, 20);
  ctx.fillStyle = kind === "hook" ? "rgba(176, 22, 56, 0.96)" : "rgba(15, 23, 42, 0.96)";
  ctx.fill();
  if (kind === "cta") {
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#facc15";
    ctx.stroke();
  }
  ctx.fillStyle = kind === "hook" ? "#fff" : "#facc15";
  lines.forEach((line, i) => ctx.fillText(line, width / 2, padY + (i + 0.5) * lineHeight));
  const x = Math.max(0, Math.min(REEL_WIDTH - canvas.width, REEL_WIDTH * layout.x / 100 - canvas.width / 2));
  const y = Math.max(0, Math.min(REEL_HEIGHT - canvas.height, REEL_HEIGHT * layout.y / 100 - canvas.height / 2));
  const position: [number, number] = [Math.round(x / 2) * 2, Math.round(y / 2) * 2];
  return {
    url: canvas.toDataURL("image/png"),
    position,
    style: {
      left: `${position[0] / REEL_WIDTH * 100}%`,
      top: `${position[1] / REEL_HEIGHT * 100}%`,
      width: `${canvas.width / REEL_WIDTH * 100}%`,
    },
  };
}

export function paintOutput(
  canvas: HTMLCanvasElement,
  source: HTMLVideoElement | HTMLImageElement,
  options: {
    sourceRatio: number;
    crop: ReupCrop;
    flip: boolean;
    zoom: number;
    background: "blur" | "black" | "dark" | null;
    regions: ReupRegion[];
  },
) {
  const nativeW = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
  const nativeH = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !nativeW || !nativeH) return;
  const { width, height } = canvas;
  const { crop, sourceRatio, flip, zoom, background, regions } = options;
  const ratio = sourceRatio * crop.w / crop.h;
  const viewW = crop.w / zoom;
  const viewH = crop.h / zoom;
  const viewX = crop.x + (crop.w - viewW) / 2;
  const viewY = crop.y + (crop.h - viewH) / 2;
  function draw(w: number, h: number, masks: boolean) {
    const x = (width - w) / 2;
    const y = (height - h) / 2;
    ctx!.save();
    ctx!.translate(x + (flip ? w : 0), y);
    ctx!.scale(flip ? -1 : 1, 1);
    ctx!.drawImage(source, viewX * nativeW, viewY * nativeH, viewW * nativeW, viewH * nativeH, 0, 0, w, h);
    if (masks) {
      for (const region of regions) {
        const left = Math.max(0, (region.x - viewX) / viewW) * w;
        const top = Math.max(0, (region.y - viewY) / viewH) * h;
        const right = Math.min(1, (region.x + region.w - viewX) / viewW) * w;
        const bottom = Math.min(1, (region.y + region.h - viewY) / viewH) * h;
        if (left >= right || top >= bottom) continue;
        ctx!.save();
        ctx!.beginPath();
        ctx!.rect(left, top, right - left, bottom - top);
        ctx!.clip();
        ctx!.filter = "blur(4px)";
        ctx!.drawImage(source, viewX * nativeW, viewY * nativeH, viewW * nativeW, viewH * nativeH, 0, 0, w, h);
        ctx!.filter = "none";
        if (region.mode === "cover") {
          ctx!.fillStyle = "#0008";
          ctx!.fillRect(left, top, right - left, bottom - top);
        }
        ctx!.restore();
      }
    }
    ctx!.restore();
  }

  ctx.fillStyle = background === "dark" ? "#11131a" : "#000";
  ctx.fillRect(0, 0, width, height);
  if (background === "blur") {
    ctx.filter = "blur(8px) brightness(0.76)";
    const coverW = Math.max(width + 32, (height + 32) * ratio);
    draw(coverW, coverW / ratio, false);
    ctx.filter = "none";
  }
  const fitW = Math.min(width, height * ratio);
  draw(fitW, fitW / ratio, true);
}
