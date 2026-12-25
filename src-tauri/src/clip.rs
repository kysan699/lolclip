use std::{path::PathBuf, process::{Command as StdCommand, Stdio}, time::{SystemTime, UNIX_EPOCH}};
use tauri::State;
use crate::{models::{GameMeta, ItemSnap}, recorder::{export_encoder, ffmpeg_cmd}, AppState};

/// Decalage reel (s) entre la video source et un clip coupe en `-c copy` : la coupe tombe sur une image-cle anterieure
/// a `start`, et le premier paquet porte un horodatage DTS negatif qui donne l'ecart exact (le clip demarre a `start + dts`).
async fn copy_offset(src: &std::path::Path, start: f64) -> f64 {
    let mut c = ffmpeg_cmd();
    c.args(["-v", "error", "-ss", &format!("{start:.3}"), "-i"]).arg(src)
        .args(["-map", "0:v:0", "-c", "copy", "-frames:v", "1", "-f", "framemd5", "-"]);
    let Ok(o) = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).output().await else { return start };
    let txt = String::from_utf8_lossy(&o.stdout);
    let tb = txt.lines().find_map(|l| l.strip_prefix("#tb 0: 1/")?.trim().parse::<f64>().ok());
    let dts = txt.lines().find(|l| !l.starts_with('#') && !l.trim().is_empty()).and_then(|l| l.split(',').nth(1)?.trim().parse::<f64>().ok());
    match (tb, dts) { (Some(tb), Some(d)) if tb > 0.0 => (start + d / tb).max(0.0), _ => start }
}

/// Donnees de la partie (touches, objets, vie, evenements) recalees sur le temps du clip : `off` = instant de la source
/// correspondant au debut du clip, `dur` = duree du clip. Ecrites a cote du clip (`<clip>.json`) pour l'editeur.
fn clip_meta_for(src: &std::path::Path, root: &std::path::Path, clip: &std::path::Path, off: f64, dur: f64) -> Option<GameMeta> {
    let stem = src.file_stem()?.to_str()?.to_string();
    let raw = std::fs::read(root.join(format!("{stem}.json"))).ok()?;
    let mut m: GameMeta = serde_json::from_slice(&raw).ok()?;
    let keep = |t: f64| t >= -0.05 && t <= dur + 0.05;
    m.events = m.events.into_iter().filter_map(|mut e| { e.video_time -= off; keep(e.video_time).then_some(e) }).collect();
    m.inputs = m.inputs.into_iter().filter_map(|mut e| { e.t -= off; keep(e.t).then_some(e) }).collect();
    m.hp_log = m.hp_log.into_iter().filter_map(|mut e| { e.t -= off; keep(e.t).then_some(e) }).collect();
    // objets : etat valide au debut du clip, puis les changements survenus pendant le clip
    let (mut cur, mut log): (Option<ItemSnap>, Vec<ItemSnap>) = (None, Vec::new());
    for s in std::mem::take(&mut m.loadout.item_log) {
        if s.t <= off { cur = Some(s); } else if s.t - off <= dur { log.push(ItemSnap { t: s.t - off, items: s.items }); }
    }
    if let Some(mut c) = cur { c.t = 0.0; log.insert(0, c); }
    m.loadout.item_log = log;
    m.id = clip.file_stem()?.to_string_lossy().into_owned();
    m.video = clip.to_string_lossy().into_owned();
    m.duration = dur;
    m.title = None;
    Some(m)
}

