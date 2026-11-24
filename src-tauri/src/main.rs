#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clip;
mod ffmpeg;
mod library;
mod lol;
mod models;
mod recorder;
mod tray;

use std::{path::PathBuf, sync::{atomic::AtomicBool, Arc, OnceLock}};
use tauri::{menu::CheckMenuItem, Manager, RunEvent, Wry};

pub struct AppState {
    pub auto: Arc<AtomicBool>,
    pub dir: PathBuf,
    pub auto_item: OnceLock<CheckMenuItem<Wry>>,
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| tray::open_window(app)))
        .invoke_handler(tauri::generate_handler![
            library::list_games, library::list_clips, library::get_auto, library::set_auto,
            clip::export_clip, clip::reveal
        ])
        .setup(|app| {
            let dir = app.path().video_dir()?.join("LoLClip");
            std::fs::create_dir_all(&dir)?;
            let auto = Arc::new(AtomicBool::new(true));
            app.manage(AppState { auto: auto.clone(), dir: dir.clone(), auto_item: OnceLock::new() });
            tray::init(app.handle())?;
            tauri::async_runtime::spawn(lol::session::supervisor(app.handle().clone(), auto, dir));
            // Double-clic = la fenetre s'ouvre. Pour demarrer cache avec Windows : lolclip.exe --background
            if !std::env::args().any(|a| a == "--background") { tray::open_window(app.handle()); }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erreur au demarrage");

    // Fermer la fenetre ne quitte pas l'app : l'interface est detruite, la RAM liberee.
    app.run(|_, ev| {
        if let RunEvent::ExitRequested { api, code, .. } = ev {
            if code.is_none() { api.prevent_exit(); }
        }
    });
}
