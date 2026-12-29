/* Onglet « Presets » : gestion des presets (source unique : presetstore.ts) et lancement du montage automatique. */
import { uniqueName, type MontagePreset, type Target } from "./montage";
import { chosenPreset, choosePreset, createPreset, deletePreset, duplicatePreset, getPreset, isBuiltin, listPresets, onPresets, setFavorite } from "./presetstore";
import { copyPreset, fxNamer, importPreset, openPresetForm, panelMontage, refused, resetMontageUi, summary, type MHost } from "./montageui";
import { activeItem, cancelItem, clearFinished, onQueue, queueItems, removeItem, STATUS_LABEL, type RenderItem } from "./renderqueue";
import { fxCatalog, fxDefaults, transCatalog, transKnown } from "./editor";
import { anchorIssues, compilePrompt, describeRules, EXAMPLES, removeRule, suggestName, validateDraft, type Catalog, type Draft, type Issue } from "./promptpreset";
import { Dictation, type VoiceFail, type VoiceState } from "./voice";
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
  /** Tes moments connus dans cette video, par type. Null : aucune donnee de partie (ils seront lus a l'ecran au moment du montage). */ moments(src: Source): Promise<Partial<Record<Target, number>> | null>;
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
  document.addEventListener("keydown", voiceEsc, true); document.addEventListener("visibilitychange", voiceHide);
  offs.push(() => { document.removeEventListener("keydown", voiceEsc, true); document.removeEventListener("visibilitychange", voiceHide); });
  h.sources().then(l => { if (here === visit) library = l; }, e => { console.error(e); if (here === visit) { library = []; libError = true; } }).then(() => { if (here === visit) drawSources(); });
}
/** Appele quand on quitte la page (desabonnements, micro libere). */
export function leavePresetsPage() { endVoice(); gen = null; visit++; offs.forEach(f => f()); offs = []; pg = null; importOpen = false; resetMontageUi(); }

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
      <button class="btn pri" id="pnew">+ Nouveau preset</button><button class="btn" id="pgen">✨ Générer un preset (IA / Vocal)</button><button class="btn" id="pimp" aria-expanded="false">Importer…</button></div>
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
  $("#pgen")!.onclick = openGen;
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
const KEEP = ["id", "data-b", "data-au", "data-fx", "data-fxdel", "data-keep", "data-cal"];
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
/** `top` : defilement de la liste a retrouver ; `added` : `p` vient d'etre cree, sa carte est montree meme si on annule. */
function openForm(p: MontagePreset | null, top = pg?.scrollTop ?? 0, added = false) {
  if (!pg) return;
  importOpen = false;
  openPresetForm(p, saved => {
    drawMain(); if (!pg) return;
    pg.scrollTop = top;
    if (saved) reveal(saved.id); else if (p && added) reveal(p.id); else ((p && card(p.id)?.querySelector<HTMLElement>('[data-a="edit"]')) || $("#pnew"))?.focus({ preventScroll: true });
  });
  pg.innerHTML = `<h1>Presets</h1><div class="pedit"><div id="pform" tabindex="-1"></div></div>`;
  drawForm();
}

/* ---------- generation par texte ou par la voix (compilateur : promptpreset.ts, micro : voice.ts) ---------- */
const cat: Catalog = { fx: k => fxDefaults(k), trans: k => transKnown(k) };
const MAX_TEXT = 1200;   // longueur lue par compilePrompt
/** Apercu affiche. `p` et `asked` suivent les regles retirees. `have` : moments de la video choisie (undefined = pas demandes ou pas encore connus). */
interface Gen { src: string; d: Draft; p: MontagePreset; asked: string[]; have?: Partial<Record<Target, number>> | null }
/* `genText` survit a « Retour » et au changement d'onglet. `myName` / `myFav` : l'utilisateur les a changes, une nouvelle generation n'y touche plus. */
let genText = "", gen: Gen | null = null, genTop = 0, genName = "", myName = false, genFav = false, myFav = false, warnHtml = "", dict: Dictation | null = null, gone: MutationObserver | null = null, live = "";
const field = () => $<HTMLTextAreaElement>("#pgtxt");

