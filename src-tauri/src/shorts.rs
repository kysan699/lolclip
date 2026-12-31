//! Editeur de Shorts 9:16 : montage multi-sequences (coupes, transitions, vitesse, zoom), audio additionnel,
//! stickers, sous-titres ASS, export FFmpeg et detection des pics audio.
//! Aucun code ne tourne tant que l'utilisateur n'utilise pas l'editeur.
use std::{path::{Path, PathBuf}, process::Stdio, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, MutexGuard}, time::{SystemTime, UNIX_EPOCH}};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::{fsutil::{checked_in, clean_stem, io_msg, unique_path}, normalize, recorder::{export_encoder, ffmpeg_cmd}, storage, AppState};

/// Rendus simultanes au maximum. L'interface en lance 1 ou 2 selon le PC (voir `export_slots`) ; ceci est la limite dure.
const SLOTS: usize = 2;
struct Running { job: String, stop: Arc<AtomicBool> }
static RUNNING: Mutex<[Option<Running>; SLOTS]> = Mutex::new([const { None }; SLOTS]);
fn running() -> MutexGuard<'static, [Option<Running>; SLOTS]> { RUNNING.lock().unwrap_or_else(|e| e.into_inner()) }
/// Place occupee par un rendu, liberee automatiquement (meme si l'export est interrompu ou echoue) : jamais de rendu fantome.
struct Slot { index: usize, stop: Arc<AtomicBool> }
impl Slot {
    fn take(job: &str) -> Result<Slot, String> {
        let mut r = running();
        if r.iter().flatten().any(|x| x.job == job) { return Err("Cet export est déjà en cours".into()); }
        let index = r.iter().position(Option::is_none).ok_or("Un export est deja en cours")?;
        let stop = Arc::new(AtomicBool::new(false));
        r[index] = Some(Running { job: job.into(), stop: stop.clone() });
        Ok(Slot { index, stop })
    }
}
impl Drop for Slot { fn drop(&mut self) { running()[self.index] = None; } }

/// Exports conseilles en meme temps : 2 sur un PC confortable (12 coeurs logiques et 16 Go de RAM), sinon 1.
fn slots_for(cores: usize, ram: u64) -> usize { if cores >= 12 && ram >= 15 * 1024 * 1024 * 1024 { SLOTS } else { 1 } }   // 16 Go installes s'affichent souvent 15,x
#[tauri::command]
pub fn export_slots() -> usize {
    let mut s = sysinfo::System::new(); s.refresh_memory();
    slots_for(std::thread::available_parallelism().map_or(1, usize::from), s.total_memory())
}

/// Vrai tant que la file d'export travaille : fermer la fenetre la cache au lieu de la detruire, sinon la file s'arreterait.
static KEEP: AtomicBool = AtomicBool::new(false);
#[tauri::command]
pub fn export_busy(on: bool) { KEEP.store(on, Ordering::SeqCst); }
pub fn keep_window() -> bool { KEEP.load(Ordering::SeqCst) }

/// Au-dela, le graphe de filtres passe par un fichier : Windows limite la ligne de commande a 32 767 caracteres,
/// et un montage qui affiche beaucoup d'actions (environ 25) la depasse : l'export echoue alors sans produire de video.
const GRAPH_INLINE_MAX: usize = 8_000;

/// Option ffmpeg qui lit le graphe dans un fichier : `-/filter_complex` (ffmpeg recent, celui livre avec l'application),
/// `-filter_complex_script` pour un ffmpeg plus ancien. L'aide de ffmpeg dit lequel des deux il connait.
async fn graph_file_option() -> &'static str {
    static OPT: tokio::sync::OnceCell<&'static str> = tokio::sync::OnceCell::const_new();
    OPT.get_or_init(|| async {
        let help = ffmpeg_cmd().args(["-hide_banner", "-h", "full"]).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output().await;
        match help { Ok(o) if String::from_utf8_lossy(&o.stdout).contains("filter_complex_script") => "-filter_complex_script", _ => "-/filter_complex" }
    }).await
}

/// Zone de recadrage, en coordonnees normalisees (0..1) de la video source.
#[derive(Deserialize, Clone)]
pub struct Box4 { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }

impl Box4 {
    fn crop(&self) -> String {
        let w = self.w.clamp(0.02, 1.0);
        let h = self.h.clamp(0.02, 1.0);
        let (x, y) = (self.x.clamp(0.0, 1.0 - w), self.y.clamp(0.0, 1.0 - h));
        format!("crop=w=iw*{w:.5}:h=ih*{h:.5}:x=iw*{x:.5}:y=ih*{y:.5}")
    }
}

/// Rectangle libre dans le cadre de sortie (fractions du cadre ; x, y = coin haut-gauche, peut deborder du cadre).
#[derive(Deserialize, Clone)]
pub struct Rect4 { pub x: f64, pub y: f64, pub w: f64, pub h: f64 }

impl Rect4 {
    /// Position et taille en pixels de sortie, arrondies au pair (format 4:2:0).
    fn px(&self, ow: i32, oh: i32) -> (i32, i32, i32, i32) {
        let ev = |v: f64| ((v / 2.0).round() as i32) * 2;
        let (x, y) = (ev(self.x.clamp(-8.0, 8.0) * ow as f64), ev(self.y.clamp(-8.0, 8.0) * oh as f64));
        let w = ev(self.w.clamp(0.02, 8.0) * ow as f64).clamp(2, 16384);
        let h = ev(self.h.clamp(0.02, 8.0) * oh as f64).clamp(2, 16384);
        (x, y, w, h)
    }
}

fn full_rect() -> Rect4 { Rect4 { x: 0.0, y: 0.0, w: 1.0, h: 1.0 } }
fn full_crop() -> Box4 { Box4 { x: 0.0, y: 0.0, w: 1.0, h: 1.0 } }

