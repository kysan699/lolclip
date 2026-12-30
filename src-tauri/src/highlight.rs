//! Mode « Moments seulement » : rien n'est garde de la partie, sauf les secondes autour des moments choisis.
//!
//! Cycle d'un clip : declencheur -> fenetre (`Planner`) -> MP4 dans `pending\<partie>\` -> fin de partie -> `Clips\` (gardé) ou efface.
//! Resultat inconnu (jeu quitte, plantage) : le clip reste en attente et l'utilisateur decide. Rien n'est jamais efface sans resultat connu.
//! Les evenements arrivent par `Signal`, quelle que soit leur source (API du jeu, touche, simulation) : en ajouter une ne touche pas au reste.
use std::{path::{Path, PathBuf}, sync::{atomic::{AtomicBool, Ordering}, Mutex, MutexGuard}, time::{Duration, Instant}};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use crate::{applog, clip::clip_meta_for, fsutil::{blocking, clean_stem, io_msg, unique_path, write_atomic}, lol::client::same_player, models::{EventKind, GameEvent, GameMeta, Highlight, PlayerInfo, Settings}, recorder::{ring::Ring, Recorder, RecorderConfig}, AppState};

pub const FOLDER: &str = "pending";
/// Un clip ne depasse jamais cette duree (s) : au-dela, un nouveau commence.
const MAX_CLIP: f64 = 150.0;
/// Taille maximale du tampon, quoi qu'il arrive.
const MAX_BUFFER: u64 = 1024 * 1024 * 1024;
/// Marge gardee en plus du pre-roll : les evenements arrivent avec un peu de retard.
const MARGIN: f64 = 8.0;

/* ---------- declencheurs ---------- */
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Source { /** API locale du jeu (127.0.0.1:2999). */ Api, /** Touche choisie, lue seulement quand LoL est au premier plan. */ Key }
/// POUR AJOUTER UN DECLENCHEUR : une ligne ici, sa detection dans `signals`, son libelle dans `src/highlights.ts`.
pub const TRIGGERS: [(&str, Source); 9] = [("kill", Source::Api), ("multikill", Source::Api), ("death", Source::Api), ("assist", Source::Api), ("objective", Source::Api), ("tower", Source::Api), ("ace", Source::Api), ("clutch", Source::Api), ("manual", Source::Key)];
/// Kill avec moins de cette part de vie : « clutch ».
const CLUTCH_HP: f64 = 0.2;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct HlSettings {
    /// Faux : la partie entiere est enregistree, comme avant.
    pub on: bool,
    /// Secondes gardees avant et apres le moment, puis delai pendant lequel deux moments font un seul clip.
    pub pre: u32, pub post: u32, pub cooldown: u32,
    pub triggers: Vec<String>,
    /// both | win | lose
    pub outcome: String,
    /// Prepare un montage avec le preset choisi pour chaque clip garde.
    pub auto_montage: bool,
    /// Touche manuelle : F1 a F12, une lettre ou un chiffre. Vide = aucune.
    pub key: String,
}
impl Default for HlSettings {
    fn default() -> Self { Self { on: false, pre: 30, post: 5, cooldown: 15, triggers: ["kill", "multikill", "ace", "clutch", "manual"].map(String::from).to_vec(), outcome: "both".into(), auto_montage: false, key: "F9".into() } }
}
/// Code virtuel Windows d'une touche acceptee.
pub fn key_code(k: &str) -> Option<i32> {
    let k = k.trim().to_ascii_uppercase();
    if let Some(n) = k.strip_prefix('F').and_then(|n| n.parse::<i32>().ok()) { return (1..=12).contains(&n).then_some(0x6F + n); }
    let mut c = k.chars();
    match (c.next(), c.next()) { (Some(x), None) if x.is_ascii_alphanumeric() => Some(x as i32), _ => None }
}
impl HlSettings {
    pub fn sanitize(mut self) -> Self {
        self.pre = self.pre.clamp(5, 120); self.post = self.post.min(60); self.cooldown = self.cooldown.min(120);
        self.triggers = TRIGGERS.iter().map(|t| t.0.to_string()).filter(|t| self.triggers.contains(t)).collect();
        if !matches!(self.outcome.as_str(), "win" | "lose") { self.outcome = "both".into(); }
        self.key = if key_code(&self.key).is_some() { self.key.trim().to_ascii_uppercase() } else { String::new() };
        self
    }
    fn wants(&self, k: &str) -> bool { self.triggers.iter().any(|t| t == k) }
}

/// Un moment, d'ou qu'il vienne. `t` : temps de la video.
#[derive(Clone, Debug, PartialEq)] pub struct Signal { pub kind: &'static str, pub t: f64 }

