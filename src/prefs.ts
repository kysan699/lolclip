/* Preferences d'interface : types, application au DOM, sauvegarde (JSON via le backend, toujours re-assainies cote Rust). */
import { invoke } from "@tauri-apps/api/core";

export interface Prefs {
  v: number; theme: "dark" | "light" | "auto"; clean: boolean;
  share: { limit_mb: number; link_mode: "path" | "uri" | "template"; template: string };
  nav: { order: string[]; hidden: string[] };
  panels: { events: boolean; zoom: boolean; hints: boolean; events_left: boolean };
  sizes: { evw: number; lw: number; pw: number; bh: number };   // px, 0 = defaut
  a11y: { scale: number; contrast: "normal" | "high"; accent: string; big_targets: boolean; thick_focus: boolean; reduce_motion: boolean; autosave: boolean };
}
/** Bornes (px) des panneaux redimensionnables : memes valeurs que `SIZE_BOUNDS` cote Rust. */
export const SIZE_BOUNDS = { evw: [220, 560], lw: [220, 700], pw: [250, 1000], bh: [170, 800] } as const;
/** Echelle de l'interface (%) : memes bornes que `sanitized` cote Rust. */
export const SCALE = { min: 80, max: 160, step: 10, def: 100 } as const;
export const clampScale = (x: unknown): number => { const n = typeof x === "number" ? x : NaN; return Number.isFinite(n) ? Math.min(SCALE.max, Math.max(SCALE.min, Math.round(n / SCALE.step) * SCALE.step)) : SCALE.def; };
export const NAVS: [string, string][] = [["games", "Parties"], ["clips", "Clips"], ["editor", "Éditeur"], ["presets", "Presets"], ["record", "Enregistrer"], ["settings", "Réglages"]];
export const PANELS: [keyof Prefs["panels"], string][] = [["events", "Moments forts"], ["zoom", "Zoom et filtres de la timeline"], ["hints", "Astuces et raccourcis"], ["events_left", "Moments forts à gauche"]];
export const defaults = (): Prefs => ({ v: 1, theme: "dark", clean: true, share: { limit_mb: 10, link_mode: "path", template: "" },
  nav: { order: NAVS.map(n => n[0]), hidden: [] }, panels: { events: true, zoom: true, hints: false, events_left: false }, sizes: { evw: 0, lw: 0, pw: 0, bh: 0 },
  a11y: { scale: 100, contrast: "normal", accent: "", big_targets: false, thick_focus: false, reduce_motion: false, autosave: true } });

export let prefs: Prefs = defaults();

/** Applique theme, mode epure, panneaux et menu lateral (ordre / visibilite). Reglages reste toujours visible. */
export function applyPrefs() {
  const root = document.documentElement, dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
  root.dataset.theme = prefs.theme === "auto" ? (dark ? "dark" : "light") : prefs.theme;
  root.dataset.contrast = prefs.a11y.contrast;
  root.style.setProperty("--z", String(clampScale(prefs.a11y.scale) / 100));
  const ac = /^#[0-9a-fA-F]{6}$/.test(prefs.a11y.accent) ? prefs.a11y.accent : "";
  for (const k of ["--ac", "--ac2", "--ac-soft"]) root.style.removeProperty(k);
  if (ac) { root.style.setProperty("--ac", ac); root.style.setProperty("--ac2", mix(ac, 0.25)); root.style.setProperty("--ac-soft", ac + "29"); }
  const s = prefs.sizes; root.style.setProperty("--evw", s.evw ? `${s.evw}px` : "290px");
  const b = document.body.classList;
  b.toggle("evs-left", prefs.panels.events_left); b.toggle("a-big", prefs.a11y.big_targets); b.toggle("a-focus", prefs.a11y.thick_focus); b.toggle("a-calm", prefs.a11y.reduce_motion);
  b.toggle("clean", prefs.clean); b.toggle("pn-noevents", !prefs.panels.events); b.toggle("pn-nozoom", !prefs.panels.zoom); b.toggle("pn-hints", prefs.panels.hints);
  const side = document.querySelector<HTMLElement>(".side"), anchor = side?.querySelector(".grow");
  if (!side || !anchor) return;
  for (const k of prefs.nav.order) {
    const el = side.querySelector<HTMLElement>(`.nav[data-p="${k}"]`); if (!el) continue;
    side.insertBefore(el, anchor); el.hidden = k !== "settings" && prefs.nav.hidden.includes(k);
  }
}
const take = (p: Prefs) => { prefs = p; applyPrefs(); };
export async function loadPrefs() { try { take(await invoke<Prefs>("get_prefs")); } catch (e) { console.error(e); applyPrefs(); } }
/** La reponse n'est reprise que si rien n'a change depuis l'envoi : sinon une reponse en retard annulerait le reglage suivant. */
export async function savePrefs(): Promise<boolean> { try { const sent = JSON.stringify(prefs), got = await invoke<Prefs>("set_prefs", { prefs }); if (JSON.stringify(prefs) === sent) take(got); return true; } catch (e) { console.error(e); return false; } }
export async function resetPrefs() { try { take(await invoke<Prefs>("reset_prefs")); } catch (e) { console.error(e); take(defaults()); } }

/** Change l'echelle puis l'enregistre. A appeler une fois le geste TERMINE : la barre de reglage est dans l'interface agrandie, l'appliquer pendant un glisser
 *  la deplace sous la souris, ce qui change sa valeur, qui la redeplace, et ainsi de suite. Null si rien ne change. */
export async function commitScale(x: unknown): Promise<boolean | null> { const z = clampScale(x); if (z === prefs.a11y.scale) return null; prefs.a11y.scale = z; applyPrefs(); return savePrefs(); }

/** Eclaircit une couleur #rrggbb vers le blanc (t = 0..1). */
function mix(hex: string, t: number) { const n = parseInt(hex.slice(1), 16), c = (s: number) => Math.round(((n >> s) & 255) * (1 - t) + 255 * t); return `#${[16, 8, 0].map(s => c(s).toString(16).padStart(2, "0")).join("")}`; }
/** Taille bornee d'un panneau, enregistree dans prefs.json (rafraichie 400 ms apres le dernier geste). */
let sizeT = 0;
export function setSize(k: keyof Prefs["sizes"], px: number) {
  const [lo, hi] = SIZE_BOUNDS[k]; prefs.sizes[k] = Math.round(Math.min(hi, Math.max(lo, px)));
  clearTimeout(sizeT); sizeT = window.setTimeout(() => void savePrefs(), 400);
}
window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => { if (prefs.theme === "auto") applyPrefs(); });
