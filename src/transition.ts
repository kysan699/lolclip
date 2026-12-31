/* Transitions entre sequences : mathematiques PURES (aucun acces au DOM, au canevas ni a l'export).
 * Memes regles que le rendu Rust (shorts.rs : clamp_trd / trans_name). */

export const TR_MIN = 0.05;   // en dessous : coupe franche
export const TR_MAX = 1.5;    // plafond de duree (s)

/** Transitions "essentielles" proposees dans le menu (id xfade -> libelle). */
export const TR_ESSENTIAL: [string, string][] = [
  ["fade", "Fondu enchaîné (Cross Dissolve)"], ["fadeblack", "Fondu au noir (Dip to Black)"],
  ["slideleft", "Glissement ← (vers la gauche)"], ["slideright", "Glissement → (vers la droite)"],
  ["slideup", "Glissement ↑ (vers le haut)"], ["slidedown", "Glissement ↓ (vers le bas)"],
];

/** Duree utile : bornee a [0 ; TR_MAX] et a la moitie de la plus courte des deux sequences voisines.
 *  Valeur invalide (NaN, negative, voisine trop courte) -> 0 = coupe franche. */
export function clampTrd(want: number, prevLen: number, curLen: number): number {
  if (!Number.isFinite(want) || !Number.isFinite(prevLen) || !Number.isFinite(curLen) || want <= 0 || prevLen <= 0 || curLen <= 0) return 0;
  const d = Math.min(want, TR_MAX, 0.5 * Math.min(prevLen, curLen));
  return d >= TR_MIN ? d : 0;
}
/** Une transition n'a de sens qu'entre deux sequences actives : une sequence desactivee (noire) donne une coupe franche. */
export const canTransition = (prevOff?: boolean, curOff?: boolean) => !prevOff && !curOff;

export interface TrState {
  /** opacite de l'image sortante / entrante (0..1) */ a: number; b: number;
  /** voile noir, voile blanc, part de gris (0..1) */ black: number; white?: number; gray?: number;
  /** decalage de l'image sortante / entrante, en fraction de l'ecran (x, y) */ ax: number; ay: number; bx: number; by: number;
}
const sm = (u: number) => u * u * (3 - 2 * u);
/** Etat de la transition a l'avancement u (0 = debut, 1 = fin). Les types sans rendu dedie en apercu retombent sur un fondu enchaine
 *  (l'export utilise le vrai filtre xfade). */
export function trState(kind: string, u: number): TrState {
  const t = Number.isFinite(u) ? Math.min(1, Math.max(0, u)) : 1, z = { black: 0, ax: 0, ay: 0, bx: 0, by: 0 };
  switch (kind) {
    case "fadeblack": return { ...z, a: t < 0.5 ? 1 : 0, b: t < 0.5 ? 0 : 1, black: t < 0.5 ? 2 * t : 2 * (1 - t) };
    case "fadewhite": return { ...z, a: t < 0.5 ? 1 : 0, b: t < 0.5 ? 0 : 1, white: t < 0.5 ? 2 * t : 2 * (1 - t) };
    case "fadegrays": return { ...z, a: 1 - t, b: t, gray: Math.min(1, t / 0.2, (1 - t) / 0.2) };
    case "slideleft": { const s = sm(t); return { ...z, a: 1, b: 1, ax: -s, bx: 1 - s }; }
    case "slideright": { const s = sm(t); return { ...z, a: 1, b: 1, ax: s, bx: -(1 - s) }; }
    case "slideup": { const s = sm(t); return { ...z, a: 1, b: 1, ay: -s, by: 1 - s }; }
    case "slidedown": { const s = sm(t); return { ...z, a: 1, b: 1, ay: s, by: -(1 - s) }; }
    default: return { ...z, a: 1 - t, b: t };
  }
}
