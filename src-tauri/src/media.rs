//! Informations d'une video, passages silencieux, pics du son, rythme d'une musique, plans vides : ce dont le montage automatique a besoin avant de construire son plan.
use std::{path::Path, process::Stdio, time::UNIX_EPOCH};
use serde::Serialize;
use tauri::State;
use crate::{ffmpeg, fsutil::checked_in, recorder::ffmpeg_cmd, AppState};

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct MediaInfo { pub size: u64, pub mtime: u64, pub duration: f64, pub width: u32, pub height: u32, pub fps: f64, pub audio: bool }

/// Lit duree, dimensions, images par seconde et presence de son dans la sortie de `ffmpeg -i`.
fn parse(txt: &str) -> MediaInfo {
    let mut m = MediaInfo { duration: ffmpeg::duration(txt).unwrap_or(0.0), audio: txt.contains("Audio:"), ..Default::default() };
    for tok in txt.lines().find(|l| l.contains("Video:")).unwrap_or("").split(',').map(str::trim) {
        if let Some(f) = tok.strip_suffix(" fps") { m.fps = f.trim().parse().unwrap_or(0.0); }
        else if m.width == 0 {
            let dims = tok.split_whitespace().next().and_then(|w| w.split_once('x')).and_then(|(a, b)| Some((a.parse::<u32>().ok()?, b.parse::<u32>().ok()?)));
            if let Some((w, h)) = dims.filter(|d| d.0 >= 16 && d.1 >= 16) { (m.width, m.height) = (w, h); }
        }
    }
    m
}

/// Silences annonces par le filtre `silencedetect`. Un silence qui dure jusqu'a la fin est ferme a `end`.
fn parse_silences(txt: &str, end: f64) -> Vec<(f64, f64)> {
    let num = |l: &str, k: &str| l.split(k).nth(1)?.split_whitespace().next()?.parse::<f64>().ok().filter(|x| x.is_finite());
    let (mut out, mut open) = (Vec::new(), None);
    for l in txt.lines() {
        if let Some(a) = num(l, "silence_start:") { open = Some(a.max(0.0)); }
        if let (Some(b), Some(a)) = (num(l, "silence_end:"), open) { out.push((a, b)); open = None; }
    }
    if let Some(a) = open.filter(|a| *a < end) { out.push((a, end)); }
    out
}

async fn probe(src: &Path) -> Result<MediaInfo, String> {
    let md = std::fs::metadata(src).map_err(|e| e.to_string())?;
    let txt = ffmpeg::info(src).await.ok_or("Lecture de la vidéo impossible (ffmpeg introuvable)")?;
    let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
    Ok(MediaInfo { size: md.len(), mtime, ..parse(&txt) })
}

#[tauri::command]
pub async fn media_info(state: State<'_, AppState>, video: String) -> Result<MediaInfo, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    probe(&src).await
}

/// Passages silencieux (sous `db` decibels pendant au moins `min` secondes).
#[tauri::command]
pub async fn silences(state: State<'_, AppState>, video: String, db: f64, min: f64) -> Result<Vec<(f64, f64)>, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    let (db, min) = (if db.is_finite() { db.clamp(-80.0, -10.0) } else { -35.0 }, if min.is_finite() { min.clamp(0.2, 10.0) } else { 0.8 });
    let o = ffmpeg_cmd().args(["-hide_banner", "-nostats", "-i"]).arg(&src)
        .args(["-vn", "-sn", "-af", &format!("silencedetect=noise={db:.1}dB:d={min:.2}"), "-f", "null", "-"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true).output().await.map_err(|e| e.to_string())?;
    let txt = String::from_utf8_lossy(&o.stderr);
    if !o.status.success() { return Err("Analyse du son impossible".into()); }
    Ok(parse_silences(&txt, ffmpeg::duration(&txt).unwrap_or(0.0)))
}

/* ---------- analyse pour le montage automatique ---------- */
/// Ce qui a ete mesure dans les passages demandes, en temps de la video. Un champ vide = rien trouve.
#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Signals {
    /// Force du son toutes les `STEP` secondes : (debut du passage, niveaux en dB). Vide si la video n'a pas de son.
    pub env: Vec<(f64, Vec<f32>)>,
    /// Debuts de sons nettement plus forts que ce qui les entoure.
    pub peaks: Vec<f64>,
    /// Images noires, images figees, et coupes deja presentes dans la video.
    pub black: Vec<(f64, f64)>, pub freeze: Vec<(f64, f64)>, pub scenes: Vec<f64>,
}
const STEP: f64 = 0.05;
const RATE: usize = 8000;

