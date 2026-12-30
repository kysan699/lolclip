use std::{path::{Path, PathBuf}, process::{Command as StdCommand, Stdio}, sync::atomic::{AtomicU64, Ordering}, time::{SystemTime, UNIX_EPOCH}};
use tauri::State;
use tokio::io::AsyncReadExt;
use crate::{ffmpeg::{self, Run}, fsutil::{blocking, checked_in, clean_stem, unique_path, write_atomic}, models::{GameMeta, ItemSnap, Loadout, SkillSnap},
            recorder::{export_encoder, ffmpeg_cmd}, AppState};

/// Generation d'annulation : `clip_cancel` l'incremente. Une tache lancee avant l'annulation s'arrete ; celles lancees apres ne sont pas touchees.
static CANCEL_GEN: AtomicU64 = AtomicU64::new(0);
const CANCELLED: &str = "Annulé";

/// Decalage reel (s) entre la video source et un clip coupe en `-c copy` : la coupe tombe sur une image-cle anterieure
/// a `start`, et le premier paquet porte un horodatage DTS negatif qui donne l'ecart exact (le clip demarre a `start + dts`).
async fn copy_offset(src: &Path, start: f64) -> f64 {
    let mut c = ffmpeg_cmd();
    c.args(["-v", "error", "-ss", &format!("{start:.3}"), "-i"]).arg(src)
        .args(["-map", "0:v:0", "-c", "copy", "-frames:v", "1", "-f", "framemd5", "-"]);
    let Ok(o) = c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).output().await else { return start };
    let txt = String::from_utf8_lossy(&o.stdout);
    let tb = txt.lines().find_map(|l| l.strip_prefix("#tb 0: 1/")?.trim().parse::<f64>().ok());
    let dts = txt.lines().find(|l| !l.starts_with('#') && !l.trim().is_empty()).and_then(|l| l.split(',').nth(1)?.trim().parse::<f64>().ok());
    match (tb, dts) { (Some(tb), Some(d)) if tb > 0.0 => (start + d / tb).max(0.0), _ => start }
}

/// JSON de la partie (une seule lecture pour tout un lot de clips).
fn load_meta(root: &Path, src: &Path) -> Option<GameMeta> {
    let stem = src.file_stem()?.to_str()?;
    serde_json::from_slice(&std::fs::read(root.join(format!("{stem}.json"))).ok()?).ok()
}

/// Donnees de la partie (touches, objets, vie, evenements) recalees sur le temps du clip : `off` = instant de la source
/// correspondant au debut du clip, `dur` = duree du clip. Ecrites a cote du clip (`<clip>.json`) pour l'editeur.
/// Seules les entrees situees dans le clip sont copiees : les gros tableaux de la partie ne sont jamais dupliques en entier.
pub fn clip_meta_for(base: &GameMeta, clip: &Path, off: f64, dur: f64) -> Option<GameMeta> {
    let keep = |t: f64| t >= -0.05 && t <= dur + 0.05;
    let events = base.events.iter().filter(|e| keep(e.video_time - off)).map(|e| { let mut e = e.clone(); e.video_time -= off; e }).collect();
    let inputs = base.inputs.iter().filter(|e| keep(e.t - off)).map(|e| { let mut e = e.clone(); e.t -= off; e }).collect();
    let hp_log = base.hp_log.iter().filter(|e| keep(e.t - off)).map(|e| { let mut e = e.clone(); e.t -= off; e }).collect();
    // objets : etat valide au debut du clip, puis les changements survenus pendant le clip
    let (mut cur, mut log): (Option<&ItemSnap>, Vec<ItemSnap>) = (None, Vec::new());
    for s in &base.loadout.item_log {
        if s.t <= off { cur = Some(s); } else if s.t - off <= dur { log.push(ItemSnap { t: s.t - off, items: s.items.clone() }); }
    }
    if let Some(c) = cur { log.insert(0, ItemSnap { t: 0.0, items: c.items.clone() }); }
    // rangs des sorts : etat valide au debut du clip, puis les changements survenus pendant le clip
    let (mut cur_sk, mut skill_log): (Option<&SkillSnap>, Vec<SkillSnap>) = (None, Vec::new());
    for s in &base.skill_log {
        if s.t <= off { cur_sk = Some(s); } else if s.t - off <= dur { skill_log.push(SkillSnap { t: s.t - off, ..s.clone() }); }
    }
    if let Some(c) = cur_sk { skill_log.insert(0, SkillSnap { t: 0.0, ..c.clone() }); }
    Some(GameMeta {
        id: clip.file_stem()?.to_string_lossy().into_owned(), title: None, video: clip.to_string_lossy().into_owned(),
        started_at: base.started_at, duration: dur, champion: base.champion.clone(), kills: base.kills, deaths: base.deaths, assists: base.assists,
        result: base.result.clone(), events, players: base.players.clone(), my_team: base.my_team.clone(), inputs, keys: base.keys.clone(),
        loadout: Loadout { champion_id: base.loadout.champion_id.clone(), spell_d: base.loadout.spell_d.clone(), spell_f: base.loadout.spell_f.clone(), item_log: log },
        hp_log, skill_log, fps: base.fps, ..Default::default()
    })
}

