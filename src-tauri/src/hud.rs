//! Lecture AUTOMATIQUE du HUD dans la video : lancers des sorts (Q W E R D F) et score K/D/A, sans aucun calibrage.
//!
//! - Position : la barre de sorts est centree en bas. Son echelle (resolution x reglage d'echelle du jeu) est retrouvee en cherchant les bords des 4 icones.
//! - Lancer : le chiffre blanc de recharge qui apparait au centre de l'icone. C'est la verite du jeu : un appui sans effet n'affiche rien,
//!   et un sort lance est vu meme si sa touche n'a pas ete enregistree. L'icone affichee juste avant (E2 de Sylas, ultime vole) est rapportee.
//! - Score « 2/3/2 » en haut a droite : kills / morts / assists, pour les videos sans donnees de partie.
//! - Rien n'est ecrit sur le disque ; la video n'est jamais modifiee.
use std::{path::Path, process::Stdio, sync::{atomic::{AtomicU64, Ordering}, OnceLock}};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncReadExt;
use crate::{fsutil::checked_in, models::{EventKind, GameEvent}, recorder::ffmpeg_cmd, AppState};

const FPS: u32 = 15;
/// Zone des sorts, en pixels de reference (image de 1080 de haut, echelle 1), relative au centre bas de l'image.
const HUD_X: f64 = -176.0;
const HUD_Y: f64 = -100.0;
const HUD_W: usize = 280;
const HUD_H: usize = 46;
/// Zone du score, en haut a droite (pixels de reference).
const KDA_W: usize = 420;
const KDA_H: usize = 56;
/// Les deux zones empilees dans une seule image : une seule lecture de la video.
const OUT_W: usize = KDA_W;
const OUT_H: usize = HUD_H + KDA_H;
const FRAME: usize = OUT_W * OUT_H * 3;
/// Icones : touche, coin haut-gauche dans la zone des sorts, cote.
const SLOTS: [(&str, usize, usize, usize); 6] = [("Q", 5, 2, 42), ("W", 54, 2, 42), ("E", 104, 2, 42), ("R", 154, 2, 42), ("D", 209, 1, 32), ("F", 246, 1, 32)];
/// Centres des 4 sorts relatifs au centre bas, et demi-cote : servent a retrouver l'echelle.
const CENTERS: [(f64, f64); 4] = [(-150.5, -77.5), (-101.0, -77.5), (-51.5, -77.5), (-1.5, -77.5)];
const HALF: f64 = 22.0;
const MAX_SPANS: usize = 200;

/// Generation d'annulation : `hud_cancel` l'incremente.
static CANCEL_GEN: AtomicU64 = AtomicU64::new(0);

