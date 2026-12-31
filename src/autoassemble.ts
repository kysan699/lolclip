/* Pipeline du montage automatique : clip + preset -> plan de montage (la timeline que l'editeur ouvre telle quelle).
   1. validation du clip et plans B ; 2. choix du preset (« Automatique ») ; 3. cle de cache deterministe ; 4. pilote : la recette s'adapte a la video ;
   5. mesures (pics du son, rythme, plans vides) ; 6. plan construit par `applyMontage` (meme moteur que le bouton « Appliquer ») ; 7. controles.
   Chaque decision est notee dans `report` : l'utilisateur voit pourquoi. Une mesure qui manque ne bloque jamais le montage.
   Le rendu final est fait par la file d'attente (renderqueue.ts). Aucun DOM ni commande Tauri ici : tout passe par `Deps`, donc testable sous Node. */
import { applyMontage, AUTO_ID, defaultAuto, FX_SHORT, FX_TARGETS, isAnchor, isCue, isLong, layoutOf, onePreset, planCut, runsOf, TARGETS, targetOf, TYPES, type FxDefLite, type FxRule, type MEvent, type MontagePreset, type MResult, type MState, type Signals, type Target, type WSeg } from "./montage";
import { bestEvent, momentScore } from "./clipplan";
import { getPreset, listPresets } from "./presetstore";

/** A augmenter des que le resultat d'un meme preset sur un meme clip change : tous les caches sont alors ignores. */
export const PIPELINE_VERSION = 3;
export const MAX_TOTAL = 180, MAX_SEGS = 30;

export interface MediaInfo { size: number; mtime: number; duration: number; width: number; height: number; fps: number; audio: boolean }
/** Une decision du montage automatique, en clair. */
export type Topic = "preset" | "coupe" | "rythme" | "effets" | "son" | "garde";
export interface Decision { topic: Topic; text: string }
export const TOPICS: [Topic, string][] = [["preset", "Preset"], ["coupe", "Coupe"], ["rythme", "Rythme"], ["effets", "Effets"], ["son", "Son"], ["garde", "Contrôles"]];
export interface ClipRef { id: string; video: string; champion: string; duration?: number; events?: { kind: string; video_time: number; mine?: boolean; detail?: string | null }[] }
export interface MontagePlan {
  v: typeof PIPELINE_VERSION; key: string; preset: MontagePreset; state: MState; stats: MResult["stats"];
  /** Remarques a montrer : plans B utilises, etapes ignorees. */ notes: string[]; /** Pourquoi ce montage : une ligne par decision. */ report?: Decision[];
  /** Vrai si le plan vient du cache. */ cached?: boolean;
  /** Fichier reellement utilise (MP4 controle). */ video?: string;
}
export interface Deps {
  /** Garantit un MP4 lisible avant tout calcul et renvoie son chemin (mp4_ensure). Immediat si la video est deja controlee. */ ready?(video: string): Promise<string>;
  probe(video: string): Promise<MediaInfo>;
  /** Moments lus a l'ecran, pour une video sans donnees de partie. */ readEvents(clip: ClipRef, duration: number): Promise<MEvent[]>;
  /** Passages sonores [debut, fin] : la video sans ses silences. */ sound(video: string, db: number, min: number, duration: number): Promise<[number, number][]>;
  /** Mesures dans la video (temps de la video) et temps d'une musique. Facultatifs : sans eux, les reperes sont remplaces. */
  signals?(video: string, spans: [number, number][]): Promise<Signals>; beats?(path: string): Promise<number[]>; /** Lancers du sort Flash. */ flashes?(clip: ClipRef): number[];
  labelOf(clip: ClipRef, e: MEvent): string;
  fxDef(kind: string): FxDefLite | null; transOk(kind: string): boolean;
  /** Memoire des plans (localStorage dans l'application). */ store: { get(k: string): string | null; set(k: string, v: string): void };
}
export class Cancelled extends Error { constructor() { super("Annulé"); this.name = "Cancelled"; } }

