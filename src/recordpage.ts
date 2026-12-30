/* Page « Enregistrer » : choix de l'image et des sons, niveaux en direct, commandes, fichiers produits. (agent `editor`)
   L'enregistrement vit dans capture.rs : la page se quitte et se rouvre a tout moment, elle relit alors `cap_state`. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { autoRecName, buildSpec, can, CAP_KEY, CAP_LABEL, cleanPicks, clock, elapsedMs, IDLE, loadCap, meter, pickId, validExe, type AudioPick, type CapPrefs, type CapState, type Level, type Recording, type Sources, type Spec } from "./capture";
import { confirmDialog } from "./dialog";
import { addToMediaLibrary, isEditorOpen } from "./editor";
import { bytes } from "./listing";
import { movePaths } from "./mp4";

export interface RecordHost {
  toast(m: string, l?: "ok" | "err" | "warn" | "info"): void;
  /** Ouvre une partie dans le lecteur. */ openGame(id: string): void;
  /** Ouvre une partie dans Montage. */ editGame(id: string): void;
  reveal(path: string): void;
  /** Lecture simple d'un fichier. */ play(path: string, name: string): void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const pretty = (exe: string) => exe.replace(/\.exe$/i, "");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const MAX = 6, NONE: Sources = { screens: [], windows: [], apps: [], window_capture: true };
const QUIET = "aucun son reçu", WAITING = "en attente de l'application";

/* ---------- etat garde quand la page est fermee ---------- */
let host: RecordHost | null = null, root: HTMLElement | null = null, files: HTMLElement | null = null;
let prefs: CapPrefs = loadCap(null), src: Sources | null = null, winId: number | undefined, name = "", mine = false;
let st: CapState = IDLE, seen = 0, busy = false, order: "" | "pause" | "resume" | "stop" = "", orderT = 0;
/** Problemes affiches : action refusee (`pick` : le choix suffit a le corriger), ecoute impossible, sources illisibles. Ceux du moteur sont dans `st.error`. */
let err = "", pick = false, monErr = "", srcErr = "";
/** Partie envoyee a la main depuis la liste ; video en cours de rangement dans « Parties ». */
let sent = "", storing = false, lastSpec: Spec | null = null;
let recs: Recording[] | null = null; const working = new Set<string>();
let ticker = 0, asked = 0, loading: Promise<void> | null = null, wired = false;

const $ = <T extends HTMLElement>(s: string) => root!.querySelector<T>(s)!;
const live = () => !!root?.isConnected;
/** Page reellement sous les yeux : ni onglet cache, ni recouverte par Montage. */
const visible = () => live() && !document.hidden && !isEditorOpen();
const show = (e: HTMLElement, on: boolean) => { e.hidden = !on; e.style.display = on ? "" : "none"; };   // les classes en `flex` ignorent `hidden`
const locked = () => busy || st.status !== "idle";
const persist = () => { try { localStorage.setItem(CAP_KEY, JSON.stringify(prefs)); } catch { /* memoire pleine : le choix reste valable pour cette fois */ } };
/** « Tout le PC » contient deja les applications : elles sont gardees dans la liste, mais ignorees. */
const ignored = (a: AudioPick) => a.kind === "app" && prefs.audio.some(x => x.kind === "system");
function changed() { if (pick) { err = ""; pick = false; } persist(); syncMon(); paint(); }

