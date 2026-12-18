use std::{path::PathBuf, process::{Command as StdCommand, Stdio}, time::{SystemTime, UNIX_EPOCH}};
use tauri::State;
use crate::{recorder::{export_encoder, ffmpeg_cmd}, AppState};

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
    if st.success() { Ok(out.to_string_lossy().into_owned()) } else { Err(format!("ffmpeg a echoue ({st})")) }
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
