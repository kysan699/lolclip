/* Presets de montage : une « recette » (format, decoupe, rythme, camera, effets, transitions, overlay, titre) appliquee en un clic.
   Module PUR (aucun DOM, aucun acces au disque hors `loadPresets` / `savePresets`) : `applyMontage` prend l'etat du montage et renvoie le nouvel etat,
   testable sous Node. Ce qui est cree par un preset porte l'etiquette `tag = "mont"` : l'appliquer de nouveau (ou en choisir un autre)
   remplace ses propres effets / titres, sans jamais toucher a ce que l'utilisateur a pose lui-meme. */
import { autoRoll, bestEvent, mergeSpans, momentScore, spanOf, type EvLike, type Span } from "./clipplan";
import { canTransition, clampTrd, TR_MAX } from "./transition";
import { clampSp, clampZf, type Sp, type Zf } from "./focus";
import { CAMERA, FXD } from "./effects";

/* ---------- types ---------- */
export type Target = "kill" | "multikill" | "death" | "assist" | "objective";
/** Reperes mesures dans la video ou la musique (voir Signals) : choc le plus fort pres d'un moment, pic du son, temps de la musique, changement de plan, sort Flash. */
export type Cue = "impact" | "peak_audio" | "beat" | "scene_cut" | "flash";
export type FxTarget = Target | Cue | "start" | "end" | "whole";
export const TARGETS: [Target, string][] = [["kill", "Kills"], ["multikill", "Multikills"], ["death", "Morts"], ["assist", "Assists"], ["objective", "Objectifs"]];
export const FX_TARGETS: [FxTarget, string][] = [["kill", "chaque kill"], ["multikill", "chaque multikill"], ["death", "chaque mort"], ["assist", "chaque assist"], ["objective", "chaque objectif"],
  ["impact", "chaque impact"], ["peak_audio", "chaque pic du son"], ["beat", "le rythme de la musique"], ["scene_cut", "chaque changement de plan"], ["flash", "chaque Flash (sort)"],
  ["start", "au début"], ["end", "à la fin"], ["whole", "sur toute la vidéo"]];
/** Vrai si l'effet se pose sur des moments (et non au debut, a la fin ou sur toute la video). */
export const isAnchor = (on: FxTarget) => on !== "start" && on !== "end" && on !== "whole";
export const isCue = (on: FxTarget): on is Cue => on === "impact" || on === "peak_audio" || on === "beat" || on === "scene_cut" || on === "flash";
/** Ce qui remplace un repere introuvable, dans l'ordre. Desactive si la regle dit « Ignorer l'effet ». */
const INSTEAD: Partial<Record<Cue, Cue[]>> = { beat: ["peak_audio", "impact"], peak_audio: ["impact"], scene_cut: [] };
/** Delai par defaut (s) des reperes frequents. */
const CUE_GAP: Partial<Record<FxTarget, number>> = { beat: 2, peak_audio: 1.5, scene_cut: 1 };
/** Regle d'ancrage : l'effet `kind` est pose sur chaque moment `on` (l'« anchorEvent »). Les champs facultatifs absents gardent le comportement d'origine. */
export interface FxRule {
  kind: string; on: FxTarget; /** Intensite (bornes dans effects.ts). */ a?: number; /** Second reglage de l'effet (contraste du noir et blanc). */ b?: number; len?: number;
  /** Debut de l'effet par rapport au moment (ms, negatif = avant). Absent : calage habituel de l'effet autour de l'impact. */ offsetMs?: number;
  /** Delai minimal entre deux poses de cette regle (ms). Jamais moins de 500. */ cooldownMs?: number;
  /** 0 a 10. Deux regles posent le MEME effet au meme endroit : seule la plus prioritaire le garde. Absent = 5. */ priority?: number;
  /** Aucun moment dans le montage. skip : rien n'est pose ; start : l'effet est pose au debut. */ fallbackPolicy?: "skip" | "start";
}
export const RULE_BOUNDS = { offsetMs: [-10_000, 10_000], cooldownMs: [0, 120_000], priority: [0, 10], len: [0.3, 30] } as const;
export interface MontagePreset {
  v: 1; id: string; name: string; ico: string; desc: string;
  format: { on: boolean; aspect: string; layout: "center" | "blur" | "split" };
  cut: { on: boolean; kinds: Target[]; auto: boolean; pre: number; post: number; gap: number; target: number; scope: "video" | "range" };
  speed: { on: boolean; kinds: Target[]; mode: "slow" | "ramp"; factor: number };
  zoom: { on: boolean; kinds: Target[]; z1: number };
  spot: { on: boolean; kinds: Target[] };
  fx: FxRule[];
  trans: { on: boolean; kind: string; dur: number };
  actions: { on: boolean; visible: boolean; scale: number };
  title: { on: boolean; text: string; dur: number };
  export: boolean;
  /** Cadrage memorise (zones de capture, mise en page) : applique tel quel si le format correspond. */
  frame?: PFrame;
  /** Style de l'overlay d'actions (position, orientation, espacement...). La taille reste dans `actions.scale`. */
  overlay?: POverlay;
  /** Musique de fond ajoutee au montage (en boucle jusqu'a la fin, attenuee quand le jeu fait du bruit). */
  music?: PMusic;
  /** Type de montage choisi a la creation (voir TYPES) et nom genere automatiquement tant que `autoName` est vrai. */
  type?: string; autoName?: boolean;
  /** Automatisation : plan B, rendu couleur, volume, sous-titres (voir AutoRecipe). */
  auto?: AutoRecipe;
  /** Favori : renseigne par presetstore.ts a la lecture, jamais enregistre dans le preset. */
  isFavorite?: boolean;
}

/** Rendu couleur du montage (reproduit a l'identique par l'apercu et par ffmpeg). */
export type Look = "none" | "vif" | "cinema" | "chaud" | "froid" | "nb";
export const LOOKS: [Look, string][] = [["none", "Aucun"], ["vif", "Vif"], ["cinema", "Cinéma"], ["chaud", "Chaud"], ["froid", "Froid"], ["nb", "Noir et blanc"]];
/** Que faire si aucun moment fort n'est trouve. auto : garde une video courte, s'arrete sur une longue partie. */
export type Fallback = "auto" | "whole" | "silence" | "stop";
export const FALLBACKS: [Fallback, string][] = [["auto", "Automatique"], ["whole", "Garder la vidéo"], ["silence", "Couper les silences"], ["stop", "Ne rien monter"]];
/** Suite de la recette, facultative : un preset d'une version precedente n'en a pas et garde exactement son comportement. */
export interface AutoRecipe {
  fallback: Fallback; /** Seuil (dB) et duree minimale (s) d'un silence. */ silence: { db: number; min: number };
  look: Look; /** Volume vise (LUFS) ; 0 = volume du jeu tel quel. */ loud: number;
  /** Sous-titres automatiques : le nom de chaque moment (« Double kill »). */ captions: boolean;
  /** Pilote : adapte seul marges, rythme, effets, son et cadrage a chaque video (autoassemble.ts). Absent = recette suivie a la lettre. */ pilot?: boolean;
}
export const defaultAuto = (): AutoRecipe => ({ fallback: "auto", silence: { db: -35, min: 0.8 }, look: "none", loud: 0, captions: false });
/** Au-dela de 10 minutes, une video est une partie entiere et non un clip. */
export const isLong = (duration: number) => duration > 600;

