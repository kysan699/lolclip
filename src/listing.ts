/* Recherche, filtres et tri des listes (Parties, Clips) : logique PURE, testee sous Node. */
import { fold } from "./cmd";
import { tagText } from "./highlights";

export interface GameRow { champion: string; title?: string | null; started_at: number; duration: number; kills: number; deaths: number; assists: number;
  result?: string | null; favorite?: boolean; recovered?: boolean; imported?: boolean; size?: number }
export interface ClipRow { name: string; created: number; size: number; short: boolean; highlight?: import("./highlights").Highlight | null }

export type GameFilter = "all" | "win" | "lose" | "fav";
export type GameSort = "new" | "old" | "long" | "big" | "kda";
export type ClipKind = "all" | "clip" | "short";
export type ClipSort = "new" | "big" | "name";
export const GAME_FILTERS: [GameFilter, string][] = [["all", "Toutes"], ["win", "Victoires"], ["lose", "Défaites"], ["fav", "★ Favoris"]];
export const GAME_SORTS: [GameSort, string][] = [["new", "Plus récentes"], ["old", "Plus anciennes"], ["long", "Plus longues"], ["big", "Plus lourdes"], ["kda", "Meilleur KDA"]];
export const CLIP_KINDS: [ClipKind, string][] = [["all", "Tous"], ["clip", "Clips"], ["short", "Shorts"]];
export const CLIP_SORTS: [ClipSort, string][] = [["new", "Plus récents"], ["big", "Plus lourds"], ["name", "Nom (A → Z)"]];

export const kda = (g: { kills: number; deaths: number; assists: number }) => (g.kills + g.assists) / Math.max(1, g.deaths);

/** Tous les mots saisis doivent se trouver dans le texte (sans tenir compte des accents ni de la casse). */
export function matches(query: string, text: string): boolean {
  const t = fold(text);
  return fold(query).split(/\s+/).filter(Boolean).every(w => t.includes(w));
}

const dayText = (ts: number) => new Date(ts * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
/** Texte cherchable d'une partie : champion, nom donne, date (« 29 decembre »), resultat. */
export const gameText = (g: GameRow) => [g.champion, g.title ?? "", dayText(g.started_at), g.result === "Win" ? "victoire" : g.result === "Lose" ? "défaite" : "", g.recovered ? "récupérée" : "", g.imported ? "importée" : ""].join(" ");

export function pickGames<T extends GameRow>(games: readonly T[], q: string, f: GameFilter, s: GameSort): T[] {
  const keep = games.filter(g => (f === "all" || (f === "fav" ? !!g.favorite : g.result === (f === "win" ? "Win" : "Lose"))) && matches(q, gameText(g)));
  const by: Record<GameSort, (a: T, b: T) => number> = {
    new: (a, b) => b.started_at - a.started_at, old: (a, b) => a.started_at - b.started_at, long: (a, b) => b.duration - a.duration,
    big: (a, b) => (b.size ?? 0) - (a.size ?? 0), kda: (a, b) => kda(b) - kda(a),
  };
  return keep.sort((a, b) => by[s](a, b) || b.started_at - a.started_at);
}

export function pickClips<T extends ClipRow>(clips: readonly T[], q: string, k: ClipKind, s: ClipSort): T[] {
  const keep = clips.filter(c => (k === "all" || (k === "short") === c.short) && matches(q, `${c.name} ${dayText(c.created)} ${tagText(c.highlight)}`));
  const by: Record<ClipSort, (a: T, b: T) => number> = {
    new: (a, b) => b.created - a.created, big: (a, b) => b.size - a.size, name: (a, b) => a.name.localeCompare(b.name, "fr", { numeric: true }),
  };
  return keep.sort(by[s]);
}

/** « 2,4 Go », « 350 Mo », « 12 Ko » (unites de l'Explorateur Windows). */
export function bytes(n: number): string {
  const f = (v: number) => v.toLocaleString("fr-FR", { maximumFractionDigits: v < 10 ? 1 : 0 });
  if (!(n > 0)) return "0 Mo";
  if (n >= 1024 ** 3) return `${f(n / 1024 ** 3)} Go`;
  if (n >= 1024 ** 2) return `${f(n / 1024 ** 2)} Mo`;
  return `${f(Math.max(1, n / 1024))} Ko`;
}
