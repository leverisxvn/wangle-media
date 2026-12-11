//! Video reup processing: highlight Reels (9:16 with hook & cliffhanger freeze/CTA)
//! and full-video reup (logo blur/delogo/cover, horizontal flip, zoom, optional speed).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::{
    MediaInfo, MediaKind, MediaProblem, ProgressFn, base_args, path_arg, run_mapped, s, unique_path,
};
use crate::error::{Result, VideoError};
use crate::ffmpeg::mov_flags;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlurMode {
    /// FFmpeg delogo: interpolates surrounding pixels to remove static logos.
    Delogo,
    /// Gaussian/box blur over the selected region.
    #[default]
    Blur,
    /// Frosted semi-transparent dark cover over watermarks.
    Cover,
}

/// Normalized rectangle (`0.0..=1.0`) in original source video coordinates.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReupRegion {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub mode: BlurMode,
}

/// Source-relative framing, applied after the source masks and before the flip and zoom.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReupCrop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReupQuality {
    Fast,
    #[default]
    Balanced,
    High,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReupFullConfig {
    #[serde(default)]
    pub crop: Option<ReupCrop>,
    #[serde(default)]
    pub hflip: bool,
    /// Zoom factor (`1.0` = original framing, `1.08` = 8% crop+scale zoom).
    #[serde(default = "default_full_zoom")]
    pub zoom: f64,
    /// Playback speed multiplier (`1.0` = normal, `1.03` = +3% speed).
    #[serde(default = "default_speed")]
    pub speed: f64,
    #[serde(default)]
    pub regions: Vec<ReupRegion>,
    #[serde(default)]
    pub quality: ReupQuality,
    #[serde(default = "default_true")]
    pub use_gpu: bool,
    #[serde(default)]
    pub output_dir: Option<PathBuf>,
}

