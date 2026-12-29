/* Calculs de la timeline (couper, retirer une plage, inserer, decaler, zone, tailles) : module PUR, sans DOM ni Tauri, teste sous Node.
 * Regle d'or : une plage retiree ou inseree change la duree totale d'exactement sa longueur, meme avec des vitesses differentes et des
 * transitions qui se chevauchent. Pour cela on travaille sur des « morceaux » (sequence + recouvrement REEL avec la precedente) ; quand un
 * recouvrement doit raccourcir, le debut de la sequence est rogne d'autant et l'image reste calee sur le meme instant. */
import { canTransition, clampTrd, TR_MAX, TR_MIN } from "./transition";

export interface ESeg { s: number; e: number; speed: number; tr: string; trd: number; off?: boolean }
export interface Zone { a: number; b: number }
/** Extrait source minimal d'une sequence (meme limite que l'export), duree minimale d'un element, une image. */
export const MIN_SRC = 0.2, MIN_ITEM = 0.1, FRAME = 1 / 60;
const EPS = 1e-6;
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const lenOf = (s: ESeg) => (s.e - s.s) / s.speed;

/* ---------- disposition ---------- */
export interface Lay { starts: number[]; lens: number[]; total: number; /** Fin de la sequence precedente = debut « propre » de i (apres son recouvrement) ; dernier element = duree totale. */ ends: number[] }
/** Place les sequences bout a bout ; la transition d'entree recouvre la fin de la precedente (meme regle que le rendu Rust). */
export function layout(segs: readonly ESeg[]): Lay {
  const lens = segs.map(lenOf), starts: number[] = [], ends: number[] = []; let cur = 0;
  segs.forEach((g, i) => {
    const d = i > 0 && g.tr !== "cut" && canTransition(segs[i - 1].off, g.off) ? clampTrd(g.trd, cur, lens[i]) : 0;
    starts.push(cur - d); ends.push(cur); cur += lens[i] - d;
  });
  return { starts, lens, total: cur, ends: [...ends, cur] };
}
const at = (l: Lay, T: number) => { let c = 0; for (let i = 0; i < l.starts.length; i++) if (T >= l.starts[i] - EPS) c = i; return c; };

/* ---------- morceaux ---------- */
interface Piece<S> { g: S; ov: number; /** Vient d'etre coupe : sa longueur est verifiee. */ cut?: boolean }
const freeze = <S extends ESeg>(segs: readonly S[]): Piece<S>[] => { const l = layout(segs); return segs.map((g, i) => ({ g: { ...g }, ov: l.ends[i] - l.starts[i] })); };
const cutTr = <S extends ESeg>(g: S): S => ({ ...g, tr: "cut", trd: 0.4 });
/** Morceaux -> sequences : chaque recouvrement voulu est garde, sinon raccourci en rognant le debut de la sequence (total inchange). Null si un morceau devient trop court. */
function settle<S extends ESeg>(ps: Piece<S>[]): S[] | null {
  const out: S[] = []; let cur = 0;
  for (let i = 0; i < ps.length; i++) {
    let g = ps[i].g; const ov = i ? ps[i].ov : 0, can = i > 0 && canTransition(out[i - 1].off, g.off), len = lenOf(g);
    let d = can ? Math.min(ov, TR_MAX, 0.5 * cur, len - ov) : 0; if (d < TR_MIN) d = 0;
    if (ov - d > EPS) g = { ...g, s: g.s + (ov - d) * g.speed };
    if (i && Math.abs((g.tr !== "cut" && can ? clampTrd(g.trd, cur, lenOf(g)) : 0) - d) > EPS) g = d ? { ...g, trd: d } : cutTr(g);
    if ((ps[i].cut || g !== ps[i].g) && g.e - g.s < MIN_SRC - EPS) return null;
    out.push(g); cur += lenOf(g) - d;
  }
  return out;
}
/** Partie de la timeline avant T, exactement T secondes. */
function takeLeft<S extends ESeg>(ps: Piece<S>[], T: number): Piece<S>[] {
  const out: Piece<S>[] = []; let cur = 0;
  for (const p of ps) {
    if (T <= cur + EPS) break;
    const st = cur - p.ov, end = st + lenOf(p.g);
    if (T < end - EPS) { out.push({ g: { ...p.g, e: p.g.s + (T - st) * p.g.speed }, ov: p.ov, cut: true }); break; }
    out.push(p); cur = end;
  }
  return out;
}
/** Partie de la timeline a partir de T : la premiere sequence commence a l'image visible en T, sans transition d'entree. */
function takeRight<S extends ESeg>(ps: Piece<S>[], T: number): Piece<S>[] {
  let cur = 0, k = -1, st0 = 0;
  ps.forEach((p, i) => { const st = cur - p.ov, end = st + lenOf(p.g); if (T >= st - EPS && T < end - EPS) { k = i; st0 = st; } cur = end; });
  if (k < 0) return [];
  const g = ps[k].g;
  return [{ g: cutTr({ ...g, s: g.s + Math.max(0, T - st0) * g.speed }), ov: 0, cut: true }, ...ps.slice(k + 1)];
}
/** Instant de coupe utilisable le plus proche : un morceau plus court que la limite (ou que `tol` s) n'est pas cree, la coupe va au bord de la sequence. */
export function snapCut(segs: readonly ESeg[], T: number, tol = 0): number {
  const l = layout(segs); T = clamp(T, 0, l.total); const i = at(l, T);
  const left = T < l.ends[i] - EPS ? i - 1 : i, a = l.ends[left], mL = Math.max(tol, MIN_SRC / segs[left].speed), mR = Math.max(tol, MIN_SRC / segs[i].speed);
  const endR = l.ends[i + 1], nearL = T - a < mL - EPS, nearR = endR - T < mR - EPS;
  if (nearL && nearR) return T - a <= endR - T ? a : endR;
  return nearL ? a : nearR ? endR : T;
}

