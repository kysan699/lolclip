/* Pipeline du montage automatique : clip + preset -> plan de montage (la timeline que l'editeur ouvre telle quelle).
   1. validation du clip et plans B ; 2. cle de cache deterministe ; 3. plan construit par `applyMontage` (meme moteur que le bouton « Appliquer »).
   Le rendu final est fait par la file d'attente (renderqueue.ts). Aucun DOM ni commande Tauri ici : tout passe par `Deps`, donc testable sous Node. */
import { applyMontage, isLong, onePreset, planCut, type FxDefLite, type MEvent, type MontagePreset, type MResult, type MState } from "./montage";
import { getPreset } from "./presetstore";

/** A augmenter des que le resultat d'un meme preset sur un meme clip change : tous les caches sont alors ignores. */
export const PIPELINE_VERSION = 2;
export const MAX_TOTAL = 180, MAX_SEGS = 30;

export interface MediaInfo { size: number; mtime: number; duration: number; width: number; height: number; fps: number; audio: boolean }
export interface ClipRef { id: string; video: string; champion: string; duration?: number; events?: { kind: string; video_time: number; mine?: boolean; detail?: string | null }[] }
export interface MontagePlan {
  v: typeof PIPELINE_VERSION; key: string; preset: MontagePreset; state: MState; stats: MResult["stats"];
  /** Remarques a montrer : plans B utilises, etapes ignorees. */ notes: string[];
  /** Vrai si le plan vient du cache. */ cached?: boolean;
  /** Fichier reellement utilise (MP4 controle). */ video?: string;
}
export interface Deps {
  /** Garantit un MP4 lisible avant tout calcul et renvoie son chemin (mp4_ensure). Immediat si la video est deja controlee. */ ready?(video: string): Promise<string>;
  probe(video: string): Promise<MediaInfo>;
  /** Moments lus a l'ecran, pour une video sans donnees de partie. */ readEvents(clip: ClipRef, duration: number): Promise<MEvent[]>;
  /** Passages sonores [debut, fin] : la video sans ses silences. */ sound(video: string, db: number, min: number, duration: number): Promise<[number, number][]>;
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

/* ---------- orchestrateur ---------- */
export async function autoAssemble(clip: ClipRef, presetId: string, d: Deps, o: { say?: (m: string) => void; cancelled?: () => boolean } = {}): Promise<MontagePlan> {
  const say = o.say ?? (() => {}), alive = () => { if (o.cancelled?.()) throw new Cancelled(); }, notes: string[] = [];
  let chosen = getPreset(presetId);
  if (!chosen) { chosen = onePreset(); notes.push(`Preset introuvable : « ${chosen.name} » utilisé à la place`); }

  say("Vérification de la vidéo…");
  if (d.ready) { clip = { ...clip, video: await d.ready(clip.video) }; alive(); }
  const info = await d.probe(clip.video); alive();
  const ok = validateClip(info, chosen), p = ok.preset, dur = info.duration; notes.push(...ok.notes);

  let events = ((clip.events ?? []) as MEvent[]).filter(e => Number.isFinite(e.video_time));
  if (!events.length && !isLong(dur)) {
    say("Lecture de ta vidéo (sorts et score)…");
    try { events = await d.readEvents(clip, dur); }
    catch (e) { alive(); notes.push("Score illisible à l'écran : aucun moment détecté"); console.error(e); }
    alive();
  }

  const key = planKey(clipFingerprint(clip.video, info), p, events), cache = readCache(d), hit = cache.find(e => e[0] === key);
  if (hit) return { ...structuredClone(hit[1]), preset: chosen, notes: [...new Set([...notes, ...hit[1].notes])], cached: true, video: clip.video };

  const base: MState = { segs: [{ s: 0, e: Math.min(dur, MAX_TOTAL), speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }], fxs: [], txts: [], caps: [], look: "none", loud: 0, aspect: p.format.aspect, layout: p.format.layout, kb: { on: p.actions.visible, scale: p.actions.scale } };
  const found = p.cut.on && planCut(p.cut, events, dur, [0, dur], MAX_TOTAL, MAX_SEGS).spans.length > 0, fb = p.auto?.fallback ?? "auto";
  let sound: [number, number][] | undefined;
  if (!found && fb === "silence" && p.auto) {
    say("Recherche des silences…");
    try { sound = await d.sound(clip.video, p.auto.silence.db, p.auto.silence.min, dur); } catch (e) { notes.push("Silences non détectés"); console.error(e); }
    alive();
  } else if (!found && (fb === "stop" || (p.cut.on && fb === "auto" && isLong(dur)))) {
    throw new Error("Aucun moment fort trouvé dans cette vidéo. Choisis les passages à la main dans Montage, ou change « Si aucun moment » dans le preset.");
  }

  say("Construction du montage…");
  const r = applyMontage(p, base, { events, duration: dur, champion: clip.champion, maxTotal: MAX_TOTAL, maxSegs: MAX_SEGS, labelOf: e => d.labelOf(clip, e), fxDef: k => d.fxDef(k), transOk: k => d.transOk(k), sound });
  const plan: Entry[1] = { v: PIPELINE_VERSION, key, state: r.state, stats: r.stats, notes: [...notes, ...r.notes] };
  try { d.store.set(CACHE, JSON.stringify([[key, plan], ...cache].slice(0, KEEP))); } catch { /* stockage plein : le plan sera recalcule */ }
  return { ...structuredClone(plan), preset: chosen, video: clip.video };
}
