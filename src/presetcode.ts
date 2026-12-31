/* Code de preset : une recette de montage dans un texte court, a coller dans un message.
   Forme : LCP<version>!<recette>!<controle>. Recette = ecart avec BASE, compresse (deflate) puis ecrit en lettres, chiffres, « + » et « - »
   (aucun caractere que Discord ou WhatsApp met en forme). Controle = CRC-32 en 7 caracteres : un code coupe ou modifie est refuse.
   Jamais dans un code : la musique (chemin d'un fichier du PC), l'identifiant interne. Aucun DOM ici : testable sous Node. */
import { presetVersion } from "./autoassemble";
import { FX_TARGETS, sanitizePreset, shareable, type MontagePreset } from "./montage";
import { isBuiltin } from "./presetstore";

export const CODE_VERSION = 1, MAX_CODE = 6000;
const MAX_JSON = 64_000, MAX_TEXT = 30_000;

/** Valeurs de depart du format 1. FIGEES : un code ne contient que les ecarts, donc changer ceci changerait tous les codes deja partages.
 *  (volontairement separe de `blankPreset`, qui peut evoluer) */
const BASE: Record<string, unknown> = {
  v: 1, name: "", ico: "⚡", desc: "", format: { on: true, aspect: "9:16", layout: "blur" },
  cut: { on: true, kinds: ["kill", "multikill"], auto: true, pre: 6, post: 3, gap: 2, target: 45, scope: "video" },
  speed: { on: false, kinds: ["multikill"], mode: "slow", factor: 0.5 }, zoom: { on: false, kinds: [], z1: 1.25 }, spot: { on: false, kinds: [] },
  fx: [], trans: { on: true, kind: "fade", dur: 0.4 }, actions: { on: false, visible: true, scale: 100 },
  title: { on: false, text: "{champion} · {moment}", dur: 3 }, export: false,
};
const OPTIONAL = ["type", "auto", "frame", "overlay"];
type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function diff(x: Obj, base: Obj): Obj {
  const out: Obj = {};
  for (const k of Object.keys(base)) {
    if (isObj(base[k]) && isObj(x[k])) { const d = diff(x[k] as Obj, base[k] as Obj); if (Object.keys(d).length) out[k] = d; }
    else if (!same(x[k], base[k])) out[k] = x[k];
  }
  return out;
}
function merge(d: Obj, base: Obj): Obj {
  const out: Obj = {};
  for (const k of Object.keys(base)) out[k] = !Object.hasOwn(d, k) ? structuredClone(base[k]) : isObj(base[k]) && isObj(d[k]) ? merge(d[k] as Obj, base[k] as Obj) : d[k];
  return out;
}

