use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, RwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use anyhow::{bail, Result};
use tauri::{AppHandle, Emitter};
use tokio::time::{interval, sleep, MissedTickBehavior};

use super::{client::{same_player, LiveClient, Snapshot}, events::classify, input, process::Watcher};
use crate::{models::{AudioMode, GameMeta, HpSample, InputEv, ItemSnap, Loadout, Settings, SkillSnap}, recorder::{self, Recorder, RecorderConfig}};

const POLL: Duration = Duration::from_secs(1);
const TAIL: Duration = Duration::from_secs(4);
/// Delai demarrage ffmpeg -> premiere image. A ajuster si les marqueurs sont decales.
const STARTUP_LATENCY: f64 = 0.6;

pub async fn supervisor(app: AppHandle, auto: Arc<AtomicBool>, settings: Arc<RwLock<Settings>>, dir: PathBuf) {
    recorder::init().await;
    let mut watcher = Watcher::new();
    let Ok(api) = LiveClient::new() else { return };

    loop {
        sleep(Duration::from_secs(3)).await;
        if !auto.load(Ordering::Relaxed) || !watcher.lol_running() { continue; }

        if let Err(e) = record_game(&app, &api, &mut watcher, &dir, &settings).await {
            eprintln!("[session] {e:#}");
        }
        while watcher.lol_running() { sleep(Duration::from_secs(5)).await; }
    }
}

async fn record_game(app: &AppHandle, api: &LiveClient, w: &mut Watcher, dir: &Path, settings: &Arc<RwLock<Settings>>) -> Result<()> {
    // 1. Attendre le debut reel de la partie (l'API ne repond qu'en jeu)
    loop {
        if !w.lol_running() { bail!("process termine avant le debut de partie"); }
        if api.game_time().await.is_ok() { break; }
        sleep(POLL).await;
    }
    let me = api.active_player().await?;
    let players = api.roster().await.unwrap_or_default();
    let my_team = players.iter().find(|p| same_player(&p.name, &me)).map(|p| p.team.clone());

    // 2. Demarrer l'enregistrement et calibrer temps de jeu -> temps video
    let started_at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let id = format!("game_{started_at}");
    let video = dir.join(format!("{id}.mp4"));
    // Reglages lus a chaque partie : un changement est pris en compte sans redemarrer l'app.
    let cfg = RecorderConfig::from_settings(&Settings::snapshot(settings));
    let pid = w.lol_pid();
    let rec = Recorder::start(&cfg, &video, pid).await?;
    if cfg.audio == AudioMode::Game && rec.audio_isolated() == Some(false) {
        let _ = app.emit("audio-fallback", ());
    }
    // Overlay d'actions : touches de jeu (lues passivement, seulement quand LoL est la fenetre active) + build du joueur.
    let input_log = pid.map(|p| input::InputLog::start(rec.started(), p));
    let mut loadout = Loadout::default();
    if let Ok(mi) = api.me_info(&me).await {
        loadout.champion_id = mi.champion_id; loadout.spell_d = mi.spell_d; loadout.spell_f = mi.spell_f;
        loadout.item_log.push(ItemSnap { t: 0.0, items: mi.items });
    }
    let g1 = api.game_time().await?;
    let offset = g1 - (rec.elapsed().as_secs_f64() - STARTUP_LATENCY);

    // 3. Polling leger
    let (mut events, mut last_id) = (Vec::new(), -1i64);
    let mut hp_log: Vec<HpSample> = Vec::new();
    let mut skill_log: Vec<SkillSnap> = Vec::new();
    let (mut snap, mut result) = (Snapshot::default(), None);
    let (mut fails, mut n, mut ended) = (0u8, 0u32, false);
    let mut tick = interval(POLL);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);

    loop {
        tick.tick().await;
        n += 1;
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
                        events.push(e);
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
                let s = SkillSnap { t, q, w, e, r, haste: (haste * 10.0).round() / 10.0 };
                if skill_log.last().map_or(true, |l| (l.q, l.w, l.e, l.r) != (s.q, s.w, s.e, s.r) || (l.haste - s.haste).abs() >= 1.0) { skill_log.push(s); }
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
        if ended || fails >= 5 || !w.lol_running() { break; }
    }

    // 4. Finalisation
    if ended { sleep(TAIL).await; }
    let inputs: Vec<InputEv> = input_log.map(|l| l.finish()).unwrap_or_default().into_iter()
        .map(|e| InputEv { t: (e.t - STARTUP_LATENCY).max(0.0), k: e.k }).collect();
    let duration = rec.stop().await?;
    recorder::finalize(&video).await;
    let meta = GameMeta {
        title: None,
        id: id.clone(), video: video.to_string_lossy().into_owned(), started_at, duration,
        champion: snap.champion, kills: snap.kills, deaths: snap.deaths, assists: snap.assists,
        result, events, players, my_team, inputs, loadout, hp_log, skill_log,
    };
    crate::fsutil::write_atomic(&dir.join(format!("{id}.json")), &serde_json::to_vec_pretty(&meta)?)?;   // atomique : jamais de JSON tronque
    let _ = app.emit("game-saved", &id);
    Ok(())
}