/* ---------- cles ---------- */
function mix53(s: string, seed: number): string {   // cyrb53 : rapide, stable d'une machine a l'autre
  let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
/** Empreinte de 106 bits d'une chaine. */
export const hash = (s: string) => mix53(s, 1) + "-" + mix53(s, 2);
/** JSON dont l'ordre des cles ne depend pas de la facon dont l'objet a ete construit. */
export function stable(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(stable).join(",")}]`;
  if (x && typeof x === "object") return `{${Object.keys(x).sort().filter(k => (x as Record<string, unknown>)[k] !== undefined).map(k => JSON.stringify(k) + ":" + stable((x as Record<string, unknown>)[k])).join(",")}}`;
  return JSON.stringify(x) ?? "null";
}
/** Un clip = son chemin, sa taille et sa date : un fichier remplace sous le meme nom change d'empreinte. */
export const clipFingerprint = (video: string, m: Pick<MediaInfo, "size" | "mtime">) => hash(`${video.toLowerCase()}|${m.size}|${m.mtime}`);
/** Version d'un preset = empreinte de sa recette. Renommer, decrire ou mettre en favori ne change pas le montage, donc pas la version. */
export function presetVersion(p: MontagePreset): string {
  const { id: _i, name: _n, ico: _c, desc: _d, isFavorite: _f, autoName: _a, type: _t, export: _e, ...recipe } = p; return hash(stable(recipe));
}
export const planKey = (fingerprint: string, p: MontagePreset, events: readonly MEvent[]) => hash([fingerprint, p.id, presetVersion(p), PIPELINE_VERSION, stable(events)].join("|"));

/* ---------- cache des plans ---------- */
const CACHE = "vauto:plans", KEEP = 12;
type Entry = [string, Omit<MontagePlan, "preset" | "cached" | "video">];
function readCache(d: Deps): Entry[] { try { const a = JSON.parse(d.store.get(CACHE) ?? "[]"); return Array.isArray(a) ? a.filter(e => Array.isArray(e) && e[1]?.v === PIPELINE_VERSION && Array.isArray(e[1]?.state?.segs) && e[1].state.segs.length) : []; } catch { return []; } }

/* ---------- validation ---------- */
/** Verifie le clip et adapte la recette a ce qu'il contient. Lance une erreur lisible si la video est inutilisable. */
export function validateClip(m: MediaInfo, p: MontagePreset): { preset: MontagePreset; notes: string[] } {
  if (!(m.duration >= 1)) throw new Error("Vidéo illisible ou trop courte (1 s minimum)");
  if (!(m.width >= 16 && m.height >= 16)) throw new Error("Ce fichier ne contient pas d'image");
  const c = structuredClone(p), notes: string[] = [];
  if (!m.audio && c.auto) {
    if (c.auto.loud) { c.auto.loud = 0; notes.push("Vidéo sans son : volume non normalisé"); }
    if (c.auto.fallback === "silence") { c.auto.fallback = "auto"; notes.push("Vidéo sans son : silences non détectés"); }
  }
  return { preset: c, notes };
}

/* ---------- faits et choix du preset ---------- */
/** Ce que l'on sait d'une video avant de la monter. */
export interface Facts { duration: number; width: number; height: number; audio: boolean; /** Tes moments, par type. */ n: Record<Target, number>; /** Importance cumulee par type (WEIGHT) : un multikill compte plus que ses kills. */ w: Record<Target, number>; total: number; best: Target | null; /** Lancers du sort Flash. */ flashes: number }
const WEIGHT: Record<Target, number> = { multikill: 4, objective: 2, kill: 1, death: 1, assist: 0.3 };
export function factsOf(m: Pick<MediaInfo, "duration" | "width" | "height" | "audio">, events: readonly MEvent[], flashes = 0): Facts {
  const n = Object.fromEntries(TARGETS.map(t => [t[0], 0])) as Record<Target, number>, mine = events.filter(e => e.mine && targetOf(e.kind)); const w = { ...n }; for (const e of mine) { const k = targetOf(e.kind)!; n[k]++; w[k] += WEIGHT[k]; }
  const b = bestEvent(mine, 0, Infinity); return { duration: m.duration, width: m.width, height: m.height, audio: m.audio, n, w, total: mine.length, best: b ? targetOf(b.kind) : null, flashes };
}
const name = (k: Target) => TARGETS.find(t => t[0] === k)![1].toLowerCase(), secs = (x: number) => `${String(Math.round(x * 10) / 10).replace(".", ",")} s`;
const COMPATIBLE = 15;
/** Note un preset pour une video. Au-dessous de COMPATIBLE, il n'a rien a y monter. */
export function scorePreset(p: MontagePreset, f: Facts): { score: number; why: string[] } {
  const why: string[] = []; let s = 0; const ks = p.cut.on ? p.cut.kinds : [], hit = ks.reduce((a, k) => a + f.n[k], 0);
  if (!f.total) s += !p.cut.on || (p.auto && p.auto.fallback !== "auto" && p.auto.fallback !== "stop") ? 20 : 0;
  else if (!p.cut.on) s += 5;
  else if (!hit) s -= 60;
  else {
    s += 20 * ks.reduce((a, k) => a + f.w[k], 0) / Object.values(f.w).reduce((a, x) => a + x, 0); if (f.best && ks.includes(f.best)) { s += 30 + 8 * (TARGETS.length - ks.length); why.push(`garde ton moment le plus marquant (${name(f.best)})`); }
    if (hit > 1) why.push(`${hit} de tes ${f.total} moments`);
  }
  const t = p.cut.on && p.cut.target ? p.cut.target : 0;
  if (f.duration <= 90 && t > 90) s -= 14; if (isLong(f.duration) && hit >= 8 && t >= 90) { s += 26; why.push("assez long pour une partie entière"); }
  if (f.height > f.width) { if (p.format.on && p.format.aspect === "9:16") s += 12; else if (p.format.on) s -= 8; }
  s += Math.min(8, 2 * p.fx.filter(r => (TARGETS.some(k => k[0] === r.on) && f.n[r.on as Target] > 0) || (r.on === "flash" && f.flashes > 0)).length);
  if (p.fx.some(r => r.on === "beat") && !p.music) s -= 12;
  if (s >= COMPATIBLE && p.isFavorite) { s += 18; why.push("dans tes favoris"); } else if (s >= COMPATIBLE && p.id.startsWith("u:")) s += 3;
  return { score: s, why };
}
/** Preset le plus adapte. Favoris d'abord s'ils conviennent ; si rien ne convient, une recette est creee pour cette video. Deterministe : a egalite, l'ordre de la liste. */
export function pickPreset(list: readonly MontagePreset[], f: Facts): { preset: MontagePreset; why: string } {
  let best: { p: MontagePreset; score: number; why: string[] } | null = null;
  for (const p of list) { if (p.id === AUTO_ID) continue; const r = scorePreset(p, f); if (r.score >= COMPATIBLE && (!best || r.score > best.score + 1e-9)) best = { p, ...r }; }
  if (best) return { preset: best.p, why: `« ${best.p.name} » choisi${best.why.length ? " : " + best.why.join(", ") : ""}` };
  return { preset: tailored(f), why: f.total ? `Aucun de tes presets ne garde ce type de moment : recette créée pour ${name(f.best!)}` : "Aucun moment connu dans cette vidéo : recette simple" };
}
/** Recette generee d'apres le contenu : point de depart du type le plus proche. */
export function tailored(f: Facts): MontagePreset {
  const id = f.best === "death" ? "fails" : f.best === "objective" ? "objectifs" : f.best === "multikill" ? "multikill" : "short", p = structuredClone(TYPES.find(t => t.id === id)!.make());
  p.id = AUTO_ID; p.name = "Sur mesure"; p.ico = "🤖"; p.desc = ""; if (f.best && !p.cut.kinds.includes(f.best)) p.cut.kinds = [f.best, ...p.cut.kinds];
  p.auto = { ...defaultAuto(), ...p.auto, loud: -14, pilot: true }; return p;
}

/* ---------- pilote : la recette s'adapte ---------- */
/** Copie de la recette, ajustee a cette video. Ne retire jamais un choix de l'utilisateur : le pilote complete ou dose. */
export function adaptPreset(src: MontagePreset, f: Facts, events: readonly MEvent[], say: (t: Topic, text: string) => void, fxDef: Deps["fxDef"]): MontagePreset {
  const p = structuredClone(src), au = (p.auto ??= defaultAuto()), budget = p.cut.target > 0 ? p.cut.target : MAX_TOTAL;
  const plan = (c: MontagePreset["cut"]) => planCut(c, events as MEvent[], f.duration, [0, f.duration], MAX_TOTAL, MAX_SEGS), wanted = p.cut.on ? p.cut.kinds.reduce((a, k) => a + f.n[k], 0) : 0;
  let kept = p.cut.on ? plan(p.cut).moments : 0;
  // trop de moments pour la duree visee : des marges plus courtes en gardent davantage
  if (p.cut.on && wanted > 1 && kept < wanted * 0.8) for (const [pre, post] of [[5, 2.5], [4, 2], [3, 1.5]]) {
    if (!p.cut.auto && pre >= p.cut.pre) continue;
    const c = { ...p.cut, auto: false, pre, post }, k = plan(c).moments; if (k <= kept) continue;
    p.cut = c; kept = k; if (k >= wanted * 0.8) { break; }
  }
  if (!src.cut.auto !== !p.cut.auto || src.cut.pre !== p.cut.pre) say("rythme", `${wanted} moments pour ${budget} s : marges resserrées à ${secs(p.cut.pre)} avant et ${secs(p.cut.post)} après, ${kept} gardés`);
  else if (p.cut.on && wanted > kept && kept) say("rythme", `${kept} moments gardés sur ${wanted}, les plus marquants : durée visée ${budget} s`);
  // jamais d'image etiree ; un recadrage qui couperait plus d'un quart de l'image devient un fond flou
  const [aw, ah] = p.format.aspect.split(":").map(Number), srcR = f.width / f.height, outR = aw / ah, lost = 1 - Math.min(srcR / outR, outR / srcR);
  if (p.format.on && p.format.layout === "center" && outR >= 1 && lost > 0.25) { p.format.layout = "blur"; say("coupe", `Image ${f.width}×${f.height} dans un cadre ${p.format.aspect} : fond flouté, rien n'est coupé ni étiré`); }
  else if (p.format.on && p.format.layout === "blur" && lost < 0.02) { p.format.layout = "center"; say("coupe", `L'image a déjà le format ${p.format.aspect} : plein cadre`); }
  // effets : le pilote complete seulement ce qui manque
  const add = (l: FxRule[], text: string) => { if (p.fx.length + l.length <= 12) { p.fx.push(...l); say("effets", text); } };
  if (!p.fx.some(r => isAnchor(r.on)) && f.best) {
    if (f.best === "death") add([{ kind: "bw", on: "death", len: 1.8 }, { kind: "impact", on: "impact" }], "Noir et blanc et choc sur tes morts : la recette n'avait aucun effet sur les moments");
    else if (f.best === "multikill") add([{ kind: "flash", on: "multikill", a: 0.7 }, { kind: "impact", on: "impact" }], "Flash et choc sur tes multikills : la recette n'avait aucun effet sur les moments");
    else add([{ kind: "punch", on: "impact" }], "Zoom punch sur chaque impact : la recette n'avait aucun effet sur les moments");
  }
  if (!p.fx.some(r => r.on === "start" && (r.kind === "fadein" || r.kind === "dip"))) add([{ kind: "fadein", on: "start", len: 0.4 }], "Ouverture en fondu, image et son");
  if (!p.fx.some(r => r.on === "end" && (r.kind === "fadeout" || r.kind === "dip"))) add([{ kind: "fadeout", on: "end" }], "Fermeture en fondu, image et son");
  const perMin = kept / Math.max(10, Math.min(budget, f.duration)) * 60;
  if (perMin > 12) {
    let n = 0; for (const r of p.fx) { const d = fxDef(r.kind); if (!d || !isAnchor(r.on)) continue; if (r.a === undefined) { r.a = d.lo + (d.a - d.lo) * 0.7; n++; } if (r.cooldownMs === undefined) { r.cooldownMs = 1500; n++; } }
    if (n) say("rythme", `Montage dense (${Math.round(perMin)} moments par minute) : effets adoucis et espacés de 1,5 s`);
  }
  if (f.audio && !au.loud) { au.loud = -14; say("son", "Volume normalisé à −14 LUFS, le niveau des plateformes vidéo"); }
  if (p.music) say("son", "Musique baissée automatiquement quand le jeu ou ta voix s'entend");
  return p;
}