/* ---------- ecoute des niveaux ---------- */
let monKey = "", monT = 0, monSeq = 0, levelAt = 0;
const lines = new Map<string, { bar: HTMLElement; box: HTMLElement; txt: HTMLElement }>(), heard = new Map<string, number>(), levels = new Map<string, Level>();
/** Aligne l'ecoute sur ce qui est affiche. Un glisse de volume ne donne qu'une demande ; pendant l'enregistrement, c'est le moteur qui envoie les niveaux. */
function syncMon(force = false) {
  if (locked()) { clearTimeout(monT); monKey = "moteur"; return; }
  const want = visible() ? cleanPicks(prefs.audio).filter(a => !ignored(a)) : [], k = JSON.stringify(want);
  if (k === monKey && !force) return;
  monKey = k; clearTimeout(monT);
  if (want.length) monT = window.setTimeout(() => sendMon(want), 200); else sendMon(want);
}
function sendMon(audio: AudioPick[]) {
  const me = ++monSeq; heard.clear();
  invoke("cap_monitor", { audio }).then(() => "", e => `Écoute des niveaux impossible : ${String(e)}`).then(m => { if (me === monSeq && m !== monErr) { monErr = m; paint(); } });
}
function onLevels(l: Level[]) {
  if (!live()) return;
  const now = Date.now(); levelAt = now;
  for (const x of l) {
    if (x.peak > 0 || x.state || !heard.has(x.id)) heard.set(x.id, now);
    levels.set(x.id, x); bar(x.id, meter(x.peak));
  }
  paintStates();
}
function bar(id: string, v: number) { const n = lines.get(id); if (!n) return; const p = Math.round(v * 100); n.bar.style.width = `${p}%`; n.box.setAttribute("aria-valuenow", String(p)); }
/** Etat de chaque source : ce que dit le moteur, tel quel ; sinon ce que l'on sait de la liste des applications. */
function paintStates() {
  const now = Date.now(), fresh = now - levelAt < 1500;
  for (const a of prefs.audio) {
    const id = pickId(a), n = lines.get(id); if (!n) continue;
    const l = fresh ? levels.get(id) : undefined;
    const t = ignored(a) ? "déjà dans « Tout le PC »" : l?.state ? l.state : !l ? (a.kind === "app" && src && !src.apps.some(x => same(x.exe, a.exe ?? "")) ? WAITING : "")
      : a.gain === 0 ? "volume à zéro" : now - (heard.get(id) ?? now) >= 4000 ? QUIET : "";
    if (n.txt.textContent !== t) n.txt.textContent = t;
    if (!l) bar(id, 0);
  }
}

