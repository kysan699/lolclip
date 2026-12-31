//! Replays toujours en MP4 lisible (H.264 8 bits + AAC). Toute video deposee dans le dossier des replays (racine) ou dans `Clips\` est
//! controlee une fois ; si elle n'est pas conforme elle est reemballee (sans perte) ou convertie, VERIFIEE, puis mise en place.
//! L'original part dans `originals\` : jamais supprime ici. Un fichier conforme ou en echec n'est pas repris tant qu'il ne change pas (`conversion.json`).
use std::{collections::{BTreeMap, HashMap}, io::{Read, Seek, SeekFrom}, path::{Path, PathBuf}, process::Stdio, sync::{atomic::{AtomicBool, Ordering}, Mutex, MutexGuard}, time::{Duration, UNIX_EPOCH}};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::{applog, ffmpeg, fsutil::{checked_in, clean_stem, io_msg, unique_path, write_atomic}, lol::session, models::GameMeta, project, recorder::ffmpeg_cmd, storage, AppState};

pub const VIDEO_EXT: [&str; 14] = ["mp4", "mov", "webm", "mkv", "m4v", "avi", "flv", "ts", "m2ts", "mts", "wmv", "mpg", "mpeg", "3gp"];
pub const ORIGINALS: &str = "originals";
pub const PART: &str = "mp4part";   // fichier de travail : invisible dans la bibliotheque
const REGISTRY: &str = "conversion.json";

pub fn ext(p: &Path) -> String { p.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase() }
pub fn is_video(p: &Path) -> bool { VIDEO_EXT.contains(&ext(p).as_str()) }

/* ---------- controle ---------- */
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Probe { pub mp4: bool, pub duration: f64, pub video: String, pub pix: String, pub fps: f64, pub audio: Option<String>, /** MP4 en fragments : duree et deplacement peu fiables. */ pub fragmented: bool, /** Fichier coupe avant la fin annoncee. */ pub truncated: bool }

/// Lit la sortie de `ffmpeg -i`. None : aucune image dans ce fichier.
fn parse(txt: &str) -> Option<Probe> {
    let after = |l: &str, k: &str| l.split(k).nth(1).map(|s| s.trim().to_string());
    let word = |s: &str| s.split(|c: char| !(c.is_alphanumeric() || c == '_')).next().unwrap_or("").to_string();
    let v = txt.lines().filter(|l| !l.contains("attached pic")).find_map(|l| after(l, "Video:"))?;
    // « h264 (High) (avc1 / 0x31), yuv420p(tv, bt709), 1920x1080, 60 fps » : le format d'image suit la premiere virgule hors parentheses
    let (mut depth, mut cut) = (0, v.len());
    for (i, c) in v.char_indices() { match c { '(' => depth += 1, ')' => depth -= 1, ',' if depth == 0 => { cut = i; break } _ => {} } }
    Some(Probe {
        mp4: txt.lines().find(|l| l.starts_with("Input #0")).is_some_and(|l| l.contains("mp4")),
        duration: ffmpeg::duration(txt).filter(|d| d.is_finite()).unwrap_or(0.0),
        video: word(&v), pix: word(v[cut..].trim_start_matches(',').trim()),
        fps: v.split(',').find_map(|t| t.trim().strip_suffix(" fps")?.trim().parse().ok()).unwrap_or(0.0),
        audio: txt.lines().find_map(|l| after(l, "Audio:")).map(|a| word(&a)), ..Default::default()
    })
}

/// (fragmente, coupe) d'apres les blocs de premier niveau d'un MP4, sans lire la video.
fn boxes(p: &Path) -> (bool, bool) {
    let Ok(mut f) = std::fs::File::open(p) else { return (false, false) };
    let Ok(len) = f.metadata().map(|m| m.len()) else { return (false, false) };
    let (mut at, mut n, mut frag) = (0u64, 0, false);
    while at + 8 <= len && n < 64 {
        let mut h = [0u8; 16];
        if f.seek(SeekFrom::Start(at)).is_err() || f.read_exact(&mut h[..8]).is_err() { break; }
        let mut size = u64::from(u32::from_be_bytes([h[0], h[1], h[2], h[3]]));
        if size == 1 { if f.read_exact(&mut h[8..]).is_err() { return (frag, true); } size = u64::from_be_bytes(h[8..].try_into().unwrap_or_default()); }
        if size == 0 { return (frag, false); }   // « jusqu'a la fin du fichier »
        if &h[4..8] == b"moof" { frag = true; }
        if size < 8 { break; }
        match at.checked_add(size) { Some(e) if e <= len => at = e, _ => return (frag, true) }
        n += 1;
    }
    (frag, false)
}

async fn probe(p: &Path) -> Result<Option<Probe>, Fail> {
    let txt = ffmpeg::info(p).await.ok_or(Fail::NoFfmpeg)?;
    Ok(parse(&txt).map(|mut x| { if x.mp4 { (x.fragmented, x.truncated) = boxes(p); } x }))
}