/// Chiffres 0-9 de la police du jeu (8 x 12, niveaux de gris) : recharges et score. Deux jeux : images nettes (1080p et plus) puis floues (720p).
const DIGITS: [[u8; 96]; 20] = [
    [56,91,181,227,225,167,72,30,89,208,225,183,214,233,189,51,174,233,134,42,65,216,234,108,224,227,72,6,16,168,239,175,234,218,43,4,26,143,237,211,237,214,30,4,34,128,234,230,237,220,32,5,35,119,231,226,236,225,41,5,34,125,232,208,229,231,86,7,41,147,232,169,198,239,169,27,56,191,232,98,108,222,233,186,196,229,174,39,46,98,186,234,216,159,67,10], // 0
    [0,10,53,156,228,178,53,0,0,17,146,220,235,174,51,0,0,76,215,232,243,167,40,0,0,82,150,183,237,166,39,0,0,17,33,148,236,166,38,0,0,12,25,146,236,165,38,0,0,21,37,152,238,165,38,0,0,21,39,153,238,165,38,0,0,19,38,152,237,164,38,0,0,20,40,154,237,166,39,0,0,21,57,162,239,178,47,0,0,20,104,201,247,231,85,0], // 1
    [53,127,198,226,231,191,113,58,155,213,197,167,210,232,206,84,225,208,69,30,68,220,230,132,228,202,46,7,32,191,234,152,217,214,93,15,63,213,228,113,101,112,18,18,122,233,208,40,38,33,11,37,205,226,123,11,36,37,45,164,233,160,42,4,37,52,146,231,184,56,10,11,48,119,225,209,81,32,26,65,110,221,239,215,182,176,196,213,218,241,246,247,247,248,243,221], // 2
    [193,228,241,242,247,248,242,201,187,189,179,182,212,236,194,101,45,25,7,18,164,211,65,7,20,18,13,118,216,109,16,1,12,21,82,208,180,78,15,3,18,43,179,236,238,194,76,30,29,46,92,143,209,242,233,148,24,26,31,29,37,183,241,196,53,68,36,20,27,142,233,214,200,188,63,22,46,187,239,181,224,229,204,168,196,235,214,108,98,164,222,238,226,176,89,28], // 3
    [20,21,21,130,235,248,176,63,18,18,50,186,241,241,164,47,25,23,138,219,206,238,150,12,20,53,196,173,166,234,153,14,22,134,222,97,133,236,156,15,55,189,176,54,127,237,158,15,135,224,106,14,126,237,158,16,185,227,176,149,201,242,214,160,225,244,246,245,248,246,245,242,49,48,26,19,141,237,164,35,17,8,2,4,122,233,152,11,17,16,20,34,183,247,210,33], // 4
    [95,190,243,246,250,252,242,185,104,188,215,183,177,178,174,125,128,201,159,34,2,1,1,1,142,207,155,36,4,6,5,4,159,218,219,174,144,93,43,25,169,221,241,243,246,239,172,92,41,42,34,51,141,227,241,186,34,34,15,2,14,145,238,213,67,77,48,27,30,129,227,226,204,192,82,24,38,166,242,206,230,234,204,166,184,233,223,141,102,161,223,241,233,185,99,33], // 5
    [33,28,61,163,240,214,143,61,32,54,186,231,199,97,38,35,54,168,233,191,54,12,3,6,112,229,214,75,20,11,10,18,184,232,171,187,226,195,110,36,233,238,224,181,206,237,228,110,237,233,123,20,35,166,238,199,241,221,38,1,4,72,230,234,238,221,36,4,18,77,227,225,228,232,120,17,43,141,231,178,131,219,223,166,170,222,212,76,37,113,198,232,223,178,82,16], // 6
    [237,240,244,245,248,251,249,233,192,168,157,158,172,220,236,174,48,23,13,15,46,212,218,74,21,13,6,16,109,234,181,17,25,20,27,49,198,227,108,6,32,31,37,85,236,200,40,1,36,34,56,167,237,141,14,3,37,35,84,224,224,79,4,7,36,46,134,235,188,26,6,23,32,63,196,234,146,17,10,32,37,101,231,226,104,14,14,34,45,156,242,228,85,11,16,32], // 7
    [45,106,188,230,236,200,113,46,108,211,211,161,177,221,217,99,179,232,133,40,36,173,233,138,190,228,116,23,23,143,226,128,140,221,195,81,89,200,202,53,65,169,233,234,238,225,115,21,82,168,224,208,219,234,209,77,197,227,132,32,32,164,238,194,220,212,70,11,13,87,222,230,216,225,94,28,45,135,225,201,173,224,213,165,178,220,219,117,66,145,212,238,230,194,108,23], // 8
    [53,115,193,225,225,184,95,36,130,211,203,161,192,223,205,83,209,218,93,29,48,174,232,157,223,188,42,5,15,116,225,201,225,196,47,10,24,125,227,216,217,226,110,35,58,177,237,202,164,224,222,178,187,228,235,172,68,143,200,211,171,200,225,110,38,38,24,22,106,215,201,43,31,35,42,83,200,219,106,13,35,52,123,205,221,142,39,7,75,157,212,219,125,40,11,17], // 9
    [69,118,169,192,199,184,127,60,106,172,191,163,167,207,188,106,149,204,162,77,79,174,216,148,181,214,122,23,26,135,221,181,199,213,99,8,19,118,218,201,208,209,88,6,22,113,214,210,213,209,87,6,23,111,212,210,211,214,97,10,24,114,211,202,201,224,120,18,24,123,215,187,179,227,155,49,45,145,217,160,132,200,199,143,138,193,197,109,77,142,200,216,214,201,140,49], // 0
    [0,0,136,188,211,182,1,0,0,1,184,227,231,191,1,0,0,1,196,224,226,186,1,0,0,1,156,191,215,182,1,0,0,1,102,161,213,188,1,0,0,0,76,149,214,193,1,0,0,0,79,153,216,193,1,0,0,1,88,160,219,191,1,0,0,1,90,161,217,188,1,0,0,1,92,162,218,191,1,0,0,1,109,178,233,212,1,0,0,1,119,181,229,211,1,0], // 1
    [92,143,169,184,195,186,142,81,140,174,152,147,181,215,187,106,168,165,88,60,115,203,211,130,172,149,48,12,72,187,216,135,150,132,43,18,91,198,207,117,97,83,30,40,138,217,182,82,43,29,22,84,185,213,135,45,21,24,62,148,202,164,73,18,27,64,134,189,164,83,23,8,54,128,195,194,116,45,30,37,122,208,242,217,158,128,134,119,164,231,235,219,209,218,224,169], // 2
    [100,156,162,168,181,191,171,112,124,173,171,186,222,231,174,102,84,98,94,145,205,194,110,50,22,16,33,118,171,120,38,5,9,28,89,167,164,77,14,1,28,81,168,226,199,119,49,16,38,85,148,202,223,204,138,71,32,57,81,107,160,220,203,126,48,54,30,20,79,188,223,155,107,111,44,17,80,190,218,148,154,194,145,125,169,219,185,106,137,207,211,210,218,200,120,51], // 3
    [14,20,57,128,193,203,158,93,12,30,90,174,234,232,170,86,18,56,128,193,228,221,157,69,35,96,161,181,193,200,148,60,65,136,170,144,153,191,152,61,101,159,143,91,124,192,158,62,145,179,126,76,128,200,171,83,189,217,174,144,180,224,212,148,182,207,190,185,209,235,233,182,107,114,102,117,173,218,204,138,36,30,17,48,146,223,190,94,10,7,4,34,134,213,172,70], // 4
    [62,138,171,177,180,185,163,84,83,182,209,192,179,180,154,80,94,190,176,112,80,80,69,37,101,190,141,44,8,4,2,1,114,216,191,121,72,44,23,7,108,201,213,203,195,171,118,48,72,118,123,141,190,229,199,97,36,46,36,44,104,197,227,130,45,53,18,2,34,148,223,142,98,128,59,14,50,162,226,138,134,210,168,128,153,212,207,107,112,204,216,209,212,205,142,55], // 5
    [27,41,96,160,188,159,104,68,33,79,156,197,172,108,56,38,62,133,196,174,102,42,18,12,107,178,210,159,95,60,38,22,156,205,210,174,161,159,123,76,193,222,194,154,168,207,201,151,215,225,160,82,81,154,218,205,225,213,115,25,15,89,200,225,228,207,94,10,5,67,188,224,212,213,121,33,26,96,200,212,159,200,184,130,123,171,202,167,87,151,204,208,203,197,161,97], // 6
    [66,166,167,173,181,190,180,67,80,160,153,164,196,226,215,90,53,83,71,94,160,214,198,87,12,14,12,52,137,187,150,63,2,11,24,85,164,173,103,36,12,35,67,144,201,160,66,15,18,52,102,177,197,125,38,3,20,71,136,197,172,86,21,1,17,93,165,200,137,51,10,2,17,122,186,190,105,27,4,2,24,169,219,189,92,21,7,4,29,184,216,166,74,18,11,6], // 7
    [77,128,171,180,188,190,151,97,134,183,178,136,141,196,205,150,179,208,143,62,61,152,217,180,182,208,130,34,32,127,196,161,146,196,167,97,96,161,175,113,103,176,211,191,194,215,171,84,102,168,211,208,212,222,184,107,152,186,165,122,121,169,203,170,208,205,109,26,23,106,214,220,220,204,94,25,29,104,213,218,192,207,151,106,113,164,209,176,138,186,199,193,196,203,175,107], // 8
    [105,149,183,192,198,197,161,109,169,193,177,146,157,200,208,167,209,194,120,55,70,148,211,207,225,179,72,10,24,101,200,226,227,182,75,10,24,104,203,233,218,207,133,69,79,150,219,229,187,212,189,143,142,191,228,215,130,168,179,159,163,203,220,186,70,92,104,113,153,203,202,145,38,39,42,80,155,209,176,96,40,54,84,138,190,190,121,45,54,98,162,211,205,137,56,10], // 9
];

/* ---------- petites briques d'image ---------- */
type Sig = Vec<f32>;