export interface PBox { x: number; y: number; w: number; h: number }
export interface PFrame { layout: "center" | "blur" | "split"; asp: string; A: PBox; B: PBox; pipTop: boolean; pipRatio: number; rects?: { gameplay: PBox; background: PBox }; bgCrop?: PBox; blurSigma?: number }
export interface POverlay { x: number; y: number; orient: "h" | "v"; gap: number; opacity: number; dur: number; hist: number; rc: boolean; letters: "me" | "qwerty"; cats: Record<string, boolean> }
export interface PMusic { path: string; name: string; dur: number; vol: number }

/** Elements de travail : memes champs que ceux de l'editeur (structurellement compatibles). */
export interface WSeg { s: number; e: number; speed: number; zoom: number; anim: boolean; tr: string; trd: number; zf?: Zf; sp?: Sp; off?: boolean }
export interface WFx { kind: string; s: number; e: number; a: number; b?: number; off?: boolean; tag?: string }
export interface WTxt { t: string; x: number; y: number; s: number; e: number; size: number; color: string; off?: boolean; tag?: string }
export interface WCap { s: number; e: number; t: string; off?: boolean; tag?: string }
export interface MState { segs: WSeg[]; fxs: WFx[]; txts: WTxt[]; aspect: string; layout: string; kb: { on: boolean; scale: number };
  /** Sous-titres, rendu couleur et volume : absents = l'appelant ne les gere pas, le preset ne les touche pas. */ caps?: WCap[]; look?: Look; loud?: number }
export interface MEvent extends EvLike { kind: string; video_time: number; mine?: boolean; detail?: string | null }
export interface FxDefLite { len: number; a: number; lo: number; hi: number }
/** Mesures faites dans la video (temps de la video) et dans la musique (`beats` : temps du montage). Un champ absent = non mesure : un repere de remplacement est utilise. */
export interface Signals { peaks?: number[]; scenes?: number[]; beats?: number[]; flashes?: number[]; black?: [number, number][]; freeze?: [number, number][]; env?: [number, number[]][] }
export interface MEnv {
  events: MEvent[]; duration: number; champion: string; maxTotal: number; maxSegs: number;
  /** Libelle lisible d'un moment (« Triple kill »). */ labelOf: (e: MEvent) => string;
  /** Reglages par defaut d'un effet (null = effet inconnu : la regle est ignoree). */ fxDef: (kind: string) => FxDefLite | null;
  /** Transitions connues (null = toutes acceptees). */ transOk?: (kind: string) => boolean;
  /** Passages sonores (la video sans ses silences), si le preset demande de couper les silences et qu'ils ont ete cherches. */ sound?: [number, number][]; /** Remarque affichee quand `sound` sert de plan B. */ soundNote?: string;
  signals?: Signals; /** Retouche les passages choisis (coupes au calme, plans vides). */ refine?: (spans: [number, number][]) => [number, number][];
  /** Derniere retouche des sequences avant la pose des effets (coupes calees sur la musique). */ tune?: (segs: WSeg[]) => void;
}
export interface MResult { state: MState; notes: string[]; stats: { moments: number; segs: number; total: number; fx: number }; export: boolean; /** Effets poses par regle, et effets retires pour eviter un empilement. */ placed?: { kind: string; on: FxTarget; n: number }[]; crowded?: number }

export const TAG = "mont";
const ASPECTS = ["9:16", "16:9", "1:1", "4:5"], LAYOUTS = ["center", "blur", "split"];
const MIX = ["fade", "hblur", "fadewhite", "slideleft"];
export const TR_MIXED = "mix";
const num = (x: unknown, d: number, lo: number, hi: number) => (typeof x === "number" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d);
const str = (x: unknown, d: string, max: number) => (typeof x === "string" ? x.slice(0, max) : d);
const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d);
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" ? (x as Record<string, unknown>) : null);
const box = (x: unknown): PBox | null => {
  const b = obj(x); if (!b || ![b.x, b.y, b.w, b.h].every(v => typeof v === "number" && Number.isFinite(v))) return null;
  return (b.w as number) > 0 && (b.h as number) > 0 ? { x: num(b.x, 0, -8, 8), y: num(b.y, 0, -8, 8), w: num(b.w, 1, 0.001, 8), h: num(b.h, 1, 0.001, 8) } : null;
};
function frameOf(x: unknown): PFrame | null {
  const f = obj(x); if (!f) return null;
  const A = box(f.A), B = box(f.B); if (!A || !B || !LAYOUTS.includes(f.layout as string) || !ASPECTS.includes(f.asp as string)) return null;
  const r = obj(f.rects), g = box(r?.gameplay), bg = box(r?.background), crop = box(f.bgCrop);
  return {
    layout: f.layout as PFrame["layout"], asp: f.asp as string, A, B, pipTop: bool(f.pipTop, true), pipRatio: num(f.pipRatio, 0.35, 0.1, 0.6),
    ...(g && bg ? { rects: { gameplay: g, background: bg } } : {}), ...(crop ? { bgCrop: crop } : {}),
    ...(typeof f.blurSigma === "number" && Number.isFinite(f.blurSigma) ? { blurSigma: num(f.blurSigma, 5, 0, 60) } : {}),
  };
}
function overlayOf(x: unknown): POverlay | null {
  const o = obj(x); if (!o) return null;
  const cats: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(obj(o.cats) ?? {}).slice(0, 8)) if (/^[a-z]{2,8}$/.test(k) && typeof v === "boolean") cats[k] = v;
  return { x: num(o.x, 0.5, 0, 1), y: num(o.y, 0.86, 0, 1), orient: o.orient === "v" ? "v" : "h", gap: num(o.gap, 30, 0, 120), opacity: num(o.opacity, 1, 0.1, 1),
    dur: num(o.dur, 4, 0.3, 20), hist: Math.round(num(o.hist, 5, 1, 8)), rc: bool(o.rc, false), letters: o.letters === "qwerty" ? "qwerty" : "me", cats };
}
function musicOf(x: unknown): PMusic | null {
  const m = obj(x); if (!m || typeof m.path !== "string" || !m.path || m.path.length > 500) return null;
  return { path: m.path, name: str(m.name, "Musique", 120), dur: num(m.dur, 0, 0, 36000), vol: num(m.vol, 0.5, 0, 2) };
}
function autoOf(x: unknown): AutoRecipe | null {
  const a = obj(x); if (!a) return null; const s = obj(a.silence), d = defaultAuto();
  return { fallback: FALLBACKS.some(f => f[0] === a.fallback) ? (a.fallback as Fallback) : d.fallback, silence: { db: num(s?.db, d.silence.db, -80, -10), min: num(s?.min, d.silence.min, 0.2, 10) },
    look: LOOKS.some(l => l[0] === a.look) ? (a.look as Look) : d.look, loud: typeof a.loud === "number" && a.loud < 0 ? num(a.loud, -14, -30, -8) : 0, captions: bool(a.captions, false), ...(a.pilot === true ? { pilot: true } : {}) };
}
const kinds = (x: unknown, d: Target[]): Target[] => (Array.isArray(x) ? TARGETS.map(t => t[0]).filter(k => x.includes(k)) : d);

