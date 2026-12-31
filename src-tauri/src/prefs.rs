//! Preferences d'interface (ordre / visibilite des panneaux, theme, profil de partage) : `prefs.json` a cote des videos.
//! Tout ce qui est lu sur disque ou recu du front passe par `sanitize()` : valeurs bornees, jamais de panique.
use serde::{Deserialize, Serialize};
use tauri::State;
use crate::{fsutil::{blocking, io_msg, write_atomic}, AppState};

pub const NAV: [&str; 5] = ["games", "clips", "editor", "presets", "settings"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)] #[serde(default)]
pub struct SharePrefs { pub limit_mb: f64, pub link_mode: String, pub template: String }
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)] #[serde(default)]
pub struct NavPrefs { pub order: Vec<String>, pub hidden: Vec<String> }
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)] #[serde(default)]
pub struct Panels { pub events: bool, pub zoom: bool, pub hints: bool, pub events_left: bool }
/// Tailles des panneaux redimensionnables en px (0 = taille par defaut). Bornes : voir `SIZE_BOUNDS`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)] #[serde(default)]
pub struct Sizes { pub evw: u32, pub lw: u32, pub pw: u32, pub bh: u32 }
pub const SIZE_BOUNDS: [(&str, u32, u32); 4] = [("evw", 220, 560), ("lw", 220, 700), ("pw", 250, 1000), ("bh", 170, 800)];
/// Accessibilite et confort visuel.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)] #[serde(default)]
pub struct A11y { pub scale: u32, pub contrast: String, pub accent: String, pub big_targets: bool, pub thick_focus: bool, pub reduce_motion: bool, pub autosave: bool }
impl Default for A11y { fn default() -> Self { Self { scale: 100, contrast: "normal".into(), accent: String::new(), big_targets: false, thick_focus: false, reduce_motion: false, autosave: true } } }
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)] #[serde(default)]
pub struct UiPrefs { pub v: u32, pub theme: String, pub clean: bool, pub share: SharePrefs, pub nav: NavPrefs, pub panels: Panels, pub sizes: Sizes, pub a11y: A11y }

impl Default for SharePrefs { fn default() -> Self { Self { limit_mb: 10.0, link_mode: "path".into(), template: String::new() } } }
impl Default for NavPrefs { fn default() -> Self { Self { order: NAV.iter().map(|s| s.to_string()).collect(), hidden: vec![] } } }
impl Default for Panels { fn default() -> Self { Self { events: true, zoom: true, hints: false, events_left: false } } }
impl Default for UiPrefs { fn default() -> Self { Self { v: 1, theme: "dark".into(), clean: true, share: SharePrefs::default(), nav: NavPrefs::default(), panels: Panels::default(), sizes: Sizes::default(), a11y: A11y::default() } } }

impl UiPrefs {
    /// Ramene toute valeur dans ses bornes. Garde-fou : « settings » n'est jamais masque (on peut toujours rouvrir le reste).
    pub fn sanitize(mut self) -> Self {
        self.v = 1;
        if !matches!(self.theme.as_str(), "light" | "auto") { self.theme = "dark".into(); }
        self.share.limit_mb = if self.share.limit_mb.is_finite() { self.share.limit_mb.clamp(1.0, 500.0) } else { 10.0 };
        if !matches!(self.share.link_mode.as_str(), "path" | "uri" | "template") { self.share.link_mode = "path".into(); }
        self.share.template.truncate(300);
        let t = self.share.template.trim();
        if self.share.link_mode == "template" && !(t.starts_with("https://") || t.starts_with("http://")) { self.share.link_mode = "path".into(); }
        let mut order: Vec<String> = Vec::new();
        for k in &self.nav.order { if NAV.contains(&k.as_str()) && !order.contains(k) { order.push(k.clone()); } }
        // page absente (preferences d'une version precedente) : juste apres celle qui la precede dans l'ordre normal
        for (i, k) in NAV.iter().enumerate() {
            if order.iter().any(|o| o == k) { continue; }
            let at = i.checked_sub(1).and_then(|p| order.iter().position(|o| o == NAV[p])).map_or(0, |p| p + 1);
            order.insert(at, k.to_string());
        }
        self.nav.order = order;
        self.nav.hidden.retain(|k| NAV.contains(&k.as_str()) && k != "settings");
        self.nav.hidden.dedup();
        for (k, lo, hi) in SIZE_BOUNDS {
            let r = match k { "evw" => &mut self.sizes.evw, "lw" => &mut self.sizes.lw, "pw" => &mut self.sizes.pw, _ => &mut self.sizes.bh };
            if *r != 0 { *r = (*r).clamp(lo, hi); }
        }
        self.a11y.scale = self.a11y.scale.clamp(80, 160);
        if !matches!(self.a11y.contrast.as_str(), "normal" | "high") { self.a11y.contrast = "normal".into(); }
        let a = &self.a11y.accent; if !(a.len() == 7 && a.starts_with('#') && a[1..].chars().all(|c| c.is_ascii_hexdigit())) { self.a11y.accent = String::new(); }
        self
    }
}