/// Plage elargie du pre/post-roll (s), bornee a [0 ; dur] et a MAX_CLIP. None si vide ou non finie.
pub fn roll_range(t0: f64, t1: f64, pre: f64, post: f64, dur: Option<f64>) -> Option<(f64, f64)> {
    if !(t0.is_finite() && t1.is_finite()) { return None; }
    let r = |v: f64| if v.is_finite() { v.clamp(0.0, 120.0) } else { 0.0 };
    let a = (t0.min(t1) - r(pre)).max(0.0);
    let mut b = t0.max(t1) + r(post);
    if let Some(d) = dur.filter(|d| d.is_finite() && *d > 0.0) { b = b.min(d); }
    let b = b.min(a + MAX_CLIP);
    (b - a >= 0.2).then_some((a, b))
}
/// Fusionne les plages qui se chevauchent (ou separees de moins de `gap` s) : evite les clips en double. Une fusion ne depasse jamais MAX_CLIP.
/// Chaque plage porte une etiquette (nom du clip) : celle de la premiere plage de la fusion est conservee.
pub fn merge_named<T>(mut v: Vec<(f64, f64, T)>, gap: f64) -> Vec<(f64, f64, T)> {
    v.retain(|r| r.0.is_finite() && r.1.is_finite() && r.1 > r.0);
    v.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mut out: Vec<(f64, f64, T)> = Vec::new();
    for r in v {
        match out.last_mut() {
            Some(l) if r.0 <= l.1 + gap && r.1.max(l.1) - l.0 <= MAX_CLIP => l.1 = l.1.max(r.1),
            _ => out.push(r),
        }
    }
    out
}
#[cfg(test)]
pub fn merge_ranges(v: Vec<(f64, f64)>, gap: f64) -> Vec<(f64, f64)> {
    merge_named(v.into_iter().map(|(a, b)| (a, b, ())).collect(), gap).into_iter().map(|(a, b, _)| (a, b)).collect()
}
const MAX_CLIP: f64 = 300.0;
/// Ecart maximal tolere entre le debut voulu et l'image-cle reelle en mode rapide ; au-dela : re-encodage precis (repli automatique).
const MAX_KF_GAP: f64 = 2.5;

/// Coupe `src` -> `out`. Rapide = `-c copy` sur image-cle ; precis = re-encodage materiel. Interruptible.
async fn run_cut(src: &Path, out: &Path, start: f64, end: f64, precise: bool, cancelled: &impl Fn() -> bool) -> Run {
    let mut c = ffmpeg_cmd();
    c.args(["-y", "-v", "error", "-ss", &format!("{start:.3}"), "-i"]).arg(src).args(["-t", &format!("{:.3}", end - start)]);
    if precise {
        c.args(export_encoder()).args(["-b:v", "14000k", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                                       "-color_range", "tv", "-c:a", "copy", "-movflags", "+faststart"]);
    } else {
        c.args(["-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart"]);
    }
    c.arg(out);
    match ffmpeg::run_cancellable(c, cancelled).await {
        Run::Done if std::fs::metadata(out).map(|m| m.len() > 1024).unwrap_or(false) => Run::Done,
        Run::Done => Run::Failed,
        r => r,
    }
}

