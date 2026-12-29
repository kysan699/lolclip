/* Lecture AUTOMATIQUE des sorts a l'ecran (voir hud.rs) : fusion avec les touches enregistrees (fonctions PURES, testees sous Node),
   memoire par video et lancement de l'analyse.
   Dans les zones lues, l'ecran fait foi pour Q W E R D F : une recharge qui apparait = un lancer ; un appui sans recharge = sans effet.
   Les touches servent a horodater, a confirmer une reactivation (E2) et restent seules juges hors des zones lues ou si l'icone est illisible. */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { HudVerdict } from "./casts";
import { jobEnd, jobStart, jobUpdate } from "./jobs";
import { recastOf } from "./spells";

export type Span = [number, number];
/** `ko` : touche d'origine d'un appui reinterprete (les retouches enregistrees gardent le meme identifiant). */
export interface InputLike { t: number; k: string; x?: number; ko?: string }
export interface ScreenCast { t: number; k: string; v: number; art: number | null }
export interface ScreenArt { k: string; id: number; size: number; rgb: string }
export interface ScreenEvent { kind: string; video_time: number; game_time: number; mine: boolean; detail: string | null }
export interface ScreenRead { scale: number; casts: ScreenCast[]; arts: ScreenArt[]; events: ScreenEvent[]; seen: string[] }
/** Une icone relevee dans la video : `url` (PNG) pour l'affichage, `sig` pour reconnaitre la meme d'une analyse a l'autre. */
export interface Art { k: string; url: string; sig: number[] }
/** Tout ce qui a ete lu dans une video : zones analysees, lancers (`art` = indice dans `arts`), evenements du score, icones lisibles. */
export interface ScreenData { ver: 3; dur?: number; spans: Span[]; casts: ScreenCast[]; arts: Art[]; events: ScreenEvent[]; seen: string[] }
export const emptyData = (): ScreenData => ({ ver: 3, spans: [], casts: [], arts: [], events: [], seen: [] });

const KEYS = ["Q", "W", "E", "R", "D", "F"];
/** Marges lues autour de chaque zone : l'etat des icones (prete / en recharge) doit etre connu au debut, et un appui fait
 *  juste avant la fin doit encore voir sa recharge apparaitre. */
export const LEAD = 2, TAIL = 1.5;

/* ---------- zones ---------- */
export function joinSpans(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const [a, b] of spans.filter(s => Number.isFinite(s[0]) && s[1] > s[0]).slice().sort((x, y) => x[0] - y[0])) {
    const l = out[out.length - 1];
    if (l && a <= l[1] + 0.5) l[1] = Math.max(l[1], b); else out.push([a, b]);
  }
  return out;
}
/** Parties de `want` qui ne sont pas encore dans `have` (morceaux d'au moins 0,5 s). */
export function missing(want: readonly Span[], have: readonly Span[]): Span[] {
  const out: Span[] = [], done = joinSpans(have);
  for (const [a0, b] of joinSpans(want)) {
    let a = a0;
    for (const [x, y] of done) {
      if (y <= a || x >= b) continue;
      if (x - a >= 0.5) out.push([a, x]);
      a = Math.max(a, y);
    }
    if (b - a >= 0.5) out.push([a, b]);
  }
  return out;
}
export const covered = (spans: readonly Span[], t: number) => spans.some(([a, b]) => t >= a - 0.05 && t <= b + 0.05);

