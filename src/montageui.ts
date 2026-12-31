/* Panneau « Presets » de l'editeur : liste (un clic = montage automatique), edition d'une recette, capture du style actuel, import / export.
   Le formulaire sert aussi a l'onglet « Presets » (openPresetForm). Aucune logique de montage ici (voir montage.ts) et aucune ecriture directe
   (voir presetstore.ts) : ce module ne manipule que le DOM de son panneau. */
import { autoName, blankPreset, defaultAuto, FALLBACKS, fromType, getAuto, loadPresets, LOOKS, sanitizePreset, RULE_BOUNDS, isAnchor, TARGETS, TYPES, uniqueName, FX_TARGETS, type AutoRecipe, type FxRule, type MontagePreset, type PFrame, type PMusic, type POverlay, type Target } from "./montage";
import { choosePreset, chosenPreset, createPreset, deletePreset, duplicatePreset, isBuiltin, listPresets, savePreset, setFavorite, setOpenPreset } from "./presetstore";
import { decodePreset, encodePreset, findClash, MAX_CODE, type Clash } from "./presetcode";
import { describeRules, validateDraft, type Catalog } from "./promptpreset";
import { openSheet } from "./dialog";
import { FXD, isFx } from "./effects";
import { TOPICS, type MontagePlan } from "./autoassemble";

