//! Partage rapide : compression locale (ffmpeg) sous une limite de taille, sans service externe.
use std::{path::{Path, PathBuf}, process::Stdio, sync::atomic::{AtomicBool, Ordering}};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use crate::{recorder::{export_encoder, ffmpeg_cmd}, AppState};

static CANCEL: AtomicBool = AtomicBool::new(false);
const AUDIO_KBPS: f64 = 96.0;
const MARGIN: f64 = 0.93;   // marge pour le conteneur et les ecarts du debit reel
/// (hauteur max, fps max, debit video minimal acceptable en kb/s) : du plus beau au plus leger.
const LADDER: [(u32, u32, f64); 5] = [(1080, 60, 3000.0), (720, 60, 1800.0), (720, 30, 1200.0), (480, 30, 600.0), (360, 30, 300.0)];

#[derive(Debug, PartialEq)] pub struct Probe { pub dur: f64, pub h: u32, pub fps: f64 }
#[derive(Debug, PartialEq, Clone, Copy, Serialize)] pub struct Plan { pub height: u32, pub fps: u32, pub v_kbps: u32 }
#[derive(Debug, PartialEq)] pub enum PlanErr { Invalid, TooLong { max_secs: f64 } }

/// Lit duree / hauteur / fps dans la sortie `ffmpeg -i` (stderr).
pub fn parse_probe(txt: &str) -> Option<Probe> {
    let dur = txt.lines().find_map(|l| {
        let t = l.trim().strip_prefix("Duration:")?.split(',').next()?.trim().to_string();
        let mut p = t.split(':');
        let (h, m, s): (f64, f64, f64) = (p.next()?.parse().ok()?, p.next()?.parse().ok()?, p.next()?.parse().ok()?);
        Some(h * 3600.0 + m * 60.0 + s)
    })?;
    let vl = txt.lines().find(|l| l.contains("Video:"))?;
    let (mut h, mut fps) = (None, None);
    for tok in vl.split(',') {
        let t = tok.trim();
        if let Some(f) = t.strip_suffix(" fps") { fps = f.trim().parse::<f64>().ok(); }
        else if h.is_none() {
            if let Some((a, b)) = t.split_whitespace().next().and_then(|w| w.split_once('x')) {
                if a.len() >= 3 && b.len() <= 5 && a.chars().all(|c| c.is_ascii_digit()) && b.chars().all(|c| c.is_ascii_digit()) { h = b.parse().ok(); }
            }
        }
    }
    Some(Probe { dur, h: h?, fps: fps.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(30.0) })
}

/// Choisit hauteur / fps / debit pour tenir sous `limit_bytes`. Fonction pure.
pub fn plan_compress(dur: f64, limit_bytes: f64, src_h: u32, src_fps: f64) -> Result<Plan, PlanErr> {
    if !(dur.is_finite() && dur > 0.0 && limit_bytes.is_finite() && limit_bytes > 0.0 && src_h > 0) { return Err(PlanErr::Invalid); }
    let total_kbit = limit_bytes * 8.0 * MARGIN / 1000.0;
    let v = (total_kbit / dur - AUDIO_KBPS).min(12000.0);
    for (i, (h, f, min_k)) in LADDER.iter().enumerate() {
        let last = i == LADDER.len() - 1;
        if *h > src_h && !last && LADDER.iter().skip(i + 1).any(|(h2, _, _)| *h2 <= src_h) { continue; }   // ne jamais agrandir
        if v >= *min_k { return Ok(Plan { height: (*h).min(src_h.max(2)), fps: (*f).min(src_fps.round().max(1.0) as u32), v_kbps: v as u32 }); }
    }
    Err(PlanErr::TooLong { max_secs: total_kbit / (LADDER[LADDER.len() - 1].2 + AUDIO_KBPS) })
}

#[derive(Serialize)] pub struct ShareOut { path: String, size: u64, skipped: bool, note: String }

fn checked(dir: &Path, video: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let src = PathBuf::from(video).canonicalize().map_err(|e| e.to_string())?;
    if !src.starts_with(&root) { return Err("Chemin refuse".into()); }
    Ok((root, src))
}

async fn probe(src: &Path) -> Result<Probe, String> {
    let o = ffmpeg_cmd().args(["-hide_banner", "-i"]).arg(src).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output().await.map_err(|e| e.to_string())?;
    parse_probe(&String::from_utf8_lossy(&o.stderr)).ok_or_else(|| "Impossible de lire la duree de la video".to_string())
}

/// Un encodage : x264 si disponible (debit le plus previsible), sinon l'encodeur materiel de l'app. Progression 0..1, annulable.
async fn encode(app: &AppHandle, src: &Path, out: &Path, p: Plan, dur: f64, x264: bool) -> Result<(), String> {
    let mut c = ffmpeg_cmd();
    let k = p.v_kbps;
    c.args(["-y", "-v", "error", "-nostats", "-progress", "pipe:1", "-i"]).arg(src)
        .args(["-vf", &format!("scale=-2:{},fps={}", p.height, p.fps)]);
    if x264 { c.args(["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"]); } else { c.args(export_encoder()); }
    c.args(["-b:v", &format!("{k}k"), "-maxrate", &format!("{k}k"), "-bufsize", &format!("{}k", k * 2),
            "-c:a", "aac", "-b:a", &format!("{}k", AUDIO_KBPS as u32), "-movflags", "+faststart"]).arg(out)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    let err_task = { let mut e = child.stderr.take(); tokio::spawn(async move { let mut s = String::new(); if let Some(e) = e.as_mut() { let _ = e.read_to_string(&mut s).await; } s }) };
    let mut lines = BufReader::new(child.stdout.take().ok_or("sortie ffmpeg indisponible")?).lines();
    while let Ok(Some(l)) = lines.next_line().await {
        if CANCEL.load(Ordering::SeqCst) { let _ = child.kill().await; let _ = std::fs::remove_file(out); return Err("Annulé".into()); }
        if let Some(v) = l.strip_prefix("out_time_us=").or_else(|| l.strip_prefix("out_time_ms=")) {
            if let Ok(us) = v.trim().parse::<f64>() { let _ = app.emit("share-progress", (us / 1e6 / dur).clamp(0.0, 1.0)); }
        }
    }
    let st = child.wait().await.map_err(|e| e.to_string())?;
    if st.success() { return Ok(()); }
    let msg = err_task.await.unwrap_or_default();
    let _ = std::fs::remove_file(out);
    Err(msg.trim().to_string())
}

