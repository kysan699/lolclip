/* Source unique des presets de montage : lecture, creation, modification, suppression, favoris et notification des ecrans ouverts.
   Le stockage reste celui de montage.ts (cle `vmont`) : les presets deja enregistres sont repris tels quels. Les favoris sont une liste
   d'identifiants a part (`vmont:fav`) : un preset integre, qui n'est jamais enregistre, peut donc etre favori lui aussi. Aucun DOM. */
import { allPresets, AUTO_ID, blankPreset, BUILTIN, getAuto, getOne, loadPresets, onePreset, sanitizePreset, savePresets, setAuto, setOne, type MontagePreset } from "./montage";

export const MAX_PRESETS = 40;
const FAV = "vmont:fav", MAX = MAX_PRESETS;
type Listener = () => void;
const subs = new Set<Listener>();
/** Previent a chaque changement ; retourne la fonction de desabonnement. */
export function onPresets(f: Listener): () => void { subs.add(f); return () => { subs.delete(f); }; }
const emit = () => [...subs].forEach(f => { try { f(); } catch (e) { console.error(e); } });

export const isBuiltin = (id: string) => BUILTIN.some(b => b.id === id);
function favs(): string[] { try { const a = JSON.parse(localStorage.getItem(FAV) ?? "[]"); return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : []; } catch { return []; } }
function writeFavs(ids: string[]) { try { localStorage.setItem(FAV, JSON.stringify([...new Set(ids)].slice(0, 100))); } catch { /* stockage indisponible */ } }
/** Ecrit la liste et verifie qu'elle a bien ete enregistree (stockage plein ou refuse : faux). */
function write(list: MontagePreset[]): boolean {
  const clean = list.map(({ isFavorite: _f, ...p }) => p); savePresets(clean);
  try { return localStorage.getItem("vmont") === JSON.stringify(clean); } catch { return false; }
}

/** Tous les presets, favoris en premier puis « Automatique » (l'ordre d'origine est garde dans chaque groupe), avec `isFavorite`. */
export function listPresets(): MontagePreset[] {
  const f = new Set(favs()), l = allPresets().map(p => ({ ...p, isFavorite: f.has(p.id) }));
  const rank = (p: MontagePreset) => (p.isFavorite ? 0 : p.id === AUTO_ID ? 1 : 2); return l.sort((a, b) => rank(a) - rank(b));   // « Automatique » juste apres les favoris
}
export const getPreset = (id: string): MontagePreset | null => listPresets().find(p => p.id === id) ?? null;
/** Preset choisi pour le montage auto, avec `isFavorite`. */
export const chosenPreset = (): MontagePreset => { const p = onePreset(); return getPreset(p.id) ?? p; };
export function choosePreset(id: string) { setOne(id); emit(); }
export function setOpenPreset(id: string) { setAuto(id); emit(); }

/** Cree un preset : toujours un nouvel identifiant. Null si la recette est invalide, la limite atteinte ou le stockage refuse. */
export function createPreset(raw: unknown): MontagePreset | null {
  const p = sanitizePreset(raw), mine = loadPresets(); if (!p || mine.length >= MAX) return null;
  p.id = blankPreset().id;
  if (!write([...mine, p])) return null;
  emit(); return p;
}
/** Enregistre `p` : remplace le preset de meme identifiant, l'ajoute sinon. Un preset integre n'est jamais ecrase (il est copie sous un nouvel identifiant). */
export function savePreset(raw: MontagePreset): MontagePreset | null {
  const p = sanitizePreset(raw); if (!p) return null;
  const mine = loadPresets(), i = mine.findIndex(x => x.id === p.id);
  if (i < 0) { if (isBuiltin(p.id)) return createPreset(p); if (mine.length >= MAX) return null; mine.push(p); } else mine[i] = p;
  if (!write(mine)) return null;
  emit(); return p;
}
export function duplicatePreset(id: string): MontagePreset | null { const p = getPreset(id); return p ? createPreset({ ...structuredClone(p), name: `${p.name.slice(0, 52)} (copie)`, autoName: false }) : null; }
/** Supprime un preset personnel et tout ce qui le designait (favori, ouverture automatique, montage auto). Faux pour un preset integre ou inconnu. */
export function deletePreset(id: string): boolean {
  const mine = loadPresets(); if (!mine.some(x => x.id === id)) return false;
  if (!write(mine.filter(x => x.id !== id))) return false;
  writeFavs(favs().filter(x => x !== id));
  if (getAuto() === id) setAuto("");
  if (getOne() === id) setOne("");
  emit(); return true;
}
export function setFavorite(id: string, on: boolean) { const f = favs().filter(x => x !== id); if (on && getPreset(id)) f.push(id); writeFavs(f); emit(); }