export interface MHost {
  /** Applique le preset au montage en cours (annulable d'un Ctrl+Z). Absent hors de l'editeur (onglet Presets). */ apply?(p: MontagePreset): void;
  /** Recette deduite du montage actuel. Absent hors de l'editeur. */ capture?(name: string): MontagePreset;
  toast(m: string): void;
  fxList(): [string, string][]; transList(): [string, string][];
  /** Cadrage et style d'overlay actuels (absents hors de l'editeur), et choix d'une musique sur le PC (null = annule). */
  frame?(): PFrame; overlay?(): POverlay; pickMusic(): Promise<PMusic | null>;
  /** La liste des presets a change (menu du haut, palette de commandes). */ changed(): void;
  /** Effets et transitions connus de cette version (import d'un code). */ cat: Catalog;
  /** Reaffiche le panneau (apres une action asynchrone). */ redraw(): void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const ICONS = ["⚡", "🔥", "🏆", "🎬", "💥", "🎯", "👑", "⚔️", "💀", "🚀", "✨", "🎮"];
const ASPECT_NAMES: [string, string][] = [["9:16", "9:16 · Vertical (Shorts, TikTok)"], ["16:9", "16:9 · Horizontal (YouTube)"], ["1:1", "1:1 · Carré"], ["4:5", "4:5 · Portrait (Instagram)"]];
const LAYOUT_NAMES: [string, string][] = [["blur", "Fond flouté"], ["center", "Centré"], ["split", "Deux zones"]];
const KIND_NAMES = Object.fromEntries(TARGETS) as Record<string, string>;
/** Calage d'un effet pose sur un moment : champs facultatifs, absents tant que l'utilisateur n'y touche pas. `div` : unite affichee (1000 = secondes). */
const CAL: [key: "offsetMs" | "cooldownMs" | "priority", label: string, div: number, step: number, ph: string, hint: string][] = [
  ["offsetMs", "Décalage (s)", 1000, 0.1, "auto", "Début de l'effet par rapport au moment : 2 = 2 s après, -1 = 1 s avant. Vide = calage habituel."],
  ["cooldownMs", "Délai mini (s)", 1000, 0.5, "aucun", "Temps minimal entre deux poses de cet effet. Vide = aucun."],
  ["priority", "Priorité (0 à 10)", 1, 1, "5", "Si deux lignes posent le même effet au même endroit, la plus prioritaire le garde. Vide = 5."],
];
const NONE: [string, string][] = [["", "Comme d'habitude"], ["skip", "Ignorer l'effet"], ["start", "Le poser au début"]];
const anchored = (r: FxRule) => isAnchor(r.on);
const calSet = (r: FxRule) => r.a !== undefined || r.b !== undefined || r.len !== undefined || CAL.some(([k]) => r[k] !== undefined) || r.fallbackPolicy === "start";
const calOpen = new WeakSet<FxRule>();   // volets « Calage » ouverts, gardes quand le formulaire est reaffiche

let view: "list" | "pick" | "edit" = "list", draft: MontagePreset | null = null, isNew = false;
/** Previent la page quand le formulaire se ferme (preset enregistre, ou null si annule). Null dans l'editeur : retour a la liste du panneau. */
let onClose: ((saved: MontagePreset | null) => void) | null = null;

/** Resume lisible d'un preset (pastilles de la carte). */
export function summary(p: MontagePreset, fxName: (k: string) => string = k => k): string[] {
  const out: string[] = [];
  if (p.format.on) out.push(p.format.aspect);
  if (p.cut.on) out.push(`${p.cut.kinds.map(k => KIND_NAMES[k]).join(" + ") || "aucun moment"}${p.cut.auto ? " · marges auto" : ` · −${p.cut.pre} s / +${p.cut.post} s`}${p.cut.target ? ` · ≤ ${p.cut.target} s` : ""}`);
  if (p.speed.on) out.push(p.speed.mode === "ramp" ? "Speed ramp" : `Ralenti ×${p.speed.factor}`);
  if (p.zoom.on) out.push(`Zoom ${Math.round(p.zoom.z1 * 100)} %`);
  if (p.spot.on) out.push("Spotlight");
  if (p.fx.length) out.push(p.fx.length > 2 ? `${p.fx.length} effets` : p.fx.map(f => fxName(f.kind)).join(" + "));
  const cds = [...new Set(p.fx.filter(anchored).map(f => f.cooldownMs ?? 0).filter(x => x > 0))];
  if (cds.length) out.push(cds.length > 1 ? "Délais mini" : `Délai mini ${String(cds[0] / 1000).replace(".", ",")} s`);
  if (p.trans.on) out.push(`Transitions ${p.trans.dur.toFixed(2)} s`);
  if (p.actions.on) out.push(p.actions.visible ? "Actions affichées" : "Actions masquées");
  if (p.title.on) out.push("Titre");
  if (p.frame) out.push("Cadrage perso");
  if (p.overlay) out.push("Overlay perso");
  if (p.music) out.push(`Musique : ${p.music.name.slice(0, 24)}`);
  if (p.auto && p.auto.look !== "none") out.push(`Couleur : ${LOOKS.find(l => l[0] === p.auto!.look)?.[1] ?? p.auto.look}`);
  if (p.auto?.pilot) out.unshift("🤖 Pilote");
  if (p.auto?.loud) out.push("Volume normalisé");
  if (p.auto?.captions) out.push("Sous-titres");
  if (p.auto && p.auto.fallback !== "auto") out.push(`Sans moment : ${(FALLBACKS.find(f => f[0] === p.auto!.fallback)?.[1] ?? p.auto.fallback).toLowerCase()}`);
  if (p.export) out.push("Export auto");
  return out;
}
/** Nom d'un effet sans son icone, d'apres le catalogue de l'editeur. */
export const fxNamer = (list: [string, string][]) => (k: string) => list.find(f => f[0] === k)?.[1].replace(/^\S+\s/, "") ?? k;

/* ---------- actions partagees avec l'onglet « Presets » ---------- */
/** Pourquoi une ecriture a ete refusee (`adding` : elle ajoutait un preset). 40 = limite de presetstore.ts. */
export const refused = (adding: boolean) => adding && loadPresets().length >= 40 ? "Limite de 40 presets atteinte : supprimes-en un, puis réessaie." : "Enregistrement impossible : l'espace de stockage est plein.";
/** Fenetre « Partager » : le code est copie des l'ouverture ; l'etoile n'en fait partie que si on le demande. */
export function shareDialog(p: MontagePreset, toast: (m: string) => void) {
  const s = openSheet({ title: "Partager ce preset", cls: "pcode", body: `<p><b>${esc(p.ico)} ${esc(p.name)}</b></p>
    <textarea class="pc-t" id="pccode" rows="4" readonly spellcheck="false" aria-label="Code du preset"></textarea>
    <p class="pc-s" role="status" aria-live="polite"></p>
    ${p.isFavorite ? `<label class="dchk"><input type="checkbox" id="pcfav"><span>Inclure mon étoile ★ (favori)</span></label>` : ""}
    <p class="hint">Le code contient la recette, le nom et la description.${p.music ? " Ta musique n'est pas incluse." : ""} Ton ami le colle dans Presets → « Importer un code ».</p>
    <div class="dact"><button class="btn" data-x>Fermer</button><button class="btn pri" id="pccopy">Copier le code</button></div>` });
  const out = s.$<HTMLTextAreaElement>("#pccode")!, st = s.$(".pc-s")!, fav = s.$<HTMLInputElement>("#pcfav"); let turn = 0;
  const run = async () => {
    const t = ++turn; let code = "";
    try { code = await encodePreset(p, { favorite: !!fav?.checked }); } catch (e) { console.error(e); }
    if (t !== turn) return;
    out.value = code; st.dataset.l = "err";
    if (!code) { st.textContent = "Code impossible à créer."; return; }
    if (code.length > MAX_CODE) { st.textContent = "Ce preset est trop long pour être partagé : raccourcis sa description."; return; }
    try { await navigator.clipboard.writeText(code); if (t === turn) { st.dataset.l = "ok"; st.textContent = `Code copié (${code.length} caractères)`; toast("Code du preset copié"); } }
    catch { if (t === turn) { st.textContent = "Copie refusée : le code est sélectionné, fais Ctrl+C."; out.focus(); out.select(); } }
  };
  s.$("#pccopy")!.onclick = () => void run(); s.$("[data-x]")!.onclick = s.close; if (fav) fav.onchange = () => void run();
  s.$("#pccopy")!.focus(); void run();
}
/** Fenetre « Importer un code » : lecture a chaque frappe, apercu, puis choix si le preset existe deja. Rien n'est enregistre avant le bouton. `done` recoit le preset a montrer. */
export function importDialog(h: { toast(m: string): void; fxList(): [string, string][]; cat: Catalog }, done: (p: MontagePreset) => void) {
  const s = openSheet({ title: "Importer un code", cls: "pcode", body: `<textarea class="pc-t" id="ptxt" rows="3" placeholder="LCP1!…" aria-label="Code du preset" aria-describedby="pcmsg" spellcheck="false"></textarea>
    <p class="pc-s" id="pcmsg" role="status" aria-live="polite">Colle ici un code reçu d'un ami.</p><div id="pcview"></div>
    <div class="dact"><button class="btn" id="pino">Annuler</button><button class="btn pri" id="piok" disabled>Importer</button></div>` });
  const txt = s.$<HTMLTextAreaElement>("#ptxt")!, msg = s.$("#pcmsg")!, view = s.$("#pcview")!, ok = s.$<HTMLButtonElement>("#piok")!;
  let turn = 0, got: { p: MontagePreset; clash: Clash } | null = null;
  const how = () => view.querySelector<HTMLInputElement>("input[name=pchow]:checked")?.value ?? "both";
  const paint = () => { const k = how(); ok.textContent = k === "replace" ? "Remplacer" : k === "keep" ? "Garder le mien" : "Importer"; };
  const read = async () => {
    const t = ++turn, d = await decodePreset(txt.value); if (t !== turn) return;
    got = null; ok.disabled = true; ok.textContent = "Importer"; view.innerHTML = ""; txt.toggleAttribute("aria-invalid", !d.ok && d.code !== "vide");
    if (!d.ok) { msg.dataset.l = d.code === "vide" ? "" : "err"; msg.textContent = d.text; return; }
    const v = validateDraft(d.preset, h.cat), p = v.preset; if (!p) { msg.dataset.l = "err"; msg.textContent = "Recette non valable."; return; }
    const clash = findClash(p, listPresets()), w = clash.with, free = uniqueName(p.name, listPresets().map(x => x.name)), notes = [...d.notes, ...v.issues.map(i => i.text)];
    got = { p, clash }; ok.disabled = false; msg.dataset.l = "ok"; msg.textContent = "Code valide. Vérifie, puis importe.";
    const pick: [string, string][] = clash.kind === "same" ? [["keep", `Garder le mien : « ${w!.name} »`], ["both", `Ajouter une copie : « ${free} »`]]
      : clash.kind === "name" ? [["both", `Garder les deux : le nouveau s'appellera « ${free} »`], ...(clash.canReplace ? [["replace", `Remplacer le mien (sa recette sera perdue)`] as [string, string]] : [])] : [];
    view.innerHTML = `<div class="pc-h"><span class="mpi" aria-hidden="true">${esc(p.ico)}</span><div><b>${esc(p.name)}</b>${p.desc ? `<small>${esc(p.desc)}</small>` : ""}</div></div>
      <div class="mpt">${summary(p, fxNamer(h.fxList())).map(x => `<span>${esc(x)}</span>`).join("")}</div>
      ${notes.length ? `<div class="pgr-w">${notes.map(n => `<p class="pgi" data-l="warn">${esc(n)}</p>`).join("")}</div>` : ""}
      <ul class="pgr-l">${describeRules(p, [], h.cat).map(r => `<li class="pgr-i${r.anchor ? " anchor" : ""}"><span class="pgr-ico" aria-hidden="true">${esc(r.ico)}</span><div><b>${esc(r.title)}</b>${r.detail ? `<small>${esc(r.detail)}</small>` : ""}</div></li>`).join("")}</ul>
      ${pick.length ? `<fieldset class="pc-c"><legend>${clash.kind === "same" ? "Tu as déjà cette recette" : `Tu as déjà un preset « ${esc(w!.name)} »`}</legend>${pick.map(([k, l], i) => `<label><input type="radio" name="pchow" value="${k}"${i ? "" : " checked"}><span>${esc(l)}</span></label>`).join("")}</fieldset>` : ""}
      <label class="dchk"><input type="checkbox" id="pcstar"${d.favorite ? " checked" : ""}><span>Ajouter à mes favoris ★</span></label>`;
    view.querySelectorAll<HTMLInputElement>("input[name=pchow]").forEach(r => (r.onchange = paint)); paint();
  };
  txt.oninput = () => void read(); s.$("#pino")!.onclick = s.close;
  ok.onclick = () => {
    if (!got) return; const { p, clash } = got, k = how(), star = !!s.$<HTMLInputElement>("#pcstar")?.checked; let r: MontagePreset | null;
    if (k === "keep") r = clash.with!;
    else if (k === "replace") r = savePreset({ ...p, id: clash.with!.id, ...(clash.with!.music ? { music: clash.with!.music } : {}) });
    else r = createPreset({ ...p, name: uniqueName(p.name, listPresets().map(x => x.name)) });
    if (!r) { msg.dataset.l = "err"; msg.textContent = refused(k === "both"); return; }
    if (star) setFavorite(r.id, true);
    s.close(); h.toast(k === "keep" ? `« ${r.name} » était déjà chez toi` : k === "replace" ? `Preset « ${r.name} » remplacé` : `Preset « ${r.name} » importé`); done(r);
  };
  txt.focus();
}
/** Fenetre « Pourquoi ce montage ? » : les decisions du montage automatique, par theme. */
export function reportSheet(plan: Pick<MontagePlan, "preset" | "stats" | "report" | "cached">) {
  const l = plan.report ?? [], st = plan.stats, s = openSheet({ title: "Pourquoi ce montage ?", cls: "rap", body: `<div class="pc-h"><span class="mpi" aria-hidden="true">${esc(plan.preset.ico)}</span><div><b>${esc(plan.preset.name)}</b><small>${st.moments} moment${st.moments > 1 ? "s" : ""} · ${st.segs} séquence${st.segs > 1 ? "s" : ""} · ${st.total.toFixed(1).replace(".", ",")} s · ${st.fx} effet${st.fx > 1 ? "s" : ""}</small></div></div>
    ${l.length ? TOPICS.map(([k, t]) => { const x = l.filter(y => y.topic === k); return x.length ? `<section class="rap-s" data-k="${k}"><h3>${t}</h3><ul>${x.map(y => `<li>${esc(y.text)}</li>`).join("")}</ul></section>` : ""; }).join("") : `<p class="hint">Aucun détail pour ce montage.</p>`}
    ${plan.cached ? `<p class="hint">Même vidéo, même preset : plan repris de la mémoire.</p>` : ""}<div class="dact"><button class="btn pri" data-x>Fermer</button></div>` });
  s.$("[data-x]")!.onclick = s.close; s.$("[data-x]")!.focus();
}
/** Prepare le formulaire pour `p` : un preset integre est personnalise dans une copie. */
function startEdit(p: MontagePreset) {
  draft = structuredClone(p); isNew = isBuiltin(p.id); view = "edit";
  if (isNew) { draft.id = blankPreset().id; draft.name = p.name + " (perso)"; draft.type = TYPES.find(t => t.make().name === p.name)?.id; }
}
/** Hors de l'editeur : ouvre le formulaire sur `p`, ou sur le choix du type si null. L'afficher ensuite avec `panelMontage` ; `closed` est appele une fois, a la fermeture. */
export function openPresetForm(p: MontagePreset | null, closed: (saved: MontagePreset | null) => void) {
  resetMontageUi(); onClose = closed; if (p) startEdit(p); else view = "pick";
}
function closeForm(h: MHost, saved: MontagePreset | null) { const f = onClose; view = "list"; draft = null; onClose = null; if (f) f(saved); else h.redraw(); }

const kindBoxes = (path: string, sel: Target[]) => `<div class="mpks">${TARGETS.map(([k, l]) => `<label class="mpk"><input type="checkbox" data-g="${path}" value="${k}"${sel.includes(k) ? " checked" : ""}> ${l}</label>`).join("")}</div>`;
const opt = (list: [string, string][], cur: string) => list.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(l)}</option>`).join("");
const line = (l: string, inner: string) => `<div class="srow"><span>${l}</span>${inner}</div>`;
/** Une etape : titre avec interrupteur, corps visible seulement si activee. */
const step = (path: string, on: boolean, title: string, hint: string, body: string) =>
  `<section class="mps${on ? " on" : ""}"><label class="mpsh"><input type="checkbox" data-b="${path}.on" data-r="1"${on ? " checked" : ""}><b>${title}</b><small>${hint}</small></label>${on ? `<div class="mpsb">${body}</div>` : ""}</section>`;

/** Ligne « garde dans le preset » (cadrage, overlay) : enregistre, a mettre a jour ou a retirer. */
const kept = (what: "frame" | "overlay", has: boolean, title: string, hint: string, add: string, can: boolean) =>   // can : reglage actuel disponible (editeur ouvert)
  !has && !can ? "" : line(title, has ? `<span class="mkept"><span class="mu" title="${hint}">Enregistré ✓</span> ${can ? `<button class="btn s" data-keep="${what}" title="Remplacer par le réglage actuel">Actualiser</button> ` : ""}<button class="btn s" data-keep="${what}" data-drop="1">Retirer</button></span>`
    : `<button class="btn s" data-keep="${what}">${add}</button>`);

function renderList(pn: HTMLElement, h: MHost) {
  const list = listPresets(), auto = getAuto(), one = chosenPreset().id, fxName = fxNamer(h.fxList());
  pn.innerHTML = `<div class="grp"><div class="lbl">Presets de montage</div>
    <p class="hint">Un clic applique toute la recette à ton montage : découpe sur tes moments forts, ralenti, zoom, effets, transitions, titre… <b>Ctrl+Z</b> annule tout d'un coup, et une version « Avant preset » est gardée dans « Versions ».</p></div>
    <div class="mpl">${list.map(p => `<article class="mpc${auto === p.id ? " auto" : ""}" data-id="${esc(p.id)}">
      <div class="mph"><span class="mpi" aria-hidden="true">${esc(p.ico)}</span><div><b>${esc(p.name)}</b>${isBuiltin(p.id) ? ` <em class="mpb">intégré</em>` : ""}<small>${esc(p.desc || "Preset personnalisé")}</small></div>
        <button class="star" data-a="fav" aria-pressed="${!!p.isFavorite}" aria-label="Favori : ${esc(p.name)}" title="${p.isFavorite ? "Retirer des favoris" : "Ajouter aux favoris"}">${p.isFavorite ? "★" : "☆"}</button></div>
      <div class="mpt">${summary(p, fxName).map(s => `<span>${esc(s)}</span>`).join("")}</div>
      <div class="edrow">${h.apply ? `<button class="btn pri s" data-a="apply" title="Applique cette recette à ton montage">⚡ Appliquer</button>` : ""}
        <button class="btn s" data-a="edit">${isBuiltin(p.id) ? "Personnaliser" : "Modifier"}</button>
        ${isBuiltin(p.id) ? "" : `<button class="btn s" data-a="dup">Dupliquer</button><button class="btn s" data-a="share" title="Copie un code à envoyer à un ami">Copier le code</button><button class="btn s danger-t" data-a="del">Supprimer</button>`}</div>
      <label class="mpa"><input type="radio" name="mpone" data-a="one"${one === p.id ? " checked" : ""}> Preset du « Montage auto » (vidéo déposée → short)</label>
      <label class="mpa"><input type="checkbox" data-a="auto"${auto === p.id ? " checked" : ""}> Appliquer automatiquement à l'ouverture de l'éditeur</label></article>`).join("")}</div>
    <div class="grp"><div class="edrow"><button class="btn s" id="mnew">+ Nouveau preset</button>${h.capture ? `<button class="btn s" id="mcap" title="Retient le format, les marges, les effets, les transitions, le zoom… de ton montage actuel">📸 Enregistrer mon montage actuel</button>` : ""}<button class="btn s" id="mimp">Importer un code…</button></div></div>`;

  const find = (el: Element) => list.find(p => p.id === (el.closest(".mpc") as HTMLElement).dataset.id)!;
  pn.querySelectorAll<HTMLElement>(".mpc [data-a]").forEach(b => {
    const a = b.dataset.a!;
    if (a === "one") { (b as HTMLInputElement).onchange = () => { choosePreset(find(b).id); h.toast(`« Montage auto » utilisera « ${find(b).name} »`); }; return; }
    if (a === "auto") { (b as HTMLInputElement).onchange = () => { setOpenPreset((b as HTMLInputElement).checked ? find(b).id : ""); h.toast((b as HTMLInputElement).checked ? `Appliqué à chaque ouverture de l'éditeur : « ${find(b).name} »` : "Application automatique désactivée"); renderList(pn, h); }; return; }
    b.onclick = () => {
      const p = find(b);
      if (a === "apply") h.apply?.(p);
      else if (a === "fav") {   // la carte change de place : le focus la suit
        setFavorite(p.id, !p.isFavorite); h.changed(); renderList(pn, h);
        [...pn.querySelectorAll<HTMLElement>(".mpc")].find(c => c.dataset.id === p.id)?.querySelector<HTMLElement>(".star")?.focus();
      } else if (a === "edit") { startEdit(p); h.redraw(); }
      else if (a === "dup") { if (!duplicatePreset(p.id)) return h.toast(refused(true)); h.changed(); h.toast("Preset dupliqué"); renderList(pn, h); }
      else if (a === "del") { if (!deletePreset(p.id)) return h.toast("Suppression impossible"); h.changed(); h.toast(`Preset « ${p.name} » supprimé`); renderList(pn, h); }
      else if (a === "share") shareDialog(p, h.toast);
    };
  });
  pn.querySelector<HTMLElement>("#mnew")!.onclick = () => { view = "pick"; h.redraw(); };
  const cap = h.capture, capBtn = pn.querySelector<HTMLElement>("#mcap");
  if (cap && capBtn) capBtn.onclick = () => { draft = cap("Mon style"); draft.desc = "Capturé depuis mon montage."; draft.autoName = true; draft.name = autoName(draft); isNew = true; view = "edit"; h.toast("Style capturé : vérifie les réglages puis enregistre"); h.redraw(); };
  pn.querySelector<HTMLElement>("#mimp")!.onclick = () => importDialog(h, () => { h.changed(); if (pn.isConnected && view === "list") renderList(pn, h); });
}

