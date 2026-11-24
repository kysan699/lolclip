use std::{
    io::Write,
    net::TcpStream,
    sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc},
    thread::{self, JoinHandle},
    time::Duration,
};
use anyhow::{anyhow, bail, Result};
use cpal::{traits::{DeviceTrait, HostTrait, StreamTrait}, SampleFormat};

#[derive(Clone, Copy, Debug)]
pub struct AudioFormat { pub rate: u32, pub channels: u16 }

/// Format du peripherique de sortie par defaut (WASAPI partage = f32).
pub fn default_format() -> Result<AudioFormat> {
    let dev = cpal::default_host().default_output_device().ok_or_else(|| anyhow!("aucune sortie audio"))?;
    let cfg = dev.default_output_config()?;
    if cfg.sample_format() != SampleFormat::F32 { bail!("format audio non supporte: {:?}", cfg.sample_format()); }
    Ok(AudioFormat { rate: cfg.sample_rate().0, channels: cfg.channels() })
}

pub struct AudioCapture { stop: Arc<AtomicBool>, thread: Option<JoinHandle<()>> }

impl AudioCapture {
    pub fn start(mut sock: TcpStream, fmt: AudioFormat) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let thread = thread::spawn(move || {
            let (tx, rx) = mpsc::channel::<Vec<u8>>();
            let stream = (|| -> Result<cpal::Stream> {
                let dev = cpal::default_host().default_output_device().ok_or_else(|| anyhow!("aucune sortie"))?;
                let cfg = dev.default_output_config()?.config();
                // build_input_stream sur un peripherique de SORTIE = loopback WASAPI (son du systeme)
                let s = dev.build_input_stream(
                    &cfg,
                    move |data: &[f32], _| {
                        let mut b = Vec::with_capacity(data.len() * 4);
                        for x in data { b.extend_from_slice(&x.to_le_bytes()); }
                        let _ = tx.send(b);
                    },
                    |e| eprintln!("[audio] {e}"),
                    None,
                )?;
                s.play()?;
                Ok(s)
            })();
            let _stream = match stream { Ok(s) => s, Err(e) => { eprintln!("[audio] {e:#}"); return; } };

            // Le loopback n'emet rien quand le systeme est silencieux : on injecte du silence
            // pour que ffmpeg ne bloque pas le muxage.
            let silence = vec![0u8; (fmt.rate as usize / 10) * fmt.channels as usize * 4];
            while !flag.load(Ordering::Relaxed) {
                let chunk = match rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(c) => c,
                    Err(mpsc::RecvTimeoutError::Timeout) => silence.clone(),
                    Err(_) => break,
                };
                if sock.write_all(&chunk).is_err() { break; }
            }
        });
        Self { stop, thread: Some(thread) }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() { let _ = t.join(); }
    }
}