/// Ce qu'il faut faire d'une video. `Remux` : image gardee telle quelle, sans perte.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Plan { Ready, Remux, Transcode }
pub fn decide(p: &Probe, extension: &str) -> Plan {
    if !(p.video == "h264" && matches!(p.pix.as_str(), "yuv420p" | "yuvj420p")) { return Plan::Transcode; }
    let audio = p.audio.as_deref().map_or(true, |a| a == "aac");
    if extension == "mp4" && p.mp4 && audio && p.duration > 0.0 && !p.fragmented && !p.truncated { Plan::Ready } else { Plan::Remux }
}

/// Decode reellement une image au debut et une vers la fin (le son peut depasser l'image de quelques secondes : marge).
async fn decodes(p: &Path, duration: f64) -> bool {
    for at in [0.0, (duration - (duration * 0.05).max(6.0)).max(0.0)] {
        let o = ffmpeg_cmd().args(["-v", "error", "-ss", &format!("{at:.3}"), "-i"]).arg(p).args(["-map", "0:V:0", "-frames:v", "1", "-f", "framecrc", "-"])
            .stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output().await;
        if !o.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l.starts_with("0,"))) { return false; }
    }
    true
}

/* ---------- conversion ---------- */
#[derive(Debug, PartialEq)]
pub enum Fail { NoFfmpeg, /** Interrompu par l'appelant (annulation, partie en cours). */ Stopped, Bad(String) }
impl Fail {
    pub fn text(&self) -> String {
        match self { Fail::NoFfmpeg => "Conversion impossible : ffmpeg.exe est introuvable à côté de lolclip.exe. Décompresse de nouveau tout le zip.".into(), Fail::Stopped => "Annulé".into(), Fail::Bad(m) => m.clone() }
    }
}