/* ---------- couper, vider, extraire ---------- */
/** Scinde la sequence visible en T. Null si T est trop pres d'un bord ou dans une transition. `i` = index du morceau de droite. */
export function splitAt<S extends ESeg>(segs: readonly S[], T: number): { segs: S[]; i: number } | null {
  const l = layout(segs), i = at(l, T), m = MIN_SRC / segs[i].speed;
  if (T - l.ends[i] < m - EPS || l.ends[i + 1] - T < m - EPS) return null;
  const ps = freeze(segs), out = settle([...takeLeft(ps, T), ...takeRight(ps, T)]);
  return out && { segs: out, i: i + 1 };
}
export type RangeErr = "all" | "short";
export interface RangeOk<S> { segs: S[]; /** Plage reellement retiree. */ a: number; b: number }
/** Retire [a ; b] de la video. `close` : on referme (total - (b - a)) ; sinon la place reste, en morceaux desactives (total identique). */
export function removeRange<S extends ESeg>(segs: readonly S[], a0: number, b0: number, close: boolean): RangeOk<S> | { err: RangeErr } {
  const { total } = layout(segs), a = snapCut(segs, a0), b = snapCut(segs, b0);
  if (b - a < FRAME - EPS) return { err: "short" };
  if (a <= EPS && b >= total - EPS) return { err: "all" };
  const ps = freeze(segs), left = takeLeft(ps, a), right = takeRight(ps, b);
  const mid = close ? [] : takeLeft(takeRight(ps, a), b - a).map(p => ({ ov: 0, cut: true, g: cutTr({ ...p.g, s: p.g.s + p.ov * p.g.speed, off: true }) }));
  const out = settle([...left, ...mid, ...right]);
  return out ? { segs: out, a, b } : { err: "short" };
}
/** Ripple « Q » : retire le debut de la sequence sous T ; sa transition d'entree reste (raccourcie si besoin). La plage retiree [a ; b] sert aux autres pistes. */
export function trimHead<S extends ESeg>(segs: readonly S[], T: number): (RangeOk<S> & { i: number }) | null {
  const l = layout(segs), i = at(l, T), ps = freeze(segs), g = ps[i].g, s = g.s + (T - l.starts[i]) * g.speed; if (g.e - s < MIN_SRC - EPS) return null;
  ps[i].g = { ...g, s }; let ov = Math.min(ps[i].ov, 0.5 * lenOf(ps[i].g)); if (ov < TR_MIN) ov = 0;
  ps[i].ov = ov; const a = l.ends[i] - ov, out = T - a < EPS ? null : settle(ps);
  return out && { segs: out, a, b: T, i };
}
/** Ripple « W » : retire la fin de la sequence sous T. */
export function trimTail<S extends ESeg>(segs: readonly S[], T: number): (RangeOk<S> & { i: number }) | null {
  const l = layout(segs), i = at(l, T), g = segs[i], b = l.ends[i + 1];
  if (T - l.ends[i] < MIN_SRC / g.speed - EPS || b - T < EPS) return null;
  const ps = freeze(segs); ps[i].g = { ...ps[i].g, e: g.s + (T - l.starts[i]) * g.speed };
  const out = settle(ps); return out && { segs: out, a: T, b, i };
}

