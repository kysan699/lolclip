//! Enregistrement PASSIF des touches de jeu (sorts, invocateurs, attaque-deplacement, objets 1-7, clic droit) pendant une partie.
//!
//! - Les sorts sont lus par la POSITION des touches : sur un clavier AZERTY ce sont A Z E R, sur QWERTY Q W E R.
//!   Ils gardent les noms logiques Q W E R ; `keys` memorise les lettres reellement utilisees.
//! - L'attaque-deplacement (nom logique « A ») est la touche reglee par l'utilisateur (automatique : C en AZERTY, A sinon).
//! - Aucune injection, aucun hook : simple lecture de l'etat des touches (GetAsyncKeyState), comme un overlay d'entrees.
//! - Rien n'est lu tant que League of Legends n'est pas la fenetre active : la frappe dans un autre logiciel n'est jamais vue.
//! - Seules les touches de la liste ci-dessous sont gardees (jamais de texte libre).
//! - Chaque appui garde ses circonstances (`x`) : Ctrl enfonce (= montee de niveau du sort) et chat probablement ouvert (Entree).
//!   Rien n'est supprime ici : l'editeur decide (voir `src/casts.ts`), donc une erreur de detection reste rattrapable.
//! - Limite : impossible de savoir si une touche a reellement lance un sort (recharge, mana).
//!   L'editeur ecarte ensuite les appuis sans effet (etat du joueur, recharge Data Dragon, lecture des icones a l'ecran) : voir `src/casts.ts`.
use std::{collections::BTreeMap, sync::{atomic::{AtomicBool, Ordering}, Arc}, thread::{self, JoinHandle}, time::{Duration, Instant}};
use crate::models::{InputEv, INPUT_CHAT, INPUT_CTRL};

/// Codes physiques (« scan codes ») des sorts, invocateurs et objets.
const PHYSICAL: &[(u32, &str)] = &[
    (0x10, "Q"), (0x11, "W"), (0x12, "E"), (0x13, "R"), (0x20, "D"), (0x21, "F"),
    (0x02, "1"), (0x03, "2"), (0x04, "3"), (0x05, "4"), (0x06, "5"), (0x07, "6"), (0x08, "7"),
];
/// Code virtuel QWERTY de chaque position ci-dessus : secours si la disposition est illisible.
const QWERTY: &[u8] = b"QWERDF1234567";
const VK_RBUTTON: i32 = 0x02;

type Keys = Vec<(i32, &'static str)>;
/// Lettre du clavier pour chaque nom logique (affichee sur la frise).
pub type Labels = BTreeMap<String, String>;

/// Touches a surveiller (code virtuel, nom logique) et leur lettre, d'apres la disposition `vk_of(scan)` (0 = inconnue).
/// `attack` : touche d'attaque-deplacement choisie (vide = automatique : C en AZERTY, A sinon).
fn keymap(vk_of: impl Fn(u32) -> u32, attack: &str) -> (Keys, Labels) {
    let (mut keys, mut labels) = (Keys::new(), Labels::new());
    for (&(scan, name), &fallback) in PHYSICAL.iter().zip(QWERTY) {
        let vk = match vk_of(scan) { 0 => fallback as u32, v => v };
        keys.push((vk as i32, name));
        let label = char::from_u32(vk).filter(char::is_ascii_alphanumeric).map_or_else(|| name.to_string(), String::from);
        labels.insert(name.to_string(), label);
    }
    let auto = if vk_of(0x10) == b'A' as u32 { 'C' } else { 'A' };
    let a = attack.trim().chars().next().filter(char::is_ascii_alphanumeric).map_or(auto, |c| c.to_ascii_uppercase());
    if !keys.iter().any(|k| k.0 == a as i32) {   // un sort garde la priorite sur une touche en double
        keys.push((a as i32, "A"));
        labels.insert("A".to_string(), a.to_string());
    }
    keys.push((VK_RBUTTON, "RC"));
    (keys, labels)
}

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
        pub fn GetKeyboardLayout(thread: u32) -> isize;
        pub fn MapVirtualKeyExW(code: u32, map_type: u32, layout: isize) -> u32;
    }
}

