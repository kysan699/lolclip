//! Capture du son : un seul flux (jeu ou tout le PC), ou melange de plusieurs sources (applications, PC, micro) pour l'enregistreur manuel
//! et pour ajouter une application au son du jeu (ex. Mecha Key).
use std::{
    collections::VecDeque,
    io::Write,
    net::TcpStream,
    sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc, Mutex, MutexGuard},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use anyhow::{anyhow, bail, Result};
use cpal::{traits::{DeviceTrait, HostTrait, StreamTrait}, SampleFormat};

use crate::models::AudioMode;

#[derive(Clone, Copy, Debug)]
pub struct AudioFormat { pub rate: u32, pub channels: u16 }

/// Le mode "process loopback" impose un format explicite : 48 kHz, stereo, float32.
const GAME_FMT: AudioFormat = AudioFormat { rate: 48_000, channels: 2 };

#[derive(Clone, Copy)]
enum Source { Game(u32), Global }

/// Format du peripherique de sortie par defaut (WASAPI partage = f32).
fn default_format() -> Result<AudioFormat> {
    let dev = cpal::default_host().default_output_device().ok_or_else(|| anyhow!("aucune sortie audio"))?;
    let cfg = dev.default_output_config()?;
    if cfg.sample_format() != SampleFormat::F32 { bail!("format audio non supporte: {:?}", cfg.sample_format()); }
    Ok(AudioFormat { rate: cfg.sample_rate().0, channels: cfg.channels() })
}

type Next = Box<dyn FnMut() -> Vec<u8>>;

/// Lit un client WASAPI deja initialise. `fill` : injecte du silence quand la source se tait (flux unique, sans melangeur).
#[cfg(windows)]
fn reader(client: wasapi::AudioClient, fill: bool) -> std::result::Result<Next, String> {
    let ev = client.set_get_eventhandle().map_err(|e| e.to_string())?;
    let cap = client.get_audiocaptureclient().map_err(|e| e.to_string())?;
    client.start_stream().map_err(|e| e.to_string())?;
    let silence = vec![0u8; if fill { 4_800 * 2 * 4 } else { 0 }]; // 100 ms
    let mut q: VecDeque<u8> = VecDeque::new();
    Ok(Box::new(move || {
        let _alive = &client;
        let signaled = ev.wait_for_event(100).is_ok();
        let frames = cap.get_next_packet_size().ok().flatten().unwrap_or(0);
        if frames > 0 { let _ = cap.read_from_device_to_deque(&mut q); }
        if q.is_empty() {
            if signaled { Vec::new() } else { silence.clone() } // processus muet : on injecte du silence
        } else {
            q.drain(..).collect()
        }
    }))
}
#[cfg(windows)]
fn shared(mut client: wasapi::AudioClient, fill: bool) -> std::result::Result<Next, String> {
    use wasapi::*;
    let fmt = WaveFormat::new(32, 32, &SampleType::Float, 48_000, 2, None);
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
    client.initialize_client(&fmt, &Direction::Capture, &mode).map_err(|e| e.to_string())?;
    reader(client, fill)
}

/// Mode 1 : audio d'un processus et de ses enfants uniquement (WASAPI "application loopback", Windows 10 2004+ / 11).
#[cfg(windows)]
fn app_backend(pid: u32, fill: bool) -> std::result::Result<Next, String> {
    let _ = wasapi::initialize_mta();
    shared(wasapi::AudioClient::new_application_loopback_client(pid, true).map_err(|e| e.to_string())?, fill)
}
/// Son du PC (`Render`) ou microphone (`Capture`), converti par Windows en 48 kHz stereo.
#[cfg(windows)]
fn device_backend(dir: wasapi::Direction) -> std::result::Result<Next, String> {
    let _ = wasapi::initialize_mta();
    let dev = wasapi::get_default_device(&dir).map_err(|e| e.to_string())?;
    shared(dev.get_iaudioclient().map_err(|e| e.to_string())?, false)
}
#[cfg(windows)]
fn game_backend(pid: u32) -> std::result::Result<Next, String> { app_backend(pid, true) }
#[cfg(not(windows))]
fn game_backend(_pid: u32) -> std::result::Result<Next, String> { Err("windows only".into()) }

/// Hors Windows (developpement) : un son de test par source, pour eprouver le melangeur et l'enregistreur sans carte son.
#[cfg(not(windows))]
fn tone(hz: f32) -> Next {
    let (t0, mut n) = (Instant::now(), 0u64);
    Box::new(move || {
        thread::sleep(Duration::from_millis(10));
        let due = (t0.elapsed().as_secs_f64() * 48_000.0) as u64;
        let b = (n..due).flat_map(|i| { let x = ((i as f32 / 48_000.0) * hz * std::f32::consts::TAU).sin() * 0.3; [x, x] }).flat_map(f32::to_le_bytes).collect();
        n = due; b
    })
}

