//! Enregistrement PASSIF des touches de jeu (Q W E R D F, A, 1-7, clic droit) pendant une partie.
//!
//! - Aucune injection, aucun hook : simple lecture de l'etat des touches (GetAsyncKeyState), comme un overlay d'entrees.
//! - Rien n'est lu tant que League of Legends n'est pas la fenetre active : la frappe dans un autre logiciel n'est jamais vue.
//! - Seules les touches de la liste ci-dessous sont gardees (jamais de texte libre).
//! - Chaque appui garde ses circonstances (`x`) : Ctrl enfonce (= montee de niveau du sort) et chat probablement ouvert (Entree).
//!   Rien n'est supprime ici : l'editeur decide (voir `src/casts.ts`), donc une erreur de detection reste rattrapable.
//! - Limite : impossible de savoir si une touche a reellement lance un sort (recharge, mana).
//!   L'editeur ecarte ensuite les appuis sans effet (etat du joueur, recharge Data Dragon, lecture des icones a l'ecran) : voir `src/casts.ts`.
use std::{sync::{atomic::{AtomicBool, Ordering}, Arc}, thread::{self, JoinHandle}, time::{Duration, Instant}};
use crate::models::{InputEv, INPUT_CHAT, INPUT_CTRL};

/// (code touche virtuel, nom) : lettres des sorts, D/F invocateur, A attaque-deplacement, 1-7 objets, clic droit.
const KEYS: &[(i32, &str)] = &[
    (0x51, "Q"), (0x57, "W"), (0x45, "E"), (0x52, "R"), (0x44, "D"), (0x46, "F"), (0x41, "A"),
    (0x31, "1"), (0x32, "2"), (0x33, "3"), (0x34, "4"), (0x35, "5"), (0x36, "6"), (0x37, "7"),
    (0x02, "RC"),
];

/// Touches de controle suivies sans etre enregistrees : Ctrl, Entree (ouvre / envoie le chat), Echap (ferme le chat).
const VK_CTRL: i32 = 0x11;
const VK_ENTER: i32 = 0x0D;
const VK_ESC: i32 = 0x1B;
/// Un chat ouvert sans Entree ni Echap est considere ferme apres ce delai (evite un blocage si la detection se desynchronise).
const CHAT_MAX: f64 = 20.0;

/// Chat ouvert ou non, deduit des touches Entree / Echap / clic droit : une machine a etats minuscule, testable sans Windows.
#[derive(Default, Debug)]
struct Chat { open: bool, since: f64 }
impl Chat {
    fn enter(&mut self, now: f64) { self.open = !self.open; self.since = now; }
    fn close(&mut self) { self.open = false; }
    fn is_open(&mut self, now: f64) -> bool {
        if self.open && now - self.since > CHAT_MAX { self.open = false; }
        self.open
    }
}
fn flags(ctrl: bool, chat: bool) -> u8 { (if ctrl { INPUT_CTRL } else { 0 }) | (if chat { INPUT_CHAT } else { 0 }) }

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
            let (mut last_rc, mut chat, mut enter_prev, mut esc_prev) = (-1.0f64, Chat::default(), false, false);
            while !flag.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(6));
                if !foreground_is(pid) { prev.iter_mut().for_each(|p| *p = false); enter_prev = false; esc_prev = false; chat.close(); continue; }
                let now = base.elapsed().as_secs_f64();
                let (enter, esc, ctrl) = (is_down(VK_ENTER), is_down(VK_ESC), is_down(VK_CTRL));
                if enter && !enter_prev { chat.enter(now); }
                if esc && !esc_prev { chat.close(); }
                enter_prev = enter; esc_prev = esc;
                for (i, (vk, name)) in KEYS.iter().enumerate() {
                    let down = is_down(*vk);
                    if down && !prev[i] {
                        if *name == "RC" { chat.close(); }   // cliquer dans le jeu ferme la zone de saisie
                        // le clic droit est tres frequent : on espace les enregistrements
                        if *name != "RC" || now - last_rc >= 0.12 {
                            out.push(InputEv { t: now, k: (*name).to_string(), x: flags(ctrl, chat.is_open(now)) });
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_s_ouvre_et_se_ferme_avec_entree() {
        let mut c = Chat::default();
        assert!(!c.is_open(0.0));
        c.enter(1.0);
        assert!(c.is_open(2.0));
        c.enter(5.0);          // 2e Entree : message envoye
        assert!(!c.is_open(5.1));
    }
    #[test]
    fn echap_et_clic_ferment_le_chat() {
        let mut c = Chat::default();
        c.enter(1.0); c.close();
        assert!(!c.is_open(1.5));
    }
    #[test]
    fn un_chat_oublie_se_referme_seul() {
        let mut c = Chat::default();
        c.enter(10.0);
        assert!(c.is_open(10.0 + CHAT_MAX - 0.5));
        assert!(!c.is_open(10.0 + CHAT_MAX + 0.5), "la detection ne doit jamais bloquer la capture indefiniment");
        c.enter(40.0);
        assert!(c.is_open(41.0), "une nouvelle Entree rouvre normalement");
    }
    #[test]
    fn circonstances_en_bits() {
        assert_eq!(flags(false, false), 0);
        assert_eq!(flags(true, false), INPUT_CTRL);
        assert_eq!(flags(false, true), INPUT_CHAT);
        assert_eq!(flags(true, true), INPUT_CTRL | INPUT_CHAT);
    }
    #[test]
    fn ancien_format_sans_x_se_relit_et_x_nul_n_est_pas_ecrit() {
        let e: InputEv = serde_json::from_str(r#"{"t":1.5,"k":"Q"}"#).unwrap();
        assert_eq!(e.x, 0);
        assert_eq!(serde_json::to_string(&e).unwrap(), r#"{"t":1.5,"k":"Q"}"#);
        let n = InputEv { t: 2.0, k: "E".into(), x: INPUT_CTRL };
        assert_eq!(serde_json::to_string(&n).unwrap(), r#"{"t":2.0,"k":"E","x":1}"#);
    }
}
