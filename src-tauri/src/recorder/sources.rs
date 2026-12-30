//! Ce qu'on peut enregistrer : applications qui jouent du son, fenetres visibles, ecrans. Lecture seule, rien n'est modifie sur le PC.
use serde::Serialize;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Serialize, Clone, Debug, PartialEq)] pub struct Screen { pub id: u64, pub idx: u32, pub name: String }
#[derive(Serialize, Clone, Debug, PartialEq)] pub struct Window { pub id: u64, pub title: String, pub exe: String }
/// `sound` : l'application joue du son en ce moment.
#[derive(Serialize, Clone, Debug, PartialEq)] pub struct App { pub exe: String, pub name: String, pub sound: bool }
#[derive(Serialize, Clone, Debug, Default)] pub struct Sources { pub screens: Vec<Screen>, pub windows: Vec<Window>, pub apps: Vec<App>, /** Capture d'une fenetre possible (ffmpeg recent). */ pub window_capture: bool }

/// Executables sans interet (services de Windows, nous-memes).
const HIDDEN: [&str; 9] = ["svchost.exe", "audiodg.exe", "lolclip.exe", "msedgewebview2.exe", "textinputhost.exe", "applicationframehost.exe", "systemsettings.exe", "shellexperiencehost.exe", "searchhost.exe"];

/// « MechaKeys.exe » -> « MechaKeys ».
pub fn pretty(exe: &str) -> String { let n = exe.len(); if n > 4 && exe.is_char_boundary(n - 4) && exe[n - 4..].eq_ignore_ascii_case(".exe") { exe[..n - 4].to_string() } else { exe.to_string() } }
/// Nom d'executable saisi ou enregistre : jamais un chemin.
pub fn valid_exe(s: &str) -> bool { !s.trim().is_empty() && s.chars().count() <= 100 && !s.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c)) }

/// Processus principal d'une application : celui dont le parent n'est pas la meme application (son son inclut ses enfants).
pub fn pid_of(exe: &str) -> Option<u32> {
    let mut s = System::new();
    s.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let same = |p: &sysinfo::Process| p.name().to_string_lossy().eq_ignore_ascii_case(exe);
    let all: Vec<_> = s.processes().values().filter(|p| same(p)).collect();
    all.iter().filter(|p| !p.parent().and_then(|x| s.process(x)).is_some_and(same)).chain(all.iter()).map(|p| p.pid().as_u32()).next()
}

