//! Editeur de Shorts 9:16 : export FFmpeg (layouts, sous-titres ASS) et detection des pics audio.
//! Aucun code ne tourne tant que l'utilisateur n'utilise pas l'editeur.
use std::{path::PathBuf, process::Stdio, sync::atomic::{AtomicBool, Ordering}, time::{SystemTime, UNIX_EPOCH}};
use serde::Deserialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::{recorder::{export_encoder, ffmpeg_cmd}, AppState};

static BUSY: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

/// Zone de recadrage, en coordonnees normalisees (0..1) de la video source.
#[derive(Deserialize, Clone)]
pub struct Box4 { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }

impl Box4 {
    fn clamped(&self) -> Box4 {
        let w = self.w.clamp(0.02, 1.0);
        let h = self.h.clamp(0.02, 1.0);
        Box4 { w, h, x: self.x.clamp(0.0, 1.0 - w), y: self.y.clamp(0.0, 1.0 - h) }
    }
    fn crop(&self) -> String {
        let b = self.clamped();
        format!("crop=w=iw*{:.5}:h=ih*{:.5}:x=iw*{:.5}:y=ih*{:.5}", b.w, b.h, b.x, b.y)
    }
}

#[derive(Deserialize)]
pub struct ShortSpec {
    pub video: String,
    pub start: f64,
    pub end: f64,
    pub layout: String,        // "center" | "blur" | "split"
    pub a: Box4,
    pub b: Option<Box4>,
    pub pip_top: bool,
    pub pip_ratio: f64,
    pub ass: Option<String>,   // sous-titres (format ASS), temps relatifs au debut du clip
}

fn graph(s: &ShortSpec) -> Result<String, String> {
    match s.layout.as_str() {
        // Plein cadre : la zone choisie remplit tout l'ecran vertical.
        "center" => Ok(format!("[0:v]{},scale=1080:1920:flags=lanczos,setsar=1[v0]", s.a.crop())),
        // Fond flou : meme flux zoome et flou (calcule en petit puis agrandi = leger) + zone nette au centre.
        "blur" => Ok(format!(
            "[0:v]split=2[a][b];\
             [a]scale=216:384:force_original_aspect_ratio=increase,crop=216:384,gblur=sigma=5,scale=1080:1920:flags=bilinear,eq=brightness=-0.1[bg];\
             [b]{},scale=1080:-2:flags=lanczos,setsar=1[fg];\
             [bg][fg]overlay=(W-w)/2:(H-h)/2[v0]", s.a.crop())),
        // Split / PiP : zone principale + seconde zone (minimap, HUD...) empilees.
        "split" => {
            let b = s.b.as_ref().ok_or("Seconde zone manquante")?;
            let hb = ((1920.0 * s.pip_ratio.clamp(0.2, 0.5) / 2.0).round() as i32) * 2;
            let ha = 1920 - hb;
            let stack = if s.pip_top { "[mb][ma]vstack" } else { "[ma][mb]vstack" };
            Ok(format!(
                "[0:v]split=2[a][b];\
                 [a]{},scale=1080:{ha}:flags=lanczos,setsar=1[ma];\
                 [b]{},scale=1080:{hb}:flags=lanczos,setsar=1[mb];\
                 {stack}[v0]", s.a.crop(), b.crop()))
        }
        _ => Err("Mise en page inconnue".into()),
    }
}

fn checked(dir: &PathBuf, video: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let src = PathBuf::from(video).canonicalize().map_err(|e| e.to_string())?;
    if !src.starts_with(&root) { return Err("Chemin refuse".into()); }
    Ok((root, src))
}

#[tauri::command]
pub async fn render_vertical(app: AppHandle, state: State<'_, AppState>, spec: ShortSpec) -> Result<String, String> {
    if BUSY.swap(true, Ordering::SeqCst) { return Err("Un export est deja en cours".into()); }
    CANCEL.store(false, Ordering::SeqCst);
    let dir = state.dir.clone();
    let r = render(&app, dir, spec).await;
    BUSY.store(false, Ordering::SeqCst);
    r
}

#[tauri::command]
pub fn cancel_export() { CANCEL.store(true, Ordering::SeqCst); }