/// Une sequence de la timeline : un extrait de la source, sa vitesse, son zoom et la transition d'entree.
#[derive(Deserialize)]
pub struct SegSpec { pub start: f64, pub end: f64, pub speed: f64, pub zoom: f64, pub anim: bool, pub tr: String, pub trd: f64,
    /// Sequence desactivee : image noire et silence, la duree est conservee.
    #[serde(default)] pub off: bool,
    /// Zoom dynamique (Ken Burns) et spotlight : optionnels, toujours reassaini par `Zf::clamped` / `Sp::clamped`.
    #[serde(default)] pub zf: Option<Zf>,
    #[serde(default)] pub sp: Option<Sp> }

#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Zf { pub z0: f64, pub z1: f64, pub fx: f64, pub fy: f64, #[serde(default)] pub ease: String }
#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Sp { pub x: f64, pub y: f64, pub r: f64, pub dim: f64, pub feather: f64 }

fn fin01(v: f64, d: f64) -> f64 { if v.is_finite() { v.clamp(0.0, 1.0) } else { d } }
impl Zf {
    /// Zoom >= 1 (max 4), point focal dans 0..=1, easing "lin" ou "io" (defaut).
    pub fn clamped(&self) -> Zf {
        let z = |v: f64, d: f64| if v.is_finite() { v.clamp(1.0, 4.0) } else { d };
        Zf { z0: z(self.z0, 1.0), z1: z(self.z1, 1.0), fx: fin01(self.fx, 0.5), fy: fin01(self.fy, 0.5), ease: if self.ease == "lin" { "lin".into() } else { "io".into() } }
    }
    /// Fenetre source normalisee (x, y, w) a l'avancement u (0..1) : toujours incluse dans l'image. Miroir de `zoomRect` (focus.ts).
    #[cfg(test)]   // reference de calcul pour les tests (le rendu reel passe par les filtres ffmpeg)
    pub fn rect(&self, u: f64) -> (f64, f64, f64) {
        let c = self.clamped(); let u = fin01(u, 0.0);
        let e = if c.ease == "lin" { u } else { u * u * (3.0 - 2.0 * u) };
        let w = 1.0 / (c.z0 + (c.z1 - c.z0) * e).max(1.0);
        ((c.fx - w / 2.0).clamp(0.0, 1.0 - w), (c.fy - w / 2.0).clamp(0.0, 1.0 - w), w)
    }
}
impl Sp {
    pub fn clamped(&self) -> Sp {
        Sp { x: fin01(self.x, 0.5), y: fin01(self.y, 0.5), r: if self.r.is_finite() { self.r.clamp(0.02, 1.0) } else { 0.25 },
             dim: if self.dim.is_finite() { self.dim.clamp(0.0, 0.95) } else { 0.6 }, feather: fin01(self.feather, 0.4) }
    }
}

#[derive(Deserialize)]
pub struct AudioSpec {
    pub path: String, pub at: f64, pub vol: f64,
    pub src_in: f64, pub len: f64,   // extrait du fichier utilise (apres decoupe)
    pub fi: f64, pub fo: f64,        // fondu d'entree / de sortie (s)
    pub duck: bool,                  // auto-ducking : baisse quand l'audio du jeu est fort
}

/// Video importee (meme, illustration, overlay) incrustee librement sur la timeline.
#[derive(Deserialize)]
pub struct OverlaySpec { pub path: String, pub src_in: f64, pub len: f64, pub at: f64, pub x: f64, pub y: f64, pub w: f64, pub vol: f64,
    /// Opacite 0..1 ; absente = 1 (aucun filtre ajoute).
    #[serde(default = "full_op")] pub op: f64 }

/// Effet de la piste « Effets » (temps = timeline de sortie) : punch, zin, zout, shake, flash, dip, vig, bars, mblur, glitch.
/// `a` = intensite propre a l'effet (voir `fx_chain`).
#[derive(Deserialize, Clone)]
pub struct FxSpec { pub kind: String, pub s: f64, pub e: f64, pub a: f64, /** Second reglage (contraste du noir et blanc). */ #[serde(default)] pub b: Option<f64> }

#[derive(Deserialize)]
pub struct StickerSpec { pub png: Vec<u8>, pub x: f64, pub y: f64, pub w: f64, pub start: f64, pub end: f64, #[serde(default = "full_op")] pub op: f64 }

fn full_op() -> f64 { 1.0 }
/// Maillon d'opacite a la suite de `format=rgba` ; vide a 100 % (ou valeur invalide) : le graphe reste alors identique.
fn op_filter(op: f64) -> String { if op < 0.999 { format!(",colorchannelmixer=aa={:.3}", op.max(0.0)) } else { String::new() } }

/// Incrustation k (entree [idx:v]) posee sur [vl] -> [vo{k}].
fn overlay_part(k: usize, idx: usize, vl: &str, o: &OverlaySpec, ow: f64, oh: f64) -> String {
    let (cx, cy, at) = (o.x.clamp(0.0, 1.0) * ow, o.y.clamp(0.0, 1.0) * oh, o.at.max(0.0));
    format!("[{idx}:v]setpts=PTS-STARTPTS+{at:.3}/TB,scale={:.0}:-2,format=rgba{}[ov{k}];\
             [{vl}][ov{k}]overlay=x={cx:.1}-w/2:y={cy:.1}-h/2:eof_action=pass:enable='between(t,{at:.3},{:.3})'[vo{k}]",
            o.w.clamp(0.1, 1.0) * ow, op_filter(o.op), at + o.len)
}
/// Sticker k (image [idx:v]) pose sur [vl] -> [vs{k}].
fn sticker_part(k: usize, idx: usize, vl: &str, st: &StickerSpec, ow: f64, oh: f64) -> String {
    let (cx, cy) = (st.x.clamp(0.0, 1.0) * ow, st.y.clamp(0.0, 1.0) * oh);
    format!("[{idx}:v]scale={:.0}:-1,format=rgba{}[st{k}];[{vl}][st{k}]overlay=x={cx:.1}-w/2:y={cy:.1}-h/2:enable='between(t,{:.3},{:.3})'[vs{k}]",
            st.w.clamp(40.0, ow), op_filter(st.op), st.start.max(0.0), st.end)
}

/// Overlay d'actions : icone telechargee depuis Data Dragon (liste blanche), et une "instance" par apparition.
#[derive(Deserialize)]
pub struct KbIcon { pub id: String, pub url: String }

/// Une apparition d'icone : glissement de (x0,y0) vers (x1,y1) (centre, pixels de sortie), fondus, duree.
#[derive(Deserialize)]
pub struct KbInst {
    pub icon: String, pub x0: f64, pub y0: f64, pub x1: f64, pub y1: f64,
    pub ts: f64, pub te: f64, pub slide: f64, pub fi: f64, pub fo: f64, pub size: f64, pub opacity: f64,
    /// Rayon des coins de l'icone (px de sortie) : 0 = coins carres.
    #[serde(default)] pub r: f64,
}

#[derive(Deserialize)]
pub struct ShortSpec {
    pub video: String,
    pub out_w: u32, pub out_h: u32,           // format de sortie : 1080x1920, 1920x1080, 1080x1080, 1080x1350
    // mise en page "blur" : deux calques libres poses sur un cadre noir (memes valeurs que le moniteur programme)
    #[serde(default = "full_rect")] pub fg_rect: Rect4,   // calque gameplay net (zone source = `a`)
    #[serde(default = "full_rect")] pub bg_rect: Rect4,   // calque d'arriere-plan flou
    #[serde(default = "full_crop")] pub bg_crop: Box4,    // zone de la video source montree dans le fond
    #[serde(default = "default_blur_sigma")] pub blur_sigma: f64,  // intensite 0..20 (1 = 1/108 de la largeur de sortie)
    pub layout: String,        // "center" | "blur" | "split"
    pub a: Box4,
    pub b: Option<Box4>,
    pub pip_top: bool,
    pub pip_ratio: f64,
    pub ass: Option<String>,   // sous-titres + textes (ASS), temps = temps de la timeline de sortie
    #[serde(default)] pub ass_top: Option<String>,   // dessus de l'overlay d'actions (badges, chevrons) : applique apres les icones
    pub segs: Vec<SegSpec>,
    pub main_vol: f64,
    pub audios: Vec<AudioSpec>,
    pub overlays: Vec<OverlaySpec>,
    pub stickers: Vec<StickerSpec>,
    #[serde(default)] pub fx: Vec<FxSpec>,   // effets de la piste « Effets » (camera, VFX), appliques a la video avant les incrustations
    #[serde(default)]
    pub kb_icons: Vec<KbIcon>,
    #[serde(default)]
    pub kb: Vec<KbInst>,
    #[serde(default)] pub look: String,   // rendu couleur (voir `look_chain`) ; absent ou inconnu = image telle quelle
    #[serde(default)] pub loud: f64,      // volume vise en LUFS (-30..-8) ; 0 = mixage tel quel
}

fn default_blur_sigma() -> f64 { 5.0 }

/// Mise en page de la sequence i (entree [i:v], sortie [c{i}]) pour le format de sortie choisi.
fn composite(s: &ShortSpec, i: usize) -> Result<String, String> {
    let a = &s.a;
    let (ow, oh) = (s.out_w as i32, s.out_h as i32);
    match s.layout.as_str() {
        "center" => Ok(format!("[{i}:v]{},scale={ow}:{oh}:flags=lanczos,setsar=1[c{i}]", a.crop())),
        "blur" => {
            // Cadre noir, puis fond (zone source libre -> reduite au 1/5 -> floutee -> agrandie a la taille du calque),
            // puis gameplay net. Les calques sont poses aux coordonnees du moniteur programme et peuvent deborder du cadre.
            let (gx, gy, gw, gh) = s.fg_rect.px(ow, oh);
            let (bx, by, bw, bh) = s.bg_rect.px(ow, oh);
            let (sw, sh) = ((bw / 5).max(2), (bh / 5).max(2));
            let sigma = s.blur_sigma.clamp(0.0, 20.0) * ow as f64 / 108.0 / 5.0;   // meme echelle que l'apercu
            let blur = if sigma > 0.05 { format!(",gblur=sigma={sigma:.2}") } else { String::new() };
            Ok(format!(
                "[{i}:v]split=3[k{i}][a{i}][b{i}];\
                 [k{i}]scale={ow}:{oh}:flags=neighbor,drawbox=x=0:y=0:w={ow}:h={oh}:color=black:t=fill[z{i}];\
                 [a{i}]{bc},scale={sw}:{sh}:flags=bilinear{blur},scale={bw}:{bh}:flags=bilinear,eq=brightness=-0.1[g{i}];\
                 [b{i}]{ac},scale={gw}:{gh}:flags=lanczos,setsar=1[f{i}];\
                 [z{i}][g{i}]overlay=x={bx}:y={by}[w{i}];\
                 [w{i}][f{i}]overlay=x={gx}:y={gy}[c{i}]",
                bc = s.bg_crop.crop(), ac = a.crop()))
        }
        "split" => {
            let b = s.b.as_ref().ok_or("Seconde zone manquante")?;
            let hb = (((oh as f64) * s.pip_ratio.clamp(0.2, 0.5) / 2.0).round() as i32) * 2;
            let ha = oh - hb;
            let stack = if s.pip_top { format!("[mb{i}][ma{i}]vstack") } else { format!("[ma{i}][mb{i}]vstack") };
            Ok(format!(
                "[{i}:v]split=2[a{i}][b{i}];\
                 [a{i}]{},scale={ow}:{ha}:flags=lanczos,setsar=1[ma{i}];\
                 [b{i}]{},scale={ow}:{hb}:flags=lanczos,setsar=1[mb{i}];\
                 {stack}[c{i}]", a.crop(), b.crop()))
        }
        _ => Err("Mise en page inconnue".into()),
    }
}

/// Video d'une sequence : mise en page, vitesse, zoom (fixe ou anime), 60 fps -> [sv{i}].
fn seg_video(s: &ShortSpec, i: usize, g: &SegSpec, len: f64) -> Result<String, String> {
    let mut f = format!("{};[c{i}]setpts=(PTS-STARTPTS)/{:.4},fps=60", composite(s, i)?, g.speed);
    if let Some(z) = &g.zf {
        // zoom dynamique : z(u) et fenetre bornee dans l'image ; u = avancement sur la sequence (60 i/s)
        let z = z.clamped();
        let u = format!("min(1,on/{:.1})", (len * 60.0).max(1.0));
        let e = if z.ease == "lin" { u.clone() } else { format!("({u})*({u})*(3-2*({u}))") };
        f += &format!(",zoompan=z='max(1,{:.4}+({:.4})*({e}))':x='clip({:.4}*iw-iw/zoom/2,0,iw-iw/zoom)':y='clip({:.4}*ih-ih/zoom/2,0,ih-ih/zoom)':d=1:s={}x{}:fps=60",
                      z.z0, z.z1 - z.z0, z.fx, z.fy, s.out_w, s.out_h);
    } else if g.zoom > 1.001 {
        if g.anim {
            // zoom progressif de x1 vers x{zoom} sur toute la sequence (centre du cadre)
            f += &format!(",zoompan=z='1+({:.4}-1)*min(1,on/{:.1})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={}x{}:fps=60",
                          g.zoom, (len * 60.0).max(1.0), s.out_w, s.out_h);
        } else {
            // punch-in fixe
            f += &format!(",crop=w=trunc({ow}/{z:.4}/2)*2:h=trunc({oh}/{z:.4}/2)*2,scale={ow}:{oh}:flags=lanczos", z = g.zoom, ow = s.out_w, oh = s.out_h);
        }
    }
    if let (Some(sp), false) = (&g.sp, g.off) {
        // spotlight : assombrissement progressif hors du disque (luma x m, chroma vers 128), memes rayons que l'apercu
        let sp = sp.clamped(); let (rin, rout) = (sp.r * (1.0 - sp.feather), sp.r);
        let m = format!("(1-{:.3}*clip((hypot(X/W-{:.4},(Y-{:.4}*H)/W)-{:.4})/max({:.4},0.001),0,1))", sp.dim, sp.x, sp.y, rin, rout - rin);
        f += &format!(",format=yuv420p,geq=lum='lum(X,Y)*{m}':cb='128+(cb(X,Y)-128)*{m}':cr='128+(cr(X,Y)-128)*{m}'");
    }
    if g.off { f += ",drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill"; }
    f += &format!(",format=yuv420p,setsar=1[sv{i}]");
    Ok(f)
}

fn atempo(speed: f64) -> String {
    if (speed - 1.0).abs() < 1e-3 { return String::new(); }
    let (mut s, mut out) = (speed, String::new());
    while s > 2.0 { out += ",atempo=2.0"; s /= 2.0; }
    while s < 0.5 { out += ",atempo=0.5"; s *= 2.0; }
    out + &format!(",atempo={s:.4}")
}

/// Audio d'une sequence -> [sa{i}] (silence genere si la source n'a pas de piste audio).
fn seg_audio(i: usize, has_a: bool, speed: f64, len: f64, off: bool) -> String {
    if has_a {
        let mute = if off { ",volume=0" } else { "" };
        format!("[{i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo{}{mute},asetpts=PTS-STARTPTS[sa{i}]", atempo(speed))
    } else {
        format!("anullsrc=r=48000:cl=stereo,atrim=duration={len:.3},asetpts=PTS-STARTPTS[sa{i}]")
    }
}

/// Duree utile d'une transition : bornee a [0 ; 1,5 s] et a la moitie de la plus courte des deux sequences voisines.
/// Valeur invalide (NaN, negative, voisine vide ou trop courte) -> 0.0 = coupe franche. Meme regle que `clampTrd` (transition.ts).
pub fn clamp_trd(want: f64, prev_len: f64, cur_len: f64) -> f64 {
    if !(want.is_finite() && prev_len.is_finite() && cur_len.is_finite()) || want <= 0.0 || prev_len <= 0.0 || cur_len <= 0.0 { return 0.0; }
    let d = want.min(1.5).min(0.5 * prev_len.min(cur_len));
    if d >= 0.05 { d } else { 0.0 }
}

fn trans_name(t: &str) -> Option<&'static str> {
    Some(match t {
        "fade" => "fade", "fadeblack" => "fadeblack", "slideleft" => "slideleft", "slideright" => "slideright",
        "slideup" => "slideup", "slidedown" => "slidedown", "wipeleft" => "wipeleft",
        "circleopen" => "circleopen", "zoomin" => "zoomin", "pixelize" => "pixelize",
        "fadewhite" => "fadewhite", "fadegrays" => "fadegrays", "hblur" => "hblur",
        _ => return None,
    })
}

/// Rendu couleur : filtres appliques une seule fois a la video composee. Liste blanche ; None = aucun filtre ajoute.
/// Matrice RVB (lignes R, V, B) puis droite `x * pente + decalage`, bornee a 0..1 entre les deux. MEMES nombres que `LOOKM` (editor.ts).
/// La conversion vers RVB est explicite en bt709 (celle du fichier produit et des navigateurs) : sans cela ffmpeg supposerait du bt601.
fn look_chain(look: &str) -> Option<String> {
    let (m, k, o): ([f64; 9], f64, f64) = match look {
        "vif" => ([1.2756, -0.2503, -0.0253, -0.0744, 1.0997, -0.0253, -0.0744, -0.2503, 1.3247], 1.08, -0.04),
        "cinema" => ([0.9254, 0.1041, 0.0105, 0.0298, 0.9601, 0.0101, 0.0286, 0.0961, 0.8353], 1.14, -0.07),
        "chaud" => ([1.148, -0.0618, -0.0062, -0.0172, 1.033, -0.0058, -0.0146, -0.0492, 0.9238], 1.0, 0.0),
        "froid" => ([0.8939, -0.0126, -0.0013, -0.0043, 1.0057, -0.0014, -0.0047, -0.0157, 1.1204], 1.0, 0.0),
        "nb" => ([0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722], 1.1, -0.05),
        _ => return None,
    };
    let mix: Vec<String> = ["rr", "rg", "rb", "gr", "gg", "gb", "br", "bg", "bb"].iter().zip(m).map(|(n, v)| format!("{n}={v}")).collect();
    let line = if k == 1.0 && o == 0.0 { String::new() } else {
        let f = format!("'clip(val*{k}+{:.3},0,255)'", o * 255.0 + 0.5);   // +0,5 : arrondi au plus proche (la table tronque)
        format!(",lutrgb=r={f}:g={f}:b={f}")
    };
    Some(format!("scale=in_color_matrix=bt709:in_range=tv:out_range=pc:flags=bilinear+full_chroma_int+accurate_rnd,format=gbrp,colorchannelmixer={}{line},\
                  scale=out_color_matrix=bt709:out_range=tv:flags=bilinear+full_chroma_int+accurate_rnd,format=yuv420p", mix.join(":")))
}

/// Volume normalise (loudnorm, une passe) : None = mixage tel quel. loudnorm sort en 192 kHz, d'ou le retour a 48 kHz.
fn loud_chain(loud: f64) -> Option<String> {
    if !loud.is_finite() || loud >= 0.0 { return None; }
    Some(format!("loudnorm=I={:.1}:TP=-1.5:LRA=11,aresample=48000", loud.clamp(-30.0, -8.0)))
}

/// Force du filtre `noise` a pleine quantite : donne un ecart-type de 20 sur 255, comme les tuiles de l'apercu (mesure).
const GRAIN: f64 = 31.0;

fn fx_push(parts: &mut Vec<String>, vl: &mut String, n: &mut usize, f: String) {
    *n += 1;
    let out = format!("fx{n}");
    parts.push(format!("[{vl}]{f}[{out}]"));
    *vl = out;
}

/// Effets rendus au maximum (la meme limite est dans montage.ts) : au-dela, le graphe ralentirait trop l'export.
const FX_MAX: usize = 60;

/// Fondus du son qui suivent l'ouverture (au tout debut) et la fermeture (a la toute fin). Vide : rien a ajouter. Memes regles que `edgeGain` (effects.ts).
fn edge_audio(fx: &[FxSpec], total: f64) -> String {
    fx.iter().take(FX_MAX).filter_map(|f| {
        let (s, e) = (f.s.max(0.0), f.e.min(total));
        if e - s < 0.05 { return None; }
        match f.kind.as_str() {
            "fadein" if s <= 0.05 => Some(format!(",afade=t=in:st={s:.3}:d={:.3}:curve=tri", e - s)),
            "fadeout" if e >= total - 0.05 => Some(format!(",afade=t=out:st={s:.3}:d={:.3}:curve=tri", e - s)),
            _ => None,
        }
    }).collect()
}

/// Chaine d'effets appliquee a la video composee (avant incrustations, textes et overlay d'actions).
/// Les courbes et amplitudes sont celles de l'apercu de l'editeur. La camera (punch, zooms, shake) est regroupee en
/// UN SEUL passage `scale` + `crop` par image, quel que soit le nombre d'effets.
fn fx_chain(fx: &[FxSpec], ow: f64, oh: f64, total: f64, input: String, parts: &mut Vec<String>) -> String {
    let list: Vec<(String, f64, f64, f64, Option<f64>)> = fx.iter().take(FX_MAX)
        .map(|f| (f.kind.clone(), f.s.max(0.0), f.e.min(total), f.a, f.b))
        .filter(|(_, s, e, a, _)| e - s >= 0.05 && *s < total && a.is_finite()).collect();
    if list.is_empty() { return input; }
    let (iw, ih) = (ow as i64, oh as i64);
    let (mut vl, mut n) = (input, 0usize);

    // 1) camera : zoom Z(t) et decalage (DX, DY) en pixels, somme de tous les effets actifs
    let (mut z, mut dx, mut dy, mut cam) = (String::from("1"), String::from("0"), String::from("0"), false);
    for (k, s, e, a, _) in &list {
        let len = e - s;
        let u = format!("((t-{s:.3})/{len:.3})");
        let g = format!("between(t,{s:.3},{e:.3})");
        match k.as_str() {
            "punch" => { cam = true; z += &format!("+{g}*{:.4}*if(lt({u},0.2),1-pow(1-{u}/0.2,3),0.5+0.5*cos(PI*({u}-0.2)/0.8))", a.clamp(0.02, 0.6)); }
            "zin" => { cam = true; z += &format!("+{g}*{:.4}*(0.5-0.5*cos(PI*{u}))", a.clamp(0.02, 0.8)); }
            "zout" => { cam = true; z += &format!("+{g}*{:.4}*(0.5+0.5*cos(PI*{u}))", a.clamp(0.02, 0.8)); }
            "impact" => {   // choc sec : zoom et saut vertical amortis ; le saut reste sous la marge du zoom
                cam = true;
                let k = format!("{g}*{:.4}*pow(1-{u},3)", a.clamp(0.02, 0.35));
                z += &format!("+{k}"); dy += &format!("+{k}*{:.1}*sin(6*PI*{u})", oh * 0.3);
            }
            "shake" => {
                cam = true;
                let a = a.clamp(0.002, 0.05);
                z += &format!("+{g}*{:.4}", 3.2 * a);   // leger zoom pour ne jamais montrer les bords
                dx += &format!("+{g}*{:.2}*(1-{u})*(sin(61*t)+0.6*sin(113*t+1))", a * ow);
                dy += &format!("+{g}*{:.2}*(1-{u})*(sin(53*t+2)+0.6*sin(97*t))", a * ow);
            }
            _ => {}
        }
    }
    if cam {
        fx_push(parts, &mut vl, &mut n, format!("scale=w='trunc({iw}*({z})/2)*2':h='trunc({ih}*({z})/2)*2':eval=frame:flags=bilinear,crop=w={iw}:h={ih}:x='(in_w-{iw})/2+({dx})':y='(in_h-{ih})/2+({dy})',setsar=1"));
    }

    // 2) flou de mouvement, glitch RVB, vignette, bandes cinema (filtres actives sur la fenetre de l'effet)
    for (k, s, e, a, b) in &list {
        let len = e - s;
        let en = format!("between(t,{s:.3},{e:.3})");
        let u = format!("((t-{s:.3})/{len:.3})");
        match k.as_str() {
            "mblur" => fx_push(parts, &mut vl, &mut n, format!("gblur=sigma={:.1}:sigmaV=0:enable='{en}'", (a * ow).clamp(2.0, 90.0))),
            "glitch" => {
                let d = (a * ow).round().clamp(2.0, 70.0) as i64;
                fx_push(parts, &mut vl, &mut n, format!("rgbashift=rh=-{d}:bh={d}:enable='{en}*lt(mod(t,0.12),0.06)'"));
            }
            "chroma" => { let d = (a.clamp(0.0005, 0.02) * ow).round().max(1.0) as i64; fx_push(parts, &mut vl, &mut n, format!("rgbashift=rh=-{d}:bh={d}:enable='{en}'")); }
            // part de gris et contraste : memes nombres que les filtres `grayscale` et `contrast` de l'apercu (fxBw, effects.ts)
            "bw" => {
                let (p, c, r) = (a.clamp(0.0, 1.0), b.filter(|x| x.is_finite()).unwrap_or(1.15).clamp(0.8, 1.6), (len / 4.0).min(0.15));
                let i = if *s <= 0.01 { "1".to_string() } else { format!("(t-{s:.3})/{r:.3}") };
                let o = if *e >= total - 0.01 { "1".to_string() } else { format!("({e:.3}-t)/{r:.3}") };
                let k = format!("clip(min({i},{o}),0,1)");
                fx_push(parts, &mut vl, &mut n, format!("eq=contrast='1+{:.4}*{k}':saturation='(1+{:.4}*{k})*(1-{p:.4}*{k})':eval=frame:enable='{en}'", c - 1.0, c - 1.0));
            }
            "grain" => fx_push(parts, &mut vl, &mut n, format!("noise=c0s={:.0}:c0f=t:enable='{en}'", (a.clamp(0.0, 1.0) * GRAIN).max(1.0))),
            "vig" => {
                let amax = a.clamp(0.1, 1.0) * std::f64::consts::PI / 3.0;   // angle fort = vignette forte ; 0 = aucun effet
                fx_push(parts, &mut vl, &mut n, format!("vignette=angle='{amax:.4}*min(1,min({u}/0.25,(1-{u})/0.25))':eval=frame:enable='{en}'"));
            }
            "bars" => {
                let ratio = a.clamp(1.6, 3.6);
                let bh = (((oh - ow / ratio) / 4.0).round() * 2.0).max(0.0) as i64;   // hauteur de chaque bande, paire
                if bh > 0 {
                    fx_push(parts, &mut vl, &mut n, format!("drawbox=x=0:y=0:w=iw:h={bh}:color=black:t=fill:enable='{en}',drawbox=x=0:y=ih-{bh}:w=iw:h={bh}:color=black:t=fill:enable='{en}'"));
                }
            }
            _ => {}
        }
    }

    // 3) flash blanc et fondu au noir : calque de couleur dont l'opacite suit une enveloppe (fondu entrant puis sortant)
    for (i, (k, s, e, a, _)) in list.iter().enumerate() {
        let len = e - s;
        let (col, op) = match k.as_str() { "flash" => ("white", a.clamp(0.1, 1.0)), "dip" | "fadein" | "fadeout" => ("black", a.clamp(0.1, 1.0)), _ => continue };
        let fades = match k.as_str() {
            "fadein" => format!("fade=t=out:st={s:.3}:d={len:.3}:alpha=1"),
            "fadeout" => format!("fade=t=in:st={s:.3}:d={len:.3}:alpha=1"),
            _ => {
                let din = if k == "flash" { (len * 0.15).min(0.04).max(0.01) } else { len / 2.0 };
                format!("fade=t=in:st={s:.3}:d={din:.3}:alpha=1,fade=t=out:st={:.3}:d={:.3}:alpha=1", s + din, (len - din).max(0.01))
            }
        };
        parts.push(format!("color=c={col}:s={iw}x{ih}:r=60:d={total:.3},format=yuva420p,{fades},colorchannelmixer=aa={op:.3}[fk{i}]"));
        // hors de sa fenetre, le calque ne coute rien et ne peut pas masquer l'image
        parts.push(format!("[{vl}][fk{i}]overlay=eof_action=pass:enable='between(t,{s:.3},{:.3})'[fo{i}]", e + 0.02));
        vl = format!("fo{i}");
    }
    vl
}

/// Icone interne : l'epee des auto-attaques, embarquee dans l'application (aucun telechargement).
const SWORD_ID: &str = "lolclip://icon/sword";
const SWORD_PNG: &[u8] = include_bytes!("../assets/sword.png");

/// Adresses d'icones autorisees : Data Dragon, ou le depot CommunityDragon limite aux icones de champions (`.png`, caracteres sobres, jamais de `..`).
fn icon_url_ok(url: &str) -> bool {
    if url.starts_with("https://ddragon.leagueoflegends.com/") { return !url.contains(".."); }
    let Some(rest) = url.strip_prefix("https://raw.communitydragon.org/latest/game/assets/characters/") else { return false };
    rest.len() < 160 && rest.ends_with(".png") && !rest.contains("..") && rest.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '/' | '_' | '.' | '-'))
}

/// Ecrit (une seule fois) l'icone embarquee dans le cache et renvoie son chemin.
fn bundled_icon(root: &Path, url: &str) -> Option<PathBuf> {
    if url != SWORD_ID { return None; }
    let dir = root.join("icons");
    std::fs::create_dir_all(&dir).ok()?;
    let p = dir.join("lolclip_sword.png");
    if std::fs::metadata(&p).map(|m| m.len() as usize).ok() != Some(SWORD_PNG.len()) { std::fs::write(&p, SWORD_PNG).ok()?; }
    Some(p)
}

/// Icone relevee dans la video (ultime vole, E2...) : `data:image/png;base64,` de taille modeste, ecrite dans le cache.
fn inline_icon(root: &Path, url: &str) -> Option<PathBuf> {
    let data = url.strip_prefix("data:image/png;base64,")?;
    if data.len() > 90_000 { return None; }
    let (mut bytes, mut acc, mut bits) = (Vec::with_capacity(data.len() * 3 / 4), 0u32, 0u32);
    for c in data.bytes().take_while(|&c| c != b'=') {
        let v = match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, _ => return None };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 { bits -= 8; bytes.push((acc >> bits) as u8); }
    }
    if !bytes.starts_with(&[0x89, b'P', b'N', b'G']) { return None; }
    // nom = empreinte du contenu (FNV-1a) : deux icones differentes ne se remplacent jamais
    let hash = bytes.iter().fold(0xcbf29ce484222325u64, |h, &b| (h ^ b as u64).wrapping_mul(0x100000001b3));
    let dir = root.join("icons");
    std::fs::create_dir_all(&dir).ok()?;
    let p = dir.join(format!("jeu_{hash:016x}.png"));
    if !p.is_file() { std::fs::write(&p, &bytes).ok()?; }
    Some(p)
}