function openGen() {
  if (!pg) return;
  genTop = pg.scrollTop; importOpen = false; gen = null; myName = myFav = false;
  pg.innerHTML = `<h1>Générer un preset</h1><p class="sub">Marche sur ton PC, par mots-clés : aucun service d'IA, rien n'est envoyé. Seule la dictée peut passer par un service vocal en ligne.</p>
    <section class="pgn" data-v="off" aria-label="Ta demande">
      <div class="pgn-in"><label class="lbl" for="pgtxt">Décris le montage voulu</label><div class="pgn-box"><textarea class="pgn-t" id="pgtxt" rows="4" maxlength="${MAX_TEXT}" placeholder="Ex. : un zoom et un flash après chaque kill, format TikTok, 30 secondes max">${esc(genText)}</textarea><button class="btn pgn-mic" id="pgmic" aria-pressed="false"><i class="pgn-dot" aria-hidden="true"></i><span>Dicter</span></button></div></div>
      <div class="pgn-v" role="status" aria-live="polite"></div>
      <div class="pgn-ex"><div class="lbl">Exemples</div><div class="chips">${EXAMPLES.map((x, i) => `<button class="chip" data-ex="${i}">${esc(x)}</button>`).join("")}</div></div>
      <div class="edrow"><button class="btn pri" id="pggo">Générer</button><button class="btn" id="pgback">Retour</button></div></section>`;
  const t = field()!;
  t.oninput = textChanged;
  t.onkeydown = e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); if (!e.repeat) generate(); } };
  $("#pgmic")!.onclick = () => { if (dict && dict.state !== "off") dict.stop(); else startVoice(); };
  $(".pgn-ex")!.onclick = e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-ex]"); if (!b) return;
    const x = EXAMPLES[Number(b.dataset.ex)]; endVoice(); t.focus({ preventScroll: true }); t.select();
    if (!document.execCommand("insertText", false, x)) t.value = x;   // insere comme une frappe : Ctrl+Z rend le texte remplace
    textChanged();
  };
  $("#pggo")!.onclick = generate;
  $("#pgback")!.onclick = () => { backToList(); $("#pgen")?.focus({ preventScroll: true }); };
  drawVoice("off"); textChanged(); pg.scrollTop = 0; t.focus({ preventScroll: true }); t.setSelectionRange(t.value.length, t.value.length);
}
function backToList() { endVoice(); gen = null; drawMain(); if (pg) pg.scrollTop = genTop; }
function textChanged() { const t = field(); if (!t) return; genText = t.value; $<HTMLButtonElement>("#pggo")!.disabled = !genText.trim(); drawWarn(); }