/// Un clip : mode rapide, avec repli automatique en mode precis si la coupe echoue ou tombe trop loin du debut voulu.
/// `name` : nom propose (nettoye, jamais ecrase : « nom (2).mp4 »). Sans nom exploitable : `clip_<horodatage>_<n>.mp4`.
async fn cut_one(root: &Path, src: &Path, base: Option<&GameMeta>, start: f64, end: f64, precise: bool, name: Option<&str>, tag: usize, gen0: u64) -> Result<String, String> {
    if !(end > start && start >= 0.0) { return Err("Plage invalide".into()); }
    let out_dir = root.join("Clips");
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let out = match name.and_then(|n| clean_stem(n, 80)) {
        Some(stem) => unique_path(&out_dir, &stem, "mp4"),
        None => out_dir.join(format!("clip_{}_{tag}.mp4", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0))),
    };
    let cancelled = move || CANCEL_GEN.load(Ordering::SeqCst) != gen0;
    let (mut off, mut done) = (start, false);
    if !precise {
        match run_cut(src, &out, start, end, false, &cancelled).await {
            Run::Done => { off = copy_offset(src, start).await; done = start - off <= MAX_KF_GAP; }
            Run::Cancelled => { let _ = std::fs::remove_file(&out); return Err(CANCELLED.into()); }
            Run::Failed => {}
        }
        if !done { let _ = std::fs::remove_file(&out); }
    }
    if !done {
        off = start;
        match run_cut(src, &out, start, end, true, &cancelled).await {
            Run::Done => {}
            Run::Cancelled => { let _ = std::fs::remove_file(&out); return Err(CANCELLED.into()); }
            Run::Failed => { let _ = std::fs::remove_file(&out); return Err("ffmpeg a echoue".into()); }
        }
    }
    // les donnees d'actions suivent le clip : l'editeur peut ainsi afficher la frise des sorts des l'ouverture
    if let Some(m) = base.and_then(|b| clip_meta_for(b, &out, off, (end - off).max(0.1))) {
        if let Ok(b) = serde_json::to_vec(&m) { let _ = write_atomic(&out.with_extension("json"), &b); }
    }
    Ok(out.to_string_lossy().into_owned())
}

/// Annule les clips en cours de creation (le fichier partiel est supprime). Sans effet sur ceux lances ensuite.
#[tauri::command]
pub fn clip_cancel() { CANCEL_GEN.fetch_add(1, Ordering::SeqCst); }

#[tauri::command]
pub async fn export_clip(state: State<'_, AppState>, video: String, start: f64, end: f64, precise: Option<bool>, name: Option<String>) -> Result<String, String> {
    let (root, src) = checked_in(&state.dir, &video)?;
    let gen0 = CANCEL_GEN.load(Ordering::SeqCst);
    let base = { let (r, s) = (root.clone(), src.clone()); blocking(move || Ok(load_meta(&r, &s))).await? };
    cut_one(&root, &src, base.as_ref(), start, end, precise.unwrap_or(false), name.as_deref(), 0, gen0).await
}