/// Telecharge (et met en cache) une icone de sort / objet (voir `icon_url_ok`), ou fournit l'icone embarquee.
async fn fetch_icon(root: &Path, url: &str) -> Option<PathBuf> {
    if let Some(p) = bundled_icon(root, url).or_else(|| inline_icon(root, url)) { return Some(p); }
    if !icon_url_ok(url) { return None; }
    let dir = root.join("icons");
    std::fs::create_dir_all(&dir).ok()?;
    let name: String = url.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let p = dir.join(format!("{}.png", &name[name.len().saturating_sub(120)..]));
    if p.is_file() { return Some(p); }
    let bytes = reqwest::get(url).await.ok()?.error_for_status().ok()?.bytes().await.ok()?;
    std::fs::write(&p, &bytes).ok()?;
    Some(p)
}

async fn has_audio(src: &Path) -> bool { crate::ffmpeg::info(src).await.is_some_and(|t| t.contains("Audio:")) }

#[derive(Serialize, Clone)]
struct Progress { job: String, pct: f64 }

/// `job` : identifiant choisi par l'interface (progression, annulation). `name` : nom du fichier ; absent : `short_<date>`.
#[tauri::command]
pub async fn render_vertical(app: AppHandle, state: State<'_, AppState>, spec: ShortSpec, job: Option<String>, name: Option<String>) -> Result<String, String> {
    let job = job.unwrap_or_default();
    let slot = Slot::take(&job)?;
    let say = |pct: f64| { let _ = app.emit("export-progress", Progress { job: job.clone(), pct }); };
    let res = render(&say, state.dir.clone(), spec, &slot, name.as_deref()).await;
    // trace dans lolclip.log : la raison d'un export rate reste consultable apres la fermeture du message
    if let Err(e) = &res { crate::applog::line(&format!("export non terminé : {}", e.chars().take(600).collect::<String>())); }
    res
}

