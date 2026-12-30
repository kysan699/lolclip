//! Administration de l'espace : occupation par categorie, espace libre, limite automatique des parties,
//! partages compresses, sauvegarde des presets et reglages.
use std::path::{Path, PathBuf};
use serde::Serialize;
use sysinfo::{DiskRefreshKind, Disks};
use tauri::{AppHandle, Emitter, State};

use crate::{applog, fsutil::{blocking, io_msg, write_atomic}, library, models::{GameLite, Settings}, AppState};

const MB: u64 = 1024 * 1024;
pub const GB: u64 = 1024 * MB;
/// En dessous, on ne demarre pas un enregistrement (une partie de 30 min pese environ 2,6 Go en qualite haute).
pub const MIN_FREE_START: u64 = 3 * GB;
/// En dessous, on arrete proprement l'enregistrement en cours.
pub const MIN_FREE_RUN: u64 = 600 * MB;

/// (libre, total) du disque qui contient `dir`.
pub fn disk(dir: &Path) -> Option<(u64, u64)> {
    // l'espace seulement : pas de lecture du type de disque ni des compteurs d'E/S (appele pendant la partie)
    let disks = Disks::new_with_refreshed_list_specifics(DiskRefreshKind::nothing().with_storage());
    disks.list().iter()
        .filter(|d| dir.starts_with(d.mount_point()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| (d.available_space(), d.total_space()))
}
pub fn free_space(dir: &Path) -> Option<u64> { disk(dir).map(|d| d.0) }

/// « 2,4 Go », « 350 Mo ».
pub fn human(bytes: u64) -> String {
    if bytes >= GB { format!("{:.1} Go", bytes as f64 / GB as f64).replace('.', ",") } else { format!("{} Mo", bytes / MB) }
}

#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Usage { pub games: u64, pub clips: u64, pub shorts: u64, pub shares: u64, /** Videos d'origine gardees apres une conversion en MP4. */ pub originals: u64, pub other: u64, pub free: Option<u64>, pub total: Option<u64> }

fn dir_size(p: &Path, depth: u8) -> u64 {
    std::fs::read_dir(p).into_iter().flatten().flatten().map(|e| match e.metadata() {
        Ok(m) if m.is_file() => m.len(),
        Ok(m) if m.is_dir() && depth > 0 => dir_size(&e.path(), depth - 1),
        _ => 0,
    }).sum()
}

pub fn usage(dir: &Path) -> Usage {
    let mut u = Usage::default();
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(m) = e.metadata() else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        if m.is_dir() {
            let s = dir_size(&e.path(), 4);
            match name.as_str() { "Clips" => u.clips += s, "Shorts" => u.shorts += s, "Partages" => u.shares += s, crate::normalize::ORIGINALS => u.originals += s, _ => u.other += s }
        } else if name.starts_with("game_") { u.games += m.len(); } else { u.other += m.len(); }
    }
    if let Some((f, t)) = disk(dir) { u.free = Some(f); u.total = Some(t); }
    u
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Victim { pub id: String, pub bytes: u64 }

/// Parties a supprimer pour repasser sous `cap` octets : les plus anciennes d'abord ; jamais un favori ni la plus recente.
/// `games` est trie de la plus recente a la plus ancienne (voir `library::scan_games`).
pub fn plan_cleanup(games: &[GameLite], cap: u64) -> Vec<Victim> {
    let mut total: u64 = games.iter().map(|g| g.size).sum();
    let mut out = Vec::new();
    for g in games.iter().skip(1).rev() {
        if total <= cap { break; }
        if g.favorite || g.imported || g.size == 0 { continue; }   // une video deposee par l'utilisateur n'est jamais supprimee toute seule
        total -= g.size;
        out.push(Victim { id: g.id.clone(), bytes: g.size });
    }
    out
}

fn cleanup(dir: &Path, cap_gb: u32) -> Vec<Victim> {
    if cap_gb == 0 { return Vec::new(); }
    plan_cleanup(&library::scan_games(dir), u64::from(cap_gb) * GB).into_iter()
        .filter(|v| match library::remove_game(dir, &v.id) {
            Ok(()) => { applog::line(&format!("limite d'espace : {} supprimée ({})", v.id, human(v.bytes))); true }
            Err(e) => { applog::line(&format!("limite d'espace : {} non supprimée : {e}", v.id)); false }   // ouverte ailleurs : prochaine fois
        })
        .collect()
}

/// Apres chaque partie (ou a la demande) : applique la limite et previent l'interface.
pub async fn auto_cleanup(app: &AppHandle, dir: &Path, cap_gb: u32) -> usize {
    let d = dir.to_path_buf();
    let done = blocking(move || Ok(cleanup(&d, cap_gb))).await.unwrap_or_default();
    if !done.is_empty() {
        let bytes: u64 = done.iter().map(|v| v.bytes).sum();
        let _ = app.emit("cleanup", serde_json::json!({ "count": done.len(), "freed": human(bytes), "ids": done.iter().map(|v| &v.id).collect::<Vec<_>>() }));
    }
    done.len()
}

#[tauri::command]
pub async fn storage_info(state: State<'_, AppState>) -> Result<Usage, String> {
    let dir = state.dir.clone();
    blocking(move || Ok(usage(&dir))).await
}

/// Ce que supprimerait la limite `cap_gb` (affiche avant confirmation).
#[tauri::command]
pub async fn cleanup_preview(state: State<'_, AppState>, cap_gb: u32) -> Result<Vec<Victim>, String> {
    let dir = state.dir.clone();
    blocking(move || Ok(if cap_gb == 0 { Vec::new() } else { plan_cleanup(&library::scan_games(&dir), u64::from(cap_gb) * GB) })).await
}

#[tauri::command]
pub async fn cleanup_now(app: AppHandle, state: State<'_, AppState>) -> Result<usize, String> {
    let cap = Settings::snapshot(&state.settings).cap_gb;
    Ok(auto_cleanup(&app, &state.dir, cap).await)
}

/// Vide `Partages\` (copies compressees pour Discord, regenerables). Renvoie les octets liberes.
#[tauri::command]
pub async fn clear_shares(state: State<'_, AppState>) -> Result<u64, String> {
    let dir = state.dir.join("Partages");
    blocking(move || Ok(clear_mp4(&dir))).await
}
fn clear_mp4(dir: &Path) -> u64 {
    std::fs::read_dir(dir).into_iter().flatten().flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("mp4")))
        .filter_map(|e| { let n = e.metadata().ok()?.len(); std::fs::remove_file(e.path()).ok()?; Some(n) })
        .sum()
}

