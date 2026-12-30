//! Enregistreur manuel : une fenetre, un ecran ou seulement du son, avec les applications choisies (ex. Mecha Key), le PC ou le micro.
//! Pause = fin du morceau en cours ; a l'arret les morceaux sont recolles sans perte, verifies, puis ranges.
//! Une seule tache possede l'enregistrement ; l'interface envoie des ordres et recoit l'etat (`cap-state`) et les niveaux (`cap-level`).
use std::{path::{Path, PathBuf}, process::Stdio, sync::{atomic::{AtomicU64, Ordering}, Mutex, MutexGuard}, time::{Duration, Instant}};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc;

use crate::{applog, ffmpeg, fsutil::{blocking, checked_in, clean_stem, io_msg, unique_path}, models::Settings, normalize, recorder::{self, audio::{AudioCapture, Input, Track}, ffmpeg_cmd, sources::{self, valid_exe, Sources}, Part, Picture, RecorderConfig}, storage, AppState};

pub const FOLDER: &str = "Enregistrements";
const WORK: &str = "en-cours";   // morceaux pas encore recolles

#[derive(Deserialize, Clone, Debug)]
pub struct AudioSpec { /** app | system | mic */ pub kind: String, #[serde(default)] pub exe: String, /** Pourcentage, 0 a 200. */ #[serde(default = "hundred")] pub gain: u16 }
fn hundred() -> u16 { 100 }
#[derive(Deserialize, Clone, Debug, Default)]
pub struct Spec {
    /// none | window | screen
    pub video: String, #[serde(default)] pub id: u64, #[serde(default)] pub idx: u32,
    #[serde(default)] pub audio: Vec<AudioSpec>,
    #[serde(default)] pub name: String,
    /// Range la video dans « Parties » (lecteur, Montage, auto-montage) au lieu de `Enregistrements\`.
    #[serde(default)] pub to_replays: bool,
}

/// Sources sonores utiles, sans doublon. « Tout le PC » contient deja les applications : les garder en plus les doublerait.
fn tracks(list: &[AudioSpec]) -> Result<Vec<Track>, String> {
    let sys = list.iter().any(|a| a.kind == "system");
    let mut out: Vec<Track> = Vec::new();
    for a in list {
        let (id, input) = match a.kind.as_str() {
            "system" => ("system".to_string(), Input::System),
            "mic" => ("mic".to_string(), Input::Mic),
            "app" if sys => continue,
            "app" => { let e = a.exe.trim(); if !valid_exe(e) { return Err("Nom d'application invalide".into()); } (format!("app:{}", e.to_lowercase()), Input::App(e.to_string())) }
            _ => return Err("Source audio inconnue".into()),
        };
        if out.len() < 6 && !out.iter().any(|t| t.id == id) { out.push(Track { id, input, gain: f32::from(a.gain.min(200)) / 100.0 }); }
    }
    Ok(out)
}
fn picture(s: &Spec) -> Result<Option<Picture>, String> {
    match s.video.as_str() { "none" => Ok(None), "window" if s.id != 0 => Ok(Some(Picture::Window(s.id))), "screen" => Ok(Some(Picture::Screen { id: s.id, idx: s.idx })), "window" => Err("Choisis une fenêtre".into()), _ => Err("Source vidéo inconnue".into()) }
}

/* ---------- etat ---------- */
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Status { #[default] Idle, Starting, Recording, Paused, Finishing }
#[derive(Serialize, Clone, Debug, Default)]
pub struct CapState {
    pub status: Status, /** Duree deja enregistree avant le morceau en cours (ms). */ pub done_ms: u64, /** Debut du morceau en cours (ms depuis 1970), 0 si aucun. */ pub since: u64,
    /** Dernier fichier produit. */ pub path: Option<String>, pub game: Option<String>, /** Dernier probleme. */ pub error: Option<String>,
}
static STATE: Mutex<Option<CapState>> = Mutex::new(None);
#[derive(Debug)] enum Order { Pause, Resume, Stop }
static LINE: Mutex<Option<mpsc::UnboundedSender<Order>>> = Mutex::new(None);
/// Ecoute des niveaux avant l'enregistrement : chaque demande remplace la precedente.
static MONITOR: AtomicU64 = AtomicU64::new(0);

fn guard<T>(m: &'static Mutex<T>) -> MutexGuard<'static, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }
fn current() -> CapState { guard(&STATE).clone().unwrap_or_default() }
pub fn active() -> bool { current().status != Status::Idle }
fn update(app: &AppHandle, f: impl FnOnce(&mut CapState)) {
    let s = { let mut g = guard(&STATE); let s = g.get_or_insert_with(Default::default); f(s); s.clone() };
    let _ = app.emit("cap-state", s);
}
fn now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64) }
/// « Quitter » : arrete et range l'enregistrement en cours.
pub async fn finish(max: Duration) {
    if let Some(l) = guard(&LINE).as_ref() { let _ = l.send(Order::Stop); }
    let t = Instant::now();
    while active() && t.elapsed() < max { tokio::time::sleep(Duration::from_millis(200)).await; }
}