/* ---------- preset : creation, validation ---------- */
export function blankPreset(name = "Mon preset"): MontagePreset {
  return {
    v: 1, id: "u:" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name, ico: "⚡", desc: "",
    format: { on: true, aspect: "9:16", layout: "blur" },
    cut: { on: true, kinds: ["kill", "multikill"], auto: true, pre: 6, post: 3, gap: 2, target: 45, scope: "video" },
    speed: { on: false, kinds: ["multikill"], mode: "slow", factor: 0.5 },
    zoom: { on: false, kinds: [], z1: 1.25 }, spot: { on: false, kinds: [] },
    fx: [], trans: { on: true, kind: "fade", dur: 0.4 },
    actions: { on: false, visible: true, scale: 100 }, title: { on: false, text: "{champion} · {moment}", dur: 3 }, export: false,
  };
}
/** Valide / assainit un preset lu du disque ou colle par l'utilisateur : toute valeur est ramenee dans ses bornes. Null si inexploitable. */
export function sanitizePreset(raw: unknown): MontagePreset | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, Record<string, unknown> & unknown>, b = blankPreset(), o = (k: string) => (r[k] && typeof r[k] === "object" ? (r[k] as Record<string, unknown>) : {});
  const name = str((raw as { name?: unknown }).name, "", 60).trim(); if (!name) return null;
  const fo = o("format"), co = o("cut"), so = o("speed"), zo = o("zoom"), po = o("spot"), to = o("trans"), ao = o("actions"), io = o("title");
  const fx: FxRule[] = (Array.isArray((raw as { fx?: unknown }).fx) ? (raw as { fx: unknown[] }).fx : []).slice(0, 12).flatMap(x => {
    const f = x as Partial<FxRule>; if (!f || typeof f.kind !== "string" || !/^[a-z]{2,12}$/.test(f.kind)) return [];
    const want = f.on ?? (x as { anchorEvent?: unknown }).anchorEvent, on = FX_TARGETS.some(t => t[0] === want) ? (want as FxTarget) : "kill";
    const ms = (k: "offsetMs" | "cooldownMs" | "priority") => (typeof f[k] === "number" && Number.isFinite(f[k]) ? { [k]: Math.round(num(f[k], 0, RULE_BOUNDS[k][0], RULE_BOUNDS[k][1])) } : {});
    return [{ kind: f.kind, on, ...(typeof f.a === "number" && Number.isFinite(f.a) ? { a: f.a } : {}), ...(typeof f.b === "number" && Number.isFinite(f.b) ? { b: f.b } : {}), ...(typeof f.len === "number" && Number.isFinite(f.len) ? { len: num(f.len, 0.6, 0.3, 30) } : {}),
      ...ms("offsetMs"), ...ms("cooldownMs"), ...ms("priority"), ...(f.fallbackPolicy === "skip" || f.fallbackPolicy === "start" ? { fallbackPolicy: f.fallbackPolicy } : {}) }];
  });
  return {
    v: 1, id: /^[ub]:[\w-]{1,24}$/.test(str((raw as { id?: unknown }).id, "", 40)) ? (raw as { id: string }).id : b.id, name, ico: str((raw as { ico?: unknown }).ico, "⚡", 4) || "⚡", desc: str((raw as { desc?: unknown }).desc, "", 200),
    format: { on: bool(fo.on, b.format.on), aspect: ASPECTS.includes(fo.aspect as string) ? (fo.aspect as string) : b.format.aspect, layout: LAYOUTS.includes(fo.layout as string) ? (fo.layout as "blur") : b.format.layout },
    cut: { on: bool(co.on, b.cut.on), kinds: kinds(co.kinds, b.cut.kinds), auto: bool(co.auto, b.cut.auto), pre: num(co.pre, b.cut.pre, 0, 60), post: num(co.post, b.cut.post, 0, 60), gap: num(co.gap, b.cut.gap, 0, 30), target: num(co.target, b.cut.target, 0, 180), scope: co.scope === "range" ? "range" : "video" },
    speed: { on: bool(so.on, false), kinds: kinds(so.kinds, b.speed.kinds), mode: so.mode === "ramp" ? "ramp" : "slow", factor: num(so.factor, 0.5, 0.1, 1) },
    zoom: { on: bool(zo.on, false), kinds: kinds(zo.kinds, []), z1: num(zo.z1, 1.25, 1.05, 3) }, spot: { on: bool(po.on, false), kinds: kinds(po.kinds, []) },
    fx, trans: { on: bool(to.on, true), kind: /^[a-z]{2,14}$/.test(str(to.kind, "", 14)) ? (to.kind as string) : "fade", dur: num(to.dur, 0.4, 0.1, TR_MAX) },
    actions: { on: bool(ao.on, false), visible: bool(ao.visible, true), scale: num(ao.scale, 100, 40, 250) }, title: { on: bool(io.on, false), text: str(io.text, b.title.text, 80), dur: num(io.dur, 3, 0.5, 20) },
    export: bool((raw as { export?: unknown }).export, false),
    ...((f => (f ? { frame: f } : {}))(frameOf((raw as { frame?: unknown }).frame))),
    ...((o => (o ? { overlay: o } : {}))(overlayOf((raw as { overlay?: unknown }).overlay))),
    ...((m => (m ? { music: m } : {}))(musicOf((raw as { music?: unknown }).music))),
    ...(TYPES.some(t => t.id === (raw as { type?: unknown }).type) ? { type: (raw as { type: string }).type } : {}),
    ...((a => (a ? { auto: a } : {}))(autoOf((raw as { auto?: unknown }).auto))),
    ...((raw as { autoName?: unknown }).autoName === true ? { autoName: true } : {}),
  };
}

/* ---------- moments ---------- */
const OBJ = new Set(["dragon", "baron", "herald", "turret", "inhibitor"]);
export const targetOf = (kind: string): Target | null => (OBJ.has(kind) ? "objective" : kind === "kill" || kind === "multikill" || kind === "death" || kind === "assist" ? kind : null);
/** Moments eligibles : les tiens (kills, morts, assists, objectifs pris par toi) dont le type est coche. */
const pick = (evs: MEvent[], ks: Target[]) => evs.filter(e => e.mine && Number.isFinite(e.video_time) && ks.includes(targetOf(e.kind) as Target));

/* ---------- chronologie de sortie (meme regle que `lay()` de l'editeur) ---------- */
export function layoutOf(segs: WSeg[]): { starts: number[]; lens: number[]; total: number } {
  const lens = segs.map(s => (s.e - s.s) / s.speed), starts = [0]; let cur = lens[0] ?? 0;
  for (let i = 1; i < segs.length; i++) {
    const d = segs[i].tr !== "cut" && canTransition(segs[i - 1].off, segs[i].off) ? clampTrd(segs[i].trd, cur, lens[i]) : 0;
    starts[i] = cur - d; cur += lens[i] - d;
  }
  return { starts, lens, total: cur };
}
export function outTime(segs: WSeg[], L: { starts: number[] }, t: number): number | null {
  for (let i = 0; i < segs.length; i++) if (t >= segs[i].s && t < segs[i].e) return L.starts[i] + (t - segs[i].s) / segs[i].speed;
  return null;
}
const same = (a: number, b: number) => Math.abs(a - b) < 1e-6;
/** Groupes de sequences contigues dans la source (les morceaux d'un meme plan, issus d'un ralenti par exemple). */
export function runsOf(segs: WSeg[]): number[][] {
  const out: number[][] = [];
  segs.forEach((s, i) => { if (i > 0 && same(s.s, segs[i - 1].e)) out[out.length - 1].push(i); else out.push([i]); });
  return out;
}

