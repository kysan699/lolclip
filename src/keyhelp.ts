/* Fenetre d'aide « Raccourcis clavier » : lue dans le registre central (shortcuts.ts), donc toujours exacte. */
import { fold } from "./cmd";
import { APP_KEYS, EDITOR_KEYS, keyText, REPLAY_KEYS, type Shortcut } from "./shortcuts";

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
type Tab = "editor" | "replay" | "app";
const TABS: [Tab, string, readonly Shortcut[]][] = [["editor", "Montage", EDITOR_KEYS], ["replay", "Lecteur de parties", REPLAY_KEYS], ["app", "Application", APP_KEYS]];
const MOUSE: [string, string][] = [["Clic", "Sélectionner"], ["Maj + clic", "Ajouter ou retirer de la sélection"], ["Glisser", "Déplacer (bords : raccourcir ou allonger)"], ["Alt + glisser", "Dupliquer"], ["Alt pendant un glisser", "Couper l'aimant un instant"], ["Ctrl + molette", "Zoom de la timeline"]];
const kbds = (k: string) => keyText(k).split(" · ").map(x => `<kbd>${esc(x)}</kbd>`).join(" ");
/** Lignes d'un onglet, groupees, filtrees par `q` (libelle, touche ou mot-cle). */
export function helpGroups(t: readonly Shortcut[], q: string): [string, Shortcut[]][] {
  const words = fold(q).split(/\s+/).filter(Boolean), out = new Map<string, Shortcut[]>();
  for (const s of t) { const hay = fold(`${s.group} ${s.label} ${s.keys} ${keyText(s.keys)} ${s.kw ?? ""}`); if (words.every(w => hay.includes(w))) out.set(s.group, [...(out.get(s.group) ?? []), s]); }
  return [...out];
}
export function openKeyHelp(tab: Tab = "app") {
  document.querySelector(".modal.kh")?.remove();
  const from = document.activeElement as HTMLElement | null, m = document.createElement("div"); m.className = "modal kh";
  m.innerHTML = `<div class="box khb" role="dialog" aria-modal="true" aria-label="Raccourcis clavier">
    <div class="khh"><h2>Raccourcis clavier</h2><button class="ib" id="khx" aria-label="Fermer" title="Fermer (Échap)">✕</button></div>
    <div class="khf"><div class="chips" role="tablist">${TABS.map(([k, l]) => `<button class="chip" role="tab" data-t="${k}">${l}</button>`).join("")}</div>
      <input type="search" id="khq" placeholder="Chercher : couper, zone, Ctrl+K…" aria-label="Chercher un raccourci" autocomplete="off"></div>
    <div class="khl" tabindex="-1"></div></div>`;
  const input = m.querySelector<HTMLInputElement>("#khq")!, box = m.querySelector<HTMLElement>(".khl")!;
  const sec = (t: string, rows: string) => `<section class="khs"><h3>${esc(t)}</h3>${rows}</section>`, line = (l: string, k: string) => `<div class="khr"><span>${esc(l)}</span><span class="khk">${k}</span></div>`;
  const draw = () => {
    m.querySelectorAll<HTMLElement>("[role=tab]").forEach(b => { b.classList.toggle("on", b.dataset.t === tab); b.setAttribute("aria-selected", String(b.dataset.t === tab)); });
    const g = helpGroups(TABS.find(x => x[0] === tab)![2], input.value), q = fold(input.value.trim()), mouse = tab === "editor" ? MOUSE.filter(([k, l]) => !q || fold(k + " " + l).includes(q)) : [];
    box.innerHTML = g.map(([t, l]) => sec(t, l.map(s => line(s.label, kbds(s.keys))).join(""))).join("") + (mouse.length ? sec("Souris (timeline)", mouse.map(([k, l]) => line(l, `<kbd>${esc(k)}</kbd>`)).join("")) : "")
      || `<p class="hint">Aucun raccourci ne correspond ici. Essaie un autre onglet.</p>`;
  };
  const close = () => { document.removeEventListener("keydown", onKey, true); m.remove(); if (from?.isConnected) from.focus(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  m.onclick = e => { if (e.target === m) close(); };
  m.querySelectorAll<HTMLElement>("[role=tab]").forEach(b => (b.onclick = () => { tab = b.dataset.t as Tab; draw(); box.parentElement!.scrollTop = 0; }));
  m.querySelector<HTMLElement>("#khx")!.onclick = close; input.oninput = draw;
  document.body.appendChild(m); draw(); input.focus();
}