#[tauri::command]
pub async fn export_clip(state: State<'_, AppState>, video: String, start: f64, end: f64, precise: Option<bool>) -> Result<String, String> {
    if !(end > start && start >= 0.0) { return Err("Plage invalide".into()); }
    let root = state.dir.canonicalize().map_err(|e| e.to_string())?;
    let src = PathBuf::from(video).canonicalize().map_err(|e| e.to_string())?;
    if !src.starts_with(&root) { return Err("Chemin refuse".into()); }

    let out_dir = root.join("Clips");
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let out = out_dir.join(format!("clip_{ts}.mp4"));

    let mut c = ffmpeg_cmd();
    if precise.unwrap_or(false) {
        // Mode precis : re-encodage materiel, coupe exacte a l'image pres.
        c.args(["-y", "-v", "error", "-ss", &format!("{start:.3}"), "-i"]).arg(&src)
            .args(["-t", &format!("{:.3}", end - start)])
            .args(export_encoder())
            .args(["-b:v", "14000k", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                   "-color_range", "tv", "-c:a", "copy", "-movflags", "+faststart"]);
    } else {
        // Mode rapide : -c copy, instantane (coupe sur image-cle, ~0,5 s).
        c.args(["-y", "-v", "error", "-ss", &format!("{start:.3}"), "-i"]).arg(&src)
            .args(["-t", &format!("{:.3}", end - start), "-c", "copy",
                   "-avoid_negative_ts", "make_zero", "-movflags", "+faststart"]);
    }
    let st = c.arg(&out).stdout(Stdio::null()).stderr(Stdio::null())
        .status().await.map_err(|e| e.to_string())?;
    if st.success() {
        // les donnees d'actions suivent le clip : l'editeur peut ainsi afficher la frise des sorts des l'ouverture
        let off = if precise.unwrap_or(false) { start } else { copy_offset(&src, start).await };
        if let Some(m) = clip_meta_for(&src, &root, &out, off, (end - off).max(0.1)) {
            if let Ok(b) = serde_json::to_vec(&m) { let _ = std::fs::write(out.with_extension("json"), b); }
        }
        Ok(out.to_string_lossy().into_owned())
    } else { Err(format!("ffmpeg a echoue ({st})")) }
}

/// Forme d'onde de l'audio de la partie : pic d'amplitude (0..1) par tranche de 1/`per_sec` seconde, pour la piste « Son du jeu ».
#[tauri::command]
pub async fn waveform(state: State<'_, AppState>, video: String, per_sec: f64) -> Result<Vec<f32>, String> {
    let root = state.dir.canonicalize().map_err(|e| e.to_string())?;
    let src = PathBuf::from(video).canonicalize().map_err(|e| e.to_string())?;
    if !src.starts_with(&root) { return Err("Chemin refuse".into()); }
    let per = per_sec.clamp(1.0, 50.0);
    let mut c = ffmpeg_cmd();
    c.args(["-v", "error", "-i"]).arg(&src).args(["-vn", "-map", "0:a:0", "-ac", "1", "-ar", "4000", "-f", "s16le", "-"]);
    let out = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).output().await.map_err(|e| e.to_string())?;
    if !out.status.success() || out.stdout.is_empty() { return Err("Pas de piste audio".into()); }
    let step = ((4000.0 / per) as usize).max(1);
    let mut peaks: Vec<f32> = out.stdout.chunks(step * 2).map(|ch| {
        let m = ch.chunks_exact(2).map(|b| (i16::from_le_bytes([b[0], b[1]]) as i32).abs()).max().unwrap_or(0);
        (m as f32 / 32768.0).min(1.0)
    }).collect();
    let mx = peaks.iter().cloned().fold(0.05f32, f32::max);
    for p in peaks.iter_mut() { *p = (*p / mx).powf(0.7); }   // normalisation douce : les passages calmes restent lisibles
    Ok(peaks)
}

/// Affiche un fichier (ou ouvre le dossier si `path` est vide) dans l'explorateur.
#[tauri::command]
pub fn reveal(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let root = state.dir.canonicalize().map_err(|e| e.to_string())?;
    let empty = path.is_empty();
    let target = if empty { root.clone() } else { PathBuf::from(path).canonicalize().map_err(|e| e.to_string())? };
    if !target.starts_with(&root) { return Err("Chemin refuse".into()); }
    let clean = target.to_string_lossy().trim_start_matches(r"\\?\").to_string();
    let mut c = StdCommand::new("explorer");
    if empty { c.arg(clean); } else { c.arg(format!("/select,{clean}")); }
    c.spawn().map_err(|e| e.to_string())?;
    Ok(())
}
