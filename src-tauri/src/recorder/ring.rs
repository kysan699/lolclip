//! Tampon circulaire sur disque du mode « Moments seulement » : ffmpeg ecrit des morceaux de `SEG` secondes, les plus vieux sont effaces. (agent `player`)
//! Les temps sont ceux de la video (0 = premiere image).
//!
//! Deux horloges : `list.csv` part du tout premier paquet, qui est du SON (l'AAC commence 21 ms avant l'image). Il ne sert donc qu'a choisir les
//! morceaux ; l'instant exact d'une image vient de son horodatage dans le morceau (90 kHz), compte depuis celui de la premiere image.
//! Les morceaux d'un meme ffmpeg ont des horodatages continus : ils sont envoyes bout a bout a ffmpeg par son entree. Le demuxer `concat` recalerait
//! chaque morceau sur une duree estimee (derive du son) et demanderait une liste de chemins a echapper.
use std::{collections::VecDeque, io::{ErrorKind, Read, Seek, SeekFrom}, path::{Path, PathBuf}, process::Stdio, sync::Mutex, time::Duration};
use tokio::{io::AsyncWriteExt, time::{sleep, timeout}};
use crate::{applog, ffmpeg, fsutil::{blocking, io_msg}};

/// Duree d'un morceau (s). Une image-cle tombe toutes les 0,5 s : chaque morceau commence sur l'une d'elles.
pub const SEG: u32 = 2;
/// Horloge MPEG-TS, et avance que ffmpeg ajoute a tous les horodatages (`muxdelay`) par rapport a `list.csv`.
const HZ: f64 = 90_000.0;
const LEAD: f64 = 1.4;
/// Tolerance sur un instant (s) : bien moins qu'une image.
const EPS: f64 = 0.002;
const PKT: usize = 188;

/// Morceau termine, temps de la video.
#[derive(Debug, Clone)] struct Piece { path: PathBuf, start: f64, end: f64, bytes: u64 }
impl Piece {
    fn there(&self) -> bool { std::fs::metadata(&self.path).is_ok_and(|m| m.is_file() && m.len() >= PKT as u64) }
}
#[derive(Default)] struct State {
    /// Octets de `list.csv` deja lus : seules les nouvelles lignes le sont ensuite.
    at: u64,
    pieces: VecDeque<Piece>,
    /// Morceaux perimes encore ouverts par un autre programme (antivirus) : reessayes a chaque passage.
    stuck: Vec<(PathBuf, u64)>,
    /// Horodatage de la premiere image, lu avant que le premier morceau soit efface.
    first: Option<i64>,
    /// Morceau en cours d'ecriture.
    live: Option<PathBuf>,
}
pub struct Ring { dir: PathBuf, st: Mutex<State> }
/// Clip ecrit : instant reel de sa premiere image et duree (s).
#[derive(Debug, Clone, Copy, PartialEq)] pub struct Saved { pub start: f64, pub len: f64 }

/* ---------- lecture directe des morceaux (paquets MPEG-TS de 188 octets) ---------- */
#[derive(Debug, Clone, Copy)] struct Frame { /** Numero du paquet ou elle commence. */ at: usize, pts: i64, key: bool, pid: u16 }
fn pid(p: &[u8]) -> u16 { u16::from(p[1] & 31) << 8 | u16::from(p[2]) }
/// Images (ordre de decodage) et presence de son. None : fichier abime ou coupe.
fn scan(b: &[u8]) -> Option<(Vec<Frame>, bool)> {
    let (mut v, mut sound) = (Vec::new(), false);
    if b.is_empty() || b.len() % PKT != 0 { return None; }
    for (at, p) in b.chunks_exact(PKT).enumerate() {
        if p[0] != 0x47 { return None; }
        if p[1] & 0x40 == 0 || p[3] & 0x10 == 0 { continue; }   // pas un debut d'image ou de son
        let extra = p[3] & 0x20 != 0;
        let Some(h) = p.get(4 + if extra { 1 + usize::from(p[4]) } else { 0 }..).filter(|h| h.len() >= 14 && h[..3] == [0, 0, 1]) else { continue };
        if h[3] & 0xE0 == 0xC0 { sound = true; }
        if h[3] & 0xF0 != 0xE0 || h[7] & 0x80 == 0 { continue; }
        let t = |i: usize| i64::from(h[i]);
        v.push(Frame { at, pts: (t(9) >> 1 & 7) << 30 | t(10) << 22 | (t(11) >> 1) << 15 | t(12) << 7 | t(13) >> 1, key: extra && p[4] > 0 && p[5] & 0x40 != 0, pid: pid(p) });
    }
    (!v.is_empty()).then_some((v, sound))
}
/// Lit un morceau ; un fichier retenu un instant par un autre programme est reessaye.
fn read(p: &Path) -> Option<Vec<u8>> {
    for n in 0..4 {
        if n > 0 { std::thread::sleep(Duration::from_millis(100)); }
        match std::fs::read(p) { Ok(b) => return Some(b), Err(e) if e.kind() == ErrorKind::NotFound => return None, _ => {} }
    }
    None
}
/// Efface ; vrai si le fichier n'est plus la.
fn gone(p: &Path) -> bool { std::fs::remove_file(p).map_or_else(|e| e.kind() == ErrorKind::NotFound, |()| true) }