async fn render(app: &AppHandle, dir: PathBuf, spec: ShortSpec) -> Result<String, String> {
    let (root, src) = checked(&dir, &spec.video)?;
    let dur = spec.end - spec.start;
    if spec.start < 0.0 || !(1.0..=120.0).contains(&dur) { return Err("Duree invalide".into()); }

    let out_dir = root.join("Shorts");
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let out = out_dir.join(format!("short_{ts}.mp4"));

    // Le fichier de sous-titres est lu par nom relatif (cwd = dossier temporaire) : pas d'echappement de chemin.
    let tmp = std::env::temp_dir().join("lolclip_export");
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let sub = match &spec.ass {
        Some(a) if !a.trim().is_empty() => {
            std::fs::write(tmp.join("cap.ass"), a).map_err(|e| e.to_string())?;
            "ass=cap.ass,"
        }
        _ => "",
    };
    let vf = format!("{};[v0]{sub}fps=60,format=yuv420p[v]", graph(&spec)?);

    let mut child = ffmpeg_cmd()
        .current_dir(&tmp)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-progress", "pipe:1", "-nostats",
               "-ss", &format!("{:.3}", spec.start), "-t", &format!("{dur:.3}"), "-i"]).arg(&src)
        .arg("-filter_complex").arg(&vf)
        .args(["-map", "[v]", "-map", "0:a?", "-c:a", "aac", "-b:a", "192k"])
        .args(export_encoder())
        .args(["-b:v", "14000k", "-colorspace", "bt709", "-color_primaries", "bt709",
               "-color_trc", "bt709", "-color_range", "tv", "-movflags", "+faststart"])
        .arg(&out)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn().map_err(|e| e.to_string())?;

    let err_task = {
        let mut e = child.stderr.take();
        tokio::spawn(async move {
            let mut s = String::new();
            if let Some(e) = e.as_mut() { let _ = e.read_to_string(&mut s).await; }
            s
        })
    };

    let mut lines = BufReader::new(child.stdout.take().ok_or("sortie ffmpeg indisponible")?).lines();
    while let Ok(Some(l)) = lines.next_line().await {
        if CANCEL.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            let _ = std::fs::remove_file(&out);
            return Err("Export annule".into());
        }
        if let Some(v) = l.strip_prefix("out_time_us=").or_else(|| l.strip_prefix("out_time_ms=")) {
            if let Ok(us) = v.trim().parse::<f64>() {
                let _ = app.emit("export-progress", (us / 1e6 / dur).clamp(0.0, 1.0));
            }
        }
    }
    let st = child.wait().await.map_err(|e| e.to_string())?;
    if !st.success() {
        let msg = err_task.await.unwrap_or_default();
        let _ = std::fs::remove_file(&out);
        return Err(format!("ffmpeg a echoue : {}", msg.trim()));
    }
    let _ = app.emit("export-progress", 1.0_f64);
    Ok(out.to_string_lossy().into_owned())
}

/// Moments forts audio : on decode la piste en mono 8 kHz et on cherche les pics d'energie (fenetres de 0,5 s).
#[tauri::command]
pub async fn detect_peaks(state: State<'_, AppState>, video: String) -> Result<Vec<f64>, String> {
    let (_, src) = checked(&state.dir, &video)?;
    let mut child = ffmpeg_cmd()
        .args(["-v", "error", "-i"]).arg(&src)
        .args(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    let mut out = child.stdout.take().ok_or("sortie ffmpeg indisponible")?;

    const WIN: usize = 4000; // 0,5 s a 8 kHz
    let (mut rms, mut acc, mut n) = (Vec::<f32>::new(), 0f64, 0usize);
    let (mut buf, mut pending) = (vec![0u8; 65_536], Vec::<u8>::new());
    loop {
        let k = out.read(&mut buf).await.map_err(|e| e.to_string())?;
        if k == 0 { break; }
        pending.extend_from_slice(&buf[..k]);
        let even = pending.len() & !1;
        for c in pending[..even].chunks_exact(2) {
            let s = i16::from_le_bytes([c[0], c[1]]) as f64 / 32768.0;
            acc += s * s; n += 1;
            if n == WIN { rms.push((acc / n as f64).sqrt() as f32); acc = 0.0; n = 0; }
        }
        pending.drain(..even);
    }
    let _ = child.wait().await;
    Ok(find_peaks(&rms))
}

fn find_peaks(rms: &[f32]) -> Vec<f64> {
    if rms.len() < 8 { return vec![]; }
    // lissage sur 3 fenetres
    let sm: Vec<f32> = (0..rms.len()).map(|i| {
        let (a, b) = (i.saturating_sub(1), (i + 1).min(rms.len() - 1));
        rms[a..=b].iter().sum::<f32>() / (b - a + 1) as f32
    }).collect();
    let mean = sm.iter().sum::<f32>() / sm.len() as f32;
    let std = (sm.iter().map(|x| (x - mean).powi(2)).sum::<f32>() / sm.len() as f32).sqrt();
    let thr = (mean + 1.8 * std).max(0.02);

    let mut cand: Vec<usize> = (1..sm.len() - 1).filter(|&i| sm[i] > thr && sm[i] >= sm[i - 1] && sm[i] >= sm[i + 1]).collect();
    cand.sort_by(|&a, &b| sm[b].partial_cmp(&sm[a]).unwrap_or(std::cmp::Ordering::Equal));
    let mut kept: Vec<usize> = Vec::new();
    for i in cand {
        if kept.iter().all(|&k| k.abs_diff(i) >= 20) { kept.push(i); } // 10 s minimum entre deux pics
        if kept.len() >= 20 { break; }
    }
    kept.sort_unstable();
    kept.into_iter().map(|i| i as f64 * 0.5 + 0.25).collect()
}
