use std::{sync::atomic::Ordering, time::UNIX_EPOCH};
use tauri::State;
use crate::{models::{ClipInfo, GameMeta}, AppState};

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
    let mut v: Vec<ClipInfo> = std::fs::read_dir(state.dir.join("Clips")).into_iter().flatten().flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "mp4"))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            let created = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs();
            Some(ClipInfo {
                path: e.path().to_string_lossy().into_owned(),
                name: e.file_name().to_string_lossy().into_owned(),
                created, size: m.len(),
            })
        })
        .collect();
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
