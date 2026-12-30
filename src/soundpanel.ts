/* Reglages des sons : clics, clavier, catalogue de switches, editeur de switch personnel, sortie audio. (agent `player`)
   Le panneau se redessine seul dans #snd ; les textes de l'utilisateur passent tous par esc(). */
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { confirmDialog } from "./dialog";
import { canPickOutput, listOutputs, outputOk, previewFile, previewSwitch, setSound, soundPrefs, soundsHeld, soundStored, type Heard, type Output } from "./sound";
import { addSwitch, assign, GROUPS, removeFile, removeSwitch, validTarget, type CustomSwitch, type Phase, type SoundFile, type SoundPrefs } from "./soundprefs";
import { findSwitch, KIND_LABEL, SWITCHES } from "./switches";
export interface SoundHost { toast(m: string, l?: "ok" | "err" | "warn" | "info"): void }

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const EXTS = ["wav", "mp3", "ogg", "opus", "m4a", "aac", "flac", "webm"], MAX_PER_KEY = 8, MAX_MINE = 30;
let root: HTMLElement | null = null, host: SoundHost = { toast() { /* avant bindSound */ } };
/* Etat d'affichage seulement (rien n'est enregistre) : garde quand la page Reglages se redessine. */
let outs: Output[] = [], outBad = false, busy = false, errs: string[] = [], waiting = false, pick: { t: string; ph: Phase } | null = null;
/** Touches ajoutees mais encore sans son : « switch|cible ». */
const fresh = new Set<string>();

/* ---------- noms de touches ---------- */
const chars = new Map<string, string>();
const NAMES: Record<string, string> = { Space: "Espace", Enter: "Entrée", NumpadEnter: "Entrée (pavé)", Backspace: "Retour arrière", Delete: "Suppr", Insert: "Inser", Tab: "Tab", CapsLock: "Verr. maj", ShiftLeft: "Maj gauche", ShiftRight: "Maj droite", ControlLeft: "Ctrl gauche", ControlRight: "Ctrl droite", AltLeft: "Alt", AltRight: "Alt Gr", MetaLeft: "Windows gauche", MetaRight: "Windows droite", ContextMenu: "Menu", ArrowUp: "Flèche haut", ArrowDown: "Flèche bas", ArrowLeft: "Flèche gauche", ArrowRight: "Flèche droite", Home: "Début", End: "Fin", PageUp: "Page haut", PageDown: "Page bas", PrintScreen: "Impr. écran", ScrollLock: "Arrêt défil", Pause: "Pause", NumLock: "Verr. num", NumpadAdd: "+ (pavé)", NumpadSubtract: "- (pavé)", NumpadMultiply: "* (pavé)", NumpadDivide: "/ (pavé)", NumpadDecimal: ". (pavé)" };
const keyName = (code: string) => NAMES[code] ?? (/^Numpad\d$/.test(code) ? `${code.slice(6)} (pavé)` : chars.get(code) ?? code.replace(/^(Key|Digit)/, ""));
const targetName = (t: string) => (t.startsWith("code:") ? `Touche ${keyName(t.slice(5))}` : GROUPS.find(g => g[0] === t)?.[1] ?? t);
/** Lettres reelles du clavier (AZERTY, QWERTY…) : le code « KeyQ » est un A en France. */
async function loadLayout() {
  try { const m = await (navigator as unknown as { keyboard?: { getLayoutMap(): Promise<Iterable<[string, string]>> } }).keyboard?.getLayoutMap(); if (!m) return; for (const [c, k] of m) if (k.trim()) chars.set(c, k.toUpperCase()); }
  catch { return; }
  root?.querySelectorAll<HTMLElement>(".sw-r").forEach(r => { r.querySelector("b")!.textContent = targetName(r.dataset.t!); });
}

