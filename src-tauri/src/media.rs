//! Informations d'une video et passages silencieux : ce dont le montage automatique a besoin avant de construire son plan.
use std::{path::Path, process::Stdio, time::UNIX_EPOCH};
use serde::Serialize;
use tauri::State;
use crate::{ffmpeg, fsutil::checked_in, recorder::ffmpeg_cmd, AppState};

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct MediaInfo { pub size: u64, pub mtime: u64, pub duration: f64, pub width: u32, pub height: u32, pub fps: f64, pub audio: bool }

/// Lit duree, dimensions, images par seconde et presence de son dans la sortie de `ffmpeg -i`.
fn parse(txt: &str) -> MediaInfo {
    let mut m = MediaInfo { duration: ffmpeg::duration(txt).unwrap_or(0.0), audio: txt.contains("Audio:"), ..Default::default() };
    for tok in txt.lines().find(|l| l.contains("Video:")).unwrap_or("").split(',').map(str::trim) {
        if let Some(f) = tok.strip_suffix(" fps") { m.fps = f.trim().parse().unwrap_or(0.0); }
        else if m.width == 0 {
            let dims = tok.split_whitespace().next().and_then(|w| w.split_once('x')).and_then(|(a, b)| Some((a.parse::<u32>().ok()?, b.parse::<u32>().ok()?)));
            if let Some((w, h)) = dims.filter(|d| d.0 >= 16 && d.1 >= 16) { (m.width, m.height) = (w, h); }
        }
    }
    m
}

/// Silences annonces par le filtre `silencedetect`. Un silence qui dure jusqu'a la fin est ferme a `end`.
fn parse_silences(txt: &str, end: f64) -> Vec<(f64, f64)> {
    let num = |l: &str, k: &str| l.split(k).nth(1)?.split_whitespace().next()?.parse::<f64>().ok().filter(|x| x.is_finite());
    let (mut out, mut open) = (Vec::new(), None);
    for l in txt.lines() {
        if let Some(a) = num(l, "silence_start:") { open = Some(a.max(0.0)); }
        if let (Some(b), Some(a)) = (num(l, "silence_end:"), open) { out.push((a, b)); open = None; }
    }
    if let Some(a) = open.filter(|a| *a < end) { out.push((a, end)); }
    out
}

async fn probe(src: &Path) -> Result<MediaInfo, String> {
    let md = std::fs::metadata(src).map_err(|e| e.to_string())?;
    let txt = ffmpeg::info(src).await.ok_or("Lecture de la vidéo impossible (ffmpeg introuvable)")?;
    let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
    Ok(MediaInfo { size: md.len(), mtime, ..parse(&txt) })
}

#[tauri::command]
pub async fn media_info(state: State<'_, AppState>, video: String) -> Result<MediaInfo, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    probe(&src).await
}

/// Passages silencieux (sous `db` decibels pendant au moins `min` secondes).
#[tauri::command]
pub async fn silences(state: State<'_, AppState>, video: String, db: f64, min: f64) -> Result<Vec<(f64, f64)>, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    let (db, min) = (if db.is_finite() { db.clamp(-80.0, -10.0) } else { -35.0 }, if min.is_finite() { min.clamp(0.2, 10.0) } else { 0.8 });
    let o = ffmpeg_cmd().args(["-hide_banner", "-nostats", "-i"]).arg(&src)
        .args(["-vn", "-sn", "-af", &format!("silencedetect=noise={db:.1}dB:d={min:.2}"), "-f", "null", "-"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true).output().await.map_err(|e| e.to_string())?;
    let txt = String::from_utf8_lossy(&o.stderr);
    if !o.status.success() { return Err("Analyse du son impossible".into()); }
    Ok(parse_silences(&txt, ffmpeg::duration(&txt).unwrap_or(0.0)))
}

/// Vrai si une video deja exportee est toujours la (reutilisation d'un rendu identique).
#[tauri::command]
pub fn render_exists(state: State<'_, AppState>, path: String) -> bool {
    checked_in(&state.dir, &path).is_ok_and(|(_, p)| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > 1000))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lit_les_informations() {
        let t = "  Duration: 00:00:42.26, start: 0.000000, bitrate: 13418 kb/s\n  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 13226 kb/s, 60 fps, 60 tbr\n  Stream #0:1: Audio: aac";
        assert_eq!(parse(t), MediaInfo { duration: 42.26, width: 1920, height: 1080, fps: 60.0, audio: true, ..Default::default() });
        assert_eq!(parse("fichier illisible"), MediaInfo::default());
    }
    #[test]
    fn lit_les_silences() {
        let t = "[silencedetect @ 0x1] silence_start: -0.01\n[silencedetect @ 0x1] silence_end: 2.5 | silence_duration: 2.51\nautre\n[silencedetect @ 0x1] silence_start: 9.25";
        assert_eq!(parse_silences(t, 12.0), vec![(0.0, 2.5), (9.25, 12.0)]);
        assert!(parse_silences("", 5.0).is_empty());
    }
}
