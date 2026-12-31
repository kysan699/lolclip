/* Export groupe : choix des montages, preparation, progression et rapport. (agent `editor`)
   La logique est dans batch.ts et renderqueue.ts ; les lignes de la file sont aussi celles de l'onglet Presets (`paintRows`). */
import { applyPar, batchActive, batchView, cancelBatch, getPar, MAX_BATCH, onBatch, retryFailed, startBatch, type BatchEntry, type BatchGate, type BatchView, type Par } from "./batch";
import { openSheet, type Sheet } from "./dialog";
import { jobEnd, jobStart, jobUpdate, notify } from "./jobs";
import { matches } from "./listing";
import { listPresets, chosenPreset } from "./presetstore";
import { activeItem, batchState, cancelItem, holdItem, onQueue, pauseBatch, queueItems, STATUS_LABEL, type RenderStatus } from "./renderqueue";

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const n = (x: number, one: string, many = one + "s") => `${x} ${x > 1 ? many : one}`;

/* ---------- lignes de la file ---------- */
export interface QRow { id: number; label: string; sub: string; status: RenderStatus; pct: number | null }
export type QAct = [id: string, label: string, run: () => void, pri?: boolean];
export const put = (el: HTMLElement, t: string) => { if (el.textContent !== t) el.textContent = t; };
/** Met la file a jour sur place : seuls les textes, la barre et les boutons qui ont change sont touches (plusieurs appels par seconde). Vrai si le bouton qui avait le focus a disparu. */
export function paintRows(box: HTMLElement, items: readonly QRow[], actsOf: (id: number) => QAct[]): boolean {
  const rows = new Map([...box.querySelectorAll<HTMLElement>(".pq-i")].map(r => [Number(r.dataset.i), r])); let lost = false;
  for (const [id, r] of rows) if (!items.some(x => x.id === id)) { lost ||= r.contains(document.activeElement); r.remove(); rows.delete(id); }
  items.forEach((it, i) => {
    let r = rows.get(it.id);
    if (!r) {
      r = document.createElement("article"); r.className = "pq-i"; r.dataset.i = String(it.id);
      r.innerHTML = `<div class="pq-m"><b></b><small></small></div><div class="pq-p" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></div><span class="pq-s"></span><div class="pq-a"></div>`;
    }
    if (box.children[i] !== r) box.insertBefore(r, box.children[i] ?? null);
    const on = activeItem(it as never), pct = it.pct === null ? null : Math.round(Math.min(1, Math.max(0, it.pct)) * 100), $r = (s: string) => r.querySelector<HTMLElement>(s)!;
    if (r.dataset.s !== it.status) r.dataset.s = it.status;
    if (r.getAttribute("aria-label") !== it.label) r.setAttribute("aria-label", it.label);
    put($r(".pq-m b"), it.label); if ($r(".pq-m b").title !== it.label) $r(".pq-m b").title = it.label;
    put($r(".pq-m small"), it.sub);
    put($r(".pq-s"), STATUS_LABEL[it.status] + (on && pct !== null ? ` ${pct} %` : ""));
    const bar = $r(".pq-p"), fill = $r(".pq-p > i"), ind = on && pct === null && it.status !== "attente" && it.status !== "pause", w = `${pct ?? 0}%`;
    bar.style.visibility = on || it.status === "termine" ? "" : "hidden"; fill.classList.toggle("ind", ind); if (fill.style.width !== w) fill.style.width = w;
    bar.setAttribute("aria-label", `Progression : ${it.label}`); if (pct === null) bar.removeAttribute("aria-valuenow"); else bar.setAttribute("aria-valuenow", String(pct));
    const acts = actsOf(it.id), sig = acts.map(a => a[0]).join(), ab = $r(".pq-a");
    if (ab.dataset.k === sig) return;
    const had = ab.contains(document.activeElement); ab.dataset.k = sig;
    ab.innerHTML = acts.map(([id, l, , pri]) => `<button class="btn s${pri ? " pri" : ""}" data-q="${id}" aria-label="${esc(`${l} : ${it.label}`)}">${l}</button>`).join("");
    ab.querySelectorAll<HTMLElement>("[data-q]").forEach(b => (b.onclick = () => actsOf(it.id).find(a => a[0] === b.dataset.q)?.[2]()));
    if (had) ab.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  });
  return lost;
}
/** Pause, reprise et annulation d'un element de la file : communs aux deux ecrans. */
export function liveActs(id: number, status: RenderStatus): QAct[] {
  const out: QAct[] = [];
  if (status === "attente") out.push(["hold", "Pause", () => holdItem(id, true)]);
  if (status === "pause") out.push(["go", "Reprendre", () => holdItem(id, false), true]);
  out.push(["cancel", "Annuler", () => cancelItem(id)]); return out;
}