/* ---- sauvegarde des presets et reglages (stockage local de l'interface + preferences + reglages) ---- */
const BACKUPS: &str = "Sauvegardes";
const MAX_BACKUP: usize = 16 * 1024 * 1024;
const KEEP_AUTO: usize = 3;

fn check_backup(data: &str) -> Result<(), String> {
    if data.len() > MAX_BACKUP { return Err("Sauvegarde trop volumineuse".into()); }
    let v: serde_json::Value = serde_json::from_str(data).map_err(|e| format!("Fichier illisible : {e}"))?;
    if v["app"] != "LoLClip" { return Err("Ce fichier n'est pas une sauvegarde de LoL Clip".into()); }
    Ok(())
}

/// Fichiers « auto_*.json », du plus recent au plus ancien (le nom porte la date).
fn autos(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path())
        .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("auto_") && n.ends_with(".json")))
        .collect();
    v.sort_by(|a, b| b.cmp(a));
    v
}

fn save_backup(dir: &Path, data: &str, auto: bool) -> Result<PathBuf, String> {
    check_backup(data)?;
    let stamp = applog::stamp(applog::now()).replace(" UTC", "").replace(' ', "_").replace(':', "-");
    let p = dir.join(format!("{}_{stamp}.json", if auto { "auto" } else { "reglages" }));
    write_atomic(&p, data.as_bytes()).map_err(|e| io_msg(&e))?;
    for old in autos(dir).into_iter().skip(KEEP_AUTO) { let _ = std::fs::remove_file(old); }
    Ok(p)
}

#[tauri::command]
pub async fn backup_save(state: State<'_, AppState>, data: String, auto: bool) -> Result<String, String> {
    let dir = state.dir.join(BACKUPS);
    blocking(move || save_backup(&dir, &data, auto).map(|p| p.to_string_lossy().into_owned())).await
}

