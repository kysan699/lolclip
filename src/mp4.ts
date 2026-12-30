/* Replays toujours en MP4 : etat de la conversion faite par `normalize.rs` (surveillance du dossier, verification, archivage), et adresse de lecture
   des videos. Aucune decision ici : l'interface affiche, annule, relance. */
import { convertFileSrc } from "@tauri-apps/api/core";

export type Mp4Status = "attente" | "conversion" | "pret" | "erreur";
export interface Mp4Item { name: string; src: string; status: Mp4Status; /** 0 a 1. */ pct: number | null; text: string; /** MP4 pret a lire. */ path: string | null }
export const MP4_LABEL: Record<Mp4Status, string> = { attente: "En attente", conversion: "Conversion", pret: "Prêt en MP4", erreur: "Échec" };
/** Formats acceptes a l'import (les memes que `VIDEO_EXT` de normalize.rs). */
export const VIDEO_EXT = ["mp4", "mov", "webm", "mkv", "m4v", "avi", "flv", "ts", "m2ts", "mts", "wmv", "mpg", "mpeg", "3gp"];

const low = (s: string) => s.toLowerCase();
/** Fichiers devenus prets entre deux etats. */
export const newlyReady = (a: readonly Mp4Item[], b: readonly Mp4Item[]) => b.filter(x => x.status === "pret" && !a.some(y => y.src === x.src && y.status === "pret" && y.path === x.path));
/** Fichiers dont l'echec vient d'arriver. */
export const newlyFailed = (a: readonly Mp4Item[], b: readonly Mp4Item[]) => b.filter(x => x.status === "erreur" && !a.some(y => y.src === x.src && y.status === "erreur"));

/* ---------- adresse de lecture ---------- */
const revs = new Map<string, number>();
/** Le contenu de ce fichier a change sous le meme nom : la prochaine lecture ne doit pas venir de la memoire du navigateur. */
export function bumpVideo(path: string) { revs.set(low(path), (revs.get(low(path)) ?? 0) + 1); }
/** Adresse d'une video du disque pour <video> / <audio>. A utiliser partout a la place de `convertFileSrc`. */
export const videoUrl = (path: string) => { const n = revs.get(low(path)); return convertFileSrc(path) + (n ? `?r=${n}` : ""); };

/** Mediatheque enregistree (JSON) : un media converti garde sa place sous son nouveau chemin. Renvoie le texte d'origine si rien ne change. */
export function movePaths(json: string, l: readonly Mp4Item[]): string {
  const to = new Map(l.filter(x => x.status === "pret" && x.path && low(x.path) !== low(x.src)).map(x => [low(x.src), x.path!])); if (!to.size) return json;
  let hit = false; try { const v = JSON.parse(json, (_k, x) => { const n = typeof x === "string" ? to.get(low(x)) : undefined; if (n) hit = true; return n ?? x; }); return hit ? JSON.stringify(v) : json; } catch { return json; }
}

/* ---------- bandeau ---------- */
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
/** Ce qui merite d'etre montre : le travail en cours et les echecs. Un fichier pret est deja dans la liste : seulement une notification. */
export const shown = (l: readonly Mp4Item[]) => { const k = { conversion: 0, erreur: 1, attente: 2, pret: 9 }; return l.filter(x => x.status !== "pret").sort((a, b) => k[a.status] - k[b.status]); };
export function mp4Html(l: readonly Mp4Item[], max = 4): string {
  const v = shown(l); if (!v.length) return "";
  return `<section class="m4" aria-label="Conversion des vidéos en MP4">${v.slice(0, max).map(x => `<div class="m4-i" data-s="${x.status}">
      <em class="m4-b">${x.status === "conversion" && x.pct !== null ? `${Math.round(x.pct * 100)} %` : MP4_LABEL[x.status]}</em>
      <span class="m4-n"><b title="${esc(x.src)}">${esc(x.name)}</b><small>${esc(x.status === "erreur" ? `${x.text}. L'original n'a pas été touché.` : x.text)}</small></span>
      ${x.status === "conversion" ? `<button class="btn s" data-m4="cancel">Annuler</button>` : x.status === "erreur" ? `<button class="btn s" data-m4="retry" data-src="${esc(x.src)}">Réessayer</button><button class="btn s" data-m4="show" data-src="${esc(x.src)}">Afficher</button>` : ""}
      ${x.status === "conversion" ? `<i class="m4-p" role="progressbar" aria-label="Conversion de ${esc(x.name)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round((x.pct ?? 0) * 100)}"><i style="width:${Math.round((x.pct ?? 0) * 100)}%"></i></i>` : ""}</div>`).join("")}${v.length > max ? `<small class="m4-more">et ${v.length - max} autre${v.length - max > 1 ? "s" : ""}</small>` : ""}</section>`;
}