/* ---------- choix ---------- */
/** Un montage proposable. `needsPreset` : video brute, montee avec le preset choisi dans la fenetre. */
export interface Pick { key: string; group: "pret" | "version" | "video"; label: string; sub: string; needsPreset?: boolean; entry(presetId: string): BatchEntry }
export interface BatchHost {
  picks(): Promise<Pick[]>; /** Affiche la page a rouvrir apres la preparation et bloque l'editeur pendant. */ enter(): boolean; leave(): void;
  play(path: string): void; reveal(path: string): void; /** Des videos ont ete creees. */ changed(): void;
}
const GROUPS: [Pick["group"], string, string][] = [["pret", "Montages prêts", "Déjà préparés par le montage auto."], ["version", "Versions enregistrées", "Sauvées avec « Versions » dans l'éditeur, plus la dernière sauvegarde auto."], ["video", "Clips et parties", "Montés avec le preset choisi, puis exportés."]];
const JOB = "lot"; let sheet: Sheet | null = null, host: BatchHost | null = null;

/** Ouvre le choix des montages, ou la progression si un export groupe est en cours. Les montages prets sont coches d'avance. */
export function openBatch(h: BatchHost) { host = h; if (batchActive()) showProgress(); else void showPicker(h); }
/** Exporte d'un coup tous les montages prets de la file. */
export async function exportReady(h: BatchHost) { host = h; const l = (await h.picks().catch(() => [])).filter(p => p.group === "pret"); if (l.length) launch(l.map(p => p.entry(chosenPreset().id))); }