async fn run(src: &Path, out: &Path, p: &Probe, plan: Plan, progress: &(dyn Fn(f64) + Sync), stop: &(dyn Fn() -> bool + Sync)) -> Result<(), Fail> {
    let mut c = ffmpeg_cmd();
    c.args(["-v", "error", "-nostats", "-progress", "pipe:1", "-y", "-fflags", "+genpts", "-i"]).arg(src).args(["-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn"]);
    if plan == Plan::Transcode {
        // images par seconde constantes : l'editeur avance image par image
        let fps = if (10.0..=60.0).contains(&p.fps) { p.fps } else { 60.0 };
        c.args(["-r", &format!("{fps}"), "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-force_key_frames", "expr:gte(t,n_forced*0.5)"]);
    } else { c.args(["-c:v", "copy"]); }
    if p.audio.as_deref() == Some("aac") && plan == Plan::Remux { c.args(["-c:a", "copy"]); } else { c.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2"]); }
    c.args(["-movflags", "+faststart", "-f", "mp4"]).arg(out);
    let mut child = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn().map_err(|_| Fail::NoFfmpeg)?;
    let err = child.stderr.take().map(|mut e| tokio::spawn(async move { let mut b = Vec::new(); let _ = e.read_to_end(&mut b).await; String::from_utf8_lossy(&b).into_owned() }));
    if let Some(o) = child.stdout.take() {
        let mut lines = BufReader::new(o).lines();
        loop {
            tokio::select! {
                l = lines.next_line() => match l {
                    Ok(Some(l)) => if let Some(us) = l.strip_prefix("out_time_us=").and_then(|x| x.parse::<f64>().ok()) { if p.duration > 0.0 { progress((us / 1e6 / p.duration).clamp(0.0, 1.0)); } },
                    _ => break,
                },
                _ = tokio::time::sleep(Duration::from_millis(200)) => {}
            }
            if stop() { let _ = child.kill().await; return Err(Fail::Stopped); }
        }
    }
    let ok = child.wait().await.is_ok_and(|s| s.success());
    let txt = match err { Some(h) => h.await.unwrap_or_default(), None => String::new() };
    if ok { return Ok(()); }
    if txt.contains("No space left") { return Err(Fail::Bad("Disque plein : libère de la place, puis réessaie".into())); }
    applog::line(&format!("conversion MP4 : {}", txt.trim().lines().last().unwrap_or("échec sans détail")));
    Err(Fail::Bad("Conversion impossible : la vidéo est abîmée ou son format n'est pas pris en charge".into()))
}

/// Verifie le fichier produit : conforme, decodable, meme duree et son conserve. Une source coupee peut etre plus courte que prevu.
async fn verify(out: &Path, src: &Probe) -> Result<Probe, Fail> {
    let bad = || Fail::Bad("La vidéo convertie n'a pas passé la vérification".into());
    let o = probe(out).await?.ok_or_else(bad)?;
    let same = src.duration <= 0.0 || src.truncated && o.duration >= 1.0 || (o.duration - src.duration).abs() <= (src.duration * 0.02).max(1.0);
    if decide(&o, "mp4") == Plan::Ready && same && o.audio.is_some() == src.audio.is_some() && decodes(out, o.duration).await { Ok(o) } else { Err(bad()) }
}

/// Controle rapide d'une video exportee : MP4 H.264 + AAC complet, bonne duree, images du debut et de la fin decodables.
/// ffmpeg introuvable ou occupe : pas de verdict, l'export est garde.
pub async fn check_export(out: &Path, total: f64) -> Result<(), String> {
    let p = match probe(out).await { Ok(Some(p)) => p, Ok(None) => return Err("La vidéo exportée est illisible : réessaie".into()), Err(_) => return Ok(()) };
    if decide(&p, "mp4") != Plan::Ready || (p.duration - total).abs() > (total * 0.02).max(1.0) || !decodes(out, p.duration).await {
        applog::line(&format!("export refusé au contrôle : {p:?}, attendu {total:.1} s"));
        return Err("La vidéo exportée n'a pas passé la vérification : réessaie".into());
    }
    Ok(())
}

#[derive(Debug)]
pub enum Made { /** Deja conforme : rien n'a ete ecrit. */ Ready(Probe), /** `out` contient le MP4 verifie. */ Written { info: Probe, partial: bool } }

/// Controle `src` et, s'il n'est pas conforme, ecrit un MP4 verifie dans `out`. `src` n'est jamais modifie ; `out` est retire en cas d'echec.
pub async fn make(src: &Path, out: &Path, force: bool, progress: &(dyn Fn(f64) + Sync), stop: &(dyn Fn() -> bool + Sync)) -> Result<Made, Fail> {
    let p = probe(src).await?.ok_or_else(|| Fail::Bad("Vidéo illisible : fichier abîmé, incomplet ou sans image".into()))?;
    let mut plan = decide(&p, &ext(src));
    if plan == Plan::Ready { if !force && decodes(src, p.duration).await { return Ok(Made::Ready(p)); } plan = if force { Plan::Transcode } else { Plan::Remux }; }
    let need = std::fs::metadata(src).map_or(0, |m| m.len());
    if out.parent().and_then(storage::free_space).is_some_and(|f| f < need + need / 10) { return Err(Fail::Bad(format!("Pas assez de place : il faut {} libres pour convertir cette vidéo", storage::human(need + need / 10)))); }
    let mut r = Err(Fail::Stopped);
    for step in [Plan::Remux, Plan::Transcode] {
        if step == Plan::Remux && plan == Plan::Transcode { continue; }
        r = match run(src, out, &p, step, progress, stop).await { Ok(()) => verify(out, &p).await, Err(e) => Err(e) };
        match r { Ok(_) | Err(Fail::Stopped) | Err(Fail::NoFfmpeg) => break, _ => {} }
    }
    if r.is_err() { let _ = std::fs::remove_file(out); }
    r.map(|info| Made::Written { info, partial: p.truncated })
}

/* ---------- memoire des fichiers controles ---------- */
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Seen { size: u64, mtime: u64, /** Absent : conforme. Present : raison de l'echec. */ #[serde(default, skip_serializing_if = "Option::is_none")] error: Option<String> }
/// Mise en place en cours, notee avant de deplacer quoi que ce soit : reprise apres une coupure.
#[derive(Serialize, Deserialize, Clone, Debug)]
struct Swap { src: PathBuf, tmp: PathBuf, dest: PathBuf, keep: PathBuf }
#[derive(Serialize, Deserialize, Default, Debug)]
struct Registry { #[serde(default)] files: BTreeMap<String, Seen>, #[serde(default, skip_serializing_if = "Option::is_none")] swap: Option<Swap> }

static REG: Mutex<()> = Mutex::new(());
/// Lit, modifie et reecrit le registre (un seul a la fois). Fichier abime : on repart de zero, tout est simplement recontrole.
fn registry<T>(dir: &Path, f: impl FnOnce(&mut Registry) -> T) -> T {
    let _g = REG.lock().unwrap_or_else(|e| e.into_inner());
    let p = dir.join(REGISTRY);
    let old = std::fs::read(&p).unwrap_or_default();
    let mut r: Registry = serde_json::from_slice(&old).unwrap_or_default();
    let out = f(&mut r);
    if let Ok(b) = serde_json::to_vec(&r) { if b != old { if let Err(e) = write_atomic(&p, &b) { applog::line(&format!("registre des conversions non enregistré : {e}")); } } }
    out
}
fn rel(dir: &Path, p: &Path) -> String { p.strip_prefix(dir).unwrap_or(p).to_string_lossy().replace('\\', "/") }
fn stamp(p: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(p).ok().filter(|m| m.is_file())?;
    Some((m.len(), m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64))
}
fn remember(dir: &Path, p: &Path, error: Option<String>) {
    if let Some((size, mtime)) = stamp(p) { registry(dir, |r| { r.files.insert(rel(dir, p), Seen { size, mtime, error }); }); }
}

/// `game_<n>` si c'est un identifiant de partie.
fn game_id(p: &Path) -> Option<&str> { p.file_stem()?.to_str().filter(|s| s.strip_prefix("game_").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))) }

/// Fichiers a controler : nouveaux ou modifies depuis le dernier controle.
fn candidates(dir: &Path) -> Vec<(PathBuf, (u64, u64))> {
    let known = registry(dir, |r| {
        r.files.retain(|k, _| dir.join(k).is_file());
        r.files.clone()
    });
    let mut v = Vec::new();
    for sub in [dir.to_path_buf(), dir.join("Clips")] {
        for e in std::fs::read_dir(&sub).into_iter().flatten().flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_ascii_lowercase();
            if !is_video(&p) || name.starts_with('.') || name.ends_with(".tmp.mp4") { continue; }
            if sub == dir && game_id(&p).is_some() && ext(&p) == "mp4" {
                // partie en cours d'ecriture, a recuperer (recovery.rs) ou en finalisation : pas a nous
                if !p.with_extension("json").exists() || p.with_extension("tmp.mp4").exists() { continue; }
            }
            let Some(s) = stamp(&p).filter(|s| s.0 > 0) else { continue };
            if known.get(&rel(dir, &p)).is_some_and(|k| (k.size, k.mtime) == s) { continue; }
            v.push((p, s));
        }
    }
    v.sort();
    v
}

