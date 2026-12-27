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

/// Plage elargie du pre/post-roll (s), bornee a [0 ; dur] et a MAX_CLIP. None si vide ou non finie.
pub fn roll_range(t0: f64, t1: f64, pre: f64, post: f64, dur: Option<f64>) -> Option<(f64, f64)> {
    if !(t0.is_finite() && t1.is_finite()) { return None; }
    let r = |v: f64| if v.is_finite() { v.clamp(0.0, 120.0) } else { 0.0 };
    let a = (t0.min(t1) - r(pre)).max(0.0);
    let mut b = t0.max(t1) + r(post);
    if let Some(d) = dur.filter(|d| d.is_finite() && *d > 0.0) { b = b.min(d); }
    let b = b.min(a + MAX_CLIP);
    (b - a >= 0.2).then_some((a, b))
}
/// Fusionne les plages qui se chevauchent (ou separees de moins de `gap` s) : evite les clips en double. Une fusion ne depasse jamais MAX_CLIP.
pub fn merge_ranges(mut v: Vec<(f64, f64)>, gap: f64) -> Vec<(f64, f64)> {
    v.retain(|r| r.0.is_finite() && r.1.is_finite() && r.1 > r.0);
    v.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mut out: Vec<(f64, f64)> = Vec::new();
    for r in v {
        match out.last_mut() {
            Some(l) if r.0 <= l.1 + gap && r.1.max(l.1) - l.0 <= MAX_CLIP => l.1 = l.1.max(r.1),
            _ => out.push(r),
        }
    }
    out
}
const MAX_CLIP: f64 = 300.0;
/// Ecart maximal tolere entre le debut voulu et l'image-cle reelle en mode rapide ; au-dela : re-encodage precis (repli automatique).
const MAX_KF_GAP: f64 = 2.5;

/// Coupe `src` -> `out`. Rapide = `-c copy` sur image-cle ; precis = re-encodage materiel.
async fn run_cut(src: &std::path::Path, out: &std::path::Path, start: f64, end: f64, precise: bool) -> bool {
    let mut c = ffmpeg_cmd();
    c.args(["-y", "-v", "error", "-ss", &format!("{start:.3}"), "-i"]).arg(src).args(["-t", &format!("{:.3}", end - start)]);
    if precise {
        c.args(export_encoder()).args(["-b:v", "14000k", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                                       "-color_range", "tv", "-c:a", "copy", "-movflags", "+faststart"]);
    } else {
        c.args(["-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart"]);
    }
    let ok = c.arg(out).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().await.map(|s| s.success()).unwrap_or(false);
    ok && std::fs::metadata(out).map(|m| m.len() > 1024).unwrap_or(false)
}

/// Un clip : mode rapide, avec repli automatique en mode precis si la coupe echoue ou tombe trop loin du debut voulu.
async fn cut_one(root: &std::path::Path, src: &std::path::Path, start: f64, end: f64, precise: bool, tag: usize) -> Result<String, String> {
    if !(end > start && start >= 0.0) { return Err("Plage invalide".into()); }
    let out_dir = root.join("Clips");
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let out = out_dir.join(format!("clip_{ts}_{tag}.mp4"));
    let (mut off, mut done) = (start, false);
    if !precise {
        if run_cut(src, &out, start, end, false).await {
            off = copy_offset(src, start).await;
            done = start - off <= MAX_KF_GAP;
        }
        if !done { let _ = std::fs::remove_file(&out); }
    }
    if !done {
        off = start;
        if !run_cut(src, &out, start, end, true).await { let _ = std::fs::remove_file(&out); return Err("ffmpeg a echoue".into()); }
    }
    // les donnees d'actions suivent le clip : l'editeur peut ainsi afficher la frise des sorts des l'ouverture
    if let Some(m) = clip_meta_for(src, root, &out, off, (end - off).max(0.1)) {
        if let Ok(b) = serde_json::to_vec(&m) { let _ = std::fs::write(out.with_extension("json"), b); }
    }
    Ok(out.to_string_lossy().into_owned())
}
fn checked_src(state: &AppState, video: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = state.dir.canonicalize().map_err(|e| e.to_string())?;
    let src = PathBuf::from(video).canonicalize().map_err(|e| e.to_string())?;
    if !src.starts_with(&root) { return Err("Chemin refuse".into()); }
    Ok((root, src))
}