/// Annule un rendu precis, ou tous si `job` est absent.
#[tauri::command]
pub fn cancel_export(job: Option<String>) {
    for r in running().iter().flatten() { if job.as_ref().map_or(true, |j| *j == r.job) { r.stop.store(true, Ordering::SeqCst); } }
}

/// Donne au fichier fini son nom definitif, sans jamais remplacer une video existante. Un seul a la fois : deux rendus ne peuvent pas choisir le meme nom.
fn publish(part: &Path, dir: &Path, name: Option<&str>) -> Result<PathBuf, String> {
    static NAMING: Mutex<()> = Mutex::new(());
    let _one = NAMING.lock().unwrap_or_else(|e| e.into_inner());
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let out = unique_path(dir, &name.and_then(|n| clean_stem(n, 90)).unwrap_or_else(|| format!("short_{ts}")), "mp4");
    std::fs::rename(part, &out).map_err(|e| io_msg(&e))?;
    Ok(out)
}

async fn render(say: &(dyn Fn(f64) + Send + Sync), dir: PathBuf, spec: ShortSpec, slot: &Slot, name: Option<&str>) -> Result<String, String> {
    let (root, src) = checked_in(&dir, &spec.video)?;
    if !matches!((spec.out_w, spec.out_h), (1080, 1920) | (1920, 1080) | (1080, 1080) | (1080, 1350)) { return Err("Format de sortie non pris en charge".into()); }
    let (ow, oh) = (spec.out_w as f64, spec.out_h as f64);
    let n = spec.segs.len();
    if n == 0 || n > 30 { return Err("Aucune sequence a exporter".into()); }
    let segs: Vec<SegSpec> = spec.segs.iter().map(|g| SegSpec {
        start: g.start.max(0.0), end: g.end, speed: g.speed.clamp(0.25, 4.0), zoom: g.zoom.clamp(1.0, 2.5),
        anim: g.anim, tr: g.tr.clone(), trd: g.trd.clamp(0.0, 1.5), off: g.off,
        zf: g.zf.as_ref().map(Zf::clamped), sp: g.sp.as_ref().map(Sp::clamped),
    }).collect();
    if segs.iter().any(|g| !(g.end - g.start >= 0.2 && g.end - g.start <= 180.0)) { return Err("Sequence invalide".into()); }
    for a in &spec.audios {
        if !Path::new(&a.path).is_file() { return Err(format!("Fichier audio introuvable : {}", a.path)); }
        if a.len < 0.1 { return Err("Piste audio trop courte".into()); }
    }
    let mut ov_audio: Vec<bool> = Vec::new();
    for o in &spec.overlays {
        if !Path::new(&o.path).is_file() { return Err(format!("Video importee introuvable : {}", o.path)); }
        if o.len < 0.1 { return Err("Incrustation trop courte".into()); }
        ov_audio.push(o.vol > 0.001 && has_audio(Path::new(&o.path)).await);
    }
    if spec.stickers.iter().any(|s| s.png.len() > 4_000_000) { return Err("Sticker trop lourd".into()); }

    let has_a = has_audio(&src).await;
    let lens: Vec<f64> = segs.iter().map(|g| (g.end - g.start) / g.speed).collect();

    // --- sequences, puis assemblage (coupe franche ou transition) ---
    let mut parts: Vec<String> = Vec::new();
    for (i, g) in segs.iter().enumerate() {
        parts.push(seg_video(&spec, i, g, lens[i])?);
        parts.push(seg_audio(i, has_a, g.speed, lens[i], g.off));
    }
    let (mut cv, mut ca, mut cur) = ("sv0".to_string(), "sa0".to_string(), lens[0]);
    for i in 1..n {
        // une sequence desactivee (noire) de part ou d'autre : coupe franche
        let d = if segs[i].off || segs[i - 1].off { 0.0 } else { clamp_trd(segs[i].trd, cur, lens[i]) };
        match trans_name(&segs[i].tr) {
            Some(t) if d >= 0.05 => {
                parts.push(format!("[{cv}][sv{i}]xfade=transition={t}:duration={d:.3}:offset={:.3}[xv{i}]", cur - d));
                parts.push(format!("[{ca}][sa{i}]acrossfade=d={d:.3}:c1=tri:c2=tri[xa{i}]"));
                cur += lens[i] - d;
            }
            _ => {
                parts.push(format!("[{cv}][sv{i}]concat=n=2:v=1:a=0,settb=1/60,fps=60[xv{i}]"));
                parts.push(format!("[{ca}][sa{i}]concat=n=2:v=0:a=1[xa{i}]"));
                cur += lens[i];
            }
        }
        cv = format!("xv{i}");
        ca = format!("xa{i}");
    }
    let total = cur;
    if !(1.0..=180.0).contains(&total) { return Err("Duree totale invalide (1 a 180 s)".into()); }

    let m = spec.audios.len();
    let oc = spec.overlays.len();
    let tmp = std::env::temp_dir().join("lolclip_export").join(slot.index.to_string());   // un dossier de travail par rendu
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let mut vl = cv.clone();
    // --- rendu couleur : une seule fois, sur la video du jeu composee ---
    if let Some(f) = look_chain(&spec.look) { parts.push(format!("[{vl}]{f}[vlook]")); vl = "vlook".into(); }
    // --- effets de la piste « Effets » : sur la video seule, avant incrustations, textes et overlay d'actions ---
    vl = fx_chain(&spec.fx, ow, oh, total, vl, &mut parts);

    // --- piste video secondaire : incrustations libres (placees sur la timeline de sortie) ---
    for (k, o) in spec.overlays.iter().enumerate() {
        parts.push(overlay_part(k, n + m + k, &vl, o, ow, oh));
        vl = format!("vo{k}");
    }
    // --- sous-titres et textes (ASS) ---
    if let Some(a) = spec.ass.as_ref().filter(|a| !a.trim().is_empty()) {
        std::fs::write(tmp.join("cap.ass"), a).map_err(|e| e.to_string())?;
        parts.push(format!("[{vl}]ass=cap.ass[va]"));
        vl = "va".into();
    }
    // --- overlay d'actions : icones des sorts / objets (le fond et les touches sont dessines dans le fichier ASS) ---
    let sc = spec.stickers.len();
    let mut kb_in: Vec<(usize, PathBuf)> = Vec::new();
    for (ii, ic) in spec.kb_icons.iter().enumerate() {
        if let Some(p) = fetch_icon(&root, &ic.url).await { kb_in.push((ii, p)); }
    }
    for (pos, (ii, _)) in kb_in.iter().enumerate() {
        let id = &spec.kb_icons[*ii].id;
        let insts: Vec<&KbInst> = spec.kb.iter().filter(|k| &k.icon == id && k.te > k.ts).take(400).collect();
        if insts.is_empty() { continue; }
        let idx = n + m + oc + sc + pos;
        let size = insts[0].size.clamp(16.0, 600.0).round();
        // coins arrondis : masque alpha anti-crenele applique une seule fois a l'icone (avant la duplication par apparition)
        let rad = insts[0].r.clamp(0.0, size / 2.0);
        let round = if rad > 0.5 {
            format!(",format=yuva444p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*clip({rad:.2}-hypot(max(abs(X-W/2+0.5)-({half:.2}-{rad:.2}),0),max(abs(Y-H/2+0.5)-({half:.2}-{rad:.2}),0))+0.5,0,1)',format=rgba", half = size / 2.0)
        } else { String::new() };
        if insts.len() == 1 {
            parts.push(format!("[{idx}:v]scale={size:.0}:{size:.0}:flags=lanczos,format=rgba{round}[kb{pos}_0]"));
        } else {
            let outs: String = (0..insts.len()).map(|j| format!("[kb{pos}_{j}]")).collect();
            parts.push(format!("[{idx}:v]scale={size:.0}:{size:.0}:flags=lanczos,format=rgba{round},split={}{outs}", insts.len()));
        }
        for (j, k) in insts.iter().enumerate() {
            let mut chain: Vec<String> = Vec::new();
            if k.fi > 0.0 { chain.push(format!("fade=t=in:st={:.3}:d={:.3}:alpha=1", k.ts, k.fi)); }
            if k.fo > 0.0 { chain.push(format!("fade=t=out:st={:.3}:d={:.3}:alpha=1", (k.te - k.fo).max(0.0), k.fo)); }
            if k.opacity < 0.999 { chain.push(format!("colorchannelmixer=aa={:.3}", k.opacity.clamp(0.0, 1.0))); }
            if chain.is_empty() { chain.push("null".into()); }
            parts.push(format!("[kb{pos}_{j}]{}[kbx{pos}_{j}]", chain.join(",")));
            let (x0, y0, x1, y1, ts, te, sl) = (k.x0, k.y0, k.x1, k.y1, k.ts, k.te, k.slide.max(0.001));
            parts.push(format!(
                "[{vl}][kbx{pos}_{j}]overlay=x='{x0:.1}+({x1:.1}-{x0:.1})*min(1,max(0,(t-{ts:.3})/{sl:.3}))-w/2':y='{y0:.1}+({y1:.1}-{y0:.1})*min(1,max(0,(t-{ts:.3})/{sl:.3}))-h/2':enable='between(t,{ts:.3},{te:.3})'[kbo{pos}_{j}]"));
            vl = format!("kbo{pos}_{j}");
        }
    }
    // --- dessus de l'overlay d'actions : badges de touches et chevrons, par-dessus les icones ---
    if let Some(a) = spec.ass_top.as_ref().filter(|a| !a.trim().is_empty()) {
        std::fs::write(tmp.join("kbtop.ass"), a).map_err(|e| e.to_string())?;
        parts.push(format!("[{vl}]ass=kbtop.ass[vkt]"));
        vl = "vkt".into();
    }
    // --- stickers ---
    for (k, st) in spec.stickers.iter().enumerate() {
        std::fs::write(tmp.join(format!("stk{k}.png")), &st.png).map_err(|e| e.to_string())?;
        parts.push(sticker_part(k, n + m + oc + k, &vl, st, ow, oh));
        vl = format!("vs{k}");
    }
    parts.push(format!("[{vl}]format=yuv420p[v]"));

    // --- audio : jeu (volume) + pistes externes (decalage, fondus, ducking) + audio des incrustations ---
    parts.push(format!("[{ca}]volume={:.3}[am]", spec.main_vol.clamp(0.0, 2.0)));
    let duck: Vec<usize> = spec.audios.iter().enumerate().filter(|(_, a)| a.duck).map(|(j, _)| j).collect();
    let d = duck.len();
    let main_lab = if d > 0 {
        let outs: String = (0..=d).map(|i| format!("[am{i}]")).collect();
        parts.push(format!("[am]asplit={}{outs}", d + 1));
        "am0".to_string()
    } else { "am".to_string() };
    let mut mix = format!("[{main_lab}]");
    let mut cnt = 1;
    for (j, a) in spec.audios.iter().enumerate() {
        let ms = (a.at.max(0.0) * 1000.0) as i64;
        let mut f = format!("[{}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo", n + j);
        if a.fi > 0.05 { f += &format!(",afade=t=in:st=0:d={:.3}", a.fi.min(a.len)); }
        if a.fo > 0.05 { f += &format!(",afade=t=out:st={:.3}:d={:.3}", (a.len - a.fo).max(0.0), a.fo.min(a.len)); }
        f += &format!(",adelay={ms}|{ms},volume={:.3}", a.vol.clamp(0.0, 2.0));
        parts.push(format!("{f}[ax{j}]"));
        if let Some(p) = duck.iter().position(|&x| x == j) {
            // la musique est comprimee par le signal de l'audio du jeu
            parts.push(format!("[ax{j}][am{}]sidechaincompress=threshold=0.04:ratio=9:attack=20:release=400:makeup=1[axd{j}]", p + 1));
            mix += &format!("[axd{j}]");
        } else { mix += &format!("[ax{j}]"); }
        cnt += 1;
    }
    for (k, o) in spec.overlays.iter().enumerate() {
        if !ov_audio[k] { continue; }
        let ms = (o.at.max(0.0) * 1000.0) as i64;
        parts.push(format!("[{}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay={ms}|{ms},volume={:.3}[oa{k}]",
                           n + m + k, o.vol.clamp(0.0, 2.0)));
        mix += &format!("[oa{k}]");
        cnt += 1;
    }
    // sans normalisation, un limiteur evite la saturation quand musique et jeu s'additionnent ; les fondus d'ouverture et de fermeture passent en dernier
    let limit = if cnt > 1 && loud_chain(spec.loud).is_none() { ",alimiter=limit=0.97:level=disabled" } else { "" };
    let loud = loud_chain(spec.loud).map(|f| format!(",{f}")).unwrap_or_default() + limit + &edge_audio(&spec.fx, total);   // sur le mixage final (jeu, musique, incrustations)
    if cnt > 1 { parts.push(format!("{mix}amix=inputs={cnt}:duration=first:normalize=0{loud}[aout]")); }
    else { parts.push(format!("[{main_lab}]anull{loud}[aout]")); }

    // --- commande ---
    let out_dir = root.join("Shorts");
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    // environ 14,2 Mbit/s : mieux vaut refuser tout de suite que s'arreter disque plein
    let need = (total * 1_800_000.0) as u64 + 50_000_000;
    if storage::free_space(&out_dir).is_some_and(|f| f < need) { return Err(format!("Pas assez de place sur le disque : il faut environ {} libres", storage::human(need))); }
    // ecrit a part (invisible dans la bibliotheque), controle, puis nomme : une video de `Shorts` est toujours complete
    let out = out_dir.join(format!("export_{}_{}.{}", std::process::id(), slot.index, normalize::PART));

    let mut cmd = ffmpeg_cmd();
    cmd.current_dir(&tmp).args(["-hide_banner", "-loglevel", "error", "-y", "-progress", "pipe:1", "-nostats"]);
    for g in &segs {
        cmd.args(["-ss", &format!("{:.3}", g.start), "-t", &format!("{:.3}", g.end - g.start), "-i"]).arg(&src);
    }
    for a in &spec.audios {
        cmd.args(["-ss", &format!("{:.3}", a.src_in.max(0.0)), "-t", &format!("{:.3}", a.len), "-i"]).arg(&a.path);
    }
    for o in &spec.overlays {
        cmd.args(["-ss", &format!("{:.3}", o.src_in.max(0.0)), "-t", &format!("{:.3}", o.len), "-i"]).arg(&o.path);
    }
    for k in 0..spec.stickers.len() {
        cmd.args(["-loop", "1", "-framerate", "60", "-t", &format!("{total:.3}"), "-i"]).arg(format!("stk{k}.png"));
    }
    for (_, p) in &kb_in {
        // 20 i/s suffisent pour les icones (le glissement est calcule par image de sortie) et divisent par 3 le cout du masque arrondi
        cmd.args(["-loop", "1", "-framerate", "20", "-t", &format!("{total:.3}"), "-i"]).arg(p);
    }
    let graph = parts.join(";");
    if graph.len() <= GRAPH_INLINE_MAX { cmd.arg("-filter_complex").arg(&graph); }
    else {
        std::fs::write(tmp.join("graph.txt"), &graph).map_err(|e| e.to_string())?;
        cmd.args([graph_file_option().await, "graph.txt"]);
    }
    cmd.args(["-map", "[v]", "-map", "[aout]", "-c:a", "aac", "-b:a", "192k"])
        .args(export_encoder())
        .args(["-b:v", "14000k", "-colorspace", "bt709", "-color_primaries", "bt709",
               "-color_trc", "bt709", "-color_range", "tv", "-movflags", "+faststart", "-t", &format!("{total:.3}"), "-f", "mp4"])
        .arg(&out)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;

    let err_task = {
        let mut e = child.stderr.take();
        tokio::spawn(async move {
            let mut s = String::new();
            if let Some(e) = e.as_mut() { let _ = e.read_to_string(&mut s).await; }
            s
        })
    };

    let mut lines = BufReader::new(child.stdout.take().ok_or("sortie ffmpeg indisponible")?).lines();
    while let Ok(Some(l)) = lines.next_line().await {
        if slot.stop.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            let _ = std::fs::remove_file(&out);
            return Err("Export annule".into());
        }
        if let Some(v) = l.strip_prefix("out_time_us=").or_else(|| l.strip_prefix("out_time_ms=")) {
            if let Ok(us) = v.trim().parse::<f64>() {
                say((us / 1e6 / total).clamp(0.0, 0.99));   // 1 = verifie et nomme
            }
        }
    }
    let st = child.wait().await.map_err(|e| e.to_string())?;
    if !st.success() {
        let msg = err_task.await.unwrap_or_default();
        let _ = std::fs::remove_file(&out);
        return Err(format!("ffmpeg a echoue : {}", msg.trim()));
    }
    if let Err(e) = normalize::check_export(&out, total).await { let _ = std::fs::remove_file(&out); return Err(e); }
    let done = publish(&out, &out_dir, name).inspect_err(|_| { let _ = std::fs::remove_file(&out); })?;
    say(1.0);
    Ok(done.to_string_lossy().into_owned())
}