/* ---------- decoupe ---------- */
interface Pt { score: number; n: number }
export function planCut(c: MontagePreset["cut"], evs: MEvent[], dur: number, range: [number, number], maxTotal: number, maxSegs: number): { spans: [number, number][]; moments: number } {
  const cand = pick(evs, c.kinds).filter(e => c.scope === "video" || (e.video_time >= range[0] - 0.01 && e.video_time <= range[1] + 0.01));
  if (!cand.length) return { spans: [], moments: 0 };
  const raw: Span<Pt>[] = cand.map(e => { const [a, b] = spanOf(e.video_time, c.auto ? autoRoll(e.kind, e.detail) : { pre: c.pre, post: c.post }, dur); return { a, b, v: { score: momentScore(e), n: 1 } }; });
  const merged = mergeSpans(raw, c.gap, 120).map(sp => {   // score = meilleur moment contenu ; n = nombre de moments
    const inside = cand.filter(e => e.video_time >= sp.a - 0.01 && e.video_time <= sp.b + 0.01);
    return { a: sp.a, b: sp.b, v: { score: Math.max(0, ...inside.map(momentScore)), n: inside.length } };
  }).filter(sp => sp.b - sp.a >= 0.5);
  const budget = Math.min(maxTotal, c.target > 0 ? c.target : maxTotal), len = (s: { a: number; b: number }) => s.b - s.a;
  let keep = merged;
  if (merged.reduce((t, s) => t + len(s), 0) > budget || merged.length > maxSegs) {   // trop long : on garde les moments les plus marquants
    const byRank = merged.slice().sort((x, y) => y.v.score - x.v.score || y.v.n - x.v.n || x.a - y.a), taken: typeof merged = []; let used = 0;
    for (const s of byRank) if (taken.length < maxSegs && used + len(s) <= budget) { taken.push(s); used += len(s); }
    if (!taken.length) { const s = byRank[0]; taken.push({ ...s, a: Math.max(s.a, s.b - budget) }); }   // un seul moment plus long que le budget : on garde sa fin
    keep = taken.sort((x, y) => x.a - y.a);
  }
  return { spans: keep.map(s => [s.a, s.b] as [number, number]), moments: keep.reduce((n, s) => n + s.v.n, 0) };
}

/** Passages sonores retenus : trop courts ecartes, puis coupes a la duree visee dans l'ordre de la video. */
export function planSound(sound: readonly [number, number][], budget: number, maxSegs: number): [number, number][] {
  const out: [number, number][] = []; let used = 0;
  for (const [a, b] of sound) {
    if (b - a < 0.5) continue;
    const left = budget - used; if (left < 0.5 || out.length >= maxSegs) break;
    const e = Math.min(b, a + left); out.push([a, e]); used += e - a;
  }
  return out;
}

/* ---------- vitesse ---------- */
const RAMP: [number, number, number][] = [[-2, -1.5, 1.3], [-1.5, -1, 1.9], [-1, -0.5, 2.8], [-0.5, 0, 4], [0, 0.4, 0.25], [0.4, 1, 0.5]];
/** Decoupe la sequence `sg` autour du point d'impact `p` selon `plan` (decalages relatifs, vitesse). Meme regle que le preset « Speed ramp » de l'editeur :
 *  zones bornees a la sequence, contigues, de 0,2 s minimum. Null si la zone est trop courte. */
export function splitForSpeed(sg: WSeg, p: number, plan: [number, number, number][]): WSeg[] | null {
  const cl = (x: number) => Math.min(sg.e, Math.max(sg.s, x)), z: [number, number, number][] = [];
  for (const [a, b, sp] of plan) { const x = cl(p + a), y = cl(p + b); if (y - x < 0.01) continue; if (z.length && x - z[z.length - 1][1] > 1e-6) z[z.length - 1][1] = x; z.push([x, y, sp]); }
  for (let j = z.length - 1; j >= 0; j--) if (z[j][1] - z[j][0] < 0.2) { if (j > 0) { z[j - 1][1] = z[j][1]; z.splice(j, 1); } else if (z.length > 1) { z[1][0] = z[0][0]; z.splice(0, 1); } }
  if (!z.length) return null;
  let first = true;
  const mk = (s0: number, e0: number, speed: number): WSeg => { const r: WSeg = { ...sg, s: s0, e: e0, speed, tr: first ? sg.tr : "cut", trd: first ? sg.trd : 0.4 }; first = false; return r; };
  const out: WSeg[] = [];
  if (z[0][0] - sg.s >= 0.2) out.push(mk(sg.s, z[0][0], sg.speed)); else z[0][0] = sg.s;
  for (const [a, b, sp] of z) out.push(mk(a, b, sp));
  const last = z[z.length - 1];
  if (sg.e - last[1] >= 0.2) out.push(mk(last[1], sg.e, sg.speed)); else out[out.length - 1].e = sg.e;
  return out;
}

/* ---------- effets ---------- */
/** Fenetre [debut, fin] d'un effet pour un moment a l'instant T de sortie (`whole`, `start`, `end` : T ignore). */
export function fxWindow(kind: string, on: FxTarget, T: number, total: number, len: number): [number, number] {
  let s: number;
  if (on === "whole") return kind === "dip" ? [Math.max(0, total - len), total] : [0, total];
  if (on === "start") return [0, Math.min(total, len)];
  if (on === "end") return [Math.max(0, total - len), total];
  switch (kind) {
    case "zin": s = T - len; break;
    case "zout": s = T; break;
    case "flash": s = T - 0.05; break;
    case "vig": case "bars": s = T - len / 2; break;
    default: s = T - 0.1;
  }
  s = Math.min(Math.max(0, s), Math.max(0, total - 0.3));
  return [s, Math.min(total, s + len)];
}

/** Instants de sortie ou poser une regle. `used` : repere reellement utilise (un repere absent est remplace). Null : aucune mesure ni remplacant. */
function cueTimes(on: FxTarget, segs: WSeg[], L: { starts: number[]; total: number }, kept: MEvent[], sig: Signals | undefined, strict: boolean): { times: number[]; used: FxTarget } {
  const out = (l: readonly number[] | undefined) => (l ?? []).map(t => outTime(segs, L, t)).filter((t): t is number => t !== null).sort((a, b) => a - b), at = (k: Target) => out(kept.filter(e => targetOf(e.kind) === k).map(e => e.video_time));
  const get = (k: FxTarget): number[] => {
    switch (k) {
      case "impact": {   // le choc entendu a 0,6 s au plus d'un moment ; sans mesure, le moment lui-meme
        const l = kept.filter(e => targetOf(e.kind) && e.kind !== "assist").map(e => (sig?.peaks ?? []).filter(p => Math.abs(p - e.video_time) <= 0.6).sort((a, b) => Math.abs(a - e.video_time) - Math.abs(b - e.video_time))[0] ?? e.video_time);
        return out(l).filter((t, i, a) => !i || t - a[i - 1] >= 0.5);
      }
      case "peak_audio": return out(sig?.peaks); case "beat": return (sig?.beats ?? []).filter(t => t >= 0 && t < L.total); case "flash": return out(sig?.flashes);
      case "scene_cut": return [...segs.map((s, i) => (i > 0 && !same(s.s, segs[i - 1].e) ? L.starts[i] : -1)).filter(t => t > 0), ...out(sig?.scenes)].sort((a, b) => a - b);
      default: return at(k as Target);
    }
  };
  let used = on, times = get(on);
  if (!times.length && isCue(on) && !strict) for (const k of INSTEAD[on] ?? []) { const l = get(k); if (l.length) { times = l; used = k; break; } }
  return { times, used };
}

/* ---------- titre ---------- */
export const fillTitle = (tpl: string, v: Record<string, string | number>) => tpl.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? "")).replace(/\s*[·\-–]\s*$/, "").replace(/^\s*[·\-–]\s*/, "").replace(/\s{2,}/g, " ").trim();

