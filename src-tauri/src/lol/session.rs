use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, MutexGuard, RwLock},
    time::{Duration, Instant},
};
use anyhow::{bail, Result};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::time::{interval, sleep, MissedTickBehavior};

use super::{client::{same_player, LiveClient, Snapshot}, events::classify, input, process::Watcher};
use crate::{
    applog, fsutil::Gate, models::{AudioMode, GameMeta, HpSample, InputEv, ItemSnap, Loadout, Settings, SkillSnap},
    recorder::{self, Recorder, RecorderConfig}, storage,
};

const POLL: Duration = Duration::from_secs(1);
const TAIL: Duration = Duration::from_secs(4);
/// Delai demarrage ffmpeg -> premiere image. A ajuster si les marqueurs sont decales.
const STARTUP_LATENCY: f64 = 0.6;
/// Essais par partie (ffmpeg qui meurt, capture perdue...) : au-dela on attend la partie suivante.
const MAX_TRIES: u32 = 3;

/// Etat affiche par l'interface.
#[derive(Serialize, Clone, Debug, Default)]
pub struct RecState { pub recording: bool, pub since: u64 }
static STATE: Mutex<RecState> = Mutex::new(RecState { recording: false, since: 0 });
/// Vrai du lancement de ffmpeg a l'ecriture de la fiche : « Quitter » attend qu'il retombe.
static BUSY: AtomicBool = AtomicBool::new(false);
/// « Quitter » demande : finaliser la partie en cours, ne plus rien demarrer.
static STOP: AtomicBool = AtomicBool::new(false);

fn current() -> MutexGuard<'static, RecState> { STATE.lock().unwrap_or_else(|e| e.into_inner()) }
#[tauri::command]
pub fn rec_state() -> RecState { current().clone() }
/// Enregistrement ou finalisation en cours : pas de travail lourd pendant ce temps.
pub fn busy() -> bool { BUSY.load(Ordering::SeqCst) }
pub fn request_stop() { STOP.store(true, Ordering::SeqCst); }
fn stopping() -> bool { STOP.load(Ordering::SeqCst) }
/// Attend la fin d'un enregistrement (bornee : on ne bloque jamais la fermeture indefiniment).
pub async fn wait_idle(max: Duration) {
    let t = Instant::now();
    while BUSY.load(Ordering::SeqCst) && t.elapsed() < max { sleep(Duration::from_millis(200)).await; }
}

fn set_state(app: &AppHandle, recording: bool, since: u64) {
    let s = RecState { recording, since };
    *current() = s.clone();
    crate::tray::set_tooltip(app, if recording { "LoL Clip · enregistrement en cours" } else { "LoL Clip" });
    let _ = app.emit("rec-state", s);
}
/// L'etat « en cours » retombe toujours, meme en cas d'erreur.
struct Live<'a>(&'a AppHandle);
impl Drop for Live<'_> { fn drop(&mut self) { set_state(self.0, false, 0); } }

/// Une erreur n'est jamais silencieuse : journal, info-bulle de l'icone, interface.
fn report(app: &AppHandle, msg: &str) {
    applog::error(msg);
    crate::tray::set_tooltip(app, "LoL Clip · ⚠ problème d'enregistrement (ouvre l'application)");
    let _ = app.emit("rec-error", msg);
}

enum Outcome { Done, Skipped }

pub async fn supervisor(app: AppHandle, auto: Arc<AtomicBool>, settings: Arc<RwLock<Settings>>, dir: PathBuf) {
    recorder::init().await;
    crate::recovery::run(&app, &dir).await;   // videos d'une session interrompue (avant tout nouvel enregistrement)
    let mut watcher = Watcher::new();
    let api = match LiveClient::new() {
        Ok(a) => a,
        Err(e) => return report(&app, &format!("Accès à l'API du jeu impossible : {e:#}")),
    };

    while !stopping() {
        sleep(Duration::from_secs(3)).await;
        if !auto.load(Ordering::Relaxed) || !watcher.lol_running() { continue; }

        for attempt in 1..=MAX_TRIES {
            match record_game(&app, &api, &mut watcher, &auto, &dir, &settings).await {
                Ok(Outcome::Done | Outcome::Skipped) => break,
                Err(e) => {
                    report(&app, &format!("{e:#}"));
                    if attempt == MAX_TRIES || stopping() || !watcher.lol_running() { break; }
                    sleep(Duration::from_secs(10)).await;
                }
            }
        }
        while watcher.lol_running() && !stopping() { sleep(Duration::from_secs(3)).await; }
    }
}