/// Niveau (dB) par tranche de `STEP` secondes d'un son mono 16 bits.
fn levels(pcm: &[u8]) -> Vec<f32> {
    pcm.chunks_exact((RATE as f64 * STEP) as usize * 2).map(|c| {
        let e = c.chunks_exact(2).map(|b| { let x = f64::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0; x * x }).sum::<f64>() / (c.len() / 2) as f64;
        (10.0 * e.max(1e-9).log10()) as f32
    }).collect()
}
/// Attaques sonores, du son le plus discret au plus fort : saut d'au moins 4,5 dB par rapport aux 0,4 s precedentes, dans la moitie forte de l'enregistrement.
/// Les seuils sont RELATIFS : le son d'une vraie partie est souvent faible (-42 dB mesures) et dense, un seuil fixe n'y trouvait rien.
/// 0,8 s minimum entre deux, et au plus une attaque toutes les 4 s en moyenne : seules les plus nettes restent.
fn onsets(db: &[f32]) -> Vec<f64> {
    if db.len() < 12 { return Vec::new(); }
    let mut w = db.to_vec(); w.sort_by(f32::total_cmp); let floor = w[w.len() * 2 / 5].max(-65.0);
    let jump: Vec<f32> = (0..db.len()).map(|i| {
        if i == 0 || db[i] < floor { return 0.0; }
        let a = &db[i.saturating_sub(8)..i]; let top = db[i].max(db.get(i + 1).copied().unwrap_or(f32::MIN));
        top - a.iter().map(|x| x.max(-65.0)).sum::<f32>() / a.len() as f32
    }).collect();
    let mut c: Vec<usize> = (0..jump.len()).filter(|i| jump[*i] >= 4.5).collect();
    c.sort_by(|x, y| jump[*y].total_cmp(&jump[*x]).then(x.cmp(y)));
    let most = (db.len() as f64 * STEP / 4.0).ceil() as usize; let mut out: Vec<usize> = Vec::new();
    for i in c { if out.len() < most && out.iter().all(|o| o.abs_diff(i) as f64 * STEP >= 0.8) { out.push(i); } }
    out.sort_unstable(); out.into_iter().map(|i| i as f64 * STEP).collect()
}
/// Intervalles « cle_start: x » … « cle_end: y » ecrits par blackdetect et freezedetect. Un intervalle jamais ferme va jusqu'a `end`.
fn intervals(txt: &str, start: &str, stop: &str, end: f64) -> Vec<(f64, f64)> {
    let num = |l: &str, k: &str| l.split(k).nth(1).and_then(|r| r.trim_start().split(|c: char| c.is_whitespace()).next()).and_then(|x| x.parse::<f64>().ok());
    let (mut out, mut open) = (Vec::new(), None);
    for l in txt.lines() {
        if let Some(a) = num(l, start) { open = Some(a.max(0.0)); }
        if let (Some(b), Some(a)) = (num(l, stop), open) { out.push((a, b)); open = None; }
    }
    if let Some(a) = open.filter(|a| *a < end) { out.push((a, end)); }
    out
}
async fn analyze(src: &Path, spans: &[(f64, f64)]) -> Result<Signals, String> {
    let sound = ffmpeg::info(src).await.ok_or("Lecture de la vidéo impossible (ffmpeg introuvable)")?.contains("Audio:");
    let mut r = Signals::default();
    for &(a, b) in spans {
        let mut c = ffmpeg_cmd();
        c.args(["-hide_banner", "-nostats", "-ss", &format!("{a:.3}"), "-t", &format!("{:.3}", b - a), "-i"]).arg(src);
        if sound { c.args(["-map", "0:a:0", "-ac", "1", "-ar", &RATE.to_string(), "-f", "s16le", "pipe:1"]); }
        // 10 petites images par seconde suffisent pour voir un ecran noir, une image figee ou une coupe
        c.args(["-map", "0:V:0", "-vf", "fps=10,scale=256:-2,blackdetect=d=0.3:pix_th=0.08,freezedetect=n=-55dB:d=1.5,select='gt(scene,0.42)',showinfo", "-an", "-f", "null", "-"]);
        let o = tokio::time::timeout(std::time::Duration::from_secs(120), c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).output()).await
            .map_err(|_| "Analyse de la vidéo trop longue".to_string())?.map_err(|e| e.to_string())?;
        if !o.status.success() { return Err("Analyse de la vidéo impossible".into()); }
        let txt = String::from_utf8_lossy(&o.stderr); let at = |(x, y): (f64, f64)| (a + x, (a + y).min(b));
        r.black.extend(txt.lines().filter(|l| l.contains("black_start:")).flat_map(|l| intervals(&l.replace("black_", "\nblack_"), "black_start:", "black_end:", b - a)).map(at));
        r.freeze.extend(intervals(&txt, "freeze_start:", "freeze_end:", b - a).into_iter().map(at));
        r.scenes.extend(txt.lines().filter(|l| l.contains("showinfo") && l.contains("pts_time:")).filter_map(|l| l.split("pts_time:").nth(1)?.split_whitespace().next()?.parse::<f64>().ok()).map(|t| a + t));
        if sound { let db = levels(&o.stdout); r.peaks.extend(onsets(&db).into_iter().map(|t| a + t)); r.env.push((a, db)); }
    }
    Ok(r)
}
/// Analyse les passages retenus par le montage (4 minutes au plus au total) : pics du son, silences exploitables, images noires ou figees, coupes.
#[tauri::command]
pub async fn signals(state: State<'_, AppState>, video: String, spans: Vec<(f64, f64)>) -> Result<Signals, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    let mut left = 240.0;
    let ok: Vec<(f64, f64)> = spans.into_iter().take(40).filter_map(|(a, b)| {
        if !(a.is_finite() && b.is_finite() && a >= 0.0 && b - a >= 0.3) { return None; }
        let e = b.min(a + left); left -= e - a; (e - a >= 0.3).then_some((a, e))
    }).collect();
    analyze(&src, &ok).await
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Beats { pub bpm: f64, /** Instants des temps, en secondes. Vide : pas de rythme net. */ pub beats: Vec<f64> }
/// Rythme d'une musique mono 11 025 Hz : force des attaques, tempo par autocorrelation (70 a 180), puis suivi des temps (programmation dynamique, Ellis 2007).
fn track_beats(pcm: &[u8]) -> Beats {
    const HOP: usize = 256; let fps = 11_025.0 / HOP as f64;
    let (mut lp, mut prev, mut flux) = (0.0f64, [0.0f64; 2], Vec::new());
    for c in pcm.chunks_exact(HOP * 2) {
        let mut e = [0.0f64; 2];
        for b in c.chunks_exact(2) { let x = f64::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0; lp += 0.08 * (x - lp); e[0] += lp * lp; e[1] += (x - lp) * (x - lp); }
        let l = e.map(|x| (x / HOP as f64 + 1e-7).ln()); flux.push((l[0] - prev[0]).max(0.0) * 1.5 + (l[1] - prev[1]).max(0.0)); prev = l;
    }
    if flux.len() < (fps * 4.0) as usize { return Beats::default(); }
    flux[0] = 0.0;
    let (m, w) = (flux.iter().sum::<f64>() / flux.len() as f64, 1usize); let sd = (flux.iter().map(|x| (x - m).powi(2)).sum::<f64>() / flux.len() as f64).sqrt();
    if sd < 0.05 { return Beats::default(); }
    let on: Vec<f64> = (0..flux.len()).map(|i| { let (a, b) = (i.saturating_sub(w), (i + w + 1).min(flux.len())); (flux[a..b].iter().sum::<f64>() / (b - a) as f64 - m) / sd }).collect();
    let ac = |lag: usize| on.iter().zip(&on[lag..]).map(|(a, b)| a * b).sum::<f64>() / (on.len() - lag) as f64;
    let zero = ac(0);
    let (lo, hi) = ((60.0 * fps / 180.0) as usize, (60.0 * fps / 70.0).ceil() as usize);
    // a force egale, on prefere un tempo proche de 120
    let best = (lo..=hi).map(|l| { let bpm = 60.0 * fps / l as f64; (l, ac(l) + 0.5 * ac(2 * l).max(0.0), (-0.5 * ((bpm / 120.0).log2() / 0.9).powi(2)).exp()) }).max_by(|a, b| (a.1 * a.2).total_cmp(&(b.1 * b.2)));
    let Some((lag, _, _)) = best.filter(|b| ac(b.0) > 0.12 * zero) else { return Beats::default() };   // rien de regulier
    let p = lag as f64; let (mut score, mut from) = (on.clone(), vec![usize::MAX; on.len()]);
    for i in 0..on.len() {
        let (a, b) = (i.saturating_sub(2 * lag), i.saturating_sub(lag / 2));
        let mut top = (0.0, usize::MAX); for j in a..b { let s = score[j] - 60.0 * ((i - j) as f64 / p).ln().powi(2); if top.1 == usize::MAX || s > top.0 { top = (s, j); } }
        if top.1 != usize::MAX { score[i] += top.0; from[i] = top.1; }
    }
    let tail = on.len().saturating_sub(lag); let mut i = (tail..on.len()).max_by(|a, b| score[*a].total_cmp(&score[*b])).unwrap_or(0); let mut out = vec![i];
    while from[i] != usize::MAX { i = from[i]; out.push(i); }
    out.reverse();
    Beats { bpm: (60.0 * fps / p * 10.0).round() / 10.0, beats: out.into_iter().map(|i| ((i + 1) as f64 * HOP as f64 / 11_025.0 * 1000.0).round() / 1000.0).collect() }
}
/// Temps d'une musique choisie par l'utilisateur (10 premieres minutes).
#[tauri::command]
pub async fn music_beats(path: String) -> Result<Beats, String> {
    let p = Path::new(&path);
    if !p.is_file() || !matches!(p.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase().as_str(), "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" | "opus" | "wma" | "mp4") { return Err("Musique introuvable".into()); }
    let o = ffmpeg_cmd().args(["-v", "error", "-t", "600", "-i"]).arg(p).args(["-vn", "-ac", "1", "-ar", "11025", "-f", "s16le", "-"]).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output().await.map_err(|e| e.to_string())?;
    if !o.status.success() { return Err("Musique illisible".into()); }
    tokio::task::spawn_blocking(move || track_beats(&o.stdout)).await.map_err(|e| e.to_string())
}

/// Vrai si une video deja exportee est toujours la (reutilisation d'un rendu identique).
#[tauri::command]
pub fn render_exists(state: State<'_, AppState>, path: String) -> bool {
    checked_in(&state.dir, &path).is_ok_and(|(_, p)| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() > 1000))
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Son mono 16 bits : un « toc » de 40 ms a chaque instant donne, sur un fond faible.
    fn ticks(rate: usize, secs: f64, at: &[f64], loud: f64) -> Vec<u8> {
        (0..(rate as f64 * secs) as usize).flat_map(|i| {
            let t = i as f64 / rate as f64; let k = at.iter().filter(|a| t >= **a && t < **a + 0.04).map(|a| (-(t - a) / 0.012).exp()).sum::<f64>();
            let x = (0.004 * (t * 1700.0).sin() + loud * k * (t * 2.0 * std::f64::consts::PI * 180.0).sin()).clamp(-1.0, 1.0); ((x * 32000.0) as i16).to_le_bytes()
        }).collect()
    }
    #[test]
    fn pics_du_son() {
        let p = onsets(&levels(&ticks(RATE, 10.0, &[2.0, 5.5, 5.8, 9.0], 0.8)));
        assert_eq!(p.len(), 3, "{p:?}"); for (a, b) in p.iter().zip([2.0, 5.5, 9.0]) { assert!((a - b).abs() <= 0.11, "{p:?}"); }
        assert!(onsets(&levels(&ticks(RATE, 6.0, &[], 0.0))).is_empty() && onsets(&[]).is_empty() && levels(&[1, 2, 3]).is_empty());
    }
    #[test]
    fn rythme_retrouve() {
        for bpm in [90.0, 128.0, 150.0] {
            let step = 60.0 / bpm; let at: Vec<f64> = (0..).map(|i| 0.4 + f64::from(i) * step).take_while(|t| *t < 29.5).collect();
            let b = track_beats(&ticks(11_025, 30.0, &at, 0.8)); assert!((b.bpm - bpm).abs() < 4.0, "{bpm} -> {}", b.bpm);
            let near = b.beats.iter().filter(|t| at.iter().any(|a| (*t - a).abs() < 0.05)).count(); assert!(near * 10 >= b.beats.len() * 9 && b.beats.len() * 10 >= at.len() * 9, "{bpm} : {near}/{} pour {}", b.beats.len(), at.len());
        }
        assert!(track_beats(&ticks(11_025, 10.0, &[], 0.0)).beats.is_empty() && track_beats(&[]).beats.is_empty());
        assert!(track_beats(&ticks(11_025, 20.0, &[1.0, 4.7, 5.9, 13.2], 0.8)).beats.is_empty(), "aucun rythme regulier");
    }
    #[tokio::test]
    async fn plans_vides_et_coupes() {
        let f = std::env::temp_dir().join(format!("lolclip_sig_{}.mp4", std::process::id()));
        // 2 s d'image animee, 1 s de noir, 3 s figees, 2 s d'une autre image animee ; un bruit fort a 1 s et a 7 s
        let g = "testsrc2=s=320x180:r=30:d=2[a];color=c=black:s=320x180:r=30:d=1[b];color=c=green:s=320x180:r=30:d=3[c];mandelbrot=s=320x180:r=30,trim=duration=2[d];[a][b][c][d]concat=n=4:v=1:a=0,format=yuv420p[v];sine=f=300:d=8,volume='0.01+4*between(t,1,1.1)+4*between(t,7,7.1)':eval=frame[s]";
        let o = ffmpeg_cmd().args(["-v", "error", "-y", "-filter_complex", g, "-map", "[v]", "-map", "[s]", "-c:v", "libx264", "-c:a", "aac"]).arg(&f).output().await;
        if !o.is_ok_and(|o| o.status.success()) { return; }
        let s = analyze(&f, &[(0.0, 8.0)]).await.unwrap();
        assert!(s.black.len() == 1 && (s.black[0].0 - 2.0).abs() < 0.2 && (s.black[0].1 - 3.0).abs() < 0.2, "{:?}", s.black);
        assert!(s.freeze.iter().any(|(a, b)| *a < 3.4 && *b > 5.6), "{:?}", s.freeze); assert!(s.scenes.iter().any(|t| (t - 6.0).abs() < 0.2), "{:?}", s.scenes);
        assert!(s.peaks.len() == 2 && (s.peaks[0] - 1.0).abs() < 0.12 && (s.peaks[1] - 7.0).abs() < 0.12, "{:?}", s.peaks);
        let part = analyze(&f, &[(6.5, 8.0)]).await.unwrap(); assert!((part.peaks[0] - 7.0).abs() < 0.12 && part.black.is_empty(), "{part:?}");   // temps de la video, pas du passage
        std::fs::remove_file(f).unwrap();
    }
    #[test]
    fn lit_les_informations() {
        let t = "  Duration: 00:00:42.26, start: 0.000000, bitrate: 13418 kb/s\n  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 13226 kb/s, 60 fps, 60 tbr\n  Stream #0:1: Audio: aac";
        assert_eq!(parse(t), MediaInfo { duration: 42.26, width: 1920, height: 1080, fps: 60.0, audio: true, ..Default::default() });
        assert_eq!(parse("fichier illisible"), MediaInfo::default());
    }
    #[test]
    fn lit_les_silences() {
        let t = "[silencedetect @ 0x1] silence_start: -0.01\n[silencedetect @ 0x1] silence_end: 2.5 | silence_duration: 2.51\nautre\n[silencedetect @ 0x1] silence_start: 9.25";
        assert_eq!(parse_silences(t, 12.0), vec![(0.0, 2.5), (9.25, 12.0)]);
        assert!(parse_silences("", 5.0).is_empty());
    }
}