/** Etape 1 de la creation : choisir un type de montage (point de depart + base du nom). */
function renderPick(pn: HTMLElement, h: MHost) {
  pn.innerHTML = `<div class="grp"><div class="edrow"><button class="back" id="mback">← Presets</button></div>
    <div class="lbl">Nouveau preset : quel type de montage ?</div>
    <p class="hint">Point de départ de la recette et base du nom (modifiable).</p></div>
    <div class="mtl">${TYPES.map(t => `<button class="mtype" data-type="${t.id}"><span class="mpi" aria-hidden="true">${esc(t.ico)}</span><span><b>${esc(t.label)}</b><small>${esc(t.desc)}</small></span></button>`).join("")}</div>`;
  pn.querySelector<HTMLElement>("#mback")!.onclick = () => closeForm(h, null);
  pn.querySelectorAll<HTMLElement>(".mtype").forEach(b => (b.onclick = () => { draft = fromType(b.dataset.type!); isNew = true; view = "edit"; h.redraw(); }));
}

const get = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], o);
function set(o: unknown, path: string, v: unknown) { const ks = path.split("."), last = ks.pop()!; const t = ks.reduce<Record<string, unknown>>((a, k) => a[k] as Record<string, unknown>, o as Record<string, unknown>); t[last] = v; }

