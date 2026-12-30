//! Video choisie par l'utilisateur (glisser-deposer ou dialogue) : copiee dans `Clips\`, elle entre dans la bibliotheque
//! et peut etre lue, analysee et montee comme un clip. L'original n'est jamais modifie.
use std::{path::{Path, PathBuf}, sync::atomic::{AtomicBool, Ordering}};
use tauri::{AppHandle, Emitter, State};

use crate::{fsutil::{blocking, clean_stem, io_msg, lib_clip, unique_path}, models::GameMeta, normalize::{is_video, make, Made}, AppState};

static CANCEL: AtomicBool = AtomicBool::new(false);

/// Copie `path` dans `dir\Clips` et renvoie le chemin du clip. Une video deja dans la bibliotheque est renvoyee telle quelle.
pub async fn import(dir: &Path, path: &str, progress: &(dyn Fn(f64) + Sync)) -> Result<String, String> {
    let src = PathBuf::from(path);
    if !src.is_file() { return Err("Fichier introuvable".into()); }
    if !is_video(&src) { return Err("Format non pris en charge (MP4, MOV, WebM, MKV, AVI…)".into()); }
    if lib_clip(dir, path).is_ok() { return Ok(path.to_string()); }

    let out_dir = dir.join("Clips");
    std::fs::create_dir_all(&out_dir).map_err(|e| io_msg(&e))?;
    let stem = src.file_stem().and_then(|s| s.to_str()).and_then(|s| clean_stem(s, 80)).unwrap_or_else(|| "Vidéo importée".into());
    let dest = unique_path(&out_dir, &stem, "mp4");
    let tmp = dest.with_extension("import");   // invisible dans la bibliotheque tant que la copie n'est pas finie
    CANCEL.store(false, Ordering::SeqCst);
    // meme regle que le dossier des replays : MP4 conforme copie tel quel, tout le reste reemballe ou converti puis verifie
    let done = match make(&src, &tmp, false, progress, &|| CANCEL.load(Ordering::SeqCst)).await {
        Ok(Made::Ready(_)) => { let (a, b) = (src.clone(), tmp.clone()); blocking(move || std::fs::copy(a, b).map(|_| ()).map_err(|e| io_msg(&e))).await }
        Ok(Made::Written { .. }) => Ok(()),
        Err(e) => Err(e.text()),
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
pub async fn import_video(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<String, String> {
    import(&state.dir, &path, &|f| { let _ = app.emit("import-progress", f); }).await
}
#[tauri::command]
pub fn import_cancel() { CANCEL.store(true, Ordering::SeqCst); }

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recorder::ffmpeg_cmd;

    async fn sample(path: &Path, extra: &[&str]) -> bool {
        ffmpeg_cmd().args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180:d=1", "-f", "lavfi", "-i", "sine=d=1", "-shortest"]).args(extra).args(["-pix_fmt", "yuv420p"]).arg(path)
            .status().await.is_ok_and(|s| s.success())
    }

    #[tokio::test]
    async fn import_copie_reemballe_et_refuse() {
        let root = std::env::temp_dir().join(format!("lolclip-import-{}", std::process::id()));
        let (lib, out) = (root.join("lib"), root.join("ailleurs"));
        std::fs::create_dir_all(&out).unwrap();
        let mp4 = out.join("ma partie.mp4");
        if !sample(&mp4, &[]).await { return; }   // ffmpeg absent : rien a verifier
        let a = import(&lib, mp4.to_str().unwrap(), &|_| {}).await.expect("mp4");
        assert!(a.ends_with("ma partie.mp4") && Path::new(&a).starts_with(lib.join("Clips")));
        // jamais d'ecrasement ; un clip deja range est renvoye tel quel
        let b = import(&lib, mp4.to_str().unwrap(), &|_| {}).await.expect("mp4 bis");
        assert!(b.ends_with("ma partie (2).mp4"), "{b}");
        assert_eq!(import(&lib, &a, &|_| {}).await.as_deref(), Ok(a.as_str()));
        let mkv = out.join("autre.mkv");
        assert!(sample(&mkv, &[]).await);
        let c = import(&lib, mkv.to_str().unwrap(), &|_| {}).await.expect("mkv");
        assert!(c.ends_with("autre.mp4") && std::fs::metadata(&c).unwrap().len() > 1000);
        let txt = out.join("notes.txt");
        std::fs::write(&txt, "x").unwrap();
        assert!(import(&lib, txt.to_str().unwrap(), &|_| {}).await.is_err());
        let bad = out.join("casse.mkv");
        std::fs::write(&bad, "pas une video").unwrap();
        assert!(import(&lib, bad.to_str().unwrap(), &|_| {}).await.is_err());
        assert!(!std::fs::read_dir(lib.join("Clips")).unwrap().flatten().any(|e| e.path().extension().is_some_and(|x| x == "import")));
        let _ = std::fs::remove_dir_all(root);
    }
}