fn normalize(mut v: Sig) -> Sig {
    let mean = v.iter().sum::<f32>() / v.len().max(1) as f32;
    v.iter_mut().for_each(|x| *x -= mean);
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 1e-3 { v.iter_mut().for_each(|x| *x /= n); } else { v.iter_mut().for_each(|x| *x = 0.0); }
    v
}
fn ncc(a: &[f32], b: &[f32]) -> f32 { a.iter().zip(b).map(|(x, y)| x * y).sum() }

/// Tache claire d'un masque : boite (x1 / y1 exclus) et ses pixels.
struct Comp { x0: usize, y0: usize, x1: usize, y1: usize, px: Vec<(usize, usize)> }
impl Comp {
    fn w(&self) -> usize { self.x1 - self.x0 }
    fn h(&self) -> usize { self.y1 - self.y0 }
    fn of(px: Vec<(usize, usize)>) -> Option<Comp> {
        let x0 = px.iter().map(|p| p.0).min()?; let y0 = px.iter().map(|p| p.1).min()?;
        let x1 = px.iter().map(|p| p.0).max()? + 1; let y1 = px.iter().map(|p| p.1).max()? + 1;
        Some(Comp { x0, y0, x1, y1, px })
    }
}

/// Composantes connexes (8 voisins) d'un masque de largeur `w`, de gauche a droite.
fn components(mask: &[bool], w: usize) -> Vec<Comp> {
    if w == 0 { return vec![]; }
    let h = mask.len() / w;
    let mut seen = vec![false; mask.len()];
    let mut out = Vec::new();
    for start in 0..w * h {
        if !mask[start] || seen[start] { continue; }
        seen[start] = true;
        let (mut stack, mut px) = (vec![start], Vec::new());
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            px.push((x, y));
            for ny in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = ny * w + nx;
                    if mask[j] && !seen[j] { seen[j] = true; stack.push(j); }
                }
            }
        }
        if let Some(c) = Comp::of(px) { out.push(c); }
    }
    out.sort_by_key(|c| c.x0);
    out
}

/// Deux chiffres colles (tache trop large) : coupe a la colonne la moins fournie du milieu.
fn split_wide(c: Comp) -> Vec<Comp> {
    if c.w() * 4 <= c.h() * 5 { return vec![c]; }
    let (lo, hi) = (c.x0 + c.w() * 3 / 10, c.x0 + c.w() * 7 / 10);
    let cut = (lo..=hi).min_by_key(|x| c.px.iter().filter(|p| p.0 == *x).count()).unwrap_or(lo);
    let (left, right): (Vec<_>, Vec<_>) = c.px.into_iter().partition(|p| p.0 < cut);
    [Comp::of(left), Comp::of(right.into_iter().filter(|p| p.0 > cut).collect())].into_iter().flatten().collect()
}

/// Un « 0 » qui apparait peut se casser en deux arcs (lus « 11 ») : deux taches collees qui, reunies, font un zero net.
fn join_zeros(glyphs: Vec<Comp>, gray: &[u8], w: usize) -> Vec<Comp> {
    let mut out: Vec<Comp> = Vec::with_capacity(glyphs.len());
    for g in glyphs {
        if let Some(p) = out.last() {
            if g.x0 <= p.x1 + 1 && (g.x1 - p.x0) * 10 <= p.h().max(g.h()) * 9 && g.y0.abs_diff(p.y0) <= 2 {
                let px: Vec<_> = p.px.iter().chain(&g.px).copied().collect();
                if let Some(m) = Comp::of(px) {
                    if matches!(digit(gray, w, &m), (0, sc) if sc >= 0.8) { out.pop(); out.push(m); continue; }
                }
            }
        }
        out.push(g);
    }
    out
}

/// Reconnait un chiffre : sa tache ramenee a 12 de haut (proportions gardees, centree sur 8 de large), comparee aux modeles.
/// Retourne (chiffre, ressemblance).
fn digit(gray: &[u8], w: usize, c: &Comp) -> (u8, f32) {
    static TEMPLATES: OnceLock<Vec<Sig>> = OnceLock::new();
    let t = TEMPLATES.get_or_init(|| DIGITS.iter().map(|d| normalize(d.iter().map(|&x| x as f32).collect())).collect());
    let at = |x: usize, y: usize| gray[y * w + x] as f32;
    let (bw, bh) = (c.w() as f32, c.h().max(1) as f32);
    let cw = (bw * 12.0 / bh).clamp(1.0, 8.0);
    let mut v = Vec::with_capacity(96);
    for j in 0..12 {
        for i in 0..8 {
            let u = (i as f32 + 0.5 - (8.0 - cw) / 2.0) / cw;
            if !(0.0..=1.0).contains(&u) { v.push(0.0); continue; }
            let x = (c.x0 as f32 + u * bw - 0.5).clamp(c.x0 as f32, (c.x1 - 1) as f32);
            let y = (c.y0 as f32 + (j as f32 + 0.5) * bh / 12.0 - 0.5).clamp(c.y0 as f32, (c.y1 - 1) as f32);
            let (x0, y0) = (x as usize, y as usize);
            let (x1, y1) = ((x0 + 1).min(c.x1 - 1), (y0 + 1).min(c.y1 - 1));
            let (fx, fy) = (x - x0 as f32, y - y0 as f32);
            v.push(at(x0, y0) * (1.0 - fx) * (1.0 - fy) + at(x1, y0) * fx * (1.0 - fy) + at(x0, y1) * (1.0 - fx) * fy + at(x1, y1) * fx * fy);
        }
    }
    let v = normalize(v);
    t.iter().enumerate().map(|(i, m)| ((i % 10) as u8, ncc(&v, m))).fold((0, -1.0), |best, cur| if cur.1 > best.1 { cur } else { best })
}

/// Copie un carre de la zone des sorts (RGB).
fn crop_box(frame: &[u8], x0: usize, y0: usize, s: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(s * s * 3);
    for y in y0..y0 + s { out.extend_from_slice(&frame[(y * OUT_W + x0) * 3..(y * OUT_W + x0 + s) * 3]); }
    out
}
fn lum(p: &[u8]) -> f32 { (p[0] as f32 + p[1] as f32 + p[2] as f32) / 3.0 }
/// Croix rouge « indisponible » posee sur l'icone (sort en cours, controle subi).
fn red_cross(b: &[u8]) -> bool {
    let red = b.chunks_exact(3).filter(|p| p[0] > 150 && p[1] < 70 && p[2] < 70).count();
    red * 100 > b.len() / 3 * 6
}

