//! Videos restees sans fiche (plantage, coupure de courant, arret de Windows) : elles occupaient le disque sans jamais
//! apparaitre dans l'application. Au demarrage, avant tout enregistrement, elles sont remises d'aplomb et ajoutees aux parties.
use std::{path::{Path, PathBuf}, time::Duration};
use tauri::{AppHandle, Emitter};

use crate::{applog, ffmpeg, fsutil::write_atomic, models::GameMeta, recorder};

/// `game_<chiffres>.mp4` sans `game_<chiffres>.json`, avec la date de debut tiree du nom.
pub fn orphans(dir: &Path) -> Vec<(PathBuf, u64)> {
    let mut v: Vec<(PathBuf, u64)> = std::fs::read_dir(dir).into_iter().flatten().flatten()
        .filter_map(|e| {
            let p = e.path();
            let started = p.file_name()?.to_str()?.strip_prefix("game_")?.strip_suffix(".mp4")?;
            if started.is_empty() || !started.bytes().all(|b| b.is_ascii_digit()) { return None; }
            let t = started.parse().ok()?;
            (p.is_file() && !p.with_extension("json").exists()).then_some((p, t))
        })
        .collect();
    v.sort();
    v
}

/// Remet d'aplomb les videos orphelines et renvoie leur nombre.
pub async fn run(app: &AppHandle, dir: &Path) {
    // fermeture pendant la finalisation : la fiche existe, l'original est intact, on refait le remux
    for video in unfinished(dir) {
        if std::fs::remove_file(video.with_extension("tmp.mp4")).is_ok() { recorder::finalize(&video).await; }
    }
    let found: Vec<(PathBuf, u64, u64)> = orphans(dir).into_iter().map(|(v, t)| { let n = size(&v); (v, t, n) }).collect();
    if found.is_empty() { return; }
    tokio::time::sleep(Duration::from_millis(1500)).await;   // une seule attente pour toutes
    let mut n = 0u32;
    for (video, started_at, before) in found {
        // encore en train de grossir (ancien ffmpeg toujours vivant) : on n'y touche pas
        if size(&video) != before { continue; }
        if before == 0 {   // capture qui n'a jamais demarre : rien a recuperer
            let _ = std::fs::remove_file(&video);
            let _ = std::fs::remove_file(video.with_extension("log"));
        } else if let Some(d) = repair(&video, started_at).await {
            applog::line(&format!("vidéo récupérée : {} ({d:.0} s)", video.display()));
            n += 1;
        } else {
            applog::line(&format!("vidéo sans fiche illisible, laissée telle quelle : {}", video.display()));
        }
    }
    if n > 0 { let _ = app.emit("recovered", n); }
}

fn size(p: &Path) -> u64 { std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) }

/// Parties listees dont le remux a ete interrompu (`game_<n>.tmp.mp4` restant a cote de la video et de sa fiche).
fn unfinished(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir).into_iter().flatten().flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let id = name.strip_suffix(".tmp.mp4").filter(|id| id.starts_with("game_"))?;
            let video = dir.join(format!("{id}.mp4"));
            (video.is_file() && video.with_extension("json").exists()).then_some(video)
        })
        .collect()
}

/// Remux (MP4 propre) puis fiche minimale. None : illisible ou trop courte (la video n'est pas supprimee).
async fn repair(video: &Path, started_at: u64) -> Option<f64> {
    let tmp = video.with_extension("tmp.mp4");
    let _ = std::fs::remove_file(&tmp);   // remux interrompu : l'original est intact
    let duration = ffmpeg::info(video).await.and_then(|t| ffmpeg::duration(&t)).filter(|d| *d >= 5.0)?;
    recorder::finalize(video).await;
    let id = video.file_stem()?.to_string_lossy().into_owned();
    let meta = GameMeta { id: id.clone(), video: video.to_string_lossy().into_owned(), started_at, duration, recovered: true, ..Default::default() };
    write_atomic(&video.with_extension("json"), &serde_json::to_vec_pretty(&meta).ok()?).ok()?;
    let _ = std::fs::remove_file(video.with_extension("log"));
    Some(duration)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lolclip_rec_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    #[test]
    fn repere_les_orphelines() {
        let d = tmp("o");
        for f in ["game_100.mp4", "game_200.mp4", "game_200.json", "game_200.tmp.mp4", "game_300.tmp.mp4", "game_x.mp4", "autre.mp4"] { std::fs::write(d.join(f), b"x").unwrap(); }
        // remux interrompu : seulement quand la video ET sa fiche sont la
        assert_eq!(unfinished(&d), vec![d.join("game_200.mp4")]);
        assert_eq!(orphans(&d), vec![(d.join("game_100.mp4"), 100)]);
        let _ = std::fs::remove_dir_all(&d);
    }
    /// Cas reel : enregistrement coupe net (MP4 fragmente tronque), avec un remux inacheve a cote.
    #[tokio::test]
    async fn repare_une_video_coupee() {
        let d = tmp("r");
        let v = d.join("game_1700000000.mp4");
        let st = recorder::ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=30", "-t", "12",
            "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-movflags", "+frag_keyframe+empty_moov+default_base_moof"]).arg(&v).status().await;
        if !st.map(|s| s.success()).unwrap_or(false) { return; }   // pas de ffmpeg ici : test ignore
        let bytes = std::fs::read(&v).unwrap();
        std::fs::write(&v, &bytes[..bytes.len() - 3000]).unwrap();
        std::fs::write(v.with_extension("tmp.mp4"), b"reste").unwrap();
        std::fs::write(v.with_extension("log"), b"log").unwrap();
        let d1 = repair(&v, 1_700_000_000).await.expect("lisible");
        assert!(d1 > 10.0 && d1 < 12.5, "{d1}");
        assert!(!v.with_extension("tmp.mp4").exists() && !v.with_extension("log").exists() && orphans(&d).is_empty());
        let m: GameMeta = serde_json::from_slice(&std::fs::read(v.with_extension("json")).unwrap()).unwrap();
        assert!(m.recovered && m.id == "game_1700000000" && m.started_at == 1_700_000_000);
        // illisible : ni fiche, ni suppression
        let bad = d.join("game_5.mp4");
        std::fs::write(&bad, b"pas une video").unwrap();
        assert!(repair(&bad, 5).await.is_none() && bad.exists() && !bad.with_extension("json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
