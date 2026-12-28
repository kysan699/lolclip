//! Lecture des ICONES DE SORTS (Q W E R D F) dans la video de la partie.
//!
//! Pourquoi : les touches enregistrees ne disent pas si un sort est reellement parti (recharge, mana, etourdissement…).
//! L'icone du sort, elle, s'assombrit au moment du lancer et reste sombre pendant la recharge : c'est la verite du jeu.
//!
//! Ici on ne fait QUE l'extraction : pour chaque icone, une signature de 4 x 4 niveaux de gris ~20 fois par seconde, UNIQUEMENT
//! autour des instants demandes (les appuis). L'interpretation (assombrissement, recharge, fiabilite) est dans `src/hud.ts`.
//! - Rien n'est ecrit sur le disque ; la video n'est jamais modifiee.
//! - Les positions des icones viennent d'un calibrage fait une fois par l'utilisateur (coordonnees relatives a l'image).
use std::{process::Stdio, sync::{atomic::{AtomicU64, AtomicUsize, Ordering}, Arc}};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::{io::AsyncReadExt, sync::Semaphore};
use crate::{fsutil::checked_in, recorder::ffmpeg_cmd, AppState};

/// Cote de la signature (4 x 4 = 16 octets par icone et par image).
pub const SIG: usize = 4;
const SIG_BYTES: usize = SIG * SIG;
/// Cadence d'echantillonnage (images par seconde).
pub const FPS: u32 = 20;
const MAX_WINDOWS: usize = 3000;
const MAX_WINDOW_LEN: f64 = 30.0;
const PARALLEL: usize = 2;

/// Generation d'annulation : `hud_cancel` l'incremente (comme `clip_cancel`).
static CANCEL_GEN: AtomicU64 = AtomicU64::new(0);

/// Une icone a lire : touche et CENTRE de l'icone, relatifs a l'image (0..1).
#[derive(Deserialize, Clone, Debug)]
pub struct HudReg { pub k: String, pub x: f64, pub y: f64 }

/// Echantillons d'une fenetre de temps : `data` (base64) = pour chaque touche de `k`, `n` signatures de 16 octets.
#[derive(Serialize, Debug, PartialEq)]
pub struct HudWin { pub t0: f64, pub fps: u32, pub n: usize, pub k: Vec<String>, pub data: String }

/// Graphe ffmpeg : image reduite a `FPS`, en gris, une zone carree par icone (cote = `size` x largeur de l'image) reduite a 4 x 4 en moyennant les pixels,
/// puis toutes les icones cote a cote. Sortie : une image de (4 x icones) x 4 octets par echantillon.
fn filter_graph(regs: &[HudReg], size: f64) -> String {
    let n = regs.len();
    let mut g = format!("[0:v]fps={FPS},format=gray,split={n}");
    for i in 0..n { g.push_str(&format!("[s{i}]")); }
    g.push(';');
    for (i, r) in regs.iter().enumerate() {
        g.push_str(&format!(
            "[s{i}]crop=w='iw*{s:.5}':h='iw*{s:.5}':x='iw*{x:.5}-iw*{h:.5}':y='ih*{y:.5}-iw*{h:.5}',scale={SIG}:{SIG}:flags=area[r{i}];",
            s = size, x = r.x, y = r.y, h = size / 2.0));
    }
    if n == 1 { g.push_str("[r0]null[o]"); return g; }
    for i in 0..n { g.push_str(&format!("[r{i}]")); }
    g.push_str(&format!("hstack=inputs={n}[o]"));
    g
}