/// Mode 2 : tout le son du PC (loopback du peripherique de sortie par defaut).
fn global_backend(fmt: AudioFormat) -> std::result::Result<(cpal::Stream, Next), String> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    let dev = cpal::default_host().default_output_device().ok_or("aucune sortie audio")?;
    let cfg = dev.default_output_config().map_err(|e| e.to_string())?.config();
    let stream = dev.build_input_stream(
        &cfg,
        move |data: &[f32], _| {
            let mut b = Vec::with_capacity(data.len() * 4);
            for x in data { b.extend_from_slice(&x.to_le_bytes()); }
            let _ = tx.send(b);
        },
        |e| eprintln!("[audio] {e}"),
        None,
    ).map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    let silence = vec![0u8; (fmt.rate as usize / 10) * fmt.channels as usize * 4];
    Ok((stream, Box::new(move || rx.recv_timeout(Duration::from_millis(100)).unwrap_or_else(|_| silence.clone()))))
}

fn run(src: Source, fmt: AudioFormat, ready: mpsc::Sender<std::result::Result<(), String>>,
       sock_rx: mpsc::Receiver<TcpStream>, stop: Arc<AtomicBool>) {
    let mut _keep: Option<cpal::Stream> = None; // le flux cpal doit vivre dans ce thread
    let mut next: Next = match src {
        Source::Game(pid) => match game_backend(pid) {
            Ok(b) => b,
            Err(e) => { let _ = ready.send(Err(e)); return; }
        },
        Source::Global => match global_backend(fmt) {
            Ok((s, b)) => { _keep = Some(s); b }
            Err(e) => { let _ = ready.send(Err(e)); return; }
        },
    };
    let _ = ready.send(Ok(()));

    let mut sock: Option<TcpStream> = None;
    while !stop.load(Ordering::Relaxed) {
        while let Ok(s) = sock_rx.try_recv() { sock = Some(s); } // derniere connexion ffmpeg
        let chunk = next();
        if chunk.is_empty() { continue; }
        if let Some(s) = sock.as_mut() {
            if s.write_all(&chunk).is_err() { sock = None; }
        }
    }
}

/* ---------- melange de plusieurs sources ---------- */
#[derive(Clone, Debug, PartialEq)]
pub enum Input { /** Processus connu : indispensable, son echec annule le melange. */ Pid(u32), /** Application par nom d'executable : attendue si elle n'est pas lancee, reprise si elle redemarre. */ App(String), System, Mic }
#[derive(Clone, Debug)]
pub struct Track { pub id: String, pub input: Input, pub gain: f32 }
/// Niveau d'une source, pour l'affichage. `state` vide : tout va bien.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Level { pub id: String, pub peak: f32, pub state: String }

struct Line { id: String, gain: f32, q: VecDeque<f32>, primed: bool, peak: f32, state: String }
type Lines = Arc<Mutex<Vec<Line>>>;
fn lines(l: &Lines) -> MutexGuard<'_, Vec<Line>> { l.lock().unwrap_or_else(|e| e.into_inner()) }

/// Avance gardee avant de jouer une source qui reprend (ms), et retard maximal tolere : au-dela, le plus ancien est jete.
const PRIME: usize = 48_000 * 30 / 1000 * 2;
const MAX_LAG: usize = 48_000 * 250 / 1000 * 2;

/// Melange `samples` valeurs entrelacees. Une source en retard donne du silence, jamais un blocage des autres.
fn mix(ls: &mut [Line], samples: usize) -> Vec<f32> {
    let mut out = vec![0f32; samples];
    for l in ls {
        if l.q.len() > MAX_LAG { let cut = (l.q.len() - PRIME) & !1; l.q.drain(..cut); }
        if !l.primed { if l.q.len() < PRIME { continue; } l.primed = true; }
        let n = l.q.len().min(samples);
        for (o, x) in out.iter_mut().zip(l.q.drain(..n)) { let v = x * l.gain; *o += v; l.peak = l.peak.max(v.abs()); }
        if n < samples { l.primed = false; }
    }
    for o in &mut out { *o = o.clamp(-1.0, 1.0); }
    out
}

