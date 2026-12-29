//! Brouillons (autosave / reprise apres crash) et versions (snapshots) du montage. Tout est ecrit de facon atomique et hors du fil UI.
//! Un brouillon existe tant que l'editeur n'a pas ete ferme proprement : s'il est la au demarrage, la session precedente s'est mal terminee.
use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};
use tauri::State;
use crate::{fsutil::{blocking, io_msg, write_atomic}, AppState};

const MAX_JSON: usize = 8 * 1024 * 1024;     // un montage reel pese quelques Ko : au-dela, on refuse
const MAX_AUTO: usize = 20;                  // snapshots automatiques conserves par video
const MAX_ALL: usize = 60;

/// Nom de fichier sur derive du nom de la video (lettres, chiffres, - _ . uniquement).
pub fn key(video: &str) -> String {
    let stem = Path::new(video).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let k: String = stem.chars().map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' }).take(80).collect();
    if k.is_empty() || k.chars().all(|c| c == '.') { "projet".into() } else { k }
}
fn drafts(state: &AppState) -> PathBuf { state.dir.join("Projets").join("brouillons") }
fn versions(state: &AppState, video: &str) -> PathBuf { state.dir.join("Projets").join("versions").join(key(video)) }
fn ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }
fn parse(json: &str) -> Result<serde_json::Value, String> {
    if json.len() > MAX_JSON { return Err("Montage trop volumineux".into()); }
    serde_json::from_str(json).map_err(|e| format!("JSON invalide : {e}"))
}

#[derive(Serialize, Deserialize)] struct Draft { video: String, saved_at: u64, state: serde_json::Value }

/// Un clip renomme garde ses versions de montage et son brouillon.
pub fn moved(root: &Path, from: &Path, to: &Path) {
    let (a, b) = (key(&from.to_string_lossy()), key(&to.to_string_lossy()));
    if a == b { return; }
    let v = root.join("Projets").join("versions");
    if v.join(&a).is_dir() && !v.join(&b).exists() { let _ = std::fs::rename(v.join(&a), v.join(&b)); }
    let d = root.join("Projets").join("brouillons");
    let (fa, fb) = (d.join(format!("{a}.json")), d.join(format!("{b}.json")));
    if fb.exists() { return; }
    let Some(mut draft) = std::fs::read(&fa).ok().and_then(|x| serde_json::from_slice::<Draft>(&x).ok()) else { return };
    draft.video = to.to_string_lossy().into_owned();
    if serde_json::to_vec(&draft).ok().is_some_and(|x| write_atomic(&fb, &x).is_ok()) { let _ = std::fs::remove_file(fa); }
}
#[derive(Serialize)] pub struct DraftInfo { video: String, saved_at: u64 }

#[tauri::command]
pub async fn draft_save(state: State<'_, AppState>, video: String, json: String) -> Result<u64, String> {
    let (path, v) = (drafts(&state).join(format!("{}.json", key(&video))), parse(&json)?);
    blocking(move || {
        let at = ms(); let b = serde_json::to_vec(&Draft { video, saved_at: at, state: v }).map_err(|e| e.to_string())?;
        write_atomic(&path, &b).map_err(|e| io_msg(&e))?; Ok(at)
    }).await
}
/// Fermeture propre de l'editeur : le brouillon n'a plus lieu d'etre.
#[tauri::command]
pub fn draft_clear(state: State<AppState>, video: String) {
    let _ = std::fs::remove_file(drafts(&state).join(format!("{}.json", key(&video))));
}
#[tauri::command]
pub async fn draft_list(state: State<'_, AppState>) -> Result<Vec<DraftInfo>, String> {
    let d = drafts(&state);
    blocking(move || {
        let mut out = Vec::new();
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            if e.path().extension().and_then(|x| x.to_str()) != Some("json") { continue; }
            let Ok(b) = std::fs::read(e.path()) else { continue };
            match serde_json::from_slice::<Draft>(&b) {
                Ok(x) if Path::new(&x.video).exists() => out.push(DraftInfo { video: x.video, saved_at: x.saved_at }),
                _ => { let _ = std::fs::rename(e.path(), e.path().with_extension("corrompu")); }   // illisible : mis de cote, jamais bloquant
            }
        }
        out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at)); Ok(out)
    }).await
}
#[tauri::command]
pub async fn draft_load(state: State<'_, AppState>, video: String) -> Result<Option<String>, String> {
    let p = drafts(&state).join(format!("{}.json", key(&video)));
    blocking(move || match std::fs::read(&p) {
        Ok(b) => Ok(serde_json::from_slice::<Draft>(&b).ok().map(|d| d.state.to_string())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_msg(&e)),
    }).await
}

#[derive(Serialize, Deserialize, Clone)]
pub struct SnapMeta { pub id: String, pub name: String, pub kind: String, pub at: u64 }
#[derive(Serialize, Deserialize)] struct Snap { #[serde(flatten)] meta: SnapMeta, state: serde_json::Value }