#[derive(serde::Deserialize)]
pub struct Rng { pub start: f64, pub end: f64, #[serde(default)] pub name: Option<String> }
#[derive(serde::Serialize, Clone)]
struct BatchEv { done: usize, total: usize, path: Option<String>, error: Option<String>, cancelled: bool, name: Option<String> }

/// Lot de clips : plages elargies (pre/post-roll), fusionnees, puis coupees l'une apres l'autre en tache de fond (l'interface reste libre).
/// Progression : evenement `clip-batch` { done, total, path?, error?, cancelled, name? }. Annulable (`clip_cancel`). Retourne le nombre de clips en file.
#[tauri::command]
pub async fn export_clips(app: tauri::AppHandle, state: State<'_, AppState>, video: String, ranges: Vec<Rng>, pre: f64, post: f64,
                          dur: Option<f64>, precise: Option<bool>, merge: Option<bool>) -> Result<usize, String> {
    use tauri::Emitter;
    let (root, src) = checked_in(&state.dir, &video)?;
    let mut list: Vec<(f64, f64, Option<String>)> = ranges.into_iter().filter_map(|r| roll_range(r.start, r.end, pre, post, dur).map(|(a, b)| (a, b, r.name))).collect();
    // fusion des plages proches (par defaut) ; `merge: false` = une plage = un clip (file creee a la main)
    if merge.unwrap_or(true) { list = merge_named(list, 1.0); } else { list.sort_by(|a, b| a.0.total_cmp(&b.0)); }
    if list.is_empty() { return Err("Aucune plage valide".into()); }
    if list.len() > 40 { return Err("Trop de clips d'un coup (40 maximum)".into()); }
    let (n, precise, gen0) = (list.len(), precise.unwrap_or(false), CANCEL_GEN.load(Ordering::SeqCst));
    let base = { let (r, s) = (root.clone(), src.clone()); blocking(move || Ok(load_meta(&r, &s))).await? };   // une seule lecture pour tout le lot
    tauri::async_runtime::spawn(async move {
        for (i, (a, b, name)) in list.into_iter().enumerate() {
            let ev = |done: usize, path: Option<String>, error: Option<String>, cancelled: bool, name: Option<String>| BatchEv { done, total: n, path, error, cancelled, name };
            if CANCEL_GEN.load(Ordering::SeqCst) != gen0 { let _ = app.emit("clip-batch", ev(i, None, None, true, None)); return; }
            match cut_one(&root, &src, base.as_ref(), a, b, precise, name.as_deref(), i, gen0).await {
                Ok(p) => { let _ = app.emit("clip-batch", ev(i + 1, Some(p), None, false, name)); }
                Err(e) if e == CANCELLED => { let _ = app.emit("clip-batch", ev(i, None, None, true, None)); return; }
                Err(e) => { let _ = app.emit("clip-batch", ev(i + 1, None, Some(e), false, name)); }
            }
        }
    });
    Ok(n)
}

#[cfg(test)]
mod tests_cut {
    use super::*;
    use crate::models::{GameEvent, EventKind, HpSample, InputEv, ItemSlot};
    #[test]
    fn roll_bornes() {
        assert_eq!(roll_range(10.0, 12.0, 8.0, 4.0, Some(100.0)), Some((2.0, 16.0)));
        assert_eq!(roll_range(1.0, 2.0, 8.0, 4.0, None), Some((0.0, 6.0)));        // pas de temps negatif
        assert_eq!(roll_range(98.0, 99.0, 8.0, 4.0, Some(100.0)), Some((90.0, 100.0)));
        assert_eq!(roll_range(f64::NAN, 2.0, 1.0, 1.0, None), None);
        assert_eq!(roll_range(5.0, 5.0, 0.0, 0.0, None), None);                     // plage vide
        assert_eq!(roll_range(5.0, 6.0, f64::NAN, -3.0, None), Some((5.0, 6.0)));
    }
    #[test]
    fn fusion() {
        assert_eq!(merge_ranges(vec![(10.0, 20.0), (0.0, 5.0), (19.0, 30.0)], 1.0), vec![(0.0, 5.0), (10.0, 30.0)]);
        assert_eq!(merge_ranges(vec![(0.0, 200.0), (150.0, 400.0)], 1.0), vec![(0.0, 200.0), (150.0, 400.0)]);   // plafond MAX_CLIP
        assert!(merge_ranges(vec![(f64::NAN, 1.0), (5.0, 4.0)], 1.0).is_empty());
    }
    #[test]
    fn fusion_garde_le_nom_du_premier() {
        let m = merge_named(vec![(10.0, 20.0, Some("b")), (0.0, 5.0, Some("a")), (19.0, 30.0, Some("c")), (50.0, 60.0, None)], 1.0);
        assert_eq!(m, vec![(0.0, 5.0, Some("a")), (10.0, 30.0, Some("b")), (50.0, 60.0, None)]);
    }
    fn partie() -> GameMeta {
        let ev = |t: f64| GameEvent { kind: EventKind::Kill, game_time: t, video_time: t, mine: true, detail: None, killer: None, victim: None };
        GameMeta { id: "game_1".into(), title: Some("t".into()), video: "game_1.mp4".into(), started_at: 5, duration: 100.0, champion: "Ahri".into(), kills: 2, deaths: 0, assists: 1,
            result: Some("Win".into()), events: vec![ev(5.0), ev(20.0), ev(40.0)], players: vec![], my_team: None,
            inputs: (0..60).map(|i| InputEv { t: i as f64, k: "Q".into(), x: 0 }).collect(), hp_log: (0..60).map(|i| HpSample { t: i as f64, hp: 1.0 }).collect(),
            skill_log: vec![SkillSnap { t: 2.0, q: 1, w: 0, e: 0, r: 0, haste: 0.0, aspd: 0.8 }, SkillSnap { t: 12.0, q: 1, w: 1, e: 0, r: 0, haste: 0.0, aspd: 0.8 }, SkillSnap { t: 20.0, q: 2, w: 1, e: 1, r: 0, haste: 10.0, aspd: 0.8 }, SkillSnap { t: 90.0, q: 5, w: 5, e: 5, r: 3, haste: 20.0, aspd: 0.8 }],
            loadout: Loadout { champion_id: "Ahri".into(), spell_d: "D".into(), spell_f: "F".into(),
                item_log: vec![ItemSnap { t: 0.0, items: vec![ItemSlot { slot: 0, id: 1 }] }, ItemSnap { t: 15.0, items: vec![ItemSlot { slot: 0, id: 2 }] }, ItemSnap { t: 35.0, items: vec![ItemSlot { slot: 0, id: 3 }] }] }, ..Default::default() }
    }
    #[test]
    fn meta_du_clip_recalee() {
        let b = partie();
        // clip de 10 s a 15 s -> 25 s : un seul evenement (20 s -> 5 s), touches 15..25 recalees, objets : etat a 15 s au debut
        let m = clip_meta_for(&b, Path::new("C:/x/Clips/c1.mp4"), 15.0, 10.0).unwrap();
        assert_eq!(m.events.len(), 1);
        assert!((m.events[0].video_time - 5.0).abs() < 1e-9);
        assert!(m.inputs.iter().all(|e| e.t >= -0.05 && e.t <= 10.05) && m.inputs.len() == 11);
        // rangs : etat a 15 s (w appris a 12 s) au debut du clip, puis le changement a 20 s -> 5 s ; rien apres la fin du clip
        assert_eq!(m.skill_log.len(), 2);
        assert_eq!((m.skill_log[0].t, m.skill_log[0].w, m.skill_log[1].t, m.skill_log[1].e), (0.0, 1, 5.0, 1));
        assert_eq!(m.loadout.item_log.len(), 1);
        assert_eq!((m.loadout.item_log[0].t, m.loadout.item_log[0].items[0].id), (0.0, 2));
        assert_eq!((m.id.as_str(), m.duration, m.title.is_none(), m.champion.as_str()), ("c1", 10.0, true, "Ahri"));
        // la partie d'origine n'est jamais modifiee
        assert_eq!((b.events.len(), b.inputs.len(), b.hp_log.len()), (3, 60, 60));
    }
}

#[cfg(test)]
mod tests_ffmpeg {
    //! Tests avec le vrai ffmpeg : actifs seulement si LOLCLIP_TEST_VIDEO designe une video de test (sinon ignores sans echec).
    use super::*;
    static SERIE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());   // l'annulation est globale : un test a la fois
    async fn dur(p: &str) -> f64 {
        let t = ffmpeg::info(Path::new(p)).await.unwrap_or_default();
        crate::share::parse_probe(&t).map(|p| p.dur).unwrap_or(-1.0)
    }
    fn setup(tag: &str) -> Option<(PathBuf, PathBuf)> {
        let v = PathBuf::from(std::env::var_os("LOLCLIP_TEST_VIDEO")?);
        let root = std::env::temp_dir().join(format!("lolclip_cut_{tag}_{}", std::process::id()));
        std::fs::create_dir_all(&root).ok()?;
        let src = root.join("game_1.mp4");
        std::fs::copy(&v, &src).ok()?;
        std::fs::write(root.join("game_1.json"), br#"{"id":"game_1","video":"x","started_at":1,"duration":90.0,"champion":"Ahri","kills":1,"deaths":0,"assists":0,"result":null,
          "events":[{"kind":"kill","game_time":12.0,"video_time":12.0,"mine":true}],"inputs":[{"t":11.0,"k":"Q"},{"t":50.0,"k":"W"}],"hp_log":[],"loadout":{"champion_id":"Ahri","spell_d":"","spell_f":"","item_log":[]}}"#).ok()?;
        Some((root.canonicalize().ok()?, src.canonicalize().ok()?))
    }
    #[tokio::test]
    async fn coupe_rapide_precise_nommee_avec_donnees() {
        let _s = SERIE.lock().await;
        let Some((root, src)) = setup("a") else { return };
        let base = load_meta(&root, &src);
        assert!(base.is_some());
        let g = CANCEL_GEN.load(Ordering::SeqCst);
        // rapide
        let p = cut_one(&root, &src, base.as_ref(), 10.0, 14.0, false, Some("Ahri - Kill : 0m12"), 0, g).await.unwrap();
        assert!(p.ends_with("Ahri - Kill - 0m12.mp4"), "{p}");
        let d = dur(&p).await; assert!(d > 3.0 && d < 8.0, "duree rapide {d}");
        let side: GameMeta = serde_json::from_slice(&std::fs::read(Path::new(&p).with_extension("json")).unwrap()).unwrap();
        assert_eq!(side.events.len(), 1); assert!(side.events[0].video_time > 0.0 && side.events[0].video_time < 4.1);
        assert_eq!(side.inputs.len(), 1);                                                          // seule la touche du clip (11 s) est gardee
        // meme nom : jamais d'ecrasement
        let p2 = cut_one(&root, &src, None, 10.0, 12.0, true, Some("Ahri - Kill : 0m12"), 1, g).await.unwrap();
        assert!(p2.ends_with("Ahri - Kill - 0m12 (2).mp4"), "{p2}");
        let d2 = dur(&p2).await; assert!((d2 - 2.0).abs() < 0.2, "duree precise {d2}");
        assert!(!Path::new(&p2).with_extension("json").exists());                                 // sans donnees de partie : pas de fichier annexe
        // sans nom : nom horodate
        let p3 = cut_one(&root, &src, None, 1.0, 3.0, true, None, 7, g).await.unwrap();
        assert!(Path::new(&p3).file_name().unwrap().to_string_lossy().starts_with("clip_") && p3.ends_with("_7.mp4"), "{p3}");
        // plage invalide
        assert!(cut_one(&root, &src, None, 5.0, 5.0, false, None, 0, g).await.is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
    #[tokio::test]
    async fn annulation_en_cours_de_coupe() {
        let _s = SERIE.lock().await;
        let Some((root, src)) = setup("b") else { return };
        let g = CANCEL_GEN.load(Ordering::SeqCst);
        let (r2, s2) = (root.clone(), src.clone());
        let h = tokio::spawn(async move { cut_one(&r2, &s2, None, 0.0, 80.0, true, Some("long"), 0, g).await });
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        clip_cancel();
        let r = tokio::time::timeout(std::time::Duration::from_secs(5), h).await.expect("l'annulation doit etre rapide").unwrap();
        assert_eq!(r, Err(CANCELLED.to_string()));
        assert!(!root.join("Clips").join("long.mp4").exists(), "le fichier partiel doit etre supprime");
        // une coupe lancee APRES l'annulation n'est pas touchee
        let g2 = CANCEL_GEN.load(Ordering::SeqCst);
        assert!(cut_one(&root, &src, None, 1.0, 3.0, true, Some("apres"), 0, g2).await.is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// Pic d'amplitude par tranche, calcule au fil de l'eau : quelques Ko en memoire quelle que soit la duree de la partie.
struct PeakAcc { step: usize, n: usize, cur: i32, carry: Option<u8>, out: Vec<f32> }
impl PeakAcc {
    fn new(step: usize) -> Self { Self { step: step.max(1), n: 0, cur: 0, carry: None, out: Vec::new() } }
    fn sample(&mut self, s: i16) { self.cur = self.cur.max((s as i32).abs()); self.n += 1; if self.n == self.step { self.flush(); } }
    fn flush(&mut self) { self.out.push((self.cur as f32 / 32768.0).min(1.0)); self.cur = 0; self.n = 0; }
    /// Octets PCM s16le, decoupes n'importe comment (un echantillon peut etre a cheval sur deux blocs).
    fn feed(&mut self, bytes: &[u8]) {
        let mut rest = bytes;
        if let Some(lo) = self.carry.take() {
            match rest.split_first() { Some((&hi, r)) => { self.sample(i16::from_le_bytes([lo, hi])); rest = r; } None => { self.carry = Some(lo); return; } }
        }
        for c in rest.chunks_exact(2) { self.sample(i16::from_le_bytes([c[0], c[1]])); }
        if rest.len() % 2 == 1 { self.carry = rest.last().copied(); }
    }
    fn finish(mut self) -> Vec<f32> { if self.n > 0 { self.flush(); } self.out }
}

/// Forme d'onde de l'audio de la partie : pic d'amplitude (0..1) par tranche de 1/`per_sec` seconde, pour la piste « Son du jeu ».
#[tauri::command]
pub async fn waveform(state: State<'_, AppState>, video: String, per_sec: f64) -> Result<Vec<f32>, String> {
    let (_, src) = checked_in(&state.dir, &video)?;
    let per = if per_sec.is_finite() { per_sec.clamp(1.0, 50.0) } else { 10.0 };
    let mut child = ffmpeg_cmd().args(["-v", "error", "-i"]).arg(&src).args(["-vn", "-map", "0:a:0", "-ac", "1", "-ar", "4000", "-f", "s16le", "-"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    let mut pipe = child.stdout.take().ok_or("sortie ffmpeg indisponible")?;
    let (mut acc, mut buf, mut total) = (PeakAcc::new(((4000.0 / per) as usize).max(1)), vec![0u8; 65_536], 0usize);
    loop {
        let k = pipe.read(&mut buf).await.map_err(|e| e.to_string())?;
        if k == 0 { break; }
        total += k; acc.feed(&buf[..k]);
    }
    let ok = child.wait().await.map(|s| s.success()).unwrap_or(false);
    if !ok || total == 0 { return Err("Pas de piste audio".into()); }
    let mut peaks = acc.finish();
    let mx = peaks.iter().cloned().fold(0.05f32, f32::max);
    for p in peaks.iter_mut() { *p = (*p / mx).powf(0.7); }   // normalisation douce : les passages calmes restent lisibles
    Ok(peaks)
}

/// Affiche un fichier (ou ouvre le dossier si `path` est vide) dans l'explorateur.
#[tauri::command]
pub fn reveal(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let root = state.dir.canonicalize().map_err(|e| e.to_string())?;
    let empty = path.is_empty();
    let target = if empty { root.clone() } else { PathBuf::from(path).canonicalize().map_err(|e| e.to_string())? };
    if !target.starts_with(&root) { return Err("Chemin refuse".into()); }
    let clean = target.to_string_lossy().trim_start_matches(r"\\?\").to_string();
    let mut c = StdCommand::new("explorer");
    if empty { c.arg(clean); } else { c.arg(format!("/select,{clean}")); }
    c.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests_wave {
    use super::*;
    fn pcm(v: &[i16]) -> Vec<u8> { v.iter().flat_map(|s| s.to_le_bytes()).collect() }
    #[test]
    fn pics_identiques_quel_que_soit_le_decoupage() {
        let s: Vec<i16> = (0..1000).map(|i| ((i * 37) % 2000 - 1000) as i16 * 30).collect();
        let b = pcm(&s);
        let mut one = PeakAcc::new(100); one.feed(&b);
        let want = one.finish();
        assert_eq!(want.len(), 10);
        for chunk in [1usize, 2, 3, 7, 101, 4096] {
            let mut a = PeakAcc::new(100);
            for c in b.chunks(chunk) { a.feed(c); }
            assert_eq!(a.finish(), want, "decoupage {chunk}");
        }
        let mut part = PeakAcc::new(100); part.feed(&pcm(&s[..250]));
        assert_eq!(part.finish().len(), 3);                       // tranche finale partielle conservee
        let mut mx = PeakAcc::new(2); mx.feed(&pcm(&[i16::MIN, 5, -7, 3]));
        assert_eq!(mx.finish(), vec![1.0, 7.0 / 32768.0]);        // i16::MIN ne deborde pas
    }
}