#[tauri::command]
pub async fn export_clip(state: State<'_, AppState>, video: String, start: f64, end: f64, precise: Option<bool>) -> Result<String, String> {
    let (root, src) = checked_src(&state, &video)?;
    cut_one(&root, &src, start, end, precise.unwrap_or(false), 0).await
}

#[derive(serde::Deserialize)]
pub struct Rng { pub start: f64, pub end: f64 }
#[derive(serde::Serialize, Clone)]
struct BatchEv { done: usize, total: usize, path: Option<String>, error: Option<String> }

/// Lot de clips : plages elargies (pre/post-roll), fusionnees, puis coupees l'une apres l'autre en tache de fond (l'interface reste libre).
/// Progression : evenement `clip-batch` { done, total, path?, error? }. Retourne le nombre de clips en file.
#[tauri::command]
pub async fn export_clips(app: tauri::AppHandle, state: State<'_, AppState>, video: String, ranges: Vec<Rng>, pre: f64, post: f64,
                          dur: Option<f64>, precise: Option<bool>) -> Result<usize, String> {
    use tauri::Emitter;
    let (root, src) = checked_src(&state, &video)?;
    let list = merge_ranges(ranges.iter().filter_map(|r| roll_range(r.start, r.end, pre, post, dur)).collect(), 1.0);
    if list.is_empty() { return Err("Aucune plage valide".into()); }
    if list.len() > 40 { return Err("Trop de clips d'un coup (40 maximum)".into()); }
    let (n, precise) = (list.len(), precise.unwrap_or(false));
    tauri::async_runtime::spawn(async move {
        for (i, (a, b)) in list.into_iter().enumerate() {
            let r = cut_one(&root, &src, a, b, precise, i).await;
            let ev = match r { Ok(p) => BatchEv { done: i + 1, total: n, path: Some(p), error: None }, Err(e) => BatchEv { done: i + 1, total: n, path: None, error: Some(e) } };
            let _ = app.emit("clip-batch", ev);
        }
    });
    Ok(n)
}

#[cfg(test)]
mod tests_cut {
    use super::*;
    #[test]
    fn roll_bornes() {
        assert_eq!(roll_range(10.0, 12.0, 8.0, 4.0, Some(100.0)), Some((2.0, 16.0)));
        assert_eq!(roll_range(1.0, 2.0, 8.0, 4.0, None), Some((0.0, 6.0)));        // pas de temps negatif
        assert_eq!(roll_range(98.0, 99.0, 8.0, 4.0, Some(100.0)), Some((90.0, 100.0)));
        assert_eq!(roll_range(f64::NAN, 2.0, 1.0, 1.0, None), None);
        assert_eq!(roll_range(5.0, 5.0, 0.0, 0.0, None), None);                     // plage vide
        assert_eq!(roll_range(5.0, 6.0, f64::NAN, -3.0, None), Some((5.0, 6.0)));
    }
    #[test]
    fn fusion() {
        assert_eq!(merge_ranges(vec![(10.0, 20.0), (0.0, 5.0), (19.0, 30.0)], 1.0), vec![(0.0, 5.0), (10.0, 30.0)]);
        assert_eq!(merge_ranges(vec![(0.0, 200.0), (150.0, 400.0)], 1.0), vec![(0.0, 200.0), (150.0, 400.0)]);   // plafond MAX_CLIP
        assert!(merge_ranges(vec![(f64::NAN, 1.0), (5.0, 4.0)], 1.0).is_empty());
    }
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