fn open_input(i: &Input) -> std::result::Result<Next, String> {
    #[cfg(windows)]
    return match i {
        Input::Pid(p) => app_backend(*p, false),
        Input::App(exe) => app_backend(super::sources::pid_of(exe).ok_or("en attente de l'application")?, false),
        Input::System => device_backend(wasapi::Direction::Render),
        Input::Mic => device_backend(wasapi::Direction::Capture).map_err(|_| "micro indisponible ou bloqué par Windows (Paramètres > Confidentialité > Microphone)".into()),
    };
    #[cfg(not(windows))]
    return match i { Input::Pid(_) => Ok(tone(300.0)), Input::App(x) if x == "absente.exe" => Err("en attente de l'application".into()), Input::App(_) => Ok(tone(600.0)), Input::System => Ok(tone(900.0)), Input::Mic => Ok(tone(1200.0)) };
}

/// Un fil par source : ouvre, lit, et recommence si l'application se ferme ou si le peripherique change.
fn feed(at: usize, input: Input, ls: Lines, stop: Arc<AtomicBool>, first: mpsc::Sender<std::result::Result<(), String>>) {
    let mut first = Some(first);
    while !stop.load(Ordering::Relaxed) {
        let pid = if let Input::App(x) = &input { super::sources::pid_of(x) } else { None };
        match open_input(&input) {
            Ok(mut next) => {
                if let Some(f) = first.take() { let _ = f.send(Ok(())); }
                lines(&ls)[at].state.clear();
                let mut check = Instant::now();
                while !stop.load(Ordering::Relaxed) {
                    let b = next();
                    if !b.is_empty() { lines(&ls)[at].q.extend(b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))); }
                    // l'application s'est fermee ou a redemarre : son ancien flux resterait muet pour toujours
                    if pid.is_some() && check.elapsed() > Duration::from_secs(3) {
                        check = Instant::now();
                        if let Input::App(x) = &input { if super::sources::pid_of(x) != pid { break; } }
                    }
                }
            }
            Err(e) => { lines(&ls)[at].state = e.clone(); if let Some(f) = first.take() { let _ = f.send(Err(e)); } }
        }
        for _ in 0..20 { if stop.load(Ordering::Relaxed) { return; } thread::sleep(Duration::from_millis(100)); }
    }
}

/// Horloge du melange : ecrit exactement 48 000 images par seconde vers ffmpeg, quoi que fassent les sources.
fn mixer(ls: Lines, sock_rx: mpsc::Receiver<TcpStream>, stop: Arc<AtomicBool>) {
    let mut sock: Option<TcpStream> = None;
    let (mut t0, mut sent) = (Instant::now(), 0u64);
    while !stop.load(Ordering::Relaxed) {
        while let Ok(s) = sock_rx.try_recv() { sock = Some(s); (t0, sent) = (Instant::now(), 0); }
        thread::sleep(Duration::from_millis(10));
        let due = (t0.elapsed().as_secs_f64() * 48_000.0) as u64;
        let out = mix(&mut lines(&ls), (due - sent) as usize * 2);
        sent = due;
        if let Some(s) = sock.as_mut() {
            let b: Vec<u8> = out.iter().flat_map(|x| x.to_le_bytes()).collect();
            if s.write_all(&b).is_err() { sock = None; }
        }
    }
}

pub struct AudioCapture {
    pub fmt: AudioFormat,
    /// true = audio du jeu isole ; false = audio global
    pub isolated: bool,
    stop: Arc<AtomicBool>,
    sock_tx: mpsc::Sender<TcpStream>,
    thread: Option<JoinHandle<()>>,
    feeds: Vec<JoinHandle<()>>,
    lines: Lines,
}

impl AudioCapture {
    /// Mode "jeu" : tente l'isolation, sinon repli sur l'audio global (isolated = false).
    /// `extra` : applications ajoutees au son du jeu. Vide = chemin d'origine, sans melangeur.
    pub fn open(mode: AudioMode, pid: Option<u32>, extra: &[Track]) -> Result<Self> {
        if mode == AudioMode::Game {
            if let Some(pid) = pid {
                if !extra.is_empty() {
                    let mut t = vec![Track { id: "game".into(), input: Input::Pid(pid), gain: 1.0 }];
                    t.extend(extra.iter().cloned());
                    match Self::mixed(t) { Ok(a) => return Ok(a), Err(e) => crate::applog::line(&format!("son d'applications en plus du jeu impossible : {e:#}")) }
                }
                match Self::spawn(Source::Game(pid), GAME_FMT, true) {
                    Ok(a) => return Ok(a),
                    Err(e) => eprintln!("[audio] isolation du jeu impossible : {e:#}"),
                }
            }
        }
        Self::spawn(Source::Global, default_format()?, false)
    }

