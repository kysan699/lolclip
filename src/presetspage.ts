/* Onglet « Presets » : gestion des presets (source unique : presetstore.ts) et lancement du montage automatique. */
import type { MontagePreset } from "./montage";
import { chosenPreset, choosePreset, deletePreset, duplicatePreset, getPreset, isBuiltin, listPresets, onPresets, setFavorite } from "./presetstore";
import { copyPreset, fxNamer, importPreset, openPresetForm, panelMontage, refused, resetMontageUi, summary, type MHost } from "./montageui";
import { activeItem, cancelItem, clearFinished, onQueue, queueItems, removeItem, STATUS_LABEL, type RenderItem } from "./renderqueue";
import { fxCatalog, transCatalog } from "./editor";
import { confirmDialog } from "./dialog";
import { matches } from "./listing";

/** Une video qui peut etre montee : clip, partie enregistree ou fichier choisi sur le PC. */
export interface Source { key: string; label: string; sub: string; kind: "clip" | "game" | "file" }
/** Ce que l'application (main.ts) fournit a la page. */
export interface PresetsHost {
  toast(msg: string, level?: "info" | "ok" | "warn" | "err"): void;
  /** Videos de la bibliotheque, les plus recentes d'abord. */ sources(): Promise<Source[]>;
  /** Boite de dialogue Windows ; null si annule. */ pickFile(): Promise<Source | null>;
  /** Lance l'analyse puis ouvre le montage ; `exportAfter` : exporte des que le montage est pret. */ launch(src: Source, presetId: string, exportAfter: boolean): void;
  /** Lit une video terminee dans le lecteur. */ play(path: string): void;
  /** Affiche le fichier dans le dossier. */ reveal(path: string): void;
  pickMusic(): Promise<MontagePreset["music"] | null>;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
type Filter = "all" | "fav" | "mine" | "builtin";
const FILTERS: [Filter, string][] = [["all", "Tous"], ["fav", "★ Favoris"], ["mine", "Les miens"], ["builtin", "Intégrés"]];
const EXP = "vauto:exp";
const getExp = () => { try { return localStorage.getItem(EXP) !== "0"; } catch { return true; } };
const setExp = (on: boolean) => { try { localStorage.setItem(EXP, on ? "1" : "0"); } catch { /* stockage indisponible */ } };

/* `pg` est null hors de l'onglet ; `visit` change a chaque entree / sortie : un await fini trop tard ne touche plus au DOM. */
let pg: HTMLElement | null = null, h!: PresetsHost, visit = 0, offs: (() => void)[] = [];
let library: Source[] | null = null, libError = false, srcKey = "", q = "", filter: Filter = "all", importOpen = false, launchedAt = 0;
const picked: Source[] = [];   // fichiers choisis sur le PC, gardes d'une visite a l'autre
const $ = <T extends HTMLElement = HTMLElement>(s: string) => pg?.querySelector<T>(s) ?? null;
const sources = () => { const l = library ?? []; return [...picked.filter(p => !l.some(s => s.key === p.key)), ...l]; };
const names = () => fxNamer(fxCatalog());
const pills = (p: MontagePreset) => summary(p, names()).map(s => `<span>${esc(s)}</span>`).join("");
const card = (id: string) => [...(pg?.querySelectorAll<HTMLElement>(".pcard2") ?? [])].find(c => c.dataset.id === id) ?? null;

export function renderPresetsPage(el: HTMLElement, host: PresetsHost) {
  leavePresetsPage(); pg = el; h = host; const here = visit;
  library = null; libError = false; drawMain();
  offs = [onQueue(drawQueue), onPresets(() => { drawChoice(); drawCards(); })];
  h.sources().then(l => { if (here === visit) library = l; }, e => { console.error(e); if (here === visit) { library = []; libError = true; } }).then(() => { if (here === visit) drawSources(); });
}
/** Appele quand on quitte la page (desabonnements). */
export function leavePresetsPage() { visit++; offs.forEach(f => f()); offs = []; pg = null; importOpen = false; resetMontageUi(); }

/* ---------- page ---------- */
function drawMain() {
  if (!pg) return;
  pg.innerHTML = `<h1>Presets</h1><p class="sub">Choisis une vidéo et un preset : le montage se fait tout seul.</p>
    <section class="pa" aria-label="Auto-montage"><div class="pa-steps">
      <div class="pa-step"><b class="pa-n" aria-hidden="true">1</b><div class="pa-b"><label class="lbl" for="pasrc">Vidéo</label><select id="pasrc"></select><button class="btn" id="pafile">Choisir un fichier…</button></div></div>
      <div class="pa-step"><b class="pa-n" aria-hidden="true">2</b><div class="pa-b"><label class="lbl" for="papre">Preset</label><select id="papre"></select><div class="mpt" id="pasum"></div></div></div>
      <div class="pa-step"><b class="pa-n" aria-hidden="true">3</b><div class="pa-b"><b>Montage</b><div class="pa-go"><label class="chk"><input type="checkbox" id="paexp"${getExp() ? " checked" : ""}><span>Exporter dès que c'est prêt</span></label><button class="btn pri" id="pago">⚡ Lancer l'auto-montage</button></div></div></div>
    </div></section>
    <section class="pq" id="pqs" aria-label="File des montages" style="display:none"><h3 class="sec">File des montages</h3><div class="pq-l"></div><div class="edrow"><button class="btn s" id="pqclr">Tout effacer</button></div></section>
    <h3 class="sec">Tes presets</h3>
    <div class="lbar" role="search"><input type="search" id="pq" placeholder="Nom, format, effet…" aria-label="Rechercher un preset" value="${esc(q)}">
      <div class="chips" id="pf">${FILTERS.map(([k, l]) => `<button class="chip" data-f="${k}">${l}</button>`).join("")}</div>
      <button class="btn pri" id="pnew">+ Nouveau preset</button><button class="btn" id="pimp" aria-expanded="false">Importer…</button></div>
    <div id="pibox"></div><div class="pgrid"></div>`;
  $<HTMLSelectElement>("#pasrc")!.onchange = e => { srcKey = (e.target as HTMLSelectElement).value; };
  $("#pafile")!.onclick = () => void pickFile();
  $<HTMLSelectElement>("#papre")!.onchange = e => choosePreset((e.target as HTMLSelectElement).value);
  $<HTMLInputElement>("#paexp")!.onchange = e => setExp((e.target as HTMLInputElement).checked);
  $("#pago")!.onclick = () => {
    const s = sources().find(x => x.key === srcKey); if (!s || Date.now() - launchedAt < 800) return;   // double clic : un seul montage
    launchedAt = Date.now(); h.launch(s, chosenPreset().id, $<HTMLInputElement>("#paexp")!.checked);
  };
  $("#pqclr")!.onclick = () => { clearFinished(); $("#pago")?.focus({ preventScroll: true }); };
  const search = $<HTMLInputElement>("#pq")!;
  search.oninput = () => { q = search.value; drawCards(); };
  search.onkeydown = e => { if (e.key === "Escape" && search.value) { e.stopPropagation(); search.value = q = ""; drawCards(); } };
  pg.querySelectorAll<HTMLElement>("#pf .chip").forEach(b => (b.onclick = () => { filter = b.dataset.f as Filter; drawCards(); }));
  $("#pnew")!.onclick = () => openForm(null);
  $("#pimp")!.onclick = () => { importOpen = !importOpen; drawImport(); };
  $(".pgrid")!.onclick = e => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-a]"); if (b) act(b.dataset.a!, b.closest<HTMLElement>(".pcard2")?.dataset.id ?? ""); };
  drawSources(); drawChoice(); drawQueue(); drawImport(); drawCards();
}