/* ---------- lecture d'une icone ---------- */
/// Luminosite moyenne hors pixels tres clairs : une icone en recharge est assombrie.
fn brightness(b: &[u8]) -> f32 {
    let (sum, n) = b.chunks_exact(3).filter(|p| p.iter().min().is_some_and(|&m| m <= 170)).fold((0.0f32, 0usize), |a, p| (a.0 + lum(p), a.1 + 1));
    sum / n.max(1) as f32
}
/// Ce qu'on lit au centre d'une icone : rien, ou le temps de recharge affiche (secondes).
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Cd { None, Val(f32) }

fn read_cooldown(b: &[u8], s: usize) -> Cd {
    let (x0, x1, y0, y1) = (s * 5 / 100, s * 95 / 100, s * 20 / 100, s * 85 / 100);
    let (cw, ch) = (x1 - x0, y1 - y0);
    let (mut mn, mut mask) = (Vec::with_capacity(cw * ch), Vec::with_capacity(cw * ch));
    for y in y0..y1 {
        for x in x0..x1 {
            let p = &b[(y * s + x) * 3..(y * s + x) * 3 + 3];
            let (lo, hi) = (p[0].min(p[1]).min(p[2]), p[0].max(p[1]).max(p[2]));
            mn.push(lo);
            mask.push(lo > 170 && hi - lo < 60);
        }
    }
    let sf = s as f32;
    let (mut glyphs, mut small) = (Vec::new(), Vec::new());
    for c in components(&mask, cw) {
        let (w, h) = (c.w() as f32, c.h() as f32);
        if h >= sf * 0.22 && h <= sf * 0.56 && w <= sf * 0.6 && c.px.len() >= 10 { glyphs.extend(split_wide(c)); }
        else if w <= sf * 0.12 + 1.5 && h <= sf * 0.12 + 1.5 && c.px.len() >= 3 { small.push(c); }
    }
    let glyphs = join_zeros(glyphs, &mn, cw);
    let (Some(first), Some(last)) = (glyphs.first(), glyphs.last()) else { return Cd::None };
    // les chiffres de recharge sont centres : une tache claire sur le cote appartient au dessin de l'icone
    if ((first.x0 + last.x1) as f32 / 2.0 - cw as f32 / 2.0).abs() > sf * 0.22 { return Cd::None; }
    let read: Vec<(u8, f32)> = glyphs.iter().map(|c| digit(&mn, cw, c)).collect();
    if read.len() > 3 || read.iter().any(|r| r.1 < 0.7) { return Cd::None; }   // dessin clair de l'icone, ou chiffres a demi masques
    // un chiffre seul doit etre pose sur une icone assombrie : un trait clair du dessin ressemble a un « 1 »
    if read.len() == 1 && brightness(b) > 95.0 { return Cd::None; }
    // point decimal : petite tache basse entre les deux chiffres (et jamais de zero en tete d'un nombre entier)
    let dot = read.len() == 2 && small.iter().any(|d| (d.y0 + y0) as f32 > sf * 0.45 && d.x0 >= glyphs[0].x1.saturating_sub(1) && d.x1 <= glyphs[1].x0 + 1);
    let v = if read.len() == 2 && (dot || read[0].0 == 0) { read[0].0 as f32 + read[1].0 as f32 / 10.0 } else { read.iter().fold(0.0, |a, r| a * 10.0 + r.0 as f32) };
    Cd::Val(v)
}

/// Les differentes icones vues pretes a un emplacement (sort de base, reactivation, ultime vole...).
#[derive(Default)]
pub struct Arts { sigs: Vec<Sig>, count: Vec<u32>, thumbs: Vec<Vec<u8>> }
impl Arts {
    fn signature(b: &[u8], s: usize) -> Sig {
        let (x0, x1, y0, y1) = (s / 10, s * 9 / 10, s / 5, s * 4 / 5);
        let mut v = Vec::with_capacity(64);
        for j in 0..8 {
            for i in 0..8 {
                let (ax, bx) = (x0 + i * (x1 - x0) / 8, x0 + (i + 1) * (x1 - x0) / 8);
                let (ay, by) = (y0 + j * (y1 - y0) / 8, y0 + (j + 1) * (y1 - y0) / 8);
                let (mut sum, mut n) = (0.0, 0.0f32);
                for y in ay..by.max(ay + 1) { for x in ax..bx.max(ax + 1) { sum += lum(&b[(y * s + x) * 3..(y * s + x) * 3 + 3]); n += 1.0; } }
                v.push(sum / n.max(1.0));
            }
        }
        normalize(v)
    }
    /// Range l'icone `b` (cote `s`) et retourne son numero.
    fn add(&mut self, b: &[u8], s: usize) -> u8 {
        let sig = Self::signature(b, s);
        let best = self.sigs.iter().enumerate().map(|(i, m)| (i, ncc(&sig, m))).fold(None, |a: Option<(usize, f32)>, c| if a.is_none_or(|a| c.1 > a.1) { Some(c) } else { a });
        let id = match best {
            Some((i, sc)) if sc >= 0.7 || self.sigs.len() >= 16 => i,
            _ => { self.sigs.push(sig); self.count.push(0); self.thumbs.push(b.to_vec()); self.sigs.len() - 1 }
        };
        self.count[id] += 1;
        if self.count[id] == 4 { self.thumbs[id] = b.to_vec(); }   // apres l'eclat eventuel du retour de recharge
        id as u8
    }
}

/// Lecture d'un emplacement sur une image : chiffres, et icone affichee quand elle est prete.
#[derive(Clone, Copy, Debug)]
pub struct Reading { pub cd: Cd, pub art: Option<u8> }

fn read_frame(frame: &[u8], arts: &mut [Arts; 6]) -> [Reading; 6] {
    let mut out = [Reading { cd: Cd::None, art: None }; 6];
    for (i, &(_, x, y, s)) in SLOTS.iter().enumerate() {
        let b = crop_box(frame, x, y, s);
        let cd = read_cooldown(&b, s);
        let art = (cd == Cd::None && !red_cross(&b)).then(|| arts[i].add(&b, s));
        out[i] = Reading { cd, art };
    }
    out
}

/* ---------- lancers ---------- */
/// Un lancer : numero de l'image, recharge lue, derniere icone prete stable avant lui.
#[derive(Debug, PartialEq)]
pub struct Det { pub frame: usize, pub v: f32, pub art: Option<u8> }

