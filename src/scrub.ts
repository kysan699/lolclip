/** Maths pures de la barre de lecture du replay : fenetre (zoom / deplacement), loupe, aimant, glisse precise, regle graduee, reperes groupes. Aucun acces au DOM. */

/** Fenetre visible d'une barre, en secondes de video. */
export type View = { a: number; b: number };

/** Plus petite fenetre de la barre principale (la loupe descend bien plus bas). */
export const MIN_VIEW = 3;
/** Vitesse relative du curseur en mode precis (Maj enfonce) : 10 fois plus lent. */
export const FINE = 0.1;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const fin = (x: number, d = 0) => (Number.isFinite(x) ? x : d);

export const viewLen = (v: View) => v.b - v.a;
/** Temps situe a la fraction `f` (0..1) de la fenetre. */
export const timeAt = (v: View, f: number) => v.a + clamp(fin(f), 0, 1) * viewLen(v);
/** Fraction (0..1 dans la fenetre, hors bornes sinon) d'un temps. */
export const fracOf = (v: View, t: number) => (t - v.a) / Math.max(0.001, viewLen(v));

/** Zoom autour d'un pivot ; `f` < 1 = zoom avant. La longueur reste entre `MIN_VIEW` et la duree. */
export function zoomView(v: View, f: number, pivot: number, dur: number): View {
  const l = Math.max(0.001, viewLen(v)), nl = clamp(l * fin(f, 1), Math.min(MIN_VIEW, dur), dur);
  const a = clamp(pivot - (pivot - v.a) * (nl / l), 0, Math.max(0, dur - nl));
  return { a, b: a + nl };
}
/** Decale la fenetre de `dt` secondes sans changer sa longueur ; elle reste dans [0, dur]. */
export function panView(v: View, dt: number, dur: number): View {
  const l = Math.min(viewLen(v), dur), a = clamp(v.a + fin(dt), 0, Math.max(0, dur - l));
  return { a, b: a + l };
}
/** Fenetre de longueur `len` centree sur `t` (decalee si elle deborde de la video). */
export function centerView(t: number, len: number, dur: number): View {
  const l = Math.min(Math.max(0.001, len), Math.max(0.001, dur)), a = clamp(t - l / 2, 0, Math.max(0, dur - l));
  return { a, b: a + l };
}
/** Vrai si `t` sort de la partie centrale de la fenetre (la loupe se recentre alors). */
export const outsideCore = (v: View, t: number, margin = 0.12) => t < v.a + viewLen(v) * margin || t > v.b - viewLen(v) * margin;
/** Fenetre qui entoure [a, b] avec une marge (au moins 2 s, ou 25 %), d'au moins `minLen` secondes. */
export function fitView(a: number, b: number, dur: number, minLen = 1): View {
  const pad = Math.max(2, (b - a) * 0.25);
  let x = clamp(a - pad, 0, dur), y = clamp(b + pad, 0, dur);
  const need = Math.min(minLen, dur);
  if (y - x < need) { const c = (x + y) / 2; x = clamp(c - need / 2, 0, Math.max(0, dur - need)); y = x + need; }
  return { a: x, b: y };
}

/** Temps d'une glisse : `anchor` est le couple (x, t) de reference ; en mode precis le curseur avance 10 fois moins vite. Borne a [0, dur]. */
export function scrubTime(view: View, widthPx: number, anchor: { x: number; t: number }, x: number, fine: boolean, dur: number): number {
  const w = Math.max(1, widthPx);
  return clamp(anchor.t + ((x - anchor.x) / w) * viewLen(view) * (fine ? FINE : 1), 0, dur);
}

/** Cible la plus proche a moins de `thr` secondes (aimant) ; `t` sinon. */
export function snapTo(t: number, targets: readonly number[], thr: number): number {
  let best = t, d = thr;
  for (const x of targets) { const k = Math.abs(x - t); if (Number.isFinite(x) && k <= d) { best = x; d = k; } }
  return best;
}
/** Seuil d'aimant en secondes pour `px` pixels sur une barre de `widthPx` pixels. */
export const snapThreshold = (view: View, widthPx: number, px = 8) => (px / Math.max(1, widthPx)) * viewLen(view);

/** Temps arrondi a la grille des images (le curseur tombe pile sur une image). */
export const snapFrame = (t: number, fps: number) => (fps > 0 ? Math.round(t * fps) / fps : t);

/* ---- regle graduee ---- */
/** [pas des graduations numerotees, pas des petits traits] en secondes. */
const RULER: readonly (readonly [number, number])[] = [[0.05, 0.01], [0.1, 0.02], [0.2, 0.05], [0.5, 0.1], [1, 0.2], [2, 0.5], [5, 1], [10, 2], [15, 5], [30, 5], [60, 10], [120, 30], [300, 60], [600, 120], [900, 300], [1800, 300], [3600, 600]];
export type Tick = { t: number; major: boolean };
/** Graduations de la fenetre : un trait numerote au moins tous les `minLabelPx` pixels. */
export function rulerTicks(v: View, widthPx: number, minLabelPx = 84): { step: number; ticks: Tick[] } {
  const l = Math.max(0.001, viewLen(v)), w = Math.max(1, widthPx);
  const [step, minor] = RULER.find(([s]) => (s / l) * w >= minLabelPx) ?? RULER[RULER.length - 1];
  const per = Math.max(1, Math.round(step / minor)), i0 = Math.ceil(v.a / minor - 1e-9), i1 = Math.floor(v.b / minor + 1e-9), ticks: Tick[] = [];
  for (let i = i0; i <= i1 && ticks.length < 400; i++) ticks.push({ t: i * minor, major: i % per === 0 });
  return { step, ticks };
}
/** « 12:03 » ou, pour une graduation plus fine que la seconde, « 12:03.4 ». */
export function rulerLabel(t: number, step: number): string {
  const dec = step < 0.1 ? 2 : step < 1 ? 1 : 0, f = 10 ** dec, c = Math.round(Math.max(0, t) * f), s = Math.floor(c / f);
  const mm = Math.floor(s / 60), ss = String(s % 60).padStart(2, "0"), h = Math.floor(mm / 60);
  return `${h ? h + ":" + String(mm % 60).padStart(2, "0") : mm}:${ss}${dec ? "." + String(c % f).padStart(dec, "0") : ""}`;
}

/* ---- reperes (moments forts) ---- */
export type MarkIn = { t: number; mine: boolean };
export type MarkGroup = { t0: number; t1: number; n: number; frac: number; idx: number[]; mine: boolean };
/** Regroupe les reperes visibles qui se toucheraient (moins de `gapPx` pixels) : un seul repere avec le nombre de moments. Les reperes hors fenetre sont ignores. */
export function groupMarks(items: readonly MarkIn[], v: View, widthPx: number, gapPx = 13): MarkGroup[] {
  const w = Math.max(1, widthPx), out: MarkGroup[] = [];
  const order = items.map((m, i) => ({ ...m, i })).filter(m => Number.isFinite(m.t) && m.t >= v.a - 0.001 && m.t <= v.b + 0.001).sort((a, b) => a.t - b.t);
  let last = -1e9;
  for (const m of order) {
    const x = fracOf(v, m.t) * w, g = out[out.length - 1];
    if (g && x - last <= gapPx) { g.t1 = m.t; g.n++; g.idx.push(m.i); g.mine ||= m.mine; g.frac = (fracOf(v, g.t0) + fracOf(v, g.t1)) / 2; }
    else out.push({ t0: m.t, t1: m.t, n: 1, frac: fracOf(v, m.t), idx: [m.i], mine: m.mine });
    last = x;
  }
  return out;
}