/// Declencheurs contenus dans un evenement brut de l'API. `hp` : vie du joueur (0 a 1).
pub fn signals(ev: &Value, known: Option<&GameEvent>, players: &[PlayerInfo], team: Option<&str>, hp: f64, offset: f64) -> Vec<Signal> {
    let Some(t) = ev["EventTime"].as_f64().map(|t| t - offset).filter(|t| *t >= 0.0) else { return Vec::new() };
    let name = ev["EventName"].as_str().unwrap_or("");
    // equipe de l'auteur : un joueur, ou un sbire (« Minion_T100… » : equipe bleue)
    let ours = |k: &str| { let n = ev[k].as_str().unwrap_or(""); let by = players.iter().find(|p| same_player(&p.name, n)).map(|p| p.team.as_str()).or(if n.contains("T100") { Some("ORDER") } else if n.contains("T200") { Some("CHAOS") } else { None }); team.is_some() && by == team };
    let k: &[&'static str] = match (name, known.map(|e| e.kind)) {
        ("ChampionKill", Some(EventKind::Kill)) => if hp > 0.0 && hp < CLUTCH_HP { &["kill", "clutch"] } else { &["kill"] },
        ("ChampionKill", Some(EventKind::Death)) => &["death"],
        ("ChampionKill", Some(EventKind::Assist)) => &["assist"],
        ("Multikill", Some(_)) => &["multikill"],
        ("DragonKill" | "BaronKill" | "HeraldKill" | "HordeKill" | "AtakhanKill", _) if known.is_some_and(|x| x.mine) || ours("KillerName") => &["objective"],
        ("TurretKilled" | "InhibKilled", _) if known.is_some_and(|x| x.mine) || ours("KillerName") => &["tower"],
        ("Ace", _) if team.is_some() && ev["AcingTeam"].as_str() == team => &["ace"],
        _ => &[],
    };
    k.iter().map(|kind| Signal { kind, t }).collect()
}

/* ---------- fenetres ---------- */
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)] pub struct Tag { pub kind: String, /** Temps dans la partie filmee (s). */ pub t: f64 }
#[derive(Clone, Debug, PartialEq)] pub struct Window { pub start: f64, pub end: f64, pub tags: Vec<Tag> }
/// Transforme des moments en fenetres a garder. Aucun acces au disque ni a l'horloge.
pub struct Planner { pre: f64, post: f64, wait: f64, open: Option<Window>, floor: f64, done: Vec<Window> }
impl Planner {
    pub fn new(s: &HlSettings) -> Self { let (pre, post) = (f64::from(s.pre), f64::from(s.post)); Self { pre, post, wait: f64::from(s.cooldown).max(post), open: None, floor: 0.0, done: Vec::new() } }
    /// Dernier moment de la fenetre ouverte.
    fn last(w: &Window) -> f64 { w.tags.iter().map(|t| t.t).fold(0.0, f64::max) }
    pub fn signal(&mut self, s: &Signal) {
        if !s.t.is_finite() || s.t < 0.0 { return; }
        let (tag, end) = (Tag { kind: s.kind.into(), t: s.t }, s.t + self.post);
        if let Some(w) = &mut self.open {
            if s.t <= Self::last(w) + self.wait && end - w.start <= MAX_CLIP {
                if !w.tags.iter().any(|x| x.kind == tag.kind && (x.t - tag.t).abs() < 0.3) { w.tags.push(tag); }
                w.start = w.start.min((s.t - self.pre).max(self.floor)); w.end = w.end.max(end);
                return;
            }
            self.close();
        }
        // ce qui est deja dans le clip precedent n'est pas garde deux fois
        self.open = Some(Window { start: (s.t - self.pre).max(self.floor).min(s.t), end, tags: vec![tag] });
    }
    fn close(&mut self) { if let Some(w) = self.open.take() { self.floor = w.end; self.done.push(w); } }
    /// Fenetres terminees a l'instant `now` : plus aucun moment ne peut les prolonger et leur derniere image est filmee.
    pub fn due(&mut self, now: f64) -> Vec<Window> { if self.open.as_ref().is_some_and(|w| now > Self::last(w) + self.wait) { self.close(); } std::mem::take(&mut self.done) }
    /// Fin de l'enregistrement : tout est ferme, borne a ce qui a ete filme.
    pub fn finish(&mut self, now: f64) -> Vec<Window> { self.close(); let mut v = std::mem::take(&mut self.done); for w in &mut v { w.end = w.end.min(now); } v.retain(|w| w.end - w.start >= 0.5); v }
    /// Premier instant encore utile du tampon.
    pub fn keep_from(&self, now: f64) -> f64 { let live = now - self.pre - MARGIN; self.open.iter().chain(&self.done).map(|w| w.start - 1.0).fold(live, f64::min) }
}

/// Sort d'un clip une fois la partie finie. Resultat inconnu : en attente, jamais efface.
#[derive(Debug, PartialEq, Clone, Copy)] pub enum Fate { Keep, Discard, Ask }
pub fn fate(outcome: &str, result: Option<&str>) -> Fate {
    match (outcome, result) { ("both", _) => Fate::Keep, ("win", Some("Win")) | ("lose", Some("Lose")) => Fate::Keep, (_, Some("Win" | "Lose")) => Fate::Discard, _ => Fate::Ask }
}

