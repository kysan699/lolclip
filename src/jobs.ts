/* Retours d'etat unifies : notifications (succes / erreur / info, avec actions et historique) et taches longues (progression + annulation).
 * Le bouton « Activite » du menu les rassemble : on retrouve ce qui s'est passe meme si le message a disparu. */
export type Level = "info" | "ok" | "warn" | "err";
export interface NoteAct { label: string; run: () => void }
export interface Note { id: number; at: number; level: Level; msg: string; acts: NoteAct[] }
export interface JobView { id: string; label: string; pct: number | null; text: string; cancel?: () => void; since: number }

const LOG_MAX = 30;
let seq = 0, unseen = 0;
const log: Note[] = [], jobs = new Map<string, JobView>();
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

/** Mot entier, accents compris (`\b` ne comprend pas « é »). */
const W = (alts: string) => new RegExp(`(?<![\\p{L}])(?:${alts})(?![\\p{L}])`, "iu");
const RE_ERR = W("échec|erreur|impossible|illisible|introuvable|refusée?|invalide|trop (?:long|lourd|volumineux)|a échoué");
const RE_OK = W("créés?|renommée?|enregistrée?|copié|restaurée?|rétabli|ajouté|appliquée?|terminé|prêt");
/** Niveau deduit du texte quand l'appelant n'en donne pas (couleur seulement : aucune logique ne depend de cette devinette). */
export function levelOf(msg: string): Level { return RE_ERR.test(msg) ? "err" : RE_OK.test(msg) ? "ok" : "info"; }
const hhmm = (t: number) => new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

/* ---------- notification (toast) ---------- */
let hideT = 0;
/** `log: false` : message ephemere (progression) qui n'entre pas dans l'historique. `quiet` : ne remplace pas une erreur ou une alerte encore affichee. */
export function notify(msg: string, o: { level?: Level; acts?: NoteAct[]; ms?: number; log?: boolean; quiet?: boolean } = {}): Note {
  const n: Note = { id: ++seq, at: Date.now(), level: o.level ?? levelOf(msg), msg, acts: o.acts ?? [] };
  if (o.log !== false) { log.unshift(n); if (log.length > LOG_MAX) log.pop(); if (n.level === "err" || n.level === "warn") unseen++; }
  const el = document.getElementById("toast");
  if (!(o.quiet && el?.classList.contains("show") && (el.dataset.l === "err" || el.dataset.l === "warn"))) showToast(n, o.ms);
  refreshActivity();
  return n;
}
function showToast(n: Note, ms?: number) {
  const el = document.getElementById("toast"); if (!el) return;
  clearTimeout(hideT);
  el.dataset.l = n.level;
  el.setAttribute("role", n.level === "err" ? "alert" : "status"); el.setAttribute("aria-live", n.level === "err" ? "assertive" : "polite");
  el.innerHTML = `<span class="tdot" aria-hidden="true"></span><span class="tmsg">${esc(n.msg)}</span>${n.acts.map((a, i) => `<button class="btn s" data-a="${i}">${esc(a.label)}</button>`).join("")}<button class="tx" aria-label="Fermer la notification" title="Fermer">✕</button>`;
  el.querySelectorAll<HTMLElement>("[data-a]").forEach(b => (b.onclick = () => { el.classList.remove("show"); n.acts[+b.dataset.a!].run(); }));
  el.querySelector<HTMLElement>(".tx")!.onclick = () => el.classList.remove("show");
  el.classList.add("show");
  const life = ms ?? ((n.level === "err" ? 12000 : n.level === "warn" ? 8000 : 5000) + (n.acts.length ? 3000 : 0));
  const arm = (d: number) => { clearTimeout(hideT); hideT = window.setTimeout(() => el.classList.remove("show"), d); };
  arm(life);
  el.onmouseenter = () => clearTimeout(hideT);       // le message reste tant qu'on le lit
  el.onmouseleave = () => arm(2500);
}

