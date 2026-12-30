pub mod audio;
pub mod ring;
pub mod sources;

use std::{path::{Path, PathBuf}, process::Stdio, time::{Duration, Instant}};
use anyhow::{bail, Result};
use audio::{AudioCapture, AudioFormat, Input, Track};
use tokio::{io::AsyncWriteExt, process::{Child, Command}, sync::OnceCell, time::timeout};

use crate::models::{AudioMode, CaptureMode, ColorMode, Settings};

#[derive(Clone, Copy, Debug)]
pub enum Encoder { Nvenc, Amf, Qsv, Software }

#[derive(Clone, Copy, Debug, PartialEq)]
enum Cap { Window, Screen }

pub struct RecorderConfig {
    pub fps: u32, pub bitrate_k: u32, pub monitor: u32,
    pub audio: AudioMode, pub colors: ColorMode, pub capture: CaptureMode,
    /// Applications melangees au son du jeu.
    pub extra: Vec<Track>,
}

impl RecorderConfig {
    pub fn from_settings(s: &Settings) -> Self {
        let (fps, bitrate_k) = s.quality.video();
        Self { fps, bitrate_k, monitor: 0, audio: s.audio, colors: s.colors, capture: s.capture,
            extra: s.extra_audio.iter().map(|x| Track { id: x.exe.clone(), input: Input::App(x.exe.clone()), gain: f32::from(x.gain) / 100.0 }).collect() }
    }
}

static ENCODER: OnceCell<Encoder> = OnceCell::const_new();
static GFX: OnceCell<bool> = OnceCell::const_new();

/// (encodeur detecte, capture de fenetre disponible) : None tant que la detection n'est pas finie.
pub fn status() -> (Option<String>, Option<bool>) {
    (ENCODER.get().map(|e| format!("{e:?}")), GFX.get().copied())
}

pub fn ffmpeg_cmd() -> Command {
    let mut c = Command::new(crate::ffmpeg::path());
    #[cfg(windows)]
    c.creation_flags(0x0800_0000 | 0x0000_4000); // sans fenetre | priorite reduite
    c
}

fn strs(v: &[&str]) -> Vec<String> { v.iter().map(|s| s.to_string()).collect() }

/// Conversion explicite en Rec.709 (voir `graph`).
fn exact(src: &str) -> String {
    format!("{src},hwdownload,format=bgra,scale=w=trunc(iw/2)*2:h=trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv:flags=bilinear,format=nv12[v]")
}

/// Graphe video complet, termine par [v].
///
/// COULEURS : en mode "exact", la conversion RVB -> YUV est faite explicitement (matrice Rec.709,
/// plage limitee "tv") au lieu de laisser l'encodeur deviner. C'est l'absence de cette etape et
/// de balises de couleur qui rend une video "delavee". La capture est en 8 bits SDR.
fn graph(cap: Cap, enc: Encoder, colors: ColorMode, c: &RecorderConfig) -> String {
    if cfg!(not(windows)) { return format!("testsrc=s=640x360:r={},realtime,format=yuv420p[v]", c.fps); }   // developpement : mire
    let src = match cap {
        // Capture de la FENETRE du jeu uniquement (Windows.Graphics.Capture), sans curseur.
        Cap::Window => format!(
            "gfxcapture=window_exe='^League of Legends.exe$':capture_cursor=0:max_framerate={f},fps={f}", f = c.fps),
        // Repli : l'ecran entier (Desktop Duplication), 8 bits.
        Cap::Screen => format!("ddagrab=output_idx={}:framerate={}:draw_mouse=0", c.monitor, c.fps),
    };
    let exact = exact(&src);
    match (colors, enc) {
        (ColorMode::Fast, Encoder::Nvenc | Encoder::Amf) => format!("{src}[v]"),
        (ColorMode::Fast, Encoder::Qsv) => format!("{src},hwmap=derive_device=qsv,format=qsv[v]"),
        _ => exact,
    }
}