/* ---------- commandes ---------- */
#[tauri::command]
pub async fn cap_sources() -> Result<Sources, String> { let w = recorder::window_capture().await; blocking(move || Ok(sources::list(w))).await }
#[tauri::command]
pub fn cap_state() -> CapState { current() }

/// Fait vivre les vu-metres sans rien enregistrer. Liste vide : coupe l'ecoute (et libere le micro).
#[tauri::command]
pub async fn cap_monitor(app: AppHandle, audio: Vec<AudioSpec>) -> Result<(), String> {
    let me = MONITOR.fetch_add(1, Ordering::SeqCst) + 1;
    let t = tracks(&audio)?;
    if t.is_empty() || active() { return Ok(()); }
    let cap = blocking(move || AudioCapture::mixed(t).map_err(|e| e.to_string())).await?;
    tauri::async_runtime::spawn(async move {
        // fenetre fermee ou autre page : le micro ne reste jamais ouvert
        while MONITOR.load(Ordering::SeqCst) == me && app.get_webview_window("main").is_some() { tokio::time::sleep(Duration::from_millis(80)).await; let _ = app.emit("cap-level", cap.levels()); }
        let _ = blocking(move || { drop(cap); Ok(()) }).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn cap_start(app: AppHandle, state: State<'_, AppState>, spec: Spec) -> Result<(), String> {
    let (pic, t) = (picture(&spec)?, tracks(&spec.audio)?);
    if pic.is_none() && t.is_empty() { return Err("Choisis au moins une image ou un son à enregistrer".into()); }
    if matches!(pic, Some(Picture::Window(_))) && !recorder::window_capture().await && cfg!(windows) { return Err("Ce ffmpeg ne sait pas capturer une fenêtre : choisis un écran".into()); }
    if storage::free_space(&state.dir).is_some_and(|f| f < storage::GB) { return Err("Moins de 1 Go libre sur le disque : libère de la place avant d'enregistrer".into()); }
    {
        let mut g = guard(&STATE);
        if g.as_ref().is_some_and(|s| s.status != Status::Idle) { return Err("Un enregistrement est déjà en cours".into()); }
        *g = Some(CapState { status: Status::Starting, ..Default::default() });
    }
    MONITOR.fetch_add(1, Ordering::SeqCst);
    let _ = app.emit("cap-state", current());
    let cfg = RecorderConfig::from_settings(&Settings::snapshot(&state.settings));
    let work = state.dir.join(FOLDER).join(WORK).join(now_ms().to_string());
    let first = async {
        std::fs::create_dir_all(&work).map_err(|e| io_msg(&e))?;
        let audio = if t.is_empty() { None } else { Some(blocking(move || AudioCapture::mixed(t).map_err(|e| e.to_string())).await?) };
        let part = Part::start(&cfg, pic.as_ref(), audio.as_ref(), &part_path(&work, 0)).await.map_err(|e| format!("L'enregistrement n'a pas démarré : {e:#}"))?;
        Ok::<_, String>((audio, part))
    }.await;
    match first {
        Ok((audio, part)) => {
            let (tx, rx) = mpsc::unbounded_channel();
            *guard(&LINE) = Some(tx);
            update(&app, |s| { s.status = Status::Recording; s.since = now_ms(); });
            applog::line(&format!("enregistrement manuel démarré ({})", spec.video));
            tauri::async_runtime::spawn(drive(app, state.dir.clone(), work, cfg, pic, audio, part, rx, spec));
            Ok(())
        }
        Err(e) => { let _ = std::fs::remove_dir_all(&work); applog::line(&e); update(&app, |s| *s = CapState { error: Some(e.clone()), ..Default::default() }); Err(e) }
    }
}
fn order(o: Order) { if let Some(l) = guard(&LINE).as_ref() { let _ = l.send(o); } }
#[tauri::command] pub fn cap_pause() { order(Order::Pause); }
#[tauri::command] pub fn cap_resume() { order(Order::Resume); }
#[tauri::command] pub fn cap_stop() { order(Order::Stop); }

fn part_path(work: &Path, n: usize) -> PathBuf { work.join(format!("{n:04}.mp4")) }

#[allow(clippy::too_many_arguments)]
async fn drive(app: AppHandle, dir: PathBuf, work: PathBuf, cfg: RecorderConfig, pic: Option<Picture>, audio: Option<AudioCapture>, first: Part, mut rx: mpsc::UnboundedReceiver<Order>, spec: Spec) {
    let (mut part, mut n, mut t0, mut problem, mut tick) = (Some(first), 0usize, Instant::now(), None::<String>, 0u32);
    let close = |s: &mut CapState, t0: Instant| { if s.since != 0 { s.done_ms += t0.elapsed().as_millis() as u64; s.since = 0; } };
    loop {
        tokio::select! {
            o = rx.recv() => match o {
                Some(Order::Pause) => if let Some(p) = part.take() { p.stop().await; update(&app, |s| { close(s, t0); s.status = Status::Paused; }); },
                Some(Order::Resume) => if part.is_none() {
                    update(&app, |s| s.status = Status::Starting);
                    n += 1;
                    match Part::start(&cfg, pic.as_ref(), audio.as_ref(), &part_path(&work, n)).await {
                        Ok(p) => { part = Some(p); t0 = Instant::now(); update(&app, |s| { s.status = Status::Recording; s.since = now_ms(); }); }
                        Err(e) => { problem = Some(format!("La reprise a échoué, ce qui était enregistré est gardé. {e:#}")); break; }
                    }
                },
                Some(Order::Stop) | None => break,
            },
            _ = tokio::time::sleep(Duration::from_millis(80)) => {
                tick += 1;
                if let Some(a) = &audio { let _ = app.emit("cap-level", a.levels()); }
                if let Some(p) = part.as_mut() { if !p.alive() {
                    let why = p.why();
                    problem = Some(if why.is_empty() { "La fenêtre a été fermée : l'enregistrement s'est arrêté là.".into() } else { format!("La capture s'est interrompue, le début est gardé. {why}") });
                    break;
                } }
                if tick % 120 == 0 && storage::free_space(&dir).is_some_and(|f| f < storage::MIN_FREE_RUN) { problem = Some("Disque presque plein : l'enregistrement a été arrêté.".into()); break; }
            }
        }
    }
    update(&app, |s| { close(s, t0); s.status = Status::Finishing; });
    if let Some(p) = part { p.stop().await; }
    let _ = blocking(move || { drop(audio); Ok(()) }).await;
    let name = clean_stem(&spec.name, 80).unwrap_or_else(|| "Enregistrement".into());
    let r = join(&dir, &work, &name).await;
    *guard(&LINE) = None;
    let mut end = CapState { done_ms: current().done_ms, error: problem, ..Default::default() };
    match r {
        Ok(p) => { applog::line(&format!("enregistrement manuel terminé : {}", p.display())); end.path = Some(p.to_string_lossy().into_owned()); }
        Err(e) => { applog::error(&e); end.error = Some(match end.error { Some(x) => format!("{x} {e}"), None => e }); }
    }
    // libere avant le rangement : la normalisation refuse de travailler pendant un enregistrement
    let made = end.path.clone().map(PathBuf::from);
    update(&app, |s| *s = CapState { status: Status::Idle, ..end.clone() });
    if let Some(p) = made.filter(|_| spec.to_replays && pic.is_some()) {
        match normalize::adopt(&app, &dir, &p).await {
            Ok(q) => { let id = q.file_stem().map(|x| x.to_string_lossy().into_owned()); update(&app, |s| { s.path = Some(q.to_string_lossy().into_owned()); s.game = id; }); }
            Err(e) => update(&app, |s| s.error = Some(format!("La vidéo est dans « {FOLDER} », mais n'a pas pu rejoindre tes parties : {e}"))),
        }
    }
    let _ = app.emit("cap-saved", current());
}

/// Recolle les morceaux sans reencoder, verifie, range dans `Enregistrements\` et retire le dossier de travail. En cas d'echec les morceaux restent.
async fn join(dir: &Path, work: &Path, name: &str) -> Result<PathBuf, String> {
    let fail = |e: &str| format!("{e}. Les morceaux sont gardés dans {}", work.display());
    let mut parts: Vec<PathBuf> = std::fs::read_dir(work).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "mp4")).collect();
    parts.sort();
    let (mut good, mut total, mut video) = (Vec::new(), 0.0, false);
    for p in parts {   // un morceau trop court (pause immediate) est vide : ignore
        let Some(t) = ffmpeg::info(&p).await else { return Err(fail("ffmpeg est introuvable")) };
        if let Some(d) = ffmpeg::duration(&t).filter(|d| *d > 0.05) { video |= t.contains("Video:"); total += d; good.push(p); }
    }
    if good.is_empty() { let _ = std::fs::remove_dir_all(work); return Err("Rien n'a été enregistré (durée nulle)".into()); }
    let list = work.join("liste.txt");
    let quote = |p: &PathBuf| format!("file '{}'\n", p.file_name().unwrap_or_default().to_string_lossy());   // noms fixes : 0000.mp4…
    std::fs::write(&list, good.iter().map(quote).collect::<String>()).map_err(|e| io_msg(&e))?;
    let tmp = work.join("fini.part");
    let ok = ffmpeg_cmd().args(["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i"]).arg(&list).args(["-c", "copy", "-movflags", "+faststart", "-f", "mp4"]).arg(&tmp)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).status().await.is_ok_and(|s| s.success());
    let got = match ffmpeg::info(&tmp).await { Some(t) if ok => ffmpeg::duration(&t).unwrap_or(0.0), _ => 0.0 };
    if got < 0.05 || (got - total).abs() > (total * 0.03).max(1.5) { let _ = std::fs::remove_file(&tmp); return Err(fail("L'assemblage de l'enregistrement a échoué")); }
    let dest = unique_path(&dir.join(FOLDER), name, if video { "mp4" } else { "m4a" });
    std::fs::rename(&tmp, &dest).map_err(|e| fail(&io_msg(&e)))?;
    let _ = std::fs::remove_dir_all(work);
    Ok(dest)
}
/// Au demarrage : un enregistrement interrompu par un plantage est recolle et range.
pub async fn recover(dir: PathBuf) {
    for e in std::fs::read_dir(dir.join(FOLDER).join(WORK)).into_iter().flatten().flatten() {
        match join(&dir, &e.path(), "Enregistrement récupéré").await { Ok(p) => applog::line(&format!("enregistrement manuel récupéré : {}", p.display())), Err(x) => applog::line(&x) }
    }
}