/* ---------- clips en attente ---------- */
/// Fiche `<n>.json` a cote de `<n>.mp4` dans `pending\<partie>\`.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Pending { pub start: f64, pub len: f64, pub tags: Vec<Tag>, pub meta: GameMeta }
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PendingInfo { /** « game_12/0001 ». */ pub id: String, pub path: String, pub champion: String, pub started_at: u64, pub len: f64, pub tags: Vec<Tag>, pub size: u64 }

fn label(kind: &str, n: usize) -> String {
    match kind { "kill" if n > 1 => format!("{n} kills"), "kill" => "Kill".into(), "multikill" => "Multikill".into(), "death" => "Mort".into(), "assist" => "Assist".into(), "objective" => "Objectif".into(), "tower" => "Tour".into(), "ace" => "Ace".into(), "clutch" => "Clutch".into(), _ => "Moment".into() }
}
/// « Sylas - Multikill - 16m43 » : le moment le plus marquant, a son heure de jeu.
fn title(champion: &str, tags: &[Tag], game_time: f64) -> String {
    let best = ["ace", "multikill", "clutch", "kill", "objective", "tower", "assist", "manual", "death"].iter().find(|k| tags.iter().any(|t| t.kind == **k)).copied().unwrap_or("manual");
    let s = game_time.max(0.0) as u64;
    format!("{} - {} - {}m{:02}", if champion.is_empty() { "Partie" } else { champion }, label(best, tags.iter().filter(|t| t.kind == best).count()), s / 60, s % 60)
}
/// Range un clip en attente dans `Clips\` avec sa fiche. La video n'est deplacee qu'une fois la fiche prete.
fn promote(dir: &Path, json: &Path, result: Option<&str>) -> Result<PathBuf, String> {
    let p: Pending = serde_json::from_slice(&std::fs::read(json).map_err(|e| io_msg(&e))?).map_err(|e| format!("Fiche illisible : {e}"))?;
    let out_dir = dir.join("Clips");
    std::fs::create_dir_all(&out_dir).map_err(|e| io_msg(&e))?;
    let t = p.tags.first().map_or(p.start, |t| t.t);
    let offset = p.meta.events.first().map_or(0.0, |e| e.game_time - e.video_time);   // temps du clip -> temps de jeu
    let name = title(&p.meta.champion, &p.tags, if p.meta.events.is_empty() { t } else { t - p.start + offset });
    let out = unique_path(&out_dir, &clean_stem(&name, 80).unwrap_or_else(|| "Moment".into()), "mp4");
    let mut m = p.meta;
    m.id = out.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    m.video = out.to_string_lossy().into_owned();
    if let Some(r) = result { m.result = Some(r.into()); }
    m.highlight = Some(Highlight { tags: p.tags.iter().map(|t| Tag { kind: t.kind.clone(), t: ((t.t - p.start).max(0.0) * 1000.0).round() / 1000.0 }).collect(), result: m.result.clone(), len: p.len });
    let side = out.with_extension("json");
    write_atomic(&side, &serde_json::to_vec(&m).map_err(|e| e.to_string())?).map_err(|e| io_msg(&e))?;
    if let Err(e) = std::fs::rename(json.with_extension("mp4"), &out) { let _ = std::fs::remove_file(&side); return Err(io_msg(&e)); }
    let _ = std::fs::remove_file(json);
    Ok(out)
}
fn discard(json: &Path) -> bool { let v = std::fs::remove_file(json.with_extension("mp4")).is_ok(); if v { let _ = std::fs::remove_file(json); } v }
/// Fiches d'un dossier de partie, dans l'ordre.
fn sheets(game: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(game).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json") && p.with_extension("mp4").is_file()).collect();
    v.sort(); v
}
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Settled { pub kept: Vec<String>, pub discarded: usize, pub waiting: usize, pub result: Option<String>, pub simulated: bool }
/// Fin de partie : applique le filtre a tous les clips d'un dossier.
pub fn settle(dir: &Path, game: &Path, outcome: &str, result: Option<&str>) -> Settled {
    let mut s = Settled { result: result.map(String::from), ..Default::default() };
    for j in sheets(game) {
        match fate(outcome, result) {
            Fate::Keep => match promote(dir, &j, result) { Ok(p) => s.kept.push(p.to_string_lossy().into_owned()), Err(e) => { applog::error(&format!("clip en attente non range : {e}")); s.waiting += 1; } },
            Fate::Discard => if discard(&j) { s.discarded += 1 } else { s.waiting += 1 },
            Fate::Ask => s.waiting += 1,
        }
    }
    let _ = std::fs::remove_dir(game);   // seulement s'il est vide
    s
}
fn pending(dir: &Path) -> Vec<PendingInfo> {
    let live = guard().game.clone();
    let mut v = Vec::new();
    for g in std::fs::read_dir(dir.join(FOLDER)).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
        let id = g.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if live.as_deref() == Some(id.as_str()) { continue; }   // partie en cours : pas encore a trier
        for j in sheets(&g) {
            let Some(p) = std::fs::read(&j).ok().and_then(|b| serde_json::from_slice::<Pending>(&b).ok()) else { continue };
            let mp4 = j.with_extension("mp4");
            v.push(PendingInfo { id: format!("{id}/{}", j.file_stem().unwrap_or_default().to_string_lossy()), size: std::fs::metadata(&mp4).map_or(0, |m| m.len()), path: mp4.to_string_lossy().into_owned(), champion: p.meta.champion, started_at: p.meta.started_at, len: p.len, tags: p.tags });
        }
    }
    v.sort_by(|a, b| b.started_at.cmp(&a.started_at).then_with(|| a.id.cmp(&b.id)));
    v
}
fn sheet_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    let ok = |s: &str| !s.is_empty() && s.len() < 60 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    match id.split_once('/') { Some((g, n)) if ok(g) && ok(n) => Ok(dir.join(FOLDER).join(g).join(format!("{n}.json"))), _ => Err("Clip inconnu".into()) }
}

