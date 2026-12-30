/* Catalogue des switches. Les sons sont FABRIQUES par le moteur (sound.ts) a partir de ces nombres : aucun enregistrement d'une marque.
   POUR AJOUTER UN SWITCH : copie une ligne, change `id` (unique, minuscules et tirets), le nom et les valeurs. Rien d'autre a modifier. */
export type SwitchKind = "lineaire" | "tactile" | "clicky" | "magnetique" | "membrane";
/** Un choc : souffle filtre + corps resonant. Frequences en Hz, durees en ms, volumes de 0 a 1. */
export interface Hit { /** Corps (choc grave). */ body: number; bodyMs: number; bodyVol: number; /** Souffle (contact). */ noise: number; noiseMs: number; noiseVol: number; /** Claquement aigu bref, 0 = aucun. */ click?: number; clickVol?: number }
export interface SwitchDef { id: string; name: string; kind: SwitchKind; desc: string; down: Hit; up: Hit; /** Grandes touches (espace, entree) plus graves : 0,5 a 1. */ big: number }
export const KIND_LABEL: Record<SwitchKind, string> = { lineaire: "Linéaire", tactile: "Tactile", clicky: "Clicky", magnetique: "Magnétique", membrane: "Membrane" };

export const SWITCHES: readonly SwitchDef[] = [
  { id: "mag-doux", name: "Magnétique (effet Hall)", kind: "magnetique", desc: "Très lisse, choc net et court.", big: 0.72, down: { body: 210, bodyMs: 38, bodyVol: 0.7, noise: 2600, noiseMs: 14, noiseVol: 0.4 }, up: { body: 330, bodyMs: 22, bodyVol: 0.28, noise: 3600, noiseMs: 9, noiseVol: 0.22 } },
  { id: "mag-creamy", name: "Magnétique « creamy »", kind: "magnetique", desc: "Grave et feutré, sans aigus.", big: 0.68, down: { body: 150, bodyMs: 52, bodyVol: 0.85, noise: 1300, noiseMs: 18, noiseVol: 0.3 }, up: { body: 230, bodyMs: 28, bodyVol: 0.3, noise: 1900, noiseMs: 11, noiseVol: 0.15 } },
  { id: "mx-red", name: "Façon Cherry MX Red", kind: "lineaire", desc: "Linéaire, choc franc en fond de course.", big: 0.75, down: { body: 260, bodyMs: 34, bodyVol: 0.65, noise: 3200, noiseMs: 18, noiseVol: 0.5 }, up: { body: 420, bodyMs: 20, bodyVol: 0.3, noise: 4200, noiseMs: 12, noiseVol: 0.3 } },
  { id: "mx-brown", name: "Façon Cherry MX Brown", kind: "tactile", desc: "Petit ressaut, son rond.", big: 0.74, down: { body: 235, bodyMs: 40, bodyVol: 0.65, noise: 2500, noiseMs: 24, noiseVol: 0.48, click: 3100, clickVol: 0.12 }, up: { body: 370, bodyMs: 22, bodyVol: 0.3, noise: 3400, noiseMs: 13, noiseVol: 0.28 } },
  { id: "mx-blue", name: "Façon Cherry MX Blue", kind: "clicky", desc: "Clic aigu bien marqué, à l'appui et au relâcher.", big: 0.78, down: { body: 280, bodyMs: 28, bodyVol: 0.5, noise: 4300, noiseMs: 16, noiseVol: 0.45, click: 5200, clickVol: 0.75 }, up: { body: 450, bodyMs: 16, bodyVol: 0.22, noise: 5000, noiseMs: 10, noiseVol: 0.3, click: 4300, clickVol: 0.4 } },
  { id: "mx-silent", name: "Façon MX Silent Red", kind: "lineaire", desc: "Amorti, pour rester discret.", big: 0.75, down: { body: 170, bodyMs: 30, bodyVol: 0.45, noise: 1100, noiseMs: 12, noiseVol: 0.2 }, up: { body: 220, bodyMs: 18, bodyVol: 0.15, noise: 1500, noiseMs: 8, noiseVol: 0.08 } },
  { id: "topre", name: "Électro-capacitif « thock »", kind: "tactile", desc: "Dôme et ressort : le fameux « thock ».", big: 0.65, down: { body: 125, bodyMs: 62, bodyVol: 0.95, noise: 900, noiseMs: 26, noiseVol: 0.35 }, up: { body: 200, bodyMs: 34, bodyVol: 0.35, noise: 1500, noiseMs: 14, noiseVol: 0.16 } },
  { id: "buckling", name: "Ressort flambant", kind: "clicky", desc: "Vieux clavier de bureau : métallique et sonore.", big: 0.7, down: { body: 340, bodyMs: 46, bodyVol: 0.6, noise: 3900, noiseMs: 30, noiseVol: 0.55, click: 2700, clickVol: 0.7 }, up: { body: 500, bodyMs: 30, bodyVol: 0.3, noise: 4600, noiseMs: 18, noiseVol: 0.35, click: 3400, clickVol: 0.35 } },
  { id: "membrane", name: "Membrane", kind: "membrane", desc: "Clavier classique, mou et discret.", big: 0.8, down: { body: 140, bodyMs: 30, bodyVol: 0.4, noise: 1700, noiseMs: 28, noiseVol: 0.35 }, up: { body: 180, bodyMs: 16, bodyVol: 0.1, noise: 2100, noiseMs: 14, noiseVol: 0.12 } },
];
/** Erreurs du catalogue (vide : tout va bien). Verifie par les tests, donc une ligne ajoutee de travers est signalee tout de suite. */
export function catalogIssues(list: readonly SwitchDef[] = SWITCHES): string[] {
  const out: string[] = [], seen = new Set<string>(), r = (x: number | undefined, a: number, b: number) => x !== undefined && Number.isFinite(x) && x >= a && x <= b;
  for (const s of list) {
    if (!/^[a-z0-9-]{2,30}$/.test(s.id)) out.push(`${s.id} : identifiant invalide`); if (seen.has(s.id)) out.push(`${s.id} : identifiant en double`); seen.add(s.id);
    if (!s.name.trim() || !(s.kind in KIND_LABEL) || !r(s.big, 0.5, 1)) out.push(`${s.id} : nom, famille ou « big » invalide`);
    for (const [k, h] of [["down", s.down], ["up", s.up]] as const) if (!(r(h.body, 60, 2000) && r(h.bodyMs, 5, 200) && r(h.bodyVol, 0, 1) && r(h.noise, 200, 10000) && r(h.noiseMs, 3, 200) && r(h.noiseVol, 0, 1) && (h.click === undefined || (r(h.click, 1000, 12000) && r(h.clickVol, 0, 1))))) out.push(`${s.id} : valeurs « ${k} » hors bornes`);
  }
  return out;
}
export const findSwitch = (id: string) => SWITCHES.find(s => s.id === id);
