import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../", import.meta.url));
mkdirSync(join(dir, "tray"), { recursive: true });

const wave = "M9 15h10l5 22 8-14 8 14 5-22h10L46 49h-9l-5-10-5 10h-9Z";
const tab = "M44 10h11v5H43Z";
const mark = (ink, accent) => `<path d="${wave}" fill="${ink}"/><path d="${tab}" fill="${accent}"/>`;
const light = mark("#242039", "#6652df");
const dark = mark("#f6f3ff", "#a390ff");

function write(file, w, h, body) {
  writeFileSync(join(dir, file), `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>\n`);
}

write("logo-mark.svg", 64, 64, light);
write("logo-mark-on-dark.svg", 64, 64, dark);
write("logo-mark-mono.svg", 64, 64, mark("currentColor", "currentColor"));

const tile = '<defs><linearGradient id="tile" x2="0" y2="1"><stop stop-color="#252139"/><stop offset="1" stop-color="#101019"/></linearGradient></defs><rect x="3" y="3" width="58" height="58" rx="15" fill="url(#tile)" stroke="#8a77bd" stroke-opacity=".55"/>';
write("app-icon.svg", 64, 64, tile + '<g transform="translate(6 3) scale(.82)">' + dark + "</g>");
write("app-icon-small.svg", 64, 64, tile + '<g transform="translate(4 1) scale(.88)">' + dark + "</g>");

for (const [mode, artwork, ink] of [["light", light, "#1f1935"], ["dark", dark, "#f4f0ff"]]) {
  write(`logo-wordmark-${mode}.svg`, 230, 48,
    `<g transform="translate(3 -2) scale(.75)">${artwork}</g><text x="55" y="29" font-family="Segoe UI, Arial, sans-serif" font-size="21" font-weight="650" fill="${ink}">Wange Studio</text>`);
}

for (const [state, dot] of [["idle", null], ["downloading", "#48d6c8"], ["paused", "#e9ae52"], ["error", "#ed7896"]]) {
  for (const [variant, color] of [["light", "#1d162c"], ["dark", "#f6f1ff"], ["template", "#000"]]) {
    const indicator = dot ? `<circle cx="53" cy="53" r="7" fill="${variant === "template" ? color : dot}"/>` : `<path d="${tab}" fill="${color}"/>`;
    write(`tray/tray-${state}-${variant}.svg`, 64, 64,
      `<path d="${wave}" fill="${color}"/>${indicator}`);
  }
}