async function showPicker(h: BatchHost) {
  sheet?.close();
  const s = sheet = openSheet({ title: "Export groupé", cls: "bx", closed: () => { if (sheet === s) sheet = null; }, body: `
    <p class="sub">Coche ce que tu veux exporter. Tout part en une fois, dans le dossier « Shorts ».</p>
    <div class="bx-f"><input type="search" id="bxq" placeholder="Filtrer…" aria-label="Filtrer la liste"><label for="bxp">Preset des clips</label><select id="bxp">${listPresets().map(p => `<option value="${esc(p.id)}"${p.id === chosenPreset().id ? " selected" : ""}>${p.isFavorite ? "★ " : ""}${esc(p.ico)} ${esc(p.name)}</option>`).join("")}</select></div>
    <div class="bx-l" role="group" aria-label="Montages à exporter"><p class="hint">Chargement…</p></div>
    <div class="bx-bar"><span class="bx-n" role="status" aria-live="polite"></span><button class="btn s" id="bxall">Tout cocher</button><span class="sp"></span>
      <label for="bxpar" title="Auto : 2 à la fois si ton PC a au moins 12 cœurs logiques et 16 Go de mémoire, sinon 1">En même temps</label><select id="bxpar">${([["auto", "Auto"], ["1", "1"], ["2", "2"]] as [Par, string][]).map(([v, l]) => `<option value="${v}"${getPar() === v ? " selected" : ""}>${l}</option>`).join("")}</select>
      <button class="btn pri" id="bxgo" disabled>Exporter</button></div>` });
  const list = s.$(".bx-l")!, go = s.$<HTMLButtonElement>("#bxgo")!, all = s.$<HTMLButtonElement>("#bxall")!, q = s.$<HTMLInputElement>("#bxq")!, on = new Set<string>(); let picks: Pick[] = [], last = -1;
  const boxes = () => [...list.querySelectorAll<HTMLInputElement>("input[data-k]")];
  const isFull = (vis: HTMLInputElement[]) => vis.length > 0 && (vis.every(b => b.checked) || (on.size >= MAX_BATCH && vis.some(b => b.checked)));
  const count = () => {
    const vis = boxes(), full = isFull(vis);
    s.$(".bx-n")!.textContent = on.size ? `${n(on.size, "sélectionné")}${on.size >= MAX_BATCH ? " (maximum)" : ""}` : "Aucune sélection";
    go.disabled = !on.size; go.textContent = on.size ? `Exporter ${on.size === 1 ? "1 vidéo" : `${on.size} vidéos`}` : "Exporter"; all.disabled = !vis.length; all.textContent = full ? "Tout décocher" : "Tout cocher";
  };
  const set = (b: HTMLInputElement, v: boolean) => { const k = b.dataset.k!; if (v && !on.has(k) && on.size >= MAX_BATCH) v = false; b.checked = v; if (v) on.add(k); else on.delete(k); };
  const draw = () => {
    last = -1; let i = 0;
    list.innerHTML = GROUPS.map(([g, title, hint]) => {
      const l = picks.filter(p => p.group === g && matches(q.value, `${p.label} ${p.sub}`)); if (!l.length) return "";
      return `<section><h3>${title} <small>${l.length}</small></h3><p class="hint">${hint}</p>${l.map(p => `<label class="bx-r"><input type="checkbox" data-k="${esc(p.key)}" data-i="${i++}"${on.has(p.key) ? " checked" : ""}><span><b>${esc(p.label)}</b><small>${esc(p.sub)}</small></span></label>`).join("")}</section>`;
    }).join("") || `<p class="hint">${picks.length ? "Rien ne correspond à ce filtre." : "Rien à exporter pour l'instant : enregistre une partie ou crée un clip."}</p>`;
    count();
  };
  list.onclick = e => {   // Maj + clic : toute la plage prend l'etat de la case cliquee
    const b = e.target as HTMLElement; if (!(b instanceof HTMLInputElement)) return;
    const i = Number(b.dataset.i), [a, z] = e.shiftKey && last >= 0 ? [Math.min(last, i), Math.max(last, i)] : [i, i], v = b.checked;
    boxes().slice(a, z + 1).forEach(x => set(x, v)); last = i; count();
  };
  all.onclick = () => { const vis = boxes(), v = !isFull(vis); vis.forEach(b => set(b, v)); count(); };
  q.oninput = draw; s.$<HTMLSelectElement>("#bxpar")!.onchange = e => void applyPar((e.target as HTMLSelectElement).value as Par);
  go.onclick = () => { const id = s.$<HTMLSelectElement>("#bxp")!.value, l = picks.filter(p => on.has(p.key)).map(p => p.entry(id)); if (l.length) launch(l); };
  q.focus();
  try { picks = await h.picks(); } catch (e) { list.innerHTML = `<p class="pgi" data-l="warn">Liste indisponible : ${esc(String(e))}</p>`; return; }
  if (sheet !== s) return;
  picks.filter(p => p.group === "pret").slice(0, MAX_BATCH).forEach(p => on.add(p.key)); draw();
}