/* ---------- ajout d'un resultat ---------- */
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
/** Signature d'une icone RGB (8 x 8 gris, centre sans le cout en mana ni la touche). */
export function artSig(rgb: Uint8Array, size: number): number[] {
  const v: number[] = [], x0 = Math.floor(size / 10), x1 = Math.floor((size * 9) / 10), y0 = Math.floor(size / 5), y1 = Math.floor((size * 4) / 5);
  for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
    let s = 0, n = 0;
    for (let y = y0 + Math.floor((j * (y1 - y0)) / 8); y < y0 + Math.max(1, Math.floor(((j + 1) * (y1 - y0)) / 8)) && y < size; y++)
      for (let x = x0 + Math.floor((i * (x1 - x0)) / 8); x < x0 + Math.max(1, Math.floor(((i + 1) * (x1 - x0)) / 8)) && x < size; x++) { const p = (y * size + x) * 3; s += (rgb[p] + rgb[p + 1] + rgb[p + 2]) / 3; n++; }
    v.push(n ? s / n : 0);
  }
  const m = v.reduce((a, b) => a + b, 0) / v.length, c = v.map(x => x - m), norm = Math.hypot(...c);
  return c.map(x => (norm > 1e-3 ? Math.round((x / norm) * 1000) / 1000 : 0));
}
/** Ajoute le resultat d'une analyse : `keep` = zones demandees (la marge de lecture avant chacune n'est pas gardee). */
export function addRead(d: ScreenData, r: ScreenRead, keep: readonly Span[], toArt: (a: ScreenArt) => Art): ScreenData {
  const arts = d.arts.slice(), map = new Map<string, number>();
  for (const a of r.arts) {
    const n = toArt(a);
    let i = arts.findIndex(x => x.k === n.k && dot(x.sig, n.sig) >= 0.7);
    if (i < 0 && arts.length < 48) i = arts.push(n) - 1;
    if (i >= 0) map.set(`${a.k}:${a.id}`, i);
  }
  const casts = d.casts.slice(), wide = keep.map(([a, b]) => [a, b + TAIL] as Span);
  for (const c of r.casts) {
    if (!covered(wide, c.t) || casts.some(x => x.k === c.k && Math.abs(x.t - c.t) < 0.3)) continue;
    casts.push({ t: c.t, k: c.k, v: c.v, art: c.art === null || c.art === undefined ? null : map.get(`${c.k}:${c.art}`) ?? null });
  }
  const events = d.events.slice();
  for (const e of r.events) if (covered(wide, e.video_time) && !events.some(x => x.kind === e.kind && Math.abs(x.video_time - e.video_time) < 1)) events.push(e);
  return {
    ver: 3, dur: d.dur, spans: joinSpans([...d.spans, ...keep]), arts,
    casts: casts.sort((a, b) => a.t - b.t), events: events.sort((a, b) => a.video_time - b.video_time),
    seen: KEYS.filter(k => d.seen.includes(k) || r.seen.includes(k)),
  };
}

/* ---------- parties d'avant la lecture par position ---------- */
/** Libelles d'un clavier AZERTY pour les noms logiques (parties sans `keys`, reinterpretees). */
export const AZERTY_LABELS: Record<string, string> = { Q: "A", W: "Z" };
/** Avant la lecture par position, sur un clavier AZERTY : « A » enregistre = 1er sort (position Q), « W » et « Q » = d'autres touches.
 *  Retourne `inputs` tel quel si la partie ne ressemble pas a ce cas. */
export function fixLegacy(inputs: readonly InputLike[], azerty: boolean, hasKeys: boolean): { inputs: readonly InputLike[]; fixed: boolean } {
  if (hasKeys || !azerty) return { inputs, fixed: false };
  const count = (k: string) => inputs.reduce((n, e) => n + (e.k === k ? 1 : 0), 0), a = count("A");
  if (a < 5 || count("Q") > a * 0.05) return { inputs, fixed: false };
  return { inputs: inputs.flatMap(e => (e.k === "A" ? [{ ...e, k: "Q", ko: "A" }] : e.k === "Q" || e.k === "W" ? [] : [e])), fixed: true };
}

/* ---------- fusion ---------- */
/** Ce que l'ecran ajoute a une action : phase (1 = reactivation), `art` = icone relevee en jeu quand ce n'est pas celle de base,
 *  `seen` = icone relevee en jeu (secours si l'icone officielle est indisponible), `est` = instant deduit (le jeu impose ce lancer). */
export interface Shown { ph: number; art?: string; seen?: string; est?: boolean }
export interface Merge { inputs: InputLike[]; hud: (HudVerdict | undefined)[]; extra: (Shown | undefined)[] }