fn snap_ids_ok(id: &str) -> bool { !id.is_empty() && id.len() < 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') }
/// Garde les MAX_AUTO derniers snapshots automatiques et MAX_ALL au total (les nommes et les « securite » ne sont retires qu'en dernier).
pub fn prune(mut v: Vec<SnapMeta>) -> Vec<String> {
    v.sort_by(|a, b| b.at.cmp(&a.at));
    let mut drop = Vec::new(); let mut autos = 0;
    for m in &v { if m.kind == "auto" { autos += 1; if autos > MAX_AUTO { drop.push(m.id.clone()); } } }
    let kept: Vec<&SnapMeta> = v.iter().filter(|m| !drop.contains(&m.id)).collect();
    for m in kept.iter().skip(MAX_ALL).rev() { drop.push(m.id.clone()); }
    drop
}
fn read_metas(dir: &Path) -> Vec<SnapMeta> {
    let mut v: Vec<SnapMeta> = std::fs::read_dir(dir).into_iter().flatten().flatten()
        .filter_map(|e| serde_json::from_slice::<SnapMeta>(&std::fs::read(e.path()).ok()?).ok()).collect();
    v.sort_by(|a, b| b.at.cmp(&a.at)); v
}
/// kind : "manual" (nomme), "auto", "safety" (avant un retour en arriere).
#[tauri::command]
pub async fn snap_save(state: State<'_, AppState>, video: String, name: String, kind: String, json: String) -> Result<SnapMeta, String> {
    let (dir, v) = (versions(&state, &video), parse(&json)?);
    let kind = if matches!(kind.as_str(), "manual" | "auto" | "safety") { kind } else { "manual".into() };
    blocking(move || {
        let at = ms(); let id = format!("{at}_{}", &kind[..1]);
        let name: String = name.trim().chars().take(60).collect();
        let meta = SnapMeta { id: id.clone(), name: if name.is_empty() { "Version sans nom".into() } else { name }, kind, at };
        let b = serde_json::to_vec(&Snap { meta: meta.clone(), state: v }).map_err(|e| e.to_string())?;
        write_atomic(&dir.join(format!("{id}.json")), &b).map_err(|e| io_msg(&e))?;
        for old in prune(read_metas(&dir)) { let _ = std::fs::remove_file(dir.join(format!("{old}.json"))); }
        Ok(meta)
    }).await
}
#[tauri::command]
pub async fn snap_list(state: State<'_, AppState>, video: String) -> Result<Vec<SnapMeta>, String> {
    let dir = versions(&state, &video); blocking(move || Ok(read_metas(&dir))).await
}
#[tauri::command]
pub async fn snap_load(state: State<'_, AppState>, video: String, id: String) -> Result<String, String> {
    if !snap_ids_ok(&id) { return Err("Identifiant invalide".into()); }
    let p = versions(&state, &video).join(format!("{id}.json"));
    blocking(move || {
        let b = std::fs::read(&p).map_err(|e| io_msg(&e))?;
        serde_json::from_slice::<Snap>(&b).map(|s| s.state.to_string()).map_err(|e| format!("Version illisible : {e}"))
    }).await
}
#[tauri::command]
pub async fn snap_delete(state: State<'_, AppState>, video: String, id: String) -> Result<(), String> {
    if !snap_ids_ok(&id) { return Err("Identifiant invalide".into()); }
    let p = versions(&state, &video).join(format!("{id}.json"));
    blocking(move || std::fs::remove_file(p).map_err(|e| io_msg(&e))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cle_sure() { assert_eq!(key("/a/b/Partie 12:3.mp4"), "Partie_12_3"); assert_eq!(key("..."), "projet"); assert_eq!(key(""), "projet"); }
    #[test]
    fn suit_le_renommage() {
        let d = std::env::temp_dir().join(format!("lolclip_proj_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        write_atomic(&d.join("Projets/versions/a/1.json"), b"{}").unwrap();
        write_atomic(&d.join("Projets/brouillons/a.json"), br#"{"video":"C/a.mp4","saved_at":1,"state":{}}"#).unwrap();
        moved(&d, Path::new("C/a.mp4"), Path::new("C/b b.mp4"));
        assert!(d.join("Projets/versions/b_b/1.json").is_file() && !d.join("Projets/versions/a").exists());
        let s = std::fs::read_to_string(d.join("Projets/brouillons/b_b.json")).unwrap();
        assert!(s.contains("b b.mp4") && !d.join("Projets/brouillons/a.json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn purge() {
        let mk = |i: u64, k: &str| SnapMeta { id: format!("{i}_{}", &k[..1]), name: "n".into(), kind: k.into(), at: i };
        let mut v: Vec<SnapMeta> = (0..25).map(|i| mk(i, "auto")).collect(); v.push(mk(100, "manual")); v.push(mk(101, "safety"));
        let d = prune(v); assert_eq!(d.len(), 5); assert!(d.iter().all(|x| x.ends_with("_a")));     // seuls les vieux automatiques partent
        assert!(prune((0..70).map(|i| mk(i, "manual")).collect()).len() == 10);
    }
    #[test]
    fn ids() { assert!(snap_ids_ok("169_a")); assert!(!snap_ids_ok("../x")); assert!(!snap_ids_ok("")); }
}