/// Disposition du clavier du fil `thread` (0 = l'application) : code physique -> code virtuel.
#[cfg(windows)]
fn layout(thread: u32) -> impl Fn(u32) -> u32 {
    let hkl = unsafe { sys::GetKeyboardLayout(thread) };
    move |scan| unsafe { sys::MapVirtualKeyExW(scan, 1 /* MAPVK_VSC_TO_VK */, hkl) }
}
#[cfg(not(windows))]
fn layout(_: u32) -> impl Fn(u32) -> u32 { |_| 0 }
/// Fil de la fenetre active (celui du jeu quand on lit ses touches).
#[cfg(windows)]
fn foreground_thread() -> u32 { unsafe { sys::GetWindowThreadProcessId(sys::GetForegroundWindow(), std::ptr::null_mut()) } }
#[cfg(not(windows))]
fn foreground_thread() -> u32 { 0 }

/// Vrai si le clavier de ce PC est AZERTY (les parties enregistrees avant la lecture par position se corrigent a l'affichage).
#[tauri::command]
pub fn kb_azerty() -> bool { layout(0)(0x10) == b'A' as u32 }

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

pub struct InputLog { stop: Arc<AtomicBool>, th: Option<JoinHandle<(Vec<InputEv>, Option<Labels>)>> }

impl InputLog {
    /// `base` = instant de demarrage de l'enregistrement ; `pid` = processus du jeu ; `attack` = touche d'attaque-deplacement ("" = auto).
    pub fn start(base: Instant, pid: u32, attack: String) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let th = thread::spawn(move || {
            let mut map: Option<(Keys, Labels)> = None;   // connue a la premiere image ou le jeu est au premier plan
            let mut prev: Vec<bool> = Vec::new();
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
                let keys = &map.get_or_insert_with(|| keymap(layout(foreground_thread()), &attack)).0;
                prev.resize(keys.len(), false);
                for (i, (vk, name)) in keys.iter().enumerate() {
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
            (out, map.map(|m| m.1))
        });
        Self { stop, th: Some(th) }
    }

    pub fn finish(mut self) -> (Vec<InputEv>, Option<Labels>) {
        self.stop.store(true, Ordering::Relaxed);
        self.th.take().map(|t| t.join().unwrap_or_default()).unwrap_or_default()
    }
}

/// Une seule touche, lue seulement quand le jeu est au premier plan : chaque appui donne son heure (mode « Moments »).
pub struct KeyWatch { stop: Arc<AtomicBool>, rx: std::sync::mpsc::Receiver<f64> }
impl KeyWatch {
    pub fn start(base: Instant, pid: u32, vk: i32) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let (flag, (tx, rx)) = (stop.clone(), std::sync::mpsc::channel());
        thread::spawn(move || {
            let mut was = true;   // touche deja enfoncee au depart : ignoree
            while !flag.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(15));
                let on = foreground_is(pid) && is_down(vk);
                if on && !was && tx.send(base.elapsed().as_secs_f64()).is_err() { return; }
                was = on;
            }
        });
        Self { stop, rx }
    }
    pub fn presses(&self) -> Vec<f64> { self.rx.try_iter().collect() }
}
impl Drop for KeyWatch { fn drop(&mut self) { self.stop.store(true, Ordering::Relaxed); } }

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
    fn disposition_azerty_et_qwerty() {
        // AZERTY : les positions Q et W donnent A et Z ; attaque-deplacement automatique sur C
        let azerty = |sc| match sc { 0x10 => b'A' as u32, 0x11 => b'Z' as u32, 0x12 => b'E' as u32, 0x13 => b'R' as u32, _ => 0 };
        let (keys, labels) = keymap(azerty, "");
        assert!(keys.contains(&(0x41, "Q")) && keys.contains(&(0x5A, "W")) && keys.contains(&(0x43, "A")) && keys.contains(&(VK_RBUTTON, "RC")), "{keys:?}");
        assert_eq!((labels["Q"].as_str(), labels["W"].as_str(), labels["A"].as_str(), labels["1"].as_str()), ("A", "Z", "C", "1"));
        // QWERTY (disposition illisible = QWERTY) : A pour l'attaque-deplacement
        let (keys, labels) = keymap(|_| 0, "");
        assert!(keys.contains(&(0x51, "Q")) && keys.contains(&(0x57, "W")) && keys.contains(&(0x41, "A")));
        assert_eq!(labels["A"], "A");
        // touche choisie ; une touche deja prise par un sort est ignoree
        assert_eq!(keymap(azerty, " v ").1["A"], "V");
        assert!(!keymap(azerty, "e").0.iter().any(|k| k.1 == "A"));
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
