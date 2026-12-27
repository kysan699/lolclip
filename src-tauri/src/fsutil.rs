//! Utilitaires partages par les commandes : chemins verifies, ecritures atomiques, travail disque hors du fil UI,
//! verrou d'operation exclusive (RAII) et noms de fichier surs. Une seule implementation, au lieu d'une copie par module.
use std::{io::Write, path::{Path, PathBuf}, sync::atomic::{AtomicBool, Ordering}};

/// Message lisible pour les echecs disque courants (plein, droits).
pub fn io_msg(e: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        PermissionDenied => "Droits insuffisants pour écrire dans le dossier des vidéos".into(),
        StorageFull => "Disque plein : libère de la place pour sauvegarder".into(),
        _ if e.raw_os_error() == Some(112) || e.raw_os_error() == Some(28) => "Disque plein : libère de la place pour sauvegarder".into(),
        _ => format!("Écriture impossible : {e}"),
    }
}

/// Ecriture atomique : fichier temporaire dans le meme dossier, flush sur disque, puis renommage (jamais de JSON tronque).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "chemin sans dossier"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = path.with_extension("tmp");
    let r = (|| { let mut f = std::fs::File::create(&tmp)?; f.write_all(bytes)?; f.sync_all()?; std::fs::rename(&tmp, path) })();
    if r.is_err() { let _ = std::fs::remove_file(&tmp); }
    r
}

/// Execute un travail disque hors du fil principal (les commandes synchrones de Tauri tournent sur le fil UI).
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// `video` doit etre un fichier existant situe sous `dir` (aucune evasion de chemin). Renvoie (racine, fichier), tous deux canoniques.
pub fn checked_in(dir: &Path, video: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let src = PathBuf::from(video).canonicalize().map_err(|e| e.to_string())?;
    if !src.starts_with(&root) { return Err("Chemin refuse".into()); }
    Ok((root, src))
}

/// `path` doit etre un .mp4 situe directement dans `Clips\` ou `Shorts\` de `dir` : renvoie son chemin canonique.
pub fn lib_clip(dir: &Path, path: &str) -> Result<PathBuf, String> {
    let canon = std::fs::canonicalize(PathBuf::from(path)).map_err(|_| "Ce clip est introuvable".to_string())?;
    let in_lib = ["Clips", "Shorts"].iter().any(|sub| std::fs::canonicalize(dir.join(sub)).map_or(false, |d| canon.parent() == Some(d.as_path())));
    let is_mp4 = canon.extension().and_then(|x| x.to_str()).map_or(false, |x| x.eq_ignore_ascii_case("mp4"));
    if in_lib && is_mp4 { Ok(canon) } else { Err("Ce fichier n'est pas un clip de la bibliothèque".into()) }
}

