use std::{path::PathBuf, sync::OnceLock};

static PATH: OnceLock<PathBuf> = OnceLock::new();

/// ffmpeg.exe doit etre a cote de lolclip.exe (build.ps1 s'en charge).
pub fn path() -> &'static PathBuf {
    PATH.get_or_init(|| {
        if let Some(p) = std::env::current_exe().ok()
            .and_then(|e| e.parent().map(|d| d.join("ffmpeg.exe")))
            .filter(|p| p.exists())
        { return p; }
        #[cfg(debug_assertions)]
        {
            let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor").join("ffmpeg.exe");
            if p.exists() { return p; }
        }
        PathBuf::from("ffmpeg")
    })
}
