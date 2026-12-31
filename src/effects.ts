/* Catalogue des effets de montage : noms, bornes et courbes. Source UNIQUE pour l'editeur, les presets et leur partage. Module PUR (aucun DOM).
   Les courbes sont celles de l'export (`fx_chain`, shorts.rs) : une formule se change toujours des deux cotes. */
export type FxKind = "punch" | "impact" | "zin" | "zout" | "shake" | "flash" | "dip" | "fadein" | "fadeout" | "bw" | "vig" | "bars" | "grain" | "mblur" | "chroma" | "glitch";
/** Second reglage, facultatif (ex. contraste du noir et blanc). */
export interface FxParam { param: string; def: number; lo: number; hi: number; step: number; fmt: (x: number) => string }
export interface FxDef { name: string; short: string; ico: string; len: number; a: number; lo: number; hi: number; step: number; param: string; fmt: (a: number) => string; col: string; b?: FxParam }
export interface FxLike { kind: string; s: number; e: number; a: number; b?: number; off?: boolean }
const pct = (a: number) => `${Math.round(a * 100)} %`, pct1 = (a: number) => `${(a * 100).toFixed(1).replace(".", ",")} %`, plus = (a: number) => `+${pct(a)}`;
const CAM = "#5b8cff", LIGHT = "#fbbf24", DARK = "#94a3b8", MOOD = "#f472b6", MOVE = "#34d399";
export const FXD: Record<FxKind, FxDef> = {
  punch: { name: "Zoom punch", short: "Punch", ico: "💥", len: 0.7, a: 0.18, lo: 0.04, hi: 0.5, step: 0.01, param: "Intensité du zoom", fmt: plus, col: CAM },
  impact: { name: "Coup d'impact", short: "Impact", ico: "🥊", len: 0.45, a: 0.12, lo: 0.03, hi: 0.3, step: 0.01, param: "Force", fmt: pct, col: CAM },
  zin: { name: "Zoom avant progressif", short: "Zoom avant", ico: "🔎", len: 2.5, a: 0.3, lo: 0.05, hi: 0.8, step: 0.01, param: "Zoom final", fmt: plus, col: CAM },
  zout: { name: "Zoom arrière progressif", short: "Zoom arrière", ico: "🔍", len: 2.5, a: 0.3, lo: 0.05, hi: 0.8, step: 0.01, param: "Zoom de départ", fmt: plus, col: CAM },
  shake: { name: "Camera shake", short: "Tremblement", ico: "📳", len: 0.6, a: 0.012, lo: 0.004, hi: 0.04, step: 0.001, param: "Amplitude", fmt: pct1, col: CAM },
  flash: { name: "Flash d'impact", short: "Flash", ico: "⚡", len: 0.3, a: 0.9, lo: 0.2, hi: 1, step: 0.05, param: "Opacité", fmt: pct, col: LIGHT },
  dip: { name: "Fondu au noir", short: "Fondu noir", ico: "🌑", len: 1, a: 1, lo: 0.3, hi: 1, step: 0.05, param: "Opacité", fmt: pct, col: DARK },
  fadein: { name: "Ouverture en fondu", short: "Ouverture", ico: "🌅", len: 0.5, a: 1, lo: 0.3, hi: 1, step: 0.05, param: "Opacité du noir", fmt: pct, col: DARK },
  fadeout: { name: "Fermeture en fondu", short: "Fermeture", ico: "🌇", len: 0.8, a: 1, lo: 0.3, hi: 1, step: 0.05, param: "Opacité du noir", fmt: pct, col: DARK },
  bw: { name: "Noir et blanc", short: "Noir et blanc", ico: "🎞️", len: 1.5, a: 1, lo: 0.1, hi: 1, step: 0.05, param: "Désaturation", fmt: pct, col: MOOD, b: { param: "Contraste", def: 1.15, lo: 0.8, hi: 1.6, step: 0.05, fmt: x => `×${x.toFixed(2).replace(".", ",")}` } },
  vig: { name: "Vignette cinéma", short: "Vignette", ico: "◐", len: 3, a: 0.7, lo: 0.1, hi: 1, step: 0.05, param: "Intensité", fmt: pct, col: MOOD },
  bars: { name: "Bandes cinéma", short: "Bandes", ico: "🎬", len: 3, a: 21 / 9, lo: 1.6, hi: 3.6, step: 0.01, param: "Format", fmt: a => `${a.toFixed(2)}:1`, col: MOOD },
  grain: { name: "Grain de pellicule", short: "Grain", ico: "📽️", len: 3, a: 0.3, lo: 0.05, hi: 1, step: 0.05, param: "Quantité", fmt: pct, col: MOOD },
  mblur: { name: "Flou de mouvement", short: "Flou", ico: "💨", len: 0.5, a: 0.02, lo: 0.005, hi: 0.06, step: 0.001, param: "Force", fmt: pct1, col: MOVE },
  chroma: { name: "Aberration chromatique", short: "Aberration", ico: "🌈", len: 1.5, a: 0.003, lo: 0.001, hi: 0.01, step: 0.0005, param: "Décalage", fmt: a => `${(a * 100).toFixed(2).replace(".", ",")} %`, col: MOVE },
  glitch: { name: "Glitch RVB", short: "Glitch", ico: "👾", len: 0.4, a: 0.012, lo: 0.004, hi: 0.04, step: 0.001, param: "Décalage", fmt: pct1, col: MOVE },
};
export const isFx = (k: string): k is FxKind => Object.hasOwn(FXD, k);
/** Effets qui bougent l'image : au plus deux a la fois dans un montage pilote. */
export const CAMERA: readonly string[] = ["punch", "impact", "zin", "zout", "shake"];
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/* ---------- courbes ---------- */
export const fxU = (f: FxLike, t: number) => (t - f.s) / Math.max(1e-6, f.e - f.s);
export const fxActive = (f: FxLike, t: number) => t >= f.s && t <= f.e;
const easeIO = (u: number) => 0.5 - 0.5 * Math.cos(Math.PI * u);
const punchEnv = (u: number) => (u < 0.2 ? 1 - Math.pow(1 - u / 0.2, 3) : 0.5 + 0.5 * Math.cos((Math.PI * (u - 0.2)) / 0.8));
/** Camera : zoom et decalage (px de sortie) cumules de tous les effets actifs a l'instant t. */
export function fxCam(fxs: readonly FxLike[], t: number, ow: number, oh: number): { z: number; dx: number; dy: number } {
  let z = 1, dx = 0, dy = 0;
  for (const f of fxs) {
    if (f.off || !fxActive(f, t)) continue;
    const u = fxU(f, t);
    if (f.kind === "punch") z += clamp(f.a, 0.02, 0.6) * punchEnv(u);
    else if (f.kind === "zin") z += clamp(f.a, 0.02, 0.8) * easeIO(u);
    else if (f.kind === "zout") z += clamp(f.a, 0.02, 0.8) * (1 - easeIO(u));
    else if (f.kind === "impact") { const k = clamp(f.a, 0.02, 0.35) * Math.pow(1 - u, 3); z += k; dy += k * oh * 0.3 * Math.sin(6 * Math.PI * u); }   // le saut reste sous la marge du zoom : aucun bord visible
    else if (f.kind === "shake") {
      const a = clamp(f.a, 0.002, 0.05), amp = a * ow * (1 - u);
      z += 3.2 * a; dx += amp * (Math.sin(61 * t) + 0.6 * Math.sin(113 * t + 1)); dy += amp * (Math.sin(53 * t + 2) + 0.6 * Math.sin(97 * t));
    }
  }
  return { z, dx, dy };
}
/** Voile de couleur : flash (montee rapide puis decroissance), fondu au noir (triangle), ouverture (descend), fermeture (monte). */
export function fxVeil(f: FxLike, t: number): number {
  const len = f.e - f.s, r = t - f.s, a = clamp(f.a, 0.1, 1);
  if (f.kind === "fadein") return a * clamp(1 - r / len, 0, 1); if (f.kind === "fadeout") return a * clamp(r / len, 0, 1);
  const din = f.kind === "flash" ? Math.max(0.01, Math.min(0.04, len * 0.15)) : len / 2, dout = Math.max(len - din, 0.01);
  return a * (r < din ? r / din : Math.max(0, 1 - (r - din) / dout));
}
export const VEILS: readonly string[] = ["flash", "dip", "fadein", "fadeout"];
/** Noir et blanc : part de gris (0..1) et contraste a l'instant t. Entree et sortie adoucies (0,15 s), sauf au bord de la video. */
export function fxBw(f: FxLike, t: number, total: number): { gray: number; contrast: number } {
  const r = Math.min(0.15, (f.e - f.s) / 4), k = clamp(Math.min(f.s <= 0.01 ? 1 : (t - f.s) / r, f.e >= total - 0.01 ? 1 : (f.e - t) / r), 0, 1);
  return { gray: clamp(f.a, 0, 1) * k, contrast: 1 + (clamp(f.b ?? FXD.bw.b!.def, 0.8, 1.6) - 1) * k };
}
/** Volume (0..1) : le son suit l'ouverture posee au tout debut et la fermeture posee a la toute fin. */
export function edgeGain(fxs: readonly FxLike[], t: number, total: number): number {
  let g = 1;
  for (const f of fxs) { if (f.off || !fxActive(f, t)) continue; if ((f.kind === "fadein" && f.s <= 0.05) || (f.kind === "fadeout" && f.e >= total - 0.05)) g *= clamp(f.kind === "fadein" ? fxU(f, t) : 1 - fxU(f, t), 0, 1); }
  return g;
}