/// Coupe exacte : premiere image gardee (paquet, horodatage), premier paquet d'image refuse dans le dernier morceau, duree.
#[derive(Debug, Clone, Copy)] struct Cut { pid: u16, from: usize, pts: i64, stop: usize, len: f64, sound: bool }
/// Err : numero (0 = premier, 1 = dernier) du morceau inutilisable.
fn cut(a: &Path, z: &Path, zero: i64, start: f64, end: f64) -> Result<Cut, usize> {
    let time = |f: &Frame| (f.pts - zero) as f64 / HZ;
    let (fa, sa) = read(a).and_then(|b| scan(&b)).ok_or(0usize)?;
    let k = *fa.iter().rev().find(|f| f.key && time(f) <= start + EPS).or_else(|| fa.iter().find(|f| f.key)).ok_or(0usize)?;
    let (fz, sz) = if a == z { (fa, sa) } else { read(z).and_then(|b| scan(&b)).ok_or(1usize)? };
    // ordre de decodage : l'image qui depasse la fin precede celles qui dependent d'elle, s'arreter la ne laisse aucun trou
    let stop = fz.iter().find(|f| f.at > if a == z { k.at } else { 0 } && time(f) >= end - EPS).map_or(usize::MAX, |f| f.at);
    let last = fz.iter().filter(|f| f.at < stop).map(|f| f.pts).max().ok_or(1usize)?;
    let mut t: Vec<i64> = fz.iter().map(|f| f.pts).collect();
    t.sort_unstable();
    let mut d: Vec<i64> = t.windows(2).map(|w| w[1] - w[0]).collect();
    d.sort_unstable();
    let frame = d.get(d.len() / 2).copied().unwrap_or(1500);
    Ok(Cut { pid: k.pid, from: k.at, pts: k.pts, stop, len: (last + frame - k.pts) as f64 / HZ, sound: sa || sz })
}
/// Morceau pret a etre envoye : images hors de la coupe retirees, compteurs de continuite recolles d'un morceau a l'autre. Le son reste entier.
fn feed(p: &Path, c: &Cut, first: bool, last: bool, cc: &mut [u8]) -> Option<Vec<u8>> {
    let b = read(p).filter(|b| !b.is_empty() && b.len() % PKT == 0)?;
    let mut o = Vec::with_capacity(b.len());
    for (i, p) in b.chunks_exact(PKT).enumerate() {
        if p[0] != 0x47 { return None; }
        let id = pid(p);
        if id == c.pid && (first && i < c.from || last && i >= c.stop) { continue; }
        let n = &mut cc[usize::from(id)];
        if p[3] & 0x10 != 0 { *n = (*n + 1) & 15; }
        o.extend_from_slice(p);
        let at = o.len() - PKT + 3;
        o[at] = p[3] & 0xF0 | *n;
    }
    Some(o)
}

enum Stop { /** Morceau devenu illisible en route (rang dans la suite). */ Bad(usize), Msg(String) }
/// Fichier de travail : retire quoi qu'il arrive (echec, annulation). Une fois renomme, il n'y a plus rien a retirer.
struct Tmp(PathBuf);
impl Drop for Tmp { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }

/// Recolle `run` dans `tmp` (MP4), sans reencoder.
async fn write(run: &[Piece], c: Cut, tmp: &Path) -> Result<(), Stop> {
    let mut cmd = super::ffmpeg_cmd();
    // horodatages d'origine, ramenes a 0 sur la premiere image ; le son d'avant est ecarte (`copypriorss`), celui d'apres coupe par `-t`
    cmd.args(["-hide_banner", "-v", "error", "-nostats", "-y", "-copyts", "-itsoffset", &format!("-{:.6}", c.pts as f64 / HZ), "-f", "mpegts", "-i", "pipe:0", "-map", "0:v:0"]);
    if c.sound { cmd.args(["-map", "0:a:0?"]); }
    cmd.args(["-c", "copy", "-copypriorss", "0", "-t", &format!("{:.6}", c.len), "-movflags", "+faststart", "-f", "mp4"]).arg(tmp);
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true).spawn()
        .map_err(|_| Stop::Msg("ffmpeg.exe est introuvable à côté de lolclip.exe".into()))?;
    let Some(mut to) = child.stdin.take() else { return Err(Stop::Msg("ffmpeg ne répond pas".into())) };
    let send = async move {
        let mut cc = vec![15u8; 8192];
        for (i, p) in run.iter().enumerate() {
            let (path, first, last) = (p.path.clone(), i == 0, i + 1 == run.len());
            let (b, back) = blocking(move || { let b = feed(&path, &c, first, last, &mut cc); Ok((b, cc)) }).await.map_err(Stop::Msg)?;
            cc = back;
            let Some(b) = b else { return Err(Stop::Bad(i)) };
            if to.write_all(&b).await.is_err() { break; }   // ffmpeg s'est arrete : son message dit pourquoi
        }
        let _ = to.shutdown().await;
        Ok(())   // `to` ferme ici : fin du flux
    };
    let both = async { let (s, o) = tokio::join!(send, child.wait_with_output()); s.map(|()| o) };
    let o = timeout(Duration::from_secs(120), both).await.map_err(|_| Stop::Msg("le disque est trop lent, l'écriture a été abandonnée".into()))??;
    if o.as_ref().is_ok_and(|o| o.status.success()) { return Ok(()); }
    let why = o.map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string()).unwrap_or_default();
    applog::line(&format!("clip du tampon : {}", why.lines().last().unwrap_or("échec sans détail")));
    Err(Stop::Msg(if why.contains("No space left") { "Disque plein : libère de la place pour sauvegarder" } else { "les images du tampon n'ont pas pu être assemblées" }.into()))
}

/// Controle : H.264, duree attendue, son present s'il l'etait, une image decodable au debut et a la fin.
async fn valid(f: &Path, c: &Cut) -> bool {
    for at in [0.0, (c.len - 0.7).max(0.0)] {
        let r = super::ffmpeg_cmd().args(["-hide_banner", "-nostats", "-ss", &format!("{at:.3}"), "-i"]).arg(f).args(["-map", "0:v:0", "-frames:v", "1", "-f", "framecrc", "-"])
            .stdin(Stdio::null()).kill_on_drop(true).output();
        let Ok(Ok(o)) = timeout(Duration::from_secs(30), r).await else { return false };
        let info = String::from_utf8_lossy(&o.stderr);
        if !(info.contains("Video: h264") && info.contains("Audio: aac") == c.sound && ffmpeg::duration(&info).is_some_and(|d| (d - c.len).abs() < 0.25)) { return false; }
        if !(o.status.success() && String::from_utf8_lossy(&o.stdout).lines().any(|l| l.starts_with("0,"))) { return false; }
    }
    true
}

/// Debut de la suite sans trou qui se termine au morceau `z`, sans remonter plus loin que `start`.
fn run_from(p: &[Piece], z: usize, start: f64) -> usize {
    let mut a = z;
    while a > 0 && p[a].start > start + EPS && (p[a].start - p[a - 1].end).abs() < 0.05 { a -= 1; }
    a
}

impl Ring {
    /// Cree le dossier (vide s'il existait).
    pub fn new(dir: &Path) -> std::io::Result<Self> { let _ = std::fs::remove_dir_all(dir); std::fs::create_dir_all(dir)?; Ok(Self { dir: dir.into(), st: Mutex::default() }) }
    /// Sortie a donner a `Recorder::start` : l'extension `.ts` le fait passer en morceaux, avec la liste `list.csv` a cote.
    pub fn pattern(&self) -> PathBuf { self.dir.join("%06d.ts") }

