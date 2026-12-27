/* Frise d'actions : regroupement PUR (anti-spam + LOD au dezoom). Aucun DOM. */

export interface Grp<A> { first: A; items: A[]; T: number; end: number }
/** Regroupe les elements consecutifs (tries par T) de meme cle dont l'ecart au precedent est <= win(a) secondes.
 *  win <= 0 ou NaN : aucun regroupement. Le groupe garde le debut du premier et la fin la plus tardive. */
export function groupNear<A extends { T: number; len: number }>(list: A[], key: (a: A) => string, win: (a: A) => number): Grp<A>[] {
  const out: Grp<A>[] = [], last = new Map<string, Grp<A>>();
  for (const a of list) {
    const k = key(a), g = last.get(k), w = win(a);
    if (g && Number.isFinite(w) && w > 0 && a.T - g.items[g.items.length - 1].T <= w) { g.items.push(a); g.end = Math.max(g.end, a.T + a.len); }
    else { const n = { first: a, items: [a], T: a.T, end: a.T + a.len }; out.push(n); last.set(k, n); }
  }
  return out;
}
/** Texte de survol : nom + compteur, details limites aux 8 premiers. */
export function grpTitle<A extends { name: string; T: number }>(g: Grp<A>, t: (x: number) => string): string {
  if (g.items.length === 1) return `${g.first.name} · ${t(g.first.T)}`;
  const names = new Map<string, number>(); for (const a of g.items) names.set(a.name, (names.get(a.name) ?? 0) + 1);
  const d = [...names].slice(0, 8).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join("\n");
  return `${g.items.length} actions · ${t(g.T)} → ${t(g.end)}\n${d}${names.size > 8 ? "\n…" : ""}`;
}