/* ---------- mise en place ---------- */
fn swap(dir: &Path, s: Swap) -> Result<(), String> {
    if let Some(d) = s.keep.parent() { std::fs::create_dir_all(d).map_err(|e| io_msg(&e))?; }
    registry(dir, |r| r.swap = Some(s.clone()));
    let r = std::fs::rename(&s.src, &s.keep).map_err(|_| "Le fichier est utilisé par un autre programme : ferme-le, puis réessaie".to_string())
        .and_then(|()| std::fs::rename(&s.tmp, &s.dest).map_err(|e| { let _ = std::fs::rename(&s.keep, &s.src); io_msg(&e) }));
    if r.is_err() { let _ = std::fs::remove_file(&s.tmp); }
    registry(dir, |r| r.swap = None);
    r
}
/// Coupure pendant une conversion : termine la mise en place ou remet l'original, puis retire les fichiers de travail.
fn resume(dir: &Path) {
    if let Some(s) = registry(dir, |r| r.swap.take()) {
        if s.keep.exists() && !s.dest.exists() && !s.src.exists() {
            let _ = if s.tmp.exists() { std::fs::rename(&s.tmp, &s.dest) } else { std::fs::rename(&s.keep, &s.src) };
        }
    }
    for d in [dir.to_path_buf(), dir.join("Clips"), dir.join("Shorts")] {   // Shorts : export interrompu
        for e in std::fs::read_dir(d).into_iter().flatten().flatten() { if ext(&e.path()) == PART { let _ = std::fs::remove_file(e.path()); } }
    }
}

/// Identifiant libre pour une video deposee : la date du fichier, pour qu'elle se range a sa place dans la liste.
fn free_id(dir: &Path, mtime: u64) -> (String, u64) {
    let mut t = (mtime / 1000).max(1);
    loop {
        let id = format!("game_{t}");
        if ["mp4", "json", "mkv", PART].iter().all(|x| !dir.join(format!("{id}.{x}")).exists()) { return (id, t); }
        t += 1;
    }
}

#[derive(Debug, PartialEq)]
pub struct Done { pub path: PathBuf, /** Le contenu a change (reemballe ou converti). */ pub converted: bool, pub partial: bool }

/// Rend `src` (racine ou `Clips\`) conforme et le range. Une video inconnue deposee a la racine devient une partie avec sa fiche.
async fn normalize(dir: &Path, src: &Path, force: bool, progress: &(dyn Fn(f64) + Sync), stop: &(dyn Fn() -> bool + Sync)) -> Result<Done, Fail> {
    let root = src.parent() == Some(dir);
    let known = game_id(src).filter(|id| root && dir.join(format!("{id}.json")).is_file());
    let same = src.with_extension("mp4");
    let mp4 = ext(src) == "mp4";
    // une fiche existante garde son identifiant, sauf si un autre MP4 l'occupe deja
    let adopt = root && (known.is_none() || (!mp4 && same.exists()));
    let mtime = stamp(src).map_or(0, |s| s.1);
    let (id, started) = if adopt { free_id(dir, mtime) } else { Default::default() };
    let dest = if adopt { dir.join(format!("{id}.mp4")) }
        else if mp4 || !same.exists() { same.clone() }
        else { unique_path(src.parent().unwrap_or(dir), &src.file_stem().unwrap_or_default().to_string_lossy(), "mp4") };
    let tmp = dest.with_extension(PART);
    let made = make(src, &tmp, force, progress, stop).await?;
    let (info, converted, partial) = match made {
        Made::Ready(i) => (i, false, false),
        Made::Written { info, partial } => {
            let keep_dir = dir.join(ORIGINALS);
            let keep = unique_path(&keep_dir, &src.file_stem().unwrap_or_default().to_string_lossy(), src.extension().and_then(|x| x.to_str()).unwrap_or("video"));
            swap(dir, Swap { src: src.into(), tmp, dest: dest.clone(), keep }).map_err(Fail::Bad)?;
            (info, true, partial)
        }
    };
    if adopt {
        if !converted { std::fs::rename(src, &dest).map_err(|_| Fail::Bad("Le fichier est utilisé par un autre programme : ferme-le, puis réessaie".into()))?; }
        // fiche deposee avec la video (partie d'un autre PC) : ses moments forts sont gardes
        let side = src.with_extension("json");
        let old = std::fs::read(&side).ok().filter(|_| known.is_none()).and_then(|b| serde_json::from_slice::<GameMeta>(&b).ok());
        let title = src.file_stem().and_then(|s| s.to_str()).and_then(|s| clean_stem(s, 80));
        let base = old.unwrap_or_else(|| GameMeta { started_at: started, imported: true, ..Default::default() });
        let meta = GameMeta { id: id.clone(), video: dest.to_string_lossy().into_owned(), duration: info.duration, title: base.title.clone().or(title), fps: (info.fps >= 1.0).then_some(info.fps.round() as u32), ..base };
        serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string()).and_then(|b| write_atomic(&dir.join(format!("{id}.json")), &b).map_err(|e| io_msg(&e))).map_err(Fail::Bad)?;
    }
    if dest != src { project::repoint(dir, src, &dest); }
    remember(dir, &dest, None);
    Ok(Done { path: dest, converted, partial })
}

