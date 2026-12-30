/* Clips du mode « Moments » : etiquettes, fin de partie, montage automatique. (agent `editor`) */
import { invoke } from "@tauri-apps/api/core";
import { resultText, settledText, TRIGGERS, type Highlight, type HlHost, type Settled } from "./highlights";
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
/** Etiquettes d'un clip dans la liste : dans l'ordre de TRIGGERS, regroupees. Un declencheur inconnu (version future) devient « Moment », comme dans highlight.rs. */
export function tagsHtml(h?: Highlight | null): string {
  if (!h) return "";
  const n = new Map<string, number>(); for (const t of Array.isArray(h.tags) ? h.tags : []) { const k = TRIGGERS.some(x => x.id === t?.kind) ? t.kind : "other"; n.set(k, (n.get(k) ?? 0) + 1); }
  const tags = [...TRIGGERS.map(t => [t.id, t.short]), ["other", "Moment"]].filter(([k]) => n.has(k)).map(([k, l]) => `<em class="hl-tag" data-k="${esc(k)}">${esc(l)}${n.get(k)! > 1 ? ` ×${n.get(k)}` : ""}</em>`);
  const r = resultText(h.result); if (r) tags.push(`<em class="hl-res" data-r="${esc(h.result!)}">${esc(r)}</em>`);
  return tags.length ? `<span class="hl-tags">${tags.join("")}</span>` : "";
}
/** Fin de partie : previent, puis prepare les montages demandes. Une simulation n'en lance jamais. */
export async function onSettled(s: Settled, host: HlHost) {
  // un seul message a la fois est visible : les montages lances sont annonces dans celui-ci
  const n = s.simulated ? 0 : await takeMontages(host, true);
  host.toast(settledText(s) + (n ? ` · ${started(n)}` : "") + (s.waiting ? `. Va dans Clips pour ${s.waiting > 1 ? "les" : "le"} garder ou supprimer.` : ""), s.waiting ? "warn" : s.kept.length ? "ok" : "info");
}
const started = (n: number) => `${n} montage${n > 1 ? "s" : ""} en préparation (onglet Presets)`;
let running: Promise<number> | null = null, again = false;
/** Prepare les montages laisses en attente (partie finie fenetre fermee). Un seul passage a la fois : un appel recu pendant ce temps relit la liste a la suite. */
export function takeMontages(host: HlHost, quiet = false): Promise<number> {
  if (running) { again = true; return running; }
  return running = take(host, quiet).finally(() => { running = null; });
}
async function take(host: HlHost, quiet: boolean): Promise<number> {
  const seen = new Set<string>();
  do {
    again = false;
    try {
      for (const p of (await invoke<string[] | null>("hl_take_montages")) ?? []) if (!seen.has(p)) { seen.add(p); host.montage(p, p.split(/[\\/]/).pop()!.replace(/\.mp4$/i, "")); }
    } catch (e) { if ("__TAURI_INTERNALS__" in globalThis) host.toast("Montages automatiques non préparés : " + String(e).replace(/^Error: /, ""), "err"); }
  } while (again);
  const n = seen.size; if (n && !quiet) host.toast(started(n), "info"); return n;
}