/* ---------- etat affiche ---------- */
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Phase { #[default] Idle, /** Tampon actif. */ Buffering, /** Fin de partie : derniers clips et tri. */ Settling }
#[derive(Serialize, Clone, Debug, Default)]
pub struct HlState { pub phase: Phase, pub game: Option<String>, /** Secondes disponibles dans le tampon, et sa taille. */ pub buffer: f64, pub bytes: u64, /** Clips deja mis de cote dans cette partie. */ pub saved: usize, /** L'API du jeu repond (null : pas de partie). */ pub api: Option<bool>, pub key: Option<bool>, pub simulated: bool, pub error: Option<String> }
static STATE: Mutex<Option<HlState>> = Mutex::new(None);
fn guard() -> MutexGuard<'static, HlState2> { LIVE.lock().unwrap_or_else(|e| e.into_inner()) }
/// Partie en cours d'enregistrement (son dossier d'attente n'est pas presente a l'utilisateur).
struct HlState2 { game: Option<String> }
static LIVE: Mutex<HlState2> = Mutex::new(HlState2 { game: None });
fn set(app: &AppHandle, f: impl FnOnce(&mut HlState)) {
    let s = { let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner()); let s = g.get_or_insert_with(Default::default); f(s); s.clone() };
    guard().game = s.game.clone();
    let _ = app.emit("hl-state", s);
}

