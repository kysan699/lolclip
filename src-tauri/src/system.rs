//! Cote administration du PC : demarrage avec Windows (cle « Run » de l'utilisateur, sans droits administrateur)
//! et informations de diagnostic (Reglages).
use std::process::Stdio;
use serde::Serialize;
use tauri::State;

use crate::{applog, recorder, storage, AppState};

const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_NAME: &str = "LoLClip";

/// `reg.exe` (present sur tous les Windows) ; None hors Windows.
async fn reg(args: &[&str]) -> Option<(bool, String)> {
    if !cfg!(windows) { return None; }
    let mut c = tokio::process::Command::new("reg");
    #[cfg(windows)]
    c.creation_flags(0x0800_0000); // sans fenetre
    let o = c.args(args).stdin(Stdio::null()).output().await.ok()?;
    Some((o.status.success(), String::from_utf8_lossy(&o.stdout).into_owned()))
}

/// Valeur renvoyee par `reg query` (« LoLClip    REG_SZ    "C:\...\lolclip.exe" --background »).
fn reg_value(out: &str) -> Option<&str> {
    out.lines().find_map(|l| l.split_once("REG_SZ").map(|(_, v)| v.trim()))
}

/// Comparaison limitee a l'ASCII : `reg` ecrit les accents du chemin dans la page de code de la console.
fn points_to(value: &str, exe: &str) -> bool {
    let f = |s: &str| s.chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).collect::<String>().to_ascii_lowercase();
    f(value).contains(&f(exe))
}

fn exe() -> Result<String, String> {
    std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string())
}

#[derive(Serialize, Default)]
pub struct Autostart { pub supported: bool, pub enabled: bool, pub other_copy: bool }

#[tauri::command]
pub async fn get_autostart() -> Result<Autostart, String> {
    let exe = exe()?;
    Ok(match reg(&["query", RUN_KEY, "/v", RUN_NAME]).await {
        None => Autostart::default(),
        Some((false, _)) => Autostart { supported: true, ..Default::default() },
        Some((true, out)) => {
            let here = reg_value(&out).is_some_and(|v| points_to(v, &exe));
            Autostart { supported: true, enabled: here, other_copy: !here }
        }
    })
}

#[tauri::command]
pub async fn set_autostart(on: bool) -> Result<(), String> {
    let cmd = format!("\"{}\" --background", exe()?);
    let r = if on { reg(&["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", &cmd, "/f"]).await }
            else { reg(&["delete", RUN_KEY, "/v", RUN_NAME, "/f"]).await };
    match r {
        None => Err("Disponible uniquement sous Windows".into()),
        Some((true, _)) => Ok(()),
        // supprimer une valeur absente echoue : rien a faire
        Some((false, _)) if !on && reg(&["query", RUN_KEY, "/v", RUN_NAME]).await.is_some_and(|q| !q.0) => Ok(()),
        Some(_) => Err("Windows a refusé la modification du démarrage automatique".into()),
    }
}

#[derive(Serialize)]
pub struct Diag {
    pub version: &'static str,
    pub ffmpeg: Option<String>,
    pub encoder: Option<String>,
    pub window_capture: Option<bool>,
    pub dir: String,
    pub free: Option<u64>,
    pub last_error: Option<applog::LastError>,
    pub log_path: String,
    pub log: String,
}

/// « ffmpeg version N-118000-g1234 » ; None : ffmpeg introuvable (aucun enregistrement ni export possible).
async fn ffmpeg_version() -> Option<String> {
    let o = recorder::ffmpeg_cmd().args(["-hide_banner", "-version"]).stdin(Stdio::null()).output().await.ok()?;
    if !o.status.success() { return None; }
    let first = String::from_utf8_lossy(&o.stdout).lines().next()?.to_string();
    Some(first.split(" Copyright").next().unwrap_or(&first).to_string())
}

#[tauri::command]
pub async fn get_diag(state: State<'_, AppState>) -> Result<Diag, String> {
    let (encoder, window_capture) = recorder::status();
    let log_path = state.dir.join(applog::FILE);
    Ok(Diag {
        version: env!("CARGO_PKG_VERSION"),
        ffmpeg: ffmpeg_version().await,
        encoder, window_capture,
        dir: state.dir.to_string_lossy().into_owned(),
        free: storage::free_space(&state.dir),
        last_error: applog::last_error(),
        log: applog::tail(&log_path, 8 * 1024),
        log_path: log_path.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lecture_de_reg_query() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    LoLClip    REG_SZ    \"C:\\Jeux\\LoL Clip\\lolclip.exe\" --background\r\n\r\n";
        let v = reg_value(out).unwrap();
        assert_eq!(v, "\"C:\\Jeux\\LoL Clip\\lolclip.exe\" --background");
        assert!(points_to(v, "c:\\jeux\\lol clip\\LOLCLIP.exe"));
        assert!(!points_to(v, "D:\\autre\\lolclip.exe"));
        assert!(points_to("\"C:\\Users\\Zo\u{FFFD}\\lolclip.exe\"", "C:\\Users\\Zoé\\lolclip.exe"));
        assert_eq!(reg_value("rien"), None);
    }
}