/** Icone de base d'un emplacement : la plus frequente parmi les premiers lancers de chaque serie (pas les reactivations qui les suivent). */
function baseArt(casts: readonly ScreenCast[], win: number): number | null {
  const starts = casts.filter((c, i) => c.art !== null && (i === 0 || c.t - casts[i - 1].t > win)).map(c => c.art as number);
  const count = (a: number) => starts.filter(x => x === a).length;
  return starts.length ? starts.reduce((best, a) => (count(a) > count(best) ? a : best), starts[0]) : casts.find(c => c.art !== null)?.art ?? null;
}

/** Fusionne les touches et la lecture a l'ecran. `hud` et `extra` sont alignes sur `inputs` (les lancers sans appui sont ajoutes a la fin). */
export function mergeScreen(inputs: readonly InputLike[], d: ScreenData, champ: string): Merge {
  const out: InputLike[] = inputs.slice(), hud: (HudVerdict | undefined)[] = new Array(inputs.length), extra: (Shown | undefined)[] = new Array(inputs.length);
  for (const k of KEYS) {
    if (!d.seen.includes(k)) continue;   // jamais de chiffres lus (sort sans recharge...) : les touches decident
    const casts = d.casts.filter(c => c.k === k).sort((a, b) => a.t - b.t), rc = "QWER".includes(k) ? recastOf(champ, k) : undefined, win = rc?.win ?? 8;
    const presses = inputs.map((e, i) => ({ t: e.t, i, k: e.k })).filter(x => x.k === k && Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
    const base = baseArt(casts, win), used = new Set<number>();
    /** Appui libre le plus proche du delai attendu `want` entre l'appui et l'apparition de la recharge. */
    const near = (t: number, want: number, lo: number, hi: number, list = presses) => {
      let best: (typeof presses)[number] | null = null;
      for (const p of list) { const dt = t - p.t; if (!used.has(p.i) && dt >= lo && dt <= hi && (!best || Math.abs(dt - want) < Math.abs(t - best.t - want))) best = p; }
      return best;
    };
    /** Place un lancer sur son appui, ou l'ajoute a l'instant `t` s'il n'y en a pas. Retourne l'instant retenu. */
    const put = (p: { t: number; i: number } | null, t: number, s: Shown): number => {
      const at = Math.max(0, t), v: HudVerdict = { kind: "cast", at, ph: s.ph };
      if (p) { used.add(p.i); hud[p.i] = v; extra[p.i] = s; } else { out.push({ t: at, k, x: 0 }); hud.push(v); extra.push(s); }
      return at;
    };
    let ready = -Infinity, first = -Infinity;   // fin de la recharge precedente, dernier lancer de phase 0
    for (const c of casts) {
      const other = c.art !== null && base !== null && c.art !== base;
      const seen = c.art !== null ? d.arts[c.art]?.url : undefined, art = other && (rc || k === "R") ? seen : undefined;
      if (rc && other) {   // reactivation... ou fin de la fenetre : la recharge apparait alors toute seule
        const had = first >= c.t - win - 0.6;
        // sans aucune touche (video importee), seul le delai depuis le 1er lancer permet de conclure
        const expiry = !near(c.t, 0.1, -0.5, 1.2) && (had ? c.t - first >= win - 0.35 : presses.length > 0);
        if (expiry) {
          if (!had) { const t0 = c.t - win, p = near(t0, 0, -0.6, 0.6); if (p || !presses.length) first = put(p, p ? p.t + 0.1 : t0, { ph: 0, est: !p }); }
        } else {
          let second = near(c.t, 0.1, -0.5, 1.2);
          if (!had) {   // le 1er lancer n'a pas ete lu (verrou de 0,1 s) : le 1er appui libre de la fenetre est le sien
            const lo = Math.max(c.t - win - 0.6, ready - 0.3), cand = presses.filter(p => !used.has(p.i) && p.t >= lo && p.t <= c.t + 0.5);
            if (cand.length >= 2) { first = put(cand[0], cand[0].t + 0.1, { ph: 0 }); second = near(c.t, 0.1, -0.5, 1.2, cand.slice(1)) ?? cand[1]; }
            else { second = cand[0] ?? second; first = put(null, (second?.t ?? c.t - 0.1) - 0.35, { ph: 0, est: true }); }
          }
          put(second, second ? Math.max(second.t, c.t - 0.07) : c.t - 0.07, { ph: 1, art, seen });
        }
      } else {
        const p = near(c.t, 0.25, -0.5, 1.2);
        first = put(p, c.t - 0.07, { ph: 0, art, seen });
      }
      ready = c.t + c.v;
    }
    // appui sans aucune recharge dans la seconde qui suit, en zone lue : sans effet
    for (const p of presses) if (!used.has(p.i) && covered(d.spans, p.t) && covered(d.spans, p.t + 0.9)) hud[p.i] = { kind: "cooldown", why: "aucun lancer à l'écran" };
  }
  return { inputs: out, hud, extra };
}

/* ---------- memoire ---------- */
export function loadData(id: string): ScreenData | null {
  try {
    const d = JSON.parse(localStorage.getItem(`vscr:${id}`) ?? "null") as ScreenData | null;
    return d?.ver === 3 && Array.isArray(d.spans) && Array.isArray(d.casts) && Array.isArray(d.arts) && Array.isArray(d.events) && Array.isArray(d.seen) ? d : null;
  } catch { return null; }
}
export function saveData(id: string, d: ScreenData) { try { localStorage.setItem(`vscr:${id}`, JSON.stringify(d)); } catch { /* stockage plein : la lecture sera refaite */ } }
export function forgetData(id: string) { try { localStorage.removeItem(`vscr:${id}`); localStorage.removeItem(`vhud:${id}`); } catch { /* idem */ } }

/* ---------- analyse ---------- */
/** Icone RGB (base64) -> image PNG affichable (navigateur). */
export function artFrom(a: ScreenArt): Art {
  const raw = atob(a.rgb), rgb = Uint8Array.from(raw, c => c.charCodeAt(0));
  const c = document.createElement("canvas"); c.width = c.height = a.size;
  const x = c.getContext("2d"), img = x?.createImageData(a.size, a.size);
  if (x && img) { for (let i = 0; i < a.size * a.size; i++) img.data.set([rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], 255], i * 4); x.putImageData(img, 0, 0); }
  return { k: a.k, url: c.toDataURL("image/png"), sig: artSig(rgb, a.size) };
}