/* ---------- moteur (partie reelle ou simulee) ---------- */
pub struct Engine { app: AppHandle, dir: PathBuf, id: String, conf: HlSettings, plan: Planner, ring: Ring, count: usize, clips: Vec<PathBuf> }
impl Engine {
    pub fn new(app: &AppHandle, dir: &Path, id: &str, conf: HlSettings, simulated: bool) -> Result<Self, String> {
        let ring = Ring::new(&dir.join(FOLDER).join(format!("tampon_{id}"))).map_err(|e| io_msg(&e))?;
        std::fs::create_dir_all(dir.join(FOLDER).join(id)).map_err(|e| io_msg(&e))?;
        let key = key_code(&conf.key).is_some() && conf.wants("manual");
        set(app, |s| *s = HlState { phase: Phase::Buffering, game: Some(id.into()), api: Some(true), key: Some(key), simulated, ..Default::default() });
        Ok(Self { app: app.clone(), dir: dir.into(), id: id.into(), plan: Planner::new(&conf), conf, ring, count: 0, clips: Vec::new() })
    }
    pub fn output(&self) -> PathBuf { self.ring.pattern() }
    pub fn key(&self) -> Option<i32> { if self.conf.wants("manual") { key_code(&self.conf.key) } else { None } }
    pub fn signal(&mut self, s: &Signal) { if self.conf.wants(s.kind) { self.plan.signal(s); } }
    /// Une fois par seconde environ. `base` : ce qu'on sait deja de la partie.
    pub async fn tick(&mut self, now: f64, api: bool, base: &GameMeta) {
        for w in self.plan.due(now) { self.save(w, base).await; }
        let bytes = self.ring.trim(self.plan.keep_from(now), MAX_BUFFER);
        let (buffer, saved) = (self.ring.span().map_or(0.0, |s| (s.1 - s.0).max(0.0)), self.count);
        set(&self.app, |s| { s.buffer = buffer; s.bytes = bytes; s.saved = saved; s.api = Some(api); });
    }
    async fn save(&mut self, w: Window, base: &GameMeta) {
        let out = self.dir.join(FOLDER).join(&self.id).join(format!("{:04}.mp4", self.count + 1));
        // la fin de la fenetre peut etre dans le morceau en cours d'ecriture : attendre qu'il soit termine
        let t = Instant::now();
        while self.ring.span().is_some_and(|s| s.1 < w.end) && t.elapsed() < Duration::from_secs(5) { tokio::time::sleep(Duration::from_millis(200)).await; }
        match self.ring.save(w.start, w.end, &out).await {
            Ok(s) => {
                let Some(meta) = clip_meta_for(base, &out, s.start, s.len) else { return };
                let p = Pending { start: s.start, len: s.len, tags: w.tags.clone(), meta };
                if let Err(e) = serde_json::to_vec(&p).map_err(|e| e.to_string()).and_then(|b| write_atomic(&out.with_extension("json"), &b).map_err(|e| io_msg(&e))) { applog::error(&e); return; }
                self.count += 1; self.clips.push(out.with_extension("json"));
                applog::line(&format!("moment mis de côté : {} ({:.0} s)", w.tags.iter().map(|t| t.kind.as_str()).collect::<Vec<_>>().join(", "), s.len));
                let n = self.count; set(&self.app, |x| x.saved = n);
                let _ = self.app.emit("hl-clip", serde_json::json!({ "tags": w.tags, "len": s.len, "saved": n }));
            }
            Err(e) => { let m = format!("Moment non enregistré : {e}"); applog::error(&m); set(&self.app, |s| s.error = Some(m)); }
        }
    }
    /// Enregistreur arrete : derniers clips, fiches completes, puis tri selon le resultat.
    pub async fn finish(mut self, now: f64, base: &GameMeta, simulated: bool) -> Settled {
        set(&self.app, |s| s.phase = Phase::Settling);
        for w in self.plan.finish(now) { self.save(w, base).await; }
        for j in &self.clips {   // les touches ne sont connues qu'a la fin de la partie
            let Some(mut p) = std::fs::read(j).ok().and_then(|b| serde_json::from_slice::<Pending>(&b).ok()) else { continue };
            if let Some(m) = clip_meta_for(base, &j.with_extension("mp4"), p.start, p.len) { p.meta = m; if let Ok(b) = serde_json::to_vec(&p) { let _ = write_atomic(j, &b); } }
        }
        let (dir, game, outcome, result) = (self.dir.clone(), self.dir.join(FOLDER).join(&self.id), self.conf.outcome.clone(), base.result.clone());
        let mut s = blocking(move || Ok(settle(&dir, &game, &outcome, result.as_deref()))).await.unwrap_or_default();
        s.simulated = simulated;
        applog::line(&format!("moments : {} gardés, {} effacés, {} en attente (résultat : {})", s.kept.len(), s.discarded, s.waiting, s.result.as_deref().unwrap_or("inconnu")));
        if self.conf.auto_montage && !s.kept.is_empty() { queue(&self.dir, |q| q.extend(s.kept.iter().cloned())); }
        set(&self.app, |x| *x = HlState { error: x.error.take(), saved: s.kept.len(), ..Default::default() });
        let _ = self.app.emit("hl-done", s.clone());
        s
    }
}
/// Abandon (l'enregistreur n'a pas demarre) : l'affichage ne reste pas sur « tampon actif ».
impl Drop for Engine {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(self.dir.join(FOLDER).join(&self.id));   // seulement s'il est vide
        if hl_state().phase != Phase::Idle { set(&self.app, |s| *s = HlState { error: s.error.take(), ..Default::default() }); }
    }
}
/// Au demarrage : un tampon laisse par un plantage est efface ; les clips deja mis de cote restent en attente.
pub fn clean(dir: &Path) {
    for e in std::fs::read_dir(dir.join(FOLDER)).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with("tampon_") { let _ = std::fs::remove_dir_all(e.path()); } else if e.path().is_dir() { let _ = std::fs::remove_dir(e.path()); }
    }
}