/* ---------- fichiers produits ---------- */
#[derive(Serialize)]
pub struct Recording { pub path: String, pub name: String, pub created: u64, pub size: u64, pub video: bool }
#[tauri::command]
pub async fn cap_list(state: State<'_, AppState>) -> Result<Vec<Recording>, String> {
    let d = state.dir.join(FOLDER);
    blocking(move || {
        let mut v: Vec<Recording> = std::fs::read_dir(d).into_iter().flatten().flatten().filter_map(|e| {
            let (p, m) = (e.path(), e.metadata().ok()?);
            let x = p.extension()?.to_str()?.to_ascii_lowercase();
            (m.is_file() && matches!(x.as_str(), "mp4" | "m4a")).then(|| Recording { name: p.file_stem().unwrap_or_default().to_string_lossy().into_owned(), created: m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs()), size: m.len(), video: x == "mp4", path: p.to_string_lossy().into_owned() })
        }).collect();
        v.sort_by(|a, b| b.created.cmp(&a.created));
        Ok(v)
    }).await
}
/// `path` doit etre un fichier pose directement dans `Enregistrements\`.
fn mine(dir: &Path, path: &str) -> Result<PathBuf, String> {
    let (root, p) = checked_in(dir, path)?;
    if p.is_file() && p.parent() == Some(root.join(FOLDER).as_path()) { Ok(p) } else { Err("Ce fichier n'est pas un enregistrement".into()) }
}
#[tauri::command]
pub async fn cap_delete(state: State<'_, AppState>, path: String) -> Result<(), String> { let p = mine(&state.dir, &path)?; blocking(move || std::fs::remove_file(p).map_err(|e| e.to_string())).await }
/// Envoie une video dans « Parties ». Renvoie l'identifiant de la partie.
#[tauri::command]
pub async fn cap_send(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<String, String> {
    mine(&state.dir, &path)?;
    let q = normalize::adopt(&app, &state.dir, Path::new(&path)).await?;
    Ok(q.file_stem().unwrap_or_default().to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sources_demandees() {
        let a = |k: &str, e: &str| AudioSpec { kind: k.into(), exe: e.into(), gain: 500 };
        let t = tracks(&[a("app", "MechaKeys.exe"), a("app", "mechakeys.EXE"), a("mic", "")]).unwrap();
        assert_eq!(t.iter().map(|x| (x.id.as_str(), x.gain)).collect::<Vec<_>>(), [("app:mechakeys.exe", 2.0), ("mic", 2.0)]);
        assert_eq!(tracks(&[a("app", "x.exe"), a("system", "")]).unwrap().len(), 1);   // le PC contient deja l'application
        assert!(tracks(&[a("app", "C:\\x.exe")]).is_err() && tracks(&[a("zzz", "")]).is_err() && tracks(&[]).unwrap().is_empty());
        let s = |v: &str, id| Spec { video: v.into(), id, ..Default::default() };
        assert_eq!(picture(&s("none", 0)), Ok(None));
        assert!(picture(&s("window", 0)).is_err() && picture(&s("camera", 1)).is_err() && picture(&s("screen", 3)).unwrap().is_some());
    }
    /// Vrais morceaux ffmpeg, hors Windows avec les sources de test : image + deux sons, pause, reprise, assemblage.
    #[tokio::test]
    async fn enregistre_met_en_pause_et_recolle() {
        if cfg!(windows) || ffmpeg_cmd().arg("-version").stdout(Stdio::null()).status().await.is_err() { return; }
        let d = std::env::temp_dir().join(format!("lolclip_cap_{}", now_ms()));
        let cfg = RecorderConfig::from_settings(&Settings::default());
        let t = |x: Input| Track { id: format!("{x:?}"), input: x, gain: 0.5 };
        for pic in [Some(Picture::Window(1)), None] {
            let work = d.join(FOLDER).join(WORK).join("1");
            std::fs::create_dir_all(&work).unwrap();
            let a = AudioCapture::mixed(vec![t(Input::App("MechaKeys.exe".into())), t(Input::Mic)]).unwrap();
            for n in 0..2 {
                let p = Part::start(&cfg, pic.as_ref(), Some(&a), &part_path(&work, n)).await.unwrap();
                tokio::time::sleep(Duration::from_millis(1500)).await;
                p.stop().await;
                tokio::time::sleep(Duration::from_millis(700)).await;   // pause : ne doit pas apparaitre dans le fichier
            }
            let out = join(&d, &work, "Essai").await.unwrap();
            let i = ffmpeg::info(&out).await.unwrap();
            let len = ffmpeg::duration(&i).unwrap();
            assert!((3.0..5.2).contains(&len), "{len}");
            assert_eq!((i.contains("Video:"), i.contains("Audio: aac"), out.extension().unwrap().to_str().unwrap()), (pic.is_some(), true, if pic.is_some() { "mp4" } else { "m4a" }));
            assert!(!work.exists() && mine(&d, out.to_str().unwrap()).is_ok());
        }
        std::fs::create_dir_all(d.join("x")).unwrap(); std::fs::write(d.join("x/a.mp4"), b"x").unwrap();
        assert!(mine(&d, d.join("x/a.mp4").to_str().unwrap()).is_err());
        std::fs::remove_dir_all(d).unwrap();
    }
}
