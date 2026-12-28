/* Lecture des ICONES DE SORTS dans la video (fonctions PURES, sans DOM, testees sous Node).
   Le recorder note les touches pressees ; il ne sait pas si le sort est parti. L'icone, elle, le sait : elle s'assombrit au lancer et reste sombre
   pendant toute la recharge. Rust (hud.rs) extrait pour chaque icone une signature 4 x 4 en gris ~20 fois par seconde autour des appuis ;
   ici on la lit :
   - ASSOMBRISSEMENT d'une icone prete (-20 % ou plus, meme motif en plus sombre) = un lancer a cet instant ;
   - icone deja sombre au moment de l'appui = sort en recharge (appui sans effet) ;
   - icone prete, rien ne bouge = on ne sait pas (mana, etourdissement, sort a charges…) : on retombe sur le calcul de recharge.
   Garde-fous : une touche n'est jugee que si son calibrage a l'air bon (les assombrissements correspondent aux appuis), les assombrissements
   simultanes de plusieurs icones (mort, etourdissement, silence) ne comptent jamais comme des lancers, et un decalage d'horloge de ~0,3 s
   entre les touches et la video est tolere. Les sorts a reactivation (Sylas E2…) ne sont pas lus ici : ils gardent leur logique de phases. */
import type { HudVerdict } from "./casts";
import { recastOf } from "./spells";

export const SIG = 16;
/** Touches lisibles a l'ecran. */
export const HUD_KEYS = ["Q", "W", "E", "R", "D", "F"] as const;
/** Fenetre de lecture autour d'un appui : [p - PRE, p + POST]. */
export const PRE = 0.9, POST = 1.9;

/** Fenetre de temps telle que Rust la renvoie : `data` en base64 = pour chaque touche de `k`, `n` signatures de 16 octets. */
export interface RawWin { t0: number; fps: number; n: number; k: string[]; data: string }
export interface Win { t0: number; fps: number; n: number; v: Record<string, Uint8Array> }

/** Calibrage : centre des icones (relatif a l'image, 0..1) et cote de la zone lue (relatif a la largeur de l'image). */
export interface HudCal { v: 1; pts: Partial<Record<(typeof HUD_KEYS)[number], { x: number; y: number }>>; size: number }

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/* ---------- calibrage ---------- */
/** Calibrage depuis les points cliques : le cote de la zone lue vaut la moitie de l'ecart entre deux icones voisines (centre de l'icone seulement). */
export function makeCal(pts: HudCal["pts"]): HudCal | null {
  const q = ["Q", "W", "E", "R"].map(k => pts[k as "Q"]);
  if (q.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  const gaps: number[] = [];
  for (let i = 1; i < 4; i++) gaps.push(Math.hypot(q[i]!.x - q[i - 1]!.x, (q[i]!.y - q[i - 1]!.y) * 0.5625));   // hauteur ramenee a la largeur (16/9)
  gaps.sort((a, b) => a - b);
  const gap = gaps[1];
  if (!(gap > 0.004)) return null;
  const clean: HudCal["pts"] = {};
  for (const k of HUD_KEYS) { const p = pts[k]; if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) clean[k] = { x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }; }
  return { v: 1, pts: clean, size: clamp(gap * 0.5, 0.006, 0.08) };
}
/** Identifiant du calibrage : change des qu'une position bouge (invalide les analyses deja faites). */
export const calHash = (c: HudCal) => `${c.v}:${c.size.toFixed(4)}:` + HUD_KEYS.map(k => c.pts[k] ? `${c.pts[k]!.x.toFixed(4)},${c.pts[k]!.y.toFixed(4)}` : "-").join("|");
export const calRegions = (c: HudCal) => HUD_KEYS.filter(k => c.pts[k]).map(k => ({ k, x: c.pts[k]!.x, y: c.pts[k]!.y }));

/* ---------- fenetres a lire ---------- */
/** Fenetres de video a lire : autour de chaque appui d'une touche calibree. Fenetres voisines fusionnees, tranches de 20 s au plus (avec 3 s de recouvrement). */
export function hudWindows(inputs: readonly { t: number; k: string }[], keys: readonly string[], dur: number): [number, number][] {
  const ks = new Set(keys), raw: [number, number][] = [];
  for (const e of inputs) if (ks.has(e.k) && Number.isFinite(e.t)) raw.push([Math.max(0, e.t - PRE), Math.min(dur, e.t + POST)]);
  raw.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const w of raw) { const l = merged[merged.length - 1]; if (l && w[0] <= l[1] + 0.3) l[1] = Math.max(l[1], w[1]); else if (w[1] > w[0]) merged.push([w[0], w[1]]); }
  const out: [number, number][] = [];
  for (const [a, b] of merged) {
    if (b - a <= 20) { out.push([a, b]); continue; }
    for (let s = a; s < b; s += 17) out.push([s, Math.min(b, s + 20)]);
  }
  return out;
}
export function decodeWins(raw: readonly RawWin[]): Win[] {
  return raw.filter(w => w && w.n > 0 && w.fps > 0).map(w => {
    const bin = atob(w.data), per = w.n * SIG, v: Record<string, Uint8Array> = {};
    w.k.forEach((k, i) => { const a = new Uint8Array(per); for (let j = 0; j < per; j++) a[j] = bin.charCodeAt(i * per + j) & 255; v[k] = a; });
    return { t0: w.t0, fps: w.fps, n: w.n, v };
  });
}

