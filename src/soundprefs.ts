/* Preferences des sons (clics d'interface, clavier, profils importes) : types, bornes, persistance et choix du son d'une touche. Aucun DOM ni audio ici.
   Stocke dans localStorage `vsound` (donc dans les sauvegardes) ; les fichiers importes sont dans `Sons\` (sounds.rs). */
import { findSwitch, SWITCHES } from "./switches";

export type Phase = "down" | "up";
/** Cible d'un son importe : une touche (`code:KeyA`) ou un groupe. */
export type Group = "all" | "letters" | "digits" | "space" | "enter" | "back" | "mods" | "arrows" | "other";
export const GROUPS: [Group, string][] = [["all", "Toutes les touches"], ["letters", "Lettres"], ["digits", "Chiffres"], ["space", "Espace"], ["enter", "Entrée"], ["back", "Effacer / Suppr"], ["mods", "Maj, Ctrl, Alt, Tab"], ["arrows", "Flèches"], ["other", "Autres (F1-F12, ponctuation…)"]];
export interface KeyMap { target: string; /** Sons joues a l'appui / au relacher (identifiants de sounds.rs), un au hasard s'il y en a plusieurs. */ down: string[]; up: string[] }
export interface CustomSwitch { id: string; name: string; /** Switch du catalogue pour les touches sans son importe ; "" = silence. */ base: string; maps: KeyMap[] }
export interface SoundFile { id: string; name: string }
export interface SoundPrefs {
  v: 1; /** Coupe tout d'un coup, sans perdre les reglages. */ mute: boolean;
  ui: { on: boolean; vol: number };
  key: { on: boolean; vol: number; /** Variation de hauteur, 0 a 100 %. */ vary: number; /** Demi-tons, -12 a 12. */ pitch: number; /** Son au relacher. */ up: boolean; /** Identifiant de SWITCHES ou d'un `custom`. */ sw: string };
  /** Sortie audio choisie ("" = celle de Windows). */ sink: string; sinkName: string;
  custom: CustomSwitch[]; files: SoundFile[];
}
export const SOUND_KEY = "vsound";
export const soundDefaults = (): SoundPrefs => ({ v: 1, mute: false, ui: { on: true, vol: 25 }, key: { on: false, vol: 50, vary: 35, pitch: 0, up: true, sw: SWITCHES[0].id }, sink: "", sinkName: "", custom: [], files: [] });

const n = (x: unknown, d: number, a: number, b: number) => (typeof x === "number" && Number.isFinite(x) ? Math.min(b, Math.max(a, Math.round(x))) : d);
const bool = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d), str = (x: unknown, m: number) => (typeof x === "string" ? x.trim().slice(0, m) : "");
const FILE = /^s_[0-9_]{1,38}$/, TARGET = /^code:[A-Za-z0-9]{1,24}$/;
export const validTarget = (t: unknown): t is string => typeof t === "string" && (GROUPS.some(g => g[0] === t) || TARGET.test(t));
/** Ramene n'importe quel contenu a des preferences valides : jamais d'erreur, jamais de reference vers un son absent. */
export function cleanSound(raw: unknown): SoundPrefs {
  const d = soundDefaults(), r = (raw && typeof raw === "object" ? raw : {}) as any, files: SoundFile[] = [], custom: CustomSwitch[] = [];
  for (const f of Array.isArray(r.files) ? r.files : []) if (files.length < 200 && FILE.test(f?.id) && !files.some(x => x.id === f.id)) files.push({ id: f.id, name: str(f.name, 60) || "Son" });
  const known = (l: unknown) => [...new Set((Array.isArray(l) ? l : []).filter((x): x is string => files.some(f => f.id === x)))].slice(0, 8);
  for (const c of Array.isArray(r.custom) ? r.custom : []) {
    if (custom.length >= 30 || !/^u-[a-z0-9]{1,24}$/.test(c?.id) || custom.some(x => x.id === c.id)) continue;
    const maps: KeyMap[] = []; for (const m of Array.isArray(c.maps) ? c.maps : []) if (validTarget(m?.target) && !maps.some(x => x.target === m.target) && maps.length < 120) maps.push({ target: m.target, down: known(m.down), up: known(m.up) });
    custom.push({ id: c.id, name: str(c.name, 40) || "Mon switch", base: findSwitch(c.base) ? c.base : c.base === "" ? "" : d.key.sw, maps });
  }
  const sw = str(r.key?.sw, 40), k = r.key ?? {};
  return { v: 1, mute: bool(r.mute, false), ui: { on: bool(r.ui?.on, d.ui.on), vol: n(r.ui?.vol, d.ui.vol, 0, 100) },
    key: { on: bool(k.on, d.key.on), vol: n(k.vol, d.key.vol, 0, 100), vary: n(k.vary, d.key.vary, 0, 100), pitch: n(k.pitch, 0, -12, 12), up: bool(k.up, true), sw: findSwitch(sw) || custom.some(c => c.id === sw) ? sw : d.key.sw },
    sink: str(r.sink, 300), sinkName: str(r.sinkName, 120), custom, files };
}
export function readSound(json: string | null): SoundPrefs { try { return cleanSound(JSON.parse(json ?? "null")); } catch { return soundDefaults(); } }