/* ---------- HTML ---------- */
const sw = (id: string, on: boolean, label: string) => `<button class="switch ${on ? "on" : ""}" id="${id}" aria-label="${label}" aria-pressed="${on}"></button>`;
const range = (id: string, v: number, a: number, b: number, label: string, off = false) => `<input type="range" id="${id}" min="${a}" max="${b}" step="1" value="${v}" aria-label="${label}"${off ? " disabled" : ""} style="width:150px">`;
const right = (h: string) => `<span class="snd-c" style="display:flex;align-items:center;gap:10px;flex:none">${h}</span>`;
const tone = (n: number) => (n ? `${n > 0 ? "+" : "−"}${Math.abs(n)} demi-ton${Math.abs(n) > 1 ? "s" : ""}` : "normale");
const opt = (v: string, l: string, sel: boolean) => `<option value="${esc(v)}"${sel ? " selected" : ""}>${esc(l)}</option>`;
const mine = (p: SoundPrefs) => p.custom.find(c => c.id === p.key.sw);
const count = (c: CustomSwitch) => new Set(c.maps.flatMap(m => [...m.down, ...m.up])).size;
const mineDesc = (c: CustomSwitch) => { const n = count(c); return `${n ? `${n} son${n > 1 ? "s" : ""} importé${n > 1 ? "s" : ""}` : "Aucun son importé"} · base : ${findSwitch(c.base)?.name ?? "silence"}`; };
const card = (p: SoundPrefs, id: string, name: string, kind: string, desc: string, own: boolean) => `<button class="sw-c" role="radio" data-quiet aria-checked="${p.key.sw === id}" tabindex="${p.key.sw === id ? 0 : -1}" data-sw="${esc(id)}"${own ? " data-mine" : ""}><b>${esc(name)}</b><em class="sw-k">${esc(kind)}</em><small>${esc(desc)}</small></button>`;
const outOptions = (p: SoundPrefs) => opt("", "Sortie de Windows", !p.sink) + outs.map(o => opt(o.id, o.name, o.id === p.sink)).join("") + (p.sink && !outs.some(o => o.id === p.sink) ? opt(p.sink, p.sinkName || "Sortie choisie", true) : "");
const outText = () => !canPickOutput() ? "Le choix de la sortie n'est pas disponible sur ce PC." : outBad ? "La sortie choisie est introuvable : le son passe par celle de Windows en attendant." : "Pour lire leurs noms, Windows demande l'accès au micro : il est coupé aussitôt, rien n'est enregistré.";

function slot(p: SoundPrefs, c: CustomSwitch, t: string, ph: Phase) {
  const l = c.maps.find(m => m.target === t)?.[ph] ?? [], k = `data-t="${esc(t)}" data-ph="${ph}"`, w = ph === "down" ? "à l'appui" : "au relâcher", who = esc(`${targetName(t)}, ${w}`), left = p.files.filter(f => !l.includes(f.id));
  return `<span class="sw-fs" data-ph="${ph}"><small>${ph === "down" ? "Appui" : "Relâcher"}</small>${l.map(id => { const n = esc(p.files.find(f => f.id === id)?.name ?? "Son"); return `<span class="sw-f"><span>${n}</span><button class="btn s" data-quiet data-do="play" data-f="${id}" ${k} aria-label="Écouter ${n}" title="Écouter">▶</button><button class="btn s" data-do="unset" data-f="${id}" ${k} aria-label="Retirer ${n} (${who})" title="Retirer de cette touche">✕</button></span>`; }).join("")}
    ${pick?.t === t && pick.ph === ph ? `<span class="sw-pick">${left.length ? `<select id="swsel" aria-label="Son de la bibliothèque">${left.map(f => opt(f.id, f.name, false)).join("")}</select><button class="btn s pri" data-do="add" ${k}>Ajouter</button>` : ""}<button class="btn s" data-do="import" ${k}${busy ? " disabled" : ""}>${busy ? "Import…" : "Importer…"}</button><button class="btn s" data-do="nopick" ${k}>Fermer</button></span>`
      : `<button class="btn s" data-do="pick" ${k} aria-label="Ajouter un son (${who})" title="${l.length >= MAX_PER_KEY ? `${MAX_PER_KEY} sons au maximum` : "Ajouter un son"}"${l.length >= MAX_PER_KEY || busy ? " disabled" : ""}>+</button>`}</span>`;
}
const library = (p: SoundPrefs) => `<div class="sw-lib"><b>Sons importés</b> <button class="btn s" id="swimp" data-do="import"${busy ? " disabled" : ""}>${busy ? "Import en cours…" : "Importer des fichiers…"}</button>
  <small>WAV, MP3, OGG, Opus, M4A, AAC, FLAC ou WebM · 3 s au maximum par son.</small>
  ${errs.length ? `<div class="sw-err" role="alert">${errs.map(e => `<p class="hint">${esc(e)}</p>`).join("")}</div>` : ""}
  ${p.files.map(f => { const n = esc(f.name); return `<div class="sw-f" data-file="${f.id}"><span>${n}</span><button class="btn s" data-quiet data-do="play" data-f="${f.id}" aria-label="Écouter ${n}" title="Écouter">▶</button><button class="btn s" data-do="delfile" data-f="${f.id}" aria-label="Supprimer ${n}" title="Supprimer de la bibliothèque">✕</button></div>`; }).join("")}</div>`;