/* ---------- progression et rapport ---------- */
const gate: BatchGate = { enter: () => { const ok = !!host?.enter(); if (ok) showProgress(); return ok; }, leave: () => { host?.leave(); draw(); }, done: report };
function launch(l: BatchEntry[]) { pauseBatch(false); void applyPar(); if (!batchActive()) jobStart(JOB, "Export groupé", cancelBatch); startBatch(l, gate); showProgress(); }
export const summaryText = (v: BatchView) => [v.ok ? n(v.ok, "vidéo exportée", "vidéos exportées") : "", v.failed ? n(v.failed, "échec") : "", v.cancelled ? n(v.cancelled, "annulée") : ""].filter(Boolean).join(" · ") || "Rien n'a été exporté";
function report(v: BatchView) {
  jobEnd(JOB); if (v.ok) host?.changed(); draw();
  if (!sheet) notify(`Export groupé terminé : ${summaryText(v)}`, { level: v.failed ? "warn" : v.ok ? "ok" : "info", acts: [{ label: "Voir", run: showProgress }] });
}
function showProgress() {
  if (sheet?.el.classList.contains("bx-p")) return draw();
  sheet?.close();
  const s = sheet = openSheet({ title: "Export groupé", cls: "bx bx-p", locked: () => !!batchView().preparing, closed: () => { if (sheet === s) sheet = null; }, body: `
    <p class="bx-t" role="status" aria-live="polite"></p><div class="pq-p bx-g" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Progression de l'export groupé"><i></i></div><p class="pgi bx-w" data-l="info" hidden></p>
    <div class="pq bx-l"><div class="pq-l"></div></div>
    <div class="dact"><button class="btn" data-b="stop">Tout annuler</button><button class="btn" data-b="pause"></button><button class="btn" data-b="retry">Réessayer les échecs</button><button class="btn" data-b="dir">Ouvrir le dossier</button><button class="btn pri" data-b="hide"></button></div>` });
  s.$("[data-b=stop]")!.onclick = cancelBatch; s.$("[data-b=pause]")!.onclick = () => pauseBatch(!batchState().paused); s.$("[data-b=retry]")!.onclick = () => { if (!batchActive()) jobStart(JOB, "Export groupé", cancelBatch); retryFailed(); };
  s.$("[data-b=dir]")!.onclick = () => { const p = batchView().rows.find(r => r.path)?.path; if (p) host?.reveal(p); }; s.$("[data-b=hide]")!.onclick = s.close;
  draw(); s.$("[data-b=hide]")!.focus();
}
function draw() {
  const v = batchView(), st = batchState(), done = v.rows.length - v.left, pct = Math.round(v.pct * 100);
  if (v.left) jobUpdate(JOB, { pct: v.pct, text: `${done} / ${v.rows.length}` });
  const s = sheet; if (!s?.el.classList.contains("bx-p")) return;
  const wait = v.left > 0 && !v.preparing, show = (k: string, y: boolean) => { const b = s.$(`[data-b=${k}]`)!; if (b.hidden === y) b.hidden = !y; return b; };
  put(s.$(".bx-t")!, v.preparing ? `Préparation : ${v.preparing}. Les exports continuent ensuite en arrière-plan.` : v.left ? `${done} sur ${v.rows.length} terminé${done > 1 ? "s" : ""}` : `Terminé : ${summaryText(v)}`);
  const g = s.$(".bx-g")!; g.setAttribute("aria-valuenow", String(pct)); (g.firstElementChild as HTMLElement).style.width = pct + "%"; s.el.dataset.s = v.left ? "on" : v.failed ? "ko" : "ok";
  const w = s.$(".bx-w")!; w.hidden = !(wait && (st.paused || st.inGame)); put(w, st.inGame ? "En attente : une partie est en cours d'enregistrement. Les exports reprendront tout seuls après." : "En pause : l'export commencé se termine, les suivants attendent.");
  show("stop", v.left > 0); put(show("pause", v.left > 0), st.paused ? "Reprendre" : "Pause"); show("retry", !v.left && v.failed > 0); show("dir", v.ok > 0 && !v.left);
  const hide = s.$<HTMLButtonElement>("[data-b=hide]")!; hide.disabled = !!v.preparing; put(hide, v.left ? "Continuer en arrière-plan" : "Fermer"); s.$<HTMLButtonElement>("[data-close]")!.hidden = !!v.preparing;
  paintRows(s.$(".pq-l")!, v.rows.map(r => ({ ...r, sub: [r.preset, r.path && !r.text ? r.path.split(/[\\/]/).pop() : r.text].filter(Boolean).join(" · ") })), id => {
    const r = batchView().rows.find(x => x.id === id); if (!r) return []; const it = queueItems().find(x => x.id === id);
    if (activeItem(r as never)) return liveActs(id, r.status);
    const out: QAct[] = []; if (r.path) out.push(["play", "Lire", () => { sheet?.close(); host?.play(r.path!); }, true], ["show", "Afficher", () => host?.reveal(r.path!)]);
    if (it?.retry && !r.path) out.push(["retry", "Réessayer", () => { if (!batchActive()) jobStart(JOB, "Export groupé", cancelBatch); it.retry!(); }]);
    return out;
  });
  if (document.activeElement === document.body) s.el.focus({ preventScroll: true });   // le bouton utilise a disparu : le clavier reste dans la fenetre
}
onBatch(draw); onQueue(draw);
