use std::{sync::atomic::Ordering, time::UNIX_EPOCH};
use tauri::State;
use serde::Serialize;
use crate::{models::{ClipInfo, GameMeta, Settings}, recorder, AppState};

#[tauri::command]
pub fn list_games(state: State<AppState>) -> Vec<GameMeta> {
    let mut v: Vec<GameMeta> = std::fs::read_dir(&state.dir).into_iter().flatten().flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| serde_json::from_slice(&std::fs::read(e.path()).ok()?).ok())
        .collect();
    v.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    v
}

#[tauri::command]
pub fn list_clips(state: State<AppState>) -> Vec<ClipInfo> {
    let mut v: Vec<ClipInfo> = Vec::new();
    for (sub, short) in [("Clips", false), ("Shorts", true)] {
        v.extend(std::fs::read_dir(state.dir.join(sub)).into_iter().flatten().flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "mp4"))
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                let created = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs();
                Some(ClipInfo {
                    path: e.path().to_string_lossy().into_owned(),
                    name: e.file_name().to_string_lossy().into_owned(),
                    created, size: m.len(), short,
                })
            }));
    }
    v.sort_by(|a, b| b.created.cmp(&a.created));
    v
}

#[tauri::command]
pub fn get_auto(state: State<AppState>) -> bool { state.auto.load(Ordering::Relaxed) }

#[tauri::command]
pub fn set_auto(state: State<AppState>, on: bool) {
    state.auto.store(on, Ordering::Relaxed);
    if let Some(i) = state.auto_item.get() { let _ = i.set_checked(on); }
}

#[tauri::command]
pub fn get_settings(state: State<AppState>) -> Settings { Settings::snapshot(&state.settings) }

/// Pris en compte des le prochain enregistrement, sans redemarrer l'app.
#[tauri::command]
pub fn set_settings(state: State<AppState>, settings: Settings) -> Result<(), String> {
    if let Ok(mut w) = state.settings.write() { *w = settings.clone(); }
    let json = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(state.dir.join("settings.cfg"), json).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct Status { pub encoder: Option<String>, pub window_capture: Option<bool> }

#[tauri::command]
pub fn get_status() -> Status {
    let (encoder, window_capture) = recorder::status();
    Status { encoder, window_capture }
}

fn rm(p: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(p) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{} : {e}", p.display())),
    }
}

/// Supprime un clip ou un short de la bibliotheque. Securite : uniquement un .mp4 situe directement dans
/// `Clips\` ou `Shorts\` du dossier de l'application (aucun autre chemin n'est accepte).
#[tauri::command]
pub fn delete_clip(state: State<AppState>, path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(&path);
    if !p.exists() { return Ok(()); }   // deja supprime : rien a faire
    let canon = std::fs::canonicalize(&p).map_err(|e| format!("{path} : {e}"))?;
    let in_lib = ["Clips", "Shorts"].iter().any(|sub| {
        std::fs::canonicalize(state.dir.join(sub)).map_or(false, |d| canon.parent() == Some(d.as_path()))
    });
    let is_mp4 = canon.extension().and_then(|x| x.to_str()).map_or(false, |x| x.eq_ignore_ascii_case("mp4"));
    if !in_lib || !is_mp4 { return Err("Ce fichier n'est pas un clip de la bibliothèque".into()); }
    rm(&canon)
}

/// Supprime du disque un media importe dans l'editeur (MP4, MOV, WebM, MP3, WAV uniquement).
/// Les fichiers de l'application (parties, clips) sont refuses : ils ont leurs propres commandes.
#[tauri::command]
pub fn delete_media(state: State<AppState>, path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(&path);
    if !p.exists() { return Ok(()); }
    let canon = std::fs::canonicalize(&p).map_err(|e| format!("{path} : {e}"))?;
    let ext_ok = canon.extension().and_then(|x| x.to_str())
        .map_or(false, |x| matches!(x.to_ascii_lowercase().as_str(), "mp4" | "mov" | "webm" | "mp3" | "wav"));
    if !canon.is_file() || !ext_ok { return Err("Seuls les médias importés (vidéo ou audio) peuvent être supprimés".into()); }
    if std::fs::canonicalize(&state.dir).map_or(false, |d| canon.starts_with(d)) {
        return Err("Ce fichier appartient à la bibliothèque de l'application : supprime-le depuis les onglets Replays ou Clips".into());
    }
    rm(&canon)
}

/// Supprime la video ET ses metadonnees. Si la video ne peut pas etre effacee (fichier utilise),
/// le JSON est conserve : la partie reste visible et rien ne devient orphelin.
#[tauri::command]
pub fn delete_game(state: State<AppState>, id: String) -> Result<(), String> {
    // L'id vient de l'interface : on n'accepte que "game_<chiffres>" (aucun chemin possible).
    if !id.starts_with("game_") || id.len() < 6 || !id[5..].chars().all(|c| c.is_ascii_digit()) {
        return Err("Identifiant invalide".into());
    }
    rm(&state.dir.join(format!("{id}.mp4")))?;
    let _ = rm(&state.dir.join(format!("{id}.tmp.mp4")));
    let _ = rm(&state.dir.join(format!("{id}.log")));
    rm(&state.dir.join(format!("{id}.json")))
}