/* ---------- analyse ---------- */
export interface KeyStat { presses: number; ready: number; cast: number; cooldown: number; none: number; events: number; reliable: boolean; why?: string }
export interface HudAnalysis { verdict: (HudVerdict | undefined)[]; stats: Record<string, KeyStat> }

const READY = 0.8, DARK = 0.8, CD_MAX = 0.75, FLASH = 1.2, MIN_LEVEL = 20;
interface Ev { t: number }
const meanOf = (a: Uint8Array, i: number) => { let s = 0; for (let j = 0; j < SIG; j++) s += a[i * SIG + j]; return s / SIG; };
function corr(a: Float64Array, b: Float64Array): number {
  let ma = 0, mb = 0; for (let i = 0; i < SIG; i++) { ma += a[i]; mb += b[i]; } ma /= SIG; mb /= SIG;
  let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < SIG; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
  if (saa < 1 && sbb < 1) return 1;
  if (saa < 1 || sbb < 1) return 0;
  return sab / Math.sqrt(saa * sbb);
}
const avgVec = (a: Uint8Array, i0: number, i1: number) => { const v = new Float64Array(SIG), n = i1 - i0 + 1; for (let i = i0; i <= i1; i++) for (let j = 0; j < SIG; j++) v[j] += a[i * SIG + j] / n; return v; };
const percentile = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]; };
const median = (xs: number[]) => percentile(xs, 0.5);

/** Instants d'assombrissement d'une icone prete dans une fenetre (premiere image sombre). */
function darkenings(w: Win, key: string, ref: number): Ev[] {
  const a = w.v[key]; if (!a) return [];
  const out: Ev[] = [], m: number[] = []; for (let i = 0; i < w.n; i++) m.push(meanOf(a, i));
  let skip = -1;
  for (let i = 3; i + 2 < w.n; i++) {
    if (i <= skip) continue;
    const mb = (m[i - 3] + m[i - 2] + m[i - 1]) / 3, ma = (m[i] + m[i + 1] + m[i + 2]) / 3;
    if (!(mb >= READY * ref && mb <= FLASH * ref && mb >= MIN_LEVEL && ma <= DARK * mb && ma <= (DARK + 0.02) * ref)) continue;
    if (corr(avgVec(a, i - 3, i - 1), avgVec(a, i, i + 2)) < 0.6) continue;
    const mid = (mb + ma) / 2; let j = i; while (j < i + 3 && m[j] > mid) j++;   // premiere image du cote sombre
    out.push({ t: w.t0 + j / w.fps }); skip = j + 4;
  }
  return out;
}
/** Etat de l'icone juste avant l'instant `t` (mediane sur [t - 0,2 ; t - 0,08]). `amb` : l'icone redevient claire autour de l'appui (fin de recharge). */
function stateBefore(wins: Win[], key: string, t: number, ref: number): "ready" | "cooldown" | "unknown" | "amb" {
  const w = wins.find(x => x.v[key] && t - 0.35 >= x.t0 && t + 0.2 <= x.t0 + x.n / x.fps); if (!w) return "unknown";
  const a = w.v[key], at = (s: number) => Math.round((s - w.t0) * w.fps), xs: number[] = [];
  for (let i = Math.max(0, at(t - 0.2)); i <= Math.min(w.n - 1, at(t - 0.08)); i++) xs.push(meanOf(a, i));
  if (!xs.length) return "unknown";
  const med = median(xs);
  let after = 0; for (let i = Math.max(0, at(t - 0.08)); i <= Math.min(w.n - 1, at(t + 0.15)); i++) after = Math.max(after, meanOf(a, i));
  if (med <= CD_MAX * ref) return after >= READY * ref ? "amb" : "cooldown";
  return med >= READY * ref ? "ready" : "unknown";
}