/* ---------- montages a preparer (la fenetre peut etre fermee a la fin de la partie) ---------- */
fn queue<T>(dir: &Path, f: impl FnOnce(&mut Vec<String>) -> T) -> T {
    let p = dir.join(FOLDER).join("montages.json");
    let mut q: Vec<String> = std::fs::read(&p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let old = q.clone(); let r = f(&mut q);
    if q != old { if q.is_empty() { let _ = std::fs::remove_file(&p); } else if let Ok(b) = serde_json::to_vec(&q) { let _ = write_atomic(&p, &b); } }
    r
}

/* ---------- simulation ---------- */
static SIM: AtomicBool = AtomicBool::new(false);
static SIM_STOP: AtomicBool = AtomicBool::new(false);
pub fn simulating() -> bool { SIM.load(Ordering::SeqCst) }
/// Moments d'essai : (seconde, evenement). Deux kills rapproches (un seul clip), une tour, une mort, puis la fin.
const SCRIPT: [(f64, &str); 5] = [(12.0, "kill"), (18.0, "kill"), (18.3, "multikill"), (40.0, "tower"), (62.0, "death")];
const SIM_LEN: f64 = 72.0;
/// Fausse partie sur l'ecran : meme tampon, memes regles, memes fichiers qu'une vraie. Refusee pendant un enregistrement.
#[tauri::command]
pub async fn hl_simulate(app: AppHandle, state: State<'_, AppState>, result: Option<String>) -> Result<(), String> {
    if crate::lol::session::busy() || SIM.swap(true, Ordering::SeqCst) { return Err("Un enregistrement est déjà en cours".into()); }
    SIM_STOP.store(false, Ordering::SeqCst);
    let (dir, s) = (state.dir.clone(), Settings::snapshot(&state.settings));
    tauri::async_runtime::spawn(async move {
        if let Err(e) = simulate(&app, &dir, s, result.filter(|r| r == "Win" || r == "Lose")).await { applog::error(&e); set(&app, |x| *x = HlState { error: Some(e.clone()), ..Default::default() }); let _ = app.emit("hl-done", Settled { simulated: true, ..Default::default() }); }
        SIM.store(false, Ordering::SeqCst);
    });
    Ok(())
}
/// Arrete la simulation comme une fin de partie sans resultat.
#[tauri::command]
pub fn hl_sim_stop() { SIM_STOP.store(true, Ordering::SeqCst); }
async fn simulate(app: &AppHandle, dir: &Path, s: Settings, result: Option<String>) -> Result<(), String> {
    let at = applog::now();
    let mut cfg = RecorderConfig::from_settings(&s);
    cfg.capture = crate::models::CaptureMode::Screen; cfg.audio = crate::models::AudioMode::Global;
    let mut conf = s.highlight.sanitize(); conf.auto_montage = false;
    let mut e = Engine::new(app, dir, &format!("simulation_{at}"), conf, true)?;
    let mut rec = Recorder::start(&cfg, &e.output(), None).await.map_err(|x| format!("{x:#}"))?;
    let lat = rec.latency().unwrap_or(0.4);
    let mut base = GameMeta { id: format!("game_{at}"), started_at: at, champion: "Simulation".into(), fps: Some(cfg.fps), ..Default::default() };
    let (mut next, mut stopped) = (0, false);
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let now = rec.elapsed().as_secs_f64() - lat;
        while next < SCRIPT.len() && SCRIPT[next].0 <= now {
            let (t, k) = SCRIPT[next]; next += 1;
            let kind = match k { "kill" => EventKind::Kill, "multikill" => EventKind::Multikill, "tower" => EventKind::Turret, _ => EventKind::Death };
            base.events.push(GameEvent { kind, game_time: t, video_time: t, mine: true, detail: None, killer: None, victim: None });
            if let Some(x) = TRIGGERS.iter().find(|x| x.0 == k) { e.signal(&Signal { kind: x.0, t }); }
        }
        e.tick(now, true, &base).await;
        if !rec.alive() { let why = rec.log_tail(); let _ = rec.stop().await; return Err(format!("La capture s'est arrêtée : {why}")); }
        if SIM_STOP.load(Ordering::SeqCst) { stopped = true; }
        if stopped || now >= SIM_LEN { break; }
    }
    let end = rec.elapsed().as_secs_f64() - lat;
    let _ = rec.stop().await;
    base.duration = end; base.result = if stopped { None } else { result };
    e.finish(end, &base, true).await;
    Ok(())
}