export const scan = { running: false, id: "", pct: 0 };
export function cancelScan() { if (scan.running) void invoke("hud_cancel").catch(() => { /* rien a annuler */ }); }

/** Analyse les zones de `want` pas encore lues et retourne la memoire mise a jour (deja complete : retournee telle quelle). */
export async function readScreen(id: string, video: string, want: readonly Span[], data: ScreenData, onChange: () => void = () => {}): Promise<ScreenData> {
  const keep = missing(want, data.spans);
  if (!keep.length) return data;
  if (scan.running) throw new Error("Une analyse est déjà en cours.");
  const job = `ecran:${id}`, spans = joinSpans(keep.map(([a, b]) => [Math.max(0, a - LEAD), b + TAIL] as Span));
  Object.assign(scan, { running: true, id, pct: 0 });
  jobStart(job, "Lecture des sorts à l'écran", cancelScan); onChange();
  let un: UnlistenFn | null = null;
  try {
    un = await listen<{ done: number; total: number }>("hud-progress", e => {
      scan.pct = e.payload.total ? Math.round((100 * e.payload.done) / e.payload.total) : 0;
      jobUpdate(job, { pct: scan.pct / 100, text: `${Math.round(e.payload.done)} s / ${Math.round(e.payload.total)} s lues` }); onChange();
    });
    const r = await invoke<ScreenRead>("hud_read", { video, spans });
    const next = addRead(data, r, keep, artFrom);
    saveData(id, next);
    return next;
  } finally {
    un?.(); scan.running = false; jobEnd(job); onChange();
  }
}