/* ---------- sources ---------- */
function refresh(): Promise<void> {
  asked = Date.now();
  return loading ??= invoke<Sources | null>("cap_sources").then(s => { if (s) src = s; srcErr = ""; }, e => { srcErr = `Liste des sources illisible : ${String(e)}`; throw e; }).finally(() => { loading = null; asked = Date.now(); if (live()) { fillSelects(); paint(); } });
}
/** Remplace les choix d'un menu seulement s'ils ont change, et jamais sous les doigts : un menu actif est complete quand il perd le focus. */
function options(s: HTMLSelectElement, html: string, now = false) {
  if (s.dataset.h === html || (!now && document.activeElement === s)) return;
  s.dataset.h = html; s.innerHTML = html;
}
function fillSelects(now = false) {
  const opt = (v: string | number, l: string, on = false, off = false) => `<option value="${esc(String(v))}"${on ? " selected" : ""}${off ? " disabled" : ""}>${esc(l)}</option>`, s = src;
  const wait = s ? "" : opt("", "Recherche…", true);
  const scr = s?.screens.length ? Math.min(prefs.screen, s.screens.length - 1) : -1;
  // un ecran debranche reste memorise : son numero n'est pas ecrase
  options($("#rcscreen"), wait || s!.screens.map((x, i) => opt(i, x.name, i === (s!.screens[prefs.screen] ? prefs.screen : 0) && scr >= 0)).join("") || opt("", "Aucun écran trouvé", true), now);
  const w = s?.windows.find(x => x.id === winId && same(x.exe, prefs.exe)) ?? s?.windows.find(x => same(x.exe, prefs.exe));
  options($("#rcwin"), wait || (w ? "" : opt("", prefs.exe ? `${pretty(prefs.exe)} (fenêtre fermée ou réduite)` : s!.windows.length ? "Choisir une fenêtre…" : "Aucune fenêtre ouverte", true)) + s!.windows.map(x => opt(x.id, `${x.title} · ${pretty(x.exe)}`, x === w)).join(""), now);
  const has = (id: string) => prefs.audio.some(a => pickId(a) === id), full = prefs.audio.length >= MAX;
  const apps = [...(s?.apps ?? [])].filter(a => !has(`app:${a.exe.toLowerCase()}`)).sort((a, b) => Number(b.sound) - Number(a.sound));
  options($("#rcadd"), opt("", full ? `${MAX} sources au maximum` : s ? "Ajouter une source…" : "Recherche des applications…", true) + (full ? "" : (has("system") ? "" : opt("system", "Tout le PC")) + (has("mic") ? "" : opt("mic", "Microphone"))
    + (apps.length ? `<optgroup label="Applications">${apps.map(a => opt(`app:${a.exe}`, a.name + (a.sound ? " (joue du son)" : ""))).join("")}</optgroup>` : "") + opt("?", "Autre : taper son nom…")), now);
}
function addPick(a: AudioPick) {
  if (prefs.audio.some(x => pickId(x) === pickId(a))) host?.toast("Cette source est déjà dans la liste", "info");
  else if (prefs.audio.length >= MAX) host?.toast(`${MAX} sources au maximum`, "warn");
  else { prefs.audio = cleanPicks([...prefs.audio, a]); drawPicks(); }
  $<HTMLSelectElement>("#rcadd").value = ""; fillSelects(true); changed();
}
const pickName = (a: AudioPick) => (a.kind === "system" ? "Tout le PC" : a.kind === "mic" ? "Microphone" : src?.apps.find(x => same(x.exe, a.exe ?? ""))?.name ?? pretty(a.exe ?? ""));
function drawPicks() {
  const ul = $("ul.rc-l"); lines.clear();
  ul.innerHTML = prefs.audio.map(a => { const n = esc(pickName(a)); return `<li class="rc-a" data-id="${esc(pickId(a))}"><b title="${esc(a.exe ?? "")}">${n}</b><small></small>
    <span class="rc-m" role="meter" aria-label="Niveau de ${n}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i style="width:0%"></i></span>
    <input type="range" class="rc-g" min="0" max="200" step="5" value="${a.gain}" aria-label="Volume de ${n}"><small>${a.gain} %</small><button class="btn s" aria-label="Retirer ${n}">Retirer</button></li>`; }).join("");
  ul.querySelectorAll<HTMLElement>("li").forEach((li, i) => {
    const a = prefs.audio[i], g = li.querySelector<HTMLInputElement>(".rc-g")!;
    lines.set(pickId(a), { bar: li.querySelector<HTMLElement>(".rc-m > i")!, box: li.querySelector<HTMLElement>(".rc-m")!, txt: li.querySelector<HTMLElement>("small")! });
    g.oninput = () => { a.gain = +g.value; g.nextElementSibling!.textContent = `${a.gain} %`; persist(); syncMon(); };
    li.querySelector<HTMLElement>("button")!.onclick = () => { if (locked()) return; prefs.audio = prefs.audio.filter(x => x !== a); drawPicks(); fillSelects(true); changed(); $("#rcadd").focus(); };
  });
}

