/* Planification des clips : marges selon le type de moment, plages fusionnees, noms automatiques. Fonctions pures (testees sous Node). */
export type RollMode = "manual" | "short" | "std" | "long" | "auto";
export interface Roll { pre: number; post: number }
export interface EvLike { kind: string; video_time: number; mine?: boolean; detail?: string | null }

/** Modes de marge proposes dans le panneau « Moments forts » (« Manuel » = les champs Avant / Après, comportement historique). */
export const ROLL_MODES: [RollMode, string][] = [
  ["manual", "Manuel"], ["short", "Court · 4 s / 2 s"], ["std", "Standard · 8 s / 4 s"], ["long", "Long · 15 s / 8 s"], ["auto", "Auto · selon le moment"]];
export const PRESET_ROLL: Record<"short" | "std" | "long", Roll> = { short: { pre: 4, post: 2 }, std: { pre: 8, post: 4 }, long: { pre: 15, post: 8 } };
export const MAX_ROLL = 60;
const cl = (n: number, d: number) => (Number.isFinite(n) ? Math.min(MAX_ROLL, Math.max(0, n)) : d);

/** Marge conseillee : un kill se joue vite ; un multikill remonte au premier kill ; un objectif demande plus de contexte. */
export function autoRoll(kind: string, detail?: string | null): Roll {
  switch (kind) {
    case "kill": return { pre: 6, post: 3 };
    case "assist": return { pre: 5, post: 3 };
    case "death": return { pre: 8, post: 2 };
    case "multikill": { const n = Math.min(5, Math.max(2, parseInt(detail ?? "", 10) || 2)); return { pre: 6 + 4 * (n - 1), post: 5 }; }
    case "baron": return { pre: 18, post: 8 };
    case "dragon": case "herald": return { pre: 15, post: 8 };
    case "turret": case "inhibitor": return { pre: 8, post: 4 };
    default: return { ...PRESET_ROLL.std };
  }
}
/** Marge a appliquer : preset fixe, saisie manuelle, ou conseil automatique selon le moment (`ev` absent : Standard). */
export function rollFor(mode: RollMode, manual: Roll, ev?: Pick<EvLike, "kind" | "detail">): Roll {
  const r = mode === "manual" ? manual : mode === "auto" ? (ev ? autoRoll(ev.kind, ev.detail) : PRESET_ROLL.std) : PRESET_ROLL[mode];
  return { pre: cl(r.pre, 8), post: cl(r.post, 4) };
}
/** Plage [debut, fin] autour de `t`, bornee a la video. */
export function spanOf(t: number, r: Roll, dur: number): [number, number] {
  const d = Number.isFinite(dur) && dur > 0 ? dur : Infinity;
  return [Math.max(0, t - r.pre), Math.min(d, t + r.post)];
}

export interface Span<T = undefined> { a: number; b: number; v: T }
/** Fusionne les plages qui se chevauchent ou se touchent a moins de `gap` s ; une fusion ne depasse jamais `maxLen` s. Miroir de `merge_named` (clip.rs) :
 *  l'etiquette de la premiere plage est conservee. */
export function mergeSpans<T>(list: Span<T>[], gap = 1, maxLen = 300): Span<T>[] {
  const v = list.filter(s => Number.isFinite(s.a) && Number.isFinite(s.b) && s.b > s.a).sort((x, y) => x.a - y.a);
  const out: Span<T>[] = [];
  for (const s of v) {
    const l = out[out.length - 1];
    if (l && s.a <= l.b + gap && Math.max(s.b, l.b) - l.a <= maxLen) l.b = Math.max(l.b, s.b); else out.push({ ...s });
  }
  return out;
}

/** « 12m30 » : repere de temps lisible et sans caractere interdit dans un nom de fichier. */
export const mmss = (t: number) => { const s = Math.max(0, Math.round(t)); return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}`; };

const RANK: Record<string, number> = { multikill: 9, baron: 8, kill: 7, dragon: 6, herald: 5, inhibitor: 4, turret: 3, assist: 2, death: 1 };
/** Importance d'un moment (les tiens d'abord, un multikill pese plus avec sa taille). */
export const momentScore = (e: EvLike) => (RANK[e.kind] ?? 0) + (e.mine ? 20 : 0) + (e.kind === "multikill" ? (parseInt(e.detail ?? "", 10) || 0) / 10 : 0);
/** Moment le plus marquant de la plage [a, b] (les tiens d'abord), ou null. */
export function bestEvent<E extends EvLike>(evs: E[], a: number, b: number): E | null {
  let best: E | null = null, bs = -1;
  for (const e of evs) {
    if (e.video_time < a - 0.01 || e.video_time > b + 0.01) continue;
    const s = momentScore(e);
    if (s > bs) { best = e; bs = s; }
  }
  return best;
}
/** Nom propose : « Ahri - Triple kill - 0m31 » (champion, moment, repere) ; sans moment : « Ahri - 0m31 (15 s) ». */
export function clipName(champion: string, a: number, b: number, ev: { title: string; sub?: string; t: number } | null): string {
  const who = champion.trim();
  const sub = ev?.sub && !ev.sub.includes("·") && ev.sub.length <= 24 ? ` ${ev.sub}` : "";
  const parts = ev ? [who, `${ev.title}${sub}`, mmss(ev.t)] : [who, `${mmss(a)} (${Math.round(b - a)} s)`];
  return parts.filter(Boolean).join(" - ");
}