fn file(state: &AppState) -> std::path::PathBuf { state.dir.join("prefs.json") }
fn read(f: &std::path::Path) -> UiPrefs {
    std::fs::read(f).ok().and_then(|b| serde_json::from_slice::<UiPrefs>(&b).ok()).unwrap_or_default().sanitize()
}

#[tauri::command]
pub async fn get_prefs(state: State<'_, AppState>) -> Result<UiPrefs, String> {
    let f = file(&state);
    blocking(move || Ok(read(&f))).await
}

/// Ecriture atomique (fichier temporaire, flush, renommage) : un arret brutal ne laisse jamais un JSON tronque. Hors du fil UI.
#[tauri::command]
pub async fn set_prefs(state: State<'_, AppState>, prefs: UiPrefs) -> Result<UiPrefs, String> {
    let p = prefs.sanitize();
    let (f, json) = (file(&state), serde_json::to_vec_pretty(&p).map_err(|e| e.to_string())?);
    blocking(move || write_atomic(&f, &json).map_err(|e| io_msg(&e))).await?;
    Ok(p)
}
#[tauri::command]
pub async fn reset_prefs(state: State<'_, AppState>) -> Result<UiPrefs, String> {
    let f = file(&state);
    blocking(move || match std::fs::remove_file(&f) { Ok(()) => Ok(()), Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()), Err(e) => Err(e.to_string()) }).await?;
    Ok(UiPrefs::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sanitize_bornes() {
        let mut p = UiPrefs::default();
        p.theme = "rose".into(); p.share.limit_mb = f64::NAN; p.share.link_mode = "template".into(); p.share.template = "ftp://x".into();
        p.nav.order = vec!["clips".into(), "clips".into(), "bidon".into()]; p.nav.hidden = vec!["settings".into(), "games".into(), "zzz".into()];
        let s = p.sanitize();
        assert_eq!((s.theme.as_str(), s.share.limit_mb, s.share.link_mode.as_str()), ("dark", 10.0, "path"));
        assert_eq!(s.nav.order, vec!["games", "clips", "editor", "presets", "settings"]);
        assert_eq!(s.nav.hidden, vec!["games"]);                       // « settings » jamais masque
        p2_bornes();
        assert_eq!(UiPrefs { share: SharePrefs { limit_mb: 9999.0, ..Default::default() }, ..Default::default() }.sanitize().share.limit_mb, 500.0);
    }
    fn p2_bornes() {
        let mut p = UiPrefs::default(); p.sizes = Sizes { evw: 5, lw: 9999, pw: 0, bh: 300 }; p.a11y.scale = 500; p.a11y.accent = "rouge".into(); p.a11y.contrast = "x".into(); p.theme = "auto".into();
        let s = p.sanitize();
        assert_eq!((s.sizes.evw, s.sizes.lw, s.sizes.pw, s.sizes.bh, s.a11y.scale), (220, 700, 0, 300, 160));
        assert_eq!((s.a11y.accent.as_str(), s.a11y.contrast.as_str(), s.theme.as_str()), ("", "normal", "auto"));
        let mut q = UiPrefs::default(); q.a11y.accent = "#5B8cFF".into(); assert_eq!(q.sanitize().a11y.accent, "#5B8cFF");
    }
    #[test]
    fn nouvelle_page_a_sa_place() {
        let order = |v: &[&str]| { let mut p = UiPrefs::default(); p.nav.order = v.iter().map(|s| s.to_string()).collect(); p.sanitize().nav.order };
        assert_eq!(order(&["games", "clips", "editor", "settings"]), NAV);
        assert_eq!(order(&["settings", "record", "editor", "clips", "games"]), ["settings", "editor", "presets", "clips", "games"]);   // ordre personnel garde, page « Enregistrer » d'une version precedente retiree
    }
    #[test]
    fn json_partiel_ok() { let p: UiPrefs = serde_json::from_str(r#"{"theme":"light"}"#).unwrap_or_default(); assert_eq!(p.theme, "light"); assert!(p.clean); }
}