/* ---------- texte <-> octets ---------- */
const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-";
function toText(b: Uint8Array): string {
  let out = "", bits = 0, n = 0;
  for (const x of b) { bits = (bits << 8) | x; n += 8; while (n >= 6) { n -= 6; out += ABC[(bits >> n) & 63]; } bits &= (1 << n) - 1; }
  return n ? out + ABC[(bits << (6 - n)) & 63] : out;
}
function toBytes(s: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(Math.floor(s.length * 6 / 8)); let bits = 0, n = 0, i = 0;
  for (const c of s) { bits = (bits << 6) | ABC.indexOf(c); n += 6; if (n >= 8) { n -= 8; out[i++] = (bits >> n) & 255; } bits &= (1 << n) - 1; }
  return out;
}
function crc(s: string): string {
  let c = ~0;
  for (let i = 0; i < s.length; i++) { c ^= s.charCodeAt(i); for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return (~c >>> 0).toString(36).toUpperCase().padStart(7, "0");
}
/** Passe `b` dans un (de)compresseur ; s'arrete des que la sortie depasse `max` : un petit code ne peut pas remplir la memoire. */
async function pipe(b: Uint8Array<ArrayBuffer>, t: GenericTransformStream, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const w = t.writable.getWriter(); void w.write(b).catch(() => { /* signale a la lecture */ }); void w.close().catch(() => { /* idem */ });
  const r = (t.readable as ReadableStream<Uint8Array>).getReader(), parts: Uint8Array[] = []; let n = 0;
  for (;;) {
    const { done, value } = await r.read(); if (done) break;
    n += value.length; if (n > max) { void r.cancel().catch(() => { /* deja ferme */ }); throw new Error("trop grand"); } parts.push(value);
  }
  const out = new Uint8Array(n); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out;
}

/* ---------- ecriture ---------- */
/** Code de `p`. `favorite` : l'etoile fait partie du code (faux par defaut : c'est un choix personnel). */
export async function encodePreset(p: MontagePreset, o: { favorite?: boolean } = {}): Promise<string> {
  const c = shareable(p) as unknown as Obj, r = diff(c, BASE); for (const k of OPTIONAL) if (c[k] !== undefined) r[k] = c[k];
  const body = { r, ...(o.favorite ? { f: 1 } : {}), ...(p.music ? { m: 1 } : {}) };
  const head = `LCP${CODE_VERSION}!${toText(await pipe(new TextEncoder().encode(JSON.stringify(body)), new CompressionStream("deflate-raw"), MAX_JSON))}`;
  return `${head}!${crc(head)}`;
}

/* ---------- lecture ---------- */
export type CodeError = "vide" | "inconnu" | "long" | "coupe" | "abime" | "recent" | "invalide";
const WHY: Record<CodeError, string> = {
  vide: "Colle un code de preset.", inconnu: "Ce texte n'est pas un code de preset. Un code commence par « LCP1! ».", long: "Ce texte est trop long pour être un code de preset.",
  coupe: "Ce code est incomplet : il manque la fin. Copie-le en entier.", abime: "Ce code est abîmé : au moins un caractère a changé. Demande-le de nouveau.",
  recent: "Ce code vient d'une version plus récente de LoL Clip. Mets l'application à jour.", invalide: "Ce code est lisible, mais la recette qu'il contient n'est pas valable.",
};
export interface Decoded { ok: true; preset: MontagePreset; /** L'etoile etait dans le code. */ favorite: boolean; /** Valeurs corrigees, elements ignores. */ notes: string[] }
export type Decode = Decoded | { ok: false; code: CodeError; text: string };
const no = (code: CodeError): Decode => ({ ok: false, code, text: WHY[code] });

/** Verifie les types de tout ce que le format connait. Faux : la recette est refusee en bloc plutot que devinee. */
function typed(x: Obj, base: Obj): boolean {
  return Object.keys(base).every(k => {
    const a = x[k], b = base[k];
    if (Array.isArray(b)) return Array.isArray(a) && a.length <= 40 && a.every(e => (k === "fx" ? isObj(e) && typeof e.kind === "string" && typeof e.on === "string" : typeof e === "string"));
    if (isObj(b)) return isObj(a) && typed(a, b);
    return typeof a === typeof b && (typeof a !== "number" || Number.isFinite(a));
  });
}
/** Nombre de valeurs que `sanitizePreset` a du ramener dans ses bornes. */
function fixed(raw: Obj, clean: Obj): number {
  let n = 0;
  for (const k of Object.keys(raw)) {
    if (k === "fx" || !(k in clean)) continue;
    if (isObj(raw[k]) && isObj(clean[k])) n += fixed(raw[k] as Obj, clean[k] as Obj); else if (!same(raw[k], clean[k])) n++;
  }
  return n;
}
function check(raw: Obj, favorite: boolean, music: boolean): Decode {
  const notes: string[] = [], name = typeof raw.name === "string" ? raw.name.trim() : "", rest = raw;
  if (!name || !typed({ ...rest, name }, BASE) || rest.v !== 1) return no("invalide");
  // un moment inconnu ne doit pas devenir « kill » en silence : la regle est retiree et annoncee
  const all = rest.fx as { kind: string; on: string }[], fx = all.filter(r => FX_TARGETS.some(t => t[0] === r.on));
  const clean = sanitizePreset({ ...rest, name, fx }); if (!clean) return no("invalide");
  delete clean.autoName;
  const lost = all.length - clean.fx.length, n = fixed({ ...rest, name }, clean as unknown as Obj) + clean.fx.filter((r, i) => lost === 0 && Object.keys(r).some(k => (r as unknown as Obj)[k] !== (all[i] as unknown as Obj)[k])).length;
  if (lost) notes.push(lost > 1 ? `${lost} règles non reconnues : retirées.` : "1 règle non reconnue : retirée.");
  if (n) notes.push(n > 1 ? `${n} valeurs hors limites : ramenées à une valeur permise.` : "1 valeur hors limites : ramenée à une valeur permise.");
  if (music) notes.push("Ce preset avait une musique. Elle n'est pas dans le code : ajoute la tienne après l'import.");
  return { ok: true, preset: clean, favorite, notes };
}
/** Lit un code (ou l'ancien texte JSON du bouton « Copier »). Ne lance jamais d'erreur et n'enregistre rien. */
export async function decodePreset(text: string): Promise<Decode> {
  const src = text.trim(); if (!src) return no("vide"); if (src.length > MAX_TEXT) return no("long");
  if (src.startsWith("{")) {   // ancien format, sans controle
    let raw: unknown; try { raw = JSON.parse(src); } catch { return no("coupe"); }
    if (!isObj(raw) || typeof raw.name !== "string" || !isObj(raw.cut)) return no("inconnu");
    const r = merge(raw, BASE); for (const k of OPTIONAL) if (raw[k] !== undefined) r[k] = raw[k];
    if (Array.isArray(r.fx)) r.fx = r.fx.map(f => (isObj(f) && f.on === undefined ? { ...f, on: f.anchorEvent } : f));
    return check(r, false, !!raw.music);
  }
  // les messageries ajoutent des retours a la ligne, des espaces invisibles ou des accents graves
  const m = /LCP(\d{1,3})!([A-Za-z0-9+-]*)(?:!([0-9A-Z]{7}))?/.exec(src.replace(/[\s`\u200B-\u200D\u2060\uFEFF]/g, ""));
  if (!m || m[1] === "0") return no("inconnu");
  if (Number(m[1]) > CODE_VERSION) return no("recent");
  if (!m[3]) return no("coupe");
  if (m[2].length > MAX_CODE) return no("long");
  if (crc(`LCP${m[1]}!${m[2]}`) !== m[3]) return no("abime");
  try {
    const x: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await pipe(toBytes(m[2]), new DecompressionStream("deflate-raw"), MAX_JSON)));
    if (!isObj(x) || !isObj(x.r)) return no("invalide");
    const raw = merge(x.r, BASE); for (const k of OPTIONAL) if (Object.hasOwn(x.r, k)) raw[k] = x.r[k];
    return check(raw, x.f === 1, x.m === 1);
  } catch { return no("invalide"); }
}

/* ---------- deja chez moi ? ---------- */
/** same : meme recette deja presente · name : nom deja pris par une autre recette · none : rien. Un code n'a pas d'identifiant : deux presets ne peuvent pas se marcher dessus par la. */
export interface Clash { kind: "none" | "same" | "name"; with?: MontagePreset; /** `with` peut etre remplace (preset a toi, pas un integre). */ canReplace: boolean }
const plain = (s: string) => s.trim().replace(/\s+/g, " ").toLocaleLowerCase("fr");
export function findClash(p: MontagePreset, list: readonly MontagePreset[]): Clash {
  const v = presetVersion(p), named = list.filter(x => plain(x.name) === plain(p.name)), own = (x: MontagePreset) => !isBuiltin(x.id);
  const bare = (x: MontagePreset) => { const { music: _m, ...r } = x; return presetVersion(r as MontagePreset); };   // la musique n'est jamais dans un code
  const eq = [...named, ...list].find(x => presetVersion(x) === v || bare(x) === v); if (eq) return { kind: "same", with: eq, canReplace: false };
  const w = named.find(own) ?? named[0]; return w ? { kind: "name", with: w, canReplace: own(w) } : { kind: "none", canReplace: false };
}