/* ---------- affichage ---------- */
/** Met a jour ce qui depend de l'etat, sans rien reconstruire : ni menu ferme, ni focus perdu. */
function paint() {
  if (!live()) return;
  const s = st.status, c = can(s), lock = locked(), sys = prefs.audio.some(a => a.kind === "system"), sec = root!;
  sec.dataset.s = s;
  sec.querySelectorAll<HTMLButtonElement>("#rcv > button").forEach(b => { const on = b.dataset.v === prefs.video, no = b.dataset.v === "window" && !!src && !src.window_capture; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); b.disabled = lock || (no && !on); b.title = no ? "Indisponible sur ce PC : choisis un écran" : ""; });
  sec.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>(".rc-src > :is(select, button), .rc-aud :is(select, input, button), .rc-out input").forEach(e => { e.disabled = lock; });
  show($("#rcscreen"), prefs.video === "screen"); show($("#rcwin"), prefs.video === "window"); show($("#rcrep").closest("label")!, prefs.video !== "none");
  const note = sys && prefs.audio.length > 1 && prefs.audio.some(a => a.kind === "app") ? "« Tout le PC » contient déjà toutes les applications : celles de la liste sont ignorées. Retire « Tout le PC » pour n'enregistrer qu'elles."
    : sys ? "« Tout le PC » contient déjà toutes les applications (jeu, Discord, musique…)." : !prefs.audio.length ? (prefs.video === "none" ? "Ajoute au moins une source de son." : "Aucune source : la vidéo sera muette.") : "";
  const nt = $(".rc-aud > .hint"); if (nt.textContent !== note) nt.textContent = note; show(nt, !!note);
  const go = $<HTMLButtonElement>("#rcgo"), pa = $<HTMLButtonElement>("#rcpause"), sp = $<HTMLButtonElement>("#rcstop");
  go.disabled = busy || !c.start; pa.disabled = !!order || !(c.pause || c.resume); sp.disabled = order === "stop" || !c.stop;
  const pt = c.resume ? "Reprendre" : "Pause"; if (pa.textContent !== pt) pa.textContent = pt;
  const lab = busy && s === "idle" ? CAP_LABEL.starting : s === "idle" && storing ? "Ajout à tes parties…" : CAP_LABEL[s], tx = $(".rc-st > span"); if (tx.textContent !== lab) tx.textContent = lab;
  const all = [...new Set([err, st.error ?? "", srcErr, monErr].filter(Boolean))].join("\n"), e = $(".rc-err"); if (e.textContent !== all) e.textContent = all; show(e, !!all);
  const id = s === "idle" && !busy ? sent || st.game || "" : "", d = $(".rc-done");
  if (d.dataset.id !== id) {
    d.dataset.id = id; d.innerHTML = id ? `<div class="edrow"><b>La vidéo est dans tes parties.</b><button class="btn s pri" data-o="open">Ouvrir le replay</button><button class="btn s" data-o="edit">Ouvrir dans Montage</button></div>` : "";
    d.querySelectorAll<HTMLElement>("[data-o]").forEach(b => (b.onclick = () => (b.dataset.o === "open" ? host?.openGame(id) : host?.editGame(id))));
  }
  show(d, !!id);
  paintTime(); paintStates(); paintFiles();
}
function paintTime() {
  const t = clock(elapsedMs(st, Date.now())), e = $(".rc-t"); if (e.textContent !== t) e.textContent = t;
  const n = $<HTMLInputElement>("#rcname"); if (!mine && !locked() && document.activeElement !== n) { name = autoRecName(new Date()); if (n.value !== name) n.value = name; }
}
function tick() {
  if (!live()) { leaveRecordPage(); return; }   // une partie ouverte par ailleurs a remplace la page
  syncMon(); paintTime(); paintStates();
  if (visible() && !locked() && !loading && Date.now() - asked >= 5000) void refresh().catch(() => { /* affiche par srcErr, la liste precedente reste */ });
}

