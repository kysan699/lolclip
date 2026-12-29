use std::{path::{Path, PathBuf}, process::Stdio, sync::OnceLock, time::Duration};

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

/// Sortie d'information de `ffmpeg -i` (stderr) : duree, flux video / audio. Une seule sonde pour tous les modules.
pub async fn info(src: &Path) -> Option<String> {
    let o = crate::recorder::ffmpeg_cmd().args(["-hide_banner", "-i"]).arg(src)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true).output().await.ok()?;
    Some(String::from_utf8_lossy(&o.stderr).into_owned())
}

/// Duree annoncee par `info` (« Duration: 00:31:12.34 »). None : absente ou « N/A ».
pub fn duration(info: &str) -> Option<f64> {
    let s = info.split("Duration:").nth(1)?.split(',').next()?.trim();
    let mut parts = s.split(':');
    let (h, m, sec) = (parts.next()?.parse::<f64>().ok()?, parts.next()?.parse::<f64>().ok()?, parts.next()?.parse::<f64>().ok()?);
    Some(h * 3600.0 + m * 60.0 + sec)
}

/// Resultat d'une execution ffmpeg interruptible.
#[derive(Debug, PartialEq, Eq)]
pub enum Run { Done, Failed, Cancelled }

/// Lance `cmd` (sorties ignorees) et le tue des que `cancelled()` devient vrai (verifie toutes les 100 ms).
pub async fn run_cancellable(mut cmd: tokio::process::Command, cancelled: impl Fn() -> bool) -> Run {
    let Ok(mut child) = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).spawn() else { return Run::Failed };
    loop {
        tokio::select! {
            st = child.wait() => return if st.map(|s| s.success()).unwrap_or(false) { Run::Done } else { Run::Failed },
            _ = tokio::time::sleep(Duration::from_millis(100)) => if cancelled() { let _ = child.kill().await; return Run::Cancelled; },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duree_annoncee() {
        assert_eq!(duration("  Duration: 00:31:12.50, start: 0.000000, bitrate: 1 kb/s"), Some(1872.5));
        assert_eq!(duration("Duration: 01:00:00.00,"), Some(3600.0));
        assert_eq!(duration("Duration: N/A, bitrate: N/A"), None);
        assert_eq!(duration("rien"), None);
    }
}