impl Default for ReupFullConfig {
    fn default() -> Self {
        Self {
            crop: None,
            hflip: true,
            zoom: default_full_zoom(),
            speed: default_speed(),
            regions: Vec::new(),
            quality: ReupQuality::Balanced,
            use_gpu: true,
            output_dir: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReelBgStyle {
    #[default]
    Blur,
    Black,
    Dark,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReupReelSegment {
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub hook_text: String,
    #[serde(default)]
    pub cta_text: String,
    /// Optional Canvas-rendered transparent PNG (base64 or data URL) for crisp Unicode + emoji banners.
    #[serde(default)]
    pub hook_png_base64: Option<String>,
    #[serde(default)]
    pub cta_png_base64: Option<String>,
    /// Pixel coordinates on the 1080×1920 output canvas. Legacy jobs use fixed anchors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_position: Option<[u32; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cta_position: Option<[u32; 2]>,
    /// Freeze the cliffhanger frame at `end` for N seconds (`0..=6`).
    #[serde(default = "default_freeze_sec")]
    pub freeze_sec: f64,
    /// How many seconds before the freeze/end the CTA banner appears.
    #[serde(default = "default_cta_tail_sec")]
    pub cta_tail_sec: f64,
}

impl ReupReelSegment {
    pub fn valid_range(&self) -> bool {
        self.start.is_finite()
            && self.end.is_finite()
            && self.start >= 0.0
            && self.end - self.start >= 0.1 - 1e-8
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReupReelsConfig {
    #[serde(default)]
    pub crop: Option<ReupCrop>,
    pub segments: Vec<ReupReelSegment>,
    #[serde(default)]
    pub hflip: bool,
    #[serde(default = "default_speed")]
    pub zoom: f64,
    #[serde(default)]
    pub regions: Vec<ReupRegion>,
    #[serde(default)]
    pub bg_style: ReelBgStyle,
    #[serde(default)]
    pub bg_blur: Option<bool>,
    #[serde(default)]
    pub quality: ReupQuality,
    #[serde(default = "default_true")]
    pub use_gpu: bool,
    #[serde(default)]
    pub output_dir: Option<PathBuf>,
}

impl ReupReelsConfig {
    pub fn effective_bg_style(&self) -> ReelBgStyle {
        if self.bg_blur == Some(false) && self.bg_style == ReelBgStyle::Blur {
            ReelBgStyle::Black
        } else {
            self.bg_style
        }
    }
}

impl Default for ReupReelsConfig {
    fn default() -> Self {
        Self {
            crop: None,
            segments: Vec::new(),
            hflip: false,
            zoom: 1.0,
            regions: Vec::new(),
            bg_style: ReelBgStyle::Blur,
            bg_blur: None,
            quality: ReupQuality::Balanced,
            use_gpu: true,
            output_dir: None,
        }
    }
}

fn default_full_zoom() -> f64 {
    1.08
}
fn default_speed() -> f64 {
    1.0
}
fn default_freeze_sec() -> f64 {
    2.5
}
fn default_cta_tail_sec() -> f64 {
    4.0
}
fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoEncoder {
    Nvenc,
    Qsv,
    Amf,
    VideoToolbox,
    X264,
}

impl VideoEncoder {
    fn codec_name(self) -> &'static str {
        match self {
            VideoEncoder::Nvenc => "h264_nvenc",
            VideoEncoder::Qsv => "h264_qsv",
            VideoEncoder::Amf => "h264_amf",
            VideoEncoder::VideoToolbox => "h264_videotoolbox",
            VideoEncoder::X264 => "libx264",
        }
    }

    fn encode_args(self, quality: ReupQuality) -> Vec<String> {
        match self {
            VideoEncoder::Nvenc => {
                let (preset, cq) = match quality {
                    ReupQuality::Fast => ("p2", "25"),
                    ReupQuality::Balanced => ("p4", "22"),
                    ReupQuality::High => ("p5", "19"),
                };
                vec![
                    s("-c:v"),
                    s("h264_nvenc"),
                    s("-preset"),
                    s(preset),
                    s("-rc"),
                    s("vbr"),
                    s("-cq"),
                    s(cq),
                ]
            }
            VideoEncoder::Qsv => {
                let (preset, q) = match quality {
                    ReupQuality::Fast => ("veryfast", "25"),
                    ReupQuality::Balanced => ("medium", "22"),
                    ReupQuality::High => ("slow", "19"),
                };
                vec![
                    s("-c:v"),
                    s("h264_qsv"),
                    s("-preset"),
                    s(preset),
                    s("-global_quality"),
                    s(q),
                ]
            }
            VideoEncoder::Amf => {
                let (q, qp) = match quality {
                    ReupQuality::Fast => ("speed", "25"),
                    ReupQuality::Balanced => ("balanced", "22"),
                    ReupQuality::High => ("quality", "19"),
                };
                vec![
                    s("-c:v"),
                    s("h264_amf"),
                    s("-quality"),
                    s(q),
                    s("-rc"),
                    s("cqp"),
                    s("-qp_i"),
                    s(qp),
                    s("-qp_p"),
                    s(qp),
                ]
            }
            VideoEncoder::VideoToolbox => {
                let q = match quality {
                    ReupQuality::Fast => "55",
                    ReupQuality::Balanced => "65",
                    ReupQuality::High => "75",
                };
                vec![s("-c:v"), s("h264_videotoolbox"), s("-q:v"), s(q)]
            }
            VideoEncoder::X264 => {
                let (preset, crf) = match quality {
                    ReupQuality::Fast => ("veryfast", "24"),
                    ReupQuality::Balanced => ("fast", "21"),
                    ReupQuality::High => ("medium", "18"),
                };
                vec![
                    s("-c:v"),
                    s("libx264"),
                    s("-preset"),
                    s(preset),
                    s("-crf"),
                    s(crf),
                ]
            }
        }
    }
}

/// Probe hardware H.264 encoders once per ffmpeg binary (verifies actual GPU availability so a
/// machine without NVIDIA/Intel/AMD hardware doesn't fail on a compiled-in stub encoder).
pub(crate) async fn pick_encoder(ffmpeg: &Path, use_gpu: bool) -> VideoEncoder {
    if !use_gpu {
        return VideoEncoder::X264;
    }
    static CACHE: Mutex<Option<HashMap<PathBuf, VideoEncoder>>> = Mutex::new(None);
    if let Some(enc) = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .get(ffmpeg)
        .copied()
    {
        return enc;
    }
    let list = super::encoders(ffmpeg).await.unwrap_or_default();
    let candidates: &[VideoEncoder] = if cfg!(target_os = "macos") {
        &[VideoEncoder::VideoToolbox]
    } else if cfg!(windows) {
        &[VideoEncoder::Nvenc, VideoEncoder::Qsv, VideoEncoder::Amf]
    } else {
        &[VideoEncoder::Nvenc, VideoEncoder::Qsv]
    };
    let mut picked = VideoEncoder::X264;
    for &cand in candidates {
        if !super::has_encoder(&list, cand.codec_name()) {
            continue;
        }
        let ok = crate::process::command(ffmpeg)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=256x256:d=0.04",
                "-frames:v",
                "1",
                "-c:v",
                cand.codec_name(),
                "-f",
                "null",
                "-",
            ])
            .output()
            .await
            .is_ok_and(|o| o.status.success());
        if ok {
            picked = cand;
            break;
        }
    }
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .insert(ffmpeg.to_path_buf(), picked);
    picked
}

/// Pick a Unicode-capable sans-serif font for `drawtext` on the current OS.
fn system_font_path() -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &[
            r"C:\Windows\Fonts\seguisb.ttf",
            r"C:\Windows\Fonts\segoeui.ttf",
            r"C:\Windows\Fonts\arialbd.ttf",
            r"C:\Windows\Fonts\arial.ttf",
        ]
    } else if cfg!(target_os = "macos") {
        &[
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
        ]
    } else {
        &[
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
        ]
    };
    candidates.iter().map(PathBuf::from).find(|p| p.is_file())
}

/// Escape a filesystem path for FFmpeg's single-quoted `filter_complex` option (`:` and `\`).
fn escape_filter_path(p: &Path) -> String {
    p.to_string_lossy()
        .replace('\\', "/")
        .replace(':', "\\:")
        .replace('\'', "\\'")
}

/// Wrap text cleanly at word boundaries so banners fit inside 1080px vertical Reels.
pub fn wrap_banner_text(text: &str, max_chars: usize) -> String {
    let mut lines = Vec::new();
    for raw_line in text.trim().lines() {
        let mut current = String::new();
        for word in raw_line.split_whitespace() {
            let word_len = word.chars().count();
            let cur_len = current.chars().count();
            if cur_len > 0 && cur_len + 1 + word_len > max_chars {
                lines.push(std::mem::take(&mut current));
            }
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(word);
        }
        if !current.is_empty() {
            lines.push(current);
        }
    }
    lines.join("\n")
}

/// Pixel box inside `(src_w, src_h)` with 1px inner margin so FFmpeg `delogo` never hits 0/border.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PixelBox {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

fn to_pixel_box(r: &ReupRegion, src_w: u32, src_h: u32, allow_edge: bool) -> Option<PixelBox> {
    if src_w < 16 || src_h < 16 {
        return None;
    }
    let sw = src_w as f64;
    let sh = src_h as f64;
    let margin = if allow_edge { 0 } else { 1 };
    let max_x = src_w.saturating_sub(4 + margin);
    let max_y = src_h.saturating_sub(4 + margin);
    let x = ((r.x.clamp(0.0, 1.0) * sw).round() as u32).clamp(margin, max_x);
    let y = ((r.y.clamp(0.0, 1.0) * sh).round() as u32).clamp(margin, max_y);
    let max_w = src_w.saturating_sub(x + margin);
    let max_h = src_h.saturating_sub(y + margin);
    if max_w < 4 || max_h < 4 {
        return None;
    }
    let w = ((r.w.clamp(0.01, 1.0) * sw).round() as u32).clamp(4, max_w);
    let h = ((r.h.clamp(0.01, 1.0) * sh).round() as u32).clamp(4, max_h);
    Some(PixelBox { x, y, w, h })
}

/// Build the `-filter_complex` prefix applying logo blur/delogo/cover, horizontal flip, and zoom
/// on `[0:v:0]`, producing `[out_label]`.
fn append_base_transforms(
    graph: &mut Vec<String>,
    src_w: u32,
    src_h: u32,
    regions: &[ReupRegion],
    crop: Option<ReupCrop>,
    hflip: bool,
    zoom: f64,
    speed: f64,
    out_label: &str,
) {
    let mut cur = s("0:V:0");
    let mut step = 0usize;
    let mut next_label = || {
        step += 1;
        format!("r{step}")
    };

    for reg in regions {
        let allow_edge = reg.mode != BlurMode::Delogo;
        let Some(b) = to_pixel_box(reg, src_w, src_h, allow_edge) else {
            continue;
        };
        let next = next_label();
        match reg.mode {
            BlurMode::Delogo => {
                graph.push(format!(
                    "[{cur}]delogo=x={}:y={}:w={}:h={}[{next}]",
                    b.x, b.y, b.w, b.h
                ));
            }
            BlurMode::Blur | BlurMode::Cover => {
                let base = next_label();
                let pin = next_label();
                let patch = next_label();
                graph.push(format!("[{cur}]split=2[{base}][{pin}]"));
                let cover_fx = if reg.mode == BlurMode::Cover {
                    ",drawbox=color=black@0.48:t=fill"
                } else {
                    ""
                };
                graph.push(format!(
                    "[{pin}]crop={}:{}:{}:{}:exact=1,gblur=sigma=10{cover_fx}[{patch}]",
                    b.w, b.h, b.x, b.y
                ));
                graph.push(format!(
                    "[{base}][{patch}]overlay={}:{}:shortest=1[{next}]",
                    b.x, b.y
                ));
            }
        }
        cur = next;
    }

    let mut post = Vec::new();
    let (mut frame_w, mut frame_h) = (src_w, src_h);
    if let Some(crop) = crop {
        let region = ReupRegion {
            x: crop.x,
            y: crop.y,
            w: crop.w,
            h: crop.h,
            mode: BlurMode::Blur,
        };
        if let Some(b) = to_pixel_box(&region, src_w, src_h, true) {
            frame_w = b.w & !1;
            frame_h = b.h & !1;
            post.push(format!("crop={frame_w}:{frame_h}:{}:{}:exact=1", b.x, b.y));
        }
    }
    if hflip {
        post.push(s("hflip"));
    }
    let z = zoom.clamp(1.0, 2.0);
    if z > 1.005 {
        let even_w = (frame_w / 2) * 2;
        let even_h = (frame_h / 2) * 2;
        post.push(format!(
            "crop=w='trunc(iw/{z:.4}/2)*2':h='trunc(ih/{z:.4}/2)*2':x='(iw-ow)/2':y='(ih-oh)/2',scale={even_w}:{even_h}:flags=lanczos"
        ));
    }
    if (speed - 1.0).abs() > 0.005 {
        let spd = speed.clamp(0.90, 1.20);
        post.push(format!("setpts=PTS/{spd:.4}"));
    }

    if post.is_empty() {
        graph.push(format!("[{cur}]null[{out_label}]"));
    } else {
        graph.push(format!("[{cur}]{}[{out_label}]", post.join(",")));
    }
}

/// Pure ffmpeg arguments for full-video reup.
pub fn reup_full_args(
    info: &MediaInfo,
    cfg: &ReupFullConfig,
    encoder: VideoEncoder,
    out: &Path,
) -> Result<Vec<String>> {
    if info.kind != MediaKind::Video {
        return Err(VideoError::Media(MediaProblem::Unreadable));
    }
    let src_w = info.width.unwrap_or(1920).max(16);
    let src_h = info.height.unwrap_or(1080).max(16);
    let speed = cfg.speed.clamp(0.90, 1.20);
    let mut graph = Vec::new();
    append_base_transforms(
        &mut graph,
        src_w,
        src_h,
        &cfg.regions,
        cfg.crop,
        cfg.hflip,
        cfg.zoom,
        speed,
        "vpre",
    );
    graph.push(s(
        "[vpre]scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]",
    ));

    let mut a = base_args();
    a.extend([s("-i"), path_arg(&info.path)]);
    let speed_changed = (speed - 1.0).abs() > 0.005;
    if info.has_audio && speed_changed {
        graph.push(format!("[0:a:0]atempo={speed:.4}[aout]"));
    }
    a.extend([s("-filter_complex"), graph.join(";")]);
    a.extend([s("-map"), s("[vout]")]);
    a.extend(encoder.encode_args(cfg.quality));
    if info.has_audio {
        if speed_changed {
            a.extend([
                s("-map"),
                s("[aout]"),
                s("-c:a"),
                s("aac"),
                s("-b:a"),
                s("192k"),
                s("-ac"),
                s("2"),
            ]);
        } else if info.audio_codec.as_deref() == Some("aac") {
            a.extend([s("-map"), s("0:a:0"), s("-c:a"), s("copy")]);
        } else {
            a.extend([
                s("-map"),
                s("0:a:0"),
                s("-c:a"),
                s("aac"),
                s("-b:a"),
                s("192k"),
                s("-ac"),
                s("2"),
            ]);
        }
    } else {
        a.push(s("-an"));
    }
    a.extend([
        s("-sn"),
        s("-dn"),
        s("-map_chapters"),
        s("-1"),
        s("-map_metadata"),
        s("-1"),
    ]);
    a.extend(mov_flags());
    a.extend([s("-f"), s("mp4"), path_arg(out)]);
    Ok(a)
}

/// Text or PNG banner files written temporarily for Reels overlay (cleaned up on drop).
pub struct ReelTextFiles {
    pub hook_file: Option<tempfile::TempPath>,
    pub cta_file: Option<tempfile::TempPath>,
    pub hook_png: Option<tempfile::TempPath>,
    pub cta_png: Option<tempfile::TempPath>,
    pub font_file: Option<PathBuf>,
}

impl ReelTextFiles {
    fn write_for(seg: &ReupReelSegment) -> Result<Self> {
        let write_tmp = |prefix: &str, text: &str| -> Result<Option<tempfile::TempPath>> {
            let wrapped = wrap_banner_text(text, 28);
            if wrapped.is_empty() {
                return Ok(None);
            }
            let mut f = tempfile::Builder::new()
                .prefix(prefix)
                .suffix(".txt")
                .tempfile()?;
            use std::io::Write;
            f.write_all(wrapped.as_bytes())?;
            Ok(Some(f.into_temp_path()))
        };
        let write_png = |prefix: &str, b64: Option<&str>| -> Result<Option<tempfile::TempPath>> {
            let Some(raw) = b64.map(str::trim).filter(|s| !s.is_empty()) else {
                return Ok(None);
            };
            let clean = raw.split_once("base64,").map_or(raw, |(_, rest)| rest);
            let bytes = decode_base64(clean)
                .ok_or_else(|| VideoError::Other("Invalid PNG base64 banner payload".into()))?;
            let mut f = tempfile::Builder::new()
                .prefix(prefix)
                .suffix(".png")
                .tempfile()?;
            use std::io::Write;
            f.write_all(&bytes)?;
            Ok(Some(f.into_temp_path()))
        };
        Ok(Self {
            hook_file: write_tmp("prism-hook-", &seg.hook_text)?,
            cta_file: write_tmp("prism-cta-", &seg.cta_text)?,
            hook_png: write_png("prism-hook-", seg.hook_png_base64.as_deref())?,
            cta_png: write_png("prism-cta-", seg.cta_png_base64.as_deref())?,
            font_file: system_font_path(),
        })
    }
}

/// Pure ffmpeg arguments for one 9:16 highlight Reel with hook & cliffhanger CTA.
pub fn reup_reel_args(
    info: &MediaInfo,
    cfg: &ReupReelsConfig,
    seg: &ReupReelSegment,
    texts: &ReelTextFiles,
    encoder: VideoEncoder,
    out: &Path,
) -> Result<Vec<String>> {
    if info.kind != MediaKind::Video {
        return Err(VideoError::Media(MediaProblem::Unreadable));
    }
    if !seg.valid_range() || info.duration.is_some_and(|d| seg.end > d + 0.001) {
        return Err(VideoError::Media(MediaProblem::ClipRange));
    }
    let src_w = info.width.unwrap_or(1920).max(16);
    let src_h = info.height.unwrap_or(1080).max(16);
    let clip_dur = seg.end - seg.start;
    let clip_frames = (clip_dur * 30.0).round() as u64;
    let freeze_frames = (seg.freeze_sec.clamp(0.0, 6.0) * 30.0).round() as u64;
    let output_dur = (clip_frames + freeze_frames) as f64 / 30.0;

    let mut graph = Vec::new();
    append_base_transforms(
        &mut graph,
        src_w,
        src_h,
        &cfg.regions,
        cfg.crop,
        cfg.hflip,
        cfg.zoom,
        1.0,
        "fg_raw",
    );

    match cfg.effective_bg_style() {
        ReelBgStyle::Blur => {
            graph.push(s("[fg_raw]split=2[bg_src][fg_src]"));
            graph.push(s(
                "[bg_src]scale=1080:1920:force_original_aspect_ratio=increase:force_divisible_by=2,crop=1080:1920,setsar=1,boxblur=luma_radius=24:luma_power=2,eq=brightness=-0.15[bg]",
            ));
            graph.push(s("[fg_src]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fg]"));
            graph.push(s("[bg][fg]overlay=(W-w)/2:(H-h)/2[canvas]"));
        }
        ReelBgStyle::Black => {
            graph.push(s(
                "[fg_raw]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black[canvas]",
            ));
        }
        ReelBgStyle::Dark => {
            graph.push(s(
                "[fg_raw]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=0x11131a[canvas]",
            ));
        }
    }

    // Quantize the cut once at the output frame rate. Input-side -t bounds decoding,
    // but source frame timestamps and CFR conversion can still add an output frame.
    graph.push(format!(
        "[canvas]fps=30:start_time=0,tpad=stop_mode=clone:stop=-1,trim=end_frame={clip_frames},tpad=stop_mode=clone:stop={freeze_frames}[timed]"
    ));
    let mut cur = s("timed");

    let cta_start = (clip_dur - seg.cta_tail_sec.clamp(0.0, clip_dur)).max(0.0);

    let mut extra_inputs: Vec<PathBuf> = Vec::new();
    if let Some(hook_png) = texts.hook_png.as_deref() {
        extra_inputs.push(hook_png.to_path_buf());
        let idx = extra_inputs.len();
        let position = banner_position(seg.hook_position, "(W-w)/2:140");
        graph.push(format!("[{cur}][{idx}:v]overlay={position}[vhook]"));
        cur = s("vhook");
    }
    if let Some(cta_png) = texts.cta_png.as_deref() {
        extra_inputs.push(cta_png.to_path_buf());
        let idx = extra_inputs.len();
        let position = banner_position(seg.cta_position, "(W-w)/2:H-h-240");
        graph.push(format!(
            "[{cur}][{idx}:v]overlay={position}:enable='gte(t,{cta_start:.3})'[vcta]"
        ));
        cur = s("vcta");
    }

    let font_opt = texts
        .font_file
        .as_deref()
        .map(|f| format!("fontfile='{}':", escape_filter_path(f)))
        .unwrap_or_default();

    let mut draw_filters = Vec::new();
    if texts.hook_png.is_none()
        && let Some(hook) = texts.hook_file.as_deref()
    {
        draw_filters.push(format!(
            "drawtext={font_opt}textfile='{}':reload=0:expansion=none:fontsize=46:fontcolor=white:line_spacing=10:box=1:boxcolor=0xE11D48@0.92:boxborderw=20:x=(w-text_w)/2:y=160",
            escape_filter_path(hook)
        ));
    }
    if texts.cta_png.is_none()
        && let Some(cta) = texts.cta_file.as_deref()
    {
        draw_filters.push(format!(
            "drawtext={font_opt}textfile='{}':reload=0:expansion=none:fontsize=44:fontcolor=0xFACC15:line_spacing=10:box=1:boxcolor=0x111827@0.94:boxborderw=22:x=(w-text_w)/2:y=h-320:enable='gte(t,{cta_start:.3})'",
            escape_filter_path(cta)
        ));
    }
    draw_filters.push(s("format=yuv420p"));
    graph.push(format!("[{cur}]{}[vout]", draw_filters.join(",")));

    let mut a = base_args();
    // Input-side seek jumps straight to the keyframe on 1-2h source movies.
    a.extend([
        s("-ss"),
        format!("{:.3}", seg.start.max(0.0)),
        s("-t"),
        format!("{clip_dur:.3}"),
        s("-i"),
        path_arg(&info.path),
    ]);
    for png in &extra_inputs {
        a.extend([s("-i"), path_arg(png)]);
    }

    if info.has_audio {
        let mut af = vec![format!("atrim=duration={clip_dur:.6}")];
        if freeze_frames > 0 && clip_dur > 1.0 {
            af.push(format!("afade=t=out:st={:.3}:d=0.35", clip_dur - 0.35));
        }
        af.push(format!("apad,atrim=duration={output_dur:.6}"));
        graph.push(format!("[0:a:0]{}[aout]", af.join(",")));
        a.extend([s("-filter_complex"), graph.join(";")]);
        a.extend([s("-map"), s("[vout]"), s("-map"), s("[aout]")]);
        a.extend([s("-c:a"), s("aac"), s("-b:a"), s("192k"), s("-ac"), s("2")]);
    } else {
        a.extend([s("-filter_complex"), graph.join(";")]);
        a.extend([s("-map"), s("[vout]"), s("-an")]);
    }
    a.extend(encoder.encode_args(cfg.quality));
    a.extend([
        s("-sn"),
        s("-dn"),
        s("-map_chapters"),
        s("-1"),
        s("-map_metadata"),
        s("-1"),
    ]);
    a.extend(mov_flags());
    a.extend([s("-f"), s("mp4"), path_arg(out)]);
    Ok(a)
}

fn banner_position(position: Option<[u32; 2]>, legacy: &str) -> String {
    match position {
        Some([x, y]) => format!("x='min({x},max(0,W-w))':y='min({y},max(0,H-h))'"),
        None => legacy.to_owned(),
    }
}

/// Run full-video reup into `out`.
pub(crate) async fn run_reup_full(
    ffmpeg: &Path,
    info: &MediaInfo,
    cfg: &ReupFullConfig,
    out: &Path,
    progress: ProgressFn<'_>,
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    let speed = cfg.speed.clamp(0.90, 1.20);
    let dur = info.duration.map(|d| d / speed);
    run_reup(
        ffmpeg,
        out,
        cfg.use_gpu,
        dur,
        progress,
        cancel,
        |enc, tmp| reup_full_args(info, cfg, enc, tmp),
    )
    .await
}

/// Run one 9:16 Reel export into `out`.
pub(crate) async fn run_reup_reel(
    ffmpeg: &Path,
    info: &MediaInfo,
    cfg: &ReupReelsConfig,
    seg: &ReupReelSegment,
    out: &Path,
    progress: ProgressFn<'_>,
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    let texts = ReelTextFiles::write_for(seg)?;
    let dur = Some(seg.end - seg.start + seg.freeze_sec.clamp(0.0, 6.0));
    run_reup(
        ffmpeg,
        out,
        cfg.use_gpu,
        dur,
        progress,
        cancel,
        |enc, tmp| reup_reel_args(info, cfg, seg, &texts, enc, tmp),
    )
    .await
}

async fn run_reup(
    ffmpeg: &Path,
    out: &Path,
    use_gpu: bool,
    duration: Option<f64>,
    progress: ProgressFn<'_>,
    cancel: &CancellationToken,
    build: impl Fn(VideoEncoder, &Path) -> Result<Vec<String>>,
) -> Result<PathBuf> {
    let enc = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(VideoError::Cancelled),
        enc = pick_encoder(ffmpeg, use_gpu) => enc,
    };
    let parent = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    tokio::fs::create_dir_all(parent).await?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".prism-export-")
        .suffix(".tmp")
        .tempfile_in(parent)?
        .into_temp_path();
    let args = build(enc, &tmp)?;
    let res = run_mapped(ffmpeg, &args, duration, (0.0, 1.0), false, progress, cancel).await;
    match res {
        Err(ref error)
            if enc != VideoEncoder::X264
                && matches!(error, VideoError::ToolFailed { .. })
                && matches!(
                    MediaProblem::of(error, "mp4"),
                    MediaProblem::Failed | MediaProblem::Encoder
                ) =>
        {
            let args = build(VideoEncoder::X264, &tmp)?;
            run_mapped(ffmpeg, &args, duration, (0.0, 1.0), true, progress, cancel).await?;
        }
        result => result?,
    }
    if cancel.is_cancelled() {
        return Err(VideoError::Cancelled);
    }
    if tokio::fs::metadata(&tmp).await?.len() == 0 {
        return Err(super::ffmpeg_failed("ffmpeg wrote no output"));
    }
    loop {
        let dest = unique_path(out.to_path_buf(), |p| p.exists());
        if dest.exists() {
            return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists).into());
        }
        match tmp.persist_noclobber(&dest) {
            Ok(()) => return Ok(dest),
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => tmp = e.path,
            Err(e) => return Err(e.error.into()),
        }
    }
}