/* ---------- controles : coupes, plans vides, musique ---------- */
/** Retouche les passages : bords noirs ou figes retires, plans vides ecartes, plans trop courts allonges, coupes posees dans un creux du son (jamais au milieu d'un mot). */
export function refineSpans(spans: readonly [number, number][], sig: Signals, moments: readonly number[], duration: number, say: (t: Topic, text: string) => void): [number, number][] {
  const inside = (a: number, b: number) => moments.filter(t => t >= a && t <= b), dead = [...(sig.black ?? []), ...(sig.freeze ?? [])]; let empty = 0, trimmed = 0, longer = 0, calm = 0;
  const db = (t: number): number | null => { for (const [s, l] of sig.env ?? []) { const i = Math.floor((t - s) / 0.05 + 1e-6); if (i >= 0 && i < l.length) return l[i]; } return null; };
  /** Instant le plus calme autour de `t`, s'il l'est nettement plus (6 dB). */
  const quiet = (t: number, lo: number, hi: number) => { const now = db(t); if (now === null) return t; let best = t, m = now - 6; for (let x = lo; x <= hi + 1e-9; x += 0.05) { const d = db(x); if (d !== null && d < m) { m = d; best = x; } } return best; };
  const out: [number, number][] = [];
  for (const [a0, b0] of spans) {
    let a = a0, b = b0; const ms = inside(a, b), first = ms[0] ?? (a + b) / 2, last = ms[ms.length - 1] ?? (a + b) / 2;
    const lost = dead.reduce((t, [x, y]) => t + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0); if (lost > (b - a) * 0.6 && !ms.length) { empty++; continue; }
    for (const [x, y] of dead) { if (x <= a + 0.3 && y > a && y < first - 0.3) { a = y; trimmed++; } if (y >= b - 0.3 && x < b && x > last + 0.3) { b = x; trimmed++; } }
    if (b - a < 1.5) { const d = (1.5 - (b - a)) / 2; a = Math.max(0, a - d); b = Math.min(duration, b + d); longer++; }
    const qa = quiet(a, Math.max(0, a - 0.4), Math.min(a + 0.4, first - 0.8)), qb = quiet(b, Math.max(b - 0.3, last + 0.6), Math.min(duration, b + 0.6));
    if (qa < first - 0.7 || qa === a) { if (qa !== a) calm++; a = qa; } if (qb > last + 0.5 || qb === b) { if (qb !== b) calm++; b = qb; }
    const p = out[out.length - 1]; if (p && a < p[1]) a = p[1];
    if (b - a >= 0.5) out.push([a, b]);
  }
  if (empty) say("garde", `${empty} plan${empty > 1 ? "s" : ""} noir${empty > 1 ? "s" : ""} ou figé${empty > 1 ? "s" : ""} écarté${empty > 1 ? "s" : ""}`);
  if (trimmed) say("garde", "Bords noirs ou figés retirés"); if (longer) say("garde", `${longer} plan${longer > 1 ? "s" : ""} trop court${longer > 1 ? "s" : ""} allongé${longer > 1 ? "s" : ""} à 1,5 s`);
  if (calm) say("coupe", `${calm} coupe${calm > 1 ? "s" : ""} déplacée${calm > 1 ? "s" : ""} dans un creux du son, pour ne pas couper une voix`);
  return out;
}
/** Raccourcit ou rallonge la fin des plans (0,35 s au plus) pour que le plan suivant commence sur un temps de la musique. Retourne le nombre de coupes calees. */
export function alignToBeats(segs: WSeg[], beats: readonly number[], moments: readonly number[], duration: number): number {
  if (!beats.length) return 0; let n = 0; const runs = runsOf(segs);
  for (let r = 0; r + 1 < runs.length; r++) {
    const i = runs[r][runs[r].length - 1], sg = segs[i], j = i + 1, want = layoutOf(segs).starts[j], b = beats.reduce((x, y) => (Math.abs(y - want) < Math.abs(x - want) ? y : x)), d = (b - want) * sg.speed;
    if (Math.abs(b - want) > 0.35) continue; if (Math.abs(b - want) < 0.02) { n++; continue; }
    const e = sg.e + d, last = Math.max(sg.s, ...moments.filter(t => t >= sg.s && t <= sg.e)), next = segs[j].s;
    if (e > duration || e - sg.s < 0.5 || e < last + 0.4 || (next >= sg.e && e > next - 0.01)) continue;   // jamais sur un moment, ni sur le plan suivant
    sg.e = e; n++;
  }
  return n;
}
/** Dernier controle du plan : valeurs impossibles corrigees ou retirees. Retourne le nombre de corrections. */
export function tidyPlan(st: MState, duration: number): number {
  let n = 0; const ok = (...x: number[]) => x.every(Number.isFinite);
  const segs = st.segs.filter(s => ok(s.s, s.e, s.speed) && s.speed > 0 && s.e - s.s >= 0.05 && s.s < duration); n += st.segs.length - segs.length; if (segs.length) st.segs = segs;
  for (const s of st.segs) { if (s.s < 0) { s.s = 0; n++; } if (s.e > duration + 0.05) { s.e = duration; n++; } }
  const total = layoutOf(st.segs).total, fix = <T extends { s: number; e: number }>(l: T[]) => l.filter(x => { if (!ok(x.s, x.e)) { n++; return false; } if (x.s < 0) { x.s = 0; n++; } if (x.e > total + 1e-6) { x.e = total; n++; } if (x.e - x.s < 0.05) { n++; return false; } return true; });
  st.fxs = fix(st.fxs); st.txts = fix(st.txts); if (st.caps) st.caps = fix(st.caps); return n;
}
/** Bruit fort sans moment connu : passages autour des pics du son. */
export function spansFromPeaks(peaks: readonly number[], duration: number): [number, number][] {
  const out: [number, number][] = [];
  for (const t of peaks) { const a = Math.max(0, t - 2.5), b = Math.min(duration, t + 2), l = out[out.length - 1]; if (l && a <= l[1] + 1) l[1] = Math.max(l[1], b); else out.push([a, b]); }
  return out.filter(([a, b]) => b - a >= 1);
}