/* ---------- application ---------- */
/** Effets poses par un preset au maximum : l'export en rend 60 (FX_MAX, shorts.rs), le reste est garde pour ceux poses a la main. */
const FX_CAP = 50;
/** Applique le preset a l'etat du montage. Ne modifie pas `st` (copie). Chaque etape est facultative ; toute etape impossible est ignoree avec une note. */
export function applyMontage(p: MontagePreset, st0: MState, env: MEnv): MResult {
  const st: MState = structuredClone(st0), notes: string[] = [];
  st.fxs = st.fxs.filter(f => f.tag !== TAG); st.txts = st.txts.filter(t => t.tag !== TAG); if (st.caps) st.caps = st.caps.filter(c => c.tag !== TAG);   // on remplace les ajouts d'un precedent preset
  const fits = (segs: WSeg[]) => segs.length > 0 && segs.length <= env.maxSegs && layoutOf(segs).total <= env.maxTotal + 1e-6;
  let moments = 0;

  if (p.format.on) { st.aspect = p.format.aspect; st.layout = p.format.layout; }

  /** Plan B sans moment fort : passages sonores ou video limitee a la duree visee. Faux si le preset n'en demande pas. */
  const fallback = (): boolean => {
    const budget = Math.min(env.maxTotal, p.cut.target > 0 ? p.cut.target : env.maxTotal), mode = p.auto?.fallback;
    const spans: [number, number][] = mode === "silence" && env.sound ? planSound(env.sound, budget, env.maxSegs) : mode === "whole" && env.duration > 0 ? [[0, Math.min(env.duration, budget)]] : [];
    if (!spans.length) return false;
    st.segs = spans.map(([a, b]) => ({ s: a, e: b, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }));
    notes.push(mode === "silence" ? env.soundNote ?? "Aucun moment fort : silences coupés" : "Aucun moment fort : vidéo gardée"); return true;
  };
  if (!p.cut.on && p.auto?.fallback === "silence") fallback();
  if (p.cut.on) {
    const range: [number, number] = [Math.min(...st.segs.map(s => s.s)), Math.max(...st.segs.map(s => s.e))];
    const plan = planCut(p.cut, env.events, env.duration, range, env.maxTotal, env.maxSegs);
    if (!plan.spans.length) { if (!fallback()) notes.push("Aucun moment correspondant : la découpe est ignorée"); }
    else {
      const tr = p.trans.on ? "fade" : "cut";
      if (env.refine) { const l = env.refine(plan.spans); if (l.length && l.length <= env.maxSegs && l.reduce((t, [a, b]) => t + b - a, 0) <= env.maxTotal) plan.spans = l; }
      st.segs = plan.spans.map(([a, b]) => ({ s: a, e: Math.min(b, env.duration || b), speed: 1, zoom: 1, anim: false, tr, trd: 0.4 }));
      moments = plan.moments;
    }
  }

  if (p.speed.on) {
    const evs = pick(env.events, p.speed.kinds).sort((x, y) => x.video_time - y.video_time), plan = p.speed.mode === "ramp" ? RAMP : ([[-0.6, 0.9, p.speed.factor]] as [number, number, number][]);
    let done = 0, refused = false;
    for (const e of evs) {
      const i = st.segs.findIndex(sg => e.video_time >= sg.s && e.video_time < sg.e && sg.speed === 1);
      if (i < 0) continue;
      const pieces = splitForSpeed(st.segs[i], e.video_time, plan); if (!pieces) continue;
      const next = st.segs.slice(); next.splice(i, 1, ...pieces);
      if (!fits(next)) { refused = true; continue; }
      st.segs = next; done++;
    }
    if (refused) notes.push("Certains ralentis dépasseraient la durée maximale : ignorés");
    if (!done && evs.length) notes.push("Ralenti : aucun moment dans le montage");
  }

  const L1 = layoutOf(st.segs), within = (ks: Target[], a: number, b: number) => !ks.length || pick(env.events, ks).some(e => e.video_time >= a - 0.01 && e.video_time < b + 0.01);
  if (p.zoom.on || p.spot.on) {
    for (const run of runsOf(st.segs)) {
      const a = st.segs[run[0]].s, b = st.segs[run[run.length - 1]].e, t0 = L1.starts[run[0]], tEnd = L1.starts[run[run.length - 1]] + L1.lens[run[run.length - 1]], span = Math.max(1e-6, tEnd - t0);
      if (p.zoom.on && within(p.zoom.kinds, a, b)) {
        const z = (u: number) => 1 + (p.zoom.z1 - 1) * (u * u * (3 - 2 * u));
        for (const k of run) st.segs[k].zf = run.length === 1 ? (clampZf({ z0: 1, z1: p.zoom.z1, fx: 0.5, fy: 0.5, ease: "io" }) ?? undefined)
          : (clampZf({ z0: z((L1.starts[k] - t0) / span), z1: z((L1.starts[k] + L1.lens[k] - t0) / span), fx: 0.5, fy: 0.5, ease: "lin" }) ?? undefined);
      }
      if (p.spot.on && within(p.spot.kinds, a, b)) for (const k of run) st.segs[k].sp = clampSp({ x: 0.5, y: 0.5, r: 0.3, dim: 0.6, feather: 0.4 }) ?? undefined;
    }
  }

  if (p.trans.on && st.segs.length > 1) {
    let n = 0;
    st.segs.forEach((sg, i) => {
      if (i === 0) return;
      if (same(sg.s, st.segs[i - 1].e)) { sg.tr = "cut"; return; }   // simple coupure interne d'un plan : jamais de transition
      const kind = p.trans.kind === TR_MIXED ? MIX[n % MIX.length] : p.trans.kind;
      n++; sg.tr = !env.transOk || env.transOk(kind) ? kind : "fade"; sg.trd = p.trans.dur;
    });
  }

  env.tune?.(st.segs);
  const L = layoutOf(st.segs), pilot = !!p.auto?.pilot, counts = new Map<FxRule, number>(), rank = new Map<WFx, number>(); let fxCount = 0, crowded = 0;
  const kept = env.events.filter(e => e.mine && outTime(st.segs, L, e.video_time) !== null);
  const prio = (r: FxRule) => r.priority ?? 5, placed: { r: FxRule; s: number; e: number }[] = [];
  for (const r of p.fx.slice().sort((x, y) => prio(y) - prio(x))) {   // tri stable : sans priorite, l'ordre du preset est garde
    const d = env.fxDef(r.kind); if (!d) { notes.push(`Effet inconnu ignoré : ${r.kind}`); continue; }
    const len = r.len ?? d.len, a = Math.min(d.hi, Math.max(d.lo, r.a ?? d.a)), db = FXD[r.kind as keyof typeof FXD]?.b, lastStart: number[] = [];
    const fixed = !isAnchor(r.on), gap = Math.max(0.5, r.cooldownMs === undefined ? CUE_GAP[r.on] ?? 0 : r.cooldownMs / 1000);
    const cue = fixed ? { times: [0], used: r.on } : cueTimes(r.on, st.segs, L, kept, env.signals, r.fallbackPolicy === "skip"); let on = r.on, times = cue.times;
    const what = (k: FxTarget) => TARGETS.find(t => t[0] === k)?.[1] ?? FX_TARGETS.find(t => t[0] === k)?.[1] ?? k, short = FX_SHORT[r.kind] ?? r.kind;
    if (cue.used !== r.on) notes.push(`${short} : pas de repère « ${what(r.on)} », posé sur « ${what(cue.used)} »`);
    if (!times.length && r.fallbackPolicy) {
      const no = `Aucun moment « ${what(r.on)} » : ${short.toLowerCase()}`;
      if (r.fallbackPolicy === "start") { on = "start"; times = [0]; notes.push(`${no} posé au début`); } else notes.push(`${no} ignoré`);
    }
    let late = 0;
    for (const T of times) {
      let [s, e] = fxWindow(r.kind, on, T, L.total, len);
      if (r.offsetMs !== undefined && !fixed && on === r.on) { s = Math.max(0, T + r.offsetMs / 1000); e = Math.min(L.total, s + len); if (s > L.total - 0.3) { late++; continue; } }   // decale au-dela de la fin : rien
      if (e - s < 0.3 - 1e-6 && L.total >= 0.3) continue;   // marge : sans elle, un flash de 0,3 s disparaissait selon l'arrondi de sa position
      if (lastStart.length && s - lastStart[lastStart.length - 1] < gap - 1e-6) continue;   // delai de la regle (0,5 s minimum entre deux memes effets)
      if (placed.some(q => q.r !== r && q.r.kind === r.kind && prio(q.r) > prio(r) && s < q.e && q.s < e)) continue;   // une regle plus prioritaire a deja pose cet effet ici
      if (r.kind === "flash" && placed.some(q => q.r.kind === "flash" && Math.abs(q.s - s) < 0.4)) continue;   // jamais deux flashs colles : fatigue visuelle, risque pour les personnes photosensibles
      if (pilot && !fixed) {   // pilote : 3 effets a la fois au plus, dont 2 mouvements de camera
        const near = placed.filter(q => isAnchor(q.r.on) && s < q.e && q.s < e);
        if (near.length >= 3 || (CAMERA.includes(r.kind) && near.filter(q => CAMERA.includes(q.r.kind)).length >= 2)) { crowded++; continue; }
      }
      if (fxCount >= FX_CAP) { crowded++; continue; }
      const f: WFx = { kind: r.kind, s, e: Math.max(e, s + 0.3), a, ...(db ? { b: Math.min(db.hi, Math.max(db.lo, r.b ?? db.def)) } : {}), tag: TAG };
      st.fxs.push(f); rank.set(f, p.fx.indexOf(r)); lastStart.push(s); placed.push({ r, s, e }); counts.set(r, (counts.get(r) ?? 0) + 1); fxCount++;
    }
    if (late) notes.push(`${FX_SHORT[r.kind] ?? r.kind} : ${late} hors du montage (décalage après la fin)`);
  }

  // l'ordre des regles est l'ordre des calques : une regle placee plus bas dans le preset passe par-dessus
  st.fxs = [...st.fxs.filter(f => !rank.has(f)), ...st.fxs.filter(f => rank.has(f)).sort((x, y) => rank.get(x)! - rank.get(y)! || x.s - y.s)];

  if (p.title.on) {
    const inside = env.events.filter(e => e.mine && outTime(st.segs, L, e.video_time) !== null), best = bestEvent(inside, 0, Infinity);
    const text = fillTitle(p.title.text, { champion: env.champion, moment: best ? env.labelOf(best) : "", kills: inside.filter(e => e.kind === "kill").length, n: moments || inside.length });
    if (text) st.txts.push({ t: text, x: 0.5, y: 0.14, s: 0, e: Math.min(Math.max(0.5, L.total), p.title.dur), size: 84, color: "#ffffff", tag: TAG });
  }

  if (p.actions.on) st.kb = { on: p.actions.visible, scale: p.actions.scale };
  if (p.auto) {
    if (st.look !== undefined) st.look = p.auto.look;
    if (st.loud !== undefined) st.loud = p.auto.loud;
    if (st.caps && p.auto.captions) {   // un sous-titre par moment ; deux moments a moins de 2 s : le plus marquant
      const at = kept.map(e => ({ e, T: outTime(st.segs, L, e.video_time) as number })).sort((x, y) => x.T - y.T), pickd: typeof at = [];
      for (const x of at) { const l = pickd[pickd.length - 1]; if (l && x.T - l.T < 2) { if (momentScore(x.e) > momentScore(l.e)) pickd[pickd.length - 1] = x; } else pickd.push(x); }
      for (const x of pickd) { const s = Math.max(0, x.T - 0.2); st.caps.push({ s, e: Math.min(L.total, s + 1.8), t: env.labelOf(x.e), tag: TAG }); }
    }
  }

  return { state: st, notes, stats: { moments: moments || kept.length, segs: st.segs.length, total: L.total, fx: fxCount }, export: p.export, placed: p.fx.map(r => ({ kind: r.kind, on: r.on, n: counts.get(r) ?? 0 })), crowded };
}