/// Extract a single JPEG preview frame at `time_sec` (fast keyframe seek for 1-2h videos).
pub async fn preview_frame_jpeg(ffmpeg: &Path, path: &Path, time_sec: f64) -> Result<Vec<u8>> {
    if !path.is_file() {
        return Err(VideoError::MissingInput(path.to_path_buf()));
    }
    let out = crate::process::command(ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            &format!("{:.3}", time_sec.max(0.0)),
            "-i",
            &path_arg(path),
            "-map",
            "0:V:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=960:540:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-q:v",
            "4",
            "pipe:1",
        ])
        .output()
        .await?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err(super::ffmpeg_failed(&String::from_utf8_lossy(&out.stderr)));
    }
    Ok(out.stdout)
}

/// Extract a single JPEG preview frame encoded as a `data:image/jpeg;base64,...` URL.
pub async fn preview_frame_data_url(ffmpeg: &Path, path: &Path, time_sec: f64) -> Result<String> {
    let bytes = preview_frame_jpeg(ffmpeg, path, time_sec).await?;
    Ok(format!("data:image/jpeg;base64,{}", encode_base64(&bytes)))
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | val as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_video() -> MediaInfo {
        MediaInfo {
            path: PathBuf::from("C:/videos/movie.mp4"),
            ext: "mp4".into(),
            kind: MediaKind::Video,
            width: Some(1920),
            height: Some(1080),
            duration: Some(5400.0),
            video_codec: Some("h264".into()),
            audio_codec: Some("aac".into()),
            has_audio: true,
            ..Default::default()
        }
    }

    #[test]
    fn full_reup_builds_regions_flip_zoom_and_speed() {
        let info = sample_video();
        let cfg = ReupFullConfig {
            crop: None,
            hflip: true,
            zoom: 1.12,
            speed: 1.03,
            regions: vec![
                ReupRegion {
                    x: 0.80,
                    y: 0.04,
                    w: 0.15,
                    h: 0.08,
                    mode: BlurMode::Blur,
                },
                ReupRegion {
                    x: 0.02,
                    y: 0.85,
                    w: 0.12,
                    h: 0.06,
                    mode: BlurMode::Delogo,
                },
            ],
            quality: ReupQuality::Balanced,
            use_gpu: false,
            output_dir: None,
        };
        let args = reup_full_args(&info, &cfg, VideoEncoder::X264, Path::new("out.mp4")).unwrap();
        let fc_idx = args.iter().position(|x| x == "-filter_complex").unwrap();
        let fc = &args[fc_idx + 1];
        assert!(fc.contains("gblur=sigma=10"));
        assert!(fc.contains("delogo="));
        assert!(fc.contains("hflip"));
        assert!(fc.contains("crop=w='trunc(iw/1.1200"));
        assert!(fc.contains("setpts=PTS/1.0300"));
        assert!(fc.contains("atempo=1.0300"));
        assert!(args.windows(2).any(|w| w == ["-c:v", "libx264"]));
    }

    #[test]
    fn reel_uses_input_seek_tpad_and_banners() {
        let info = sample_video();
        let cfg = ReupReelsConfig {
            hflip: false,
            zoom: 1.0,
            regions: vec![ReupRegion {
                x: 0.05,
                y: 0.05,
                w: 0.10,
                h: 0.05,
                mode: BlurMode::Cover,
            }],
            bg_style: ReelBgStyle::Blur,
            ..Default::default()
        };
        let seg = ReupReelSegment {
            start: 3120.5,
            end: 3205.0,
            label: Some("phan-1".into()),
            hook_text: "Cảnh quay gay cấn nhất tập này!".into(),
            cta_text: "Xem tiếp phần 2 ở bình luận 👇".into(),
            hook_png_base64: None,
            cta_png_base64: None,
            hook_position: None,
            cta_position: None,
            freeze_sec: 2.5,
            cta_tail_sec: 4.0,
        };
        let texts = ReelTextFiles::write_for(&seg).unwrap();
        let args = reup_reel_args(
            &info,
            &cfg,
            &seg,
            &texts,
            VideoEncoder::Nvenc,
            Path::new("reel.mp4"),
        )
        .unwrap();
        // Fast input seek must come BEFORE -i.
        let ss_pos = args.iter().position(|x| x == "-ss").unwrap();
        let i_pos = args.iter().position(|x| x == "-i").unwrap();
        assert!(ss_pos < i_pos);
        let fc_idx = args.iter().position(|x| x == "-filter_complex").unwrap();
        let fc = &args[fc_idx + 1];
        assert!(fc.contains("trim=end_frame=2535,tpad=stop_mode=clone:stop=75"));
        assert!(fc.contains("apad,atrim=duration=87.000000"));
        assert!(fc.contains("drawtext="));
        assert!(fc.contains("drawbox=color=black@0.48:t=fill"));
        assert!(args.windows(2).any(|w| w == ["-c:v", "h264_nvenc"]));
        assert!(args.windows(2).any(|w| w == ["-map_chapters", "-1"]));
        assert!(args.windows(2).any(|w| w == ["-map_metadata", "-1"]));
    }

    #[test]
    fn reel_black_bg_and_png_overlays() {
        let info = sample_video();
        let cfg = ReupReelsConfig {
            bg_style: ReelBgStyle::Black,
            ..Default::default()
        };
        let seg = ReupReelSegment {
            start: 10.0,
            end: 60.0,
            label: None,
            hook_text: "Hook".into(),
            cta_text: "CTA".into(),
            hook_png_base64: Some("data:image/png;base64,AAAA".into()),
            cta_png_base64: Some("AAAA".into()),
            hook_position: None,
            cta_position: None,
            freeze_sec: 2.0,
            cta_tail_sec: 4.0,
        };
        let texts = ReelTextFiles::write_for(&seg).unwrap();
        let args = reup_reel_args(
            &info,
            &cfg,
            &seg,
            &texts,
            VideoEncoder::X264,
            Path::new("reel.mp4"),
        )
        .unwrap();
        let fc_idx = args.iter().position(|x| x == "-filter_complex").unwrap();
        let fc = &args[fc_idx + 1];
        assert!(fc.contains("color=black[canvas]"));
        assert!(fc.contains("[1:v]overlay=(W-w)/2:140[vhook]"));
        assert!(fc.contains("[2:v]overlay=(W-w)/2:H-h-240"));
        assert!(!fc.contains("drawtext="));
    }

    #[test]
    fn wrap_splits_vietnamese_lines_cleanly() {
        let wrapped = wrap_banner_text("Xem tiếp phần 2 ở dưới bình luận nhé mọi người", 20);
        assert!(wrapped.lines().count() >= 2);
        assert!(wrapped.lines().all(|l| l.chars().count() <= 20));
    }

    #[tokio::test]
    #[ignore = "requires an installed FFmpeg with libx264 (PRISM_TEST_FFMPEG or PATH)"]
    async fn reup_exports_short_portrait_video_with_audio() {
        let ffmpeg = std::env::var_os("PRISM_TEST_FFMPEG")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("ffmpeg"));
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("video-original.mp4");
        let input = crate::process::command(&ffmpeg)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=192x320:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440",
                "-t",
                "16",
                "-c:v",
                "libx264",
            ])
            .arg(&source)
            .output()
            .await
            .unwrap();
        assert!(
            input.status.success(),
            "{}",
            String::from_utf8_lossy(&input.stderr)
        );
        let info = MediaInfo {
            path: source.clone(),
            width: Some(192),
            height: Some(320),
            duration: Some(16.0),
            ..sample_video()
        };
        let regions = vec![ReupRegion {
            x: 0.01,
            y: 0.72,
            w: 0.04,
            h: 0.04,
            mode: BlurMode::Blur,
        }];
        let cancel = CancellationToken::new();
        let crop = Some(ReupCrop {
            x: 0.1,
            y: 0.2,
            w: 0.5,
            h: 0.5,
        });
        let cfg = ReupFullConfig {
            crop,
            regions: regions.clone(),
            zoom: 1.08,
            speed: 1.10,
            use_gpu: false,
            ..Default::default()
        };
        let full = run_reup_full(&ffmpeg, &info, &cfg, &source, &|_| {}, &cancel)
            .await
            .unwrap();
        assert_ne!(full, source);
        let full_info = crate::process::command(&ffmpeg)
            .arg("-i")
            .arg(&full)
            .args(["-f", "null", "-"])
            .output()
            .await
            .unwrap();
        assert!(
            full_info.status.success()
                && String::from_utf8_lossy(&full_info.stderr).contains("96x160")
        );
        let config = ReupReelsConfig {
            crop,
            regions,
            use_gpu: false,
            quality: ReupQuality::Fast,
            ..Default::default()
        };
        let seg = ReupReelSegment {
            start: 0.25,
            end: 0.80,
            freeze_sec: 0.4,
            cta_tail_sec: 0.3,
            hook_text: "50% tiếng Việt".into(),
            ..Default::default()
        };
        let reel = run_reup_reel(
            &ffmpeg,
            &info,
            &config,
            &seg,
            &temp.path().join("reel.mp4"),
            &|_| {},
            &cancel,
        )
        .await
        .unwrap();
        let inspect = crate::process::command(&ffmpeg)
            .arg("-i")
            .arg(reel)
            .args(["-f", "null", "-"])
            .output()
            .await
            .unwrap();
        let log = String::from_utf8_lossy(&inspect.stderr);
        assert!(inspect.status.success(), "{log}");
        let duration = log
            .split_once("Duration: 00:00:")
            .unwrap()
            .1
            .split(',')
            .next()
            .unwrap()
            .parse::<f64>()
            .unwrap();
        assert!(
            log.contains("1080x1920") && (0.90..=1.03).contains(&duration),
            "{log}"
        );
        assert!(
            log.contains("Video: h264") && log.contains("Audio: aac"),
            "{log}"
        );
        let exact_cut = run_reup_reel(
            &ffmpeg,
            &info,
            &ReupReelsConfig {
                bg_style: ReelBgStyle::Black,
                ..config.clone()
            },
            &ReupReelSegment {
                start: 1.9,
                end: 15.7,
                freeze_sec: 0.0,
                ..Default::default()
            },
            &temp.path().join("exact-cut.mp4"),
            &|_| {},
            &cancel,
        )
        .await
        .unwrap();
        let exact_info = crate::process::command(&ffmpeg)
            .arg("-i")
            .arg(exact_cut)
            .args(["-map", "0:v:0", "-progress", "pipe:1", "-f", "null", "-"])
            .output()
            .await
            .unwrap();
        let exact_log = String::from_utf8_lossy(&exact_info.stderr);
        let exact_progress = String::from_utf8_lossy(&exact_info.stdout);
        assert!(
            exact_info.status.success() && exact_log.contains("Duration: 00:00:13.80"),
            "{exact_log}"
        );
        assert_eq!(
            exact_progress
                .lines()
                .filter_map(|line| line.strip_prefix("frame="))
                .last(),
            Some("414"),
            "{exact_progress}"
        );
        let result = run_reup_reel(
            &ffmpeg,
            &info,
            &config,
            &ReupReelSegment { end: 17.0, ..seg },
            &temp.path().join("too-short.mp4"),
            &|_| {},
            &cancel,
        )
        .await;
        assert!(matches!(
            result,
            Err(VideoError::Media(MediaProblem::ClipRange))
        ));
        assert!(
            preview_frame_jpeg(&ffmpeg, &source, 1.0)
                .await
                .unwrap()
                .starts_with(&[0xff, 0xd8])
        );
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 4);
    }
}