/* ---------- orchestrateur ---------- */
export async function autoAssemble(clip: ClipRef, preset: string | MontagePreset, d: Deps, o: { say?: (m: string) => void; cancelled?: () => boolean } = {}): Promise<MontagePlan> {
  const say = o.say ?? (() => {}), alive = () => { if (o.cancelled?.()) throw new Cancelled(); }, notes: string[] = [], report: Decision[] = [], log = (topic: Topic, text: string) => { report.push({ topic, text }); };
  let chosen = typeof preset === "string" ? getPreset(preset) : preset;
  if (!chosen) { chosen = onePreset(); notes.push(`Preset introuvable : « ${chosen.name} » utilisé à la place`); }

  say("Vérification de la vidéo…");
  if (d.ready) { clip = { ...clip, video: await d.ready(clip.video) }; alive(); }
  const info = await d.probe(clip.video); alive(); validateClip(info, chosen); const dur = info.duration;

  let events = ((clip.events ?? []) as MEvent[]).filter(e => Number.isFinite(e.video_time));
  if (!events.length && !isLong(dur)) {
    say("Lecture de ta vidéo (sorts et score)…");
    try { events = await d.readEvents(clip, dur); }
    catch (e) { alive(); notes.push("Score illisible à l'écran : aucun moment détecté"); console.error(e); }
    alive();
  }
  let flashes: number[] = []; try { flashes = d.flashes?.(clip) ?? []; } catch (e) { console.error(e); }
  const facts = factsOf(info, events, flashes.length);
  if (chosen.id === AUTO_ID) { const p = pickPreset(listPresets(), facts); chosen = { ...structuredClone(p.preset), auto: { ...defaultAuto(), ...p.preset.auto, pilot: true } }; log("preset", p.why); }
  else log("preset", `« ${chosen.name} », choisi par toi`);
  const ok = validateClip(info, chosen), pilot = !!ok.preset.auto?.pilot; notes.push(...ok.notes);

  const key = planKey(clipFingerprint(clip.video, info), ok.preset, [...events, ...flashes.map(t => ({ kind: "flash", video_time: t }) as MEvent)]), cache = readCache(d), hit = cache.find(e => e[0] === key);
  // le choix du preset est refait a chaque fois (les favoris changent) ; le reste du rapport est celui du plan garde
  if (hit) return { ...structuredClone(hit[1]), report: [...report, ...(hit[1].report ?? []).filter(x => x.topic !== "preset")], preset: chosen, notes: [...new Set([...notes, ...hit[1].notes])], cached: true, video: clip.video };

  const p = pilot ? adaptPreset(ok.preset, facts, events, log, d.fxDef) : ok.preset;
  const base: MState = { segs: [{ s: 0, e: Math.min(dur, MAX_TOTAL), speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }], fxs: [], txts: [], caps: [], look: "none", loud: 0, aspect: p.format.aspect, layout: p.format.layout, kb: { on: p.actions.visible, scale: p.actions.scale } };
  const spans = p.cut.on ? planCut(p.cut, events, dur, [0, dur], MAX_TOTAL, MAX_SEGS).spans : [], found = spans.length > 0; let fb = p.auto?.fallback ?? "auto";
  let sound: [number, number][] | undefined, soundNote: string | undefined;

  // mesures : seulement dans les passages retenus, et seulement si elles servent. Un echec laisse le montage continuer sans elles.
  const sig: Signals = { flashes }, on = (k: FxRule["on"]) => p.fx.some(r => r.on === k);
  if (d.signals && (pilot || on("impact") || on("peak_audio") || on("scene_cut") || on("beat"))) {
    say("Écoute du son et repérage des plans…");
    const zones = found ? spans.map(([a, b]) => [Math.max(0, a - 0.5), Math.min(dur, b + 0.7)] as [number, number]) : isLong(dur) ? [] : [[0, Math.min(dur, 240)] as [number, number]];
    if (zones.length) try { Object.assign(sig, await d.signals(clip.video, zones)); } catch (e) { alive(); log("garde", "Son et plans non mesurés : effets calés sur les moments du jeu"); console.error(e); }
    alive();
  }
  if (p.music && d.beats && (pilot || on("beat"))) {
    say("Recherche du rythme de la musique…");
    try {
      const b = await d.beats(p.music.path), len = p.music.dur > 0.5 ? p.music.dur : Infinity, all: number[] = [];
      for (let at = 0; at < MAX_TOTAL && b.length; at += len) { for (const t of b) if (t < len) all.push(at + t); if (!Number.isFinite(len)) break; }
      sig.beats = all; if (!all.length) log("rythme", "Pas de rythme net dans la musique : effets calés sur les pics du son");
    } catch (e) { alive(); log("garde", "Musique non analysée : effets calés sur les pics du son"); console.error(e); }
    alive();
  }
  if (!found && fb === "auto" && pilot && (sig.peaks?.length ?? 0) >= 2) {   // aucun moment connu : le pilote suit le son
    const l = spansFromPeaks(sig.peaks!, dur); if (l.reduce((t, [a, b]) => t + b - a, 0) < dur * 0.85) { sound = l; soundNote = "Aucun moment connu : passages choisis d'après les pics du son"; p.auto!.fallback = fb = "silence"; log("coupe", soundNote); }
  }
  if (!found && fb === "silence" && p.auto && !sound) {
    say("Recherche des silences…");
    try { sound = await d.sound(clip.video, p.auto.silence.db, p.auto.silence.min, dur); } catch (e) { notes.push("Silences non détectés"); console.error(e); }
    alive();
  } else if (!found && (fb === "stop" || (p.cut.on && fb === "auto" && isLong(dur)))) {
    throw new Error("Aucun moment fort trouvé dans cette vidéo. Choisis les passages à la main dans Montage, ou change « Si aucun moment » dans le preset.");
  }

  say("Construction du montage…");
  const times = events.filter(e => e.mine).map(e => e.video_time).sort((a, b) => a - b); let onBeat = 0;
  const r = applyMontage(p, base, { events, duration: dur, champion: clip.champion, maxTotal: MAX_TOTAL, maxSegs: MAX_SEGS, labelOf: e => d.labelOf(clip, e), fxDef: k => d.fxDef(k), transOk: k => d.transOk(k), sound, soundNote, signals: sig,
    ...(pilot ? { refine: (l: [number, number][]) => refineSpans(l, sig, times, dur, log), tune: (l: WSeg[]) => { onBeat = alignToBeats(l, sig.beats ?? [], times, dur); } } : {}) });
  if (onBeat) log("rythme", `${onBeat} coupe${onBeat > 1 ? "s" : ""} calée${onBeat > 1 ? "s" : ""} sur la musique`);
  const best = bestEvent(events.filter(e => e.mine), 0, Infinity);
  const shots = runsOf(r.state.segs).length;
  if (found && r.stats.moments) log("coupe", `${shots} plan${shots > 1 ? "s" : ""}, ${secs(r.stats.total)}${best && momentScore(best) > 0 ? `, autour de ton meilleur moment : ${d.labelOf(clip, best)}` : ""}`);
  for (const x of r.placed ?? []) if (x.n && !(pilot && (x.kind === "fadein" || x.kind === "fadeout") && report.some(y => y.text.startsWith(x.kind === "fadein" ? "Ouverture" : "Fermeture")))) log("effets", `${FX_SHORT[x.kind] ?? x.kind} : ${isAnchor(x.on) ? `${x.n} fois, sur ${FX_TARGETS.find(t => t[0] === x.on)?.[1] ?? x.on}${isCue(x.on) && x.on === "impact" && !sig.peaks?.length ? " (moment du jeu, son non mesuré)" : ""}` : FX_TARGETS.find(t => t[0] === x.on)?.[1] ?? ""}`);
  if (r.crowded) log("garde", `${r.crowded} effet${r.crowded > 1 ? "s" : ""} retiré${r.crowded > 1 ? "s" : ""} pour éviter un empilement`);
  const fixed = tidyPlan(r.state, dur); if (fixed) log("garde", `${fixed} timing${fixed > 1 ? "s" : ""} impossible${fixed > 1 ? "s" : ""} corrigé${fixed > 1 ? "s" : ""}`);
  for (const n of [...notes, ...r.notes]) if (!report.some(x => x.text === n)) log("garde", n);
  const plan: Entry[1] = { v: PIPELINE_VERSION, key, state: r.state, stats: r.stats, notes: [...notes, ...r.notes], report };
  try { d.store.set(CACHE, JSON.stringify([[key, plan], ...cache].slice(0, KEEP))); } catch { /* stockage plein : le plan sera recalcule */ }
  return { ...structuredClone(plan), preset: chosen, video: clip.video };
}