/// Separe la sortie brute (images de largeur 4 x `n_keys`, hauteur 4) en un tableau par touche : (nombre d'images, octets par touche).
fn split_frames(raw: &[u8], n_keys: usize) -> (usize, Vec<Vec<u8>>) {
    let frame = SIG_BYTES * n_keys;
    if n_keys == 0 || frame == 0 { return (0, vec![]); }
    let frames = raw.len() / frame;
    let mut out = vec![Vec::with_capacity(frames * SIG_BYTES); n_keys];
    for f in 0..frames {
        let base = f * frame;
        for (k, dst) in out.iter_mut().enumerate() {
            for y in 0..SIG { dst.extend_from_slice(&raw[base + y * SIG * n_keys + k * SIG..][..SIG]); }
        }
    }
    (frames, out)
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
fn b64(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(B64[(n >> 18) as usize & 63] as char);
        s.push(B64[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if c.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    s
}

fn check_args(regs: &[HudReg], size: f64, windows: &[[f64; 2]]) -> Result<(), String> {
    if regs.len() < 2 || regs.len() > 8 { return Err("Calibrage incomplet".into()); }
    if !(size.is_finite() && (0.004..=0.15).contains(&size)) { return Err("Taille d'icône invalide".into()); }
    if regs.iter().any(|r| !(r.x.is_finite() && r.y.is_finite() && (0.0..=1.0).contains(&r.x) && (0.0..=1.0).contains(&r.y) && !r.k.is_empty() && r.k.len() <= 2)) { return Err("Position d'icône invalide".into()); }
    if windows.len() > MAX_WINDOWS { return Err("Trop de fenêtres à analyser".into()); }
    if windows.iter().any(|w| !(w[0].is_finite() && w[1].is_finite() && w[0] >= 0.0 && w[1] > w[0] && w[1] - w[0] <= MAX_WINDOW_LEN)) { return Err("Fenêtre de temps invalide".into()); }
    Ok(())
}

/// Lit une fenetre [a, b] de la video. Retourne (images, octets par touche).
async fn scan_window(src: &std::path::Path, regs: &[HudReg], size: f64, a: f64, b: f64) -> Result<(usize, Vec<Vec<u8>>), String> {
    let graph = filter_graph(regs, size);
    let mut child = ffmpeg_cmd()
        .args(["-v", "error", "-ss", &format!("{a:.3}"), "-t", &format!("{:.3}", b - a), "-i"]).arg(src)
        .args(["-an", "-sn", "-filter_complex", &graph, "-map", "[o]", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    let mut pipe = child.stdout.take().ok_or("sortie ffmpeg indisponible")?;
    let mut raw = Vec::with_capacity(SIG_BYTES * regs.len() * ((b - a) * FPS as f64) as usize + 64);
    pipe.read_to_end(&mut raw).await.map_err(|e| e.to_string())?;
    let ok = child.wait().await.map(|s| s.success()).unwrap_or(false);
    if !ok { return Err("ffmpeg a échoué".into()); }
    Ok(split_frames(&raw, regs.len()))
}

/// Annule l'analyse en cours (les fenetres deja lues sont perdues, rien n'est garde).
#[tauri::command]
pub fn hud_cancel() { CANCEL_GEN.fetch_add(1, Ordering::SeqCst); }

/// Lit les icones de sorts dans les `windows` (secondes de video) de `video`. Progression : evenement `hud-progress` { done, total }.
/// Une fenetre illisible est simplement absente du resultat (l'editeur retombe alors sur le calcul de recharge pour ces appuis).
#[tauri::command]
pub async fn hud_scan(app: AppHandle, state: State<'_, AppState>, video: String, regions: Vec<HudReg>, size: f64, windows: Vec<[f64; 2]>) -> Result<Vec<HudWin>, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    check_args(&regions, size, &windows)?;
    let gen0 = CANCEL_GEN.load(Ordering::SeqCst);
    let total = windows.len();
    let (regions, done, sem) = (Arc::new(regions), Arc::new(AtomicUsize::new(0)), Arc::new(Semaphore::new(PARALLEL)));
    let mut tasks = Vec::with_capacity(total);
    for w in windows.iter().copied() {
        let (src, regions, done, sem, app) = (src.clone(), regions.clone(), done.clone(), sem.clone(), app.clone());
        tasks.push(tokio::spawn(async move {
            let _p = sem.acquire().await.ok()?;
            if CANCEL_GEN.load(Ordering::SeqCst) != gen0 { return None; }
            let r = scan_window(&src, &regions, size, w[0], w[1]).await.ok();
            let d = done.fetch_add(1, Ordering::SeqCst) + 1;
            if d % 4 == 0 || d == total { let _ = app.emit("hud-progress", serde_json::json!({ "done": d, "total": total })); }
            r.filter(|(n, _)| *n > 0).map(|(n, per_key)| HudWin {
                t0: w[0], fps: FPS, n, k: regions.iter().map(|r| r.k.clone()).collect(),
                data: b64(&per_key.concat()),
            })
        }));
    }
    let mut out = Vec::with_capacity(total);
    for t in tasks { if let Ok(Some(w)) = t.await { out.push(w); } }
    if CANCEL_GEN.load(Ordering::SeqCst) != gen0 { return Err("Annulé".into()); }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn regs() -> Vec<HudReg> { vec![HudReg { k: "Q".into(), x: 0.40, y: 0.92 }, HudReg { k: "W".into(), x: 0.43, y: 0.92 }] }

    #[test]
    fn base64_vecteurs_officiels() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"foob"), "Zm9vYg==");
        assert_eq!(b64(&[0xff, 0xff, 0xff]), "////");
        assert_eq!(b64(&[0, 0, 0]), "AAAA");
    }

    #[test]
    fn graphe_ffmpeg_une_zone_par_icone() {
        let g = filter_graph(&regs(), 0.03);
        assert!(g.starts_with("[0:v]fps=20,format=gray,split=2[s0][s1];"), "{g}");
        assert!(g.contains("[s0]crop=w='iw*0.03000':h='iw*0.03000':x='iw*0.40000-iw*0.01500':y='ih*0.92000-iw*0.01500',scale=4:4:flags=area[r0];"), "{g}");
        assert!(g.contains("[s1]crop=w='iw*0.03000':h='iw*0.03000':x='iw*0.43000-iw*0.01500'"), "{g}");
        assert!(g.ends_with("[r0][r1]hstack=inputs=2[o]"), "{g}");
        let un = filter_graph(&regs()[..1], 0.03);
        assert!(un.ends_with("[r0]null[o]") && un.contains("split=1[s0];"), "{un}");
    }

    #[test]
    fn separation_des_icones() {
        // 2 touches, 3 images : image f, ligne y, touche k, colonne x -> valeur = 100*k + 16*f + 4*y + x
        let (nk, frames) = (2usize, 3usize);
        let mut raw = Vec::new();
        for f in 0..frames { for y in 0..SIG { for k in 0..nk { for x in 0..SIG { raw.push((100 * k + 16 * f + 4 * y + x) as u8); } } } }
        let (n, per) = split_frames(&raw, nk);
        assert_eq!(n, 3);
        assert_eq!(per.len(), 2);
        for k in 0..nk { for f in 0..frames { for i in 0..16 { assert_eq!(per[k][f * 16 + i] as usize, 100 * k + 16 * f + i, "k{k} f{f} i{i}"); } } }
        // sortie tronquee : seules les images entieres comptent
        assert_eq!(split_frames(&raw[..raw.len() - 5], nk).0, 2);
        assert_eq!(split_frames(&[], 2).0, 0);
        assert_eq!(split_frames(&raw, 0).0, 0);
    }

    #[test]
    fn arguments_verifies() {
        let ok = [[1.0, 3.0]];
        assert!(check_args(&regs(), 0.03, &ok).is_ok());
        assert!(check_args(&regs()[..1], 0.03, &ok).is_err(), "au moins 2 icones");
        assert!(check_args(&regs(), 0.5, &ok).is_err());
        assert!(check_args(&regs(), f64::NAN, &ok).is_err());
        assert!(check_args(&regs(), 0.03, &[[3.0, 1.0]]).is_err());
        assert!(check_args(&regs(), 0.03, &[[0.0, 99.0]]).is_err(), "fenetre trop longue");
        assert!(check_args(&regs(), 0.03, &[[f64::NAN, 3.0]]).is_err());
        let mut r = regs(); r[0].x = 1.5;
        assert!(check_args(&r, 0.03, &ok).is_err());
        let mut r = regs(); r[0].k = "TROP".into();
        assert!(check_args(&r, 0.03, &ok).is_err());
        assert!(check_args(&regs(), 0.03, &vec![[0.0, 1.0]; MAX_WINDOWS + 1]).is_err());
    }

    /// Bout en bout avec le vrai ffmpeg : une video synthetique dont l'icone A s'assombrit a t = 2 s (comme un sort lance), l'icone B ne bouge pas.
    #[tokio::test]
    async fn lecture_reelle_d_un_assombrissement() {
        if std::process::Command::new(crate::ffmpeg::path()).arg("-version").output().is_err() { eprintln!("ffmpeg absent : test ignore"); return; }
        let dir = std::env::temp_dir().join(format!("lolclip_hud_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("synthese.mp4");
        // fond gris, deux carres blancs (A a x=0.30, B a x=0.50, y=0.80), A recouvert de noir a 55 % des t = 2 s
        let vf = "drawbox=x=iw*0.30-24:y=ih*0.80-24:w=48:h=48:color=white@1:t=fill,drawbox=x=iw*0.50-24:y=ih*0.80-24:w=48:h=48:color=white@1:t=fill,\
                  drawbox=x=iw*0.30-24:y=ih*0.80-24:w=48:h=48:color=black@0.55:t=fill:enable='gte(t,2)'";
        let st = ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x606060:s=640x360:r=30:d=5", "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15"]).arg(&video)
            .stdin(Stdio::null()).status().await.unwrap();
        assert!(st.success(), "creation de la video de test");
        let regs = vec![HudReg { k: "Q".into(), x: 0.30, y: 0.80 }, HudReg { k: "W".into(), x: 0.50, y: 0.80 }];
        let (n, per) = scan_window(&video, &regs, 0.04, 1.0, 4.0).await.expect("lecture");
        assert!((58..=62).contains(&n), "3 s a 20 i/s = 60 images, obtenu {n}");
        let mean = |k: usize, f: usize| per[k][f * 16..f * 16 + 16].iter().map(|&v| v as f64).sum::<f64>() / 16.0;
        let (a_avant, a_apres, b_avant, b_apres) = (mean(0, 5), mean(0, 50), mean(1, 5), mean(1, 50));   // t = 1,25 s et t = 3,5 s
        assert!(a_avant > 200.0 && b_avant > 200.0 && b_apres > 200.0, "icones claires au depart : {a_avant} {b_avant} {b_apres}");
        assert!(a_apres < 0.62 * a_avant && a_apres > 0.25 * a_avant, "l'icone A doit s'assombrir (~45 %) : {a_avant} -> {a_apres}");
        assert!((b_apres - b_avant).abs() < 12.0, "l'icone B ne bouge pas : {b_avant} -> {b_apres}");
        // l'assombrissement tombe bien a ~2 s : image 20 de la fenetre (t0 = 1 s, 20 i/s)
        let bascule = (0..n).find(|&f| mean(0, f) < 0.7 * a_avant).expect("assombrissement trouve");
        assert!((18..=23).contains(&bascule), "bascule a l'image {bascule} (attendu ~20 = 2,0 s)");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