/* ---------- capture du style actuel ---------- */
const median = (a: number[]) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mode = <T>(a: T[]): T | undefined => { const c = new Map<T, number>(); for (const x of a) c.set(x, (c.get(x) ?? 0) + 1); let best: T | undefined, n = 0; for (const [k, v] of c) if (v > n) { best = k; n = v; } return best; };
/** Deduit une recette du montage en cours (format, marges autour des moments, ralentis, zoom, effets, transitions, overlay, titre). */
export function captureStyle(st: MState, env: Pick<MEnv, "events" | "duration">, name: string): MontagePreset {
  const p = blankPreset(name), L = layoutOf(st.segs), mine = env.events.filter(e => e.mine && targetOf(e.kind)), inSeg = (i: number) => mine.filter(e => e.video_time >= st.segs[i].s && e.video_time < st.segs[i].e);
  p.format = { on: true, aspect: ASPECTS.includes(st.aspect) ? st.aspect : "9:16", layout: LAYOUTS.includes(st.layout) ? (st.layout as "blur") : "blur" };
  // decoupe : marges mesurees autour des moments reellement gardes
  const pre: number[] = [], post: number[] = [], ks = new Set<Target>();
  for (const run of runsOf(st.segs)) {   // un plan = un moment phare (le plus marquant) ; ses marges sont celles de l'utilisateur
    const a = st.segs[run[0]].s, b = st.segs[run[run.length - 1]].e, head = bestEvent(mine, a, b - 1e-3);
    if (head) { pre.push(head.video_time - a); post.push(b - head.video_time); ks.add(targetOf(head.kind) as Target); }
  }
  p.cut = ks.size ? { on: true, kinds: TARGETS.map(t => t[0]).filter(k => ks.has(k)), auto: false, pre: Math.round(median(pre) * 2) / 2, post: Math.round(median(post) * 2) / 2, gap: 2, target: Math.min(180, Math.max(10, Math.ceil((L.total * 1.1) / 5) * 5)), scope: "video" }
    : { ...p.cut, on: false };
  // vitesse
  const slowK = new Set<Target>(), slows: number[] = []; let ramp = false;
  st.segs.forEach((sg, i) => { if (sg.speed < 1) { slows.push(sg.speed); inSeg(i).forEach(e => slowK.add(targetOf(e.kind) as Target)); } });
  for (const run of runsOf(st.segs)) if (run.length >= 4 && new Set(run.map(i => st.segs[i].speed)).size >= 3) ramp = true;
  p.speed = slows.length ? { on: true, kinds: slowK.size ? TARGETS.map(t => t[0]).filter(k => slowK.has(k)) : ["kill"], mode: ramp ? "ramp" : "slow", factor: Math.min(1, Math.max(0.1, mode(slows.map(x => Math.round(x * 100) / 100)) ?? 0.5)) } : { ...p.speed, on: false };
  // camera
  const zs = st.segs.filter(s => s.zf), ss = st.segs.filter(s => s.sp);
  p.zoom = zs.length ? { on: true, kinds: [], z1: Math.min(3, Math.max(1.05, Math.round(Math.max(...zs.map(s => s.zf!.z1)) * 20) / 20)) } : { ...p.zoom, on: false };
  p.spot = { on: ss.length > 0, kinds: [] };
  // effets : rattaches au moment le plus proche (a 0,6 s pres), sinon au debut / fin / toute la video
  const rules = new Map<string, { r: FxRule; a: number[]; b: number[]; len: number[] }>();
  for (const f of st.fxs) {
    let on: FxTarget | null = null;
    if (f.e - f.s >= L.total * 0.9) on = "whole"; else if (f.s < 0.5) on = "start"; else if (f.e > L.total - 0.5) on = "end";
    else { let bd = 0.6; for (const e of mine) { const T = outTime(st.segs, L, e.video_time); if (T === null) continue; const d = Math.min(Math.abs(f.s - T), Math.abs(f.s + 0.1 - T)); if (d < bd) { bd = d; on = targetOf(e.kind); } } }
    if (!on) continue;
    const key = f.kind + "|" + on, cur = rules.get(key) ?? { r: { kind: f.kind, on }, a: [], b: [], len: [] }; cur.a.push(f.a); if (f.b !== undefined) cur.b.push(f.b); cur.len.push(f.e - f.s); rules.set(key, cur);
  }
  p.fx = [...rules.values()].slice(0, 12).map(({ r, a, b, len }) => ({ ...r, a: Math.round(median(a) * 10000) / 10000, ...(b.length ? { b: Math.round(median(b) * 100) / 100 } : {}), len: Math.round(median(len) * 10) / 10 }));
  // transitions entre plans differents
  const trs: string[] = [], tds: number[] = [];
  st.segs.forEach((s, i) => { if (i > 0 && !same(s.s, st.segs[i - 1].e) && s.tr !== "cut") { trs.push(s.tr); tds.push(s.trd); } });
  p.trans = trs.length ? { on: true, kind: mode(trs) ?? "fade", dur: Math.round(median(tds) * 100) / 100 } : { on: false, kind: "fade", dur: 0.4 };
  p.actions = { on: true, visible: st.kb.on, scale: st.kb.scale };
  const t0 = st.txts.find(t => t.s <= 0.2 && !t.off); p.title = t0 ? { on: true, text: t0.t.slice(0, 80), dur: Math.min(20, Math.max(0.5, Math.round((t0.e - t0.s) * 2) / 2)) } : { ...p.title, on: false };
  return p;
}

