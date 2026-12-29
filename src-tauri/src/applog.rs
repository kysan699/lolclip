//! Journal de l'application (`Videos\LoLClip\lolclip.log`) et derniere erreur d'enregistrement : de quoi comprendre
//! un probleme sans terminal (Reglages > Diagnostic). 512 Ko puis rotation ; les plantages (panic) y sont aussi notes.
use std::{io::{Read, Seek, SeekFrom, Write}, path::{Path, PathBuf}, sync::{Mutex, MutexGuard, OnceLock}, time::{SystemTime, UNIX_EPOCH}};
use serde::{Deserialize, Serialize};

pub const FILE: &str = "lolclip.log";
const ERR_FILE: &str = "derniere_erreur.json";
const MAX: u64 = 512 * 1024;
static DIR: OnceLock<PathBuf> = OnceLock::new();
static LAST: Mutex<Option<LastError>> = Mutex::new(None);

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LastError { pub at: u64, pub msg: String }

fn last() -> MutexGuard<'static, Option<LastError>> { LAST.lock().unwrap_or_else(|e| e.into_inner()) }
pub fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

/// A appeler une fois au demarrage.
pub fn init(dir: &Path) {
    if DIR.set(dir.to_path_buf()).is_err() { return; }
    let p = dir.join(FILE);
    if std::fs::metadata(&p).is_ok_and(|m| m.len() > MAX) { let _ = std::fs::rename(&p, dir.join("lolclip.old.log")); }
    *last() = std::fs::read(dir.join(ERR_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok());
    std::panic::set_hook(Box::new(|i| line(&format!("PANIC {i}"))));
}

/// Ajoute une ligne au journal (silencieux si le disque refuse : le journal ne doit jamais bloquer l'application).
pub fn line(msg: &str) {
    let Some(d) = DIR.get() else { return };
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(d.join(FILE)) {
        let _ = writeln!(f, "[{}] {}", stamp(now()), msg.trim_end());
    }
}

/// Erreur d'enregistrement : journalisee et gardee (meme apres un redemarrage) pour l'afficher a l'utilisateur.
pub fn error(msg: &str) {
    line(&format!("ERREUR {msg}"));
    let e = LastError { at: now(), msg: msg.to_string() };
    if let (Some(d), Ok(b)) = (DIR.get(), serde_json::to_vec(&e)) { let _ = crate::fsutil::write_atomic(&d.join(ERR_FILE), &b); }
    *last() = Some(e);
}
pub fn last_error() -> Option<LastError> { last().clone() }

/// Dernieres lignes du journal (au plus `max` octets), sans commencer au milieu d'une ligne.
pub fn tail(path: &Path, max: u64) -> String {
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len > max { let _ = f.seek(SeekFrom::Start(len - max)); }
    let mut b = Vec::new();
    let _ = f.read_to_end(&mut b);
    let s = String::from_utf8_lossy(&b).into_owned();
    if len > max { s.split_once('\n').map(|x| x.1.to_string()).unwrap_or(s) } else { s }
}

/// « 2026-12-29 09:13:05 UTC » sans dependance (algorithme civil_from_days).
pub fn stamp(secs: u64) -> String {
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates_lisibles() {
        assert_eq!(stamp(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(stamp(1_700_000_000), "2023-11-14 22:13:20 UTC");
        assert_eq!(stamp(951_782_400), "2000-02-29 00:00:00 UTC");   // annee bissextile
        assert_eq!(stamp(1_798_502_400), "2026-12-29 00:00:00 UTC");
    }
    #[test]
    fn queue_du_journal() {
        let p = std::env::temp_dir().join(format!("lolclip_tail_{}.log", std::process::id()));
        std::fs::write(&p, "ligne un\nligne deux\nligne trois\n").unwrap();
        assert_eq!(tail(&p, 1000), "ligne un\nligne deux\nligne trois\n");
        assert_eq!(tail(&p, 16), "ligne trois\n");
        assert_eq!(tail(Path::new("/n/existe/pas"), 10), "");
        let _ = std::fs::remove_file(&p);
    }
}