/* ---------- inserer ---------- */
export interface Inserted<S> { segs: S[]; /** Debut des sequences inserees (s). */ at: number; /** Les elements a partir d'ici suivent... */ from: number; /** ...de cette duree. */ by: number; /** Index de la premiere inseree. */ first: number }
/** Insere des sequences en T : entre deux sequences si T est a un bord (`tol` s pres) ou dans une transition, sinon celle sous T est scindee. */
export function insertSegs<S extends ESeg>(segs: readonly S[], T: number, news: readonly S[], tol: number): Inserted<S> | null {
  if (!news.length) return null;
  const l = layout(segs), n = segs.length, ps = freeze(segs), add = freeze([cutTr(news[0]), ...news.slice(1)]), lo = (k: number) => (k < n ? l.starts[k] : l.total);
  let k = -1; for (let i = 0; i <= n; i++) if (T >= lo(i) - tol - EPS && T <= l.ends[i] + tol + EPS) k = i;
  if (k < 0) { const c = snapCut(segs, T); k = l.ends.findIndex(x => Math.abs(x - c) < EPS); }
  const L = k < 0 ? takeLeft(ps, T) : ps.slice(0, k), R = k < 0 ? takeRight(ps, T) : ps.slice(k);
  const out = settle([...L, ...add, ...R]); if (!out) return null;
  return { segs: out, at: k < 0 ? T : l.ends[k], from: k < 0 ? T : lo(k), by: layout(out).total - l.total, first: L.length };
}
/** Bord de sequence le plus proche de T (depot d'une copie). */
export function nearestEdge(segs: readonly ESeg[], T: number): number { const l = layout(segs); return l.ends.reduce((b, x) => (Math.abs(x - T) < Math.abs(b - T) ? x : b), 0); }
/** Sequences copiees -> prepares pour etre collees : transitions gardees seulement entre voisines, a leur duree reelle. `idx` croissant. */
export function pickSegs<S extends ESeg>(segs: readonly S[], idx: readonly number[]): { seg: S; st: number }[] {
  const l = layout(segs);
  return idx.map((i, j) => { const ov = l.ends[i] - l.starts[i], keep = j > 0 && idx[j - 1] === i - 1 && ov > 0; return { st: l.starts[i], seg: keep ? { ...segs[i], trd: ov } : cutTr(segs[i]) }; });
}
/** Debuts des elements colles en `base`. Avec des sequences : chaque element garde son ecart avec la sequence copiee qu'il accompagnait. */
export function pasteTimes(items: readonly number[], base: number, segSt: readonly number[] = [], newSt: readonly number[] = []): number[] {
  if (!segSt.length) { const t0 = Math.min(...items); return items.map(t => Math.max(0, base + t - t0)); }
  return items.map(t => { let j = 0; segSt.forEach((x, i) => { if (x <= t + EPS) j = i; }); return Math.max(0, newSt[j] + t - segSt[j]); });
}