#[tauri::command]
pub fn share_cancel() { CANCEL.store(true, Ordering::SeqCst); }

/// Prepare `video` pour une messagerie : renvoie le fichier tel quel s'il tient deja, sinon le recompresse
/// (hauteur / fps / debit ajustes) dans `Partages/`. Evenement `share-progress` (0..1). Echec explicite si impossible.
#[tauri::command]
pub async fn share_prepare(app: AppHandle, state: State<'_, AppState>, video: String, limit_mb: f64) -> Result<ShareOut, String> {
    if !(limit_mb.is_finite() && (1.0..=500.0).contains(&limit_mb)) { return Err("Limite de taille invalide (1 a 500 Mo)".into()); }
    let limit = (limit_mb * 1024.0 * 1024.0).floor();
    let (root, src) = checked(&state.dir, &video)?;
    let size = std::fs::metadata(&src).map_err(|e| e.to_string())?.len();
    if (size as f64) <= limit { return Ok(ShareOut { path: src.to_string_lossy().into(), size, skipped: true, note: "Déjà sous la limite : fichier inchangé.".into() }); }
    CANCEL.store(false, Ordering::SeqCst);
    let pr = probe(&src).await?;
    let plan0 = plan_compress(pr.dur, limit, pr.h, pr.fps).map_err(|e| match e {
        PlanErr::Invalid => "Vidéo illisible".to_string(),
        PlanErr::TooLong { max_secs } => format!("Impossible de passer sous {limit_mb:.0} Mo même en 360p : raccourcis le clip (≈ {:.0} s maximum) ou augmente la limite.", max_secs.floor()),
    })?;
    let dir = root.join("Partages");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "clip".into());
    let out = dir.join(format!("{stem}_partage.mp4"));
    let mut x264 = true;
    for attempt in 0..3 {
        let mut p = plan0; p.v_kbps = ((p.v_kbps as f64) * 0.88f64.powi(attempt)).max(150.0) as u32;
        let mut r = encode(&app, &src, &out, p, pr.dur, x264).await;
        if r.is_err() && x264 && !CANCEL.load(Ordering::SeqCst) { x264 = false; r = encode(&app, &src, &out, p, pr.dur, false).await; }   // repli : encodeur de l'app
        r?;
        let sz = std::fs::metadata(&out).map_err(|e| e.to_string())?.len();
        if (sz as f64) <= limit {
            let _ = app.emit("share-progress", 1.0_f64);
            return Ok(ShareOut { path: out.to_string_lossy().into(), size: sz, skipped: false, note: format!("{}p {} i/s · {} kb/s", p.height, p.fps, p.v_kbps) });
        }
    }
    let _ = std::fs::remove_file(&out);
    Err(format!("Le fichier reste au-dessus de {limit_mb:.0} Mo après 3 essais : raccourcis le clip ou augmente la limite."))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn probe_ok() {
        let t = "  Duration: 00:01:30.50, start: 0.000000, bitrate: 14000 kb/s\n  Stream #0:0: Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 14000 kb/s, 60 fps, 60 tbr";
        assert_eq!(parse_probe(t), Some(Probe { dur: 90.5, h: 1080, fps: 60.0 }));
        assert_eq!(parse_probe("rien"), None);
    }
    #[test]
    fn plan_bornes() {
        let mb = 1024.0 * 1024.0;
        assert_eq!(plan_compress(10.0, 10.0 * mb, 1080, 60.0).map(|p| (p.height, p.fps)), Ok((1080, 60)));       // 10 s / 10 Mo : large marge
        let p = plan_compress(60.0, 10.0 * mb, 1080, 60.0).unwrap();                                              // 60 s : on descend
        assert!(p.height <= 720 && p.v_kbps >= 600 || p.height <= 480, "{p:?}");
        assert_eq!(plan_compress(60.0, 10.0 * mb, 540, 30.0).map(|p| p.height <= 540), Ok(true));                // jamais d'agrandissement
        assert!(matches!(plan_compress(3600.0, 10.0 * mb, 1080, 60.0), Err(PlanErr::TooLong { .. })));
        assert_eq!(plan_compress(0.0, 10.0 * mb, 1080, 60.0), Err(PlanErr::Invalid));
        assert_eq!(plan_compress(f64::NAN, 10.0 * mb, 1080, 60.0), Err(PlanErr::Invalid));
        if let Ok(p) = plan_compress(60.0, 10.0 * mb, 1080, 60.0) { assert!((p.v_kbps as f64 + AUDIO_KBPS) * 60.0 * 1000.0 / 8.0 <= 10.0 * mb); }   // le debit tient dans la limite
    }
}