/// Moments forts audio : on decode la piste en mono 8 kHz et on cherche les pics d'energie (fenetres de 0,5 s).
#[tauri::command]
pub async fn detect_peaks(state: State<'_, AppState>, video: String) -> Result<Vec<f64>, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    let mut child = ffmpeg_cmd()
        .args(["-v", "error", "-i"]).arg(&src)
        .args(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    let mut out = child.stdout.take().ok_or("sortie ffmpeg indisponible")?;

    const WIN: usize = 4000; // 0,5 s a 8 kHz
    let (mut rms, mut acc, mut n) = (Vec::<f32>::new(), 0f64, 0usize);
    let (mut buf, mut pending) = (vec![0u8; 65_536], Vec::<u8>::new());
    loop {
        let k = out.read(&mut buf).await.map_err(|e| e.to_string())?;
        if k == 0 { break; }
        pending.extend_from_slice(&buf[..k]);
        let even = pending.len() & !1;
        for c in pending[..even].chunks_exact(2) {
            let s = i16::from_le_bytes([c[0], c[1]]) as f64 / 32768.0;
            acc += s * s; n += 1;
            if n == WIN { rms.push((acc / n as f64).sqrt() as f32); acc = 0.0; n = 0; }
        }
        pending.drain(..even);
    }
    let _ = child.wait().await;
    Ok(find_peaks(&rms))
}

fn find_peaks(rms: &[f32]) -> Vec<f64> {
    if rms.len() < 8 { return vec![]; }
    // lissage sur 3 fenetres
    let sm: Vec<f32> = (0..rms.len()).map(|i| {
        let (a, b) = (i.saturating_sub(1), (i + 1).min(rms.len() - 1));
        rms[a..=b].iter().sum::<f32>() / (b - a + 1) as f32
    }).collect();
    let mean = sm.iter().sum::<f32>() / sm.len() as f32;
    let std = (sm.iter().map(|x| (x - mean).powi(2)).sum::<f32>() / sm.len() as f32).sqrt();
    let thr = (mean + 1.8 * std).max(0.02);

    let mut cand: Vec<usize> = (1..sm.len() - 1).filter(|&i| sm[i] > thr && sm[i] >= sm[i - 1] && sm[i] >= sm[i + 1]).collect();
    cand.sort_by(|&a, &b| sm[b].partial_cmp(&sm[a]).unwrap_or(std::cmp::Ordering::Equal));
    let mut kept: Vec<usize> = Vec::new();
    for i in cand {
        if kept.iter().all(|&k| k.abs_diff(i) >= 20) { kept.push(i); } // 10 s minimum entre deux pics
        if kept.len() >= 20 { break; }
    }
    kept.sort_unstable();
    kept.into_iter().map(|i| i as f64 * 0.5 + 0.25).collect()
}

#[cfg(test)]
mod tests_trans {
    use super::*;
    #[test]
    fn clamp_trd_bornes() {
        assert_eq!(clamp_trd(0.5, 10.0, 10.0), 0.5);
        assert_eq!(clamp_trd(3.0, 10.0, 10.0), 1.5);        // plafond
        assert_eq!(clamp_trd(0.5, 0.6, 10.0), 0.3);         // moitie de la voisine la plus courte
        assert_eq!(clamp_trd(0.5, 0.08, 10.0), 0.0);        // voisine trop courte -> coupe
        assert_eq!(clamp_trd(f64::NAN, 5.0, 5.0), 0.0);
        assert_eq!(clamp_trd(-1.0, 5.0, 5.0), 0.0);
        assert_eq!(clamp_trd(0.5, 0.0, 5.0), 0.0);
    }
    #[test]
    fn zoom_dynamique_borne() {
        let z = Zf { z0: 1.0, z1: 2.0, fx: 1.0, fy: 0.0, ease: "lin".into() };
        let (x, y, w) = z.rect(1.0);
        assert!((w - 0.5).abs() < 1e-9 && (x - 0.5).abs() < 1e-9 && y == 0.0);          // focal au bord : la vue reste dans l'image
        assert!(x + w <= 1.0 + 1e-9);
        let bad = Zf { z0: f64::NAN, z1: 0.2, fx: 9.0, fy: -3.0, ease: "?".into() }.clamped();
        assert_eq!((bad.z0, bad.z1, bad.fx, bad.fy, bad.ease.as_str()), (1.0, 1.0, 1.0, 0.0, "io"));
        let io = Zf { z0: 1.0, z1: 2.0, fx: 0.5, fy: 0.5, ease: "io".into() };
        assert!(io.rect(0.25).2 > 1.0 / 1.25);                                          // ease-in-out : demarrage plus lent que lineaire
    }
    #[test]
    fn spotlight_borne() {
        let s = Sp { x: 2.0, y: -1.0, r: 0.0, dim: 5.0, feather: f64::NAN }.clamped();
        assert_eq!((s.x, s.y, s.r, s.dim, s.feather), (1.0, 0.0, 0.02, 0.95, 0.4));
    }
    #[test]
    fn slides_connus() {
        for t in ["fade", "fadeblack", "slideleft", "slideright", "slideup", "slidedown"] { assert!(trans_name(t).is_some()); }
    }
}

#[cfg(test)]
mod tests_icons {
    use super::*;
    #[test]
    fn icone_relevee_dans_la_video() {
        let dir = std::env::temp_dir().join(format!("lolclip-inline-{}", std::process::id()));
        // PNG 1x1 valide
        let url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let p = inline_icon(&dir, url).expect("icone");
        assert_eq!(&std::fs::read(&p).unwrap()[..4], &[0x89, b'P', b'N', b'G']);
        assert_eq!(inline_icon(&dir, url), Some(p));
        assert!(inline_icon(&dir, "data:image/png;base64,aGVsbG8=").is_none() && inline_icon(&dir, "data:image/jpeg;base64,xx").is_none() && inline_icon(&dir, "data:image/png;base64,!!").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn adresses_autorisees() {
        assert!(icon_url_ok("https://ddragon.leagueoflegends.com/cdn/14.1.1/img/spell/SylasE2.png"));
        assert!(icon_url_ok("https://raw.communitydragon.org/latest/game/assets/characters/sylas/hud/icons2d/sylas_e2.png"));
        assert!(!icon_url_ok("https://evil.example/x.png"));
        assert!(!icon_url_ok("https://ddragon.leagueoflegends.com/../x.png"));
        assert!(!icon_url_ok("https://raw.communitydragon.org/latest/game/assets/characters/../../../etc/passwd.png"));
        assert!(!icon_url_ok("https://raw.communitydragon.org/latest/game/assets/characters/Sylas/x.png"));   // majuscules refusees
        assert!(!icon_url_ok("https://raw.communitydragon.org/latest/game/assets/characters/sylas/x.jpg"));
        assert!(!icon_url_ok("lolclip://icon/sword"));   // l'icone interne ne passe jamais par le reseau
    }
    #[test]
    fn epee_embarquee_ecrite_une_fois() {
        let dir = std::env::temp_dir().join(format!("lolclip_icons_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let p = bundled_icon(&dir, SWORD_ID).expect("epee");
        assert_eq!(std::fs::read(&p).unwrap(), SWORD_PNG);
        assert!(SWORD_PNG.starts_with(&[0x89, b'P', b'N', b'G']));
        assert_eq!(bundled_icon(&dir, SWORD_ID), Some(p.clone()));   // 2e appel : fichier deja present
        assert!(bundled_icon(&dir, "https://ddragon.leagueoflegends.com/x.png").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod tests_lot {
    use super::*;
    fn slot(i: usize) -> Slot { Slot { index: i, stop: Arc::new(AtomicBool::new(false)) } }   // sans passer par RUNNING : partage par tous les tests
    fn spec(secs: f64) -> ShortSpec {
        serde_json::from_str(&format!(r#"{{"video":"VIDEO","out_w":1080,"out_h":1920,"layout":"center","a":{{"x":0,"y":0,"w":1,"h":1}},"b":null,"pip_top":true,"pip_ratio":0.35,
            "ass":null,"segs":[{{"start":0,"end":{secs},"speed":1,"zoom":1,"anim":false,"tr":"cut","trd":0,"off":false}}],"main_vol":1,"audios":[],"overlays":[],"stickers":[]}}"#)).unwrap()
    }
    #[test]
    fn places_et_ressources() {
        assert_eq!((slots_for(8, 64 << 30), slots_for(16, 8 << 30), slots_for(12, 16 << 30), slots_for(1, 0)), (1, 1, 2, 1));
        let (a, b) = (Slot::take("t1").unwrap(), Slot::take("t2").unwrap());
        assert!(Slot::take("t1").is_err() && Slot::take("t3").is_err());
        cancel_export(Some("t2".into())); assert!(!a.stop.load(Ordering::SeqCst) && b.stop.load(Ordering::SeqCst));   // seul le rendu vise s'arrete
        cancel_export(None); assert!(a.stop.load(Ordering::SeqCst));
        drop(b); assert!(Slot::take("t3").is_ok());
    }
    #[tokio::test]
    async fn deux_rendus_ensemble_annulation_et_noms_sans_ecrasement() {
        let d = std::env::temp_dir().join(format!("lolclip_lot_{}", std::process::id())); std::fs::create_dir_all(d.join("Clips")).unwrap();
        let v = d.join("Clips").join("a.mp4");
        let made = ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=6", "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"]).arg(&v).output().await;
        if !made.is_ok_and(|o| o.status.success()) { return; }   // pas de ffmpeg sur cette machine
        let sp = |n: f64| { let mut s = spec(n); s.video = v.to_string_lossy().into_owned(); s };
        let (s0, s1, quiet) = (slot(0), slot(1), |_: f64| {});
        let name = Some("Ahri: Triple kill – Short kills");
        let (a, b) = tokio::join!(render(&quiet, d.clone(), sp(2.0), &s0, name), render(&quiet, d.clone(), sp(3.0), &s1, name));
        let mut names: Vec<String> = [a.unwrap(), b.unwrap()].iter().map(|p| Path::new(p).file_name().unwrap().to_string_lossy().into_owned()).collect(); names.sort();
        assert_eq!(names, ["Ahri- Triple kill – Short kills (2).mp4", "Ahri- Triple kill – Short kills.mp4"]);
        // l'un est annule pendant que l'autre continue
        s1.stop.store(true, Ordering::SeqCst);
        let (a, b) = tokio::join!(render(&quiet, d.clone(), sp(2.0), &s0, None), render(&quiet, d.clone(), sp(5.0), &s1, None));
        assert!(Path::new(&a.unwrap()).file_name().unwrap().to_string_lossy().starts_with("short_"));
        assert_eq!(b.unwrap_err(), "Export annule");
        let left: Vec<_> = std::fs::read_dir(d.join("Shorts")).unwrap().flatten().map(|e| normalize::ext(&e.path())).collect();
        assert_eq!(left, ["mp4"; 3]);   // aucun fichier de travail oublie
        // un export coupe ou illisible n'est jamais livre
        let bad = d.join("x.mp4part"); std::fs::write(&bad, b"rien").unwrap(); assert!(normalize::check_export(&bad, 2.0).await.is_err());
        std::fs::copy(&v, &bad).unwrap(); assert!(normalize::check_export(&bad, 6.0).await.is_ok() && normalize::check_export(&bad, 30.0).await.is_err());
        std::fs::remove_dir_all(d).unwrap();
    }
}

#[cfg(test)]
mod tests_effets {
    use super::*;
    const KINDS: [&str; 16] = ["punch", "impact", "zin", "zout", "shake", "flash", "dip", "fadein", "fadeout", "bw", "vig", "bars", "grain", "mblur", "chroma", "glitch"];
    fn fx(kind: &str, s: f64, e: f64, a: f64, b: Option<f64>) -> FxSpec { FxSpec { kind: kind.into(), s, e, a, b } }
    fn graph(l: &[FxSpec], total: f64) -> (String, String) { let mut p = Vec::new(); let v = fx_chain(l, 320.0, 180.0, total, "0:v".into(), &mut p); (p.join(";"), v) }
    /// Moyennes R, V, B de chaque image, et taille, apres les effets ; None sans ffmpeg.
    async fn frames(src: &str, l: &[FxSpec], total: f64) -> Option<Vec<Vec<u8>>> {
        let (g, v) = graph(l, total);
        let g = if g.is_empty() { "[0:v]null[z]".to_string() } else { format!("{g};[{v}]null[z]") };
        let o = ffmpeg_cmd().args(["-v", "error", "-f", "lavfi", "-i", &format!("{src}{}s=320x180:r=30:d={total},format=yuv420p", if src.contains('=') { ":" } else { "=" }), "-filter_complex", &g, "-map", "[z]", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]).output().await.ok()?;
        assert!(o.status.success(), "{g}\n{}", String::from_utf8_lossy(&o.stderr));
        Some(o.stdout.chunks(320 * 180 * 3).map(<[u8]>::to_vec).collect())
    }
    fn mean(f: &[u8]) -> [f64; 3] { let mut m = [0.0; 3]; for p in f.chunks(3) { for c in 0..3 { m[c] += f64::from(p[c]); } } m.map(|x| x / (f.len() / 3) as f64) }
    #[test]
    fn sons_des_bords() {
        assert_eq!(edge_audio(&[fx("fadein", 0.0, 0.5, 1.0, None), fx("fadeout", 9.2, 12.0, 1.0, None)], 10.0), ",afade=t=in:st=0.000:d=0.500:curve=tri,afade=t=out:st=9.200:d=0.800:curve=tri");
        assert_eq!(edge_audio(&[fx("fadein", 3.0, 4.0, 1.0, None), fx("fadeout", 5.0, 6.0, 1.0, None), fx("dip", 0.0, 1.0, 1.0, None)], 10.0), "");   // au milieu : l'image seule
        assert!(graph(&[fx("bw", 0.0, 2.0, f64::NAN, None), fx("inconnu", 0.0, 1.0, 1.0, None)], 5.0).0.is_empty());
    }
    #[tokio::test]
    async fn chaque_effet_se_rend_sans_perdre_d_image() {
        let Some(base) = frames("testsrc2", &[], 2.0).await else { return };
        for k in KINDS {
            for (s, e) in [(0.0, 2.0), (0.5, 1.5)] {
                let f = frames("testsrc2", &[fx(k, s, e, if k == "bars" { 2.35 } else if matches!(k, "shake" | "glitch" | "mblur" | "chroma") { 0.02 } else { 0.8 }, Some(1.2))], 2.0).await.unwrap();
                assert_eq!(f.len(), base.len(), "{k}");
                if s > 0.0 { let d = mean(&f[3]).iter().zip(mean(&base[3])).map(|(a, b)| (a - b).abs()).fold(0.0, f64::max); assert!(d < 1.5, "{k} agit hors de sa fenetre : {d}"); assert_ne!(f[24 - 1], base[24 - 1], "{k} sans effet"); }
            }
        }
        let all: Vec<FxSpec> = KINDS.iter().map(|k| fx(k, 0.2, 1.8, 0.3, None)).collect();   // tout empile
        assert_eq!(frames("testsrc2", &all, 2.0).await.unwrap().len(), base.len());
    }
    /// Memes nombres que l'apercu : gris = luminance bt709, contraste autour du gris moyen, voiles lineaires, bruit d'ecart-type 20.
    #[tokio::test]
    async fn valeurs_identiques_a_l_apercu() {
        let Some(f) = frames("color=c=0xC86432", &[fx("bw", 0.0, 2.0, 1.0, Some(1.0))], 2.0).await else { return };
        let g = mean(&f[20]); assert!(g.iter().all(|x| (x - g[0]).abs() < 3.5), "pas gris : {g:?}");
        let f = frames("color=c=0xC0C0C0", &[fx("bw", 0.0, 2.0, 1.0, Some(1.5))], 2.0).await.unwrap(); let want = (192.0 - 127.5) * 1.5 + 127.5; assert!((mean(&f[20])[0] - want).abs() < 6.0, "{:?} {want}", mean(&f[20]));
        let f = frames("color=c=0xC0C0C0", &[fx("fadeout", 1.0, 2.0, 1.0, None)], 2.0).await.unwrap(); let m = mean(&f[45])[0]; assert!((m - 96.0).abs() < 8.0, "{m}"); assert!(mean(&f[59])[0] < 12.0);
        let f = frames("color=c=0xC0C0C0", &[fx("fadein", 0.0, 1.0, 1.0, None)], 2.0).await.unwrap(); assert!(mean(&f[0])[0] < 8.0 && (mean(&f[40])[0] - 192.0).abs() < 2.0);
        let f = frames("color=c=0x808080", &[fx("grain", 0.0, 2.0, 1.0, None)], 2.0).await.unwrap(); let m = mean(&f[9])[0]; let sd = (f[9].chunks(3).map(|p| (f64::from(p[0]) - m).powi(2)).sum::<f64>() / f64::from(320 * 180)).sqrt();
        println!("grain {sd:.1}"); assert!((m - 128.0).abs() < 2.0 && (sd - 20.0).abs() < 4.0, "grain : moyenne {m}, ecart-type {sd}"); assert_ne!(f[9], f[10]);
        // le coup d'impact ne montre jamais un bord noir
        let f = frames("color=c=white", &[fx("impact", 0.0, 1.0, 0.3, None)], 1.0).await.unwrap(); for x in &f { assert!(x.iter().all(|p| *p > 240)); }
    }
}

#[cfg(test)]
mod tests_rendu {
    use super::*;
    const SPEC: &str = r#"{"video":"a.mp4","out_w":1080,"out_h":1920,"layout":"center","a":{"x":0,"y":0,"w":1,"h":1},"b":null,"pip_top":true,"pip_ratio":0.35,
        "ass":null,"segs":[],"main_vol":1,"audios":[],"overlays":[],"stickers":[]"#;
    #[test]
    fn ancien_export_sans_rendu_ni_volume() {
        let s: ShortSpec = serde_json::from_str(&format!("{SPEC}}}")).unwrap();
        assert_eq!((s.look.as_str(), s.loud), ("", 0.0));
        assert!(look_chain(&s.look).is_none() && loud_chain(s.loud).is_none());   // aucun filtre ajoute au graphe
        let s: ShortSpec = serde_json::from_str(&format!("{SPEC},\"look\":\"vif\",\"loud\":-14}}")).unwrap();
        assert_eq!((s.look.as_str(), s.loud), ("vif", -14.0));
    }
    #[test]
    fn rendu_liste_blanche() {
        for l in ["vif", "cinema", "chaud", "froid", "nb"] {
            let f = look_chain(l).expect(l);
            assert!(f.starts_with("scale=in_color_matrix=bt709") && f.ends_with("format=yuv420p") && f.contains("colorchannelmixer=rr="), "{f}");
            assert!(!f.contains(['[', ']', ';', ' ', '\n']), "un seul maillon du graphe : {f}");
        }
        for l in ["", "none", "VIF", "vif,drawtext=text=x", "eq=contrast=2"] { assert!(look_chain(l).is_none(), "{l}"); }
    }
    #[test]
    fn rendu_garde_les_gris() {   // vif et nb laissent un gris neutre ; chaud / froid penchent vers le rouge / le bleu
        let sums = |l: &str| -> Vec<f64> {
            let f = look_chain(l).unwrap(); let m = f.split("colorchannelmixer=").nth(1).unwrap().split(',').next().unwrap();
            m.split(':').map(|p| p.split('=').nth(1).unwrap().parse::<f64>().unwrap()).collect::<Vec<_>>().chunks(3).map(|r| r.iter().sum()).collect()
        };
        for l in ["vif", "nb"] { for v in sums(l) { assert!((v - 1.0).abs() < 1e-3, "{l} {v}"); } }
        assert!(sums("chaud")[0] > sums("chaud")[2] && sums("froid")[0] < sums("froid")[2]);
    }
    #[test]
    fn volume_borne() {
        assert_eq!(loud_chain(-14.0).unwrap(), "loudnorm=I=-14.0:TP=-1.5:LRA=11,aresample=48000");
        assert!(loud_chain(-99.0).unwrap().starts_with("loudnorm=I=-30.0") && loud_chain(-1.0).unwrap().starts_with("loudnorm=I=-8.0"));
        for v in [0.0, 3.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] { assert!(loud_chain(v).is_none(), "{v}"); }
    }
    #[test]
    fn opacite_facultative() {   // sans opacite, le graphe est celui d'avant, au caractere pres
        let o = |op: &str| -> OverlaySpec { serde_json::from_str(&format!(r#"{{"path":"a.mp4","src_in":0,"len":2,"at":1.5,"x":0.5,"y":0.25,"w":0.6,"vol":1{op}}}"#)).unwrap() };
        let base = "[3:v]setpts=PTS-STARTPTS+1.500/TB,scale=648:-2,format=rgba[ov0];[sv0][ov0]overlay=x=540.0-w/2:y=480.0-h/2:eof_action=pass:enable='between(t,1.500,3.500)'[vo0]";
        for op in ["", ",\"op\":1", ",\"op\":7"] { assert_eq!(overlay_part(0, 3, "sv0", &o(op), 1080.0, 1920.0), base); }
        assert_eq!(overlay_part(0, 3, "sv0", &o(",\"op\":0.35"), 1080.0, 1920.0), base.replace("format=rgba", "format=rgba,colorchannelmixer=aa=0.350"));
        let s = |op: &str| -> StickerSpec { serde_json::from_str(&format!(r#"{{"png":[],"x":0.5,"y":0.5,"w":260,"start":0,"end":3{op}}}"#)).unwrap() };
        let base = "[4:v]scale=260:-1,format=rgba[st1];[vo0][st1]overlay=x=540.0-w/2:y=960.0-h/2:enable='between(t,0.000,3.000)'[vs1]";
        assert_eq!(sticker_part(1, 4, "vo0", &s(""), 1080.0, 1920.0), base);
        assert_eq!(sticker_part(1, 4, "vo0", &s(",\"op\":0"), 1080.0, 1920.0), base.replace("format=rgba", "format=rgba,colorchannelmixer=aa=0.000"));
        assert_eq!((op_filter(f64::NAN), op_filter(-3.0)), (String::new(), ",colorchannelmixer=aa=0.000".into()));
    }
}