fn enc_args(enc: Encoder) -> Vec<&'static str> {
    match enc {
        Encoder::Nvenc => vec!["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "cbr"],
        Encoder::Amf => vec!["-c:v", "h264_amf", "-usage", "lowlatency", "-quality", "balanced", "-rc", "cbr"],
        Encoder::Qsv => vec!["-c:v", "h264_qsv", "-preset", "veryfast"],
        Encoder::Software => vec!["-c:v", "libx264", "-preset", "ultrafast"],
    }
}

/// Options de l'encodeur materiel detecte, reutilisees pour l'export des Shorts.
pub fn export_encoder() -> Vec<&'static str> {
    enc_args(ENCODER.get().copied().unwrap_or(Encoder::Software))
}

/// Le format du son brut est donne : ffmpeg ne doit pas l'analyser. Sans ces options il lisait d'abord jusqu'a 1 s de son avant de lancer
/// l'image, et le son arrivait en retard sur la video (0,4 s mesuree sur de vraies parties).
const RAW_NOW: [&str; 4] = ["-analyzeduration", "0", "-probesize", "32"];

struct AudioIn { fmt: AudioFormat, port: u16 }

fn args(graph: String, enc: Encoder, c: &RecorderConfig, out: &Path, au: Option<&AudioIn>) -> Vec<String> {
    let mut a = strs(&["-hide_banner", "-loglevel", "error", "-y"]);
    if let Some(x) = au {
        a.extend(strs(&RAW_NOW));
        a.extend(strs(&["-f", "f32le"]));
        a.extend([
            "-ar".to_string(), x.fmt.rate.to_string(),
            "-ac".to_string(), x.fmt.channels.to_string(),
            "-i".to_string(), format!("tcp://127.0.0.1:{}?listen=1", x.port),
        ]);
    }
    a.extend(["-filter_complex".to_string(), graph]);
    a.extend(strs(&["-map", "[v]"]));
    if au.is_some() {
        a.extend(strs(&["-map", "0:a", "-c:a", "aac", "-b:a", "160k", "-af", "aresample=async=1:first_pts=0"]));
    } else {
        a.push("-an".into());
    }
    a.extend(enc_args(enc).into_iter().map(String::from));
    // Balises de couleur : les lecteurs interpretent la video en Rec.709 / plage limitee.
    a.extend(strs(&["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]));
    a.extend([
        "-b:v".to_string(), format!("{}k", c.bitrate_k),
        "-g".to_string(), (c.fps / 2).to_string(), // image-cle toutes les 0,5 s : seek et scrubbing plus rapides
    ]);
    if out.extension().is_some_and(|x| x == "ts") {   // tampon circulaire (ring.rs) : morceaux reguliers et leur liste
        a.extend(strs(&["-f", "segment", "-segment_format", "mpegts", "-segment_time"]));
        a.extend([ring::SEG.to_string(), "-segment_list".into(), out.with_file_name("list.csv").to_string_lossy().into_owned(), "-segment_list_type".into(), "csv".into()]);
    } else { a.extend(strs(&["-movflags", "+frag_keyframe+empty_moov+default_base_moof"])); }
    // en morceaux, le nom est un modele : un « % » du dossier de l'utilisateur doit etre double
    a.push(match (out.extension().is_some_and(|x| x == "ts"), out.parent(), out.file_name()) {
        (true, Some(d), Some(n)) => Path::new(&d.to_string_lossy().replace('%', "%%")).join(n).to_string_lossy().into_owned(),
        _ => out.to_string_lossy().into_owned(),
    });
    a
}

/// Teste la chaine complete (capture ecran -> conversion -> encodeur).
async fn probe(enc: Encoder, c: &RecorderConfig) -> bool {
    ffmpeg_cmd()
        .args(["-v", "error", "-filter_complex"]).arg(graph(Cap::Screen, enc, ColorMode::Exact, c))
        .args(["-map", "[v]"]).args(enc_args(enc))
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

/// Ce ffmpeg sait-il capturer une fenetre ? (filtre gfxcapture, FFmpeg 8.1+)
async fn has_gfx() -> bool {
    *GFX.get_or_init(|| async {
        ffmpeg_cmd().args(["-hide_banner", "-filters"]).stdin(Stdio::null()).output().await
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("gfxcapture")).unwrap_or(false)
    }).await
}

pub async fn init() {
    let c = RecorderConfig::from_settings(&Settings::default());
    let _ = has_gfx().await;
    let _ = encoder(&c).await;
}

fn free_port() -> Result<u16> { Ok(std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?.port()) }

async fn connect(port: u16, child: &mut Child) -> Option<std::net::TcpStream> {
    for _ in 0..50 {
        if child.try_wait().ok().flatten().is_some() { return None; } // ffmpeg s'est arrete
        if let Ok(s) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            let s = s.into_std().ok()?;
            s.set_nonblocking(false).ok()?;
            s.set_nodelay(true).ok()?;
            return Some(s);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

/// Delai (s) entre `t0` et la premiere image, deduit de l'avancement annonce par ffmpeg : heure recue moins duree ecrite, au plus juste.
type FirstFrame = std::sync::Arc<std::sync::Mutex<Option<f64>>>;
fn first_frame(out: tokio::process::ChildStdout, t0: Instant) -> FirstFrame {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let r: FirstFrame = Default::default();
    let w = r.clone();
    tokio::spawn(async move {
        let mut l = BufReader::new(out).lines();   // lu jusqu'au bout : un tuyau plein bloquerait ffmpeg
        while let Ok(Some(x)) = l.next_line().await {
            let Some(us) = x.strip_prefix("out_time_us=").and_then(|v| v.parse::<f64>().ok()).filter(|v| *v > 0.0) else { continue };
            let at = t0.elapsed().as_secs_f64();
            if at > 8.0 { continue; }
            let d = at - us / 1e6;
            let mut g = w.lock().unwrap_or_else(|e| e.into_inner());
            *g = Some(g.map_or(d, |o: f64| o.min(d)));
        }
    });
    r
}

pub struct Recorder { child: Child, started: Instant, log: PathBuf, audio: Option<AudioCapture>, first: FirstFrame }

impl Recorder {
    pub async fn start(c: &RecorderConfig, out: &Path, pid: Option<u32>) -> Result<Self> {
        let enc = encoder(c).await;
        let gfx = has_gfx().await;
        let ts = out.extension().is_some_and(|x| x == "ts");
        let log = out.with_file_name(if ts { "ffmpeg.log".into() } else { format!("{}.log", out.file_stem().unwrap_or_default().to_string_lossy()) });

        // Source audio choisie dans les reglages, ouverte pour CET enregistrement.
        let (mode, p, extra) = (c.audio, pid, c.extra.clone());
        let audio = tokio::task::spawn_blocking(move || AudioCapture::open(mode, p, &extra)).await?
            .map_err(|e| crate::applog::line(&format!("audio désactivé : {e:#}"))).ok();

        // Tentatives, de la plus precise a la plus sure.
        let mut attempts = Vec::new();
        if c.capture == CaptureMode::Window && gfx { attempts.push((Cap::Window, c.colors)); }
        attempts.push((Cap::Screen, c.colors));
        if c.colors == ColorMode::Fast { attempts.push((Cap::Screen, ColorMode::Exact)); }

        let mut last = String::new();
        for (cap, colors) in attempts {
            let au = match &audio { Some(a) => Some(AudioIn { fmt: a.fmt, port: free_port()? }), None => None };
            let started = Instant::now();
            let mut child = ffmpeg_cmd()
                .args(["-progress", "pipe:1", "-stats_period", "0.1"])
                .args(args(graph(cap, enc, colors, c), enc, c, out, au.as_ref()))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::from(std::fs::File::create(&log)?))
                .kill_on_drop(true)
                .spawn()?;

            let first = child.stdout.take().map(|o| first_frame(o, started)).unwrap_or_default();
            if let (Some(a), Some(x)) = (&audio, &au) {
                if let Some(s) = connect(x.port, &mut child).await { a.attach(s); }
            }
            tokio::time::sleep(Duration::from_millis(1200)).await;
            if child.try_wait()?.is_none() {
                return Ok(Self { child, started, log, audio, first });
            }
            last = std::fs::read_to_string(&log).unwrap_or_default();
            crate::applog::line(&format!("capture {cap:?}/{colors:?} échouée : {}", last.trim()));
        }
        bail!("ffmpeg n'a pas démarré ({}) : {}", log.display(), last.trim())
    }

    /// Delai mesure entre le lancement et la premiere image (None : pas encore connu ou invraisemblable).
    pub fn latency(&self) -> Option<f64> { self.first.lock().ok().and_then(|g| *g).filter(|d| (0.0..3.0).contains(d)) }
    pub fn elapsed(&self) -> Duration { self.started.elapsed() }
    /// ffmpeg tourne-t-il encore ? Il peut mourir en cours de partie (pilote, disque, capture perdue).
    pub fn alive(&mut self) -> bool { matches!(self.child.try_wait(), Ok(None)) }
    /// Dernieres lignes du journal de ffmpeg (a lire avant `stop`, qui l'efface).
    pub fn log_tail(&self) -> String { crate::applog::tail(&self.log, 600).trim().to_string() }
    pub fn started(&self) -> Instant { self.started }

    /// Some(true) = audio du jeu isole ; Some(false) = repli sur l'audio global ; None = pas d'audio.
    pub fn audio_isolated(&self) -> Option<bool> { self.audio.as_ref().map(|a| a.isolated) }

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

/* ---------- enregistreur manuel (capture.rs) ---------- */
/// Image a enregistrer. `id` : identifiant Windows de la fenetre ou de l'ecran.
#[derive(Clone, Debug, PartialEq)]
pub enum Picture { Window(u64), Screen { id: u64, idx: u32 } }

fn picture_graph(p: &Picture, gfx: bool, fps: u32) -> String {
    if cfg!(not(windows)) { return format!("testsrc=s=640x360:r={fps},realtime,format=yuv420p[v]"); }   // developpement : mire
    exact(&match p {
        Picture::Window(h) => format!("gfxcapture=hwnd={h}:capture_cursor=1:max_framerate={fps},fps={fps}"),
        Picture::Screen { id, .. } if gfx => format!("gfxcapture=hmonitor={id}:capture_cursor=1:max_framerate={fps},fps={fps}"),
        Picture::Screen { idx, .. } => format!("ddagrab=output_idx={idx}:framerate={fps}:draw_mouse=1"),
    })
}

/// Un morceau d'enregistrement : ffmpeg ne sait pas se mettre en pause, chaque reprise ecrit donc un nouveau morceau.
pub struct Part { child: Child, log: PathBuf }
impl Part {
    /// `audio` reste ouvert d'un morceau a l'autre. Sans image : fichier son (AAC).
    pub async fn start(c: &RecorderConfig, pic: Option<&Picture>, audio: Option<&AudioCapture>, out: &Path) -> Result<Self> {
        let log = out.with_extension("log");
        let au = match audio { Some(a) => Some(AudioIn { fmt: a.fmt, port: free_port()? }), None => None };
        let a = match pic {
            Some(p) => { let mut a = args(picture_graph(p, has_gfx().await, c.fps), encoder(c).await, c, out, au.as_ref()); a.insert(a.len() - 1, "-shortest".into()); a }   // fenetre fermee : le son ne continue pas seul
            None => {
                let x = au.as_ref().ok_or_else(|| anyhow::anyhow!("rien à enregistrer"))?;
                let mut a = strs(&["-hide_banner", "-loglevel", "error", "-y", "-analyzeduration", "0", "-probesize", "32", "-f", "f32le", "-ar"]);
                a.extend([x.fmt.rate.to_string(), "-ac".into(), x.fmt.channels.to_string(), "-i".into(), format!("tcp://127.0.0.1:{}?listen=1", x.port)]);
                a.extend(strs(&["-c:a", "aac", "-b:a", "192k", "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "1000000", "-f", "mp4"]));
                a.push(out.to_string_lossy().into_owned());
                a
            }
        };
        let mut child = ffmpeg_cmd().args(a).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::from(std::fs::File::create(&log)?)).kill_on_drop(true).spawn()?;
        if let (Some(a), Some(x)) = (audio, &au) { if let Some(s) = connect(x.port, &mut child).await { a.attach(s); } }
        tokio::time::sleep(Duration::from_millis(500)).await;
        let mut me = Self { child, log };
        if !me.alive() { let why = me.why(); let _ = std::fs::remove_file(&me.log); bail!("{why}"); }
        Ok(me)
    }
    pub fn alive(&mut self) -> bool { matches!(self.child.try_wait(), Ok(None)) }
    /// Fin normale (fenetre fermee) ou panne : dernieres lignes de ffmpeg, vide si tout va bien.
    pub fn why(&self) -> String { crate::applog::tail(&self.log, 400).trim().to_string() }
    pub async fn stop(mut self) {
        if let Some(mut i) = self.child.stdin.take() { let _ = i.write_all(b"q").await; let _ = i.flush().await; }
        if timeout(Duration::from_secs(10), self.child.wait()).await.is_err() { let _ = self.child.kill().await; }
        let _ = std::fs::remove_file(&self.log);
    }
}
pub async fn window_capture() -> bool { has_gfx().await }

#[cfg(test)]
mod tests {
    use super::*;
    /// Le son ne doit plus retarder l'image, et le delai mesure doit etre juste (la video dure « arret - delai »).
    #[tokio::test]
    async fn image_sans_attendre_le_son() {
        if cfg!(windows) || ffmpeg_cmd().arg("-version").stdout(Stdio::null()).status().await.is_err() { return; }
        let out = std::env::temp_dir().join(format!("lolclip_av_{}.mp4", std::process::id()));
        let c = RecorderConfig::from_settings(&Settings::default());
        let a = AudioCapture::mixed(vec![Track { id: "x".into(), input: Input::Mic, gain: 1.0 }]).unwrap();
        let port = free_port().unwrap();
        let t0 = Instant::now();
        let mut ch = ffmpeg_cmd().args(["-progress", "pipe:1", "-stats_period", "0.1"]).args(args(picture_graph(&Picture::Window(1), true, 60), Encoder::Software, &c, &out, Some(&AudioIn { fmt: a.fmt, port })))
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().unwrap();
        let f = first_frame(ch.stdout.take().unwrap(), t0);
        a.attach(connect(port, &mut ch).await.unwrap());
        let attached = t0.elapsed().as_secs_f64();
        tokio::time::sleep(Duration::from_millis(3000)).await;
        let stop = t0.elapsed().as_secs_f64();
        ch.stdin.take().unwrap().write_all(b"q").await.unwrap();
        let _ = ch.wait().await;
        let len = crate::ffmpeg::duration(&crate::ffmpeg::info(&out).await.unwrap()).unwrap();
        let lat = f.lock().unwrap().unwrap();
        assert!(lat - attached < 0.3, "l'image attend le son : {lat} {attached}");
        assert!((stop - lat - len).abs() < 0.35, "delai mal mesure : {stop} {lat} {len}");
        let _ = std::fs::remove_file(out);
    }
    #[test]
    fn graphe_selon_la_source() {
        if cfg!(not(windows)) { return; }
        assert!(picture_graph(&Picture::Window(42), true, 60).starts_with("gfxcapture=hwnd=42:"));
        assert!(picture_graph(&Picture::Screen { id: 7, idx: 1 }, true, 30).contains("hmonitor=7") && picture_graph(&Picture::Screen { id: 7, idx: 1 }, false, 30).contains("output_idx=1"));
    }
}