/// Lit un fichier choisi par l'utilisateur : uniquement une sauvegarde LoL Clip (.json).
#[tauri::command]
pub async fn backup_read(path: String) -> Result<String, String> {
    blocking(move || {
        let p = PathBuf::from(&path);
        if !p.extension().is_some_and(|x| x.eq_ignore_ascii_case("json")) { return Err("Choisis un fichier .json".into()); }
        if std::fs::metadata(&p).map_err(|e| e.to_string())?.len() > MAX_BACKUP as u64 { return Err("Sauvegarde trop volumineuse".into()); }
        let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
        check_backup(&s)?;
        Ok(s)
    }).await
}

/// Secondes depuis la derniere sauvegarde automatique (None : aucune).
#[tauri::command]
pub async fn backup_age(state: State<'_, AppState>) -> Result<Option<u64>, String> {
    let dir = state.dir.join(BACKUPS);
    blocking(move || Ok(autos(&dir).first()
        .and_then(|p| std::fs::metadata(p).ok()?.modified().ok()?.elapsed().ok())
        .map(|d| d.as_secs()))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn g(id: &str, size: u64, favorite: bool) -> GameLite {
        serde_json::from_value::<GameLite>(serde_json::json!({"id":id,"video":"v","started_at":0,"duration":1.0,"champion":"x","kills":0,"deaths":0,"assists":0,"result":null,"events":[],"favorite":favorite}))
            .map(|mut l| { l.size = size; l }).unwrap()
    }
    #[test]
    fn limite_plus_anciennes_sans_favoris_ni_derniere() {
        let games = [g("new", 4, false), g("c", 3, false), g("fav", 5, true), g("missing", 0, false), g("old", 2, false)];
        assert_eq!(plan_cleanup(&games, 100), vec![]);
        assert_eq!(plan_cleanup(&games, 12).iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["old"]);
        assert_eq!(plan_cleanup(&games, 9).iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["old", "c"]);
        // meme une limite minuscule garde la derniere partie et les favoris
        assert_eq!(plan_cleanup(&games, 0).len(), 2);
        let mut mine = games.clone(); mine[4].imported = true;
        assert!(plan_cleanup(&mine, 0).iter().all(|v| v.id != "old"));
        assert_eq!(plan_cleanup(&[], 0), vec![]);
    }
    #[test]
    fn occupation_par_categorie() {
        let d = std::env::temp_dir().join(format!("lolclip_use_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for (f, n) in [("game_1.mp4", 10), ("game_1.json", 2), ("settings.cfg", 3), ("Clips/a.mp4", 5), ("Shorts/s.mp4", 7), ("Partages/p.mp4", 11), ("originals/o.mkv", 17), ("Projets/versions/x/1.json", 13)] {
            let p = d.join(f); std::fs::create_dir_all(p.parent().unwrap()).unwrap(); std::fs::write(p, vec![0u8; n]).unwrap();
        }
        let u = usage(&d);
        assert_eq!((u.games, u.clips, u.shorts, u.shares, u.originals, u.other), (12, 5, 7, 11, 17, 16));
        assert_eq!(clear_mp4(&d.join("Partages")), 11);
        assert_eq!(usage(&d).shares, 0);
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn sauvegardes() {
        let d = std::env::temp_dir().join(format!("lolclip_bak_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        assert!(save_backup(&d, "{}", false).is_err() && save_backup(&d, "pas json", false).is_err());
        let ok = r#"{"app":"LoLClip","local":{}}"#;
        let p = save_backup(&d, ok, false).unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), ok);
        for i in 0..5 { std::fs::write(d.join(format!("auto_2026-01-0{i}_00-00-00.json")), ok).unwrap(); }
        save_backup(&d, ok, true).unwrap();
        assert_eq!(autos(&d).len(), KEEP_AUTO);
        assert!(p.exists(), "les sauvegardes manuelles ne sont jamais purgees");
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn tailles_lisibles() {
        assert_eq!(human(2 * GB + GB / 2), "2,5 Go");
        assert_eq!(human(350 * MB), "350 Mo");
    }
}