function editor(p: SoundPrefs, c: CustomSwitch) {
  const keys = [...new Set([...c.maps.map(m => m.target), ...[...fresh].filter(x => x.startsWith(c.id + "|")).map(x => x.slice(c.id.length + 1))])].filter(t => t.startsWith("code:"));
  return `<div class="sw-ed" data-id="${c.id}">
    <div class="set"><div><b>Nom</b><small>Ton switch reste sur ce PC.</small></div><input type="text" id="swname" maxlength="40" value="${esc(c.name)}" aria-label="Nom du switch" autocomplete="off" spellcheck="false" style="width:220px"></div>
    <div class="set"><div><b>Switch de base</b><small>Sert aux touches sans son importé.</small></div><select id="swbase" aria-label="Switch de base">${opt("", "Silence", !c.base)}${SWITCHES.map(s => opt(s.id, s.name, s.id === c.base)).join("")}</select></div>
    <div class="sw-map">${[...GROUPS.map(g => g[0] as string), ...keys].map(t => `<div class="sw-r" data-t="${esc(t)}"><b>${esc(targetName(t))}</b>${slot(p, c, t, "down")}${slot(p, c, t, "up")}</div>`).join("")}</div>
    <small>Une touche précise passe avant son groupe, et un groupe avant « Toutes les touches ». Plusieurs sons : un au hasard à chaque frappe.</small>
    <div class="sw-act"><button class="btn" id="swkey" data-do="bind" aria-pressed="${waiting}">${waiting ? "Appuie sur une touche… (Échap : annuler)" : "Associer une touche…"}</button> <button class="btn" data-quiet data-do="try">▶ Écouter</button> <button class="btn danger" id="swdel" data-do="delsw">Supprimer ce switch</button></div>
    ${library(p)}</div>`;
}
export function soundHtml(): string {
  const p = soundPrefs(), k = p.key, c = mine(p);
  return `<div class="set"><div><b>Couper tous les sons</b><small>Coupe tout d'un coup, sans perdre tes réglages.</small></div>${sw("sndmute", p.mute, "Couper tous les sons")}</div>
    <div class="set"><div><b>Clics</b><small>Boutons et onglets de l'application.</small></div>${right(`<small id="uivolv">${p.ui.vol} %</small>${range("uivol", p.ui.vol, 0, 100, "Volume des clics")}${sw("uion", p.ui.on, "Clics")}`)}</div>
    <div class="set"><div><b>Sons de clavier</b><small>Fabriqués par l'application, sans enregistrement de marque. Ils ne sonnent que quand tu tapes dans LoL Clip.</small></div>${right(`<small id="kvolv">${k.vol} %</small>${range("kvol", k.vol, 0, 100, "Volume des sons de clavier")}${sw("kon", k.on, "Sons de clavier")}`)}</div>
    <div class="sw-grid" role="radiogroup" aria-label="Switch">${SWITCHES.map(s => card(p, s.id, s.name, KIND_LABEL[s.kind], s.desc, false)).join("")}${p.custom.map(x => card(p, x.id, x.name, "Perso", mineDesc(x), true)).join("")}</div>
    <div class="sw-new"><button class="btn" id="swnew" data-do="new"${p.custom.length >= MAX_MINE ? " disabled" : ""}>Créer mon switch</button> <small id="koff"${k.on && !p.mute ? " hidden" : ""}>${p.mute ? "Tous les sons sont coupés." : "Les sons de clavier sont désactivés : active-les pour les entendre en tapant."}</small></div>
    ${c ? editor(p, c) : p.files.length ? library(p) : ""}
    <div class="set"><div><b>Variation</b><small>Change un peu la hauteur à chaque frappe, comme un vrai clavier.</small></div>${right(`<small id="kvaryv">${k.vary} %</small>${range("kvary", k.vary, 0, 100, "Variation")}`)}</div>
    <div class="set"><div><b>Hauteur</b><small>Plus grave ou plus aigu.</small></div>${right(`<small id="kpitchv">${tone(k.pitch)}</small>${range("kpitch", k.pitch, -12, 12, "Hauteur")}`)}</div>
    <div class="set"><div><b>Son au relâcher</b><small>Un second son, plus léger, quand la touche remonte.</small></div>${sw("kup", k.up, "Son au relâcher")}</div>
    <div class="set"><div><b>Sortie audio</b><small id="sndoutt">${outText()}</small></div>${right(`<select id="sndout" aria-label="Sortie audio des sons"${canPickOutput() ? "" : " disabled"} style="max-width:220px">${outOptions(p)}</select><button class="btn s" id="sndlist" data-do="outs"${canPickOutput() ? "" : " disabled"}>Lister mes sorties</button>`)}</div>
    <div class="kbtest"><textarea id="kbt" rows="2" placeholder="Tape ici pour essayer" aria-label="Zone d'essai du clavier" autocomplete="off" spellcheck="false" style="width:100%"></textarea></div>`;
}