/* ---------- auto-montage ---------- */
function drawSources() {
  const sel = $<HTMLSelectElement>("#pasrc"); if (!sel) return;
  const l = sources(); if (library && !l.some(s => s.key === srcKey)) srcKey = l[0]?.key ?? "";
  sel.innerHTML = l.length ? l.map(s => `<option value="${esc(s.key)}"${s.key === srcKey ? " selected" : ""}>${esc(s.label)} · ${esc(s.sub)}</option>`).join("")
    : `<option value="">${!library ? "Chargement…" : libError ? "Liste indisponible : choisis un fichier" : "Aucune vidéo : choisis un fichier"}</option>`;
  sel.disabled = !l.length;
  $<HTMLButtonElement>("#pago")!.disabled = !l.some(s => s.key === srcKey);
}
async function pickFile() {
  const here = visit; let s: Source | null = null;
  try { s = await h.pickFile(); } catch (e) { h.toast("Choix du fichier impossible : " + String(e), "err"); }
  if (!s) return;
  const key = s.key; if (!picked.some(x => x.key === key)) picked.unshift(s);
  srcKey = key; if (here === visit) drawSources();
}
/** Preset de l'auto-montage : liste (favoris en premier) et resume. */
function drawChoice() {
  const sel = $<HTMLSelectElement>("#papre"); if (!sel) return;
  const p = chosenPreset();
  sel.innerHTML = listPresets().map(x => `<option value="${esc(x.id)}"${x.id === p.id ? " selected" : ""}>${x.isFavorite ? "★ " : ""}${esc(x.ico)} ${esc(x.name)}</option>`).join("");
  $("#pasum")!.innerHTML = pills(p);
}

