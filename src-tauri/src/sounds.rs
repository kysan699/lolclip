//! Sons de clavier importes par l'utilisateur : convertis en WAV court et ranges dans `Sons\`. L'association aux touches est dans l'interface (soundprefs.ts).
use std::{path::{Path, PathBuf}, process::Stdio};
use serde::Serialize;
use tauri::State;
use crate::{ffmpeg, fsutil::{blocking, clean_stem, io_msg}, recorder::ffmpeg_cmd, AppState};

const FOLDER: &str = "Sons";
const EXT: [&str; 8] = ["wav", "mp3", "ogg", "opus", "m4a", "aac", "flac", "webm"];
const MAX_BYTES: u64 = 20 * 1024 * 1024;
const MAX_FILES: usize = 200;
/// Un son de touche est bref : au-dela, il est coupe.
const MAX_SECS: f64 = 3.0;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Sound { pub id: String, pub name: String, /** Vrai si le fichier d'origine etait plus long. */ pub cut: bool }

fn valid_id(id: &str) -> bool { id.starts_with("s_") && id.len() <= 40 && id[2..].chars().all(|c| c.is_ascii_digit() || c == '_') && id.len() > 2 }
fn file(dir: &Path, id: &str) -> Result<PathBuf, String> { if valid_id(id) { Ok(dir.join(FOLDER).join(format!("{id}.wav"))) } else { Err("Son inconnu".into()) } }

async fn add(dir: &Path, path: &str) -> Result<Sound, String> {
    let src = Path::new(path);
    let ext = src.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
    if !EXT.contains(&ext.as_str()) { return Err("Format non pris en charge : choisis un fichier WAV, MP3, OGG, M4A ou FLAC".into()); }
    let size = std::fs::metadata(src).map_err(|_| "Fichier introuvable")?.len();
    if size == 0 || size > MAX_BYTES { return Err("Fichier vide ou trop lourd (20 Mo maximum)".into()); }
    let info = ffmpeg::info(src).await.ok_or("ffmpeg.exe est introuvable à côté de lolclip.exe")?;
    if !info.contains("Audio:") { return Err("Ce fichier ne contient pas de son lisible".into()); }
    let folder = dir.join(FOLDER);
    std::fs::create_dir_all(&folder).map_err(|e| io_msg(&e))?;
    if std::fs::read_dir(&folder).map(|d| d.count()).unwrap_or(0) >= MAX_FILES { return Err("200 sons au maximum : supprimes-en avant d'en ajouter".into()); }
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_micros());
    let id = (0..).map(|n| format!("s_{t}_{n}")).find(|i| !folder.join(format!("{i}.wav")).exists()).unwrap_or_default();
    let (out, tmp) = (folder.join(format!("{id}.wav")), folder.join(format!("{id}.tmp")));
    // silence de tete retire : le son part au moment exact de l'appui
    let ok = ffmpeg_cmd().args(["-v", "error", "-y", "-i"]).arg(src).args(["-map", "0:a:0", "-af", "silenceremove=start_periods=1:start_threshold=-50dB", "-t", &MAX_SECS.to_string(), "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", "-map_metadata", "-1", "-f", "wav"]).arg(&tmp)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).status().await.is_ok_and(|s| s.success());
    if !ok || std::fs::metadata(&tmp).map_or(0, |m| m.len()) < 500 { let _ = std::fs::remove_file(&tmp); return Err("Ce son est illisible ou entièrement silencieux".into()); }
    std::fs::rename(&tmp, &out).map_err(|e| io_msg(&e))?;
    let name = src.file_stem().and_then(|s| s.to_str()).and_then(|s| clean_stem(s, 60)).unwrap_or_else(|| "Son".into());
    Ok(Sound { id, name, cut: ffmpeg::duration(&info).is_some_and(|d| d > MAX_SECS + 0.05) })
}

#[tauri::command]
pub async fn sound_import(state: State<'_, AppState>, path: String) -> Result<Sound, String> { add(&state.dir, &path).await }
/// Octets du WAV, pour le moteur audio de l'interface.
#[tauri::command]
pub async fn sound_read(state: State<'_, AppState>, id: String) -> Result<tauri::ipc::Response, String> {
    let p = file(&state.dir, &id)?;
    blocking(move || std::fs::read(p).map(tauri::ipc::Response::new).map_err(|_| "Son introuvable".into())).await
}
#[tauri::command]
pub async fn sound_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let p = file(&state.dir, &id)?;
    blocking(move || match std::fs::remove_file(p) { Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()), _ => Ok(()) }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn importe_valide_et_refuse() {
        let d = std::env::temp_dir().join(format!("lolclip_son_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d); std::fs::create_dir_all(&d).unwrap();
        let long = d.join("Clac: long.ogg".replace(':', ""));
        if !ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=6", "-c:a", "libopus"]).arg(&long).status().await.is_ok_and(|s| s.success()) { return; }
        let s = add(&d, long.to_str().unwrap()).await.unwrap();
        assert!(valid_id(&s.id) && s.name == "Clac long" && s.cut);
        let len = ffmpeg::duration(&ffmpeg::info(&file(&d, &s.id).unwrap()).await.unwrap()).unwrap();
        assert!((2.9..3.1).contains(&len));
        for (n, b) in [("faux.wav", &b"pas un son"[..]), ("x.exe", b"MZ"), ("vide.mp3", b"")] { let p = d.join(n); std::fs::write(&p, b).unwrap(); assert!(add(&d, p.to_str().unwrap()).await.is_err(), "{n}"); }
        assert!(file(&d, "../x").is_err() && file(&d, "s_1/2").is_err() && file(&d, "s_").is_err());
        assert_eq!(std::fs::read_dir(d.join(FOLDER)).unwrap().count(), 1);
        std::fs::remove_dir_all(d).unwrap();
    }
}