/* ---------- redessin : focus, texte d'essai et defilement gardes ---------- */
const sig = (e: Element | null) => (!e || !(e instanceof HTMLElement) ? "" : e.id ? "#" + e.id : JSON.stringify({ ...e.dataset }));
const focusables = (r: HTMLElement) => [...r.querySelectorAll<HTMLElement>("button,select,input,textarea")];
/** `to` : selecteurs a essayer dans l'ordre si l'element qui avait le focus n'existe plus. */
function draw(...to: string[]) {
  const r = root; if (!r?.isConnected) return;
  const a = r.contains(document.activeElement) ? document.activeElement : null, key = sig(a), test = r.querySelector<HTMLTextAreaElement>("#kbt"), sel = a === test && test ? [test.selectionStart, test.selectionEnd] : null, text = test?.value ?? "";
  const tops: [Element, number][] = []; for (let e: Element | null = r; e; e = e.parentElement) if (e.scrollTop) tops.push([e, e.scrollTop]);
  const inner = [".sw-grid", ".sw-map", ".sw-lib"].map(s => [s, r.querySelector(s)?.scrollTop ?? 0] as const);
  r.innerHTML = soundHtml();
  const t = r.querySelector<HTMLTextAreaElement>("#kbt")!; t.value = text;
  for (const [s, y] of inner) { const e = r.querySelector(s); if (e && y) e.scrollTop = y; }
  if (a || to.length) { const f = to.map(s => r.querySelector<HTMLElement>(s)).find(x => x && !(x as HTMLButtonElement).disabled) ?? focusables(r).find(x => sig(x) === key); f?.focus({ preventScroll: true }); if (f === t && sel) t.setSelectionRange(sel[0], sel[1]); }
  for (const [e, y] of tops) e.scrollTop = y;
}
let warned = false;
function save(next: SoundPrefs) { setSound(next); if (soundStored()) warned = false; else if (!warned) { warned = true; host.toast("Réglage actif, mais non enregistré : l'espace de stockage de l'application est plein.", "warn"); } }
const heard = (h: Heard) => { if (h !== "ok") host.toast(h === "mute" ? "Tous les sons sont coupés : réactive-les pour écouter." : h === "held" ? "Sons en pause pendant l'enregistrement du son du PC." : "Ce son n'a pas pu être lu.", h === "error" ? "err" : "info"); };

