//! Enregistrement PASSIF des touches de jeu (Q W E R D F, A, 1-7, clic droit) pendant une partie.
//!
//! - Aucune injection, aucun hook : simple lecture de l'etat des touches (GetAsyncKeyState), comme un overlay d'entrees.
//! - Rien n'est lu tant que League of Legends n'est pas la fenetre active : la frappe dans un autre logiciel n'est jamais vue.
//! - Seules les touches de la liste ci-dessous sont gardees (jamais de texte libre).
//! - Limite : impossible de savoir si une touche a reellement lance un sort (recharge, mana) ni si on tape dans le chat.
//!   L'editeur ecarte ensuite les appuis sans effet (recharge Data Dragon + rangs et hate releves dans `skill_log`) : voir `src/casts.ts`.
use std::{sync::{atomic::{AtomicBool, Ordering}, Arc}, thread::{self, JoinHandle}, time::{Duration, Instant}};
use crate::models::InputEv;

/// (code touche virtuel, nom) : lettres des sorts, D/F invocateur, A attaque-deplacement, 1-7 objets, clic droit.
const KEYS: &[(i32, &str)] = &[
    (0x51, "Q"), (0x57, "W"), (0x45, "E"), (0x52, "R"), (0x44, "D"), (0x46, "F"), (0x41, "A"),
    (0x31, "1"), (0x32, "2"), (0x33, "3"), (0x34, "4"), (0x35, "5"), (0x36, "6"), (0x37, "7"),
    (0x02, "RC"),
];

#[cfg(windows)]
mod sys {
    #[link(name = "user32")]
    extern "system" {
        pub fn GetAsyncKeyState(vkey: i32) -> i16;
        pub fn GetForegroundWindow() -> isize;
        pub fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
    }
}

#[cfg(windows)]
fn foreground_is(pid: u32) -> bool {
    unsafe {
        let h = sys::GetForegroundWindow();
        if h == 0 { return false; }
        let mut p: u32 = 0;
        sys::GetWindowThreadProcessId(h, &mut p as *mut u32);
        p == pid
    }
}
#[cfg(windows)]
fn is_down(vk: i32) -> bool { unsafe { (sys::GetAsyncKeyState(vk) as u16) & 0x8000 != 0 } }
#[cfg(not(windows))]
fn foreground_is(_: u32) -> bool { false }
#[cfg(not(windows))]
fn is_down(_: i32) -> bool { false }

pub struct InputLog { stop: Arc<AtomicBool>, th: Option<JoinHandle<Vec<InputEv>>> }

impl InputLog {
    /// `base` = instant de demarrage de l'enregistrement ; `pid` = processus du jeu.
    pub fn start(base: Instant, pid: u32) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let th = thread::spawn(move || {
            let mut prev = vec![false; KEYS.len()];
            let mut out: Vec<InputEv> = Vec::new();
            let mut last_rc = -1.0f64;
            while !flag.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(6));
                if !foreground_is(pid) { prev.iter_mut().for_each(|p| *p = false); continue; }
                let now = base.elapsed().as_secs_f64();
                for (i, (vk, name)) in KEYS.iter().enumerate() {
                    let down = is_down(*vk);
                    if down && !prev[i] {
                        // le clic droit est tres frequent : on espace les enregistrements
                        if *name != "RC" || now - last_rc >= 0.12 {
                            out.push(InputEv { t: now, k: (*name).to_string() });
                            if *name == "RC" { last_rc = now; }
                        }
                    }
                    prev[i] = down;
                }
            }
            out
        });
        Self { stop, th: Some(th) }
    }

    pub fn finish(mut self) -> Vec<InputEv> {
        self.stop.store(true, Ordering::Relaxed);
        self.th.take().map(|t| t.join().unwrap_or_default()).unwrap_or_default()
    }
}