/* ---------- presets integres ---------- */
/** Preset special : il en choisit un autre (voir `pickPreset`, autoassemble.ts). */
export const AUTO_ID = "b:auto";
const mk = (id: string, name: string, ico: string, desc: string, f: (p: MontagePreset) => void): MontagePreset => { const p = blankPreset(name); p.id = id; p.ico = ico; p.desc = desc; f(p); return p; };
export const BUILTIN: MontagePreset[] = [
  mk("b:short", "Short kills", "⚡", "Tes kills en 9:16 : marges auto, zoom punch, flash sur les multikills, transitions rapides, titre.", p => {
    p.cut = { on: true, kinds: ["kill", "multikill"], auto: true, pre: 6, post: 3, gap: 2, target: 45, scope: "video" };
    p.zoom = { on: true, kinds: ["kill", "multikill"], z1: 1.2 };
    p.fx = [{ kind: "punch", on: "kill" }, { kind: "flash", on: "multikill" }]; p.trans = { on: true, kind: "hblur", dur: 0.25 };
    p.actions = { on: true, visible: true, scale: 100 }; p.title = { on: true, text: "{champion} · {moment}", dur: 3 };
  }),
  mk("b:penta", "Multikill cinéma", "🏆", "Uniquement tes multikills : ralenti à l'impact, zoom lent, flash, tremblement et vignette.", p => {
    p.cut = { on: true, kinds: ["multikill"], auto: true, pre: 10, post: 5, gap: 3, target: 30, scope: "video" };
    p.speed = { on: true, kinds: ["multikill"], mode: "ramp", factor: 0.5 };
    p.zoom = { on: true, kinds: [], z1: 1.35 }; p.fx = [{ kind: "flash", on: "multikill" }, { kind: "shake", on: "multikill" }, { kind: "vig", on: "whole" }];
    p.trans = { on: true, kind: "fade", dur: 0.5 }; p.actions = { on: true, visible: true, scale: 100 }; p.title = { on: true, text: "{moment}", dur: 3 };
  }),
  mk("b:tiktok", "TikTok dynamique", "🔥", "Rythme nerveux : kills, multikills et objectifs, ralenti sur l'impact, glitch et transitions variées.", p => {
    p.cut = { on: true, kinds: ["kill", "multikill", "objective"], auto: false, pre: 4, post: 2.5, gap: 1.5, target: 30, scope: "video" };
    p.speed = { on: true, kinds: ["kill", "multikill"], mode: "slow", factor: 0.5 };
    p.zoom = { on: true, kinds: ["kill", "multikill"], z1: 1.3 }; p.fx = [{ kind: "punch", on: "kill" }, { kind: "shake", on: "multikill" }, { kind: "glitch", on: "multikill" }];
    p.trans = { on: true, kind: TR_MIXED, dur: 0.3 }; p.actions = { on: true, visible: true, scale: 100 };
  }),
  mk("b:resume", "Résumé de partie 16:9", "🎬", "Les temps forts de la partie (kills, multikills, objectifs, morts) en 16:9, marges larges et fondus.", p => {
    p.format = { on: true, aspect: "16:9", layout: "center" };
    p.cut = { on: true, kinds: ["kill", "multikill", "death", "objective"], auto: true, pre: 8, post: 4, gap: 3, target: 150, scope: "video" };
    p.trans = { on: true, kind: "fade", dur: 0.6 }; p.fx = [{ kind: "vig", on: "whole" }, { kind: "dip", on: "end" }]; p.actions = { on: true, visible: true, scale: 90 };
  }),
  mk("b:noir", "Impact noir et blanc", "🎞️", "L'image passe en noir et blanc à chaque multikill et à chaque mort, avec un choc et un grain de pellicule.", p => {
    p.cut = { on: true, kinds: ["kill", "multikill", "death"], auto: true, pre: 6, post: 3, gap: 2, target: 45, scope: "video" };
    p.speed = { on: true, kinds: ["multikill"], mode: "slow", factor: 0.5 }; p.zoom = { on: true, kinds: ["multikill"], z1: 1.2 };
    p.fx = [{ kind: "impact", on: "impact" }, { kind: "bw", on: "multikill", len: 1.6 }, { kind: "bw", on: "death", len: 2, b: 1.3 }, { kind: "grain", on: "whole", a: 0.2 }, { kind: "fadein", on: "start" }, { kind: "fadeout", on: "end" }];
    p.trans = { on: true, kind: "fadegrays", dur: 0.4 }; p.actions = { on: true, visible: true, scale: 100 }; p.title = { on: true, text: "{champion} · {moment}", dur: 3 };
  }),
  mk("b:beat", "Calé sur la musique", "🎵", "Zooms et coupes en rythme avec ta musique (à ajouter à l'étape 10). Sans musique, les effets suivent les pics du son.", p => {
    p.cut = { on: true, kinds: ["kill", "multikill", "objective"], auto: false, pre: 4, post: 2.5, gap: 1.5, target: 40, scope: "video" };
    p.fx = [{ kind: "punch", on: "beat", a: 0.1, len: 0.4 }, { kind: "flash", on: "multikill", a: 0.7, priority: 7 }, { kind: "chroma", on: "scene_cut", len: 0.4 }, { kind: "fadein", on: "start" }, { kind: "fadeout", on: "end" }];
    p.trans = { on: true, kind: "fadewhite", dur: 0.2 }; p.actions = { on: true, visible: true, scale: 100 }; p.auto = { ...defaultAuto(), loud: -14, pilot: true };
  }),
  mk(AUTO_ID, "Automatique", "🤖", "Choisit le preset le plus adapté à ta vidéo (tes favoris d'abord), puis règle seul le rythme, les effets et le son.", p => {
    p.cut = { on: true, kinds: ["kill", "multikill", "objective"], auto: true, pre: 6, post: 3, gap: 2, target: 45, scope: "video" };
    p.fx = [{ kind: "punch", on: "impact" }, { kind: "flash", on: "multikill" }, { kind: "fadein", on: "start" }, { kind: "fadeout", on: "end" }];
    p.trans = { on: true, kind: "hblur", dur: 0.25 }; p.actions = { on: true, visible: true, scale: 100 }; p.title = { on: true, text: "{champion} · {moment}", dur: 3 }; p.auto = { ...defaultAuto(), loud: -14, pilot: true };
  }),
];