/* ---------- actions ---------- */
function choose(id: string) {
  stopBind(); pick = null; errs = []; const p = soundPrefs(); save({ ...p, key: { ...p.key, sw: id } }); draw(`[data-sw="${id}"]`);
  if (!soundPrefs().mute && !soundsHeld()) void previewSwitch(id).then(heard);   // coupe : la ligne sous la grille le dit deja
}
const patch = (id: string, c: Partial<CustomSwitch>) => { const p = soundPrefs(); save({ ...p, custom: p.custom.map(x => (x.id === id ? { ...x, ...c } : x)) }); };
/** Choisit des fichiers, les convertit un par un, puis les associe a la touche demandee (s'il y en a une). */
async function importFiles(to?: { id: string; t: string; ph: Phase }) {
  if (busy) return; busy = true; const added: SoundFile[] = [], bad: string[] = [], cutNames: string[] = [];
  try {
    const got = await open({ multiple: true, filters: [{ name: "Sons", extensions: EXTS }] }) as string[] | string | null, paths = typeof got === "string" ? [got] : got ?? []; if (!paths.length) return;
    errs = []; draw();
    for (const path of paths) {
      const name = path.split(/[\\/]/).pop() ?? path;
      try { const s = await invoke<SoundFile & { cut?: boolean }>("sound_import", { path }), p = soundPrefs(); save({ ...p, files: [...p.files, { id: s.id, name: s.name }] }); if (soundPrefs().files.some(f => f.id === s.id)) { added.push(s); if (s.cut) cutNames.push(s.name); } else { bad.push(`${name} : bibliothèque pleine (200 sons)`); void invoke("sound_delete", { id: s.id }).catch(() => { /* rien a retirer */ }); } }
      catch (e) { bad.push(`${name} : ${typeof e === "string" ? e : (e as Error)?.message || "import impossible"}`); }
    }
    if (to && added.length) {
      const p = soundPrefs(), c = p.custom.find(x => x.id === to.id), had = c?.maps.find(m => m.target === to.t)?.[to.ph] ?? [];
      if (c) { save(assign(p, to.id, to.t, to.ph, [...had, ...added.map(f => f.id)])); if (had.length + added.length > MAX_PER_KEY) bad.push(`${MAX_PER_KEY} sons au maximum par touche : les autres sont dans la bibliothèque.`); }
      pick = null;
    }
    if (added.length) host.toast(`${added.length} son${added.length > 1 ? "s" : ""} importé${added.length > 1 ? "s" : ""}${cutNames.length ? ` (coupé à 3 s : ${cutNames.join(", ")})` : ""}`, "ok"); else if (bad.length) host.toast(bad.length > 1 ? "Aucun son importé" : bad[0], "err");
  } catch (e) { bad.push(`Import impossible : ${String(e)}`); }
  finally { busy = false; if (bad.length || added.length) errs = bad; draw(...(to ? [slotSel(to.t, to.ph, "pick")] : ["#swimp"])); }
}
const slotSel = (t: string, ph: string, act: string) => `[data-do="${act}"][data-t="${t}"][data-ph="${ph}"]`;
/* Association : la prochaine touche est lue une seule fois, ici, et n'atteint pas les raccourcis de l'application. */
function onBind(e: KeyboardEvent) {
  if (!root?.isConnected || !mine(soundPrefs())) return stopBind();
  e.preventDefault(); e.stopImmediatePropagation(); if (e.repeat) return; stopBind();
  const c = mine(soundPrefs())!, t = `code:${e.code}`; if (e.code === "Escape") return draw("#swkey");
  if (!e.code || !validTarget(t)) { host.toast("Cette touche n'est pas reconnue.", "warn"); return draw("#swkey"); }
  if (!chars.has(e.code) && e.key.length === 1 && e.key.trim() && !/^Numpad/.test(e.code)) chars.set(e.code, e.key.toUpperCase());
  fresh.add(`${c.id}|${t}`); pick = { t, ph: "down" }; draw("#swsel", slotSel(t, "down", "import")); root?.querySelector(`.sw-r[data-t="${t}"]`)?.scrollIntoView({ block: "nearest" });
}
const offBind = (e: Event) => { if (!(e.target instanceof Element && e.target.closest("#swkey"))) { stopBind(); paintBind(); } };
function stopBind() { if (!waiting) return; waiting = false; window.removeEventListener("keydown", onBind, true); window.removeEventListener("pointerdown", offBind, true); window.removeEventListener("blur", offBind); }
function startBind() { waiting = true; window.addEventListener("keydown", onBind, true); window.addEventListener("pointerdown", offBind, true); window.addEventListener("blur", offBind); }
/** Sans redessiner : le clic en cours sur un autre bouton doit arriver. */
function paintBind() { const b = root?.querySelector<HTMLElement>("#swkey"); if (b) { b.textContent = "Associer une touche…"; b.setAttribute("aria-pressed", "false"); } }
async function askOutputs() {
  try { outs = await listOutputs(true); host.toast(outs.length ? `${outs.length} sortie${outs.length > 1 ? "s" : ""} trouvée${outs.length > 1 ? "s" : ""}` : "Aucune autre sortie trouvée", outs.length ? "ok" : "info"); } catch (e) { host.toast((e as Error).message, "warn"); }
  paintOutputs();
}
function paintOutputs() { const s = root?.querySelector<HTMLSelectElement>("#sndout"), t = root?.querySelector("#sndoutt"); if (s) s.innerHTML = outOptions(soundPrefs()); if (t) t.textContent = outText(); }
async function chooseOutput(id: string) {
  const p = soundPrefs(); save({ ...p, sink: id, sinkName: id ? outs.find(o => o.id === id)?.name ?? p.sinkName : "" });
  if (!p.mute && !soundsHeld()) void previewSwitch(p.key.sw); outBad = !(await outputOk()); paintOutputs(); if (outBad) host.toast("Cette sortie est introuvable : le son passe par celle de Windows.", "warn");
}
async function removeMine() {
  const c = mine(soundPrefs()); if (!c) return;
  const r = await confirmDialog({ title: "Supprimer ce switch ?", body: `<b>${esc(c.name)}</b>`, note: "Tes fichiers importés restent dans la bibliothèque.", confirm: "Supprimer" }); if (!r.ok) return draw("#swdel");
  for (const x of [...fresh]) if (x.startsWith(c.id + "|")) fresh.delete(x); pick = null; save(removeSwitch(soundPrefs(), c.id)); draw("[data-sw][aria-checked=true]");
}
async function deleteFile(id: string) {
  const p = soundPrefs(), f = p.files.find(x => x.id === id); if (!f) return; const n = p.custom.reduce((s, c) => s + c.maps.filter(m => m.down.includes(id) || m.up.includes(id)).length, 0);
  const r = await confirmDialog({ title: "Supprimer ce son ?", body: `<b>${esc(f.name)}</b>`, note: n ? `Il sera retiré de ${n} touche${n > 1 ? "s" : ""} ou groupe${n > 1 ? "s" : ""}. Ton fichier d'origine n'est pas touché.` : "Ton fichier d'origine n'est pas touché.", confirm: "Supprimer" });
  if (r.ok) { try { await invoke("sound_delete", { id }); save(removeFile(soundPrefs(), id)); } catch (e) { host.toast(`Suppression impossible : ${String(e)}`, "err"); } }
  draw(...(r.ok ? [] : [`[data-do="delfile"][data-f="${id}"]`]), "#swimp");
}
function act(b: HTMLElement) {
  const p = soundPrefs(), c = mine(p), { t = "", f = "" } = b.dataset, ph: Phase = b.dataset.ph === "up" ? "up" : "down", now = () => c?.maps.find(m => m.target === t)?.[ph] ?? [];
  switch (b.dataset.do) {
    case "new": { let i = 1, n = "Mon switch"; while (p.custom.some(x => x.name === n)) n = `Mon switch ${++i}`; pick = null; errs = []; save(addSwitch(p, n, c ? c.base : p.key.sw)); draw("#swname"); root?.querySelector<HTMLInputElement>("#swname")?.select(); break; }
    case "pick": pick = { t, ph }; draw("#swsel", slotSel(t, ph, "import")); break;
    case "nopick": pick = null; draw(slotSel(t, ph, "pick")); break;
    case "add": { const v = root?.querySelector<HTMLSelectElement>("#swsel")?.value; if (c && v) { pick = null; save(assign(p, c.id, t, ph, [...now(), v])); draw(slotSel(t, ph, "pick")); } break; }
    case "unset": if (c) { if (t.startsWith("code:")) fresh.add(`${c.id}|${t}`); save(assign(p, c.id, t, ph, now().filter(x => x !== f))); draw(slotSel(t, ph, "pick")); } break;
    case "import": void importFiles(c && t ? { id: c.id, t, ph } : undefined); break;
    case "play": void previewFile(f).then(heard); break;
    case "try": void previewSwitch(p.key.sw).then(heard); break;
    case "bind": if (waiting) stopBind(); else startBind(); draw("#swkey"); break;
    case "delsw": void removeMine(); break;
    case "delfile": void deleteFile(f); break;
    case "outs": void askOutputs(); break;
  }
}
const TOGGLES: Record<string, (p: SoundPrefs) => SoundPrefs> = { sndmute: p => ({ ...p, mute: !p.mute }), uion: p => ({ ...p, ui: { ...p.ui, on: !p.ui.on } }), kon: p => ({ ...p, key: { ...p.key, on: !p.key.on } }), kup: p => ({ ...p, key: { ...p.key, up: !p.key.up } }) };
const RANGES: Record<string, (p: SoundPrefs, v: number) => SoundPrefs> = { uivol: (p, v) => ({ ...p, ui: { ...p.ui, vol: v } }), kvol: (p, v) => ({ ...p, key: { ...p.key, vol: v } }), kvary: (p, v) => ({ ...p, key: { ...p.key, vary: v } }), kpitch: (p, v) => ({ ...p, key: { ...p.key, pitch: v } }) };