/* ---------- file d'attente et etat affiche ---------- */
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status { Attente, Conversion, Pret, Erreur }
#[derive(Serialize, Clone, Debug)]
pub struct Item { pub name: String, pub src: String, pub status: Status, pub pct: Option<f64>, pub text: String, /** MP4 pret a lire. */ pub path: Option<String> }

static ITEMS: Mutex<Vec<Item>> = Mutex::new(Vec::new());
static CANCEL: AtomicBool = AtomicBool::new(false);
static WAKE: AtomicBool = AtomicBool::new(false);
/// Une conversion a la fois : ffmpeg occupe deja tout le processeur.
static WORK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn items() -> MutexGuard<'static, Vec<Item>> { ITEMS.lock().unwrap_or_else(|e| e.into_inner()) }
fn put(app: &AppHandle, src: &Path, status: Status, pct: Option<f64>, text: String, path: Option<String>) {
    let list = {
        let mut v = items();
        let s = src.to_string_lossy().into_owned();
        let it = Item { name: src.file_name().unwrap_or_default().to_string_lossy().into_owned(), src: s.clone(), status, pct, text, path };
        match v.iter_mut().find(|x| x.src == s) { Some(x) => *x = it, None => v.push(it) }
        v.clone()
    };
    let _ = app.emit("mp4-state", list);
}
fn drop_item(app: &AppHandle, src: &Path) {
    let list = { let mut v = items(); let n = v.len(); v.retain(|x| Path::new(&x.src) != src); if v.len() == n { return; } v.clone() };
    let _ = app.emit("mp4-state", list);
}

/// Traite un fichier et tient l'etat a jour. Err(Stopped) : a reprendre plus tard (partie en cours) ou annule par l'utilisateur.
async fn process(app: &AppHandle, dir: &Path, src: &Path, force: bool) -> Result<Done, Fail> {
    let _one = WORK.lock().await;
    if !src.is_file() { drop_item(app, src); return Err(Fail::Stopped); }   // range entre-temps par une autre action
    CANCEL.store(false, Ordering::SeqCst);
    let last = Mutex::new(-1.0f64);
    let progress = |f: f64| {
        let mut l = last.lock().unwrap_or_else(|e| e.into_inner());
        if f - *l >= 0.01 || f < *l { *l = f; put(app, src, Status::Conversion, Some(f), "Conversion en MP4".into(), None); }
    };
    let r = normalize(dir, src, force, &progress, &|| CANCEL.load(Ordering::SeqCst) || session::busy()).await;
    match &r {
        Ok(d) if d.converted => {
            applog::line(&format!("vidéo mise en MP4 : {} -> {}", src.display(), d.path.display()));
            let t = if d.partial { "Prêt en MP4 (le fichier d'origine était coupé : la fin manque)" } else { "Prêt en MP4" };
            put(app, src, Status::Pret, None, t.into(), Some(d.path.to_string_lossy().into_owned()));
        }
        Ok(d) if d.path != src => put(app, src, Status::Pret, None, "Ajoutée à tes parties".into(), Some(d.path.to_string_lossy().into_owned())),
        Ok(_) => drop_item(app, src),
        Err(Fail::Stopped) if session::busy() => put(app, src, Status::Attente, None, "En pause pendant ta partie".into(), None),
        Err(e) => {
            // ffmpeg absent : rien n'est retenu contre le fichier, il sera repris des que l'outil est la
            if *e != Fail::NoFfmpeg { remember(dir, src, Some(e.text())); }
            applog::line(&format!("vidéo non convertie : {} : {}", src.display(), e.text()));
            put(app, src, Status::Erreur, None, e.text(), None);
        }
    }
    r
}

/// Range une video produite par l'application (enregistreur manuel) dans « Parties » et renvoie son MP4. En cas d'echec elle revient a sa place.
pub async fn adopt(app: &AppHandle, dir: &Path, video: &Path) -> Result<PathBuf, String> {
    let stem = video.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let at = unique_path(dir, &stem, "mp4");
    // sous le verrou des conversions : la surveillance du dossier ne peut pas s'en saisir entre-temps
    let _one = WORK.lock().await;
    if session::busy() { return Err("Une partie ou un enregistrement est en cours : réessaie après".into()); }
    std::fs::rename(video, &at).map_err(|e| io_msg(&e))?;
    CANCEL.store(false, Ordering::SeqCst);
    match normalize(dir, &at, false, &|_| {}, &|| CANCEL.load(Ordering::SeqCst)).await {
        Ok(d) => { let _ = app.emit("game-saved", d.path.file_stem().map(|s| s.to_string_lossy().into_owned())); Ok(d.path) }
        Err(e) => { let _ = std::fs::rename(&at, video); Err(e.text()) }
    }
}