/* ---------- types de montage et nom automatique ---------- */
export interface MontageType { id: string; label: string; ico: string; desc: string; make: () => MontagePreset }
const fromBuiltin = (id: string) => () => structuredClone(BUILTIN.find(b => b.id === id)!);
/** Points de depart proposes a la creation d'un preset : la recette s'ajuste ensuite, le nom suit (voir `autoName`). */
export const TYPES: MontageType[] = [
  { id: "short", label: "Short kills", ico: "⚡", desc: "Tes kills en vertical : rythme court, zoom punch, titre.", make: fromBuiltin("b:short") },
  { id: "multikill", label: "Multikill cinéma", ico: "🏆", desc: "Seulement tes multikills : ralenti à l'impact, flash, tremblement.", make: fromBuiltin("b:penta") },
  { id: "tiktok", label: "TikTok dynamique", ico: "🔥", desc: "Rythme nerveux : kills, objectifs, glitch, transitions variées.", make: fromBuiltin("b:tiktok") },
  { id: "resume", label: "Résumé de partie", ico: "🎬", desc: "Les temps forts de la partie en 16:9, marges larges, fondus.", make: fromBuiltin("b:resume") },
  { id: "objectifs", label: "Objectifs et teamfights", ico: "🐉", desc: "Dragons, Baron, tours et tes multikills, en 16:9.", make: () => mk("u:t", "Objectifs", "🐉", "", p => {
    p.format = { on: true, aspect: "16:9", layout: "center" };
    p.cut = { on: true, kinds: ["objective", "multikill", "kill"], auto: true, pre: 8, post: 4, gap: 3, target: 90, scope: "video" };
    p.zoom = { on: true, kinds: ["multikill"], z1: 1.2 }; p.fx = [{ kind: "flash", on: "multikill" }, { kind: "vig", on: "whole" }];
    p.trans = { on: true, kind: "fade", dur: 0.5 }; p.actions = { on: true, visible: true, scale: 90 };
  }) },
  { id: "fails", label: "Fails et morts", ico: "💀", desc: "Tes morts au ralenti avec zoom et tremblement, pour rire (ou apprendre).", make: () => mk("u:t", "Fails", "💀", "", p => {
    p.cut = { on: true, kinds: ["death"], auto: true, pre: 6, post: 3, gap: 2, target: 45, scope: "video" };
    p.speed = { on: true, kinds: ["death"], mode: "slow", factor: 0.5 }; p.zoom = { on: true, kinds: ["death"], z1: 1.3 };
    p.fx = [{ kind: "shake", on: "death" }, { kind: "dip", on: "end" }]; p.trans = { on: true, kind: "fadeblack", dur: 0.4 }; p.title = { on: true, text: "{champion} · {moment}", dur: 3 };
  }) },
  { id: "custom", label: "Vierge", ico: "✏️", desc: "Pars de zéro : seule la découpe sur tes kills est cochée.", make: () => blankPreset() },
];
export const FX_SHORT: Record<string, string> = Object.fromEntries(Object.entries(FXD).map(([k, d]) => [k, d.short]));
const defKinds = new Map<string, Target[]>();
const momentsLabel = (k: readonly Target[]) => (k.length >= 4 ? "Temps forts" : k.map(x => TARGETS.find(t => t[0] === x)?.[1] ?? x).join(" + "));
/** Nom genere : type de montage (ou moments gardes) · format · duree visee · style le plus marquant. Pur et deterministe. */
export function autoName(p: MontagePreset): string {
  const t = TYPES.find(x => x.id === p.type && x.id !== "custom"), ks = p.cut.on ? p.cut.kinds : [];
  let base = "Montage";
  if (t) {
    if (!defKinds.has(t.id)) defKinds.set(t.id, t.make().cut.kinds);
    const extra = ks.filter(k => !defKinds.get(t.id)!.includes(k)); base = extra.length ? `${t.label} + ${momentsLabel(extra)}` : t.label;
  } else if (ks.length) base = momentsLabel(ks);
  const parts = [base];
  if (p.format.on) parts.push(p.format.aspect);
  if (p.cut.on && p.cut.target > 0) parts.push(`${Math.round(p.cut.target)} s`);
  const style = p.speed.on ? (p.speed.mode === "ramp" ? "Speed ramp" : "Ralenti") : p.zoom.on ? "Zoom" : p.fx[0] ? FX_SHORT[p.fx[0].kind] ?? "" : p.trans.on && p.trans.kind === TR_MIXED ? "Transitions variées" : "";
  if (style) parts.push(style);
  return parts.join(" · ").slice(0, 60);
}
/** Ajoute « (2) », « (3) »… tant que le nom existe deja (sans tenir compte de la casse). */
export function uniqueName(name: string, taken: readonly string[]): string {
  const low = new Set(taken.map(x => x.trim().toLowerCase())); if (!low.has(name.trim().toLowerCase())) return name;
  for (let n = 2; n < 100; n++) { const c = `${name.slice(0, 56 - String(n).length)} (${n})`; if (!low.has(c.toLowerCase())) return c; }
  return name;
}
/** Nouveau preset a partir d'un type de montage : recette du type, nom genere, nom automatique active. */
export function fromType(id: string): MontagePreset {
  const t = TYPES.find(x => x.id === id) ?? TYPES[TYPES.length - 1], p = t.make();
  p.id = blankPreset().id; p.type = t.id; p.autoName = true; p.ico = t.ico; p.desc = t.desc; p.name = autoName(p);
  return p;
}

/* ---------- stockage ---------- */
const KEY = "vmont", KEY_AUTO = "vmont:auto";
export function loadPresets(): MontagePreset[] {
  try { const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return (Array.isArray(raw) ? raw : []).map(sanitizePreset).filter((x): x is MontagePreset => !!x && !BUILTIN.some(b => b.id === x.id)).slice(0, 40); } catch { return []; }
}
export function savePresets(list: MontagePreset[]) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, 40))); } catch { /* stockage indisponible */ } }
export const allPresets = () => [...BUILTIN, ...loadPresets()];
export const getAuto = () => { try { return localStorage.getItem(KEY_AUTO) ?? ""; } catch { return ""; } };
export function setAuto(id: string) { try { if (id) localStorage.setItem(KEY_AUTO, id); else localStorage.removeItem(KEY_AUTO); } catch { /* stockage indisponible */ } }
/** Preset du « Montage auto » (une video deposee, un clic) : celui choisi, sinon celui applique a l'ouverture, sinon « Short kills ». */
const KEY_ONE = "vmont:one";
export const getOne = () => { try { return localStorage.getItem(KEY_ONE) ?? ""; } catch { return ""; } };
export function setOne(id: string) { try { localStorage.setItem(KEY_ONE, id); } catch { /* stockage indisponible */ } }
export function onePreset(): MontagePreset { const l = allPresets(); return l.find(p => p.id === getOne()) ?? l.find(p => p.id === getAuto()) ?? l[0]; }
/** Preset a partager : sans la musique (chemin d'un fichier de ce PC). */
export function shareable(p: MontagePreset): MontagePreset { const c = structuredClone(p); delete c.music; return c; }
