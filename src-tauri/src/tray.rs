use std::{sync::atomic::Ordering, time::Duration};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};
use crate::AppState;

const ID: &str = "main";

pub fn init(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Ouvrir", true, None::<&str>)?;
    let on = app.state::<AppState>().auto.load(Ordering::Relaxed);
    let auto = CheckMenuItem::with_id(app, "auto", "Enregistrement auto", true, on, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quitter", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &auto, &sep, &quit])?;
    let _ = app.state::<AppState>().auto_item.set(auto.clone());

    let mut tray = TrayIconBuilder::with_id(ID);
    if let Some(icon) = app.default_window_icon().cloned() { tray = tray.icon(icon); }   // sans icone : l'app demarre quand meme
    tray
        .tooltip("LoL Clip")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, ev| match ev.id().as_ref() {
            "open" => open_window(app),
            "auto" => crate::library::apply_auto(app, auto.is_checked().unwrap_or(true)),
            "quit" => shutdown(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                open_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// Quitter pendant une partie : l'enregistrement est d'abord finalise (video et fiche), puis l'application s'arrete.
fn shutdown(app: &AppHandle) {
    crate::lol::session::request_stop();
    if let Some(w) = app.get_webview_window("main") { let _ = w.hide(); }
    set_tooltip(app, "LoL Clip · fermeture…");
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        crate::capture::finish(Duration::from_secs(25)).await;
        crate::lol::session::wait_idle(Duration::from_secs(25)).await;
        app.exit(0);
    });
}

pub fn set_tooltip(app: &AppHandle, text: &str) {
    if let Some(t) = app.tray_by_id(ID) { let _ = t.set_tooltip(Some(text)); }
}

pub fn open_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();   // cachee pendant des exports
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("LoL Clip")
        .inner_size(1180.0, 740.0)
        .min_inner_size(900.0, 560.0)
        .theme(Some(tauri::Theme::Dark))
        .center()
        .build();
}