/// Lancers d'un emplacement : la recharge APPARAIT (icone prete juste avant) ou repart plus haut (relance immediate, ultime vole).
/// Une recharge deja en cours au debut de la zone, ou qui reapparait apres avoir ete masquee, ne compte pas.
/// `min_gap` : ecart minimal entre deux lancers (sorts d'invocateur : longues recharges, chiffres parfois a demi masques).
pub fn detect(rd: &[Reading], fps: f64, min_gap: f64) -> Vec<Det> {
    let mut out: Vec<Det> = Vec::new();
    let (mut ready, mut end_last, mut end_max): (u32, Option<f64>, Option<f64>) = (0, None, None);
    let (mut stable, mut run): (Option<u8>, (Option<u8>, u32)) = (None, (None, 0));
    for (i, r) in rd.iter().enumerate() {
        let t = i as f64 / fps;
        let Cd::Val(v) = r.cd else {
            ready += 1;
            if let Some(a) = r.art {
                run = if run.0 == Some(a) { (run.0, run.1 + 1) } else { (Some(a), 1) };
                if run.1 >= 3 { stable = Some(a); }
            }
            continue;
        };
        let v = v as f64;
        let next = match rd.get(i + 1).map(|x| x.cd) { Some(Cd::Val(n)) => Some(n as f64), _ => None };
        let first = end_last.is_none() && ready > 0;
        let holds = next.is_some_and(|n| n <= v + 0.01 && n >= v - 1.05);
        if ready >= 2 || first {
            // une seule image, ou « 0.0 » : parasite. Un « 1 » seul doit durer (un trait clair du dessin lui ressemble)
            let thin = v == 1.0 && !(2..5).all(|j| matches!(rd.get(i + j).map(|x| x.cd), Some(Cd::Val(n)) if n <= 1.0));
            if !holds || v <= 0.05 || thin { continue; }
            // la meme recharge qui reapparait (icone un instant masquee) n'est pas un nouveau lancer ;
            // une recharge plus courte que celle qui tourne encore, apres un tres bref blanc, est une mauvaise lecture
            let same = end_last.is_some_and(|e| (t + v - e).abs() <= 2.2 && t < e + 0.5) || (ready < 15 && end_max.is_some_and(|e| t + v < e - 1.6));
            if !same && t > 0.55 && out.last().is_none_or(|d| t - d.frame as f64 / fps >= min_gap) {
                out.push(Det { frame: i, v: v as f32, art: stable });
                end_max = Some(t + v);
            }
        } else if let Some(m) = end_max.filter(|_| min_gap == 0.0) {
            if holds && t + v > m + 2.0 { out.push(Det { frame: i, v: v as f32, art: stable }); end_max = Some(t + v); }
        }
        end_last = Some(t + v);
        end_max = Some(end_max.map_or(t + v, |m| m.max(t + v)));
        ready = 0;
    }
    out
}

/* ---------- score ---------- */
#[derive(Clone, Copy, PartialEq)]
enum Tok { Digit(u8), Slash, Other }

/// Lit « K/D/A » dans la zone haut droite de l'image : le seul groupe de chiffres separes par deux barres obliques.
fn read_score(frame: &[u8]) -> Option<[u32; 3]> {
    let part = &frame[HUD_H * OUT_W * 3..];
    let (mut mn, mut mask) = (Vec::with_capacity(KDA_W * KDA_H), Vec::with_capacity(KDA_W * KDA_H));
    for p in part.chunks_exact(3) {
        let (lo, hi) = (p[0].min(p[1]).min(p[2]), p[0].max(p[1]).max(p[2]));
        mn.push(lo);
        mask.push(lo > 120 && hi - lo < 45);
    }
    let mut glyphs: Vec<(Comp, Tok)> = components(&mask, KDA_W).into_iter()
        .filter(|c| (8..=18).contains(&c.h()) && c.w() <= 14 && c.px.len() >= 7)
        .map(|c| {
            let third = (c.h() / 3).max(1);
            let mean = |top: bool| {
                let v: Vec<f32> = c.px.iter().filter(|p| if top { p.1 < c.y0 + third } else { p.1 + third >= c.y1 }).map(|p| p.0 as f32).collect();
                v.iter().sum::<f32>() / v.len().max(1) as f32
            };
            let widest = (c.y0..c.y1).map(|y| c.px.iter().filter(|p| p.1 == y).count()).max().unwrap_or(0);
            let tok = if c.w() * 4 <= c.h() * 3 && mean(true) - mean(false) >= c.h() as f32 * 0.18 && widest * 100 <= c.w() * 55 + 100 { Tok::Slash }
                else { let (d, sc) = digit(&mn, KDA_W, &c); if sc >= 0.75 { Tok::Digit(d) } else { Tok::Other } };
            (c, tok)
        }).collect();
    // lignes de texte, puis mots (ecart horizontal grand = nouveau groupe)
    glyphs.sort_by_key(|(c, _)| ((c.y0 + c.y1) / 8, c.x0));
    let mut groups: Vec<Vec<(Comp, Tok)>> = Vec::new();
    for g in glyphs {
        let joins = groups.last().and_then(|l| l.last()).is_some_and(|(p, _)| {
            (p.y0 + p.y1).abs_diff(g.0.y0 + g.0.y1) <= 7 && g.0.x0 >= p.x0 && g.0.x0.saturating_sub(p.x1) * 10 <= p.h() * 10
        });
        match groups.last_mut() { Some(l) if joins => l.push(g), _ => groups.push(vec![g]) }
    }
    groups.iter().find_map(|g| parse_score(g.iter().map(|x| x.1)))
}

fn parse_score(toks: impl Iterator<Item = Tok>) -> Option<[u32; 3]> {
    let (mut v, mut n, mut len) = ([0u32; 3], 0usize, 0);
    for t in toks {
        match t {
            Tok::Digit(d) if len < 3 => { v[n] = v[n] * 10 + d as u32; len += 1; }
            Tok::Slash if len > 0 && n < 2 => { n += 1; len = 0; }
            _ => return None,
        }
    }
    (n == 2 && len > 0).then_some(v)
}