    /// Etat a jour : ajoute les lignes arrivees dans `list.csv` depuis le dernier passage.
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        let mut s = self.st.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(mut f) = std::fs::File::open(self.dir.join("list.csv")) else { return s };
        if f.metadata().is_ok_and(|m| m.len() < s.at) { let stuck = std::mem::take(&mut s.stuck); *s = State { stuck, ..Default::default() }; }   // liste recommencee
        let mut b = Vec::new();
        if f.seek(SeekFrom::Start(s.at)).is_err() || f.read_to_end(&mut b).is_err() { return s; }
        b.truncate(b.iter().rposition(|c| *c == b'\n').map_or(0, |i| i + 1));   // derniere ligne incomplete : au prochain passage
        s.at += b.len() as u64;
        for l in String::from_utf8_lossy(&b).lines() {
            let mut x = l.trim().split(',');
            let (Some(name), Some(Ok(start)), Some(Ok(end))) = (x.next().and_then(|n| Path::new(n).file_name()), x.next().map(str::parse::<f64>), x.next().map(str::parse::<f64>)) else { continue };
            if !(start.is_finite() && end.is_finite() && end > start) { continue; }
            let path = self.dir.join(name);
            s.live = path.file_stem().and_then(|n| n.to_str()?.parse::<u64>().ok()).map(|n| self.dir.join(format!("{:06}.ts", n + 1)));
            s.pieces.push_back(Piece { bytes: std::fs::metadata(&path).map_or(0, |m| m.len()), path, start, end });
        }
        if s.first.is_none() && !s.pieces.is_empty() {
            let mut head = Vec::new();
            if std::fs::File::open(self.dir.join("000000.ts")).and_then(|f| f.take((PKT * 8192) as u64).read_to_end(&mut head)).is_ok() { s.first = scan(&head).map(|x| x.0[0].pts); }
        }
        s
    }
    /// Morceaux presents sur le disque (temps de la video) et horodatage de la premiere image.
    fn pieces(&self) -> (Vec<Piece>, i64) {
        let s = self.state();
        let zero = s.first.unwrap_or((LEAD * HZ).round() as i64);
        let off = zero as f64 / HZ - LEAD;
        (s.pieces.iter().filter(|p| p.there()).map(|p| Piece { start: (p.start - off).max(0.0), end: p.end - off, ..p.clone() }).collect(), zero)
    }

    /// Passage disponible : [debut du plus vieux morceau, fin du dernier morceau termine]. S'il y a un trou, seulement ce qui le suit.
    pub fn span(&self) -> Option<(f64, f64)> {
        let (p, _) = self.pieces();
        let z = p.len().checked_sub(1)?;
        Some((p[run_from(&p, z, f64::NEG_INFINITY)].start, p[z].end))
    }
    /// Efface les morceaux entierement avant `keep_from`, puis les plus vieux tant que le tampon depasse `max_bytes`. Renvoie la taille restante.
    pub fn trim(&self, keep_from: f64, max_bytes: u64) -> u64 {
        let mut s = self.state();
        let off = s.first.map_or(0.0, |f| f as f64 / HZ - LEAD);
        s.stuck.retain(|x| !gone(&x.0));
        let mut total = s.pieces.iter().map(|p| p.bytes).chain(s.stuck.iter().map(|x| x.1)).sum::<u64>() + s.live.as_ref().and_then(|p| std::fs::metadata(p).ok()).map_or(0, |m| m.len());
        while s.pieces.front().is_some_and(|p| p.end - off <= keep_from || total > max_bytes) {
            let Some(p) = s.pieces.pop_front() else { break };
            if gone(&p.path) { total -= p.bytes; } else { s.stuck.push((p.path, p.bytes)); }
        }
        total
    }
    /// Recolle [start, end] sans reencoder dans `out` (MP4). Ce qui n'est plus (ou pas encore) dans le tampon est rogne, pas refuse.
    /// Un trou n'est jamais saute : le clip est la suite continue qui mene a `end`. Il commence sur l'image-cle juste avant `start`.
    pub async fn save(&self, start: f64, end: f64, out: &Path) -> Result<Saved, String> {
        if !(start.is_finite() && end.is_finite() && end - start > EPS) { return Err("passage vide".into()); }
        let (mut p, zero) = self.pieces();
        if p.is_empty() { return Err("le tampon est encore vide".into()); }
        let tmp = Tmp(self.dir.join(format!("{}.part", out.file_stem().unwrap_or_default().to_string_lossy())));   // dans le tampon : efface avec lui apres un plantage
        loop {
            let z = p.iter().rposition(|x| x.start < end - EPS && x.end > start + EPS).ok_or("ce passage n'est plus dans le tampon")?;
            let a = run_from(&p, z, start);
            let (pa, pz) = (p[a].path.clone(), p[z].path.clone());
            // un morceau illisible devient un trou : on recommence avec ce qui reste
            let c = match blocking(move || Ok(cut(&pa, &pz, zero, start, end))).await? { Ok(c) => c, Err(i) => { p.remove(if i == 0 { a } else { z }); continue } };
            match write(&p[a..=z], c, &tmp.0).await { Ok(()) => {} Err(Stop::Bad(i)) => { p.remove(a + i); continue } Err(Stop::Msg(m)) => return Err(m) }
            if !valid(&tmp.0, &c).await { return Err("le clip assemblé n'a pas passé la vérification".into()); }
            if let Some(d) = out.parent() { std::fs::create_dir_all(d).map_err(|e| io_msg(&e))?; }
            let mut n = 0;
            while let Err(e) = std::fs::rename(&tmp.0, out) { n += 1; if n > 10 { return Err(io_msg(&e)); } sleep(Duration::from_millis(100)).await; }   // antivirus
            return Ok(Saved { start: (c.pts - zero) as f64 / HZ, len: c.len });
        }
    }
}
impl Drop for Ring { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); } }

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{models::Settings, normalize, recorder::{args, connect, free_port, ffmpeg_cmd, audio::AudioFormat, AudioIn, Encoder, RecorderConfig}};
    use std::io::Write;

    /// Vraie commande de l'enregistreur (`args`, son recu par TCP). Chaque image porte son numero en binaire (12 bandes) et un flash de 50 ms par seconde ;
    /// un bip de 50 ms tombe au meme instant. `bf` : images B, comme peuvent en produire les encodeurs materiels. None : pas de ffmpeg ici.
    async fn film(name: &str, secs: u32, fps: u32, sound: bool, bf: bool) -> Option<Ring> {
        let (r, mut ch) = shoot(name, secs, fps, sound, bf, "").await?;
        assert!(ch.wait().await.unwrap().success());
        Some(r)
    }
    async fn shoot(name: &str, secs: u32, fps: u32, sound: bool, bf: bool, speed: &str) -> Option<(Ring, tokio::process::Child)> {
        ffmpeg_cmd().arg("-version").stdout(Stdio::null()).status().await.ok()?;
        let r = Ring::new(&std::env::temp_dir().join(format!("lolclip_ring_{}_{name}", std::process::id()))).unwrap();
        let mut c = RecorderConfig::from_settings(&Settings::default());
        (c.fps, c.bitrate_k) = (fps, 3000);
        let bits: String = (0..12).map(|k| format!("drawbox=x={}:y=0:w=16:h=48:c=white:t=fill:enable='mod(floor(n/{}),2)',", k * 16, 1 << k)).collect();
        let g = format!("color=black:s=192x96:r={fps}:d={secs},{speed}{bits}drawbox=x=0:y=48:w=192:h=48:c=white:t=fill:enable='lt(mod(t+0.001,1),0.05)',format=yuv420p[v]");
        let au = AudioIn { fmt: AudioFormat { rate: 48000, channels: 2 }, port: free_port().unwrap() };
        let mut a = args(g, Encoder::Software, &c, &r.pattern(), sound.then_some(&au));
        if bf { let n = a.len() - 1; a.splice(n..n, ["-bf", "2", "-x264-params", "b-adapt=0"].map(String::from)); }
        let mut ch = ffmpeg_cmd().args(a).stdin(Stdio::null()).stdout(Stdio::null()).kill_on_drop(true).spawn().unwrap();
        if sound {
            let mut s = connect(au.port, &mut ch).await.unwrap();
            std::thread::spawn(move || {
                let b: Vec<u8> = (0..48000 * secs).flat_map(|i| { let v = if i % 48000 < 2400 { 0.8 * (f64::from(i) * 0.13).sin() } else { 0.0 } as f32; [v, v] }).flat_map(f32::to_le_bytes).collect();
                let _ = s.write_all(&b);
            });
        }
        Some((r, ch))
    }
    async fn raw(f: &Path, a: &[&str]) -> Vec<u8> {
        let o = ffmpeg_cmd().args(["-v", "error", "-i"]).arg(f).args(a).arg("-").stdin(Stdio::null()).output().await.unwrap();
        assert!(o.status.success() && o.stderr.is_empty(), "{}", String::from_utf8_lossy(&o.stderr));
        o.stdout
    }
    /// Numero (dans la partie) et flash de chaque image decodee.
    async fn frames(f: &Path) -> Vec<(u32, bool)> {
        raw(f, &["-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo"]).await.chunks_exact(192 * 96)
            .map(|p| ((0..12).filter(|k| p[24 * 192 + k * 16 + 8] > 128).map(|k| 1 << k).sum(), p[72 * 192 + 96] > 128)).collect()
    }
    /// Plus grand ecart (ms) entre un flash et son bip.
    async fn sync(f: &Path, v: &[(u32, bool)], fps: u32) -> f64 {
        let a: Vec<f32> = raw(f, &["-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-ac", "1", "-f", "f32le"]).await.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        let (mut beeps, mut quiet) = (Vec::new(), 0);
        for (i, x) in a.iter().enumerate() { if x.abs() > 0.2 { if quiet > 9600 { beeps.push(i as f64 / 48000.0); } quiet = 0; } else { quiet += 1; } }
        let flashes: Vec<f64> = (1..v.len()).filter(|i| v[*i].1 && !v[i - 1].1).map(|i| i as f64 / f64::from(fps)).collect();
        assert!(beeps.len().abs_diff(flashes.len()) <= 1, "{flashes:?} {beeps:?}");
        flashes.iter().map(|t| beeps.iter().map(|b| (b - t).abs()).fold(9.0, f64::min) * 1000.0).fold(0.0, f64::max)
    }
    /// Verifie tout d'un clip : premiere image annoncee, aucune image sautee ou repetee, duree, synchro. Renvoie l'ecart son / image (ms).
    async fn check(f: &Path, s: Saved, fps: u32, sound: bool) -> f64 {
        let (v, r) = (frames(f).await, f64::from(fps));
        assert_eq!(f64::from(v[0].0), (s.start * r).round(), "premiere image : {s:?}");
        assert!((s.start * r - (s.start * r).round()).abs() < 0.01, "{s:?}");
        for (i, x) in v.iter().enumerate() { assert_eq!(x.0, v[0].0 + i as u32, "image sautee"); }
        assert!((v.len() as f64 / r - s.len).abs() < 0.001, "{} images, {s:?}", v.len());
        // conforme pour la bibliotheque : `make` ne reecrit rien, il rend `Ready` (`decide` + decodage)
        let made = normalize::make(f, &f.with_extension("non"), false, &|_| {}, &|| false).await.unwrap();
        assert!(matches!(&made, normalize::Made::Ready(p) if normalize::decide(p, "mp4") == normalize::Plan::Ready && p.audio.is_some() == sound && (p.duration - s.len).abs() < 0.05), "{made:?}");
        let b = std::fs::read(f).unwrap();
        let at = |k: &[u8]| b.windows(4).position(|w| w == k).unwrap();
        assert!(at(b"moov") < at(b"mdat"), "faststart");
        // premier paquet a 0
        let t = String::from_utf8(raw(f, &["-map", "0:v:0", "-c", "copy", "-copyts", "-f", "framecrc"]).await).unwrap();
        let l = t.lines().find(|l| !l.starts_with('#')).unwrap();
        assert_eq!(l.split(',').nth(2).unwrap().trim(), "0", "{l}");
        if sound { sync(f, &v, fps).await } else { 0.0 }
    }
    fn names(r: &Ring) -> Vec<String> { let mut v: Vec<_> = std::fs::read_dir(&r.dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".ts")).collect(); v.sort(); v }
    fn near(a: f64, b: f64) -> bool { (a - b).abs() < 0.03 }

    #[tokio::test]
    async fn debut_exact_et_son_synchronise() {
        for (name, fps, sound, bf) in [("l'été #1 & (jeu)", 60, true, false), ("images b", 60, true, true), ("trente", 30, true, false), ("muet", 60, false, false)] {
            let Some(r) = film(name, 13, fps, sound, bf).await else { return };
            let s = r.span().unwrap();
            assert!(s.0 == 0.0 && near(s.1, 13.0), "{s:?}");
            let (mut worst, mut n) = (0.0f64, 0);
            for (a, b) in [(0.0, 3.0), (3.7, 9.25), (4.0, 8.0), (3.999, 6.001), (5.49, 5.52), (5.5, 7.77), (10.9, 13.0)] {
                let out = r.dir.join("clips à 100% %d/l'as.mp4");
                let c = r.save(a, b, &out).await.unwrap();
                assert!(near(c.start, ((a + EPS) * 2.0).floor() / 2.0), "{a} -> {c:?}");
                let short = b - c.start - c.len;   // images B : la coupe tombe sur l'image de reference precedente
                assert!((-1.001 / f64::from(fps)..=if bf { 0.051 } else { EPS + 1e-6 }).contains(&short), "{b} -> {c:?}");
                worst = worst.max(check(&out, c, fps, sound).await);
                n += 1;
            }
            println!("RING {name} : {n} clips exacts a l'image, ecart son/image max {worst:.1} ms");
            assert!(worst < 40.0, "{name} : {worst} ms");
        }
    }
    /// Un clip dont le contenu est verifie, et son debut / sa fin.
    async fn clip(r: &Ring, a: f64, b: f64) -> (f64, f64) {
        let out = r.dir.join("clip.mp4");
        let s = r.save(a, b, &out).await.unwrap();
        assert!(check(&out, s, 60, true).await < 40.0);
        (s.start, s.start + s.len)
    }
    fn clean(r: &Ring) -> bool { std::fs::read_dir(&r.dir).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".part")) }

    #[tokio::test]
    async fn liste_au_fil_de_l_eau_et_menage() {
        let Some(r) = film("menage", 13, 60, true, false).await else { return };
        let list = r.dir.join("list.csv");
        let all: Vec<String> = std::fs::read_to_string(&list).unwrap().lines().map(String::from).collect();
        assert_eq!(all.len(), 7);
        let put = |t: String| std::fs::write(&list, t).unwrap();
        // liste absente, vide, puis premiere ligne en cours d'ecriture
        std::fs::remove_file(&list).unwrap(); assert_eq!((r.span(), r.trim(9.0, 0) > 0), (None, false));
        put(String::new()); assert_eq!(r.span(), None);
        assert!(r.save(0.0, 2.0, &r.dir.join("x.mp4")).await.unwrap_err().contains("vide") && !r.dir.join("x.mp4").exists());
        put(all[0][..all[0].len() - 3].into()); assert_eq!(r.span(), None);
        // cinq morceaux termines, la sixieme ligne est coupee : le morceau 5 est encore en cours
        put(format!("{}\n{}", all[..5].join("\n"), &all[5][..15]));
        let s = r.span().unwrap(); assert!(s.0 == 0.0 && near(s.1, 10.0), "{s:?}");
        // au-dela de ce qui est termine : rogne a la fin disponible
        let c = clip(&r, 7.2, 30.0).await; assert!(near(c.0, 7.0) && near(c.1, 10.0), "{c:?}");
        // menage : 5,9 est dans le morceau 2 (4 a 6 s), qui reste
        let left = r.trim(5.9, u64::MAX);
        assert_eq!(names(&r)[0], "000002.ts");
        assert_eq!(left, names(&r)[..4].iter().map(|n| std::fs::metadata(r.dir.join(n)).unwrap().len()).sum::<u64>());
        let s = r.span().unwrap(); assert!(near(s.0, 4.0) && near(s.1, 10.0), "{s:?}");
        // debut deja efface : rogne ; l'heure reste exacte alors que le premier morceau n'est plus la
        let c = clip(&r, 1.0, 7.0).await; assert!(near(c.0, 4.0) && near(c.1, 7.0), "{c:?}");
        assert!(r.save(0.0, 3.0, &r.dir.join("x.mp4")).await.unwrap_err().contains("plus dans le tampon"));
        assert!(r.save(5.0, 5.0, &r.dir.join("x.mp4")).await.is_err() && r.save(f64::NAN, 5.0, &r.dir.join("x.mp4")).await.is_err() && r.save(20.0, 25.0, &r.dir.join("x.mp4")).await.is_err());
        // plafond : les plus vieux partent, meme s'ils etaient encore voulus
        let max = left - 1;
        assert!(r.trim(0.0, max) <= max); assert_eq!(names(&r)[0], "000003.ts");
        // plafond impossible a tenir : le morceau en cours (5) n'est jamais touche
        r.trim(0.0, 0); assert_eq!((names(&r), r.span()), (vec!["000005.ts".to_string(), "000006.ts".into()], None));
        // la suite de la ligne coupee arrive : seule elle est lue
        put(format!("{}\n", all[..6].join("\n"))); let s = r.span().unwrap(); assert!(near(s.0, 10.0) && near(s.1, 12.0), "{s:?}");
        assert!(clean(&r));
        let d = r.dir.clone(); drop(r); assert!(!d.exists());
    }
    /// Pendant que ffmpeg ecrit, a vitesse reelle : liste a jour a chaque morceau, menage et clip sans gener l'ecriture.
    #[tokio::test]
    async fn pendant_l_enregistrement() {
        let Some((r, mut ch)) = shoot("direct", 11, 60, true, false, "realtime,").await else { return };
        let (t, mut seen, mut lag) = (std::time::Instant::now(), 0.0, 0.0f64);
        while seen < 7.9 {
            assert!(t.elapsed().as_secs() < 30);
            sleep(Duration::from_millis(100)).await;
            r.trim(t.elapsed().as_secs_f64() - 5.0, u64::MAX);
            if let Some(s) = r.span().filter(|s| s.1 > seen) { seen = s.1; lag = lag.max(t.elapsed().as_secs_f64() - s.1); }
        }
        assert!(ch.try_wait().unwrap().is_none() && r.span().unwrap().0 > 1.9);
        let c = clip(&r, 4.6, 7.3).await; assert!(near(c.0, 4.5) && near(c.1, 7.3), "{c:?}");
        assert!(ch.wait().await.unwrap().success());
        let s = r.span().unwrap(); assert!(near(s.1, 11.0), "{s:?}");
        println!("RING en direct : morceau disponible au plus {lag:.2} s apres sa derniere image");
        assert!(lag < 1.5);
    }
    #[tokio::test]
    async fn trou_fichier_vide_abime_ou_retenu() {
        let Some(r) = film("trou", 13, 60, true, false).await else { return };
        let f = |n: u32| r.dir.join(format!("{n:06}.ts"));
        // morceau 2 (4 a 6 s) disparu : le clip garde la suite qui contient la fin
        let keep = std::fs::read(f(2)).unwrap(); std::fs::remove_file(f(2)).unwrap();
        let s = r.span().unwrap(); assert!(near(s.0, 6.0) && near(s.1, 13.0), "{s:?}");
        let c = clip(&r, 1.0, 9.0).await; assert!(near(c.0, 6.0) && near(c.1, 9.0), "{c:?}");
        // fin demandee dans le trou : ce qui le precede
        let c = clip(&r, 1.0, 5.0).await; assert!(near(c.0, 1.0) && near(c.1, 4.0), "{c:?}");
        // meme regle pour un fichier vide, puis abime (ce qui n'est vu qu'a la lecture)
        for bad in [Vec::new(), vec![7u8; 1880], keep[..keep.len() - 50].to_vec()] {
            std::fs::write(f(2), bad).unwrap();
            let c = clip(&r, 1.0, 9.0).await; assert!(near(c.0, 6.0) && near(c.1, 9.0), "{c:?}");
        }
        // premier et dernier morceaux abimes
        std::fs::write(f(2), &keep).unwrap(); std::fs::write(f(1), vec![7u8; 1880]).unwrap(); std::fs::write(f(4), vec![7u8; 1880]).unwrap();
        let c = clip(&r, 3.0, 9.0).await; assert!(near(c.0, 4.0) && near(c.1, 8.0), "{c:?}");
        // fichier impossible a effacer (ici un dossier du meme nom) : garde en memoire, reessaye au passage suivant
        std::fs::remove_file(f(0)).unwrap(); std::fs::create_dir(f(0)).unwrap();
        let with = r.trim(3.0, u64::MAX); assert!(f(0).exists() && f(1).exists());
        std::fs::remove_dir(f(0)).unwrap(); std::fs::write(f(0), b"x").unwrap();
        assert!(r.trim(3.0, u64::MAX) < with && !f(0).exists());
        // sortie impossible (un dossier occupe la place) : message, rien ne reste
        let out = r.dir.join("pris.mp4"); std::fs::create_dir_all(out.join("x")).unwrap();
        assert!(r.save(6.0, 8.0, &out).await.is_err() && clean(&r));
    }
    /// Une heure de jeu : la liste n'est pas relue en entier.
    #[test]
    fn une_heure_sans_ralentir() {
        let r = Ring::new(&std::env::temp_dir().join(format!("lolclip_ring_{}_heure", std::process::id()))).unwrap();
        let mut l = std::fs::File::create(r.dir.join("list.csv")).unwrap();
        let (t, mut worst) = (std::time::Instant::now(), 0.0f64);
        for n in 0..1800 {
            std::fs::write(r.dir.join(format!("{n:06}.ts")), [0x47u8; 376]).unwrap();
            writeln!(l, "{n:06}.ts,{:.6},{:.6}", n * 2, n * 2 + 2).unwrap();
            let one = std::time::Instant::now();
            let left = r.trim(f64::from(n * 2 - 40), u64::MAX); let s = r.span().unwrap();
            worst = worst.max(one.elapsed().as_secs_f64() * 1e3);
            assert!(left <= 376 * 22 && (s.1 - f64::from(n * 2 + 2)).abs() < 1e-6 && s.1 - s.0 < 44.0);
        }
        println!("RING 1800 morceaux : {:.2} ms par passage en moyenne (ecriture comprise), {worst:.2} ms au pire", t.elapsed().as_secs_f64() * 1e3 / 1800.0);
        assert_eq!(names(&r).len(), 21);
    }
}