/// Verrou d'operation exclusive : libere automatiquement (Drop), meme si la tache est interrompue ou echoue.
pub struct Gate(&'static AtomicBool);
impl Gate {
    pub fn enter(flag: &'static AtomicBool) -> Option<Gate> { if flag.swap(true, Ordering::SeqCst) { None } else { Some(Gate(flag)) } }
}
impl Drop for Gate { fn drop(&mut self) { self.0.store(false, Ordering::SeqCst); } }

const FORBIDDEN: &str = "<>:\"/\\|?*";
fn reserved(stem: &str) -> bool {
    let up = stem.split('.').next().unwrap_or("").to_uppercase();
    matches!(up.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((up.starts_with("COM") || up.starts_with("LPT")) && up.len() == 4 && up.as_bytes()[3].is_ascii_digit() && up.as_bytes()[3] != b'0')
}

/// Validation stricte d'un nom saisi par l'utilisateur (sans extension .mp4) : meme regles et messages que le renommage de clips.
pub fn check_stem(raw: &str) -> Result<String, String> {
    let mut stem = raw.trim().to_string();
    if stem.to_lowercase().ends_with(".mp4") { stem.truncate(stem.len() - 4); }
    let stem = stem.trim().to_string();
    if stem.is_empty() { return Err("Le nom ne peut pas être vide".into()); }
    if stem.chars().count() > 100 { return Err("Le nom est trop long (100 caractères maximum)".into()); }
    if stem.chars().any(|c| c.is_control() || FORBIDDEN.contains(c)) { return Err("Le nom ne peut pas contenir  < > : \" / \\ | ? *".into()); }
    if stem.ends_with('.') || stem.ends_with(' ') { return Err("Le nom ne peut pas finir par un point ou un espace".into()); }
    if reserved(&stem) { return Err("Ce nom est réservé par Windows".into()); }
    Ok(stem)
}

/// Nettoyage tolerant d'un nom propose automatiquement (jamais d'erreur) : caracteres interdits -> « - », espaces compactes,
/// points / espaces finaux retires, noms reserves prefixes, longueur bornee. `None` si rien d'exploitable.
pub fn clean_stem(raw: &str, max_chars: usize) -> Option<String> {
    let mapped: String = raw.chars().map(|c| if c.is_whitespace() { ' ' } else if c.is_control() || FORBIDDEN.contains(c) { '-' } else { c }).collect();
    let compact = mapped.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = compact.chars().take(max_chars.max(1)).collect();
    let s = cut.trim_matches(|c: char| c == '.' || c == ' ' || c == '-').to_string();
    if s.is_empty() { return None; }
    Some(if reserved(&s) { format!("_{s}") } else { s })
}

/// Chemin libre `dir/stem.ext`, sinon `stem (2).ext`, `stem (3).ext`... (jamais d'ecrasement d'un clip existant).
pub fn unique_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let first = dir.join(format!("{stem}.{ext}"));
    if !first.exists() { return first; }
    (2..1000).map(|n| dir.join(format!("{stem} ({n}).{ext}"))).find(|p| !p.exists())
        .unwrap_or_else(|| dir.join(format!("{stem} ({}).{ext}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0))))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn noms_automatiques() {
        assert_eq!(clean_stem("Ahri - Triple kill : 0m31", 80).as_deref(), Some("Ahri - Triple kill - 0m31"));
        assert_eq!(clean_stem("a/b\\c|d?e*f", 80).as_deref(), Some("a-b-c-d-e-f"));
        assert_eq!(clean_stem("  ...  ", 80), None);
        assert_eq!(clean_stem("", 80), None);
        assert_eq!(clean_stem("CON", 80).as_deref(), Some("_CON"));
        assert_eq!(clean_stem("com1.txt", 80).as_deref(), Some("_com1.txt"));
        assert_eq!(clean_stem("é à ü ✓ 日本", 4).as_deref(), Some("é à"));          // borne en caracteres, jamais au milieu d'un caractere
        assert_eq!(clean_stem("fin.", 80).as_deref(), Some("fin"));
        assert_eq!(clean_stem("tab\tet\nsaut", 80).as_deref(), Some("tab et saut"));
    }
    #[test]
    fn noms_saisis_inchanges() {
        assert_eq!(check_stem("  mon clip.MP4 ").as_deref(), Ok("mon clip"));
        assert!(check_stem("").is_err() && check_stem("a:b").is_err() && check_stem("nul").is_err() && check_stem("fin ").map(|s| s == "fin").unwrap_or(false));
        assert!(check_stem("lpt0").is_ok() && check_stem("lpt1").is_err() && check_stem(&"x".repeat(101)).is_err());
        assert_eq!(check_stem("point.").unwrap_err(), "Le nom ne peut pas finir par un point ou un espace");
    }
    #[test]
    fn chemin_libre() {
        let d = std::env::temp_dir().join(format!("lolclip_uniq_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(unique_path(&d, "clip", "mp4"), d.join("clip.mp4"));
        std::fs::write(d.join("clip.mp4"), b"x").unwrap();
        assert_eq!(unique_path(&d, "clip", "mp4"), d.join("clip (2).mp4"));
        std::fs::write(d.join("clip (2).mp4"), b"x").unwrap();
        assert_eq!(unique_path(&d, "clip", "mp4"), d.join("clip (3).mp4"));
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn verrou_libere_au_drop() {
        static F: AtomicBool = AtomicBool::new(false);
        let g = Gate::enter(&F);
        assert!(g.is_some() && Gate::enter(&F).is_none());
        drop(g);
        assert!(Gate::enter(&F).is_some());
    }
    #[test]
    fn ecriture_atomique() {
        let d = std::env::temp_dir().join(format!("lolclip_atom_{}", std::process::id())); let p = d.join("x.json");
        write_atomic(&p, b"{\"a\":1}").unwrap(); write_atomic(&p, b"{\"a\":2}").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"{\"a\":2}"); assert!(!p.with_extension("tmp").exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