/// Surveille le dossier des replays : au demarrage, puis toutes les 10 secondes (simple liste de fichiers).
pub async fn watch(app: AppHandle, dir: PathBuf) {
    resume(&dir);
    // echecs deja connus : montres de nouveau, sans refaire la conversion
    let failed: Vec<(String, String)> = registry(&dir, |r| r.files.iter().filter_map(|(k, s)| Some((k.clone(), s.error.clone()?))).collect());
    for (k, e) in failed { let p = dir.join(k); if p.is_file() { put(&app, &p, Status::Erreur, None, e, None); } }
    let mut before: HashMap<PathBuf, (u64, u64)> = HashMap::new();
    loop {
        for _ in 0..20 { if WAKE.swap(false, Ordering::SeqCst) { break; } tokio::time::sleep(Duration::from_millis(500)).await; }
        for gone in items().iter().filter(|i| i.status == Status::Erreur && !Path::new(&i.src).exists()).map(|i| PathBuf::from(&i.src)).collect::<Vec<_>>() { drop_item(&app, &gone); }
        if session::busy() { continue; }
        let d = dir.clone();
        let Ok(now) = tauri::async_runtime::spawn_blocking(move || candidates(&d)).await else { continue };
        // une copie en cours change encore (ou refuse d'etre ouverte) : attendre qu'elle soit identique deux fois de suite
        let ready: Vec<PathBuf> = now.iter().filter(|(p, s)| before.get(p) == Some(s) && std::fs::File::open(p).is_ok()).map(|(p, _)| p.clone()).collect();
        before = now.into_iter().collect();
        for p in ready.iter().filter(|p| ext(p) != "mp4") { put(&app, p, Status::Attente, None, "En attente".into(), None); }
        for p in ready {
            if session::busy() { break; }
            if process(&app, &dir, &p, false).await == Err(Fail::NoFfmpeg) { tokio::time::sleep(Duration::from_secs(60)).await; break; }
        }
    }
}

#[tauri::command]
pub fn mp4_state() -> Vec<Item> { items().clone() }
#[tauri::command]
pub fn mp4_cancel() { CANCEL.store(true, Ordering::SeqCst); }
/// Oublie un echec : le fichier est repris au prochain passage. Vide : tous les echecs.
#[tauri::command]
pub fn mp4_retry(app: AppHandle, state: State<AppState>, src: String) {
    let dir = &state.dir;
    registry(dir, |r| r.files.retain(|k, s| s.error.is_none() || !(src.is_empty() || dir.join(k) == Path::new(&src))));
    for p in items().iter().filter(|i| i.status == Status::Erreur && (src.is_empty() || i.src == src)).map(|i| PathBuf::from(&i.src)).collect::<Vec<_>>() { put(&app, &p, Status::Attente, None, "En attente".into(), None); }
    WAKE.store(true, Ordering::SeqCst);
}

/// Garantit que `video` est un MP4 conforme avant de le lire ou de le monter, et renvoie son chemin. Immediat pour un fichier deja controle.
/// `repair` : demande explicite apres un echec de lecture, la video est reconvertie meme si elle parait conforme.
#[tauri::command]
pub async fn mp4_ensure(app: AppHandle, state: State<'_, AppState>, video: String, repair: bool) -> Result<String, String> {
    let _ = checked_in(&state.dir, &video)?;
    let src = PathBuf::from(&video);
    let in_scope = src.parent().is_some_and(|p| p == state.dir || p == state.dir.join("Clips"));
    if !in_scope { return Ok(video); }   // Shorts : produits par l'application, deja conformes
    let seen = stamp(&src).and_then(|s| registry(&state.dir, |r| r.files.get(&rel(&state.dir, &src)).filter(|k| (k.size, k.mtime) == s).cloned()));
    if !repair {
        match seen { Some(Seen { error: None, .. }) => return Ok(video), Some(Seen { error: Some(e), .. }) => return Err(e), None => {} }
        // controle seul, sans attendre une conversion en cours
        match probe(&src).await { Ok(Some(p)) if decide(&p, &ext(&src)) == Plan::Ready && decodes(&src, p.duration).await => { remember(&state.dir, &src, None); return Ok(video); } Err(e) => return Err(e.text()), _ => {} }
    }
    if session::busy() { return Err("Une partie est en cours : la conversion attendra la fin".into()); }
    process(&app, &state.dir, &src, repair).await.map(|d| d.path.to_string_lossy().into_owned()).map_err(|e| e.text())
}

/// Note dans le journal ce que le lecteur a refuse (code d'erreur + nature exacte du fichier) : sert au diagnostic.
#[tauri::command]
pub async fn play_error(state: State<'_, AppState>, video: String, code: u32, detail: String) -> Result<String, String> {
    let (_, src) = checked_in(&state.dir, &video).map_err(|_| "Fichier introuvable".to_string())?;
    let what = match probe(&src).await {
        Ok(Some(p)) => format!("{} {} · son {} · {:.0} s{}{}", p.video, p.pix, p.audio.as_deref().unwrap_or("aucun"), p.duration, if p.fragmented { " · fragmenté" } else { "" }, if p.truncated { " · coupé" } else { "" }),
        Ok(None) => "vidéo illisible".into(), Err(e) => e.text(),
    };
    let d: String = detail.chars().filter(|c| !c.is_control()).take(200).collect();
    applog::line(&format!("lecture refusée (code {code}) : {} · {what} · {d}", src.display()));
    Ok(what)
}

