use std::{collections::HashMap, path::{Path, PathBuf}, sync::{atomic::Ordering, Mutex, MutexGuard, OnceLock}, time::{SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, Emitter, Manager, State};
use serde::Serialize;
use crate::{fsutil::{blocking, check_stem, io_msg, lib_clip, write_atomic}, models::{ClipInfo, GameLite, GameMeta, Highlight, Settings}, recorder, AppState};

/// Cache des parties lues : (date de modification, taille) -> vue legere. Un fichier inchange n'est ni relu ni reparse.
type Stamp = (SystemTime, u64);
static LITE: OnceLock<Mutex<HashMap<PathBuf, (Stamp, GameLite)>>> = OnceLock::new();
fn cache() -> MutexGuard<'static, HashMap<PathBuf, (Stamp, GameLite)>> { LITE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()) }
/// Invalide l'entree d'un fichier modifie par l'app (renommage, suppression).
fn forget(p: &Path) { cache().remove(p); }

fn is_game_json(p: &Path) -> bool {
    p.extension().is_some_and(|x| x == "json") && p.file_stem().and_then(|s| s.to_str()).is_some_and(|s| s.starts_with("game_"))
}

/// Parties du dossier, de la plus recente a la plus ancienne. Les gros tableaux (touches, vie, objets) ne sont pas lus : voir `get_game`.
pub fn scan_games(dir: &Path) -> Vec<GameLite> {
    let mut old = cache();
    let mut next: HashMap<PathBuf, (Stamp, GameLite)> = HashMap::with_capacity(old.len());
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if !is_game_json(&p) { continue; }
        let Ok(m) = e.metadata() else { continue };
        let stamp = (m.modified().unwrap_or(UNIX_EPOCH), m.len());
        let entry = match old.remove(&p) {
            Some((s, g)) if s == stamp => (s, g),
            _ => match std::fs::read(&p).ok().and_then(|b| serde_json::from_slice::<GameLite>(&b).ok()) { Some(g) => (stamp, g), None => continue },
        };
        next.insert(p, entry);
    }
    let mut out: Vec<GameLite> = next.values().map(|(_, g)| g.clone()).collect();
    *old = next;
    for g in &mut out { g.size = locate(dir, &g.id, &mut g.video); }
    out.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    out
}

/// Taille de la video (0 = introuvable). La fiche garde un chemin absolu : si le dossier a ete deplace (nouveau PC,
/// autre disque), la video rangee a cote de la fiche est utilisee.
fn locate(dir: &Path, id: &str, video: &mut String) -> u64 {
    let len = |p: &Path| std::fs::metadata(p).ok().filter(|m| m.is_file()).map(|m| m.len());
    if let Some(n) = len(Path::new(video)) { return n; }
    let near = dir.join(format!("{id}.mp4"));
    match len(&near) {
        Some(n) => { *video = near.to_string_lossy().into_owned(); n }
        None => 0,
    }
}

#[tauri::command]
pub async fn list_games(state: State<'_, AppState>) -> Result<Vec<GameLite>, String> {
    let dir = state.dir.clone();
    blocking(move || Ok(scan_games(&dir))).await
}

