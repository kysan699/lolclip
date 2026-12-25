/* Zoom dynamique (Ken Burns) et spotlight : calcul PUR (aucun DOM, canevas ni export). Coordonnees normalisees 0..1. */

export type Ease = "lin" | "io";
/** Zoom dynamique d'une sequence : facteur z0 -> z1 (>= 1), point focal (fx, fy) = centre de la vue. */
export interface Zf { z0: number; z1: number; fx: number; fy: number; ease: Ease }
/** Spotlight : disque (x, y, r en fraction de la largeur), assombrissement dim (0..0.95) et bord adouci feather (0..1). */
export interface Sp { x: number; y: number; r: number; dim: number; feather: number }

const fin = (n: unknown, d: number) => (typeof n === "number" && Number.isFinite(n) ? n : d);
export const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
export const clampZf = (z?: Partial<Zf> | null): Zf | null => z ? ({
  z0: Math.min(4, Math.max(1, fin(z.z0, 1))), z1: Math.min(4, Math.max(1, fin(z.z1, 1.5))),
  fx: clamp01(fin(z.fx, 0.5)), fy: clamp01(fin(z.fy, 0.5)), ease: z.ease === "lin" ? "lin" : "io",
}) : null;
export const clampSp = (s?: Partial<Sp> | null): Sp | null => s ? ({
  x: clamp01(fin(s.x, 0.5)), y: clamp01(fin(s.y, 0.5)), r: Math.min(1, Math.max(0.02, fin(s.r, 0.25))),
  dim: Math.min(0.95, Math.max(0, fin(s.dim, 0.6))), feather: clamp01(fin(s.feather, 0.4)),
}) : null;

export const easeAt = (e: Ease, u: number) => { const t = clamp01(fin(u, 0)); return e === "lin" ? t : t * t * (3 - 2 * t); };

/** Fenetre de zoom au temps local u (0..1 sur la sequence) : rectangle source normalise (x, y, w, h) toujours INCLUS dans l'image.
 *  La vue est centree sur le point focal puis decalee pour ne jamais sortir du cadre. */
export function zoomRect(zf: Zf, u: number): { z: number; x: number; y: number; w: number; h: number } {
  const c = clampZf(zf)!, z = Math.max(1, c.z0 + (c.z1 - c.z0) * easeAt(c.ease, u)), w = 1 / z;
  return { z, w, h: w, x: Math.min(1 - w, Math.max(0, c.fx - w / 2)), y: Math.min(1 - w, Math.max(0, c.fy - w / 2)) };
}
/** Parametres du halo : rayon interieur (net) et exterieur (assombri total), en fraction de la largeur. */
export function spotRadii(sp: Sp): { rin: number; rout: number; dim: number } {
  const c = clampSp(sp)!; return { rin: c.r * (1 - c.feather), rout: c.r, dim: c.dim };
}