/* ---------- commandes ---------- */
#[tauri::command]
pub fn hl_state() -> HlState { STATE.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_default() }
#[tauri::command]
pub async fn hl_pending(state: State<'_, AppState>) -> Result<Vec<PendingInfo>, String> { let d = state.dir.clone(); blocking(move || Ok(pending(&d))).await }
/// Decision de l'utilisateur pour des clips au resultat inconnu. Renvoie les chemins gardes.
#[tauri::command]
pub async fn hl_decide(state: State<'_, AppState>, ids: Vec<String>, keep: bool) -> Result<Vec<String>, String> {
    let d = state.dir.clone();
    blocking(move || {
        let mut out = Vec::new();
        for id in ids {
            let j = sheet_of(&d, &id)?;
            if keep { out.push(promote(&d, &j, None)?.to_string_lossy().into_owned()); } else if !discard(&j) { return Err("Ce clip n'a pas pu être supprimé : est-il ouvert ailleurs ?".into()); }
            if let Some(g) = j.parent() { let _ = std::fs::remove_dir(g); }
        }
        Ok(out)
    }).await
}
/// Clips dont le montage automatique reste a preparer. La liste est videe : chacun n'est donne qu'une fois.
#[tauri::command]
pub async fn hl_take_montages(state: State<'_, AppState>) -> Result<Vec<String>, String> { let d = state.dir.clone(); blocking(move || Ok(queue(&d, std::mem::take).into_iter().filter(|p| Path::new(p).is_file()).collect())).await }

#[cfg(test)]
mod tests {
    use super::*;
    fn s(pre: u32, post: u32, cooldown: u32) -> HlSettings { HlSettings { pre, post, cooldown, ..Default::default() } }
    fn sig(kind: &'static str, t: f64) -> Signal { Signal { kind, t } }
    fn w(v: &[Window]) -> Vec<(f64, f64, usize)> { v.iter().map(|w| (w.start, w.end, w.tags.len())).collect() }
    #[test]
    fn fenetre_de_30_secondes() {
        let mut p = Planner::new(&s(30, 5, 15));
        p.signal(&sig("kill", 100.0));
        assert!(p.due(110.0).is_empty(), "un autre kill peut encore le prolonger");
        assert_eq!(p.keep_from(110.0), 69.0);
        assert_eq!(w(&p.due(115.1)), [(70.0, 105.0, 1)]);
        assert_eq!(p.keep_from(200.0), 200.0 - 30.0 - MARGIN);
        // debut de partie : jamais de temps negatif
        p = Planner::new(&s(30, 5, 15)); p.signal(&sig("kill", 8.0));
        assert_eq!(w(&p.due(60.0)), [(0.0, 13.0, 1)]);
        for t in [f64::NAN, -1.0] { p.signal(&sig("kill", t)); }
        assert!(p.due(500.0).is_empty());
    }
    #[test]
    fn cooldown_un_seul_clip_et_jamais_deux_fois_le_meme_passage() {
        let mut p = Planner::new(&s(30, 5, 15));
        for t in [100.0, 112.0, 112.1, 125.0] { p.signal(&sig("kill", t)); }
        p.signal(&sig("multikill", 112.0));
        assert_eq!(w(&p.due(141.0)), [(70.0, 130.0, 4)]);   // 112,1 = doublon de 112
        p.signal(&sig("kill", 145.0));
        assert_eq!(w(&p.due(161.0)), [(130.0, 150.0, 1)]);  // commence ou le precedent finit
        // sans cooldown, le post-roll suffit a regrouper
        p = Planner::new(&s(10, 5, 0)); for t in [50.0, 54.0, 60.0] { p.signal(&sig("kill", t)); }
        assert_eq!(w(&p.due(99.0)), [(40.0, 59.0, 2), (59.0, 65.0, 1)]);
        // serie sans fin : coupee a MAX_CLIP
        p = Planner::new(&s(30, 5, 15)); for i in 0..30 { p.signal(&sig("kill", 100.0 + f64::from(i) * 10.0)); }
        let v = p.finish(395.0);
        assert!(v.len() > 1 && v.iter().all(|x| x.end - x.start <= MAX_CLIP) && v.windows(2).all(|x| x[1].start >= x[0].end) && v.last().unwrap().end == 395.0);
        // evenement recu en retard, avant l'ouverture
        p = Planner::new(&s(30, 5, 15)); p.signal(&sig("kill", 100.0)); p.signal(&sig("assist", 95.0));
        assert_eq!(w(&p.finish(200.0)), [(65.0, 105.0, 2)]);
    }
    #[test]
    fn declencheurs_de_l_api() {
        let pl = [PlayerInfo { name: "Moi#EUW".into(), champion: "Sylas".into(), team: "ORDER".into() }, PlayerInfo { name: "Ami".into(), champion: "Ahri".into(), team: "ORDER".into() }, PlayerInfo { name: "Lui".into(), champion: "Zed".into(), team: "CHAOS".into() }];
        let go = |v: Value, hp| { let k = crate::lol::events::classify(&v, "Moi", 0.0); signals(&v, k.as_ref(), &pl, Some("ORDER"), hp, 1.0).into_iter().map(|s| s.kind).collect::<Vec<_>>() };
        let j = |s: &str| serde_json::from_str::<Value>(s).unwrap();
        let kill = r#"{"EventName":"ChampionKill","EventTime":50.0,"KillerName":"Moi","VictimName":"Lui","Assisters":[]}"#;
        assert_eq!((go(j(kill), 0.8), go(j(kill), 0.1)), (vec!["kill"], vec!["kill", "clutch"]));
        assert_eq!(go(j(r#"{"EventName":"ChampionKill","EventTime":50.0,"KillerName":"Lui","VictimName":"Moi","Assisters":[]}"#), 0.0), ["death"]);
        assert_eq!(go(j(r#"{"EventName":"DragonKill","EventTime":50.0,"KillerName":"Ami","Assisters":[]}"#), 1.0), ["objective"]);
        assert!(go(j(r#"{"EventName":"DragonKill","EventTime":50.0,"KillerName":"Lui","Assisters":[]}"#), 1.0).is_empty());
        assert_eq!(go(j(r#"{"EventName":"TurretKilled","EventTime":50.0,"KillerName":"Minion_T100L1S1","TurretKilled":"x","Assisters":[]}"#), 1.0), ["tower"]);
        assert_eq!((go(j(r#"{"EventName":"Ace","EventTime":50.0,"Acer":"Ami","AcingTeam":"ORDER"}"#), 1.0), go(j(r#"{"EventName":"Ace","EventTime":50.0,"AcingTeam":"CHAOS"}"#), 1.0)), (vec!["ace"], vec![]));
        assert!(go(j(r#"{"EventName":"GameStart","EventTime":0.0}"#), 1.0).is_empty() && go(j("{}"), 1.0).is_empty());
    }
    #[test]
    fn reglages_bornes() {
        let x: HlSettings = serde_json::from_str(r#"{"on":true,"pre":999,"post":999,"cooldown":999,"triggers":["death","bidon","kill"],"outcome":"x","key":" f12 "}"#).unwrap();
        let x = x.sanitize();
        assert_eq!((x.pre, x.post, x.cooldown, x.triggers, x.outcome, x.key), (120, 60, 120, vec!["kill".into(), "death".to_string()], "both".into(), "F12".into()));
        assert_eq!((HlSettings::default().pre, HlSettings::default().on), (30, false));
        assert_eq!((key_code("F9"), key_code("k"), key_code("F13"), key_code("Entrée"), key_code("")), (Some(0x78), Some(0x4B), None, None, None));
    }
    #[test]
    fn victoire_defaite_en_attente_promu_ou_efface() {
        assert_eq!([fate("win", Some("Win")), fate("win", Some("Lose")), fate("lose", Some("Lose")), fate("lose", Some("Win")), fate("both", None), fate("win", None)], [Fate::Keep, Fate::Discard, Fate::Keep, Fate::Discard, Fate::Keep, Fate::Ask]);
        let d = std::env::temp_dir().join(format!("lolclip_hl_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let put = |g: &str| {
            let dir = d.join(FOLDER).join(g); std::fs::create_dir_all(&dir).unwrap();
            let ev = |k, t: f64| GameEvent { kind: k, game_time: t + 1000.0, video_time: t, mine: true, detail: None, killer: None, victim: None };
            for (n, tags) in [("0001", vec![Tag { kind: "kill".into(), t: 100.0 }, Tag { kind: "multikill".into(), t: 101.0 }]), ("0002", vec![Tag { kind: "death".into(), t: 230.0 }])] {
                std::fs::write(dir.join(format!("{n}.mp4")), b"video").unwrap();
                let p = Pending { start: tags[0].t - 30.0, len: 35.0, tags, meta: GameMeta { champion: "Sylas".into(), started_at: 7, events: vec![ev(EventKind::Kill, 30.0)], ..Default::default() } };
                std::fs::write(dir.join(format!("{n}.json")), serde_json::to_vec(&p).unwrap()).unwrap();
            }
            dir
        };
        let clips = || std::fs::read_dir(d.join("Clips")).map(|x| x.count()).unwrap_or(0);
        // defaite avec « victoire uniquement » : efface
        let g = put("game_1"); let r = settle(&d, &g, "win", Some("Lose"));
        assert_eq!((r.kept.len(), r.discarded, r.waiting, g.exists(), clips()), (0, 2, 0, false, 0));
        // victoire : MP4 et fiche dans Clips, moments recales sur le clip
        let g = put("game_2"); let r = settle(&d, &g, "win", Some("Win"));
        assert_eq!((r.kept.len(), r.discarded, g.exists(), clips()), (2, 0, false, 4));
        assert!(r.kept[0].ends_with("Sylas - Multikill - 17m10.mp4"), "{}", r.kept[0]);
        let m: GameMeta = serde_json::from_slice(&std::fs::read(Path::new(&r.kept[0]).with_extension("json")).unwrap()).unwrap();
        let h = m.highlight.unwrap();
        assert_eq!((h.tags[0].t, h.result.as_deref(), m.result.as_deref(), m.events[0].video_time, m.video.as_str()), (30.0, Some("Win"), Some("Win"), 30.0, r.kept[0].as_str()));
        // resultat inconnu : rien n'est perdu, l'utilisateur choisit
        let g = put("game_3"); let r = settle(&d, &g, "win", None);
        assert_eq!((r.waiting, g.exists()), (2, true));
        let p = pending(&d); assert_eq!((p.len(), p[0].id.as_str(), p[0].tags.len()), (2, "game_3/0001", 2));
        promote(&d, &sheet_of(&d, "game_3/0001").unwrap(), None).unwrap();
        assert!(discard(&sheet_of(&d, "game_3/0002").unwrap()) && clips() == 6 && pending(&d).is_empty());
        for bad in ["../x/1", "game_3", "a/b/c", "a/..", "/"] { assert!(sheet_of(&d, bad).is_err(), "{bad}"); }
        // tampon laisse par un plantage : efface ; clips en attente : gardes
        put("game_4"); std::fs::create_dir_all(d.join("pending/tampon_game_4")).unwrap(); std::fs::write(d.join("pending/tampon_game_4/1.ts"), b"x").unwrap();
        clean(&d); assert!(!d.join("pending/tampon_game_4").exists() && pending(&d).len() == 2);
        queue(&d, |q| q.push("a".into())); assert_eq!(queue(&d, std::mem::take), ["a"]); assert!(!d.join("pending/montages.json").exists());
        std::fs::remove_dir_all(d).unwrap();
    }
}
