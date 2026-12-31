#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod applog;
mod capture;
mod clip;
mod ffmpeg;
mod fsutil;
mod highlight;
mod hud;
mod import;
mod library;
mod lol;
mod media;
mod models;
mod normalize;
mod prefs;
mod project;
mod recovery;
mod share;
mod recorder;
mod shorts;
mod sounds;
mod storage;
mod system;
mod tray;

use std::{path::PathBuf, sync::{atomic::AtomicBool, Arc, OnceLock, RwLock}};
use models::Settings;
use tauri::{menu::CheckMenuItem, Manager, RunEvent, Wry};

pub struct AppState {
    pub auto: Arc<AtomicBool>,
    pub dir: PathBuf,
    pub settings: Arc<RwLock<Settings>>,
    pub auto_item: OnceLock<CheckMenuItem<Wry>>,
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| tray::open_window(app)))
        .invoke_handler(tauri::generate_handler![
            library::list_games, library::get_game, library::list_clips, library::get_auto, library::set_auto,
            library::delete_game, library::delete_clip, library::rename_game, library::rename_clip, library::delete_media, shorts::render_vertical, shorts::cancel_export, shorts::export_slots, shorts::export_busy, shorts::detect_peaks, project::draft_save, project::draft_clear, project::draft_list, project::draft_load, project::snap_save, project::snap_list, project::snap_load, project::snap_delete, project::snap_all, prefs::get_prefs, prefs::set_prefs, prefs::reset_prefs, share::share_prepare, share::share_cancel, library::get_settings, library::set_settings, library::get_status,
            clip::export_clip, clip::export_clips, clip::clip_cancel, clip::reveal, clip::waveform, library::clip_meta, hud::hud_read, hud::hud_cancel, highlight::hl_state, highlight::hl_pending, highlight::hl_decide, highlight::hl_take_montages, highlight::hl_simulate, highlight::hl_sim_stop,
            capture::cap_sources, capture::cap_state, capture::cap_monitor, capture::cap_start, capture::cap_pause, capture::cap_resume, capture::cap_stop, capture::cap_list, capture::cap_delete, capture::cap_send,
            sounds::sound_import, sounds::sound_read, sounds::sound_delete, import::import_video, import::import_cancel, normalize::mp4_state, normalize::mp4_cancel, normalize::mp4_retry, normalize::mp4_ensure, normalize::play_error, normalize::clear_originals, media::media_info, media::silences, media::signals, media::music_beats, media::render_exists, lol::input::kb_azerty,
            library::set_favorite, lol::session::rec_state, storage::storage_info, storage::cleanup_preview, storage::cleanup_now, storage::clear_shares,
            storage::backup_save, storage::backup_read, storage::backup_age, system::get_autostart, system::set_autostart, system::get_diag
        ])
        .setup(|app| {
            let dir = app.path().video_dir()?.join("LoLClip");
            std::fs::create_dir_all(&dir)?;
            applog::init(&dir);
            applog::line(&format!("LoL Clip {} démarré", env!("CARGO_PKG_VERSION")));
            let loaded: Settings = std::fs::read(dir.join("settings.cfg")).ok()
                .and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            let auto = Arc::new(AtomicBool::new(loaded.auto));
            let settings = Arc::new(RwLock::new(loaded));
            app.manage(AppState { auto: auto.clone(), dir: dir.clone(), settings: settings.clone(), auto_item: OnceLock::new() });
            tray::init(app.handle())?;
            highlight::clean(&dir);
            tauri::async_runtime::spawn(capture::recover(dir.clone()));
            tauri::async_runtime::spawn(normalize::watch(app.handle().clone(), dir.clone()));
            tauri::async_runtime::spawn(lol::session::supervisor(app.handle().clone(), auto, settings, dir));
            // Double-clic = la fenetre s'ouvre. Pour demarrer cache avec Windows : lolclip.exe --background
            if !std::env::args().any(|a| a == "--background") { tray::open_window(app.handle()); }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erreur au demarrage");

    // Fermer la fenetre ne quitte pas l'app : l'interface est detruite, la RAM liberee.
    // Exception : des exports attendent leur tour. Elle est alors seulement cachee, et « Ouvrir » la remontre telle quelle.
    app.run(|app, ev| {
        if let RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } = &ev {
            if shorts::keep_window() { if let Some(w) = app.get_webview_window(label) { if w.hide().is_ok() { api.prevent_close(); } } }
        }
        if let RunEvent::ExitRequested { api, code, .. } = ev {
            if code.is_none() { api.prevent_exit(); }
        }
    });
}