/// Reunit les applications a partir de (executable, joue du son), sans doublon, celles qui sonnent d'abord.
fn merge(list: Vec<(String, bool)>) -> Vec<App> {
    let mut out: Vec<App> = Vec::new();
    for (exe, sound) in list {
        if !valid_exe(&exe) || HIDDEN.iter().any(|h| exe.eq_ignore_ascii_case(h)) { continue; }
        match out.iter_mut().find(|a| a.exe.eq_ignore_ascii_case(&exe)) { Some(a) => a.sound |= sound, None => out.push(App { name: pretty(&exe), exe, sound }) }
    }
    out.sort_by(|a, b| b.sound.cmp(&a.sound).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out
}

pub fn list(window_capture: bool) -> Sources {
    let mut s = System::new();
    s.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let exe = |pid: u32| s.process(sysinfo::Pid::from_u32(pid)).map(|p| p.name().to_string_lossy().into_owned());
    let windows: Vec<Window> = sys::windows().into_iter().filter_map(|(id, title, pid)| Some(Window { id, title, exe: exe(pid)? }))
        .filter(|w| !HIDDEN.iter().any(|h| w.exe.eq_ignore_ascii_case(h))).collect();
    let mut apps: Vec<(String, bool)> = sys::sessions().into_iter().filter_map(|(pid, on)| Some((exe(pid)?, on))).collect();
    apps.extend(windows.iter().map(|w| (w.exe.clone(), false)));
    let screens = sys::screens().into_iter().enumerate().map(|(i, (id, w, h, main))| Screen { id, idx: i as u32, name: format!("Écran {}{} · {w}×{h}", i + 1, if main { " (principal)" } else { "" }) }).collect();
    Sources { screens, windows, apps: merge(apps), window_capture }
}

#[cfg(windows)]
mod sys {
    use windows::{core::Interface, Win32::{
        Foundation::{BOOL, HWND, LPARAM, RECT, TRUE},
        Graphics::{Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED}, Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO}},
        Media::Audio::{eRender, AudioSessionStateActive, Endpoints::IAudioMeterInformation, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE},
        System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED},
        UI::WindowsAndMessaging::{EnumWindows, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW},
    }};

    /// Fenetres visibles avec un titre : (identifiant, titre, processus).
    pub fn windows() -> Vec<(u64, String, u32)> {
        unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
            let out = &mut *(l.0 as *mut Vec<(u64, String, u32)>);
            let (mut t, mut cloaked, mut pid) = ([0u16; 256], 0u32, 0u32);
            let n = GetWindowTextW(h, &mut t).max(0) as usize;
            let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4);
            let tool = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0;
            if IsWindowVisible(h).as_bool() && !IsIconic(h).as_bool() && n > 0 && cloaked == 0 && !tool {
                GetWindowThreadProcessId(h, Some(&mut pid));
                out.push((h.0 as usize as u64, String::from_utf16_lossy(&t[..n]), pid));
            }
            TRUE
        }
        let mut v = Vec::new();
        unsafe { let _ = EnumWindows(Some(each), LPARAM(&mut v as *mut _ as isize)); }
        v
    }
    /// Ecrans : (identifiant, largeur, hauteur, principal), le principal d'abord.
    pub fn screens() -> Vec<(u64, i32, i32, bool)> {
        unsafe extern "system" fn each(m: HMONITOR, _: HDC, _: *mut RECT, l: LPARAM) -> BOOL {
            let out = &mut *(l.0 as *mut Vec<(u64, i32, i32, bool)>);
            let mut i = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(m, &mut i).as_bool() { let r = i.rcMonitor; out.push((m.0 as usize as u64, r.right - r.left, r.bottom - r.top, i.dwFlags & 1 != 0)); }
            TRUE
        }
        let mut v: Vec<(u64, i32, i32, bool)> = Vec::new();
        unsafe { let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut v as *mut _ as isize)); }
        v.sort_by_key(|x| !x.3);
        v
    }
    /// Applications connues du melangeur de Windows : (processus, joue du son).
    pub fn sessions() -> Vec<(u32, bool)> {
        unsafe fn read() -> windows::core::Result<Vec<(u32, bool)>> {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let e: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let devs = e.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            let mut out = Vec::new();
            for d in 0..devs.GetCount()? {
                let Ok(m) = devs.Item(d).and_then(|x| x.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None)) else { continue };
                let Ok(list) = m.GetSessionEnumerator() else { continue };
                for i in 0..list.GetCount().unwrap_or(0) {
                    let Ok(c) = list.GetSession(i).and_then(|s| s.cast::<IAudioSessionControl2>()) else { continue };
                    let Ok(pid) = c.GetProcessId() else { continue };
                    let on = c.GetState().is_ok_and(|s| s == AudioSessionStateActive) && c.cast::<IAudioMeterInformation>().and_then(|m| m.GetPeakValue()).is_ok_and(|p| p > 0.0005);
                    if pid != 0 { out.push((pid, on)); }
                }
            }
            Ok(out)
        }
        // fil a part : l'initialisation COM ne doit pas changer celle du fil appelant
        std::thread::spawn(|| unsafe { read() }.unwrap_or_default()).join().unwrap_or_default()
    }
}
#[cfg(not(windows))]
mod sys {
    pub fn windows() -> Vec<(u64, String, u32)> { vec![(1, "Fenêtre de test".into(), std::process::id())] }
    pub fn screens() -> Vec<(u64, i32, i32, bool)> { vec![(1, 1920, 1080, true)] }
    pub fn sessions() -> Vec<(u32, bool)> { vec![(std::process::id(), true)] }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn applications_sans_doublon() {
        let a = merge([("Discord.exe", false), ("MechaKeys.exe", true), ("discord.exe", true), ("svchost.exe", true), ("chrome.exe", false), ("a/b.exe", true)].map(|(x, y)| (x.to_string(), y)).to_vec());
        assert_eq!(a.iter().map(|x| (x.name.as_str(), x.sound)).collect::<Vec<_>>(), [("Discord", true), ("MechaKeys", true), ("chrome", false)]);
        assert_eq!((pretty("a.EXE"), pretty("é"), pretty("outil")), ("a".into(), "é".into(), "outil".into()));
        assert!(!valid_exe("") && !valid_exe("..\\x.exe") && valid_exe("Mecha Key.exe"));
    }
    #[test]
    fn processus_retrouve_par_nom() {
        let me = std::env::current_exe().unwrap(); let n: String = me.file_name().unwrap().to_string_lossy().chars().take(if cfg!(windows) { 200 } else { 15 }).collect();
        assert!(pid_of(&n).is_some() && pid_of("introuvable-xyz.exe").is_none());
    }
}