/// Detail complet d'une partie (touches, objets, vie) pour l'editeur. `None` si le fichier n'existe plus ou est illisible.
#[tauri::command]
pub async fn get_game(state: State<'_, AppState>, id: String) -> Result<Option<GameMeta>, String> {
    if !valid_game_id(&id) { return Err("Identifiant invalide".into()); }
    let dir = state.dir.clone();
    let p = dir.join(format!("{id}.json"));
    blocking(move || match std::fs::read(&p) {
        Ok(b) => Ok(serde_json::from_slice::<GameMeta>(&b).ok().map(|mut m| { locate(&dir, &m.id, &mut m.video); m })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }).await
}

/// Etiquettes d'un clip du mode « Moments » (sa fiche est petite). Les fiches sont relues seulement si elles changent.
fn highlight_of(video: &Path, short: bool) -> Option<Highlight> {
    #[derive(serde::Deserialize)] struct Only { #[serde(default)] highlight: Option<Highlight> }
    static SEEN: OnceLock<Mutex<HashMap<PathBuf, (Stamp, Option<Highlight>)>>> = OnceLock::new();
    if short { return None; }
    let p = video.with_extension("json");
    let m = std::fs::metadata(&p).ok()?;
    let stamp = (m.modified().unwrap_or(UNIX_EPOCH), m.len());
    let mut g = SEEN.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    if let Some((s, h)) = g.get(&p) { if *s == stamp { return h.clone(); } }
    let h = std::fs::read(&p).ok().and_then(|b| serde_json::from_slice::<Only>(&b).ok()).and_then(|o| o.highlight);
    g.insert(p, (stamp, h.clone())); h
}

#[tauri::command]
pub async fn list_clips(state: State<'_, AppState>) -> Result<Vec<ClipInfo>, String> {
    let dir = state.dir.clone();
    blocking(move || {
        let mut v: Vec<ClipInfo> = Vec::new();
        for (sub, short) in [("Clips", false), ("Shorts", true)] {
            v.extend(std::fs::read_dir(dir.join(sub)).into_iter().flatten().flatten()
                .filter(|e| e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("mp4")))
                .filter_map(|e| {
                    let m = e.metadata().ok()?;
                    let created = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs();
                    Some(ClipInfo {
                        path: e.path().to_string_lossy().into_owned(),
                        name: e.file_name().to_string_lossy().into_owned(),
                        created, size: m.len(), short, highlight: highlight_of(&e.path(), short),
                    })
                }));
        }
        v.sort_by(|a, b| b.created.cmp(&a.created));
        Ok(v)
    }).await
}

#[tauri::command]
pub fn get_auto(state: State<AppState>) -> bool { state.auto.load(Ordering::Relaxed) }

#[tauri::command]
pub fn set_auto(app: AppHandle, on: bool) { apply_auto(&app, on); }

/// Active / coupe l'enregistrement automatique (interface ou icone) : memorise, coche l'icone et previent l'interface.
pub fn apply_auto(app: &AppHandle, on: bool) {
    let st = app.state::<AppState>();
    st.auto.store(on, Ordering::Relaxed);
    if let Some(i) = st.auto_item.get() { let _ = i.set_checked(on); }
    if let Ok(mut w) = st.settings.write() { w.auto = on; }
    if let Ok(b) = serde_json::to_vec_pretty(&Settings::snapshot(&st.settings)) {
        if let Err(e) = write_atomic(&st.dir.join("settings.cfg"), &b) { crate::applog::line(&format!("réglage non enregistré : {e}")); }
    }
    let _ = app.emit("auto-changed", on);
}

#[tauri::command]
pub fn get_settings(state: State<AppState>) -> Settings { Settings::snapshot(&state.settings) }

/// Pris en compte des le prochain enregistrement, sans redemarrer l'app.
#[tauri::command]
pub async fn set_settings(state: State<'_, AppState>, mut settings: Settings) -> Result<(), String> {
    settings = settings.sanitize();
    settings.auto = state.auto.load(Ordering::Relaxed);   // ne change que par `set_auto` (l'icone peut l'avoir modifie entre-temps)
    if let Ok(mut w) = state.settings.write() { *w = settings.clone(); }
    let json = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    let f = state.dir.join("settings.cfg");
    blocking(move || write_atomic(&f, &json).map_err(|e| io_msg(&e))).await
}

#[derive(Serialize)]
pub struct Status { pub encoder: Option<String>, pub window_capture: Option<bool> }

#[tauri::command]
pub fn get_status() -> Status {
    let (encoder, window_capture) = recorder::status();
    Status { encoder, window_capture }
}