/** Groupe d'une touche physique (`KeyboardEvent.code`). */
export function groupOf(code: string): Group {
  if (/^Key[A-Z]$/.test(code)) return "letters"; if (/^(Digit|Numpad)\d$/.test(code)) return "digits"; if (code === "Space") return "space"; if (code === "Enter" || code === "NumpadEnter") return "enter";
  if (code === "Backspace" || code === "Delete") return "back"; if (/^(Shift|Control|Alt|Meta)(Left|Right)$/.test(code) || code === "Tab" || code === "CapsLock") return "mods"; if (/^Arrow/.test(code)) return "arrows"; return "other";
}
/** Grandes touches : son plus grave. */
export const isBig = (code: string) => /^(Space|Enter|NumpadEnter|Backspace|Tab|CapsLock|Shift(Left|Right))$/.test(code);
export type Choice = { file: string } | { sw: string } | null;
/** Son d'une touche : la touche exacte, puis son groupe, puis « toutes », puis le switch de base. Null = silence. `rnd` : 0..1. */
export function chooseSound(p: SoundPrefs, code: string, phase: Phase, rnd = 0): Choice {
  if (p.mute || !p.key.on || (phase === "up" && !p.key.up)) return null;
  const c = p.custom.find(x => x.id === p.key.sw); if (!c) return { sw: findSwitch(p.key.sw) ? p.key.sw : SWITCHES[0].id };
  for (const t of [`code:${code}`, groupOf(code), "all"]) { const l = c.maps.find(m => m.target === t)?.[phase]; if (l?.length) return { file: l[Math.min(l.length - 1, Math.floor(rnd * l.length))] }; }
  // une touche qui a un son a l'appui mais pas au relacher reste muette au relacher : pas de melange de deux claviers
  if (phase === "up" && chooseSound(p, code, "down") && "file" in chooseSound(p, code, "down")!) return null;
  return c.base ? { sw: c.base } : null;
}
/** Vitesse de lecture : hauteur choisie + variation au hasard (`rnd` 0..1), au plus ±2 demi-tons. */
export const rateFor = (p: SoundPrefs, rnd: number) => 2 ** ((p.key.pitch + (rnd * 2 - 1) * 2 * (p.key.vary / 100)) / 12);
/** Volume 0..1 percu regulierement. */
export const gainFor = (vol: number) => (Math.min(100, Math.max(0, vol)) / 100) ** 2;

/* ---------- modifications (retournent une copie validee) ---------- */
export const newSwitchId = (p: SoundPrefs, seed = Date.now()) => { let i = seed; while (p.custom.some(c => c.id === `u-${i.toString(36)}`)) i++; return `u-${i.toString(36)}`; };
export const addSwitch = (p: SoundPrefs, name: string, base = p.key.sw): SoundPrefs => { const id = newSwitchId(p); return cleanSound({ ...p, custom: [...p.custom, { id, name, base: findSwitch(base) ? base : SWITCHES[0].id, maps: [] }], key: { ...p.key, sw: id } }); };
export const removeSwitch = (p: SoundPrefs, id: string): SoundPrefs => cleanSound({ ...p, custom: p.custom.filter(c => c.id !== id), key: { ...p.key, sw: p.key.sw === id ? p.custom.find(c => c.id === id)?.base || SWITCHES[0].id : p.key.sw } });
export function assign(p: SoundPrefs, id: string, target: string, phase: Phase, files: string[]): SoundPrefs {
  if (!validTarget(target)) return p;
  return cleanSound({ ...p, custom: p.custom.map(c => { if (c.id !== id) return c; const m = c.maps.find(x => x.target === target) ?? { target, down: [], up: [] }, next = { ...m, [phase]: files }; return { ...c, maps: [...c.maps.filter(x => x.target !== target), ...(next.down.length || next.up.length ? [next] : [])] }; }) });
}
/** Retire un fichier de la bibliotheque et de toutes les touches. */
export const removeFile = (p: SoundPrefs, id: string): SoundPrefs => cleanSound({ ...p, files: p.files.filter(f => f.id !== id) });