/* --- dictee --- */
const VOICE: Record<VoiceState, string> = { off: "Ctrl+Entrée pour générer", starting: "Ouverture du micro…", listening: "Je t'écoute…", stopping: "Fin de la dictée…" };
function drawVoice(v: VoiceState | "error", fail?: VoiceFail) {
  const sec = $(".pgn"), box = $(".pgn-v"), t = field(), mic = $("#pgmic"); if (!sec || !box || !t || !mic) return;
  const on = v !== "off" && v !== "error", f = box.contains(document.activeElement) ? document.activeElement!.id : "";
  sec.dataset.v = v; t.readOnly = on; mic.setAttribute("aria-pressed", String(on)); put(mic.querySelector("span")!, on ? "Arrêter" : "Dicter");
  // le texte provisoire est deja dans le champ : un lecteur d'ecran ne le relit pas a chaque mot (il parlerait dans le micro)
  box.innerHTML = v === "error" ? `<span class="pgn-err">${esc(fail?.text ?? "")}</span>${fail?.fallback ? `<span class="pgn-help">Clique dans le champ puis appuie sur <kbd>Windows</kbd> + <kbd>H</kbd></span>` : ""}`
    : `<span class="pgn-st">${VOICE[v]}</span>${on ? `<span class="pgn-live" aria-hidden="true">${esc(live)}</span>${v === "stopping" ? "" : `<button class="btn s" id="pgstop">Arrêter</button>`}<button class="btn s" id="pgcancel">Annuler</button>` : ""}`;
  const stop = $("#pgstop"), cancel = $("#pgcancel");
  if (stop) stop.onclick = () => dict?.stop();
  if (cancel) { cancel.title = "Remet le texte d'avant la dictée (Échap)"; cancel.onclick = () => dict?.cancel(); }
  if (f) ($("#" + f) ?? t).focus({ preventScroll: true });   // le bouton qui avait le focus a pu disparaitre
}
/** Dicte a la position du curseur. Le texte d'avant est garde tel quel : « Annuler » le remet au caractere pres. */
function startVoice() {
  const t = field(); if (!t) return; endVoice(); live = "";
  const before = t.value, at = t.selectionEnd, a = before.slice(0, at), b = before.slice(at);
  const left = a && !/[\s'’(]$/.test(a) ? a + " " : a, right = b && !/^[\s,.;:!?)]/.test(b) ? " " + b : b;
  dict = new Dictation({
    onText: (final, interim) => {
      const said = `${final} ${interim}`.trim().slice(0, Math.max(0, MAX_TEXT - left.length - right.length)), c = said ? left.length + said.length : at;
      t.value = said ? left + said + right : before; t.setSelectionRange(c, c); if (!b) t.scrollTop = t.scrollHeight;
      live = interim; const l = $(".pgn-live"); if (l) put(l, live); textChanged();
    },
    onState: s => drawVoice(s),
    onError: f => { drawVoice("error", f); if (f.fallback) t.focus({ preventScroll: true }); },
  });
  gone = new MutationObserver(() => { if (!t.isConnected) endVoice(); }); gone.observe(pg!, { childList: true });   // l'editeur ou une partie s'est ouvert a la place de la page
  dict.start();
}
/** Arrete la dictee et libere le micro ; le texte affiche reste. */
function endVoice() { const d = dict; gone?.disconnect(); gone = null; if (!d) return; dict = null; const on = d.state !== "off"; d.stop(); d.dispose(); if (on) drawVoice("off"); }
function voiceEsc(e: KeyboardEvent) {
  if (e.key !== "Escape" || !dict || dict.state === "off" || document.querySelector(".modal, .ckov, .ctxm")) return;   // une fenetre ouverte par-dessus garde sa touche
  e.preventDefault(); e.stopPropagation(); dict.cancel();
}
/** Fenetre masquee ou reduite : le micro ne reste pas ouvert. */
function voiceHide() { if (document.hidden) endVoice(); }

/* --- apercu --- */
function generate() {
  const t = field(); if (!t) return; endVoice(); const src = t.value.trim(); if (!src) return;
  const d = compilePrompt(src, cat); gen = { src, d, p: d.preset, asked: d.asked };
  if (!myName) genName = d.preset.name; if (!myFav) genFav = d.favorite;
  drawGen(); void loadMoments();
}
/** Compare les moments attendus a ceux de la video choisie. Sans video choisie, rien n'est demande. */
async function loadMoments() {
  const g = gen, here = visit, s = sources().find(x => x.key === srcKey); if (!g?.d.understood || !s) return;
  try { const have = await h.moments(s); if (here !== visit || gen !== g) return; g.have = have; drawWarn(); } catch (e) { console.error(e); }   // simple conseil : son absence ne bloque rien
}
function drawGen() {
  const g = gen; if (!pg || !g) return;
  const s = document.createElement("section"), old = $(".pgr"); s.className = "pgr"; s.setAttribute("aria-label", "Aperçu du preset"); warnHtml = "";
  const warn = `<div class="pgr-w" role="status" aria-live="polite"></div>`;
  s.innerHTML = !g.d.understood ? warn : `<div class="pgr-h"><input class="pgr-n" id="pgname" maxlength="60" aria-label="Nom du preset" placeholder="Nom du preset" value="${esc(genName)}"><button class="star" id="pgfav" aria-label="Favori"></button></div>${warn}
    <ul class="pgr-l" aria-label="Règles du preset"></ul>
    <div class="edrow"><button class="btn pri" id="pgsave">Enregistrer</button><button class="btn" id="pgedit" title="Enregistre, puis ouvre le formulaire complet">Régler en détail…</button><button class="btn" id="pguse" title="Enregistre et choisit ce preset pour l'auto-montage">Enregistrer et utiliser</button></div>`;
  if (old) old.replaceWith(s); else pg.append(s);
  if (g.d.understood) {
    const n = $<HTMLInputElement>("#pgname")!; n.oninput = () => { genName = n.value; myName = true; n.removeAttribute("aria-invalid"); };
    $("#pgfav")!.onclick = () => { genFav = !genFav; myFav = true; drawFav(); };
    $(".pgr-l")!.onclick = e => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-x]"); if (b) dropRule(b.dataset.x!); };
    $("#pgsave")!.onclick = () => finishGen("save"); $("#pgedit")!.onclick = () => finishGen("edit"); $("#pguse")!.onclick = () => finishGen("use");
    drawFav(); drawRules();
  }
  drawWarn(); s.scrollIntoView({ block: "nearest" });
}
function drawFav() { const b = $("#pgfav"); if (!b) return; b.setAttribute("aria-pressed", String(genFav)); b.title = genFav ? "Retirer des favoris" : "Ajouter aux favoris"; put(b, genFav ? "★" : "☆"); }
function drawRules() {
  const ul = $(".pgr-l"), g = gen; if (!ul || !g) return;
  const rules = describeRules(g.p, g.asked, cat);
  ul.innerHTML = rules.map(r => `<li class="pgr-i${r.anchor ? " anchor" : ""}" data-asked="${r.asked ? 1 : 0}"><span class="pgr-ico" aria-hidden="true">${esc(r.ico)}</span><div><b>${esc(r.title)}</b><small>${esc(r.detail)}</small></div><em class="pgr-b">${r.asked ? "Demandé" : "Par défaut"}</em><button class="btn s pgr-x" data-x="${esc(r.id)}" aria-label="${esc(`Retirer : ${r.title}`)}">Retirer</button></li>`).join("");
  for (const id of ["#pgsave", "#pgedit", "#pguse"]) $<HTMLButtonElement>(id)!.disabled = !rules.length;
}
/** Avertissements : ceux de la demande, puis ceux de la video choisie (recalcules quand une regle est retiree). */
function drawWarn() {
  const box = $(".pgr-w"), g = gen; if (!box || !g) return;
  const l: Pick<Issue, "level" | "text">[] = [...g.d.issues, ...(g.have === undefined ? [] : anchorIssues(g.p, g.have))];
  if (genText.trim() !== g.src) l.unshift({ level: "info", text: "Texte modifié : régénère pour mettre à jour." });
  if (g.d.understood && !$(".pgr-i")) l.push({ level: "warn", text: "Plus aucune règle : régénère, ou change ta demande." });
  const html = l.map(i => `<p class="pgi" data-l="${i.level}">${esc(i.text)}</p>`).join(""); if (html !== warnHtml) box.innerHTML = warnHtml = html;   // appele a chaque frappe
}
function dropRule(id: string) {
  const g = gen; if (!g) return;
  const xs = () => [...(pg?.querySelectorAll<HTMLElement>(".pgr-x") ?? [])], i = xs().findIndex(b => b.dataset.x === id);
  g.p = removeRule(g.p, id); g.asked = g.asked.filter(a => a !== id);
  const n = $<HTMLInputElement>("#pgname")!; if (!myName && !g.d.named) n.value = genName = suggestName(g.p);
  drawRules(); drawWarn(); const left = xs(); (left[i] ?? left[left.length - 1] ?? n).focus({ preventScroll: true });
}
/** Enregistre le brouillon, une seule fois : `gen` est vide des que le preset existe. Refuse : la vue reste ouverte, intacte. */
function saveGen(): MontagePreset | null {
  const g = gen, n = $<HTMLInputElement>("#pgname"); if (!g || !n) return null;
  if (!n.value.trim()) { n.setAttribute("aria-invalid", "true"); n.focus(); h.toast("Donne un nom au preset.", "warn"); return null; }
  const v = validateDraft({ ...g.p, name: uniqueName(n.value.trim(), listPresets().map(p => p.name)) }, cat).preset, p = v && createPreset(v);
  if (!p) { h.toast(refused(true), "err"); return null; }
  gen = null; endVoice(); if (genText.trim() === g.src) genText = "";   // demande terminee ; un texte modifie depuis est garde
  if (genFav) setFavorite(p.id, true);
  return p;
}
function finishGen(how: "save" | "edit" | "use") {
  const p = saveGen(); if (!p || !pg) return;
  for (const k of ["mousedown", "click"] as const) pg.addEventListener(k, e => { if (e.detail > 1) { e.preventDefault(); e.stopPropagation(); } }, { capture: true, once: true });   // 2e clic d'un double clic : il tomberait sur l'ecran suivant
  if (how === "edit") { h.toast(`Preset « ${p.name} » enregistré`, "ok"); return openForm(p, genTop, true); }
  backToList();
  if (how === "use") act("use", p.id); else { h.toast(`Preset « ${p.name} » enregistré`, "ok"); reveal(p.id); }
}