/* ---------- file ---------- */
type QAct = [id: string, label: string, run: (i: RenderItem) => void, pri?: boolean];
/** Actions possibles, selon l'etat. Pendant un export, le plan ne se rouvre pas : un second export toucherait au meme element. */
function queueActs(i: RenderItem): QAct[] {
  if (activeItem(i)) return [["cancel", "Annuler", x => cancelItem(x.id)]];
  const out: QAct[] = [];
  if (i.open) out.push(["open", "Ouvrir dans Montage", x => x.open?.(), i.status === "pret"]);
  if (i.path) out.push(["play", "Lire", x => h.play(x.path!), true], ["show", "Afficher le fichier", x => h.reveal(x.path!)]);
  if (i.retry && (i.status === "erreur" || i.status === "annule")) out.push(["retry", "Réessayer", x => x.retry?.()]);
  out.push(["rm", "Retirer", x => removeItem(x.id)]);
  return out;
}
const put = (el: HTMLElement, t: string) => { if (el.textContent !== t) el.textContent = t; };
/** Met la file a jour sur place : seuls les textes, la barre et les boutons qui ont change sont touches (plusieurs appels par seconde). */
function drawQueue() {
  const sec = $("#pqs"), box = $(".pq-l"); if (!sec || !box) return;
  const items = queueItems(), rows = new Map([...box.querySelectorAll<HTMLElement>(".pq-i")].map(r => [Number(r.dataset.i), r]));
  let lost = false;   // le bouton qui avait le focus a disparu
  for (const [id, r] of rows) if (!items.some(x => x.id === id)) { lost ||= r.contains(document.activeElement); r.remove(); rows.delete(id); }
  items.forEach((it, n) => {
    let r = rows.get(it.id);
    if (!r) {
      r = document.createElement("article"); r.className = "pq-i"; r.dataset.i = String(it.id);
      r.innerHTML = `<div class="pq-m"><b></b><small></small></div><div class="pq-p" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></div><span class="pq-s"></span><div class="pq-a"></div>`;
    }
    if (box.children[n] !== r) box.insertBefore(r, box.children[n] ?? null);
    const on = activeItem(it), pct = it.pct === null ? null : Math.round(Math.min(1, Math.max(0, it.pct)) * 100), $r = (s: string) => r.querySelector<HTMLElement>(s)!;
    if (r.dataset.s !== it.status) r.dataset.s = it.status;
    if (r.getAttribute("aria-label") !== it.label) r.setAttribute("aria-label", it.label);
    put($r(".pq-m b"), it.label); if ($r(".pq-m b").title !== it.label) $r(".pq-m b").title = it.label;
    put($r(".pq-m small"), [it.preset || "Export manuel", it.text].filter(Boolean).join(" · "));
    put($r(".pq-s"), STATUS_LABEL[it.status] + (on && pct !== null ? ` ${pct} %` : ""));
    const bar = $r(".pq-p"), fill = $r(".pq-p > i"), ind = on && pct === null && it.status !== "attente", w = `${pct ?? 0}%`;
    bar.style.visibility = on || it.status === "termine" ? "" : "hidden"; fill.classList.toggle("ind", ind); if (fill.style.width !== w) fill.style.width = w;
    bar.setAttribute("aria-label", `Progression : ${it.label}`); if (pct === null) bar.removeAttribute("aria-valuenow"); else bar.setAttribute("aria-valuenow", String(pct));
    const acts = queueActs(it), sig = acts.map(a => a[0]).join(), ab = $r(".pq-a");
    if (ab.dataset.k === sig) return;
    const had = ab.contains(document.activeElement); ab.dataset.k = sig;
    ab.innerHTML = acts.map(([id, l, , pri]) => `<button class="btn s${pri ? " pri" : ""}" data-q="${id}" aria-label="${esc(`${l} : ${it.label}`)}">${l}</button>`).join("");
    ab.querySelectorAll<HTMLElement>("[data-q]").forEach(b => (b.onclick = () => { const cur = queueItems().find(x => x.id === it.id); if (cur) queueActs(cur).find(a => a[0] === b.dataset.q)?.[2](cur); }));
    if (had) ab.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  });
  sec.style.display = items.length ? "" : "none";
  $("#pqclr")!.style.display = items.some(i => ["termine", "erreur", "annule"].includes(i.status)) ? "" : "none";
  if (lost) (box.querySelector<HTMLElement>("button") ?? $("#pago"))?.focus({ preventScroll: true });
}

