//! Video choisie par l'utilisateur (glisser-deposer ou dialogue) : copiee dans `Clips\`, elle entre dans la bibliotheque
//! et peut etre lue, analysee et montee comme un clip. L'original n'est jamais modifie.
use std::{path::{Path, PathBuf}, process::Stdio};
use tauri::State;

use crate::{fsutil::{blocking, clean_stem, io_msg, lib_clip, unique_path}, models::GameMeta, recorder::ffmpeg_cmd, AppState};

const EXT: [&str; 5] = ["mp4", "mov", "webm", "mkv", "m4v"];

/// MOV, MKV... : reemballes en MP4 (sans perte si la video est deja compatible, sinon convertis).
async fn to_mp4(src: &Path, out: &Path, video: &[&str]) -> bool {
    ffmpeg_cmd()
        .args(["-v", "error", "-y", "-i"]).arg(src)
        .args(["-map", "0:v:0", "-map", "0:a?"]).args(video)
        .args(["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-f", "mp4"]).arg(out)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true)
        .status().await.is_ok_and(|s| s.success())
}

/// Copie `path` dans `dir\Clips` et renvoie le chemin du clip. Une video deja dans la bibliotheque est renvoyee telle quelle.
pub async fn import(dir: &Path, path: &str) -> Result<String, String> {
    let src = PathBuf::from(path);
    if !src.is_file() { return Err("Fichier introuvable".into()); }
    let ext = src.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
    if !EXT.contains(&ext.as_str()) { return Err("Format non pris en charge (MP4, MOV, WebM ou MKV)".into()); }
    if lib_clip(dir, path).is_ok() { return Ok(path.to_string()); }

    let out_dir = dir.join("Clips");
    std::fs::create_dir_all(&out_dir).map_err(|e| io_msg(&e))?;
    let stem = src.file_stem().and_then(|s| s.to_str()).and_then(|s| clean_stem(s, 80)).unwrap_or_else(|| "Vidéo importée".into());
    let dest = unique_path(&out_dir, &stem, "mp4");
    let tmp = dest.with_extension("import");   // invisible dans la bibliotheque tant que la copie n'est pas finie
    let done = if ext == "mp4" {
        let (a, b) = (src.clone(), tmp.clone());
        blocking(move || std::fs::copy(a, b).map(|_| ()).map_err(|e| io_msg(&e))).await
    } else if to_mp4(&src, &tmp, &["-c:v", "copy"]).await || to_mp4(&src, &tmp, &["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]).await {
        Ok(())
    } else {
        Err("Cette vidéo est illisible (conversion impossible)".into())
    };
    if let Err(e) = done.and_then(|()| std::fs::rename(&tmp, &dest).map_err(|e| io_msg(&e))) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // les donnees d'actions d'un clip LoL Clip (fichier .json a cote) suivent la video
    let side = src.with_extension("json");
    if std::fs::metadata(&side).is_ok_and(|m| m.len() < 20_000_000) {
        if let Ok(b) = std::fs::read(&side) {
            if serde_json::from_slice::<GameMeta>(&b).is_ok() { let _ = std::fs::write(dest.with_extension("json"), b); }
        }
    }
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn import_video(state: State<'_, AppState>, path: String) -> Result<String, String> {
    import(&state.dir, &path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn sample(path: &Path, extra: &[&str]) -> bool {
        ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180:d=1", "-f", "lavfi", "-i", "sine=d=1", "-shortest"]).args(extra).arg(path)
            .status().await.is_ok_and(|s| s.success())
    }

    #[tokio::test]
    async fn import_copie_reemballe_et_refuse() {
        let root = std::env::temp_dir().join(format!("lolclip-import-{}", std::process::id()));
        let (lib, out) = (root.join("lib"), root.join("ailleurs"));
        std::fs::create_dir_all(&out).unwrap();
        let mp4 = out.join("ma partie.mp4");
        if !sample(&mp4, &[]).await { return; }   // ffmpeg absent : rien a verifier
        let a = import(&lib, mp4.to_str().unwrap()).await.expect("mp4");
        assert!(a.ends_with("ma partie.mp4") && Path::new(&a).starts_with(lib.join("Clips")));
        // jamais d'ecrasement ; un clip deja range est renvoye tel quel
        let b = import(&lib, mp4.to_str().unwrap()).await.expect("mp4 bis");
        assert!(b.ends_with("ma partie (2).mp4"), "{b}");
        assert_eq!(import(&lib, &a).await.as_deref(), Ok(a.as_str()));
        let mkv = out.join("autre.mkv");
        assert!(sample(&mkv, &[]).await);
        let c = import(&lib, mkv.to_str().unwrap()).await.expect("mkv");
        assert!(c.ends_with("autre.mp4") && std::fs::metadata(&c).unwrap().len() > 1000);
        let txt = out.join("notes.txt");
        std::fs::write(&txt, "x").unwrap();
        assert!(import(&lib, txt.to_str().unwrap()).await.is_err());
        let bad = out.join("casse.mkv");
        std::fs::write(&bad, "pas une video").unwrap();
        assert!(import(&lib, bad.to_str().unwrap()).await.is_err());
        assert!(!std::fs::read_dir(lib.join("Clips")).unwrap().flatten().any(|e| e.path().extension().is_some_and(|x| x == "import")));
        let _ = std::fs::remove_dir_all(root);
    }
}
