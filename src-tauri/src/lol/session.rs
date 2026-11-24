use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use anyhow::{bail, Result};
use tauri::{AppHandle, Emitter};
use tokio::time::{interval, sleep, MissedTickBehavior};

use super::{client::{LiveClient, Snapshot}, events::classify, process::Watcher};
use crate::{models::GameMeta, recorder::{self, Recorder, RecorderConfig}};

const POLL: Duration = Duration::from_secs(1);
const TAIL: Duration = Duration::from_secs(4);
/// Delai demarrage ffmpeg -> premiere image. A ajuster si les marqueurs sont decales.
const STARTUP_LATENCY: f64 = 0.6;

pub async fn supervisor(app: AppHandle, auto: Arc<AtomicBool>, dir: PathBuf) {
    recorder::init().await;
    let mut watcher = Watcher::new();
    let Ok(api) = LiveClient::new() else { return };

    loop {
        sleep(Duration::from_secs(3)).await;
        if !auto.load(Ordering::Relaxed) || !watcher.lol_running() { continue; }

        if let Err(e) = record_game(&app, &api, &mut watcher, &dir).await {
            eprintln!("[session] {e:#}");
        }
        while watcher.lol_running() { sleep(Duration::from_secs(5)).await; }
    }
}

async fn record_game(app: &AppHandle, api: &LiveClient, w: &mut Watcher, dir: &Path) -> Result<()> {
    // 1. Attendre le debut reel de la partie (l'API ne repond qu'en jeu)
    loop {
        if !w.lol_running() { bail!("process termine avant le debut de partie"); }
        if api.game_time().await.is_ok() { break; }
        sleep(POLL).await;
    }
    let me = api.active_player().await?;

    // 2. Demarrer l'enregistrement et calibrer temps de jeu -> temps video
    let started_at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let id = format!("game_{started_at}");
    let video = dir.join(format!("{id}.mp4"));
    let rec = Recorder::start(&RecorderConfig::default(), &video).await?;
    let g1 = api.game_time().await?;
    let offset = g1 - (rec.elapsed().as_secs_f64() - STARTUP_LATENCY);

    // 3. Polling leger
    let (mut events, mut last_id) = (Vec::new(), -1i64);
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
        if n % 5 == 0 || ended {
            if let Ok(s) = api.snapshot(&me).await { snap = s; }
        }
        if ended || fails >= 5 || !w.lol_running() { break; }
    }

    // 4. Finalisation
    if ended { sleep(TAIL).await; }
    let duration = rec.stop().await?;
    recorder::finalize(&video).await;
    let meta = GameMeta {
        id: id.clone(), video: video.to_string_lossy().into_owned(), started_at, duration,
        champion: snap.champion, kills: snap.kills, deaths: snap.deaths, assists: snap.assists,
        result, events,
    };
    std::fs::write(dir.join(format!("{id}.json")), serde_json::to_vec_pretty(&meta)?)?;
    let _ = app.emit("game-saved", &id);
    Ok(())
}
