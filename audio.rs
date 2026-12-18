use std::{
    collections::VecDeque,
    io::Write,
    net::TcpStream,
    sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc},
    thread::{self, JoinHandle},
    time::Duration,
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

/// Mode 1 : audio du processus du jeu uniquement (WASAPI "application loopback", Windows 10 2004+ / 11).
fn game_backend(pid: u32) -> std::result::Result<Next, String> {
    use wasapi::*;
    let _ = initialize_mta();
    let fmt = WaveFormat::new(32, 32, &SampleType::Float, 48_000, 2, None);
    let mut client = AudioClient::new_application_loopback_client(pid, true).map_err(|e| e.to_string())?;
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
    client.initialize_client(&fmt, &Direction::Capture, &mode).map_err(|e| e.to_string())?;
    let ev = client.set_get_eventhandle().map_err(|e| e.to_string())?;
    let cap = client.get_audiocaptureclient().map_err(|e| e.to_string())?;
    client.start_stream().map_err(|e| e.to_string())?;

    let silence = vec![0u8; 4_800 * 2 * 4]; // 100 ms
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

pub struct AudioCapture {
    pub fmt: AudioFormat,
    /// true = audio du jeu isole ; false = audio global
    pub isolated: bool,
    stop: Arc<AtomicBool>,
    sock_tx: mpsc::Sender<TcpStream>,
    thread: Option<JoinHandle<()>>,
}

impl AudioCapture {
    /// Mode "jeu" : tente l'isolation, sinon repli sur l'audio global (isolated = false).
    pub fn open(mode: AudioMode, pid: Option<u32>) -> Result<Self> {
        if mode == AudioMode::Game {
            if let Some(pid) = pid {
                match Self::spawn(Source::Game(pid), GAME_FMT, true) {
                    Ok(a) => return Ok(a),
                    Err(e) => eprintln!("[audio] isolation du jeu impossible : {e:#}"),
                }
            }
        }
        Self::spawn(Source::Global, default_format()?, false)
    }

    fn spawn(src: Source, fmt: AudioFormat, isolated: bool) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = mpsc::channel();
        let (sock_tx, sock_rx) = mpsc::channel();
        let flag = stop.clone();
        let thread = thread::spawn(move || run(src, fmt, ready_tx, sock_rx, flag));
        match ready_rx.recv_timeout(Duration::from_secs(4)) {
            Ok(Ok(())) => Ok(Self { fmt, isolated, stop, sock_tx, thread: Some(thread) }),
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
    }
}