async fn record_game(app: &AppHandle, api: &LiveClient, w: &mut Watcher, auto: &AtomicBool, dir: &Path, settings: &Arc<RwLock<Settings>>) -> Result<Outcome> {
    // 1. Attendre le debut reel de la partie (l'API ne repond qu'en jeu)
    loop {
        if !w.lol_running() || stopping() || !auto.load(Ordering::Relaxed) { return Ok(Outcome::Skipped); }
        if api.game_time().await.is_ok() { break; }
        sleep(POLL).await;
    }
    let me = api.active_player().await?;
    let players = api.roster().await.unwrap_or_default();
    let my_team = players.iter().find(|p| same_player(&p.name, &me)).map(|p| p.team.clone());

    if let Some(free) = storage::free_space(dir) {
        if free < storage::MIN_FREE_START {
            report(app, &format!("Espace disque insuffisant ({} libres) : la partie n'est pas enregistrée. Libère de la place (Réglages → Stockage).", storage::human(free)));
            return Ok(Outcome::Skipped);
        }
    }

    // 2. Demarrer l'enregistrement et calibrer temps de jeu -> temps video
    let started_at = applog::now();
    let id = format!("game_{started_at}");
    let video = dir.join(format!("{id}.mp4"));
    // Reglages lus a chaque partie : un changement est pris en compte sans redemarrer l'app.
    let cfg = RecorderConfig::from_settings(&Settings::snapshot(settings));
    let pid = w.lol_pid();
    let _busy = Gate::enter(&BUSY);
    let before = (api.game_time().await?, Instant::now());
    let mut rec = match Recorder::start(&cfg, &video, pid).await {
        Ok(r) => r,
        Err(e) => { let _ = std::fs::remove_file(&video); return Err(e); }   // jamais de video vide qui traine
    };
    set_state(app, true, started_at);
    let _live = Live(app);
    applog::line(&format!("enregistrement démarré : {id} ({} i/s, {} kb/s)", cfg.fps, cfg.bitrate_k));
    if cfg.audio == AudioMode::Game && rec.audio_isolated() == Some(false) {
        let _ = app.emit("audio-fallback", ());
    }
    // Overlay d'actions : touches de jeu (lues passivement, seulement quand LoL est la fenetre active) + build du joueur.
    let input_log = pid.map(|p| input::InputLog::start(rec.started(), p, Settings::snapshot(settings).attack_key));
    let mut loadout = Loadout::default();
    if let Ok(mi) = api.me_info(&me).await {
        loadout.champion_id = mi.champion_id; loadout.spell_d = mi.spell_d; loadout.spell_f = mi.spell_f;
        loadout.item_log.push(ItemSnap { t: 0.0, items: mi.items });
    }
    // API muette juste apres le demarrage : on extrapole depuis la lecture precedente plutot que de perdre la video
    let g1 = api.game_time().await.unwrap_or_else(|_| before.0 + before.1.elapsed().as_secs_f64());
    let offset = g1 - (rec.elapsed().as_secs_f64() - STARTUP_LATENCY);

    // 3. Polling leger
    let (mut events, mut last_id) = (Vec::new(), -1i64);
    let mut hp_log: Vec<HpSample> = Vec::new();
    let mut skill_log: Vec<SkillSnap> = Vec::new();
    let (mut snap, mut result) = (Snapshot::default(), None);
    let (mut fails, mut n, mut ended) = (0u8, 0u32, false);
    let (mut died, mut disk_full) = (None, false);
    let mut tick = interval(POLL);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);

    loop {
        tick.tick().await;
        n += 1;
        if !rec.alive() { died = Some(rec.log_tail()); break; }
        match api.events().await {
            Ok(list) => {
                fails = 0;
                let prev = last_id;
                for ev in list.iter().filter(|e| e["EventID"].as_i64().unwrap_or(-1) > prev) {
                    last_id = ev["EventID"].as_i64().unwrap_or(last_id);
                    if ev["EventName"] == "GameEnd" {
                        result = ev["Result"].as_str().map(String::from);
                        ended = true;
                    } else if let Some(e) = classify(ev, &me, offset) {
                        // reprise en cours de partie : les evenements anterieurs a la video ne s'empilent pas a 0:00
                        if e.game_time >= offset - 1.0 { events.push(e); }
                    }
                }
            }
            Err(_) => fails += 1,
        }
        // vie du joueur chaque seconde (estimation des objets "clutch" : boucliers, Ange gardien)
        if let Ok(vt) = api.vitals().await {
            let t = (rec.elapsed().as_secs_f64() - STARTUP_LATENCY).max(0.0);
            hp_log.push(HpSample { t, hp: (vt.hp * 1000.0).round() / 1000.0 });
            // rangs des sorts + hate de competence (meme appel) : on ne note que les changements
            if let Some(([q, w, e, r], haste)) = vt.skills {
                let s = SkillSnap { t, q, w, e, r, haste: (haste * 10.0).round() / 10.0, aspd: (vt.aspd * 100.0).round() / 100.0 };
                if skill_log.last().map_or(true, |l| (l.q, l.w, l.e, l.r) != (s.q, s.w, s.e, s.r) || (l.haste - s.haste).abs() >= 1.0 || (l.aspd - s.aspd).abs() >= 0.05) { skill_log.push(s); }
            }
        }
        if n % 5 == 0 || ended {
            if let Ok(s) = api.snapshot(&me).await { snap = s; }
            if let Ok(mi) = api.me_info(&me).await {   // les objets changent : on garde un historique
                // si la lecture initiale avait echoue (API muette au tout debut), on complete champion et sorts d'invocateur
                if loadout.champion_id.is_empty() { loadout.champion_id = mi.champion_id.clone(); }
                if loadout.spell_d.is_empty() { loadout.spell_d = mi.spell_d.clone(); }
                if loadout.spell_f.is_empty() { loadout.spell_f = mi.spell_f.clone(); }
                if loadout.item_log.last().map_or(true, |l| l.items != mi.items) {
                    loadout.item_log.push(ItemSnap { t: (rec.elapsed().as_secs_f64() - STARTUP_LATENCY).max(0.0), items: mi.items });
                }
            }
        }
        if n % 10 == 0 && storage::free_space(dir).is_some_and(|f| f < storage::MIN_FREE_RUN) { disk_full = true; break; }
        if ended || fails >= 5 || !w.lol_running() || stopping() { break; }
    }

    // 4. Finalisation
    if ended && !stopping() { sleep(TAIL).await; }
    let (inputs, keys) = input_log.map(|l| l.finish()).unwrap_or_default();
    let inputs: Vec<InputEv> = inputs.into_iter()
        .map(|e| InputEv { t: (e.t - STARTUP_LATENCY).max(0.0), ..e }).collect();
    let mut duration = rec.stop().await?;
    if died.is_some() {
        // ffmpeg s'est arrete avant nous : la duree reelle est celle du fichier
        duration = crate::ffmpeg::info(&video).await.and_then(|t| crate::ffmpeg::duration(&t)).unwrap_or(0.0);
        if duration < 5.0 {
            let _ = std::fs::remove_file(&video);
            bail!("La capture s'est arrêtée aussitôt : {}", died.unwrap_or_default());
        }
    }
    let meta = GameMeta {
        title: None,
        id: id.clone(), video: video.to_string_lossy().into_owned(), started_at, duration,
        champion: snap.champion, kills: snap.kills, deaths: snap.deaths, assists: snap.assists,
        result, events, players, my_team, inputs, keys, loadout, hp_log, skill_log,
        fps: (cfg.fps != 60).then_some(cfg.fps), ..Default::default()
    };
    // fiche AVANT le remux : la partie reste visible meme si l'app est fermee pendant celui-ci
    crate::fsutil::write_atomic(&dir.join(format!("{id}.json")), &serde_json::to_vec_pretty(&meta)?)?;   // atomique : jamais de JSON tronque
    recorder::finalize(&video).await;
    let _ = app.emit("game-saved", &id);
    applog::line(&format!("partie enregistrée : {id}, {:.0} s", duration));

    if disk_full {
        report(app, "Disque presque plein : l'enregistrement a été arrêté pour protéger la vidéo.");
        return Ok(Outcome::Skipped);
    }
    let cap = Settings::snapshot(settings).cap_gb;
    if cap > 0 { storage::auto_cleanup(app, dir, cap).await; }
    if let Some(why) = died {
        if w.lol_running() && !stopping() { bail!("La capture s'est interrompue (le début est sauvegardé), nouvel essai. {why}"); }
        report(app, &format!("La capture s'est interrompue avant la fin (le début est sauvegardé). {why}"));
    }
    Ok(Outcome::Done)
}