/* ---------- taches ---------- */
export function jobStart(id: string, label: string, cancel?: () => void) { jobs.set(id, { id, label, pct: null, text: "", cancel, since: Date.now() }); refreshActivity(); }
export function jobUpdate(id: string, p: { pct?: number | null; text?: string; label?: string }) {
  const j = jobs.get(id); if (!j) return;
  if (p.pct !== undefined) j.pct = p.pct === null ? null : Math.min(1, Math.max(0, p.pct));
  if (p.text !== undefined) j.text = p.text; if (p.label !== undefined) j.label = p.label;
  refreshActivity();
}
export function jobEnd(id: string) { if (jobs.delete(id)) refreshActivity(); }
export const jobRunning = (id: string) => jobs.has(id);

/* ---------- bouton « Activite » + panneau ---------- */
export const ACTIVITY_BTN = `<button class="nav ax" id="axb" aria-haspopup="dialog" aria-expanded="false" title="Activité : tâches en cours et dernières notifications">
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>Activité<i class="bdg" id="axn" hidden></i></button>`;
let pop: HTMLElement | null = null;
function badge() {
  const b = document.getElementById("axn"); if (!b) return;
  const run = jobs.size;
  b.hidden = !(run || unseen);
  b.textContent = run ? String(run) : "!"; b.classList.toggle("bad", !run && unseen > 0); b.classList.toggle("run", run > 0);
  document.getElementById("axb")?.classList.toggle("busy", run > 0);
}
function refreshActivity() { badge(); if (pop) paintPop(); }
function paintPop() {
  if (!pop) return;
  const J = [...jobs.values()];
  pop.innerHTML = `<div class="axh"><b>Activité</b><button class="ib" id="axx" aria-label="Fermer" title="Fermer (Échap)">✕</button></div>
    ${J.length ? `<div class="axs">En cours</div>${J.map(j => `<div class="axj"><div class="axt"><span>${esc(j.label)}</span>${j.cancel ? `<button class="btn s" data-c="${esc(j.id)}">Annuler</button>` : ""}</div>
      <div class="axp"><i style="width:${j.pct === null ? 100 : Math.round(j.pct * 100)}%" class="${j.pct === null ? "ind" : ""}"></i></div><small>${esc(j.text || (j.pct === null ? "…" : `${Math.round(j.pct * 100)} %`))}</small></div>`).join("")}` : ""}
    <div class="axs">Récent</div>
    ${log.length ? log.slice(0, 15).map((n, i) => `<div class="axn" data-l="${n.level}"><i class="tdot" aria-hidden="true"></i><span class="axm"><small>${hhmm(n.at)}</small> ${esc(n.msg)}</span>${n.acts.map((a, k) => `<button class="btn s" data-n="${i}:${k}">${esc(a.label)}</button>`).join("")}</div>`).join("")
      : `<p class="axe">Rien pour l'instant. Les clips créés, partages et erreurs apparaîtront ici.</p>`}`;
  pop.querySelector<HTMLElement>("#axx")!.onclick = closeActivity;
  pop.querySelectorAll<HTMLElement>("[data-c]").forEach(b => (b.onclick = () => jobs.get(b.dataset.c!)?.cancel?.()));
  pop.querySelectorAll<HTMLElement>("[data-n]").forEach(b => (b.onclick = () => { const [i, k] = b.dataset.n!.split(":").map(Number); closeActivity(); log[i]?.acts[k]?.run(); }));
}
export function openActivity() {
  if (pop) return closeActivity();
  pop = document.createElement("div"); pop.id = "axp"; pop.setAttribute("role", "dialog"); pop.setAttribute("aria-label", "Activité");
  document.body.appendChild(pop); unseen = 0; badge(); paintPop();
  document.getElementById("axb")?.setAttribute("aria-expanded", "true");
  addEventListener("pointerdown", away, true); addEventListener("keydown", keyc, true);
  pop.querySelector<HTMLElement>("button")?.focus();
}
export function closeActivity() {
  if (!pop) return;
  pop.remove(); pop = null; document.getElementById("axb")?.setAttribute("aria-expanded", "false");
  removeEventListener("pointerdown", away, true); removeEventListener("keydown", keyc, true);
}
const away = (e: Event) => { const t = e.target as Node; if (pop && !pop.contains(t) && !(t as HTMLElement).closest?.("#axb")) closeActivity(); };
const keyc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); closeActivity(); document.getElementById("axb")?.focus(); } };
export function bindActivity() { const b = document.getElementById("axb"); if (b) b.onclick = () => openActivity(); badge(); }