/* ---------- liste des presets ---------- */
function drawImport() {
  const box = $("#pibox"); if (!box) return;
  $("#pimp")!.setAttribute("aria-expanded", String(importOpen));
  box.innerHTML = importOpen ? `<div class="pedit"><textarea id="ptxt" rows="5" placeholder="Colle ici le texte d'un preset copié depuis LoL Clip" aria-label="Texte du preset à importer" spellcheck="false"></textarea><div class="edrow"><button class="btn s pri" id="piok">Importer</button><button class="btn s" id="pino">Annuler</button></div></div>` : "";
  if (!importOpen) return;
  const txt = $<HTMLTextAreaElement>("#ptxt")!, close = () => { importOpen = false; drawImport(); $("#pimp")?.focus(); }; txt.focus();
  $("#pino")!.onclick = close;
  $("#piok")!.onclick = () => { const p = importPreset(txt.value, h.toast); if (!p) return txt.focus(); close(); reveal(p.id); };
}
const shown = () => listPresets().filter(p => (filter === "all" || (filter === "fav" ? !!p.isFavorite : isBuiltin(p.id) === (filter === "builtin")))
  && matches(q, [p.name, p.desc, ...summary(p, names())].join(" ")));
function drawCards() {
  const box = $(".pgrid"); if (!box) return;
  pg!.querySelectorAll<HTMLElement>("#pf .chip").forEach(b => { const on = b.dataset.f === filter; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  const f = box.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null, fid = f?.closest<HTMLElement>(".pcard2")?.dataset.id, fa = f?.dataset.a;
  const one = chosenPreset().id, list = shown();
  box.innerHTML = list.map(p => { const own = !isBuiltin(p.id), n = esc(p.name); return `<article class="mpc pcard2${p.isFavorite ? " fav" : ""}${one === p.id ? " one" : ""}" data-id="${esc(p.id)}" aria-label="${n}">
      <div class="mph"><span class="mpi" aria-hidden="true">${esc(p.ico)}</span><div><b>${n}</b>${own ? "" : ` <em class="mpb">intégré</em>`}${one === p.id ? ` <em class="mpb" title="Preset de l'auto-montage">choisi</em>` : ""}<small>${esc(p.desc || "Preset personnalisé")}</small></div></div>
      <button class="star" data-a="fav" aria-pressed="${!!p.isFavorite}" aria-label="Favori : ${n}" title="${p.isFavorite ? "Retirer des favoris" : "Ajouter aux favoris"}">${p.isFavorite ? "★" : "☆"}</button>
      <div class="mpt">${pills(p)}</div>
      <div class="edrow"><button class="btn pri s" data-a="use" aria-label="Utiliser : ${n}" title="Choisir ce preset pour l'auto-montage">⚡ Utiliser</button>
        <button class="btn s" data-a="edit" aria-label="${own ? "Modifier" : "Personnaliser"} : ${n}">${own ? "Modifier" : "Personnaliser"}</button>
        <button class="btn s" data-a="dup" aria-label="Dupliquer : ${n}">Dupliquer</button>
        <button class="btn s" data-a="share" aria-label="Copier : ${n}" title="Copie la recette (texte) pour l'envoyer à un ami">Copier</button>
        ${own ? `<button class="btn s danger-t" data-a="del" aria-label="Supprimer : ${n}">Supprimer</button>` : ""}</div></article>`; }).join("") || emptyList();
  if (f) (fid ? card(fid)?.querySelector<HTMLElement>(`[data-a="${fa}"]`) ?? $("#pq") : $("#pq"))?.focus({ preventScroll: true });
}
function emptyList(): string {
  const [t, m, a, l] = q.trim() ? ["Rien ne correspond", "", "reset", "Effacer la recherche et les filtres"]
    : filter === "fav" ? ["Aucun favori", "Clique sur l'étoile ☆ d'un preset pour le retrouver ici et en tête de liste.", "reset", "Voir tous les presets"]
    : ["Aucun preset à toi", "Crée ta recette, ou personnalise un preset intégré.", "new", "+ Nouveau preset"];
  return `<div class="empty"><b>${t}</b>${m ? `<p>${m}</p>` : ""}<button class="btn" data-a="${a}">${l}</button></div>`;
}
const resetFilters = () => { q = ""; filter = "all"; const s = $<HTMLInputElement>("#pq"); if (s) s.value = ""; };
/** Montre la carte d'un preset ajoute ou modifie, meme si la recherche ou le filtre la cachait. */
function reveal(id: string) {
  if (!card(id)) { resetFilters(); drawCards(); }
  const c = card(id); c?.scrollIntoView({ block: "center" }); c?.querySelector<HTMLElement>('[data-a="use"]')?.focus({ preventScroll: true });
}
function act(a: string, id: string) {
  if (a === "reset") { resetFilters(); drawCards(); $("#pq")?.focus(); return; }
  if (a === "new") return openForm(null);
  const p = getPreset(id); if (!p || !pg) return;
  if (a === "fav") setFavorite(id, !p.isFavorite);
  else if (a === "use") { choosePreset(id); pg.scrollTop = 0; const go = $<HTMLButtonElement>("#pago")!; (go.disabled ? $("#pafile")! : go).focus({ preventScroll: true }); h.toast(`« ${p.name} » choisi pour l'auto-montage`, "ok"); }
  else if (a === "edit") openForm(p);
  else if (a === "dup") { const c = duplicatePreset(id); if (!c) return h.toast(refused(true), "err"); h.toast("Preset dupliqué", "ok"); reveal(c.id); }
  else if (a === "share") copyPreset(p, h.toast);
  else if (a === "del") void askDelete(p);
}
async function askDelete(p: MontagePreset) {
  const here = visit, r = await confirmDialog({ title: "Supprimer ce preset ?", body: `<b>${esc(p.name)}</b>`, note: "Les montages et les vidéos déjà faits avec ce preset ne changent pas.", confirm: "Supprimer" });
  if (here !== visit) return;
  if (r.ok) { if (deletePreset(p.id)) h.toast(`Preset « ${p.name} » supprimé`, "ok"); else h.toast("Suppression impossible", "err"); }
  (card(p.id)?.querySelector<HTMLElement>('[data-a="del"]') ?? $("#pq"))?.focus({ preventScroll: true });
}

/* ---------- formulaire (celui de montageui.ts) ---------- */
const KEEP = ["id", "data-b", "data-au", "data-fx", "data-fxdel", "data-keep"];
/** Affiche ou reaffiche le formulaire, sans perdre le focus clavier. */
function drawForm() {
  const box = $("#pform"); if (!box) return;
  const f = box.contains(document.activeElement) ? document.activeElement! : null, k = f && KEEP.find(a => f.hasAttribute(a)), sel = k ? `[${k}="${CSS.escape(f.getAttribute(k)!)}"]` : "";
  const name = () => box.querySelector<HTMLElement>('[data-b="name"]'), had = !!name(), empty = !box.firstChild;
  panelMontage(box, {
    toast: m => h.toast(m), fxList: fxCatalog, transList: transCatalog, pickMusic: async () => (await h.pickMusic()) ?? null, changed: () => { /* onPresets previent deja la page */ }, redraw: drawForm,
  } satisfies MHost);
  if (empty || had !== !!name()) { pg!.scrollTop = 0; (name() ?? box.querySelector<HTMLElement>(".mtype"))?.focus({ preventScroll: true }); }
  else if (f) ((sel && box.querySelector<HTMLElement>(sel)) || box).focus({ preventScroll: true });
}
function openForm(p: MontagePreset | null) {
  if (!pg) return;
  const top = pg.scrollTop; importOpen = false;
  openPresetForm(p, saved => {
    drawMain(); if (!pg) return;
    pg.scrollTop = top;
    if (saved) reveal(saved.id); else ((p && card(p.id)?.querySelector<HTMLElement>('[data-a="edit"]')) || $("#pnew"))?.focus({ preventScroll: true });
  });
  pg.innerHTML = `<h1>Presets</h1><div class="pedit"><div id="pform" tabindex="-1"></div></div>`;
  drawForm();
}
