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

fn valid_game_id(id: &str) -> bool { id.starts_with("game_") && id.len() > 5 && id[5..].chars().all(|c| c.is_ascii_digit()) }

/// Renomme une partie : le nom est une metadonnee (`title` dans le JSON). La video garde son identifiant
/// `game_<n>.mp4` : les liens, retouches et suppressions continuent de fonctionner. Nom vide = nom d'origine.
#[tauri::command]
pub fn rename_game(state: State<AppState>, id: String, title: String) -> Result<(), String> {
    if !valid_game_id(&id) { return Err("Identifiant invalide".into()); }
    let t = title.trim();
    if t.chars().count() > 80 { return Err("Le nom est trop long (80 caractères maximum)".into()); }
    if t.chars().any(|c| c.is_control()) { return Err("Le nom contient des caractères invalides".into()); }
    let path = state.dir.join(format!("{id}.json"));
    let raw = std::fs::read(&path).map_err(|e| format!("Partie introuvable : {e}"))?;
    let mut meta: GameMeta = serde_json::from_slice(&raw).map_err(|e| format!("Métadonnées illisibles : {e}"))?;
    meta.title = if t.is_empty() { None } else { Some(t.to_string()) };
    let tmp = path.with_extension("json.tmp");   // ecriture atomique : jamais de JSON a moitie ecrit
    std::fs::write(&tmp, serde_json::to_vec(&meta).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Renomme le fichier d'un clip ou d'un short (meme dossier, extension .mp4). Renvoie le nouveau chemin.
/// Refuse : chemin hors `Clips\` / `Shorts\`, nom vide, caracteres interdits sous Windows, noms reserves, nom deja pris.
#[tauri::command]
pub fn rename_clip(state: State<AppState>, path: String, new_name: String) -> Result<String, String> {
    let p = std::path::PathBuf::from(&path);
    let canon = std::fs::canonicalize(&p).map_err(|_| "Ce clip est introuvable".to_string())?;
    let in_lib = ["Clips", "Shorts"].iter().any(|sub| {
        std::fs::canonicalize(state.dir.join(sub)).map_or(false, |d| canon.parent() == Some(d.as_path()))
    });
    let is_mp4 = canon.extension().and_then(|x| x.to_str()).map_or(false, |x| x.eq_ignore_ascii_case("mp4"));
    if !in_lib || !is_mp4 { return Err("Ce fichier n'est pas un clip de la bibliothèque".into()); }
    let mut stem = new_name.trim().to_string();
    if stem.to_lowercase().ends_with(".mp4") { stem.truncate(stem.len() - 4); }
    let stem = stem.trim().to_string();
    if stem.is_empty() { return Err("Le nom ne peut pas être vide".into()); }
    if stem.chars().count() > 100 { return Err("Le nom est trop long (100 caractères maximum)".into()); }
    if stem.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c)) { return Err("Le nom ne peut pas contenir  < > : \" / \\ | ? *".into()); }
    if stem.ends_with('.') || stem.ends_with(' ') { return Err("Le nom ne peut pas finir par un point ou un espace".into()); }
    let up = stem.split('.').next().unwrap_or("").to_uppercase();
    let reserved = matches!(up.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((up.starts_with("COM") || up.starts_with("LPT")) && up.len() == 4 && up.as_bytes()[3].is_ascii_digit() && up.as_bytes()[3] != b'0');
    if reserved { return Err("Ce nom est réservé par Windows".into()); }
    let file = format!("{stem}.mp4");
    let target = canon.with_file_name(&file);
    let same_file = target.to_string_lossy().to_lowercase() == canon.to_string_lossy().to_lowercase();   // simple changement de casse
    if target.exists() && !same_file { return Err("Un clip porte déjà ce nom".into()); }
    std::fs::rename(&canon, &target).map_err(|e| format!("Renommage impossible : {e}"))?;
    let side = canon.with_extension("json");   // les donnees d'actions suivent le clip
    if side.exists() { let _ = std::fs::rename(&side, target.with_extension("json")); }
    Ok(p.with_file_name(&file).to_string_lossy().into_owned())
}

/// Donnees d'actions d'un clip (touches, objets, vie, evenements recales sur le clip), si elles existent.
#[tauri::command]
pub fn clip_meta(state: State<AppState>, path: String) -> Option<GameMeta> {
    let canon = std::fs::canonicalize(std::path::PathBuf::from(&path)).ok()?;
    let in_lib = ["Clips", "Shorts"].iter().any(|sub| {
        std::fs::canonicalize(state.dir.join(sub)).map_or(false, |d| canon.parent() == Some(d.as_path()))
    });
    if !in_lib { return None; }
    serde_json::from_slice(&std::fs::read(canon.with_extension("json")).ok()?).ok()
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
    rm(&canon)?;
    rm(&canon.with_extension("json"))   // donnees d'actions du clip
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