    /// Melange de plusieurs sources. Echoue seulement si une source indispensable (`Pid`) ne s'ouvre pas ; les autres affichent leur etat.
    pub fn mixed(tracks: Vec<Track>) -> Result<Self> {
        let ls: Lines = Arc::new(Mutex::new(tracks.iter().map(|t| Line { id: t.id.clone(), gain: t.gain.clamp(0.0, 2.0), q: VecDeque::new(), primed: false, peak: 0.0, state: "ouverture".into() }).collect()));
        let stop = Arc::new(AtomicBool::new(false));
        let (sock_tx, sock_rx) = mpsc::channel();
        let (mut feeds, mut must) = (Vec::new(), Vec::new());
        for (i, t) in tracks.into_iter().enumerate() {
            let (tx, rx) = mpsc::channel();
            if matches!(t.input, Input::Pid(_)) { must.push(rx); }
            let (l, s) = (ls.clone(), stop.clone());
            feeds.push(thread::spawn(move || feed(i, t.input, l, s, tx)));
        }
        let (l, s) = (ls.clone(), stop.clone());
        let me = Self { fmt: GAME_FMT, isolated: true, stop, sock_tx, thread: Some(thread::spawn(move || mixer(l, sock_rx, s))), feeds, lines: ls };
        for rx in must {   // en cas d'erreur `me` est libere : tous les fils s'arretent
            match rx.recv_timeout(Duration::from_secs(4)) { Ok(Ok(())) => {} Ok(Err(e)) => bail!("{e}"), Err(_) => bail!("delai depasse a l'initialisation audio") }
        }
        Ok(me)
    }
    /// Niveau de chaque source depuis le dernier appel.
    pub fn levels(&self) -> Vec<Level> {
        lines(&self.lines).iter_mut().map(|l| Level { id: l.id.clone(), peak: std::mem::take(&mut l.peak).min(1.0), state: l.state.clone() }).collect()
    }

    fn spawn(src: Source, fmt: AudioFormat, isolated: bool) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = mpsc::channel();
        let (sock_tx, sock_rx) = mpsc::channel();
        let flag = stop.clone();
        let thread = thread::spawn(move || run(src, fmt, ready_tx, sock_rx, flag));
        match ready_rx.recv_timeout(Duration::from_secs(4)) {
            Ok(Ok(())) => Ok(Self { fmt, isolated, stop, sock_tx, thread: Some(thread), feeds: Vec::new(), lines: Default::default() }),
            Ok(Err(e)) => { let _ = thread.join(); bail!("{e}") }
            Err(_) => { stop.store(true, Ordering::Relaxed); bail!("delai depasse a l'initialisation audio") }
        }
    }

    /// Branche la connexion TCP vers ffmpeg (peut etre rappelee si ffmpeg est relance).
    pub fn attach(&self, sock: TcpStream) { let _ = self.sock_tx.send(sock); }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() { let _ = t.join(); }
        for t in self.feeds.drain(..) { let _ = t.join(); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(gain: f32, q: Vec<f32>) -> Line { Line { id: "x".into(), gain, q: q.into(), primed: false, peak: 0.0, state: String::new() } }
    #[test]
    fn melange_borne_et_ne_bloque_jamais() {
        let mut l = [line(0.5, vec![0.4; PRIME]), line(1.0, vec![0.1; 4])];   // la 2e n'a pas encore assez d'avance
        let o = mix(&mut l, 8);
        assert!(o.len() == 8 && o.iter().all(|x| (x - 0.2).abs() < 1e-6) && (l[0].peak - 0.2).abs() < 1e-6 && l[1].q.len() == 4);
        // deux sources fortes : jamais de depassement
        let mut l = [line(2.0, vec![0.9; PRIME]), line(2.0, vec![0.9; PRIME])];
        assert!(mix(&mut l, 8).iter().all(|x| *x == 1.0));
        // source qui s'arrete : du silence, puis il faut de nouveau un peu d'avance (pas de hachage)
        let mut l = [line(1.0, vec![0.5; PRIME])];
        let o = mix(&mut l, PRIME + 4);
        assert!(o[PRIME - 1] == 0.5 && o[PRIME] == 0.0 && !l[0].primed);
        // retard accumule : rattrape
        let mut l = [line(1.0, vec![0.5; MAX_LAG + 1000])];
        mix(&mut l, 0);
        assert!(l[0].q.len() <= PRIME + 1);
        assert_eq!(mix(&mut [], 4), vec![0.0; 4]);
    }
    #[test]
    fn source_absente_signalee_sans_bloquer_les_autres() {
        if cfg!(windows) { return; }
        let t = |id: &str, input| Track { id: id.into(), input, gain: 1.0 };
        let a = AudioCapture::mixed(vec![t("a", Input::Pid(1)), t("b", Input::App("absente.exe".into()))]).unwrap();
        thread::sleep(Duration::from_millis(400));
        let l = a.levels();
        assert!(l[0].peak > 0.2 && l[0].state.is_empty() && l[1].peak == 0.0 && l[1].state.contains("attente"), "{l:?}");
    }
}