/* ---------- commandes ---------- */
const fail = (m: string) => { err = m; pick = false; if (!visible()) host?.toast(m, "err"); paint(); };
async function start() {
  if (busy || !can(st.status).start) return;
  busy = true; err = ""; pick = false; sent = ""; clearTimeout(monT); paint();
  try {
    if (prefs.video !== "none") { try { await refresh(); } catch (e) { if (!src) throw e; } }   // la fenetre choisie a pu se fermer depuis
    const spec = buildSpec(prefs, src ?? NONE, name.trim() || autoRecName(new Date()), winId);
    if (typeof spec === "string") { err = spec; pick = true; }
    else { persist(); lastSpec = spec; storing = false; await invoke("cap_start", { spec }); mine = false; }
  } catch (e) { fail(String(e)); }
  busy = false; monKey = ""; syncMon(); paint();
}
async function send(o: "pause" | "resume" | "stop") {
  if (order === "stop" || (order && o !== "stop") || !can(st.status)[o]) return;
  order = o; clearTimeout(orderT); orderT = window.setTimeout(() => { order = ""; paint(); }, 10_000); paint();   // sans reponse du moteur, le bouton redevient utilisable
  try { await invoke(`cap_${o}`); } catch (e) { order = ""; fail(String(e)); }
}
function onState(s: CapState) {
  const was = st; st = s; seen++;
  if (s.status !== was.status && (order !== "stop" || s.status === "finishing" || s.status === "idle")) order = "";
  if (was.status === "finishing" && s.status === "idle") { storing = !!s.path && !s.game && !s.error && !!lastSpec?.to_replays; void loadFiles(); }
  if (s.error && s.error !== was.error && !busy && !visible()) host?.toast(s.error, "err");
  if (live()) { syncMon(); paint(); }
}
function onSaved(s: CapState) {
  storing = false; if (s.status === "idle") onState(s); void loadFiles(); paint();
  if (!visible() && s.path && !s.error) host?.toast(s.game ? "Enregistrement ajouté à tes parties" : "Enregistrement terminé", "ok");
}

/* ---------- fichiers ---------- */
async function loadFiles() {
  try { recs = (await invoke<Recording[] | null>("cap_list")) ?? []; } catch (e) { recs ??= []; if (live()) fail(`Liste des enregistrements illisible : ${String(e)}`); }
  if (live()) paintFiles();
}
let filesKey = "";
function paintFiles() {
  const ul = files?.querySelector("ul"); if (!ul || !recs) return;
  const dis = (r: Recording) => working.has(r.path) || (storing && r.path === st.path), rec = st.status !== "idle" || busy;
  const k = JSON.stringify([recs, recs.map(dis), rec]); if (k === filesKey) return; filesKey = k;
  const act = document.activeElement as HTMLElement | null, had = act && ul.contains(act) ? { p: act.closest<HTMLElement>("li")?.dataset.p, a: act.dataset.a } : null;
  ul.innerHTML = recs.length ? recs.map(r => { const off = dis(r) ? " disabled" : "", b = (a: string, l: string, x = "", o = off) => `<button class="btn s${x}" data-a="${a}"${o}>${l}</button>`;
    return `<li class="rc-f" data-p="${esc(r.path)}"><b title="${esc(r.path)}">${esc(r.name)}</b><small>${esc(new Date(r.created * 1000).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }))} · ${bytes(r.size)} · ${r.video ? "vidéo" : "son"}</small>
      ${b("play", "Lire")}${b("show", "Afficher")}${r.video ? b("send", "Vers mes parties", "", rec ? ' disabled title="Possible après l\'enregistrement en cours"' : off) : ""}${b("lib", "Dans la médiathèque")}${b("del", "Supprimer", " danger-t")}</li>`; }).join("") : `<li class="rc-f"><small>Tes enregistrements apparaîtront ici.</small></li>`;
  ul.querySelectorAll<HTMLElement>("li[data-p]").forEach((li, i) => { const r = recs![i]; li.querySelectorAll<HTMLElement>("[data-a]").forEach(b => (b.onclick = () => void fileAct(r, b.dataset.a!))); });
  if (had) ([...ul.querySelectorAll<HTMLElement>("li[data-p]")].find(l => l.dataset.p === had.p)?.querySelector<HTMLElement>(`[data-a="${had.a}"]`) ?? ul.querySelector<HTMLElement>("[data-a]"))?.focus();
}
/** La video a change de dossier : si elle etait dans la mediatheque de Montage, son entree suit. */
function follow(from: string, id: string) {
  const path = from.replace(/[^\\/]+[\\/][^\\/]+$/, `${id}.mp4`), old = localStorage.getItem("vlib"); if (!old) return;
  const next = movePaths(old, [{ name: id, src: from, status: "pret", pct: null, text: "", path }]); if (next !== old) localStorage.setItem("vlib", next);
}
async function fileAct(r: Recording, a: string) {
  if (a === "play") return host?.play(r.path, r.name);
  if (a === "show") return host?.reveal(r.path);
  if (working.has(r.path)) return;
  if (a === "del" && !(await confirmDialog({ title: "Supprimer cet enregistrement ?", body: `<b>${esc(r.name)}</b> sera effacé du disque.`, note: "Un montage qui l'utilise ne le retrouvera plus." })).ok) return;
  working.add(r.path); err = ""; paint();
  try {
    if (a === "lib") {
      const x = await addToMediaLibrary(r.path); if (!x) throw "ce format n'est pas pris en charge";
      host?.toast(!x.ok ? "Ajouté, mais ce fichier est illisible dans l'aperçu" : x.added ? "Ajouté : Montage, onglet Médias" : "Déjà dans la médiathèque de Montage", !x.ok ? "warn" : x.added ? "ok" : "info");
    } else if (a === "send") { sent = await invoke<string>("cap_send", { path: r.path }); follow(r.path, sent); host?.toast("Vidéo ajoutée à tes parties", "ok"); }
    else await invoke("cap_delete", { path: r.path });
  } catch (e) { fail(`« ${r.name} » : ${String(e)}`); }
  working.delete(r.path); if (a === "lib") paintFiles(); else await loadFiles();
  paint();
}