/* ---------- elements (textes, sons, effets...) ---------- */
export interface Part { s: number; e: number; /** Avance dans le contenu par rapport a l'element d'origine (s). */ cut: number }
/** Ce qui reste d'un element [s ; e] quand on retire [a ; b]. `close` : la suite avance de b - a ; un element fixe (`media` faux) reste alors d'un seul tenant. */
export function carve(s: number, e: number, a: number, b: number, close: boolean, media: boolean): Part[] {
  const w = close ? b - a : 0;
  if (e <= a + EPS) return [{ s, e, cut: 0 }];
  if (s >= b - EPS) return [{ s: Math.max(0, s - w), e: Math.max(0, s - w) + (e - s), cut: 0 }];
  if (close && !media && s < a - EPS && e > b + EPS) return [{ s, e: e - w, cut: 0 }];
  const out: Part[] = [];
  if (s < a) out.push({ s, e: a, cut: 0 });
  if (e > b) out.push({ s: b - w, e: e - w, cut: b - s });
  return out.filter(p => p.e - p.s >= MIN_ITEM - EPS);
}
/** Decalage commun borne : aucun debut ne passe sous 0, les ecarts sont gardes. */
export const nudgeBy = (starts: readonly number[], d: number) => { const x = starts.length ? Math.max(d, -Math.min(...starts)) : 0; return Math.abs(x) < EPS ? 0 : x; };   // un reste d'arrondi n'est pas un decalage
/** Glisser le contenu : decalage source commun, borne par le debut et la fin de la video. */
export const slipBy = (segs: readonly { s: number; e: number }[], d: number, dur: number) =>
  { const x = segs.length ? clamp(d, -Math.min(...segs.map(x => x.s)), Math.max(0, dur - Math.max(...segs.map(x => x.e)))) : 0; return Math.abs(x) < EPS ? 0 : x; };

/* ---------- zone In / Out ---------- */
export function clampZone(z: Zone | null | undefined, total: number): Zone | null {
  if (!z || !Number.isFinite(z.a) || !Number.isFinite(z.b)) return null;
  const a = Math.max(0, z.a), b = Math.min(total, z.b); return b - a >= FRAME - EPS ? { a, b } : null;
}
/** Pose un bord. Sans zone, l'autre bord est le bout du montage ; poser l'entree apres la sortie renvoie la sortie a la fin, et inversement. */
export function setZone(z: Zone | null, edge: "a" | "b", t: number, total: number): Zone {
  if (edge === "a") { const a = clamp(t, 0, Math.max(0, total - FRAME)); return { a, b: z && z.b >= a + FRAME ? Math.min(z.b, total) : total }; }
  const b = clamp(t, Math.min(FRAME, total), total); return { a: z && z.a <= b - FRAME ? Math.max(0, z.a) : 0, b };
}
/** Glisser un bord : il s'arrete a une image de l'autre. */
export const dragZone = (z: Zone, edge: "a" | "b", t: number, total: number): Zone => (edge === "a" ? { a: clamp(t, 0, z.b - FRAME), b: z.b } : { a: z.a, b: clamp(t, z.a + FRAME, total) });

/* ---------- taille et opacite ---------- */
export type Sized = "txt" | "stk" | "ovl";
export const SIZES: Record<Sized, { step: number; min: number; max: number }> = { txt: { step: 4, min: 30, max: 220 }, stk: { step: 20, min: 80, max: 900 }, ovl: { step: 0.05, min: 0.1, max: 1 } };
export const stepSize = (k: Sized, v: number, dir: 1 | -1) => { const z = SIZES[k]; return Math.round(clamp(v + dir * z.step, z.min, z.max) * 1000) / 1000; };
/** Opacite utilisable (0..1) d'un champ facultatif : absent ou invalide = 1. */
export const opOf = (x: { op?: number }) => (typeof x.op === "number" && Number.isFinite(x.op) ? clamp(x.op, 0, 1) : 1);
/** Valeur a stocker : arrondie au centieme, `undefined` quand elle vaut 1 (champ retire). */
export const opVal = (v: number): number | undefined => { const r = Math.round(clamp(v, 0, 1) * 100) / 100; return r >= 1 ? undefined : r; };