/** Lit les icones : un verdict par appui (indices de `inputs`), et la fiabilite de chaque touche. Les touches non fiables n'ont AUCUN verdict. */
export function analyzeHud(wins: readonly Win[], inputs: readonly { t: number; k: string; x?: number }[], opts: { champ?: string } = {}): HudAnalysis {
  const verdict: (HudVerdict | undefined)[] = inputs.map(() => undefined), stats: Record<string, KeyStat> = {};
  const keys = HUD_KEYS.filter(k => wins.some(w => w.v[k]));
  // 1. niveau « pret » de chaque icone (percentile 85 : l'icone est claire la plupart du temps hors recharge) et assombrissements
  const ref: Record<string, number> = {}, evs: Record<string, Ev[]> = {};
  for (const k of keys) {
    const ms: number[] = []; for (const w of wins) if (w.v[k]) for (let i = 0; i < w.n; i++) ms.push(meanOf(w.v[k], i));
    ref[k] = percentile(ms, 0.85);
    const raw = wins.flatMap(w => darkenings(w, k, ref[k])).sort((a, b) => a.t - b.t), uniq: Ev[] = [];
    for (const e of raw) if (!uniq.length || e.t - uniq[uniq.length - 1].t > 0.12) uniq.push(e);   // fenetres qui se recouvrent : meme evenement
    evs[k] = uniq;
  }
  // 2. assombrissements simultanes d'au moins 3 icones : mort, etourdissement, silence… jamais un lancer
  for (const k of keys) evs[k] = evs[k].filter(e => keys.filter(o => evs[o].some(x => Math.abs(x.t - e.t) <= 0.15)).length < 3);
  // 3. appui par appui
  for (const k of keys) {
    const idx = inputs.map((e, i) => i).filter(i => inputs[i].k === k && Number.isFinite(inputs[i].t)).sort((a, b) => inputs[a].t - inputs[b].t);
    const st: KeyStat = { presses: idx.length, ready: 0, cast: 0, cooldown: 0, none: 0, events: evs[k].length, reliable: false };
    stats[k] = st;
    const rc = "QWER".includes(k) && opts.champ ? recastOf(opts.champ, k) : undefined;
    if (rc) { st.why = "sort à réactivation : lu avec la logique de phases"; continue; }
    if (ref[k] < MIN_LEVEL) { st.why = "zone trop sombre : calibrage à refaire"; continue; }
    // chaque assombrissement designe un appui : le dernier appui qui le precede (<= 0,05 s apres), sinon le premier qui le suit de peu (decalage d'horloge)
    const claimed = new Map<number, number>(), taken = new Set<number>();
    for (const e of evs[k]) {
      let pick = -1;
      for (const i of idx) { const d = e.t - inputs[i].t; if (d >= -0.05 && d <= 1.6 && !taken.has(i)) pick = i; }
      if (pick < 0) for (const i of idx) { const d = inputs[i].t - e.t; if (d > 0.05 && d <= 0.3 && !taken.has(i)) { pick = i; break; } }
      if (pick >= 0) { claimed.set(pick, e.t); taken.add(pick); }
    }
    const states = new Map<number, ReturnType<typeof stateBefore>>();
    for (const i of idx) { if (claimed.has(i)) continue; states.set(i, stateBefore(wins as Win[], k, inputs[i].t, ref[k])); }
    const nReady = idx.filter(i => claimed.has(i) || states.get(i) === "ready").length, nCast = claimed.size;
    st.ready = nReady; st.cast = nCast;
    if (nReady < 4 || nCast < 3) { st.why = `trop peu de lancers lus (${nCast} sur ${nReady} appuis sur une icône prête)`; continue; }
    if (nCast / nReady < 0.25) { st.why = "les icônes ne réagissent presque jamais aux appuis : calibrage à refaire"; continue; }
    if (evs[k].length > 3 * idx.length + 3) { st.why = "l'icône change sans arrêt : calibrage à refaire"; continue; }
    st.reliable = true;
    for (const i of idx) {
      const c = claimed.get(i);
      if (c !== undefined) { verdict[i] = { kind: "cast", at: Math.abs(c - inputs[i].t) > 0.08 ? c : undefined }; continue; }
      const s = states.get(i);
      if (s === "cooldown") { verdict[i] = { kind: "cooldown", why: "sort en recharge (icône sombre à l'écran)" }; st.cooldown++; }
      else if (s === "ready") { verdict[i] = { kind: "none" }; st.none++; }
    }
  }
  return { verdict, stats };
}

/* ---------- memoire (localStorage) ---------- */
/** Verdicts utiles seulement (pas les « none » : ils ne changent rien en mode equilibre) en tableau compact [indice, code, instant?]. */
export function packVerdicts(v: readonly (HudVerdict | undefined)[]): [number, number, number?][] {
  const out: [number, number, number?][] = [];
  v.forEach((x, i) => { if (!x) return; const c = x.kind === "cast" ? 1 : x.kind === "cooldown" ? 2 : 3; out.push(x.at !== undefined ? [i, c, +x.at.toFixed(3)] : [i, c]); });
  return out;
}
export function unpackVerdicts(p: readonly (readonly [number, number, number?])[] | undefined, n: number): (HudVerdict | undefined)[] {
  const out: (HudVerdict | undefined)[] = new Array(n).fill(undefined);
  for (const e of p ?? []) {
    if (!Array.isArray(e) || !Number.isInteger(e[0]) || e[0] < 0 || e[0] >= n) continue;
    out[e[0]] = e[1] === 1 ? { kind: "cast", at: Number.isFinite(e[2]) ? e[2] : undefined } : e[1] === 2 ? { kind: "cooldown", why: "sort en recharge (icône sombre à l'écran)" } : e[1] === 3 ? { kind: "none" } : undefined;
  }
  return out;
}
