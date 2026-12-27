/* Autosave (brouillon) et indicateur d'etat : Enregistre / Sauvegarde en cours / Erreur / Hors-ligne (moteur injoignable) / Desactive. */
import { invoke } from "@tauri-apps/api/core";
import { prefs } from "./prefs";

export type SaveState = "saved" | "saving" | "error" | "offline" | "off";
const TXT: Record<SaveState, string> = { saved: "Enregistré", saving: "Sauvegarde en cours…", error: "Erreur de sauvegarde", offline: "Hors-ligne", off: "Sauvegarde auto désactivée" };
let state: SaveState = "saved", detail = "", t1 = 0, t2 = 0, retry = 0;

/** Met a jour tous les indicateurs (.svind) : texte, couleur, info-bulle, annonce lecteur d'ecran (role=status). */
export function setSave(s: SaveState, d = "") {
  state = s; detail = d;
  document.querySelectorAll<HTMLElement>(".svind").forEach(el => { el.dataset.s = s; el.title = d || TXT[s]; el.querySelector("span")!.textContent = TXT[s]; });
}
export const indicator = (cls = "") => `<div class="svind ${cls}" role="status" aria-live="polite" data-s="${state}" title="${detail || TXT[state]}"><i></i><span>${TXT[state]}</span></div>`;

/** Demande une sauvegarde du brouillon : regroupee (1,5 s apres le dernier changement, 15 s maximum). */
export function queueDraft(video: string, json: () => string | null) {
  if (!prefs.a11y.autosave) { setSave("off"); return; }
  clearTimeout(t1); t1 = window.setTimeout(() => void flush(video, json), 1500);
  if (!t2) t2 = window.setTimeout(() => void flush(video, json), 15000);
}
export async function flush(video: string, json: () => string | null) {
  clearTimeout(t1); clearTimeout(t2); t2 = 0; clearTimeout(retry);
  const j = json(); if (j === null) return;
  setSave("saving");
  try { const at = await invoke<number>("draft_save", { video, json: j }); setSave("saved", `Dernière sauvegarde : ${new Date(at).toLocaleTimeString()}`); }
  catch (e) {   // Err(String) du moteur = erreur disque ; autre = moteur injoignable
    setSave(typeof e === "string" ? "error" : "offline", typeof e === "string" ? e : "Le moteur de l'application ne répond pas");
    retry = window.setTimeout(() => void flush(video, json), 10000);
  }
}
export function stopDraft(video: string) {
  clearTimeout(t1); clearTimeout(t2); clearTimeout(retry); t2 = 0;
  void invoke("draft_clear", { video }).catch(() => {}); setSave("saved");
}