/* ---------- page ---------- */
function wire() {
  if (wired) return; wired = true;
  const lost = () => { wired = false; };   // hors de l'application
  void Promise.all([listen<CapState>("cap-state", e => onState(e.payload)), listen<Level[]>("cap-level", e => onLevels(e.payload)), listen<CapState>("cap-saved", e => onSaved(e.payload))]).catch(lost);
  document.addEventListener("visibilitychange", () => { if (live()) syncMon(); });
}
export function renderRecordPage(pg: HTMLElement, h: RecordHost) {
  clearInterval(ticker); host = h; filesKey = ""; monKey = ""; levels.clear(); let raw: string | null = null; try { raw = localStorage.getItem(CAP_KEY); } catch { /* defauts */ } prefs = loadCap(raw);
  pg.innerHTML = `<h1>Enregistrer</h1><p class="sub">Filme un écran ou une fenêtre, ou garde seulement le son d'une application comme Mecha Key.</p>
    <section class="rc" data-s="idle">
      <div class="rc-src"><div class="lbl">Image</div><div class="seg" id="rcv" role="group" aria-label="Image à enregistrer">${[["none", "Son seul"], ["screen", "Écran"], ["window", "Fenêtre"]].map(([v, l]) => `<button data-v="${v}">${l}</button>`).join("")}</div>
        <select id="rcscreen" aria-label="Écran à enregistrer"></select><select id="rcwin" aria-label="Fenêtre à enregistrer"></select><button class="btn" id="rcref" title="Relire les écrans, fenêtres et applications">Rafraîchir</button></div>
      <div class="rc-aud"><div class="lbl">Son</div><ul class="rc-l"></ul><select id="rcadd" aria-label="Ajouter une source de son"></select>
        <input type="text" id="rcexe" placeholder="MechaKeys.exe, puis Entrée" maxlength="100" aria-label="Nom de l'application" spellcheck="false"><p class="hint"></p></div>
      <div class="rc-out"><input type="text" id="rcname" maxlength="80" aria-label="Nom de l'enregistrement" spellcheck="false"><label class="dchk"><input type="checkbox" id="rcrep"><span>Ajouter à mes parties (lecteur et Montage)</span></label></div>
      <div class="rc-bar"><button class="btn pri" id="rcgo">Enregistrer</button><button class="btn" id="rcpause">Pause</button><button class="btn danger" id="rcstop">Arrêter</button><b class="rc-t">00:00</b><span class="rc-st" role="status"><i class="rc-dot" aria-hidden="true"></i><span></span></span></div>
      <p class="rc-err" role="alert" style="white-space:pre-line"></p><div class="rc-done"></div>
    </section>
    <section class="rc-files"><h3 class="sec">Enregistrements</h3><ul></ul></section>`;
  root = pg.querySelector<HTMLElement>(".rc")!; files = pg.querySelector<HTMLElement>(".rc-files")!; wire();
  root.querySelectorAll<HTMLElement>("#rcv > button").forEach(b => (b.onclick = () => { prefs.video = b.dataset.v as CapPrefs["video"]; changed(); }));
  const scr = $<HTMLSelectElement>("#rcscreen"), win = $<HTMLSelectElement>("#rcwin"), add = $<HTMLSelectElement>("#rcadd"), exe = $<HTMLInputElement>("#rcexe"), nm = $<HTMLInputElement>("#rcname"), rep = $<HTMLInputElement>("#rcrep");
  scr.onchange = () => { if (scr.value) { prefs.screen = +scr.value; changed(); } };
  win.onchange = () => { const w = src?.windows.find(x => x.id === +win.value); if (w) { winId = w.id; prefs.exe = w.exe; fillSelects(true); changed(); } };
  add.onchange = () => { const v = add.value; show(exe, v === "?"); if (v === "?") exe.focus(); else if (v === "system" || v === "mic") addPick({ kind: v, gain: 100 }); else if (v) addPick({ kind: "app", exe: v.slice(4), gain: 100 }); };
  for (const s of [scr, win, add]) s.onblur = () => { if (live()) fillSelects(true); };
  exe.onkeydown = e => {
    if (e.key === "Escape") { e.stopPropagation(); exe.value = ""; show(exe, false); add.value = ""; add.focus(); return; }
    if (e.key !== "Enter" || !exe.value.trim()) return;
    let x = exe.value.trim(); if (!/\.exe$/i.test(x)) x += ".exe"; if (!validExe(x)) return host?.toast("Ce nom d'application n'est pas valide", "warn");
    exe.value = ""; show(exe, false); addPick({ kind: "app", exe: x, gain: 100 }); add.focus();
  };
  show(exe, false); nm.value = name; nm.oninput = () => { name = nm.value; mine = !!name.trim(); }; nm.onfocus = () => { if (!mine) nm.select(); };
  rep.checked = prefs.to_replays; rep.onchange = () => { prefs.to_replays = rep.checked; persist(); };
  $("#rcref").onclick = () => { void refresh().catch(() => { /* affiche par srcErr */ }); syncMon(true); };
  $("#rcgo").onclick = () => void start(); $("#rcstop").onclick = () => void send("stop"); $("#rcpause").onclick = () => void send(can(st.status).resume ? "resume" : "pause");
  drawPicks(); fillSelects(true); paint();
  const at = seen;   // un evenement recu entre-temps est plus recent que cette lecture
  void invoke<CapState | null>("cap_state").then(s => { if (s && at === seen) onState(s); }).catch(() => { /* hors de l'application */ });
  void refresh().then(() => { if (live()) drawPicks(); paint(); }).catch(() => { /* affiche par srcErr */ });
  void loadFiles(); ticker = window.setInterval(tick, 250);
}
/** Quitte la page : coupe l'ecoute des niveaux. L'enregistrement, lui, continue. */
export function leaveRecordPage() {
  if (!root) return;
  clearInterval(ticker); clearTimeout(monT); root = files = null; lines.clear(); monErr = ""; monKey = "[]"; sendMon([]);
}