/** Vrai si l'etape « Automatisation » change quelque chose au montage. */
const autoOn = (a: AutoRecipe | undefined) => !!a && (!!a.pilot || a.fallback !== "auto" || a.look !== "none" || a.loud !== 0 || a.captions);

function renderEdit(pn: HTMLElement, h: MHost) {
  const d = draft!, fxs = h.fxList(), trs = h.transList(), au = d.auto ?? defaultAuto();   // au : valeurs affichees, `d.auto` n'est cree qu'au premier changement
  const cal = (r: FxRule, i: number) => {
    const e = isFx(r.kind) ? FXD[r.kind] : null, range = (k: "a" | "b", l: string, v: number, x: { lo: number; hi: number; step: number }, fmt: (n: number) => string) => line(`${l} : <b>${fmt(v)}</b>`, `<input type="range" min="${x.lo}" max="${x.hi}" step="${x.step}" value="${v}" data-fa="${i}.${k}" aria-label="${l}">`);
    return `<details class="mpfd" data-cald="${i}"${calOpen.has(r) ? " open" : ""}><summary>Réglages <small class="mu">${calSet(r) ? "personnalisé" : ""}</small></summary>
    ${e ? range("a", e.param, r.a ?? e.a, e, e.fmt) + (e.b ? range("b", e.b.param, r.b ?? e.b.def, e.b, e.b.fmt) : "") : ""}
    ${r.on === "whole" && r.kind !== "dip" ? "" : line("Durée (s)", `<input class="tx" type="number" min="${RULE_BOUNDS.len[0]}" max="${RULE_BOUNDS.len[1]}" step="0.1" placeholder="${String(e?.len ?? 0.6).replace(".", ",")}" data-cal="${i}.len" value="${r.len ?? ""}" aria-label="Durée" title="Vide = durée habituelle de l'effet.">`)}
    ${anchored(r) ? `${CAL.map(([k, l, div, step, ph, hint]) => line(l, `<input class="tx" type="number" min="${RULE_BOUNDS[k][0] / div}" max="${RULE_BOUNDS[k][1] / div}" step="${step}" placeholder="${ph}" data-cal="${i}.${k}" value="${r[k] === undefined ? "" : r[k] / div}" aria-label="${l}" title="${hint}">`)).join("")}
    ${line("Si aucun moment", `<select data-cal="${i}.fallbackPolicy" aria-label="Si aucun moment pour cet effet">${opt(NONE, r.fallbackPolicy ?? "")}</select>`)}` : ""}
    ${d.fx.length > 1 ? line("Ordre des calques", `<span class="edrow"><button class="btn s" data-fxmv="${i}:-1" title="Cet effet passe sous le précédent"${i ? "" : " disabled"}>↑ Plus tôt</button><button class="btn s" data-fxmv="${i}:1" title="Cet effet passe par-dessus le suivant"${i < d.fx.length - 1 ? "" : " disabled"}>↓ Plus tard</button></span>`) : ""}</details>`;
  };
  const fxRow = (r: FxRule, i: number) => `<div class="mpf"><select data-fx="${i}.kind" aria-label="Effet">${opt(fxs, r.kind)}</select><select data-fx="${i}.on" aria-label="Quand">${opt(FX_TARGETS, r.on)}</select><button class="btn s" data-fxdel="${i}" title="Retirer cet effet" aria-label="Retirer cet effet">×</button>${cal(r, i)}</div>`;
  pn.innerHTML = `<div class="grp"><div class="edrow"><button class="back" id="mback">← Presets</button></div>
    <div class="lbl">${isNew ? "Nouveau preset" : "Modifier le preset"}</div>
    ${d.type ? `<div class="mptype">Type de montage : <b>${esc(TYPES.find(t => t.id === d.type)?.label ?? "")}</b></div>` : ""}
    <div class="mpn"><select data-b="ico" aria-label="Icône">${ICONS.map(i => `<option${i === d.ico ? " selected" : ""}>${i}</option>`).join("")}</select><input class="tx" data-b="name" maxlength="60" placeholder="Nom du preset" value="${esc(d.name)}"></div>
    <label class="chk mpauto"><input type="checkbox" data-b="autoName" id="mauto"${d.autoName ? " checked" : ""}><span>Nom automatique <small class="mu">type · format · durée · style, mis à jour quand tu changes la recette</small></span></label>
    <input class="tx" data-b="desc" maxlength="200" placeholder="Description (facultative)" value="${esc(d.desc)}" style="margin-top:6px"></div>
    <p class="hint">Coche les étapes voulues : elles s'appliquent dans cet ordre. Une étape décochée ne touche à rien.</p>
    ${step("format", d.format.on, "1 · Format", "cadre de sortie", line("Format", `<select data-b="format.aspect">${opt(ASPECT_NAMES, d.format.aspect)}</select>`) + line("Mise en page", `<select data-b="format.layout">${opt(LAYOUT_NAMES, d.format.layout)}</select>`) + kept("frame", d.frame !== undefined, "Cadrage", "Zones de capture du jeu", "Utiliser mon cadrage actuel", !!h.frame))}
    ${step("cut", d.cut.on, "2 · Découpe automatique", "ne garde que tes moments forts", `<div class="lbl">Moments à garder (les tiens)</div>${kindBoxes("cut.kinds", d.cut.kinds)}
      ${line("Marges", `<select data-b="cut.auto" data-t="bool" data-r="1"><option value="1"${d.cut.auto ? " selected" : ""}>Auto · selon le moment</option><option value="0"${d.cut.auto ? "" : " selected"}>Manuelles</option></select>`)}
      ${d.cut.auto ? "" : line("Avant / après (s)", `<span class="mp2"><input class="tx" type="number" min="0" max="60" step="0.5" data-b="cut.pre" value="${d.cut.pre}"><input class="tx" type="number" min="0" max="60" step="0.5" data-b="cut.post" value="${d.cut.post}"></span>`)}
      ${line("Fusionner si écart ≤ (s)", `<input class="tx" type="number" min="0" max="30" step="0.5" data-b="cut.gap" value="${d.cut.gap}">`)}
      ${line("Durée visée (s)", `<input class="tx" type="number" min="0" max="180" step="5" data-b="cut.target" value="${d.cut.target}" title="0 = sans limite (180 s maximum). Au-delà, les moments les moins marquants sont retirés.">`)}
      ${line("Chercher dans", `<select data-b="cut.scope"><option value="video"${d.cut.scope === "video" ? " selected" : ""}>Toute la vidéo</option><option value="range"${d.cut.scope === "range" ? " selected" : ""}>La plage actuelle du montage</option></select>`)}
      <p class="hint">Remplace les séquences actuelles (annulable). Sans moment correspondant, le montage reste tel quel.</p>`)}
    ${step("speed", d.speed.on, "3 · Rythme", "ralenti à l'impact", `<div class="lbl">Sur ces moments</div>${kindBoxes("speed.kinds", d.speed.kinds)}
      ${line("Mode", `<select data-b="speed.mode" data-r="1"><option value="slow"${d.speed.mode === "slow" ? " selected" : ""}>Ralenti à l'impact</option><option value="ramp"${d.speed.mode === "ramp" ? " selected" : ""}>Speed ramp (accélère, puis impact au ralenti)</option></select>`)}
      ${d.speed.mode === "slow" ? line("Vitesse", `<select data-b="speed.factor" data-t="num">${[0.25, 0.5, 0.75].map(x => `<option value="${x}"${x === d.speed.factor ? " selected" : ""}>×${x}</option>`).join("")}</select>`) : ""}`)}
    ${step("zoom", d.zoom.on, "4 · Zoom dynamique", "pousse l'image vers le centre", `${line(`Zoom final : <b>${Math.round(d.zoom.z1 * 100)} %</b>`, `<input type="range" min="110" max="250" data-b="zoom.z1" data-s="0.01" data-r="0" value="${Math.round(d.zoom.z1 * 100)}">`)}<div class="lbl">Sur les plans contenant (aucune case = tous les plans)</div>${kindBoxes("zoom.kinds", d.zoom.kinds)}`)}
    ${step("spot", d.spot.on, "5 · Spotlight", "assombrit autour de ton champion", `<div class="lbl">Sur les plans contenant (aucune case = tous les plans)</div>${kindBoxes("spot.kinds", d.spot.kinds)}`)}
    <section class="mps${d.fx.length ? " on" : ""}"><div class="mpsh"><b>6 · Effets</b><small>posés automatiquement sur tes moments</small></div><div class="mpsb">
      ${d.fx.map(fxRow).join("") || `<p class="hint">Aucun effet. Ex. : Zoom punch sur chaque kill, Flash sur chaque multikill, Vignette sur toute la vidéo.</p>`}
      <div class="edrow"><button class="btn s" id="mfxadd"${d.fx.length >= 12 ? " disabled" : ""}>+ Ajouter un effet</button></div></div></section>
    ${step("trans", d.trans.on, "7 · Transitions", "entre les plans", `${line("Type", `<select data-b="trans.kind">${opt(trs, d.trans.kind)}</select>`)}${line(`Durée : <b>${d.trans.dur.toFixed(2)} s</b>`, `<input type="range" min="10" max="150" data-b="trans.dur" data-s="0.01" data-r="0" value="${Math.round(d.trans.dur * 100)}">`)}`)}
    ${step("actions", d.actions.on, "8 · Overlay d'actions", "sorts, objets, touches", `${line("Overlay", `<select data-b="actions.visible" data-t="bool"><option value="1"${d.actions.visible ? " selected" : ""}>Affiché</option><option value="0"${d.actions.visible ? "" : " selected"}>Masqué</option></select>`)}${line(`Taille : <b>${d.actions.scale} %</b>`, `<input type="range" min="40" max="250" data-b="actions.scale" data-r="0" value="${d.actions.scale}">`)}${kept("overlay", d.overlay !== undefined, "Position et style", "Ceux de mon overlay actuel", "Utiliser mon overlay actuel", !!h.overlay)}`)}
    ${step("title", d.title.on, "9 · Titre", "texte au début", `${line("Texte", `<input class="tx" data-b="title.text" maxlength="80" value="${esc(d.title.text)}">`)}<p class="hint">Variables : <code>{champion}</code> <code>{moment}</code> (le plus marquant) <code>{kills}</code> <code>{n}</code> (nombre de moments).</p>${line(`Durée : <b>${d.title.dur} s</b>`, `<input type="range" min="1" max="10" step="0.5" data-b="title.dur" data-r="0" value="${d.title.dur}">`)}`)}
    <section class="mps${d.music ? " on" : ""}"><div class="mpsh"><b>10 · Musique</b><small>jouée pendant toute la vidéo, baissée quand le jeu parle</small></div><div class="mpsb">
      ${d.music ? `${line("Fichier", `<span class="mu" title="${esc(d.music.path)}">${esc(d.music.name)}</span>`)}${line(`Volume : <b>${Math.round(d.music.vol * 100)} %</b>`, `<input type="range" min="0" max="150" id="mmvol" value="${Math.round(d.music.vol * 100)}">`)}` : `<p class="hint">Aucune musique.</p>`}
      <div class="edrow"><button class="btn s" id="mmpick">${d.music ? "Changer…" : "Choisir une musique…"}</button>${d.music ? `<button class="btn s" id="mmdel">Retirer</button>` : ""}</div></div></section>
    <section class="mps"><label class="mpsh"><input type="checkbox" data-b="export"${d.export ? " checked" : ""}><b>11 · Exporter ensuite</b><small>lance l'export dès que le montage est prêt (le « Montage auto » exporte toujours)</small></label></section>
    <section class="mps${autoOn(d.auto) ? " on" : ""}" id="mauts"><div class="mpsh"><b>12 · Automatisation</b><small>finitions et plan de secours</small></div><div class="mpsb">
      <label class="chk"><input type="checkbox" data-au="pilot"${au.pilot ? " checked" : ""}><span>🤖 Pilote automatique <small class="mu">adapte seul marges, rythme, effets, son et cadrage à chaque vidéo, écarte les plans vides et explique ses choix. Décoché : ta recette est suivie à la lettre.</small></span></label>
      ${line("Si aucun moment", `<select data-au="fallback" aria-label="Si aucun moment">${opt(FALLBACKS, au.fallback)}</select>`)}
      ${au.fallback === "silence" ? line("Silence : sous (dB)", `<input class="tx" type="number" min="-80" max="-10" step="1" data-au="silence.db" value="${au.silence.db}" aria-label="Seuil de silence en décibels" title="Plus la valeur est basse, plus il faut que ce soit silencieux">`)
        + line("Silence : durée minimale (s)", `<input class="tx" type="number" min="0.2" max="10" step="0.1" data-au="silence.min" value="${au.silence.min}" aria-label="Durée minimale d'un silence en secondes">`) : ""}
      ${line("Rendu couleur", `<select data-au="look" aria-label="Rendu couleur">${opt(LOOKS, au.look)}</select>`)}
      <label class="chk"><input type="checkbox" data-au="loud"${au.loud ? " checked" : ""}><span>Volume normalisé <small class="mu">${au.loud || -14} LUFS, le niveau des plateformes vidéo</small></span></label>
      <label class="chk"><input type="checkbox" data-au="captions"${au.captions ? " checked" : ""}><span>Sous-titres des moments <small class="mu">« Double kill », « Dragon »…</small></span></label></div></section>
    <div class="edrow mpbar"><button class="btn pri" id="msave">Enregistrer</button>${h.apply ? `<button class="btn" id="mtry" title="Applique la recette sans l'enregistrer">⚡ Essayer</button>` : ""}<button class="btn" id="mcancel">Annuler</button></div>`;

  // cadrage / overlay : copie de ce qui est regle dans l'editeur au moment du clic
  pn.querySelectorAll<HTMLElement>("[data-keep]").forEach(b => (b.onclick = () => {
    const what = b.dataset.keep!, drop = b.dataset.drop === "1";
    if (what === "frame") { if (drop) delete d.frame; else if (h.frame) { d.frame = h.frame(); d.format = { on: true, aspect: d.frame.asp, layout: d.frame.layout }; } }
    else if (drop) delete d.overlay; else if (h.overlay) { d.overlay = h.overlay(); d.actions = { ...d.actions, on: true }; }
    h.redraw();
  }));
  pn.querySelector<HTMLElement>("#mmpick")!.onclick = async () => { const m = await h.pickMusic(); if (m && draft === d) { d.music = { ...m, vol: d.music?.vol ?? m.vol }; h.redraw(); } };
  pn.querySelector<HTMLElement>("#mmdel")?.addEventListener("click", () => { delete d.music; h.redraw(); });
  const vol = pn.querySelector<HTMLInputElement>("#mmvol");
  if (vol) vol.oninput = () => { if (d.music) d.music.vol = Number(vol.value) / 100; const b = vol.closest(".srow")?.querySelector("b"); if (b) b.textContent = `${vol.value} %`; };

  const nameEl = pn.querySelector<HTMLInputElement>('[data-b="name"]')!, autoEl = pn.querySelector<HTMLInputElement>("#mauto")!;
  const refreshName = () => { if (d.autoName) { d.name = autoName(d); nameEl.value = d.name; } };
  const val = (el: HTMLInputElement | HTMLSelectElement): unknown => {
    if (el instanceof HTMLInputElement && el.type === "checkbox") return el.checked;
    const t = el.dataset.t; if (t === "bool") return el.value === "1";
    if (el instanceof HTMLInputElement && (el.type === "number" || el.type === "range") || t === "num") { const n = Number(el.value) * Number(el.dataset.s ?? 1); return Number.isFinite(n) ? n : 0; }
    return el.value;
  };
  pn.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-b]").forEach(el => {
    const upd = () => {
      set(d, el.dataset.b!, val(el));
      if (el === nameEl) { d.autoName = false; autoEl.checked = false; } else refreshName();   // taper un nom a la main coupe le nom automatique
      if (el.dataset.b === "trans.dur" || el.dataset.b === "zoom.z1" || el.dataset.b === "actions.scale" || el.dataset.b === "title.dur") { const b = el.closest(".srow")?.querySelector("b"); if (b) b.textContent = el.dataset.b === "trans.dur" ? `${d.trans.dur.toFixed(2)} s` : el.dataset.b === "zoom.z1" ? `${Math.round(d.zoom.z1 * 100)} %` : el.dataset.b === "actions.scale" ? `${d.actions.scale} %` : `${d.title.dur} s`; }
    };
    el.addEventListener(el instanceof HTMLInputElement && (el.type === "range" || el.type === "text" || el.type === "number") ? "input" : "change", () => { upd(); if (el.dataset.r === "1") h.redraw(); });
  });
  pn.querySelectorAll<HTMLInputElement>("[data-g]").forEach(el => (el.onchange = () => {
    const path = el.dataset.g!, cur = (get(d, path) as Target[]).filter(k => k !== el.value); if (el.checked) cur.push(el.value as Target);
    set(d, path, TARGETS.map(t => t[0]).filter(k => cur.includes(k))); refreshName();
  }));
  pn.querySelectorAll<HTMLSelectElement>("[data-fx]").forEach(el => (el.onchange = () => {
    const [i, k] = el.dataset.fx!.split("."), r = d.fx[+i], was = anchored(r); (r as unknown as Record<string, string>)[k] = el.value;
    if (k === "kind") { delete r.a; delete r.b; delete r.len; h.redraw(); pn.querySelector<HTMLElement>(`[data-fx="${i}.kind"]`)?.focus({ preventScroll: true }); refreshName(); return; }   // les bornes changent d'un effet a l'autre
    if (k === "on" && !anchored(r)) { for (const [c] of CAL) delete r[c]; delete r.fallbackPolicy; }   // debut, fin, toute la video : pas de moment, donc pas de calage
    refreshName();
    if (was !== anchored(r)) { h.redraw(); pn.querySelector<HTMLElement>(`[data-fx="${i}.on"]`)?.focus({ preventScroll: true }); }
  }));
  pn.querySelectorAll<HTMLDetailsElement>("[data-cald]").forEach(el => { const r = d.fx[+el.dataset.cald!]; el.ontoggle = () => { if (el.open) calOpen.add(r); else calOpen.delete(r); }; });
  pn.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-cal]").forEach(el => {
    const [i, k] = el.dataset.cal!.split("."), r = d.fx[+i], c = k === "len" ? (["len", "", 1] as const) : CAL.find(x => x[0] === k);
    const mark = () => { const s = el.closest("details")?.querySelector("summary small"); if (s) s.textContent = calSet(r) ? "personnalisé" : ""; };
    if (!c || !(el instanceof HTMLInputElement)) { el.onchange = () => { if (el.value === "skip" || el.value === "start") r.fallbackPolicy = el.value; else delete r.fallbackPolicy; mark(); }; return; }
    const [key, , div] = c, [lo, hi] = RULE_BOUNDS[key], show = () => { el.value = r[key] === undefined ? "" : String(r[key] / div); };
    el.oninput = () => {
      if (el.validity.badInput) return;   // « - » en cours de frappe : l'ancienne valeur reste
      if (el.value === "") delete r[key]; else r[key] = Math.min(hi, Math.max(lo, key === "len" ? Math.round(el.valueAsNumber * 100) / 100 : Math.round(el.valueAsNumber * div)));
      mark();
    };
    el.onchange = show;   // a la sortie du champ : valeur ramenee dans ses bornes
  });
  pn.querySelectorAll<HTMLInputElement>("[data-fa]").forEach(el => {
    const [i, k] = el.dataset.fa!.split(".") as [string, "a" | "b"], r = d.fx[+i], e = FXD[r.kind as keyof typeof FXD], f = k === "a" ? e : e.b!;
    el.oninput = () => { r[k] = Number(el.value); const b = el.closest(".srow")?.querySelector("b"); if (b) b.textContent = f.fmt(r[k]!); const s = el.closest("details")?.querySelector("summary small"); if (s) s.textContent = "personnalisé"; };
  });
  pn.querySelectorAll<HTMLElement>("[data-fxmv]").forEach(b => (b.onclick = () => {
    const [i, by] = b.dataset.fxmv!.split(":").map(Number), j = i + by; if (!d.fx[j]) return; [d.fx[i], d.fx[j]] = [d.fx[j], d.fx[i]]; refreshName(); h.redraw();
    (pn.querySelector<HTMLElement>(`[data-fxmv="${j}:${by}"]:not(:disabled)`) ?? pn.querySelector<HTMLElement>(`[data-fxmv="${j}:${-by}"]`))?.focus({ preventScroll: true });
  }));
  pn.querySelectorAll<HTMLElement>("[data-fxdel]").forEach(b => (b.onclick = () => { d.fx.splice(+b.dataset.fxdel!, 1); refreshName(); h.redraw(); }));
  pn.querySelector<HTMLElement>("#mfxadd")!.onclick = () => { d.fx.push({ kind: fxs[0]?.[0] ?? "punch", on: "kill" }); refreshName(); h.redraw(); };
  pn.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-au]").forEach(el => {
    const path = el.dataset.au!, numeric = el instanceof HTMLInputElement && el.type === "number";
    const upd = () => {
      if (numeric && !Number.isFinite(el.valueAsNumber)) return;   // champ vide pendant la saisie : l'ancienne valeur reste
      const a = (d.auto ??= defaultAuto());
      if (path === "loud") a.loud = (el as HTMLInputElement).checked ? -14 : 0;
      else if (path === "pilot") { if ((el as HTMLInputElement).checked) a.pilot = true; else delete a.pilot; }
      else set(a, path, numeric ? Math.min(Number(el.max), Math.max(Number(el.min), el.valueAsNumber)) : el instanceof HTMLInputElement ? el.checked : el.value);
      pn.querySelector("#mauts")?.classList.toggle("on", autoOn(a));
    };
    if (numeric) { el.oninput = upd; el.onchange = () => { el.value = String(get(d.auto ?? au, path)); }; }   // a la sortie du champ : valeur ramenee dans ses bornes
    else el.onchange = () => { upd(); if (path === "fallback") h.redraw(); };
  });
  const clean = () => {
    const p = sanitizePreset(d); if (!p) { h.toast("Donne un nom à ton preset."); return null; }
    if (p.autoName) p.name = uniqueName(autoName(p), listPresets().filter(x => x.id !== p.id).map(x => x.name));   // jamais deux presets au meme nom
    return p;
  };
  pn.querySelector<HTMLElement>("#mback")!.onclick = pn.querySelector<HTMLElement>("#mcancel")!.onclick = () => closeForm(h, null);
  const tryBtn = pn.querySelector<HTMLElement>("#mtry"); if (tryBtn) tryBtn.onclick = () => { const p = clean(); if (p) h.apply?.(p); };
  pn.querySelector<HTMLElement>("#msave")!.onclick = () => {
    const p = clean(); if (!p) return;
    const adding = !loadPresets().some(x => x.id === p.id), saved = savePreset(p);
    // relu apres coup : une modification refusee par un stockage plein laisse l'ancienne recette en place
    if (!saved || JSON.stringify(loadPresets().find(x => x.id === saved.id)) !== JSON.stringify(saved)) return h.toast(refused(adding));
    h.changed(); h.toast(`Preset « ${saved.name} » enregistré`); closeForm(h, saved);
  };
}

/** Affiche le panneau « Presets » (liste ou edition). */
let shown = "";
export function panelMontage(pn: HTMLElement, h: MHost) {
  if (shown !== view) { shown = view; pn.scrollTop = 0; }   // liste / choix du type / edition : on repart du haut
  if (view === "edit" && draft) renderEdit(pn, h); else if (view === "pick") renderPick(pn, h); else { view = "list"; renderList(pn, h); }
}
/** Retour a la liste (ouverture de l'editeur, changement de partie). */
export function resetMontageUi() { view = "list"; draft = null; onClose = null; }
