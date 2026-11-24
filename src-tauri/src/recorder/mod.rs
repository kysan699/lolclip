mod audio;

use std::{path::{Path, PathBuf}, process::Stdio, time::{Duration, Instant}};
use anyhow::{bail, Result};
use audio::{AudioCapture, AudioFormat};
use tokio::{io::AsyncWriteExt, process::{Child, Command}, sync::OnceCell, time::timeout};

#[derive(Clone, Copy, Debug)]
pub enum Encoder { Nvenc, Amf, Qsv, Software }

pub struct RecorderConfig { pub fps: u32, pub bitrate_k: u32, pub monitor: u32 }
impl Default for RecorderConfig {
    fn default() -> Self { Self { fps: 60, bitrate_k: 12_000, monitor: 0 } }
}

static ENCODER: OnceCell<Encoder> = OnceCell::const_new();

pub fn ffmpeg_cmd() -> Command {
    let mut c = Command::new(crate::ffmpeg::path());
    #[cfg(windows)]
    c.creation_flags(0x0800_0000 | 0x0000_4000); // sans fenetre | priorite reduite
    c
}

fn strs(v: &[&str]) -> Vec<String> { v.iter().map(|s| s.to_string()).collect() }

/// Filtre de capture + options d'encodeur. Les images restent sur le GPU.
fn pipeline(enc: Encoder, c: &RecorderConfig) -> (String, Vec<&'static str>) {
    let grab = format!("ddagrab=output_idx={}:framerate={}:draw_mouse=0", c.monitor, c.fps);
    match enc {
        Encoder::Nvenc => (grab, vec!["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "cbr"]),
        Encoder::Amf => (grab, vec!["-c:v", "h264_amf", "-usage", "lowlatency", "-quality", "balanced", "-rc", "cbr"]),
        Encoder::Qsv => (format!("{grab},hwmap=derive_device=qsv,format=qsv"),
                         vec!["-c:v", "h264_qsv", "-preset", "veryfast"]),
        Encoder::Software => (format!("{grab},hwdownload,format=bgra,format=yuv420p"),
                              vec!["-c:v", "libx264", "-preset", "ultrafast"]),
    }
}

struct AudioIn { fmt: AudioFormat, port: u16 }

fn args(enc: Encoder, c: &RecorderConfig, out: &Path, au: Option<&AudioIn>) -> Vec<String> {
    let (vf, enc_args) = pipeline(enc, c);
    let mut a = strs(&["-hide_banner", "-loglevel", "error", "-y"]);
    if let Some(x) = au {
        a.extend(strs(&["-f", "f32le"]));
        a.extend([
            "-ar".to_string(), x.fmt.rate.to_string(),
            "-ac".to_string(), x.fmt.channels.to_string(),
            "-i".to_string(), format!("tcp://127.0.0.1:{}?listen=1", x.port),
        ]);
    }
    a.push("-filter_complex".into());
    a.push(format!("{vf}[v]"));
    a.extend(strs(&["-map", "[v]"]));
    if au.is_some() {
        a.extend(strs(&["-map", "0:a", "-c:a", "aac", "-b:a", "160k", "-af", "aresample=async=1:first_pts=0"]));
    } else {
        a.push("-an".into());
    }
    a.extend(enc_args.into_iter().map(String::from));
    a.extend([
        "-b:v".to_string(), format!("{}k", c.bitrate_k),
        "-g".to_string(), c.fps.to_string(),
        "-movflags".to_string(), "+frag_keyframe+empty_moov+default_base_moof".to_string(),
        out.to_string_lossy().into_owned(),
    ]);
    a
}

/// Teste la chaine complete (capture -> encodeur) pour choisir le bon encodeur.
async fn probe(enc: Encoder, c: &RecorderConfig) -> bool {
    let (vf, ea) = pipeline(enc, c);
    ffmpeg_cmd()
        .args(["-v", "error", "-filter_complex"]).arg(format!("{vf}[v]")).args(["-map", "[v]"]).args(ea)
        .args(["-frames:v", "10", "-f", "null", "-"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .status().await.map(|s| s.success()).unwrap_or(false)
}

async fn encoder(c: &RecorderConfig) -> Encoder {
    *ENCODER.get_or_init(|| async {
        for e in [Encoder::Nvenc, Encoder::Amf, Encoder::Qsv] {
            if probe(e, c).await { return e; }
        }
        Encoder::Software
    }).await
}

pub async fn init() { let _ = encoder(&RecorderConfig::default()).await; }

async fn connect(port: u16) -> Result<std::net::TcpStream> {
    for _ in 0..50 {
        if let Ok(s) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            let s = s.into_std()?;
            s.set_nonblocking(false)?;
            s.set_nodelay(true)?;
            return Ok(s);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    bail!("ffmpeg n'ecoute pas sur le port audio {port}")
}

pub struct Recorder { child: Child, started: Instant, log: PathBuf, audio: Option<AudioCapture> }

impl Recorder {
    pub async fn start(c: &RecorderConfig, out: &Path) -> Result<Self> {
        let enc = encoder(c).await;
        let log = out.with_extension("log");

        let au = match audio::default_format() {
            Ok(fmt) => {
                let port = std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?.port();
                Some(AudioIn { fmt, port })
            }
            Err(e) => { eprintln!("[audio] desactive : {e:#}"); None }
        };

        let started = Instant::now();
        let mut child = ffmpeg_cmd()
            .args(args(enc, c, out, au.as_ref()))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::from(std::fs::File::create(&log)?))
            .kill_on_drop(true)
            .spawn()?;

        let audio = match &au {
            Some(x) => Some(AudioCapture::start(connect(x.port).await?, x.fmt)),
            None => None,
        };

        tokio::time::sleep(Duration::from_millis(500)).await;
        if let Some(st) = child.try_wait()? {
            bail!("ffmpeg arrete immediatement ({st}), voir {}", log.display());
        }
        Ok(Self { child, started, log, audio })
    }

    pub fn elapsed(&self) -> Duration { self.started.elapsed() }

    pub async fn stop(mut self) -> Result<f64> {
        let dur = self.started.elapsed().as_secs_f64();
        if let Some(mut stdin) = self.child.stdin.take() {
            let _ = stdin.write_all(b"q").await;
            let _ = stdin.flush().await;
        }
        if timeout(Duration::from_secs(10), self.child.wait()).await.is_err() {
            let _ = self.child.kill().await;
        }
        drop(self.audio.take());
        let _ = std::fs::remove_file(&self.log);
        Ok(dur)
    }
}

/// Remux sans re-encodage -> MP4 classique (duree connue, lecture/seek instantanes).
pub async fn finalize(video: &Path) {
    let tmp = video.with_extension("tmp.mp4");
    let ok = ffmpeg_cmd()
        .args(["-y", "-v", "error", "-i"]).arg(video)
        .args(["-c", "copy", "-movflags", "+faststart"]).arg(&tmp)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .status().await.map(|s| s.success()).unwrap_or(false);
    if !(ok && std::fs::rename(&tmp, video).is_ok()) { let _ = std::fs::remove_file(&tmp); }
}