export function bindSound(r: HTMLElement, h: SoundHost) {
  if (waiting) { stopBind(); }
  root = r; host = h; paintBind();
  r.onclick = e => {
    const b = (e.target as Element).closest<HTMLElement>("button"); if (!b || !r.contains(b)) return;
    if (b.dataset.sw) choose(b.dataset.sw); else if (TOGGLES[b.id]) { save(TOGGLES[b.id](soundPrefs())); draw(); } else act(b);
  };
  r.oninput = e => {
    const i = e.target as HTMLInputElement; if (RANGES[i.id]) { save(RANGES[i.id](soundPrefs(), Number(i.value))); const o = r.querySelector(`#${i.id}v`); if (o) o.textContent = i.id === "kpitch" ? tone(Number(i.value)) : `${i.value} %`; }
    else if (i.id === "swname") { const c = mine(soundPrefs()); if (c) { patch(c.id, { name: i.value }); const b = r.querySelector(`[data-sw="${c.id}"] b`); if (b) b.textContent = mine(soundPrefs())!.name; } }
  };
  r.onchange = e => {
    const i = e.target as HTMLInputElement | HTMLSelectElement, c = mine(soundPrefs());
    if (i.id === "sndout") void chooseOutput(i.value); else if (i.id === "swbase" && c) { patch(c.id, { base: i.value }); draw(); if (!soundPrefs().mute && !soundsHeld()) void previewSwitch(c.id); }
    else if (["kvol", "kvary", "kpitch"].includes(i.id) && !soundPrefs().mute && !soundsHeld()) void previewSwitch(soundPrefs().key.sw);
  };
  r.onkeydown = e => {
    const g = (e.target as Element).closest<HTMLElement>(".sw-c"); if (g && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const l = [...r.querySelectorAll<HTMLElement>(".sw-c")], i = l.indexOf(g), d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      const n = d ? l[(i + d + l.length) % l.length] : e.key === "Home" ? l[0] : e.key === "End" ? l[l.length - 1] : null; if (n) { e.preventDefault(); choose(n.dataset.sw!); }
    } else if (e.key === "Escape" && pick && (e.target as Element).closest(".sw-pick")) { const { t, ph } = pick; e.stopPropagation(); pick = null; draw(slotSel(t, ph, "pick")); }
  };
  void loadLayout(); void outputOk().then(ok => { if (outBad === ok) { outBad = !ok; paintOutputs(); } });
  if (!outs.length) void listOutputs(false).then(l => { if (l.length) { outs = l; if (document.activeElement?.id !== "sndout") paintOutputs(); } }).catch(() => { /* noms caches tant que rien n'est autorise */ });
}