/// Vide `originals\` a la demande de l'utilisateur. Renvoie les octets liberes.
#[tauri::command]
pub async fn clear_originals(state: State<'_, AppState>) -> Result<u64, String> {
    let d = state.dir.join(ORIGINALS);
    crate::fsutil::blocking(move || Ok(std::fs::read_dir(d).into_iter().flatten().flatten().filter(|e| is_video(&e.path()))
        .filter_map(|e| { let n = e.metadata().ok()?.len(); std::fs::remove_file(e.path()).ok()?; Some(n) }).sum())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;
    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lolclip_mp4_{name}_{}_{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(d.join("Clips")).unwrap();
        d
    }
    async fn video(p: &Path, secs: u32, extra: &[&str]) -> bool {
        ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", &format!("testsrc=s=320x180:r=30:d={secs}"), "-f", "lavfi", "-i", &format!("sine=d={secs}")]).args(extra).arg(p).stdin(Stdio::null()).status().await.is_ok_and(|s| s.success())
    }
    async fn go(d: &Path, p: &Path) -> Result<Done, Fail> { normalize(d, p, false, &|_| {}, &|| false).await }
    const H264: [&str; 6] = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"];

    #[test]
    fn lit_et_decide() {
        let t = |fmt: &str, v: &str, a: &str| parse(&format!("Input #0, {fmt}, from 'x':\n  Duration: 00:00:42.26, start: 0.0\n  Stream #0:0: Video: {v}, 1920x1080 [SAR 1:1 DAR 16:9], 13226 kb/s, 60 fps, 60 tbr\n{a}")).unwrap();
        let mp4 = "mov,mp4,m4a,3gp,3g2,mj2";
        let ok = t(mp4, "h264 (Constrained Baseline) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive)", "  Stream #0:1: Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz");
        assert_eq!((ok.video.as_str(), ok.pix.as_str(), ok.fps, ok.audio.as_deref(), ok.duration), ("h264", "yuv420p", 60.0, Some("aac"), 42.26));
        assert_eq!((decide(&ok, "mp4"), decide(&ok, "mov")), (Plan::Ready, Plan::Remux));
        assert_eq!(decide(&Probe { fragmented: true, ..ok.clone() }, "mp4"), Plan::Remux);
        assert_eq!(decide(&Probe { truncated: true, ..ok.clone() }, "mp4"), Plan::Remux);
        assert_eq!(decide(&Probe { audio: None, ..ok.clone() }, "mp4"), Plan::Ready);
        assert_eq!(decide(&Probe { audio: Some("opus".into()), ..ok }, "mp4"), Plan::Remux);
        assert_eq!(decide(&t("matroska,webm", "h264 (High), yuv420p(tv)", ""), "mkv"), Plan::Remux);
        assert_eq!(decide(&t(mp4, "hevc (Main 10) (hvc1 / 0x1), yuv420p10le(tv)", ""), "mp4"), Plan::Transcode);
        assert_eq!(decide(&t(mp4, "h264 (High 10), yuv420p10le(tv)", ""), "mp4"), Plan::Transcode);
        assert!(parse("pas une video").is_none() && parse("  Stream #0:0: Video: mjpeg, yuvj420p, 90x90 (attached pic)").is_none());
    }

    #[tokio::test]
    async fn mkv_depose_devient_une_partie_et_n_est_pas_repris() {
        let d = tmp("a");
        let src = d.join("Ma ranked.mkv");
        if !video(&src, 3, &H264).await { return; }   // ffmpeg absent : rien a verifier
        assert_eq!(candidates(&d).len(), 1);
        let r = go(&d, &src).await.unwrap();
        assert!(r.converted && ext(&r.path) == "mp4" && !src.exists() && d.join("originals/Ma ranked.mkv").is_file());
        let g = crate::library::scan_games(&d);
        assert_eq!((g.len(), g[0].title.as_deref(), Path::new(&g[0].video), g[0].imported), (1, Some("Ma ranked"), r.path.as_path(), true));
        assert!(g[0].size > 0 && (g[0].duration - 3.0).abs() < 0.3);
        // pas de boucle : rien a refaire, meme apres un redemarrage
        assert!(candidates(&d).is_empty());
        // fichier remplace : son empreinte change, il est controle de nouveau
        assert!(video(&r.path, 2, &H264).await);
        assert_eq!(candidates(&d).len(), 1);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[tokio::test]
    async fn mp4_conforme_intact_et_mauvais_mp4_repare_sur_place() {
        let d = tmp("b");
        let good = d.join("Clips/bon.mp4");
        if !video(&good, 3, &H264).await { return; }
        let bytes = std::fs::read(&good).unwrap();
        assert_eq!(go(&d, &good).await.unwrap(), Done { path: good.clone(), converted: false, partial: false });
        assert!(std::fs::read(&good).unwrap() == bytes && !d.join("originals").exists() && candidates(&d).is_empty());
        // reparation demandee explicitement : reconverti une fois, puis de nouveau considere comme conforme
        assert!(normalize(&d, &good, true, &|_| {}, &|| false).await.unwrap().converted && std::fs::read(d.join("originals/bon.mp4")).unwrap() == bytes && candidates(&d).is_empty());
        // MP4 a l'interieur non lisible par le lecteur (MPEG-4 partie 2) ; meme chemin, donc aucune reference cassee
        let bad = d.join("Clips/vieux.mp4");
        assert!(video(&bad, 3, &["-c:v", "mpeg4", "-c:a", "aac"]).await);
        std::fs::write(bad.with_extension("json"), "{}").unwrap();
        let before = stamp(&bad);
        let r = go(&d, &bad).await.unwrap();
        assert!(r.converted && r.path == bad && d.join("originals/vieux.mp4").is_file() && bad.with_extension("json").is_file());
        assert_ne!(stamp(&bad), before, "l'empreinte change : les plans et rendus en cache sont ignores");
        // fragmente (enregistrement jamais finalise) : reemballe sans perte
        let frag = d.join("Clips/frag.mp4");
        assert!(video(&frag, 3, &["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+frag_keyframe+empty_moov"]).await);
        assert!(boxes(&frag).0 && go(&d, &frag).await.unwrap().converted && !boxes(&frag).0);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[tokio::test]
    async fn echec_laisse_l_original_et_n_insiste_pas() {
        let d = tmp("c");
        let bad = d.join("casse.mkv");
        std::fs::write(&bad, b"pas une video").unwrap();
        let e = go(&d, &bad).await.unwrap_err();
        if e == Fail::NoFfmpeg { return; }
        assert!(matches!(e, Fail::Bad(_)) && bad.is_file() && !d.join("originals").exists());
        remember(&d, &bad, Some(e.text()));
        assert!(candidates(&d).is_empty());
        // annulation : ni fichier partiel, ni original touche
        let long = d.join("long.webm");
        assert!(video(&long, 20, &["-c:v", "libvpx", "-deadline", "realtime", "-c:a", "libopus"]).await);
        assert_eq!(normalize(&d, &long, false, &|_| {}, &|| true).await.unwrap_err(), Fail::Stopped);
        assert!(long.is_file() && !std::fs::read_dir(&d).unwrap().flatten().any(|e| ext(&e.path()) == PART));
        std::fs::remove_dir_all(d).unwrap();
    }

    #[tokio::test]
    async fn webm_sans_duree_vp9_et_source_coupee() {
        let d = tmp("e");
        let w = d.join("Clips/ecran.webm");
        if !video(&w, 3, &["-c:v", "libvpx", "-deadline", "realtime", "-c:a", "libopus", "-live", "1"]).await { return; }
        let seen = Mutex::new(Vec::new());
        let r = normalize(&d, &w, false, &|f| seen.lock().unwrap().push(f), &|| false).await.unwrap();
        assert!(r.path == d.join("Clips/ecran.mp4") && !w.exists());
        // MP4 dont la fin manque : ce qui reste est sauve, et c'est dit
        let c = d.join("Clips/coupe.mp4");
        assert!(video(&c, 10, &["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart"]).await);
        let b = std::fs::read(&c).unwrap();
        std::fs::write(&c, &b[..b.len() * 6 / 10]).unwrap();
        let r = go(&d, &c).await.unwrap();
        assert!(r.converted && r.partial && d.join("originals/coupe.mp4").is_file());
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn coupure_pendant_la_mise_en_place() {
        let d = tmp("f");
        let s = Swap { src: d.join("a.mkv"), tmp: d.join("game_9.mp4part"), dest: d.join("game_9.mp4"), keep: d.join("originals/a.mkv") };
        std::fs::create_dir_all(d.join("originals")).unwrap();
        // original deja archive, MP4 pas encore en place : termine
        std::fs::write(&s.keep, b"o").unwrap(); std::fs::write(&s.tmp, b"n").unwrap();
        registry(&d, |r| r.swap = Some(s.clone())); resume(&d);
        assert!(std::fs::read(&s.dest).unwrap() == b"n" && s.keep.exists());
        // le MP4 a disparu : l'original revient
        std::fs::remove_file(&s.dest).unwrap();
        registry(&d, |r| r.swap = Some(s.clone())); resume(&d);
        assert!(s.src.exists() && !s.keep.exists() && registry(&d, |r| r.swap.is_none()));
        // registre abime : jamais bloquant
        std::fs::write(d.join(REGISTRY), b"{casse").unwrap();
        assert_eq!(candidates(&d).len(), 1);
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn ne_touche_pas_aux_parties_en_cours() {
        let d = tmp("g");
        for f in ["game_1.mp4", "game_2.mp4", "game_2.json", "game_2.tmp.mp4", "game_3.mp4", "game_3.json", "notes.txt", "LoLClip.zip", "Clips/x.MKV"] { std::fs::write(d.join(f), b"x").unwrap(); }
        assert_eq!(candidates(&d).into_iter().map(|c| rel(&d, &c.0)).collect::<Vec<_>>(), ["Clips/x.MKV", "game_3.mp4"]);
        std::fs::remove_dir_all(d).unwrap();
    }
}