fn rm(p: &Path) -> Result<(), String> {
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
pub async fn rename_game(state: State<'_, AppState>, id: String, title: String) -> Result<(), String> {
    if !valid_game_id(&id) { return Err("Identifiant invalide".into()); }
    let t = title.trim().to_string();
    if t.chars().count() > 80 { return Err("Le nom est trop long (80 caractères maximum)".into()); }
    if t.chars().any(|c| c.is_control()) { return Err("Le nom contient des caractères invalides".into()); }
    let path = state.dir.join(format!("{id}.json"));
    blocking(move || edit_meta(&path, |m| m.title = if t.is_empty() { None } else { Some(t) })).await
}

/// Modifie la fiche d'une partie (ecriture atomique : jamais de JSON a moitie ecrit).
fn edit_meta(path: &Path, f: impl FnOnce(&mut GameMeta)) -> Result<(), String> {
    let raw = std::fs::read(path).map_err(|e| format!("Partie introuvable : {e}"))?;
    let mut meta: GameMeta = serde_json::from_slice(&raw).map_err(|e| format!("Métadonnées illisibles : {e}"))?;
    f(&mut meta);
    let r = write_atomic(path, &serde_json::to_vec(&meta).map_err(|e| e.to_string())?).map_err(|e| io_msg(&e));
    forget(path);
    r
}

/// Favori : jamais supprime par la limite d'espace.
#[tauri::command]
pub async fn set_favorite(state: State<'_, AppState>, id: String, on: bool) -> Result<(), String> {
    if !valid_game_id(&id) { return Err("Identifiant invalide".into()); }
    let path = state.dir.join(format!("{id}.json"));
    blocking(move || edit_meta(&path, |m| m.favorite = on)).await
}

/// Renomme le fichier d'un clip ou d'un short (meme dossier, extension .mp4). Renvoie le nouveau chemin.
/// Refuse : chemin hors `Clips\` / `Shorts\`, nom vide, caracteres interdits sous Windows, noms reserves, nom deja pris.
#[tauri::command]
pub async fn rename_clip(state: State<'_, AppState>, path: String, new_name: String) -> Result<String, String> {
    let dir = state.dir.clone();
    blocking(move || {
        let p = PathBuf::from(&path);
        let canon = lib_clip(&dir, &path)?;
        let stem = check_stem(&new_name)?;
        let file = format!("{stem}.mp4");
        let target = canon.with_file_name(&file);
        let same_file = target.to_string_lossy().to_lowercase() == canon.to_string_lossy().to_lowercase();   // simple changement de casse
        if target.exists() && !same_file { return Err("Un clip porte déjà ce nom".into()); }
        std::fs::rename(&canon, &target).map_err(|e| format!("Renommage impossible : {e}"))?;
        let side = canon.with_extension("json");   // les donnees d'actions suivent le clip
        if side.exists() { let _ = std::fs::rename(&side, target.with_extension("json")); }
        let new_path = p.with_file_name(&file);
        crate::project::moved(&dir, &p, &new_path);   // ainsi que ses versions de montage
        Ok(new_path.to_string_lossy().into_owned())
    }).await
}

/// Donnees d'actions d'un clip (touches, objets, vie, evenements recales sur le clip), si elles existent.
#[tauri::command]
pub async fn clip_meta(state: State<'_, AppState>, path: String) -> Result<Option<GameMeta>, String> {
    let dir = state.dir.clone();
    blocking(move || {
        let Ok(canon) = lib_clip(&dir, &path) else { return Ok(None) };
        Ok(std::fs::read(canon.with_extension("json")).ok().and_then(|b| serde_json::from_slice(&b).ok()))
    }).await
}

/// Supprime un clip ou un short de la bibliotheque. Securite : uniquement un .mp4 situe directement dans
/// `Clips\` ou `Shorts\` du dossier de l'application (aucun autre chemin n'est accepte).
#[tauri::command]
pub async fn delete_clip(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let dir = state.dir.clone();
    blocking(move || {
        if !Path::new(&path).exists() { return Ok(()); }   // deja supprime : rien a faire
        let canon = lib_clip(&dir, &path)?;
        rm(&canon)?;
        rm(&canon.with_extension("json"))   // donnees d'actions du clip
    }).await
}

/// Supprime du disque un media importe dans l'editeur (MP4, MOV, WebM, MP3, WAV uniquement).
/// Les fichiers de l'application (parties, clips) sont refuses : ils ont leurs propres commandes.
#[tauri::command]
pub async fn delete_media(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let dir = state.dir.clone();
    blocking(move || {
        let p = PathBuf::from(&path);
        if !p.exists() { return Ok(()); }
        let canon = std::fs::canonicalize(&p).map_err(|e| format!("{path} : {e}"))?;
        let ext_ok = canon.extension().and_then(|x| x.to_str())
            .map_or(false, |x| matches!(x.to_ascii_lowercase().as_str(), "mp4" | "mov" | "webm" | "mp3" | "wav"));
        if !canon.is_file() || !ext_ok { return Err("Seuls les médias importés (vidéo ou audio) peuvent être supprimés".into()); }
        if std::fs::canonicalize(&dir).map_or(false, |d| canon.starts_with(d)) {
            return Err("Ce fichier appartient à la bibliothèque de l'application : supprime-le depuis les onglets Replays ou Clips".into());
        }
        rm(&canon)
    }).await
}

/// Supprime la video ET ses metadonnees. Si la video ne peut pas etre effacee (fichier utilise),
/// le JSON est conserve : la partie reste visible et rien ne devient orphelin.
#[tauri::command]
pub async fn delete_game(state: State<'_, AppState>, id: String) -> Result<(), String> {
    // L'id vient de l'interface : on n'accepte que "game_<chiffres>" (aucun chemin possible).
    if !valid_game_id(&id) { return Err("Identifiant invalide".into()); }
    let dir = state.dir.clone();
    blocking(move || remove_game(&dir, &id)).await
}

pub fn remove_game(dir: &Path, id: &str) -> Result<(), String> {
    if !valid_game_id(id) { return Err("Identifiant invalide".into()); }
    rm(&dir.join(format!("{id}.mp4")))?;
    let _ = rm(&dir.join(format!("{id}.tmp.mp4")));
    let _ = rm(&dir.join(format!("{id}.log")));
    let json = dir.join(format!("{id}.json"));
    let r = rm(&json);
    forget(&json);
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_et_fichiers() {
        assert!(valid_game_id("game_1766800000") && !valid_game_id("game_") && !valid_game_id("game_12a") && !valid_game_id("../x"));
        assert!(is_game_json(Path::new("D:/v/game_12.json")) && !is_game_json(Path::new("prefs.json")) && !is_game_json(Path::new("game_12.mp4")));
    }
    #[test]
    fn dossier_deplace_et_favori() {
        let d = std::env::temp_dir().join(format!("lolclip_mv_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("game_40.json"), r#"{"id":"game_40","video":"Z:\\ancien\\game_40.mp4","started_at":40,"duration":9.0,"champion":"Ahri","kills":0,"deaths":0,"assists":0,"result":null,"events":[]}"#).unwrap();
        std::fs::write(d.join("game_40.mp4"), b"12345").unwrap();
        let a = scan_games(&d);
        assert_eq!((a[0].size, Path::new(&a[0].video)), (5, d.join("game_40.mp4").as_path()));
        edit_meta(&d.join("game_40.json"), |m| m.favorite = true).unwrap();
        assert!(scan_games(&d)[0].favorite);
        remove_game(&d, "game_40").unwrap();
        assert!(scan_games(&d).is_empty() && remove_game(&d, "../x").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn liste_legere_et_cache() {
        let d = std::env::temp_dir().join(format!("lolclip_lib_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let one = |id: &str, t: u64, big: bool| format!(r#"{{"id":"{id}","video":"x.mp4","started_at":{t},"duration":60.0,"champion":"Ahri","kills":1,"deaths":0,"assists":2,"result":"Win",
            "events":[{{"kind":"kill","game_time":1.0,"video_time":1.0,"mine":true}}],"inputs":[{}],"hp_log":[{{"t":1.0,"hp":0.5}}],"loadout":{{"champion_id":"Ahri","spell_d":"","spell_f":"","item_log":[]}}}}"#,
            if big { (0..500).map(|i| format!(r#"{{"t":{i}.0,"k":"Q"}}"#)).collect::<Vec<_>>().join(",") } else { String::new() });
        std::fs::write(d.join("game_10.json"), one("game_10", 10, true)).unwrap();
        std::fs::write(d.join("game_20.json"), one("game_20", 20, false)).unwrap();
        std::fs::write(d.join("prefs.json"), b"{}").unwrap();          // ignore
        std::fs::write(d.join("game_30.json"), b"{pas du json").unwrap();   // illisible : ignore, jamais bloquant
        let a = scan_games(&d);
        assert_eq!(a.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), ["game_20", "game_10"]);   // tri : plus recente d'abord
        assert_eq!(a[0].events.len(), 1);
        assert_eq!(cache().keys().filter(|k| k.starts_with(&d)).count(), 2);
        // fichier modifie (taille differente) -> relu ; supprime -> retire du cache
        std::fs::write(d.join("game_10.json"), one("game_10", 11, false)).unwrap();
        std::fs::remove_file(d.join("game_20.json")).unwrap();
        let b = scan_games(&d);
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].started_at, 11);
        assert_eq!(cache().keys().filter(|k| k.starts_with(&d)).count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }
}