/// Evenements (kills, morts, assists, series) deduits des changements de score. Un nouveau score doit etre lu deux fois de suite.
pub fn score_events(samples: &[(f64, Option<[u32; 3]>)]) -> Vec<GameEvent> {
    let mut out: Vec<GameEvent> = Vec::new();
    let ev = |kind, t: f64, detail| GameEvent { kind, game_time: t, video_time: t, mine: true, detail, killer: None, victim: None };
    let mut base: Option<[u32; 3]> = None;
    let mut pending: Option<([u32; 3], f64)> = None;
    for &(t, s) in samples {
        let Some(s) = s else { continue };
        if base == Some(s) { pending = None; continue; }
        if base.is_some_and(|b| (0..3).any(|i| s[i] < b[i] || s[i] - b[i] > 4)) { pending = None; continue; }   // lecture aberrante
        match pending {
            Some((p, t0)) if p == s => {
                if let Some(b) = base {
                    for (i, kind) in [EventKind::Kill, EventKind::Death, EventKind::Assist].into_iter().enumerate() {
                        for _ in b[i]..s[i] { out.push(ev(kind, (t0 - 0.3).max(0.0), None)); }
                    }
                }
                base = Some(s);
                pending = None;
            }
            _ => pending = Some((s, t)),
        }
    }
    let kills: Vec<f64> = out.iter().filter(|e| e.kind == EventKind::Kill).map(|e| e.video_time).collect();
    let mut streak = 1;
    for w in kills.windows(2) {
        streak = if w[1] - w[0] <= 10.0 { streak + 1 } else { 1 };
        if streak >= 2 { out.push(ev(EventKind::Multikill, w[1], Some(streak.to_string()))); }
    }
    out.sort_by(|a, b| a.video_time.total_cmp(&b.video_time));
    out
}

/* ---------- echelle du HUD ---------- */
/// Nettete des bords des 4 icones de sorts si la barre avait l'echelle `s` (image grise de 1080 de haut).
fn edge_score(g: &[u8], w: usize, s: f64) -> f32 {
    const H: f64 = 1080.0;
    let px = |x: f64, y: f64| g[(y.round() as usize).min(1079) * w + (x.round() as usize).min(w - 1)] as f32;
    let median = |mut v: Vec<f32>| { v.sort_by(f32::total_cmp); v[v.len() / 2] };
    let mut per = Vec::with_capacity(4);
    for (dx, dy) in CENTERS {
        let (cx, cy, h) = (w as f64 / 2.0 + s * dx, H + s * dy, s * HALF);
        let d = s.max(1.0);
        if cx - h - d < 0.0 || cx + h + d >= w as f64 - 1.0 || cy + h + d >= H - 1.0 { return 0.0; }
        let along = |a: f64, b: f64| (0..24).map(move |i| a + (b - a) * i as f64 / 23.0);
        let (u, v) = (along(cx - h * 0.85, cx + h * 0.85), along(cy - h * 0.85, cy + h * 0.85));
        let sides = [
            median(u.clone().map(|x| (px(x, cy - h + d) - px(x, cy - h - d)).abs()).collect()),
            median(u.map(|x| (px(x, cy + h - d) - px(x, cy + h + d)).abs()).collect()),
            median(v.clone().map(|y| (px(cx - h + d, y) - px(cx - h - d, y)).abs()).collect()),
            median(v.map(|y| (px(cx + h - d, y) - px(cx + h + d, y)).abs()).collect()),
        ];
        per.push(sides.into_iter().fold(f32::MAX, f32::min));
    }
    per.sort_by(f32::total_cmp);
    (per[1] + per[2] + per[3]) / 3.0   // une icone peut etre masquee
}

/// Echelle du HUD d'apres quelques images grises (hauteur 1080). `None` si aucune barre de sorts nette.
pub fn find_scale(frames: &[Vec<u8>]) -> Option<f64> {
    let scores: Vec<(f64, f32)> = (0..=300).map(|i| {
        let s = 0.5 + i as f64 * 0.005;
        let sum: f32 = frames.iter().filter(|f| f.len() >= 1080 && f.len() % 1080 == 0).map(|f| edge_score(f, f.len() / 1080, s)).sum();
        (s, sum / frames.len().max(1) as f32)
    }).collect();
    let best = scores.iter().copied().fold((1.0, 0.0f32), |a, c| if c.1 > a.1 { c } else { a });
    let second = scores.iter().filter(|c| (c.0 - best.0).abs() > 0.04).map(|c| c.1).fold(0.0f32, f32::max);
    (best.1 >= 5.0 && best.1 >= second * 1.2).then_some(best.0)
}

async fn gray_frame(src: &Path, t: f64) -> Option<Vec<u8>> {
    let out = ffmpeg_cmd().args(["-v", "error", "-ss", &format!("{t:.2}"), "-i"]).arg(src)
        .args(["-frames:v", "1", "-an", "-sn", "-vf", "scale=-2:1080,format=gray", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
        .stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output().await.ok()?;
    (!out.stdout.is_empty() && out.stdout.len() % 1080 == 0).then_some(out.stdout)
}

/* ---------- lecture d'une zone de la video ---------- */
/// Graphe ffmpeg : la zone des sorts et celle du score, ramenees aux dimensions de reference puis empilees.
fn graph(s: f64) -> String {
    let k = |v: f64| v * s / 1080.0;
    let (kw, kh) = (KDA_W as f64 / 1080.0, KDA_H as f64 / 1080.0);
    format!(
        "[0:v]fps={FPS},split=2[a][b];\
         [a]crop=w='ih*{:.5}':h='ih*{:.5}':x='iw/2+ih*({:.5})':y='ih+ih*({:.5})',scale={HUD_W}:{HUD_H}:flags=lanczos,format=rgb24,pad={OUT_W}:{HUD_H}:0:0[h];\
         [b]crop=w='ih*{kw:.5}':h='ih*{kh:.5}':x='iw-ih*{kw:.5}':y=0,scale={KDA_W}:{KDA_H}:flags=lanczos,format=rgb24[k];\
         [h][k]vstack[o]",
        k(HUD_W as f64), k(HUD_H as f64), k(HUD_X), k(HUD_Y))
}

/// Ce qui a ete lu dans une zone [a, b].
pub struct SpanRead { pub slots: [Vec<Reading>; 6], pub score: Vec<(f64, Option<[u32; 3]>)> }

/// Lit la zone [a, b] image par image. `tick` recoit le nombre d'images lues ; il renvoie `false` pour arreter.
pub async fn read_span(src: &Path, s: f64, a: f64, b: f64, arts: &mut [Arts; 6], mut tick: impl FnMut(usize) -> bool) -> Result<SpanRead, String> {
    let mut child = ffmpeg_cmd()
        .args(["-v", "error", "-ss", &format!("{a:.3}"), "-t", &format!("{:.3}", b - a), "-i"]).arg(src)
        .args(["-an", "-sn", "-filter_complex", &graph(s), "-map", "[o]", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    let mut pipe = child.stdout.take().ok_or("sortie ffmpeg indisponible")?;
    let mut out = SpanRead { slots: Default::default(), score: Vec::new() };
    let mut frame = vec![0u8; FRAME];
    let mut n = 0usize;
    while pipe.read_exact(&mut frame).await.is_ok() {
        for (i, r) in read_frame(&frame, arts).into_iter().enumerate() { out.slots[i].push(r); }
        if n % (FPS as usize / 2) == 0 { out.score.push((a + n as f64 / FPS as f64, read_score(&frame))); }
        n += 1;
        if !tick(n) { return Err("Annulé".into()); }
    }
    let ok = child.wait().await.map(|st| st.success()).unwrap_or(false);
    if !ok || n == 0 { return Err("ffmpeg n'a pas pu lire la vidéo".into()); }
    Ok(out)
}

/* ---------- commandes ---------- */
/// Un lancer lu a l'ecran. `art` : l'icone affichee juste avant (elle change pour une reactivation ou un ultime vole).
#[derive(Serialize, Debug)]
pub struct HudCast { pub t: f64, pub k: &'static str, pub v: f32, pub art: Option<u8> }
/// Icone relevee dans la video (RGB en base64), pour l'afficher telle qu'en jeu.
#[derive(Serialize)]
pub struct HudArt { pub k: &'static str, pub id: u8, pub size: usize, pub rgb: String }
/// `seen` : emplacements dont la recharge chiffree a ete vue (l'ecran peut alors faire foi pour ces touches).
#[derive(Serialize)]
pub struct HudRead { pub scale: f64, pub casts: Vec<HudCast>, pub arts: Vec<HudArt>, pub events: Vec<GameEvent>, pub seen: Vec<&'static str> }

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

fn check_spans(spans: &[[f64; 2]]) -> Result<(), String> {
    if spans.is_empty() || spans.len() > MAX_SPANS { return Err("Zones à analyser invalides".into()); }
    if spans.iter().any(|w| !(w[0].is_finite() && w[1].is_finite() && w[0] >= 0.0 && w[1] > w[0] && w[1] - w[0] <= 6.0 * 3600.0)) { return Err("Zone de temps invalide".into()); }
    Ok(())
}

/// Analyse les zones `spans` (secondes) : echelle du HUD, puis lancers et score. `tick` recoit les secondes de video lues.
pub async fn analyze(src: &Path, spans: &[[f64; 2]], tick: &mut (dyn FnMut(f64) -> bool + Send)) -> Result<HudRead, String> {
    // quelques images reparties dans les zones pour trouver la barre de sorts
    let total: f64 = spans.iter().map(|w| w[1] - w[0]).sum();
    let mut frames = Vec::new();
    for i in 0..6 {
        let mut left = total * (i as f64 + 0.5) / 6.0;
        let t = spans.iter().find_map(|w| { let l = w[1] - w[0]; if left <= l { Some(w[0] + left) } else { left -= l; None } });
        if let Some(t) = t { if let Some(f) = gray_frame(src, t).await { frames.push(f); } }
        if !tick(0.0) { return Err("Annulé".into()); }
    }
    let scale = find_scale(&frames).ok_or("Barre de sorts introuvable (HUD masqué, ou autre jeu)")?;
    let mut arts: [Arts; 6] = Default::default();
    let (mut casts, mut events, mut done, mut seen) = (Vec::new(), Vec::new(), 0.0, [false; 6]);
    for w in spans {
        let read = read_span(src, scale, w[0], w[1], &mut arts, |n| tick(done + n as f64 / FPS as f64)).await?;
        done += w[1] - w[0];
        for (i, rd) in read.slots.iter().enumerate() {
            seen[i] |= rd.iter().any(|r| matches!(r.cd, Cd::Val(v) if v >= 1.5));
            let gap = if SLOTS[i].3 < 42 { 8.0 } else { 0.0 };
            casts.extend(detect(rd, FPS as f64, gap).into_iter().filter(|d| gap == 0.0 || d.v >= 85.0).map(|d| HudCast { t: w[0] + d.frame as f64 / FPS as f64, k: SLOTS[i].0, v: d.v, art: d.art }));
        }
        events.extend(score_events(&read.score));
    }
    let mut used = Vec::new();
    for c in &casts {
        let Some(i) = SLOTS.iter().position(|s| s.0 == c.k) else { continue };
        if let Some(a) = c.art { if !used.contains(&(i, a)) { used.push((i, a)); } }
    }
    casts.sort_by(|a, b| a.t.total_cmp(&b.t));
    let arts = used.into_iter().filter_map(|(i, a)| arts[i].thumbs.get(a as usize).map(|p| HudArt { k: SLOTS[i].0, id: a, size: SLOTS[i].3, rgb: b64(p) })).collect();
    let seen = SLOTS.iter().zip(seen).filter_map(|(s, v)| v.then_some(s.0)).collect();
    Ok(HudRead { scale, casts, arts, events, seen })
}

/// Annule l'analyse en cours.
#[tauri::command]
pub fn hud_cancel() { CANCEL_GEN.fetch_add(1, Ordering::SeqCst); }

/// Lit les sorts lances et le score dans les zones `spans` (secondes de video) de `video`. Progression : `hud-progress` { done, total } (secondes).
#[tauri::command]
pub async fn hud_read(app: AppHandle, state: State<'_, AppState>, video: String, spans: Vec<[f64; 2]>) -> Result<HudRead, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    check_spans(&spans)?;
    let gen0 = CANCEL_GEN.load(Ordering::SeqCst);
    let total: f64 = spans.iter().map(|w| w[1] - w[0]).sum();
    let mut last = -10.0;
    analyze(&src, &spans, &mut |done| {
        if done - last >= 2.0 { last = done; let _ = app.emit("hud-progress", serde_json::json!({ "done": done.min(total), "total": total })); }
        CANCEL_GEN.load(Ordering::SeqCst) == gen0
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rd(seq: &[(usize, Cd)]) -> Vec<Reading> { seq.iter().flat_map(|&(n, cd)| std::iter::repeat_n(Reading { cd, art: (cd == Cd::None).then_some(0) }, n)).collect() }
    fn at(d: &[Det]) -> Vec<usize> { d.iter().map(|x| x.frame).collect() }

    #[test]
    fn un_lancer_par_recharge() {
        // prete 1 s, recharge 3 s (chiffres 3, 2, 1), prete 1 s, relance
        let s = rd(&[(15, Cd::None), (15, Cd::Val(3.0)), (15, Cd::Val(2.0)), (15, Cd::Val(1.0)), (15, Cd::None), (15, Cd::Val(3.0))]);
        assert_eq!(at(&detect(&s, 15.0, 0.0)), [15, 75]);
    }
    #[test]
    fn recharge_deja_en_cours_ou_masquee() {
        let s = rd(&[(15, Cd::Val(9.0)), (15, Cd::Val(8.0)), (6, Cd::None), (15, Cd::Val(7.0)), (6, Cd::None), (15, Cd::Val(6.0))]);
        assert!(detect(&s, 15.0, 0.0).is_empty(), "{:?}", detect(&s, 15.0, 0.0));
    }
    #[test]
    fn relance_immediate_et_ultime_vole() {
        // fin de recharge et relance sans image « prete » ; puis 50 -> 91 (ultime vole) ; puis retour a 49 (pas un lancer)
        let s = rd(&[(15, Cd::None), (15, Cd::Val(1.0)), (2, Cd::Val(0.1)), (15, Cd::Val(5.0)), (60, Cd::None)]);
        assert_eq!(at(&detect(&s, 15.0, 0.0)), [15, 32]);
        let r = rd(&[(30, Cd::None), (3, Cd::Val(50.0)), (6, Cd::None), (8, Cd::Val(91.0)), (15, Cd::Val(49.0))]);
        assert_eq!(at(&detect(&r, 15.0, 0.0)), [30, 39]);
    }
    #[test]
    fn lecture_aberrante_ignoree() {
        let s = rd(&[(15, Cd::None), (15, Cd::Val(296.0)), (15, Cd::Val(2.0)), (15, Cd::Val(283.0)), (1, Cd::Val(4.0)), (15, Cd::None), (1, Cd::Val(7.0)), (15, Cd::None)]);
        assert_eq!(at(&detect(&s, 15.0, 0.0)), [15]);
        // sort d'invocateur : « 100 » (chiffre masque) puis « 297 » ne fait pas un 2e lancer
        let f = rd(&[(15, Cd::None), (15, Cd::Val(100.0)), (15, Cd::Val(297.0)), (3, Cd::None), (15, Cd::Val(296.0))]);
        assert_eq!(at(&detect(&f, 15.0, 8.0)), [15]);
    }
    #[test]
    fn score_vers_evenements() {
        let v = |k, d, a| Some([k, d, a]);
        let s = [(0.0, v(2, 3, 2)), (0.5, v(2, 3, 2)), (1.0, None), (1.5, v(3, 3, 2)), (2.0, v(3, 3, 2)), (2.5, v(4, 3, 2)), (3.0, v(4, 3, 2)), (3.5, v(44, 3, 2)), (4.0, v(4, 3, 3)), (4.5, v(4, 3, 3))];
        let e = score_events(&s);
        let got: Vec<(EventKind, f64)> = e.iter().map(|x| (x.kind, x.video_time)).collect();
        assert_eq!(got, [(EventKind::Kill, 1.2), (EventKind::Kill, 2.2), (EventKind::Multikill, 2.2), (EventKind::Assist, 3.7)]);
        assert_eq!(e[2].detail.as_deref(), Some("2"));
    }
    #[test]
    fn score_illisible() {
        use Tok::{Digit as D, Other, Slash as S};
        assert_eq!(parse_score([D(1), D(2), S, D(0), S, D(3)].into_iter()), Some([12, 0, 3]));
        assert_eq!(parse_score([D(1), D(8), Other, Other, D(1), D(8)].into_iter()), None);
        assert_eq!(parse_score([D(1), S, D(2)].into_iter()), None);
        assert_eq!(parse_score([D(1), S, S, D(2)].into_iter()), None);
    }
    #[test]
    fn chiffres_reconnus() {
        // un modele relu tel quel (boite de 8 x 12) doit etre reconnu
        for (i, t) in DIGITS.iter().enumerate() {
            let d = i % 10;
            let c = Comp { x0: 0, y0: 0, x1: 8, y1: 12, px: vec![] };
            let (got, sc) = digit(t, 8, &c);
            assert_eq!((got as usize, sc > 0.98), (d, true), "modele {i} : {sc}");
        }
    }
    #[test]
    fn graphe_et_arguments() {
        let g = graph(1.0);
        assert!(g.starts_with("[0:v]fps=15,split=2[a][b];[a]crop=w='ih*0.25926':h='ih*0.04259':x='iw/2+ih*(-0.16296)':y='ih+ih*(-0.09259)'"), "{g}");
        assert!(g.ends_with("[h][k]vstack[o]"), "{g}");
        assert!(check_spans(&[[0.0, 10.0]]).is_ok());
        assert!(check_spans(&[]).is_err() && check_spans(&[[5.0, 5.0]]).is_err() && check_spans(&[[f64::NAN, 5.0]]).is_err());
        assert_eq!(b64(b"foob"), "Zm9vYg==");
    }
    /// Lecture d'une vraie video : `LOLCLIP_SAMPLE=partie.mp4 cargo test -- --ignored --nocapture vraie_video`.
    #[tokio::test]
    #[ignore]
    async fn vraie_video() {
        let Ok(path) = std::env::var("LOLCLIP_SAMPLE") else { return };
        let dur: f64 = std::env::var("LOLCLIP_DUR").ok().and_then(|x| x.parse().ok()).unwrap_or(60.0);
        let r = analyze(Path::new(&path), &[[0.0, dur]], &mut |_| true).await.expect("analyse");
        println!("echelle {:.3}", r.scale);
        for c in &r.casts { println!("{:>6.2} {} v={} art={:?}", c.t, c.k, c.v, c.art); }
        for e in &r.events { println!("{:>6.2} {:?} {:?}", e.video_time, e.kind, e.detail); }
        println!("seen {:?}", r.seen);
        if let Ok(out) = std::env::var("LOLCLIP_JSON") { std::fs::write(out, serde_json::to_string(&r).unwrap()).unwrap(); }
    }
}
