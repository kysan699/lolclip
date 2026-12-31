import { confirmDialog, contextMenu, inlineRename } from "./dialog";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openEditor, closeEditor, isEditorOpen, endDraft, editorImport, prepareExport, autoDeps, pickMusicFile, EdGame } from "./editor";
import { targetOf, type Target } from "./montage";
import { CAP_KEY, CAP_LABEL, clock, elapsedMs, IDLE, loadCap, validExe, type AppSrc, type CapState, type Sources } from "./capture";
import { leaveRecordPage, renderRecordPage, type RecordHost } from "./recordpage";
import { holdSounds, initSound, setSound, soundPrefs } from "./sound";
import { bindSound, soundHtml } from "./soundpanel";
import { HL_IDLE, hlDefaults, stateText, type Highlight, type HlHost, type HlState, type Settled } from "./highlights";
import { bindPanel, drawPending, updatePanel } from "./highlightpanel";
import { onSettled, tagsHtml, takeMontages } from "./highlightflow";
import { pageChanged } from "./motion";
import { bumpVideo, movePaths, mp4Html, newlyFailed, newlyReady, VIDEO_EXT, videoUrl, type Mp4Item } from "./mp4";
import { chosenPreset, choosePreset, listPresets, getPreset } from "./presetstore";
import { autoAssemble, Cancelled, type MediaInfo, type MontagePlan } from "./autoassemble";
import { addItem, patchItem, queueItems, setInGame, type MontageSource } from "./renderqueue";
import { applyPar } from "./batch";
import { exportReady, openBatch, type BatchHost, type Pick } from "./batchui";
import { renderPresetsPage, leavePresetsPage, type PresetsHost, type Source } from "./presetspage";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { indicator } from "./autosave";
import { label } from "./labels";
import { prefs, savePrefs, resetPrefs, loadPrefs, setSize, commitScale, SCALE, defaults, NAVS, PANELS, SIZE_BOUNDS } from "./prefs";
import { mountShare, copyWithFeedback, linkFor } from "./share";
import { notify, jobStart, jobUpdate, jobEnd, jobRunning, bindActivity, openActivity, ACTIVITY_BTN, type Level, type NoteAct } from "./jobs";
import { openKeyHelp } from "./keyhelp";
import { eventCombo, registerCmds, runKey, unregisterCmds, wirePalette, type Cmd } from "./cmd";
import { bindKeys, combosOf, keyText, REPLAY_KEYS, shortcut, withKeys } from "./shortcuts";
import { Shuttle } from "./shuttle";
import { ROLL_MODES, MAX_ROLL, rollFor, spanOf, mergeSpans, bestEvent, clipName, type RollMode, type Roll } from "./clipplan";
import { type View, zoomView, panView, centerView, outsideCore, fitView, scrubTime, snapTo, snapThreshold, rulerTicks, rulerLabel, groupMarks, timeAt, fracOf, viewLen } from "./scrub";
import { pickGames, pickClips, matches, bytes, GAME_FILTERS, GAME_SORTS, CLIP_KINDS, CLIP_SORTS, type GameFilter, type GameSort, type ClipKind, type ClipSort } from "./listing";
import { QUALITY, storageHtml, autostartHtml, diagHtml, bindAdmin, refreshAdmin, autoBackup, loadDiag, diagNow, unseenError, type Settings, type AdminCtx } from "./admin";
import "@fontsource-variable/cinzel/wght.css";
import "./style.css";

type Kind = "kill" | "death" | "assist" | "dragon" | "baron" | "herald" | "turret" | "inhibitor" | "multikill";
interface Ev { kind: Kind; game_time: number; video_time: number; mine: boolean; detail?: string | null; killer?: string | null; victim?: string | null }
interface Game { title?: string | null; id: string; video: string; started_at: number; duration: number; champion: string;
  kills: number; deaths: number; assists: number; result?: string | null; events: Ev[];
  players?: { name: string; champion: string; team: string }[]; my_team?: string | null;
  favorite?: boolean; recovered?: boolean; imported?: boolean; fps?: number | null; size?: number }
interface ClipInfo { path: string; name: string; created: number; size: number; short: boolean; highlight?: Highlight | null }
type Page = "games" | "clips" | "editor" | "presets" | "record" | "settings";
interface QItem { a: number; b: number; name?: string }
interface BatchEv { done: number; total: number; path?: string | null; error?: string | null; cancelled?: boolean; name?: string | null }

const CHIPS = [["k", "Kills"], ["d", "Morts"], ["a", "Assists"], ["o", "Objectifs"]] as const;
const cat = (k: Kind) => k === "kill" || k === "multikill" ? "k" : k === "death" ? "d" : k === "assist" ? "a" : "o";
const ICON = {
  games: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/><path d="M8 21h8"/></svg>',
  clips: '<svg viewBox="0 0 24 24"><path d="M4 4l16 16M4 20L20 4"/><circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/></svg>',
  editor: '<svg viewBox="0 0 24 24"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M10 9l4 3-4 3z"/></svg>',
  presets: '<svg viewBox="0 0 24 24"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/></svg>',
  record: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5" fill="currentColor"/></svg>',
  sound: '<svg viewBox="0 0 24 24"><path d="M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M11 5 6 9H3v6h3l5 4zM16 9l6 6M22 9l-6 6"/></svg>',
};

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const fmt = (t: number) => { const s = Math.max(0, Math.round(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const when = (ts: number) => new Date(ts * 1000).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const mo = (b: number) => (b / 1048576).toFixed(1) + " Mo";
const rc = (g: Game) => g.result === "Win" ? "win" : g.result === "Lose" ? "lose" : "";
const rt = (g: Game) => g.result === "Win" ? "Victoire" : g.result === "Lose" ? "Défaite" : "Terminée";

/* ---- Icones de champions (Data Dragon de Riot, avec repli sur la lettre) ---- */
let ddv = "";
const FIX: Record<string, string> = { wukong: "MonkeyKing", nunuwillump: "Nunu", renataglasc: "Renata",
  leblanc: "Leblanc", belveth: "Belveth", kaisa: "Kaisa", chogath: "Chogath", khazix: "Khazix", velkoz: "Velkoz" };
function champId(n: string) { const s = n.replace(/[^A-Za-z]/g, ""); return FIX[s.toLowerCase()] ?? s; }
function avatar(g: Game, cls = "") {
  const img = ddv && g.champion ? `<img alt="" src="https://ddragon.leagueoflegends.com/cdn/${ddv}/img/champion/${champId(g.champion)}.png">` : "";
  return `<span class="av ${cls}">${esc(g.champion.charAt(0).toUpperCase() || "?")}${img}</span>`;
}
const fixImgs = (root: ParentNode) => root.querySelectorAll("img").forEach(i => (i.onerror = () => i.remove()));

/* ---- Etat ---- */
let games: Game[] = [], clips: ClipInfo[] = [], auto = true;
let page: Page = "games", cur: Game | null = null;
let recState = { recording: false, since: 0 }, recTimer = 0;
/* recherche, filtres et tri des listes : gardes tant que l'application est ouverte ; le tri est memorise */
const savedSort = <T extends string>(k: string, list: [T, string][]) => list.find(x => x[0] === localStorage.getItem(k))?.[0] ?? list[0][0];
let gq = "", cq = "", gf: GameFilter = "all", ck: ClipKind = "all";
let gsort: GameSort = savedSort("gsort", GAME_SORTS), csort: ClipSort = savedSort("csort", CLIP_SORTS);
let v: HTMLVideoElement, tIn: number | null = null, tOut: number | null = null;
const shown = new Set<string>(["k", "d", "o"]);
const dur = () => cur?.duration || v?.duration || 1;
let evQ = "";   // filtre rapide du panneau des moments forts
const visible = () => cur!.events.filter(e => shown.has(cat(e.kind)) && (!evQ || `${label(cur!, e).title} ${label(cur!, e).sub ?? ""}`.toLowerCase().includes(evQ))).sort((a, b) => a.video_time - b.video_time);

/* ---- Structure ---- */
$("#app").innerHTML = `
  <a class="skip" href="#page" id="skip">Aller au contenu</a>
  <div id="shell">
    <nav class="side" aria-label="Navigation principale">
      <div class="brand"><span class="logo"></span>LoL Clip</div>
      <button class="nav" data-p="games">${ICON.games}Parties</button>
      <button class="nav" data-p="clips">${ICON.clips}Clips</button>
      <button class="nav" data-p="editor">${ICON.editor}Éditeur</button>
      <button class="nav" data-p="presets">${ICON.presets}Presets</button>
      <button class="nav" data-p="record">${ICON.record}Enregistrer</button>
      <button class="nav" data-p="settings">${ICON.settings}Réglages</button>
      <span class="grow"></span>
      ${ACTIVITY_BTN}
      <button class="nav mutebtn" id="mutebtn" aria-pressed="false"></button>
      <button class="caprun" id="caprun" hidden></button>
      <div class="rec" id="rec"><span class="dot"></span><span id="rect"></span></div>
      ${indicator()}
    </nav>
    <main id="page" tabindex="-1"></main>
  </div>`;
document.querySelectorAll<HTMLElement>(".nav[data-p]").forEach(b => (b.onclick = () => go(b.dataset.p as Page)));
bindActivity();

/** Detache le lecteur : ses rappels ne doivent plus toucher au DOM une fois la page remplacee (sinon TypeError sur un element disparu). */
function detachPlayer() {
  shut?.dispose(); shut = null;
  if (!v) return;
  v.onplay = v.onpause = v.onseeked = v.onloadedmetadata = v.ontimeupdate = v.onwaiting = v.onloadstart = v.oncanplay = v.onplaying = v.onerror = v.onclick = v.ondblclick = null;
  v.pause(); v.removeAttribute("src"); v.load();
}
/** Quitte le lecteur sans changer de page (ouverture de l'editeur) : memes nettoyages que `go()`. */
function leaveReplay() {
  detachPlayer(); if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  cur = null; unregisterCmds("replay");
}
/** Indicateur du menu : enregistrement en cours (avec sa duree), sinon enregistrement automatique actif ou non. */
function paintRec() {
  const el = $("#rec");
  el.classList.toggle("on", auto); el.classList.toggle("live", recState.recording);
  $("#rect").textContent = recState.recording && hl.phase !== "idle" ? stateText(hl) : recState.recording ? `Enregistrement en cours · ${fmt(Date.now() / 1000 - (recState.since || Date.now() / 1000))}` : auto ? (settings.highlight?.on ? "Moments auto activés" : "Enregistrement auto activé") : "Enregistrement auto coupé";
}
function setRec(st: { recording: boolean; since: number }) {
  recState = st; clearInterval(recTimer); setInGame(st.recording);
  if (st.recording) recTimer = window.setInterval(paintRec, 1000);
  paintRec();
}
let visit = 0;   // change a chaque changement de page : un montage pret ne s'ouvre pas par-dessus autre chose
let started = false;
function go(p: Page) {
  visit++; if (page === "presets") leavePresetsPage(); if (page === "record") leaveRecordPage();
  const was = started ? page : null; started = true;
  closeEditor();
  if (cur && v) detachPlayer();
  unregisterCmds("replay"); registerApp();
  if (document.fullscreenElement) document.exitFullscreen();
  page = p; cur = null;
  document.querySelectorAll<HTMLElement>(".nav").forEach(b => b.classList.toggle("on", b.dataset.p === p));
  paintRec();
  if (p === "games") renderGames(); else if (p === "clips") renderClips(); else if (p === "editor") renderEditorHome(); else if (p === "presets") renderPresetsPage($("#page"), presetsHost); else if (p === "record") renderRecordPage($("#page"), recordHost); else renderSettings();
  if (was !== p) pageChanged(was, p);
}

/* ---- Listes : recherche, filtres, tri (seules les lignes sont redessinees : le champ garde le focus) ---- */
const chip = (k: string, l: string, sel: string) => `<button class="chip${k === sel ? " on" : ""}" data-f="${k}" aria-pressed="${k === sel}">${l}</button>`;
const sortSelect = (id: string, name: string, list: [string, string][], sel: string) => `<select id="${id}" aria-label="${name}">${list.map(([k, l]) => `<option value="${k}"${k === sel ? " selected" : ""}>${l}</option>`).join("")}</select>`;
function wireBar(q: string, f: string, so: string, setQ: (v: string) => void, setF: (v: string) => void, setS: (v: string) => void, draw: () => void) {
  const input = $<HTMLInputElement>("#" + q), sel = $<HTMLSelectElement>("#" + so), chips = [...document.querySelectorAll<HTMLElement>(`#${f} .chip`)];
  input.oninput = () => { setQ(input.value); draw(); };
  input.onkeydown = e => { if (e.key === "Escape" && input.value) { e.stopPropagation(); input.value = ""; setQ(""); draw(); } };
  chips.forEach(b => (b.onclick = () => { setF(b.dataset.f!); chips.forEach(x => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", String(x === b)); }); draw(); }));
  sel.onchange = () => { setS(sel.value); draw(); };
}
const focusSearch = (id: string) => { const i = document.querySelector<HTMLInputElement>("#" + id); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } };
const noMatch = `<div class="empty"><b>Rien ne correspond</b><button class="btn" data-reset>Effacer la recherche et les filtres</button></div>`;

/* ---- Page Parties ---- */
const ffmpegWarn = () => diagNow() && !diagNow()!.ffmpeg
  ? `<p class="warnbox" role="alert">⚠ <b>ffmpeg.exe est introuvable</b> : aucune partie ne peut être enregistrée. Remets ffmpeg.exe (il est dans le zip téléchargé) dans le même dossier que lolclip.exe, puis relance l'application.</p>` : "";
/* Conversion des replays en MP4 (normalize.rs) : bandeau en haut de Parties et Clips, tache dans « Activite », listes relues quand un fichier est pret. */
let mp4: Mp4Item[] = [];
function paintMp4() {
  void paintHighlights();
  const box = document.getElementById("m4"); if (!box) return;
  const had = (document.activeElement as HTMLElement | null)?.dataset?.m4; box.innerHTML = mp4Html(mp4);
  box.querySelectorAll<HTMLElement>("[data-m4]").forEach(b => (b.onclick = () => {
    const src = b.dataset.src ?? "";
    if (b.dataset.m4 === "cancel") void invoke("mp4_cancel"); else if (b.dataset.m4 === "retry") void invoke("mp4_retry", { src }); else void invoke("reveal", { path: src }).catch(e => toast(String(e), undefined, "err"));
  }));
  if (had) box.querySelector<HTMLElement>(`[data-m4="${had}"]`)?.focus();   // le bandeau est redessine pendant la conversion : le clavier ne perd pas sa place
}
const moveMedia = (l: Mp4Item[]) => { const a = lsGet("vlib"); if (a) { const b = movePaths(a, l); if (b !== a) lsSet("vlib", b); } };
function onMp4(next: Mp4Item[]) {
  moveMedia(next);
  const ready = newlyReady(mp4, next), bad = newlyFailed(mp4, next), run = next.find(x => x.status === "conversion"); mp4 = next;
  if (run) { if (!jobRunning("mp4")) jobStart("mp4", "", () => void invoke("mp4_cancel")); jobUpdate("mp4", { label: `Conversion en MP4 : ${run.name}`, pct: run.pct }); } else jobEnd("mp4");
  for (const x of ready) if (x.path) bumpVideo(x.path);
  if (ready.length) { toast(ready.length === 1 ? `${ready[0].name} : ${ready[0].text}` : `${ready.length} vidéos prêtes en MP4`, undefined, "ok"); void refresh(); }
  for (const x of bad) if (x.text !== "Annulé") toast(`${x.name} : ${x.text}`, undefined, "err");
  paintMp4();
}
function renderGames() {
  const pg = $("#page");
  if (!games.length) {
    pg.innerHTML = `${ffmpegWarn()}<div id="m4"></div><div class="empty"><b>Aucune partie pour l'instant</b>Lance League of Legends : l'enregistrement démarre tout seul au début de la partie et s'arrête à la fin.</div>`;
    paintMp4(); return;
  }
  const wins = games.filter(g => g.result === "Win").length, decided = games.filter(g => g.result).length;
  const K = games.reduce((s, g) => s + g.kills, 0), D = games.reduce((s, g) => s + g.deaths, 0), A = games.reduce((s, g) => s + g.assists, 0);
  const total = games.reduce((s, g) => s + g.duration, 0), size = games.reduce((s, g) => s + (g.size ?? 0), 0);
  const typing = document.activeElement?.id === "gq";
  pg.innerHTML = `
    <h1>Tes parties</h1><p class="sub">Clique sur une partie pour la revoir et créer un clip.</p>${ffmpegWarn()}<div id="m4"></div>
    <div class="stats">
      <div class="stat"><b>${games.length}</b><span>Parties enregistrées</span></div>
      <div class="stat win"><b>${decided ? Math.round((wins / decided) * 100) : 0}%</b><span>Victoires</span></div>
      <div class="stat"><b>${((K + A) / Math.max(1, D)).toFixed(2)}</b><span>KDA moyen</span></div>
      <div class="stat"><b>${(total / 3600).toFixed(1)} h</b><span>De vidéo${size ? " · " + bytes(size) : ""}</span></div>
    </div>
    <div class="lbar" role="search">
      <input type="search" id="gq" placeholder="Champion, nom, date…" aria-label="Rechercher une partie" value="${esc(gq)}">
      <div class="chips" id="gf">${GAME_FILTERS.map(([k, l]) => chip(k, l, gf)).join("")}</div>
      ${sortSelect("gs", "Trier les parties", GAME_SORTS, gsort)}
    </div>
    <div class="rows" id="grows"></div>`;
  wireBar("gq", "gf", "gs", x => { gq = x; }, x => { gf = x as GameFilter; }, x => { gsort = x as GameSort; lsSet("gsort", x); }, drawGameRows);
  drawGameRows(); paintMp4();
  if (typing) focusSearch("gq");
}
const gameSub = (g: Game) => [when(g.started_at), g.title && g.champion ? esc(g.champion) : "", g.size === 0 ? `<em class="bad">vidéo introuvable</em>` : g.size ? bytes(g.size) : "", g.recovered ? `<em class="tag">récupérée</em>` : g.imported ? `<em class="tag">importée</em>` : ""].filter(Boolean).join(" · ");
function drawGameRows() {
  const box = $("#grows"), list = pickGames(games, gq, gf, gsort);
  box.innerHTML = list.length ? list.map(g => `
      <div class="row gm ${rc(g)}" role="button" tabindex="0" data-id="${esc(g.id)}">
        <span class="bar"></span>${avatar(g)}
        <span class="name"><b title="Double-clic pour renommer">${esc(gname(g))}</b><small>${gameSub(g)}</small></span>
        <span class="res ${rc(g)}">${rt(g)}</span>
        <span class="n right">${fmt(g.duration)}</span>
        <span class="kda right">${g.kills} / ${g.deaths} / ${g.assists}<small>${g.events.filter(e => e.kind === "kill").length} kills</small></span>
        ${ACTS("la partie", !!g.favorite)}
      </div>`).join("") : noMatch;
  fixImgs(box);
  box.querySelector<HTMLElement>("[data-reset]")?.addEventListener("click", () => { gq = ""; gf = "all"; renderGames(); });
  box.querySelectorAll<HTMLElement>(".row").forEach(r => {
    const g = games.find(x => x.id === r.dataset.id)!;
    r.onclick = () => openGame(g);
    r.onkeydown = e => { if (e.key === "Enter" && e.target === r) openGame(g); };
    r.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDelete(g); };
    r.querySelector<HTMLElement>(".fav")!.onclick = e => { e.stopPropagation(); void toggleFav(g); };
    r.addEventListener("keydown", e => {
      if (e.target !== r) return;
      if (e.key === "Delete") askDelete(g); else if (e.key.toLowerCase() === "f" && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); void toggleFav(g); }
    });
    wireRename(r, () => renameGameUi(r, g));
    r.oncontextmenu = e => contextMenu(e, [{ label: "Ouvrir", run: () => openGame(g) }, { label: "Renommer", run: () => renameGameUi(r, g) },
      { label: g.favorite ? "Retirer des favoris" : "Ajouter aux favoris", run: () => void toggleFav(g) }, { label: "Supprimer la partie…", danger: true, run: () => askDelete(g) }]);
  });
}
/** Un favori n'est jamais supprime par la limite d'espace. */
async function toggleFav(g: Game) {
  const on = !g.favorite;
  try { await invoke("set_favorite", { id: g.id, on }); } catch (e) { return toast("Favori impossible : " + String(e), undefined, "err"); }
  g.favorite = on; toast(on ? "Ajoutée aux favoris : jamais supprimée automatiquement" : "Retirée des favoris");
  if (page !== "games" || cur) return;
  drawGameRows(); document.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(g.id)}"]`)?.focus();
}

const PENCIL = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z M14.5 7.5l3 3"/></svg>';
/** Crayon (renommer) + poubelle (supprimer), visibles au survol. */
const STAR = (on: boolean) => `<button class="fav${on ? " on" : ""}" title="${on ? "Retirer des favoris (F)" : "Mettre en favori (F) : jamais supprimée automatiquement"}" aria-label="Favori" aria-pressed="${on}">${on ? "★" : "☆"}</button>`;
const ACTS = (what: string, fav?: boolean) => `<span class="racts">${fav === undefined ? "" : STAR(fav)}<button class="edt" title="Renommer ${what} (F2)" aria-label="Renommer ${what}">${PENCIL}</button><button class="del" title="Supprimer ${what}" aria-label="Supprimer ${what}">${TRASH}</button></span>`;
const gname = (g: { title?: string | null; champion: string }) => g.title || g.champion || "Partie récupérée";
const stem = (n: string) => n.replace(/\.mp4$/i, "");
const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const TRASH = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

/* ---- Renommage (crayon, double-clic sur le titre, clic droit, F2) ---- */
/** Les retouches d'editeur d'un clip sont rangees sous son nom de fichier : on les suit quand il change. */
const EDIT_KEYS = ["vcomp:", "vacts:", "vfx:", "vtrk:", "vhud:", "vscr:"];   // composition, actions, effets, pistes, lecture des sorts
function moveEdits(from: string, to: string) {
  for (const p of EDIT_KEYS) { const v = localStorage.getItem(p + from); if (v !== null) { localStorage.setItem(p + to, v); localStorage.removeItem(p + from); } }
}
/** Une partie garde son fichier `game_<n>.mp4` ; seul son titre (metadonnee) change. Nom vide = nom du champion. */
function renameGameUi(row: HTMLElement, g: Game) {
  const host = row.querySelector<HTMLElement>(".name b"); if (!host) return;
  inlineRename(host, gname(g), async v => {
    try { await invoke("rename_game", { id: g.id, title: v }); g.title = v || null; toast(v ? "Partie renommée" : "Nom d'origine rétabli"); setTimeout(repaint, 0); return gname(g); }
    catch (e) { toast("Renommage impossible : " + String(e)); throw e; }
  }, { max: 80 });
}
/** Un clip est renomme pour de bon (fichier .mp4). */
function renameClipUi(row: HTMLElement, c: ClipInfo) {
  const host = row.querySelector<HTMLElement>(".name b"); if (!host) return;
  inlineRename(host, stem(c.name), async v => {
    try {
      const np = await invoke<string>("rename_clip", { path: c.path, newName: v }), nn = fileName(np);
      moveEdits(c.name, nn); c.path = np; c.name = nn; toast("Clip renommé"); setTimeout(repaint, 0); return stem(nn);
    } catch (e) { toast("Renommage impossible : " + String(e)); throw e; }
  });
}
/** Branche le crayon, le double-clic sur le titre et la touche F2 d'une ligne. */
function wireRename(row: HTMLElement, start: () => void) {
  const ttl = row.querySelector<HTMLElement>(".name b")!; let t = 0;
  row.querySelector<HTMLElement>(".edt")!.onclick = e => { e.stopPropagation(); start(); };
  // un clic sur le titre ouvre la ligne apres un court delai : un double-clic l'annule et lance le renommage
  ttl.onclick = e => { e.stopPropagation(); clearTimeout(t); t = window.setTimeout(() => row.onclick?.call(row, new PointerEvent("click")), 260); };
  ttl.ondblclick = e => { e.stopPropagation(); clearTimeout(t); start(); };
  row.addEventListener("keydown", e => { if (e.key === "F2" && e.target === row) { e.preventDefault(); start(); } });
}

/* ---- Suppression (confirmation, puis fichier efface ; l'interface se met a jour aussitot) ---- */
/** Oublie les retouches d'editeur d'une video supprimee. */
const forgetEdits = (id: string) => { for (const p of EDIT_KEYS) localStorage.removeItem(p + id); };
/** Redessine la vue affichee (Replays, Clips ou accueil de l'Edition). */
function repaint() {
  if (page === "games") renderGames(); else if (page === "clips") renderClips(); else if (page === "editor" && !isEditorOpen()) void renderEditorHome();
}
async function askDelete(g: Game) {
  const r = await confirmDialog({
    title: g.favorite ? "Supprimer cette partie favorite ?" : "Supprimer cette partie ?", body: `<b>${esc(gname(g))}</b> · ${when(g.started_at)} · ${g.kills} / ${g.deaths} / ${g.assists}`,
    note: "La vidéo et ses moments forts seront effacés définitivement du disque. Les clips déjà créés sont conservés.",
  });
  if (!r.ok) return;
  try { await invoke("delete_game", { id: g.id }); games = games.filter(x => x.id !== g.id); forgetEdits(g.id); repaint(); toast("Partie supprimée"); }
  catch (e) { toast("Suppression impossible : " + String(e)); }
}
async function askDeleteClip(c: ClipInfo) {
  const r = await confirmDialog({
    title: c.short ? "Supprimer ce short ?" : "Supprimer ce clip ?", body: `<b>${esc(stem(c.name))}</b> · ${when(c.created)} · ${mo(c.size)}`,
    note: "Le fichier sera effacé définitivement du disque. La partie d'origine n'est pas touchée.",
  });
  if (!r.ok) return;
  try { await invoke("delete_clip", { path: c.path }); clips = clips.filter(x => x.path !== c.path); forgetEdits(c.name); repaint(); toast(c.short ? "Short supprimé" : "Clip supprimé"); }
  catch (e) { toast("Suppression impossible : " + String(e)); }
}

/* ---- Detail d'une partie : lecteur + decoupage precis ---- */
let FPS = 60;   // images par seconde de la partie ouverte (qualite « Legere » : 30)
const SVG = (d: string) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">${d}</svg>`;
const I = {
  play: SVG('<path d="M8 5v14l11-7z"/>'), pause: SVG('<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>'),
  bk: SVG('<path d="M6 6h2v12H6zM20 6v12L9.5 12z"/>'), fw: SVG('<path d="M16 6h2v12h-2zM4 6v12l10.5-6z"/>'),
  vol: SVG('<path d="M3 10v4h4l5 4V6L7 10zM15 8a5 5 0 010 8l-1.2-1.4a3 3 0 000-5.2z"/>'),
  mute: SVG('<path d="M3 10v4h4l5 4V6L7 10zM16 9l5 6m0-6l-5 6" stroke="currentColor" stroke-width="2" fill="none"/>'),
  b5: SVG('<path d="M11 5V2L6 6l5 4V7a5 5 0 11-5 5H4a7 7 0 107-7z"/>'), f5: SVG('<path d="M13 5V2l5 4-5 4V7a5 5 0 105 5h2a7 7 0 11-7-7z"/>'),
  fs: SVG('<path d="M4 4h6v2H6v4H4zM14 4h6v6h-2V6h-4zM4 14h2v4h4v2H4zM18 14h2v6h-6v-2h4z"/>'),
};
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
let volume = Number(localStorage.getItem("vol") ?? 1), muted = localStorage.getItem("muted") === "1";
let vw: View = { a: 0, b: 1 };              // fenetre visible de la timeline (zoom)
/** Barre de lecture precise : « vue de precision » (loupe) sous la barre, aimant optionnel. */
const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, x: string) => { try { localStorage.setItem(k, x); } catch { /* stockage indisponible */ } };
const LP_SIZES = [6, 20, 60];               // largeur totale de la loupe, en secondes (±3 s, ±10 s, ±30 s)
let lv: View = { a: 0, b: 20 };             // fenetre de la loupe
let loupeOn = lsGet("loupe") !== "0", loupeLen = LP_SIZES.includes(Number(lsGet("lpw"))) ? Number(lsGet("lpw")) : 20, magnet = lsGet("mag") === "1";
/** Une barre sur laquelle on glisse : la barre principale ou la loupe. */
interface Lane { el: HTMLElement; hov: HTMLElement; view: () => View; pan: (dt: number) => void; loupe: boolean }
let dragLane: Lane | null = null, anchor = { x: 0, t: 0 }, lastT = 0, lastX = 0, fineOn = false, lastPE: PointerEvent | null = null, panRaf = 0, panAt = 0, loupeQ = 0;
let queue: QItem[] = [], mvOff = 0, mvLen = 0;   // file de clips a creer en une fois
/** Lit « 1:23.45 », « 1:02:03 » ou « 83.5 » (secondes) ; null si illisible. */
const parseT = (s: string) => { const p = s.trim().replace(",", ".").split(":"); if (!p.length || p.length > 3 || p.some(x => x === "" || !/^\d+(\.\d+)?$/.test(x))) return null; return p.reduce((acc, x) => acc * 60 + Number(x), 0); };
let previewing = false, dragging = false, dragMode: "" | "scrub" | "in" | "out" | "move" = "", pend: number | null = null;
let precise = localStorage.getItem("precise") === "1", loopPrev = localStorage.getItem("loop") !== "0";
/** Navette J / K / L du lecteur ouvert (null hors du lecteur). */
let shut: Shuttle | null = null;
const shutText = (r: number) => `${r < 0 ? "◀◀" : "▶▶"} ${Math.abs(r)}×`;
/** Navette d'une balise video. Un seul seek a la fois : pendant qu'une image se cherche, seule la derniere position demandee est gardee.
 *  `speed` : vitesse normale, rendue a l'arret (la navette ne change jamais durablement la vitesse choisie). */
function videoShuttle(el: HTMLVideoElement, end: () => number, speed: () => number, show?: (r: number) => void): Shuttle {
  let want: number | null = null, asked = 0;
  const put = () => { if (want !== null && !el.seeking) { asked = want; want = null; el.currentTime = asked; } };
  const s: Shuttle = new Shuttle({
    time: () => el.currentTime, end, seek: t => { want = t; put(); }, playing: () => !el.paused,
    play: r => { want = null; el.playbackRate = r; void el.play().catch(() => { /* interrompue : la navette le voit d'elle-meme */ }); },
    pause: () => { want = null; el.pause(); }, onRate: r => { if (r <= 0) el.playbackRate = speed(); show?.(r); },
  });
  el.addEventListener("seeked", put);
  el.addEventListener("seeking", () => { if (s.rate < 0 && Math.abs(el.currentTime - asked) > 0.05) s.stop(); });   // deplacee par ailleurs (barre native) : la navette rend la main
  return s;
}
/** Avant toute recherche manuelle : arrete la navette. La lecture normale, elle, continue. */
function stopShut() { if (shut && (v.paused || (shut.rate !== 0 && shut.rate !== 1))) shut.stop(); }
/** J / L : l'apercu en boucle s'arrete, la navette prend la main. */
function shuttle(d: 1 | -1) { if (dragging) return; previewing = false; shut?.press(d); }
/** Vitesse choisie dans la barre (ou la palette). Une navette en avant redevient une lecture normale a cette vitesse. */
function setSpeed(x: number) {
  const e = document.querySelector<HTMLSelectElement>("#spd"), on = !!shut && shut.rate > 0; if (e) e.value = String(x);
  if (shut?.rate) shut.stop();
  v.playbackRate = x; if (on) playNow();
}
const playNow = () => { v.playbackRate = Number(document.querySelector<HTMLSelectElement>("#spd")?.value) || 1; void v.play().catch(() => { /* l'erreur de lecture s'affiche sur la video */ }); };
const px = (t: number) => (t - vw.a) / Math.max(0.001, vw.b - vw.a);
const fmtp = (t: number) => { const c = Math.round(Math.max(0, t) * 100); return `${Math.floor(c / 6000)}:${String(Math.floor((c % 6000) / 100)).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`; };

let uiTxt = "", uiW = "", uiL = "", uiP = "";   // le DOM n'est touche que si la valeur a change (pas de reflow inutile pendant la lecture)
const ui = (t = v.currentTime) => {
  const tx = `${fmt(t)} / ${fmt(dur())}`, w = `${clamp(px(t), 0, 1) * 100}%`;
  if (tx !== uiTxt) { uiTxt = tx; const el = document.querySelector("#time"); if (el) el.textContent = tx; }
  if (w !== uiW) { uiW = w; const el = document.querySelector<HTMLElement>("#prog"), ph = document.querySelector<HTMLElement>("#rph"); if (el) el.style.width = w; if (ph) ph.style.left = w; }
  if (loupeOn) loupeUi(t);
};
const redraw = () => { drawMarks(); drawTrim(); drawRuler(); drawZov(); ui(); };
/** Curseur de la loupe ; la fenetre suit le curseur : toujours centree quand on glisse la barre principale, recentree quand il sort de la partie centrale sinon. */
function loupeUi(t: number) {
  const ph = document.querySelector<HTMLElement>("#lph"); if (!ph) return;
  if (!(dragging && dragLane?.loupe)) {
    const mainDrag = dragging && !!dragLane && !dragLane.loupe;
    if (mainDrag ? Math.abs(t - (lv.a + lv.b) / 2) > 0.001 : outsideCore(lv, t)) { lv = centerView(t, loupeLen, dur()); schedLoupe(); }
  }
  const l = `${clamp(fracOf(lv, t), -0.05, 1.05) * 100}%`, tx = fmtp(t);
  if (l !== uiL) { uiL = l; ph.style.left = l; }
  if (tx !== uiP) { uiP = tx; const el = document.querySelector("#lptime"); if (el) el.textContent = tx; }
}
const schedLoupe = () => { if (!loupeQ) loupeQ = requestAnimationFrame(() => { loupeQ = 0; drawLoupe(); }); };

/** Touche(s) d'une commande, lues dans le registre des raccourcis. */
const key = (id: string) => keyText(shortcut(id)?.keys ?? "");
const placeBoth = (verb = "place") => `${verb} ${withKeys("r.in", "un début")} et ${withKeys("r.out", "une fin")}`;
const HELP = () => [`${key("r.play")} lecture / pause`, `${key("r.j")} / ${key("r.l")} lecture arrière / avant (encore : 2×, 4×)`, `${key("r.b5")} ${key("r.f5")} ±5 s`, `${key("r.b30")} ${key("r.f30")} ±30 s`,
  `${key("r.fb")} et ${key("r.ff")} image par image`, `${key("r.in")} / ${key("r.out")} début / fin`, `${key("r.prev")} aperçu`, `${key("r.exp")} créer`, `${key("r.exped")} créer et éditer`,
  `${key("r.nx")} / ${key("r.pv")} moment suivant / précédent`, `${key("r.vu")} ${key("r.vd")} volume`, `${key("r.fs")} plein écran`, `${key("a.pal")} toutes les commandes`].join(" · ");

/* Reparation demandee apres un echec de lecture (lecteur et fenetre des clips). Une seule a la fois par video : revenir sur la page rejoint celle en cours. */
const fixing = new Map<string, Promise<string>>();
const askRepair = async () => (await confirmDialog({ title: "Réparer la vidéo ?", body: "Le fichier est reconverti en MP4. Cela peut durer plusieurs minutes.", note: "L'original est gardé dans le dossier « originals ».", confirm: "Réparer" })).ok;
function repairVideo(video: string): Promise<string> {
  let p = fixing.get(video);
  if (!p) { p = invoke<string>("mp4_ensure", { video, repair: true }).then(x => { bumpVideo(x); return x; }).finally(() => fixing.delete(video)); fixing.set(video, p); }
  return p;
}
const FIXING = "Réparation en cours, cela peut durer plusieurs minutes. Tu peux quitter cette page, elle continue.";
const fixFailed = (e: unknown) => "Réparation impossible : " + String(e).replace(/^Error: /, "");
/** Nature du fichier refuse par le lecteur (et ligne dans le journal). null : fichier introuvable, rien a reparer. */
const whyFailed = (video: string, el: HTMLVideoElement) => invoke<string>("play_error", { video, code: el.error?.code ?? 0, detail: el.error?.message ?? "aucune image décodée" }).catch(() => null);

function openGame(g: Game) {
  FPS = g.fps && g.fps > 0 ? g.fps : 60;
  cur = g; tIn = tOut = null; previewing = false; queue = []; vw = { a: 0, b: g.duration || 1 }; uiTxt = uiW = uiL = uiP = ""; lv = centerView(0, loupeLen, g.duration || 1);
  const pg = $("#page");
  const nudgeRow = (w: "in" | "out", name: string) => `
    <div class="trow"><b>${name}</b><input class="tv tvi" id="t${w}" type="text" inputmode="decimal" placeholder="—" aria-label="${name} (m:ss.cc)" title="Tape une heure (1:23.5) puis Entrée">
      <button class="btn s" data-n="${w}:-1">−1 s</button><button class="btn s" data-n="${w}:-f">−1 img</button>
      <button class="btn s" data-n="${w}:f">+1 img</button><button class="btn s" data-n="${w}:1">+1 s</button>
      <span class="sp"></span><button class="btn s" id="go${w}">Aller au point</button><button class="btn s" id="set${w}">${withKeys("r." + w, "Définir ici")}</button></div>`;
  pg.innerHTML = `
    <button class="back" id="back">← Retour aux parties</button>
    <div class="head">${avatar(g, "sm")}<h1 title="Double-clic pour renommer">${esc(gname(g))}</h1>
      <button class="btn s favb" id="rfav"></button>
      <button class="btn s" id="pnl" title="Afficher / masquer les panneaux">Panneaux ▾</button><span class="kda">${g.kills} / ${g.deaths} / ${g.assists}</span><span class="res ${rc(g)}">${rt(g)}</span></div>
    <div class="detail">
      <section>
        <div class="pc" id="pc">
          <div class="vwrap">
            <video id="v" preload="auto"></video>
            <button class="bigplay" id="bigplay" title="${withKeys("r.play", "Lecture")}" aria-label="Lecture"></button>
            <div class="vload" id="vload" hidden><i></i><span>Chargement…</span></div>
            <div class="verr" id="verr" hidden><b>Lecture impossible</b><span id="verrt"></span><small id="verrd"></small><button class="btn pri" id="vretry">Réessayer</button><button class="btn" id="vfix" hidden>Réparer la vidéo</button></div>
          </div>
          <div class="ctl">
            <div class="mlane" id="mlane" role="group" aria-label="Moments forts : clique pour t'y rendre"><div id="marks"></div></div>
            <div id="tl" role="group" aria-label="Barre de lecture : clique ou glisse pour te placer où tu veux"><div id="trim"><span class="th l" title="Début du clip"></span><span class="tmv" title="Glisse pour déplacer toute la sélection"></span><span class="th r" title="Fin du clip"></span></div><div id="prog"></div><div id="rul"></div><div id="rph"><i></i></div><div id="hov" hidden></div></div>
            <div id="zov" hidden title="Partie zoomée : glisse pour te déplacer"><i></i></div>
            <div class="lp" id="lp"${loupeOn ? "" : " hidden"}>
              <div class="lpb"><b>Vue précise</b><span id="lptime">0:00.00</span><span class="sp"></span>
                <select id="lpw" title="Largeur de la vue précise (molette dessus pour changer)" aria-label="Largeur de la vue précise">${LP_SIZES.map(n => `<option value="${n}"${n === loupeLen ? " selected" : ""}>± ${n / 2} s</option>`).join("")}</select>
                <button class="ib2" id="lpx" title="${withKeys("r.lp", "Masquer la vue précise")}" aria-label="Masquer la vue précise">✕</button></div>
              <div id="lpl" role="group" aria-label="Vue précise : clique ou glisse pour viser l'image exacte"><div id="ltrim"><span class="th l" title="Début du clip"></span><span class="tmv" title="Glisse pour déplacer toute la sélection"></span><span class="th r" title="Fin du clip"></span></div><div id="lrul"></div><div id="lmk"></div><div id="lph"><i></i></div><div id="lhov" hidden></div></div>
            </div>
            <div class="crow">
              <button class="ib" id="play" title="${withKeys("r.play", "Lecture / Pause")} · ${withKeys("r.j", "arrière")} · ${withKeys("r.l", "avant")}" aria-label="Lecture / Pause"></button>
              <button class="ib" id="b5" title="${withKeys("r.b5", "Reculer de 5 s")}" aria-label="Reculer de 5 secondes">${I.b5}</button>
              <button class="ib" id="bk" title="${withKeys("r.fb", "Image précédente")}" aria-label="Image précédente">${I.bk}</button>
              <button class="ib" id="fw" title="${withKeys("r.ff", "Image suivante")}" aria-label="Image suivante">${I.fw}</button>
              <button class="ib" id="f5" title="${withKeys("r.f5", "Avancer de 5 s")}" aria-label="Avancer de 5 secondes">${I.f5}</button>
              <span id="time">0:00 / ${fmt(g.duration)}</span><span id="shut" class="mu" title="Navette : ${withKeys("r.play", "arrêter")}" hidden></span><span class="sp"></span>
              <select id="spd" title="Vitesse de lecture" aria-label="Vitesse">${SPEEDS.map(x => `<option value="${x}"${x === 1 ? " selected" : ""}>${x}×</option>`).join("")}</select>
              <button class="ib" id="mute" title="${withKeys("r.mute", "Muet")}" aria-label="Muet"></button>
              <input id="vol" type="range" min="0" max="1" step="0.01" aria-label="Volume">
              <button class="ib" id="fs" title="${withKeys("r.fs", "Plein écran")}" aria-label="Plein écran">${I.fs}</button>
            </div>
            <div class="crow cclip">
              <button class="btn s" id="ci" title="${withKeys("r.in", "Début du clip ici")}">${withKeys("r.in", "Début")}</button><button class="btn s" id="co" title="${withKeys("r.out", "Fin du clip ici")}">${withKeys("r.out", "Fin")}</button>
              <span id="csel" class="mu">Pas de sélection : ${placeBoth()}</span><span class="sp"></span>
              <div class="seg" title="Rapide : instantané, coupe sur image-clé (~0,5 s). Précis : ré-encodage, coupe à l'image près."><button data-pm="0">Rapide</button><button data-pm="1">Précis</button></div>
              <button class="btn s" id="cprev" title="${withKeys("r.prev", "Aperçu de la sélection")}">Aperçu</button><button class="btn pri s" id="cexp" title="${withKeys("r.exp", "Créer le clip")}">Créer le clip</button>
            </div>
          </div>
        </div>
        <div class="zrow"><span class="mu">Zoom de la timeline</span>
          <button class="btn s" id="zout">−</button><button class="btn s" id="zin">+</button>
          <button class="btn s" id="zall">Tout</button><button class="btn s" id="zsel">Sur le clip</button>
          <button class="btn s${loupeOn ? " on" : ""}" id="lpon" title="${withKeys("r.lp", "Vue précise sous la barre")} : une loupe autour du curseur pour viser l'image exacte">Vue précise</button>
          <button class="btn s${magnet ? " on" : ""}" id="mag" title="Aimant : le curseur se cale sur les moments forts et les points début / fin. Désactivé par défaut. Alt inverse temporairement.">Aimant</button>
          <span class="sp"></span><div class="ctrl" style="margin:0">${CHIPS.map(([c, l]) => `<button class="chip ${shown.has(c) ? "on" : ""}" data-c="${c}">${l}</button>`).join("")}</div></div>
        <div class="trim">
          ${nudgeRow("in", "Début")}${nudgeRow("out", "Fin")}
          <div class="trow"><b>Durée rapide</b><span class="mu">autour du curseur</span>
            ${[10, 15, 30, 60].map(n => `<button class="btn s" data-len="${n}">${n} s</button>`).join("")}
            <span class="sp"></span><button class="btn s" id="evp" title="Moment fort précédent">‹ Moment</button><button class="btn s" id="evn" title="Moment fort suivant">Moment ›</button></div>
          <div class="trow"><span>Durée <b id="tdur" class="tv">—</b></span><span class="sp"></span>
            <label class="chk"><input type="checkbox" id="loopc"> Boucle</label>
            <button class="btn" id="prev">${withKeys("r.prev", "Aperçu")}</button>
            <div class="seg" title="Rapide : instantané, coupe sur image-clé (~0,5 s). Précis : ré-encodage, coupe à l'image près.">
              <button data-pm="0">Rapide</button><button data-pm="1">Précis</button></div>
            <button class="btn" id="vert">Éditeur 9:16</button>
            <button class="btn" id="qadd" title="${withKeys("r.q", "Ajoute la sélection à la file")} pour créer plusieurs clips d'un coup">＋ File</button>
            <button class="btn pri" id="export">Créer le clip</button>
            <button class="btn" id="expedit" title="Crée le clip puis l'ouvre directement dans l'éditeur (${key("r.exped")})">Créer et éditer</button></div>
          <div id="queue"></div>
        </div>
        <p class="hint">Clique ou glisse sur la barre : elle est libre (les moments forts sont dans la rangée du dessus) · Maj en glissant = précis ÷10 · molette = zoom · Maj+molette = défiler · « Vue précise » = loupe à l'image près · glisse les poignées bleues · ${HELP()}</p>
      </section>
      <div class="spl x" id="evspl" role="separator" aria-orientation="vertical" tabindex="0" title="Glisse (ou flèches) pour redimensionner · double-clic : taille par défaut"></div>
      <aside class="evs" id="evs"></aside>
    </div>`;
  {
    const sp = $("#evspl"), [lo, hi] = SIZE_BOUNDS.evw, cw = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--evw")) || 290;
    const set = (w: number) => { const n = Math.min(hi, Math.max(lo, w)); document.documentElement.style.setProperty("--evw", `${Math.round(n)}px`); setSize("evw", n); };
    let x0 = 0, w0 = 0, down = false; const dir = () => (document.body.classList.contains("evs-left") ? 1 : -1);
    sp.onpointerdown = e => { down = true; x0 = e.clientX; w0 = cw(); sp.setPointerCapture(e.pointerId); sp.classList.add("on"); };
    sp.onpointermove = e => { if (down) set(w0 + dir() * (e.clientX - x0)); };
    sp.onpointerup = sp.onpointercancel = () => { down = false; sp.classList.remove("on"); };
    sp.ondblclick = () => { prefs.sizes.evw = 0; document.documentElement.style.setProperty("--evw", "290px"); void savePrefs(); };
    sp.onkeydown = e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); set(cw() + dir() * (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 64 : 16)); } };
  }
  $("#pnl").onclick = e => contextMenu(e as MouseEvent, PANELS.map(([k, l]) => ({ label: (prefs.panels[k] ? "✓ " : "   ") + l, run: async () => { prefs.panels[k] = !prefs.panels[k]; await savePrefs(); } })));
  fixImgs(pg);
  {
    const h1 = pg.querySelector<HTMLElement>(".head h1");
    if (h1) h1.ondblclick = () => inlineRename(h1, gname(g), async v => {
      try { await invoke("rename_game", { id: g.id, title: v }); g.title = v || null; toast(v ? "Partie renommée" : "Nom d'origine rétabli"); return gname(g); }
      catch (e) { toast("Renommage impossible : " + String(e)); throw e; }
    }, { max: 80 });
  }
  $("#back").onclick = () => go("games");
  const paintFav = () => {
    const b = $("#rfav"), on = !!g.favorite;
    b.textContent = on ? "★ Favori" : "☆ Favori"; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
    b.title = on ? "Retirer des favoris" : "Mettre en favori : cette partie ne sera jamais supprimée automatiquement";
  };
  $("#rfav").onclick = async () => { await toggleFav(g); paintFav(); };
  paintFav();

  v = $<HTMLVideoElement>("#v");
  const pc = $("#pc"), tl = $("#tl"), vol = $<HTMLInputElement>("#vol"), spd = $<HTMLSelectElement>("#spd");

  /* lecture + apercu de la selection */
  const spin = () => !v.paused || !!shut?.rate;   // lecture, ou navette (en arriere, la video est en pause)
  const icon = () => { $("#play").innerHTML = spin() ? I.pause : I.play; $("#bigplay").innerHTML = I.play; $("#bigplay").classList.toggle("show", !spin() && $("#verr").hidden); };
  const setLoad = (on: boolean) => { $("#vload").hidden = !on; };
  const showErr = (msg: string) => { $("#verrt").textContent = msg; $("#verr").hidden = false; setLoad(false); icon(); };
  const el = v, here = () => v === el && cur === g, fix = $<HTMLButtonElement>("#vfix"), retry = $<HTMLButtonElement>("#vretry");
  let resumeAt = 0, fails = 0;   // position a retrouver apres un echec ; numero de l'echec affiche
  const load = () => { $("#verr").hidden = true; setLoad(true); v.src = videoUrl(g.video); if (resumeAt) v.currentTime = resumeAt; };
  const repair = async () => {
    if (!fixing.has(g.video)) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});   // la confirmation serait cachee derriere la video
      if (!(await askRepair()) || !here()) return;
    }
    fix.hidden = false; fix.disabled = retry.disabled = true; showErr(FIXING);
    v.removeAttribute("src"); v.load();   // libere le fichier : sous Windows, ouvert, il ne peut pas etre remplace
    try { g.video = await repairVideo(g.video); if (here()) load(); }
    catch (e) { if (here()) showErr(fixFailed(e)); }
    fix.disabled = retry.disabled = false;
  };
  v.onwaiting = v.onloadstart = () => { if ($("#verr").hidden && (!v.paused || v.readyState < 2)) setLoad(true); };
  v.oncanplay = v.onplaying = () => {
    if (!v.videoWidth) { v.pause(); if ($("#verr").hidden) fail(); return; }   // format d'image inconnu (HEVC...) mais son lisible : aucune erreur n'est signalee, l'ecran resterait noir
    resumeAt = 0; setLoad(false); $("#verr").hidden = true; icon();
  };
  const fail = () => {
    const n = ++fails; resumeAt = v.currentTime || resumeAt; fix.hidden = true; $("#verrd").textContent = "";
    showErr(v.error?.code === 4 ? "Fichier vidéo introuvable ou format non pris en charge." : v.error?.code === 3 ? "La vidéo est corrompue ou incomplète." : v.error ? "Erreur de lecture de la vidéo." : "L'image de cette vidéo ne peut pas être affichée.");
    void whyFailed(g.video, v).then(w => { if (here() && n === fails && w !== null) { $("#verrd").textContent = `Fichier : ${w}`; fix.hidden = false; } });
  };
  v.onerror = fail; retry.onclick = load; fix.onclick = () => void repair();
  if (fixing.has(g.video)) void repair(); else load();
  let raf = 0;
  const loop = () => {
    ui(); follow();
    if (previewing && tOut !== null && v.currentTime >= tOut) {
      if (loopPrev) v.currentTime = tIn ?? 0; else { previewing = false; v.pause(); }
    }
    raf = v.paused ? 0 : requestAnimationFrame(loop);
  };
  v.onplay = () => { icon(); cancelAnimationFrame(raf); raf = requestAnimationFrame(loop); };
  v.onpause = () => { icon(); ui(); if (!dragging && v.paused) previewing = false; };   // deja relancee (navette arretee par l'apercu) : l'apercu continue
  v.onseeked = v.onloadedmetadata = v.ontimeupdate = () => { if (!dragging) { ui(); if (shut?.rate) follow(); } };
  shut?.dispose();
  shut = videoShuttle(v, () => v.duration || dur(), () => Number(spd.value) || 1, r => {
    const el = $("#shut"); el.hidden = !r || (r === 1 && spd.value === "1"); el.textContent = r ? shutText(r) : ""; icon();
  });
  icon();
  $("#play").onclick = togglePlay; $("#bigplay").onclick = togglePlay; v.onclick = togglePlay;
  $("#b5").onclick = () => skip(-5); $("#f5").onclick = () => skip(5); v.ondblclick = toggleFs; $("#fs").onclick = toggleFs;
  $("#bk").onclick = () => step(-1); $("#fw").onclick = () => step(1);

  /* volume (memorise) et vitesse */
  vol.oninput = () => { volume = Number(vol.value); muted = false; save(); applyVolume(); };
  vol.onchange = () => vol.blur();
  $("#mute").onclick = toggleMute; applyVolume();
  spd.onchange = () => { setSpeed(Number(spd.value)); spd.blur(); };

  /* timeline : glisse libre (aucun repere ne bloque la barre), poignees debut / fin, zoom et defilement, vue de precision */
  const geom = (el: HTMLElement) => {   // position et largeur utiles de la voie, en pixels ecran (robuste au zoom d'interface)
    const r = el.getBoundingClientRect(), k = el.offsetWidth > 0 ? r.width / el.offsetWidth : 1;
    return { left: r.left + el.clientLeft * k, width: Math.max(1, el.clientWidth * k) };
  };
  const mainLane: Lane = { el: tl, hov: $("#hov"), view: () => vw, pan: dt => { vw = panView(vw, dt, dur()); redraw(); }, loupe: false };
  const loupeLane: Lane = { el: $("#lpl"), hov: $("#lhov"), view: () => lv, pan: dt => { lv = panView(lv, dt, dur()); schedLoupe(); }, loupe: true };
  const tAtXIn = (ln: Lane, x: number) => { const g = geom(ln.el); return timeAt(ln.view(), (x - g.left) / g.width); };
  const targets = (skip?: "in" | "out") => [...visible().map(e => e.video_time), ...(skip !== "in" && tIn !== null ? [tIn] : []), ...(skip !== "out" && tOut !== null ? [tOut] : []), ...(dragMode === "scrub" ? [] : [v.currentTime])];
  /** Un mouvement de souris pendant la glisse : temps vise (precis si Maj, aimante si l'aimant est actif), puis debut / fin / deplacement / lecture. */
  const mv = (e: PointerEvent) => {
    const ln = dragLane; if (!ln) return;
    const g = geom(ln.el), view = ln.view(), fine = e.shiftKey;
    if (fine !== fineOn) { fineOn = fine; anchor = { x: lastX, t: lastT }; }   // on (de)passe en mode precis : la glisse repart d'ou en est le curseur, ce mouvement compte deja a la nouvelle vitesse
    lastT = scrubTime(view, g.width, anchor, e.clientX, fine, dur()); lastX = e.clientX;
    let t = lastT;
    if (dragMode === "in" || dragMode === "out") t -= mvOff;   // la poignee garde son decalage sous le curseur : elle ne saute pas (jusqu'a 6 px d'erreur avant)
    if (!fine && dragMode !== "move" && magnet !== e.altKey) t = clamp(snapTo(t, targets(dragMode === "in" ? "in" : dragMode === "out" ? "out" : undefined), snapThreshold(view, g.width)), 0, dur());
    let st = t;
    if (dragMode === "in") { tIn = clamp(t, 0, (tOut ?? dur()) - 0.05); st = tIn; drawTrim(); }
    else if (dragMode === "out") { tOut = clamp(t, (tIn ?? 0) + 0.05, dur()); st = Math.max(0, tOut - 1 / FPS); drawTrim(); }
    else if (dragMode === "move") { const a = clamp(t - mvOff, 0, Math.max(0, dur() - mvLen)); tIn = a; tOut = a + mvLen; st = a; drawTrim(); }
    pend = st; ui(st); requestAnimationFrame(pump);
    hoverAt(ln, e, st);
  };
  /** Bulle de temps au-dessus du curseur (avec le moment fort proche, s'il y en a un). */
  const hoverAt = (ln: Lane, e: PointerEvent, t?: number) => {
    const g = geom(ln.el), view = ln.view(), at = t ?? tAtXIn(ln, e.clientX), near = visible().find(x => Math.abs(fracOf(view, x.video_time) - fracOf(view, at)) * g.width < 6);
    ln.hov.hidden = false; ln.hov.style.left = `${clamp(e.clientX - g.left, 28, g.width - 28)}px`;
    ln.hov.textContent = `${fmtp(at)}${e.shiftKey ? " · précis ÷10" : ""}${near ? " · " + label(cur!, near).title : ""}`;
  };
  /** Defilement automatique quand on glisse contre le bord d'une barre zoomee. */
  const panTick = (now: number) => {
    const ln = dragLane;
    if (!dragging || !ln || !lastPE) { panRaf = 0; return; }
    const g = geom(ln.el), view = ln.view(), dt = Math.min(0.05, (now - panAt) / 1000), x = lastPE.clientX, edge = 32; panAt = now;
    const k = x < g.left + edge ? -(1 - (x - g.left) / edge) : x > g.left + g.width - edge ? 1 - (g.left + g.width - x) / edge : 0;
    if (k && viewLen(view) < dur() - 0.01) {
      const before = ln.view().a; ln.pan(clamp(k, -1.6, 1.6) * viewLen(view) * 0.5 * dt);
      const moved = ln.view().a - before; if (moved) { anchor = { x: anchor.x, t: anchor.t + moved }; mv(lastPE); }
    }
    panRaf = requestAnimationFrame(panTick);
  };
  const bind = (ln: Lane) => {
    const el = ln.el;
    el.onpointerdown = e => {
      if (e.button !== 0) return;
      const tg = e.target as HTMLElement;
      dragging = true; previewing = false; stopShut(); dragLane = ln; lastPE = e;
      dragMode = tg.classList.contains("th") ? (tg.classList.contains("l") ? "in" : "out") : tg.classList.contains("tmv") && tIn !== null && tOut !== null ? "move" : "scrub";
      const t0 = tAtXIn(ln, e.clientX);
      if (dragMode === "move") { mvOff = t0 - tIn!; mvLen = tOut! - tIn!; } else if (dragMode === "in") mvOff = t0 - (tIn ?? 0); else if (dragMode === "out") mvOff = t0 - (tOut ?? dur());
      fineOn = e.shiftKey && dragMode === "scrub";   // Maj au clic : on part du curseur actuel et on avance tout doucement
      anchor = fineOn ? { x: e.clientX, t: v.currentTime } : { x: e.clientX, t: t0 }; lastT = anchor.t; lastX = e.clientX;
      el.setPointerCapture(e.pointerId); el.classList.add("drag"); mv(e);
      if (!panRaf) { panAt = performance.now(); panRaf = requestAnimationFrame(panTick); }
    };
    el.onpointermove = e => { if (dragging && dragLane === ln) { lastPE = e; mv(e); } else hoverAt(ln, e); };
    el.onpointerleave = () => { if (!(dragging && dragLane === ln)) ln.hov.hidden = true; };
    el.onpointerup = el.onpointercancel = () => {
      if (dragLane !== ln) return;
      dragging = false; dragMode = ""; dragLane = null; el.classList.remove("drag"); ln.hov.hidden = true; ui(pend ?? v.currentTime); schedLoupe();
    };
  };
  bind(mainLane); bind(loupeLane);
  const wheelNav = (e: WheelEvent) => { e.preventDefault(); const d = e.deltaX || e.deltaY; vw = panView(vw, (d / 600) * viewLen(vw), dur()); redraw(); };
  tl.onwheel = e => { if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) wheelNav(e); else { e.preventDefault(); zoomBy(e.deltaY < 0 ? 0.8 : 1.25, tAtXIn(mainLane, e.clientX)); } };
  const setLoupe = (n: number) => { loupeLen = n; lsSet("lpw", String(n)); $<HTMLSelectElement>("#lpw").value = String(n); lv = centerView(v.currentTime, n, dur()); schedLoupe(); };
  loupeLane.el.onwheel = e => { e.preventDefault(); const i = LP_SIZES.indexOf(loupeLen); setLoupe(LP_SIZES[clamp(i + (e.deltaY < 0 ? -1 : 1), 0, LP_SIZES.length - 1)]); };
  $<HTMLSelectElement>("#lpw").onchange = e => { setLoupe(Number((e.target as HTMLSelectElement).value)); (e.target as HTMLElement).blur(); };
  $("#zin").onclick = () => zoomBy(0.6, v.currentTime); $("#zout").onclick = () => zoomBy(1.6, v.currentTime);
  $("#zall").onclick = () => { vw = { a: 0, b: dur() }; redraw(); }; $("#zsel").onclick = zoomSel;
  /* petite barre de defilement quand la timeline est zoomee */
  {
    const zov = $("#zov"); let zd = false, zoff = 0;
    const at = (x: number) => { const g = geom(zov); return clamp((x - g.left) / g.width, 0, 1) * dur(); };
    const to = (c: number) => { const l = viewLen(vw); vw = panView({ a: c - l / 2, b: c + l / 2 }, 0, dur()); redraw(); };
    zov.onpointerdown = e => { zd = true; zov.setPointerCapture(e.pointerId); const t = at(e.clientX); zoff = t >= vw.a && t <= vw.b ? t - (vw.a + vw.b) / 2 : 0; to(t - zoff); };
    zov.onpointermove = e => { if (zd) to(at(e.clientX) - zoff); };
    zov.onpointerup = zov.onpointercancel = () => { zd = false; };
  }
  /* vue de precision et aimant */
  const showLoupe = (on: boolean) => {
    loupeOn = on; lsSet("loupe", on ? "1" : "0"); $("#lp").hidden = !on; $("#lpon").classList.toggle("on", on);
    if (on) { lv = centerView(v.currentTime, loupeLen, dur()); uiL = ""; ui(); schedLoupe(); }
  };
  $("#lpon").onclick = () => showLoupe(!loupeOn); $("#lpx").onclick = () => showLoupe(false);
  $("#mag").onclick = () => setMagnet(!magnet);
  { const ro = new ResizeObserver(() => { if (cur) { redraw(); schedLoupe(); } }); ro.observe(tl); ro.observe(loupeLane.el); }   // fenetre, plein ecran ou panneau redimensionne : regle et reperes regroupes suivent la largeur

  /* plein ecran : controles masques apres 2,5 s d'inactivite */
  let idle = 0;
  pc.onmousemove = () => { pc.classList.remove("idle"); clearTimeout(idle); idle = window.setTimeout(() => pc.classList.add("idle"), 2500); };
  pc.onfullscreenchange = () => pc.classList.toggle("fs", document.fullscreenElement === pc);

  /* decoupage : points d'entree / sortie, ajustement fin, apercu, mode d'export */
  document.querySelectorAll<HTMLElement>(".chip").forEach(b => (b.onclick = () => {
    const c = b.dataset.c!;
    shown.has(c) ? shown.delete(c) : shown.add(c);
    b.classList.toggle("on", shown.has(c));
    drawMarks(); drawEvents();
  }));
  document.querySelectorAll<HTMLElement>("[data-n]").forEach(b => (b.onclick = () => {
    const [w, d] = b.dataset.n!.split(":");
    nudge(w as "in" | "out", d === "f" ? 1 / FPS : d === "-f" ? -1 / FPS : Number(d));
  }));
  $("#setin").onclick = setIn; $("#setout").onclick = setOut;
  $("#ci").onclick = setIn; $("#co").onclick = setOut; $("#cprev").onclick = startPreview; $("#cexp").onclick = () => void doExport();
  $("#goin").onclick = () => { if (tIn !== null) { stopShut(); v.pause(); v.currentTime = tIn; } };
  $("#goout").onclick = () => { if (tOut !== null) { stopShut(); v.pause(); v.currentTime = Math.max(0, tOut - 1 / FPS); } };
  $("#prev").onclick = startPreview;
  const lc = $<HTMLInputElement>("#loopc"); lc.checked = loopPrev;
  lc.onchange = () => { loopPrev = lc.checked; localStorage.setItem("loop", loopPrev ? "1" : "0"); };
  const pm = () => document.querySelectorAll<HTMLElement>("[data-pm]").forEach(b => b.classList.toggle("on", (b.dataset.pm === "1") === precise));
  document.querySelectorAll<HTMLElement>("[data-pm]").forEach(b => (b.onclick = () => { precise = b.dataset.pm === "1"; localStorage.setItem("precise", precise ? "1" : "0"); pm(); }));
  pm();
  $("#export").onclick = () => void doExport();
  $("#expedit").onclick = () => void doExport(tIn, tOut, true);
  $("#qadd").onclick = addQueue;
  document.querySelectorAll<HTMLElement>("[data-len]").forEach(b => b.onclick = () => { const L = Number(b.dataset.len), c = v.currentTime; const a = clamp(c - L / 2, 0, Math.max(0, dur() - L)); tIn = a; tOut = Math.min(dur(), a + L); drawTrim(); });
  const hop = (d: 1 | -1) => { const e2 = visible(), t = v.currentTime, n = d > 0 ? e2.find(x => x.video_time > t + 0.5) : [...e2].reverse().find(x => x.video_time < t - 0.5); if (n) selectAround(n.video_time, n); else toast("Aucun autre moment avec ces filtres"); };
  $("#evp").onclick = () => hop(-1); $("#evn").onclick = () => hop(1);
  (["in", "out"] as const).forEach(w => {
    const f = $<HTMLInputElement>("#t" + w);
    f.onkeydown = e => { e.stopPropagation(); if (e.key === "Enter") f.blur(); else if (e.key === "Escape") { f.value = ""; f.blur(); } };
    f.onchange = () => { const t = parseT(f.value); if (t === null) { toast("Heure illisible : essaie 1:23.5"); drawTrim(); return; }
      stopShut(); v.pause(); previewing = false; if (w === "in") { tIn = clamp(t, 0, (tOut ?? dur()) - 0.05); v.currentTime = tIn; } else { tOut = clamp(t, (tIn ?? 0) + 0.05, dur()); v.currentTime = Math.max(0, tOut - 1 / FPS); } drawTrim(); };
    f.onblur = () => drawTrim();
  });
  drawQueue();
  $("#vert").onclick = async () => {
    const at = tIn ?? Math.max(0, v.currentTime - 8), eg = await fullGame(g);
    if (cur !== g) return;   // page quittee pendant la lecture du fichier
    leaveReplay();
    openEditor(eg, { toast, back: () => openGame(g), changed: () => { refresh(); } }, at);
  };
  drawMarks(); drawEvents(); drawTrim(); drawRuler(); drawZov(); registerReplay();
}

function pump() {
  if (pend !== null && !v.seeking) { v.currentTime = pend; pend = null; }
  if (dragging || pend !== null) requestAnimationFrame(pump);
}
const save = () => { localStorage.setItem("vol", String(volume)); localStorage.setItem("muted", muted ? "1" : "0"); };
function applyVolume() {
  v.volume = volume; v.muted = muted || volume === 0;
  const s = document.querySelector<HTMLInputElement>("#vol"), m = document.querySelector<HTMLElement>("#mute");
  if (s) s.value = String(muted ? 0 : volume);
  if (m) m.innerHTML = v.muted ? I.mute : I.vol;
}
/** Saut en secondes, borne a la video. */
function skip(d: number) { stopShut(); v.currentTime = clamp(v.currentTime + d, 0, dur()); }
function togglePlay() { if (shut?.rate) shut.stop(); else if (v.paused) playNow(); else v.pause(); }
function toggleMute() { muted = !muted; save(); applyVolume(); }
function toggleFs() { const pc = $("#pc"); document.fullscreenElement ? document.exitFullscreen() : pc.requestFullscreen(); }
function step(n: number) { stopShut(); v.pause(); v.currentTime = clamp(v.currentTime + n / FPS, 0, dur()); }
function seekBy(d: number) { stopShut(); v.currentTime = clamp(v.currentTime + d, 0, dur()); }
function jump(dir: 1 | -1) {
  const evs = visible(), t = v.currentTime;
  const e = dir === 1 ? evs.find(x => x.video_time - 3 > t + 0.5) : [...evs].reverse().find(x => x.video_time - 3 < t - 1.5);
  if (e) { stopShut(); v.currentTime = Math.max(0, e.video_time - 3); }
}

/* zoom de la timeline */
function zoomBy(f: number, pivot: number) { vw = zoomView(vw, f, pivot, dur()); redraw(); }
function zoomSel() {
  if (tIn === null || tOut === null) return toast("Place d'abord un début et une fin.");
  vw = fitView(tIn, tOut, dur(), 1); redraw();
}
function follow() {
  const back = !!shut && shut.rate < 0;
  if ((v.paused && !back) || vw.b - vw.a >= dur() - 0.01) return;
  const t = v.currentTime, l = viewLen(vw), a = t - l * (back ? 0.85 : 0.15);   // en arriere, la place libre est laissee a gauche
  if (t < vw.a || t > vw.b) { vw = panView({ a, b: a + l }, 0, dur()); redraw(); }
}

/* points d'entree / sortie */
function setIn() { tIn = v.currentTime; if (tOut !== null && tOut <= tIn) tOut = null; drawTrim(); }
function setOut() { tOut = v.currentTime; if (tIn !== null && tIn >= tOut) tIn = null; drawTrim(); }
function nudge(w: "in" | "out", d: number) {
  stopShut(); v.pause(); previewing = false;
  if (w === "in") { tIn = clamp((tIn ?? v.currentTime) + d, 0, (tOut ?? dur()) - 0.05); v.currentTime = tIn; }
  else { tOut = clamp((tOut ?? v.currentTime) + d, (tIn ?? 0) + 0.05, dur()); v.currentTime = Math.max(0, tOut - 1 / FPS); }
  drawTrim();
}
function setMagnet(on: boolean) { magnet = on; lsSet("mag", on ? "1" : "0"); document.querySelector("#mag")?.classList.toggle("on", on); toast(on ? "Aimant activé : le curseur se cale sur les moments forts et les points début / fin" : "Aimant coupé : la barre est entièrement libre"); }
function clearSel() { tIn = tOut = null; previewing = false; drawTrim(); }
function togglePrecise() { document.querySelector<HTMLElement>(`[data-pm="${precise ? 0 : 1}"]`)?.click(); }
/* ---- file de clips : plusieurs plages creees en une seule fois (tache de fond) ---- */
const BATCH = "batch", CLIP = "clip";
function addQueue() {
  if (tIn === null || tOut === null || tOut <= tIn) return toast(`${placeBoth("Place")} avant d'ajouter à la file.`);
  if (queue.length >= 40) return toast("File pleine (40 clips maximum)");
  if (queue.some(q => Math.abs(q.a - tIn!) < 0.05 && Math.abs(q.b - tOut!) < 0.05)) return toast("Cette plage est déjà dans la file");
  queue.push({ a: tIn, b: tOut, name: autoName(tIn, tOut) }); queue.sort((x, y) => x.a - y.a); drawQueue(); toast(`Ajouté à la file (${queue.length})`);
}
/** « Tout → file » : tous les moments visibles (marge du mode courant, plages fusionnees) pour les relire / corriger avant de creer. */
function queueAll(evs: Ev[]) {
  const room = 40 - queue.length; if (room <= 0) return toast("File pleine (40 clips maximum)", undefined, "warn");
  const fresh = planFor(evs).filter(p => !queue.some(q => Math.abs(q.a - p.a) < 0.05 && Math.abs(q.b - p.b) < 0.05)).slice(0, room);
  if (!fresh.length) return toast("Ces plages sont déjà dans la file");
  queue.push(...fresh); queue.sort((x, y) => x.a - y.a); drawQueue();
  toast(`${fresh.length} plage${fresh.length > 1 ? "s" : ""} ajoutée${fresh.length > 1 ? "s" : ""} à la file (${queue.length})`);
}
const cancelClips = () => { void invoke("clip_cancel").catch(() => {}); notify("Annulation en cours…", { level: "info" }); };
let batchOk = 0, lastClip: { path: string; name: string } | null = null;
const baseName = (p: string) => stem(p.split(/[\\/]/).pop() ?? p);
/** Lance la creation de plusieurs clips (tache de fond Rust) ; la progression et l'annulation vivent dans « Activite ». */
async function runBatch(items: QItem[], note = ""): Promise<boolean> {
  if (!cur || !items.length) return false;
  if (jobRunning(BATCH)) { toast("Une création de clips est déjà en cours.", [{ label: "Annuler", run: cancelClips }], "warn"); return false; }
  if (items.length > 40) { toast("Trop de clips d'un coup (40 maximum) : réduis les filtres ou crée-les en deux fois.", undefined, "err"); return false; }
  batchOk = 0; jobStart(BATCH, `Création de ${items.length} clip${items.length > 1 ? "s" : ""}`, cancelClips); jobUpdate(BATCH, { pct: 0, text: `0 / ${items.length} terminé` });
  try {
    const n = await invoke<number>("export_clips", { video: cur.video, ranges: items.map(q => ({ start: q.a, end: q.b, name: q.name })), pre: 0, post: 0, dur: dur(), precise, merge: false });
    jobUpdate(BATCH, { label: `Création de ${n} clip${n > 1 ? "s" : ""}` });
    toast(`${n} clip${n > 1 ? "s" : ""} en cours de création (tâche de fond)${note}…`);
    return true;
  } catch (e) { jobEnd(BATCH); toast("Échec : " + String(e), undefined, "err"); return false; }
}
async function clipAll(evs: Ev[]) {
  if (!cur || !evs.length) return;
  const plan = planFor(evs);
  await runBatch(plan, plan.length < evs.length ? ` · ${evs.length} moments, ${evs.length - plan.length} fusionné${evs.length - plan.length > 1 ? "s" : ""}` : "");
}
function drawQueue() {
  const el = document.querySelector<HTMLElement>("#queue"); if (!el) return;
  if (!queue.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="qbox"><div class="qh"><b>File : ${queue.length} clip${queue.length > 1 ? "s" : ""}</b><span class="sp"></span><button class="btn s" id="qclr">Vider</button><button class="btn pri s" id="qgo">Créer ${queue.length} clip${queue.length > 1 ? "s" : ""}</button></div>
    ${queue.map((q, i) => `<div class="qi"><button class="go" data-q="${i}" title="Charger cette plage">${fmt(q.a)} → ${fmt(q.b)} <small>${(q.b - q.a).toFixed(1)} s</small>${q.name ? `<span class="qn">${esc(q.name)}</span>` : ""}</button>
      <span class="qa"><button class="ib" data-qr="${i}" aria-label="Remplacer par la sélection" title="Remplacer cette plage par la sélection actuelle (début / fin)">⟲</button><button class="ib" data-qd="${i}" aria-label="Retirer de la file" title="Retirer">✕</button></span></div>`).join("")}</div>`;
  el.querySelectorAll<HTMLElement>("[data-q]").forEach(b => b.onclick = () => { const q = queue[+b.dataset.q!]; tIn = q.a; tOut = q.b; stopShut(); v.pause(); v.currentTime = q.a; drawTrim(); });
  el.querySelectorAll<HTMLElement>("[data-qd]").forEach(b => b.onclick = () => { queue.splice(+b.dataset.qd!, 1); drawQueue(); });
  el.querySelectorAll<HTMLElement>("[data-qr]").forEach(b => b.onclick = () => {
    if (tIn === null || tOut === null || tOut <= tIn) return toast(`${placeBoth("Place")} : la plage choisie sera remplacée par cette sélection.`);
    queue[+b.dataset.qr!] = { a: tIn, b: tOut, name: autoName(tIn, tOut) }; queue.sort((x, y) => x.a - y.a); drawQueue();
  });
  el.querySelector<HTMLElement>("#qclr")!.onclick = () => { queue = []; drawQueue(); };
  el.querySelector<HTMLElement>("#qgo")!.onclick = async () => { if (await runBatch(queue)) { queue = []; drawQueue(); } };
}
function startPreview() {
  if (tIn === null || tOut === null) return toast(`${placeBoth("Place")} pour lancer l'aperçu.`);
  if (shut?.rate) shut.stop(); else stopShut();
  previewing = true; v.currentTime = tIn; playNow();
}
/* ---- Marges des clips : saisie manuelle (historique), presets fixes ou marge adaptee au type de moment ---- */
const rollInit = (k: string, d: number) => { try { const s = localStorage.getItem("roll:" + k), n = s === null ? NaN : Number(s); return Number.isFinite(n) ? clamp(n, 0, MAX_ROLL) : d; } catch { return d; } };
/** Pre / post-roll saisis a la main (s), memorises (0 est une valeur valide). */
const roll: Roll = { pre: rollInit("pre", 8), post: rollInit("post", 4) };
const rollSet = (k: "pre" | "post", n: number) => { roll[k] = clamp(Number.isFinite(n) ? n : roll[k], 0, MAX_ROLL); try { localStorage.setItem("roll:" + k, String(roll[k])); } catch { /* stockage indisponible */ } };
/** Quelqu'un qui avait deja regle Avant / Apres garde « Manuel » ; sinon « Auto » (marge adaptee : un kill est plus court qu'un Baron). */
const rollMode0 = (): RollMode => {
  try { const s = localStorage.getItem("roll:mode"); if (ROLL_MODES.some(m => m[0] === s)) return s as RollMode;
    return localStorage.getItem("roll:pre") !== null || localStorage.getItem("roll:post") !== null ? "manual" : "auto"; } catch { return "auto"; }
};
let rollMode: RollMode = rollMode0();
function setRollMode(m: RollMode) {
  rollMode = m; try { localStorage.setItem("roll:mode", m); } catch { /* stockage indisponible */ }
  if (cur) drawEvents();   // le panneau est redessine : le focus quitte la liste deroulante (comme pour la vitesse), les raccourcis du lecteur restent actifs
}
const spanFor = (e: Ev, mode: RollMode = rollMode) => spanOf(e.video_time, rollFor(mode, roll, e), dur());
/** Nom propose pour [a, b] : champion, moment le plus marquant, repere de temps (« Ahri - Triple kill - 0m31 »). */
function autoName(a: number, b: number): string {
  const g = cur!, ev = bestEvent(g.events, a, b), l = ev ? label(g, ev) : null;
  return clipName(g.champion, a, b, ev && l ? { title: l.title, sub: l.sub, t: ev.video_time } : null);
}
/** Plan de creation pour des moments : plages fusionnees quand elles se touchent (meme regle que le Rust), chacune avec son nom. */
const planFor = (evs: Ev[]): QItem[] => mergeSpans(evs.map(e => { const [a, b] = spanFor(e); return { a, b, v: undefined }; })).map(x => ({ a: x.a, b: x.b, name: autoName(x.a, x.b) }));
function selectAround(t: number, ev?: Ev, mode: RollMode = rollMode) {   // bouton "Clip" d'un moment fort : selectionne, zoome, lance l'apercu
  [tIn, tOut] = spanOf(t, rollFor(mode, roll, ev), dur());
  zoomSel(); startPreview();
}

const tip = (e: Ev) => { const l = label(cur!, e); return `${l.title}${l.sub ? " · " + l.sub : ""} · ${fmt(e.video_time)}`; };

/** Rangee des moments forts (au-dessus de la barre, qui reste libre) : les reperes trop proches sont regroupes (clic = zoom dessus). */
function drawMarks() {
  const tl = document.querySelector<HTMLElement>("#tl"), el = document.querySelector<HTMLElement>("#marks"); if (!tl || !el || !cur) return;
  const evs = visible(), gs = groupMarks(evs.map(e => ({ t: e.video_time, mine: e.mine })), vw, tl.clientWidth || 800);
  el.innerHTML = gs.map(g => {
    const e0 = evs[g.idx[0]];
    if (g.n === 1) return `<button class="mk ${cat(e0.kind)}${e0.mine ? "" : " dim"}" style="left:${g.frac * 100}%" data-t="${e0.video_time}" title="${esc(tip(e0))}"></button>`;
    const first = g.idx.map(i => evs[i]).find(e => e.mine) ?? e0;
    return `<button class="mk cl ${cat(first.kind)}${g.mine ? "" : " dim"}" style="left:${g.frac * 100}%" data-a="${g.t0}" data-b="${g.t1}" title="${g.n} moments (${fmt(g.t0)} → ${fmt(g.t1)}) · clique pour zoomer dessus">${g.n}</button>`;
  }).join("");
  el.querySelectorAll<HTMLElement>(".mk").forEach(m => (m.onclick = () => {
    if (m.dataset.a && viewLen(vw) > 8.5) { vw = fitView(Number(m.dataset.a) - 3, Number(m.dataset.b) + 1, dur(), 8); redraw(); }
    else { stopShut(); v.currentTime = Math.max(0, Number(m.dataset.t ?? m.dataset.a) - 3); }
  }));
}
/** Graduations de la barre principale (temps lisible sans survoler). */
function drawRuler() {
  const el = document.querySelector<HTMLElement>("#rul"), tl = document.querySelector<HTMLElement>("#tl"); if (!el || !tl) return;
  const { step, ticks } = rulerTicks(vw, tl.clientWidth || 800);
  el.innerHTML = ticks.map(k => `<i${k.major ? ` class="M"` : ""} style="left:${fracOf(vw, k.t) * 100}%">${k.major ? `<b>${rulerLabel(k.t, step)}</b>` : ""}</i>`).join("");
}
/** Barre de defilement : visible seulement quand la timeline est zoomee. */
function drawZov() {
  const z = document.querySelector<HTMLElement>("#zov"); if (!z) return;
  const full = viewLen(vw) >= dur() - 0.01; z.hidden = full; if (full) return;
  const i = z.firstElementChild as HTMLElement; i.style.left = `${(vw.a / dur()) * 100}%`; i.style.width = `${(viewLen(vw) / dur()) * 100}%`;
}
/** Vue de precision : regle a l'image pres, moments forts, selection, autour du curseur. */
function drawLoupe() {
  const lpl = document.querySelector<HTMLElement>("#lpl"); if (!lpl || !cur || !loupeOn) return;
  const { step, ticks } = rulerTicks(lv, lpl.clientWidth || 800, 70);
  $("#lrul").innerHTML = ticks.map(k => `<i${k.major ? ` class="M"` : ""} style="left:${fracOf(lv, k.t) * 100}%">${k.major ? `<b>${rulerLabel(k.t, step)}</b>` : ""}</i>`).join("");
  $("#lmk").innerHTML = visible().filter(e => e.video_time >= lv.a && e.video_time <= lv.b).map(e => `<i class="lm ${cat(e.kind)}${e.mine ? "" : " dim"}" style="left:${fracOf(lv, e.video_time) * 100}%" title="${esc(tip(e))}"></i>`).join("");
  placeTrim($("#ltrim"), lv, lpl.clientWidth || 800);
}
/** Place la zone de selection (debut / fin) dans une barre ; les poignees s'adaptent a la largeur et disparaissent si leur bord est hors fenetre. */
function placeTrim(el: HTMLElement, view: View, w: number) {
  if (tIn === null && tOut === null) { el.style.display = "none"; return; }
  const a = fracOf(view, tIn ?? 0), b = fracOf(view, tOut ?? dur());
  if (b < 0 || a > 1) { el.style.display = "none"; return; }
  const ca = clamp(a, 0, 1), cb = clamp(b, 0, 1);
  el.style.display = "block"; el.style.left = `${ca * 100}%`; el.style.width = `${(cb - ca) * 100}%`;
  el.style.setProperty("--hw", `${clamp(((cb - ca) * w) / 3, 4, 12)}px`);
  el.classList.toggle("cut-l", a < 0); el.classList.toggle("cut-r", b > 1);
}

function drawEvents() {
  const evs = visible();
  $("#evs").innerHTML = `<h3>Moments forts (${evs.length})</h3>
    <input id="evq" class="evq" type="search" placeholder="Filtrer les moments…" value="${esc(evQ)}" aria-label="Filtrer les moments forts">
    <div class="rollbar" title="Marge ajoutée avant / après chaque moment"><label>Marge <select id="rmode" aria-label="Mode de marge">${ROLL_MODES.map(([k, l]) => `<option value="${k}"${k === rollMode ? " selected" : ""}>${l}</option>`).join("")}</select></label>
      <span class="rman" ${rollMode === "manual" ? "" : "hidden"}><label>Avant <input id="rpre" type="number" min="0" max="${MAX_ROLL}" step="1" value="${roll.pre}"> s</label>
      <label>Après <input id="rpost" type="number" min="0" max="${MAX_ROLL}" step="1" value="${roll.post}"> s</label></span>
      <button class="btn s" id="rall" ${evs.length ? "" : "disabled"} title="Crée un clip par moment (les plages qui se chevauchent sont fusionnées), en tâche de fond">Tout clipper</button>
      <button class="btn s" id="rq" ${evs.length ? "" : "disabled"} title="Ajoute tous les moments visibles à la file pour les relire et les corriger avant de créer">Tout → file</button>
      <span class="rinfo">${rollMode === "auto" ? "Marge adaptée à chaque moment (un kill est plus court qu'un Baron)." : rollMode === "manual" ? "" : `Marge fixe : ${rollFor(rollMode, roll).pre} s avant · ${rollFor(rollMode, roll).post} s après.`}</span></div>` + (evs.length ? evs.map((e, i) => {
    const l = label(cur!, e);
    return `<div class="ev ${cat(e.kind)}"><i></i>
      <button class="go" data-i="${i}"><b>${esc(l.title)}</b>${l.sub ? `<small>${esc(l.sub)}</small>` : ""}</button>
      <span class="t">${fmt(e.video_time)}</span>
      <button class="clipit" data-i="${i}" title="Sélectionne la marge avant/après et lance l'aperçu · Maj+clic : ajoute directement à la file">Clip</button>
    </div>`;
  }).join("") : `<div class="evempty">${evQ ? "Aucun moment ne correspond à « " + esc(evQ) + " »." : "Aucun moment fort avec ces filtres."}<br><small>${evQ ? "Efface la recherche ou" : "Active"} une autre catégorie (Kills, Morts, Assists, Objectifs).</small></div>`);
  const q = $<HTMLInputElement>("#evq"); q.oninput = () => { evQ = q.value.trim().toLowerCase(); const p = q.selectionStart; drawEvents(); drawMarks(); const q2 = $<HTMLInputElement>("#evq"); q2.focus(); q2.setSelectionRange(p, p); };
  $<HTMLSelectElement>("#rmode").onchange = e => setRollMode((e.target as HTMLSelectElement).value as RollMode);
  $<HTMLInputElement>("#rpre").onchange = e => rollSet("pre", Number((e.target as HTMLInputElement).value));
  $<HTMLInputElement>("#rpost").onchange = e => rollSet("post", Number((e.target as HTMLInputElement).value));
  $("#rall").onclick = () => void clipAll(evs);
  $("#rq").onclick = () => queueAll(evs);
  document.querySelectorAll<HTMLElement>(".ev .go").forEach(b => (b.onclick = () => { stopShut(); v.currentTime = Math.max(0, evs[+b.dataset.i!].video_time - 3); if (v.paused) playNow(); }));
  document.querySelectorAll<HTMLElement>(".ev .clipit").forEach(b => {
    const ev = evs[+b.dataset.i!];
    b.onclick = e => { if (e.shiftKey) { [tIn, tOut] = spanFor(ev); addQueue(); } else selectAround(ev.video_time, ev); };
    // surcharge ponctuelle : une autre marge pour CE moment, sans changer le mode global
    b.oncontextmenu = e => contextMenu(e, [
      { label: "Créer maintenant", hint: "marge actuelle", run: () => void doExport(...spanFor(ev)) },
      { label: "Créer et éditer", run: () => void doExport(...spanFor(ev), true) },
      { label: "Ajouter à la file", run: () => { [tIn, tOut] = spanFor(ev); addQueue(); } },
      { label: "", sep: true },
      ...(["short", "std", "long", "auto"] as const).map(m => ({ label: `Aperçu · marge ${ROLL_MODES.find(x => x[0] === m)![1].split(" · ")[0].toLowerCase()}`, hint: m === "auto" ? "" : `${rollFor(m, roll).pre} / ${rollFor(m, roll).post} s`, run: () => selectAround(ev.video_time, ev, m) })),
    ]);
  });
}

function drawTrim() {
  const el = $("#trim"), d = dur();
  const fi = $<HTMLInputElement>("#tin"), fo = $<HTMLInputElement>("#tout");
  if (document.activeElement !== fi) fi.value = tIn === null ? "" : fmtp(tIn);
  if (document.activeElement !== fo) fo.value = tOut === null ? "" : fmtp(tOut);
  $("#tdur").textContent = tIn !== null && tOut !== null ? `${(tOut - tIn).toFixed(2)} s` : "—";
  const cs = document.querySelector("#csel");
  if (cs) cs.textContent = tIn !== null && tOut !== null && tOut > tIn ? `${fmtp(tIn)} → ${fmtp(tOut)} · ${(tOut - tIn).toFixed(2)} s` : tIn !== null ? `Début ${fmtp(tIn)} · ${withKeys("r.out", "place la fin")}` : tOut !== null ? `Fin ${fmtp(tOut)} · ${withKeys("r.in", "place le début")}` : `Pas de sélection : ${placeBoth()}`;
  placeTrim(el, vw, $("#tl").clientWidth || 800); void d;
  schedLoupe();
}

async function doExport(a = tIn, b = tOut, edit = false) {
  if (!cur || a === null || b === null || b <= a) return toast(`${placeBoth("Place")} avant de créer le clip.`);
  if (jobRunning(CLIP)) return;   // deja en cours : un clic de plus ne relance rien
  const g = cur, name = autoName(a, b), btns = [...document.querySelectorAll<HTMLButtonElement>("#export, #expedit, #cexp")];
  btns.forEach(x => (x.disabled = true));
  jobStart(CLIP, precise ? "Clip précis en cours…" : "Clip en cours…", cancelClips);
  // un seul message a la fois : l'avertissement « partie en cours » prime sur celui du mode precis
  if (recState.recording) toast("Partie en cours d'enregistrement : créer un clip maintenant peut faire baisser tes images par seconde en jeu.", undefined, "warn");
  else if (precise) toast("Export précis en cours…");
  try {
    const path = await invoke<string>("export_clip", { video: g.video, start: a, end: b, precise, name });
    jobEnd(CLIP); lastClip = { path, name: baseName(path) };
    refresh(); // disponible tout de suite dans les onglets Clips et Editeur
    if (edit && cur === g) await editClip(lastClip);
    else toast(precise ? "Clip précis créé" : "Clip créé", [{ label: "Éditer", run: () => void editClip(lastClip!) }, { label: "Afficher", run: () => void invoke("reveal", { path }) }], "ok");
  } catch (e) { jobEnd(CLIP); const m = String(e); if (m === "Annulé") toast("Création annulée", undefined, "info"); else toast("Échec du clip : " + m, undefined, "err"); }
  btns.forEach(x => (x.disabled = false));
}
/** La liste des parties est « legere » (sans touches, vie ni objets) : le detail complet est lu au moment d'ouvrir l'editeur. */
const fullGame = async (g: Game): Promise<EdGame> => (await invoke<EdGame | null>("get_game", { id: g.id }).catch(() => null)) ?? (g as EdGame);
/** Donnees d'un clip pour l'editeur : celles de sa partie quand elles existent (video importee : aucune). */
async function clipData(c: { path: string; name: string }): Promise<EdGame> {
  const meta = await invoke<EdGame | null>("clip_meta", { path: c.path }).catch(() => null);
  return { events: [], ...(meta ?? {}), id: c.name, video: c.path, duration: 0, champion: meta?.champion ?? "", title: stem(c.name) } as EdGame;
}
/** Ouvre un clip dans l'editeur 9:16 avec les donnees de sa partie (la frise d'actions s'affiche des l'ouverture). Depuis le lecteur : « Retour » y revient. */
async function editClip(c: { path: string; name: string }) {
  const g = cur, data = await clipData(c);
  if (g) { if (cur !== g) return; leaveReplay(); }
  openEditor(data, { toast, back: g ? () => openGame(g) : () => go(page === "editor" ? "editor" : page), changed: () => { refresh(); } }, 0);
}

/* ---- Montage auto : une video -> le preset choisi -> le short exporte ---- */
/** Montage automatique : analyse en arriere-plan, puis le montage s'ouvre pret a retoucher (et s'exporte si demande).
 *  Si l'utilisateur est passe a autre chose entre-temps, rien ne s'ouvre tout seul : le montage l'attend dans la file (onglet Presets). */
async function launchAuto(name: string, load: () => Promise<EdGame>, presetId: string, exportAfter: boolean, quiet = false) {
  const p = getPreset(presetId) ?? chosenPreset(), it = addItem(name, p.name), here = visit, again = () => void launchAuto(name, load, presetId, exportAfter, quiet);
  const gone = () => queueItems().find(x => x.id === it.id)?.status !== "analyse";
  patchItem(it.id, { retry: again });
  try {
    const data = await load();
    const plan = await autoAssemble(data, presetId, autoDeps, { say: text => { if (!gone()) patchItem(it.id, { text }); }, cancelled: gone });
    if (gone()) return;
    data.video = plan.video ?? data.video;
    const openPlan = (exp: boolean) => {
      go("editor");
      openEditor(data, { toast, back: () => go("editor"), changed: () => { refresh(); } }, 0, null, { preset: plan.preset, export: exp, plan, itemId: it.id });
    };
    patchItem(it.id, { status: "pret", pct: null, ...(plan.preset.name !== p.name ? { preset: `${p.name} → ${plan.preset.name}` } : {}), text: plan.notes.join(" · "), open: () => openPlan(false), source: { game: data, plan } });
    if (quiet) return;   // lot prepare en arriere-plan : chacun attend dans la file
    if (here === visit && !isEditorOpen() && !document.querySelector("#page :is(.pedit, .pgn)")) openPlan(exportAfter);   // jamais par-dessus un preset en cours d'edition
    else notify(`Montage prêt : ${name}`, { level: "ok", acts: [{ label: "Ouvrir", run: () => openPlan(exportAfter) }] });
  } catch (e) {
    if (e instanceof Cancelled || gone()) return;
    const m = String(e).replace(/^Error: /, ""); patchItem(it.id, { status: "erreur", pct: null, text: m }); toast("Montage auto : " + m, undefined, "err");
  }
}
const autoClip = (c: { path: string; name: string }, presetId = chosenPreset().id, exp = true) => launchAuto(stem(c.name), () => clipData(c), presetId, exp);
const autoGame = (g: Game, presetId = chosenPreset().id, exp = true) => launchAuto(gname(g), () => fullGame(g), presetId, exp);
/* ---- Export groupe (batch.ts, batchui.ts) ---- */
let batchPage: Page = "editor";
const batchHost: BatchHost = {
  enter: () => { if (isEditorOpen() || preparing) return false; preparing = true; batchPage = page; if (cur) leaveReplay(); visit++; return true; },   // visit : un montage pret ne s'ouvre pas pendant ce temps
  leave: () => { preparing = false; go(batchPage); },
  play: path => presetsHost.play(path), reveal: path => presetsHost.reveal(path), changed: () => void refresh(),
  picks: async () => {
    const [srcs, saved] = await Promise.all([presetsHost.sources(), invoke<{ video: string; id: string; name: string; kind: string; at: number }[]>("snap_all").catch(() => null)]), out: Pick[] = [];
    for (const i of queueItems()) if (i.source && ["pret", "annule", "erreur"].includes(i.status)) {
      const { game, plan } = i.source as MontageSource & { game: EdGame; plan: MontagePlan };
      out.push({ key: "q:" + i.id, group: "pret", label: i.label, sub: `${i.preset} · ${plan.state.segs.length} séquence${plural(plan.state.segs.length)}`,
        entry: () => ({ key: "q:" + i.id, label: i.label, preset: i.preset, name: `${i.label} - ${i.preset}`, itemId: i.id, prepare: o => prepareExport({ game, plan, ...o }) }) });
    }
    for (const x of saved ?? []) {
      const same = (p: string) => p.toLowerCase() === x.video.toLowerCase(), g = games.find(y => same(y.video)), c = clips.find(y => same(y.path)), name = g ? gname(g) : c ? stem(c.name) : ""; if (!name) continue;
      const auto = x.kind === "auto" ? "Dernière sauvegarde auto" : x.name;
      out.push({ key: `s:${x.video}|${x.id}`, group: "version", label: name, sub: `${auto} · ${new Date(x.at).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}`,
        entry: () => ({ key: `s:${x.video}|${x.id}`, label: name, preset: auto, name: `${name} - ${x.kind === "auto" ? "montage" : x.name}`,
          prepare: async o => prepareExport({ game: g ? await fullGame(g) : await clipData(c!), json: await invoke<string>("snap_load", { video: x.video, id: x.id }), ...o }) }) });
    }
    for (const x of srcs) out.push({ key: x.key, group: "video", label: x.label, sub: x.sub, needsPreset: true, entry: id => {
      const p = getPreset(id) ?? chosenPreset(), k = x.key.slice(2);
      return { key: `${x.key}|${p.id}`, label: x.label, preset: p.name, name: `${x.label} - ${p.name}`, prepare: async o => {
        const c = clips.find(y => y.path === k), g = games.find(y => y.id === k); if (!c && !g) throw new Error("Cette vidéo n'existe plus");
        const game = c ? await clipData(c) : await fullGame(g!), plan = await autoAssemble(game, p.id, autoDeps, o); o.keep({ game, plan });
        return prepareExport({ game: { ...game, video: plan.video ?? game.video }, plan, ...o });
      } };
    } });
    return out;
  },
};
/** Ce que l'onglet Presets demande a l'application. */
const presetsHost: PresetsHost = {
  toast: (m, l) => toast(m, undefined, l), pickMusic: () => pickMusicFile(m => toast(m)),
  sources: async () => {
    [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
    const at = (x: { t: number; s: Source }) => x.t;
    return [...clips.filter(c => !c.short).map(c => ({ t: c.created, s: { key: "c:" + c.path, label: stem(c.name), sub: `Clip · ${when(c.created)}`, kind: "clip" } as Source })),
      ...games.filter(g => g.size !== 0).map(g => ({ t: g.started_at, s: { key: "g:" + g.id, label: gname(g), sub: `Partie · ${when(g.started_at)}`, kind: "game" } as Source }))].sort((a, b) => at(b) - at(a)).map(x => x.s);
  },
  pickFile: async () => { const p = await open({ multiple: false, filters: [{ name: "Vidéos", extensions: VIDEO_EXT }] }); return typeof p === "string" ? { key: "f:" + p, label: stem(fileName(p)), sub: "Fichier du PC", kind: "file" } : null; },
  launch: (s, id, exp) => {
    const k = s.key.slice(2), c = clips.find(x => x.path === k), g = games.find(x => x.id === k);
    if (s.kind === "clip" && c) void autoClip(c, id, exp); else if (s.kind === "game" && g) void autoGame(g, id, exp);
    else if (s.kind === "file") void montageFromFiles([k], id, exp); else toast("Cette vidéo n'existe plus.", undefined, "warn");
  },
  batch: ready => { if (ready) void exportReady(batchHost); else openBatch(batchHost); },
  play: path => playClip({ path, name: fileName(path), created: 0, size: 0, short: true }, false, queueItems().find(x => x.path === path)?.open),
  reveal: path => void invoke("reveal", { path }),
  moments: async s => {
    const k = s.key.slice(2), c = clips.find(x => x.path === k), g = games.find(x => x.id === k), ev = c ? (await clipData(c)).events : g ? (await fullGame(g)).events : [];
    if (!ev.length) return null;
    const n: Partial<Record<Target, number>> = {}; for (const e of ev) { const t = e.mine ? targetOf(e.kind) : null; if (t) n[t] = (n[t] ?? 0) + 1; }
    return n;
  },
};
/** Ce que la page « Enregistrer » demande a l'application. */
const recordHost: RecordHost = {
  toast: (t, l) => toast(t, undefined, l), reveal: path => void invoke("reveal", { path }).catch(e => toast(String(e), undefined, "err")),
  play: (path, name) => playClip({ path, name, created: 0, size: 0, short: true }),
  openGame: id => void withGame(id, g => openGame(g)),
  editGame: id => void withGame(id, async g => openEditor(await fullGame(g), { toast, back: () => go("record"), changed: () => { refresh(); } }, 0)),
};
async function withGame(id: string, f: (g: Game) => unknown) { await refresh(); const g = games.find(x => x.id === id); if (g) await f(g); else toast("Cette partie n'existe plus", undefined, "warn"); }
/* Enregistrement manuel : visible partout dans le menu, et sons de l'application coupes si le son du PC est capture. */
/* Mode « Moments seulement » : etat en direct, clips en attente de decision, montages a preparer. */
let hl: HlState = HL_IDLE;
async function paintHighlights() { const box = document.getElementById("hlp"); if (box) await drawPending(box, hl, hlHost); }
const hlHost: HlHost = {
  toast: (t, l) => toast(t, undefined, l), changed: () => void refresh(),
  play: (path, name) => playClip({ path, name, created: 0, size: 0, short: true }),
  save: async h => { const old = settings.highlight; settings.highlight = h; try { await invoke("set_settings", { settings }); paintRec(); return true; } catch (e) { settings.highlight = old; toast("Réglage non enregistré : " + String(e), undefined, "err"); return false; } },
  montage: (path, name) => void launchAuto(name, () => clipData({ path, name: name + ".mp4" }), chosenPreset().id, false, true),
};
function onHl(s: HlState) { hl = s; paintRec(); updatePanel(s); if (s.phase === "idle") void paintHighlights(); }
let cap: CapState = IDLE, capT = 0;
function onCap(s: CapState) {
  cap = s; const b = $("#caprun"), on = s.status !== "idle"; b.hidden = !on; b.dataset.s = s.status; clearInterval(capT);
  const paint = () => { b.textContent = `${CAP_LABEL[s.status]}${s.status === "recording" || s.status === "paused" ? ` · ${clock(elapsedMs(cap, Date.now()))}` : ""}`; }; paint(); if (s.status === "recording") capT = window.setInterval(paint, 500);
  holdSounds(on && loadCap(lsGet(CAP_KEY)).audio.some(a => a.kind === "system"));
}
function paintMute() { const b = $("#mutebtn"), off = soundPrefs().mute; b.setAttribute("aria-pressed", String(off)); b.innerHTML = `${off ? ICON.mute : ICON.sound}${off ? "Sons coupés" : "Sons"}`; b.title = off ? "Réactiver les sons de l'application" : "Couper tous les sons de l'application"; }
let importing = false, preparing = false;   // preparing : l'export groupe utilise l'editeur
/** Videos deposees ou choisies : deja dans la bibliotheque, elles sont montees directement ; sinon elles y sont copiees d'abord. */
async function montageFromFiles(paths: string[], presetId = chosenPreset().id, exp = true) {
  const videos = paths.filter(p => VIDEO_EXT.includes((p.split(".").pop() ?? "").toLowerCase()));
  if (!videos.length) return toast("Dépose une vidéo (MP4, MKV, MOV, WebM, AVI…).", undefined, "warn");
  if (videos.length > 1) toast("Une vidéo à la fois : seule la première est montée.", undefined, "info");
  if (importing || preparing) return;
  const p = videos[0], same = (x: string) => x.toLowerCase() === p.toLowerCase();
  importing = true;
  try {
    [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
    const clip = clips.find(c => same(c.path)), game = games.find(g => same(g.video));
    if (clip) return void autoClip(clip, presetId, exp);
    if (game) return void autoGame(game, presetId, exp);
    jobStart("import", "Import de la vidéo", () => void invoke("import_cancel"));
    const path = await invoke<string>("import_video", { path: p });
    void autoClip({ path, name: fileName(path) }, presetId, exp);
  } catch (e) { const m = String(e); if (m === "Annulé") toast("Import annulé", undefined, "info"); else toast("Import impossible : " + m, undefined, "err"); }
  finally { importing = false; jobEnd("import"); }
}
/** Glisser-deposer d'un fichier sur la fenetre : montage auto, ou ajout a la mediatheque si l'editeur est ouvert. */
function bindDrop() {
  const ov = document.createElement("div");
  ov.className = "dropov"; ov.hidden = true; ov.innerHTML = `<div><b></b><small></small></div>`;
  document.body.appendChild(ov);
  try {
    void getCurrentWebview().onDragDropEvent(e => {
      const d = e.payload;
      if (d.type === "enter") {
        const ed = isEditorOpen();
        ov.querySelector("b")!.textContent = ed ? "Ajouter à la médiathèque" : "⚡ Montage auto";
        ov.querySelector("small")!.textContent = ed ? "Sons et vidéos pour ce montage" : `Preset « ${chosenPreset().name} »`;
        ov.hidden = false;
      } else if (d.type === "leave") ov.hidden = true;
      else if (d.type === "drop") { ov.hidden = true; if (preparing) return; if (isEditorOpen()) void editorImport(d.paths); else void montageFromFiles(d.paths); }
    }).catch(() => { /* glisser-deposer indisponible */ });
  } catch { /* hors de l'application */ }
}

/* ---- Page Clips ---- */
function renderClips() {
  const pg = $("#page"), typing = document.activeElement?.id === "cq";
  pg.innerHTML = `<h1>Tes clips</h1><p class="sub">Les clips créés depuis tes parties.</p><div id="m4"></div><div id="hlp"></div>` + (clips.length
    ? `<div class="lbar" role="search">
        <input type="search" id="cq" placeholder="Nom, date…" aria-label="Rechercher un clip" value="${esc(cq)}">
        <div class="chips" id="cf">${CLIP_KINDS.map(([k, l]) => chip(k, l, ck)).join("")}</div>
        ${sortSelect("cs", "Trier les clips", CLIP_SORTS, csort)}
      </div><div class="rows" id="crows"></div>`
    : `<div class="empty"><b>Pas encore de clip</b>Ouvre une partie, puis clique sur « Clip » à côté d'un moment fort.</div>`);
  paintMp4();
  if (!clips.length) return;
  wireBar("cq", "cf", "cs", x => { cq = x; }, x => { ck = x as ClipKind; }, x => { csort = x as ClipSort; lsSet("csort", x); }, drawClipRows);
  drawClipRows();
  if (typing) focusSearch("cq");
}
function drawClipRows() {
  const box = $("#crows"), list = pickClips(clips, cq, ck, csort);
  box.innerHTML = list.length ? list.map(c => `
        <div class="row clip" role="button" tabindex="0" data-p="${esc(c.path)}" style="grid-template-columns:4px 1fr 110px 90px 70px">
          <span class="bar" style="background:var(--ac)"></span>
          <span class="name"><b title="Double-clic pour renommer">${esc(stem(c.name))}</b><small>${when(c.created)}${c.short ? " · Short 9:16" : ""}</small>${tagsHtml(c.highlight)}</span>
          <span class="right">${mo(c.size)}</span><span class="right" style="color:var(--ac2)">Lire</span>
          ${ACTS("le clip")}
        </div>`).join("") : noMatch;
  box.querySelector<HTMLElement>("[data-reset]")?.addEventListener("click", () => { cq = ""; ck = "all"; renderClips(); });
  box.querySelectorAll<HTMLElement>(".row.clip").forEach(r => {
    const c = clips.find(x => x.path === r.dataset.p)!;
    r.onclick = () => playClip(c);
    r.onkeydown = e => { if (e.target !== r) return; if (e.key === "Enter") playClip(c); else if (e.key === "Delete") askDeleteClip(c); };
    r.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDeleteClip(c); };
    wireRename(r, () => renameClipUi(r, c));
    r.oncontextmenu = e => contextMenu(e, [{ label: "Lire", run: () => playClip(c) }, { label: "Renommer", run: () => renameClipUi(r, c) }, { label: `Préparer pour Discord (≤ ${prefs.share.limit_mb} Mo)`, run: () => playClip(c, true) }, { label: "Copier le lien", run: async () => { toast((await copyWithFeedback(null, linkFor(c.path, c.name, prefs.share))) ? "Lien copié dans le presse-papiers" : "Copie impossible"); } }, { label: "Afficher le fichier", run: () => void invoke("reveal", { path: c.path }) }, { label: "Supprimer le clip…", danger: true, run: () => askDeleteClip(c) }]);
  });
}
/** Lecteur modal d'un clip ou d'un montage exporte. `edit` (facultatif) ajoute le bouton « Ouvrir dans Montage ». */
function playClip(c: ClipInfo, share = false, edit?: () => void, at = 0) {
  const from = document.activeElement as HTMLElement | null;
  const m = document.createElement("div");
  m.className = "modal";
  m.innerHTML = `<div class="box" role="dialog" aria-modal="true" aria-label="${esc(c.name)}"><div class="top"><b>${esc(c.name)}</b>
    <span>${edit ? `<button class="btn" id="me">Ouvrir dans Montage</button> ` : ""}<button class="btn" id="mr">Afficher le fichier</button> <button class="btn" id="mc" title="Fermer (Échap)">Fermer</button></span></div>
    <video controls autoplay src="${esc(videoUrl(c.path))}"></video><div id="shr"></div></div>`;
  const stopShare = mountShare(m.querySelector<HTMLElement>("#shr")!, c, share), vid = m.querySelector<HTMLVideoElement>("video")!;
  if (at) vid.currentTime = at;   // reprise apres une reparation
  let failed = false, fps = 60;   // valeur reelle lue dans le fichier (30 i/s en qualite « Legere »)
  void invoke<MediaInfo>("media_info", { video: c.path }).then(i => { if (i?.fps > 0) fps = i.fps; }).catch(() => { /* fichier illisible : signale par le lecteur */ });
  let base = 1;   // vitesse reglee par les controles natifs, rendue a l'arret de la navette
  const sh = videoShuttle(vid, () => vid.duration || 0, () => base), hit = (id: string, k: string) => { const s = shortcut(id); return !!s && combosOf(s).includes(k); };
  const frame = (n: number) => { sh.stop(); vid.currentTime = clamp(vid.currentTime + n / fps, 0, vid.duration || 0); };
  // Echap ferme le lecteur, sauf si une autre fenetre (confirmation, menu, commandes, activite) est par-dessus
  const onKey = (e: KeyboardEvent) => {
    if (document.querySelector(".modal.confirm, .ctxm, .ckov, #axp")) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    const tg = e.target as HTMLElement, k = eventCombo(e);
    if (failed || e.ctrlKey || e.altKey || e.metaKey || tg.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(tg.tagName)) return;
    const act = ["r.play", "r.j", "r.l", "r.fb", "r.ff"].find(id => hit(id, k));
    if (!act || (e.key === " " && tg.tagName === "BUTTON")) return;   // Espace sur un bouton l'actionne, comme partout
    e.preventDefault(); e.stopPropagation();   // les controles natifs ne doivent pas agir une seconde fois
    if (act === "r.fb" || act === "r.ff") { frame(act === "r.fb" ? -1 : 1); return; }
    if (e.repeat) return;
    if (act === "r.play") { if (sh.rate) sh.stop(); else if (vid.paused) void vid.play().catch(() => {}); else vid.pause(); }
    else { if (!sh.rate) base = vid.playbackRate; sh.press(act === "r.j" ? -1 : 1); }
  };
  const close = () => {
    document.removeEventListener("keydown", onKey, true); stopShare(); sh.dispose();
    vid.onerror = null; vid.pause(); vid.removeAttribute("src"); vid.load();   // libere le fichier : sous Windows, ouvert, il ne peut etre ni supprime ni renomme
    m.remove(); if (from?.isConnected) from.focus();
  };
  const fail = () => {
    if (failed) return;
    failed = true; sh.dispose(); vid.pause();
    const had = document.activeElement === vid, off = document.createElement("div");
    vid.insertAdjacentHTML("afterend", `<div class="empty" role="alert"><b>Lecture impossible</b>${vid.error?.code === 3 ? "La vidéo est abîmée ou incomplète." : !vid.error ? "L'image de cette vidéo ne peut pas être affichée." : "Le fichier est introuvable ou illisible. Il a peut-être été déplacé ou supprimé."}<div><small id="pvd"></small></div><button class="btn" id="pvfix" hidden>Réparer la vidéo</button></div>`);
    const why = m.querySelector<HTMLElement>("#pvd")!, fix = m.querySelector<HTMLButtonElement>("#pvfix")!, pos = vid.currentTime || at;
    void whyFailed(c.path, vid).then(w => { if (w !== null) { why.textContent = `Fichier : ${w}`; fix.hidden = c.short; } });   // un montage exporte se refait depuis Montage : rien a reparer
    fix.onclick = async () => {
      if (!fixing.has(c.path) && (!(await askRepair()) || !m.isConnected)) return;
      fix.disabled = true; why.textContent = FIXING; vid.removeAttribute("src"); vid.load();   // libere le fichier
      try { const path = await repairVideo(c.path); if (m.isConnected) { close(); playClip({ ...c, path, name: fileName(path) }, share, edit, pos); } }
      catch (e) { why.textContent = fixFailed(e); fix.disabled = false; }
    };
    off.hidden = true; vid.replaceWith(off); off.append(vid);   // masquee par son conteneur : le style de la video impose son affichage
    if (had) m.querySelector<HTMLElement>("#mc")!.focus();
  };
  vid.onerror = fail; vid.onloadeddata = () => { if (!vid.videoWidth) fail(); };   // son lisible mais image inconnue : le navigateur ne signale rien
  document.addEventListener("keydown", onKey, true);
  m.onclick = e => { if (e.target === m) close(); };
  document.body.appendChild(m);
  m.querySelector<HTMLElement>("#mc")!.onclick = close;
  m.querySelector<HTMLElement>("#mr")!.onclick = () => invoke("reveal", { path: c.path });
  if (edit) m.querySelector<HTMLElement>("#me")!.onclick = () => { close(); edit(); };
  vid.focus();
}

/* ---- Page Editeur : choix de la video source ---- */
async function renderEditorHome() {
  [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
  if (page !== "editor" || isEditorOpen()) return;
  const pg = $("#page"), src = clips.filter(c => !c.short);
  const ctx = { toast, back: () => go("editor"), changed: () => { refresh(); } };
  const one = chosenPreset().id, AUTO = `<button class="btn s os-b" title="Montage auto : applique ton preset et exporte">⚡ Auto</button>`;
  pg.innerHTML = `<h1>Éditeur vertical</h1>
    <p class="sub">Choisis une vidéo : elle s'ouvre dans l'éditeur 9:16 (recadrage, sous-titres, export TikTok / Shorts / Reels).</p>
    <section class="oneshot" aria-label="Montage auto">
      <div class="os-t"><b>⚡ Montage auto</b><small>Dépose une vidéo n'importe où dans la fenêtre : ton preset est appliqué et le short est exporté.</small></div>
      <label class="os-p">Preset <select id="osp">${listPresets().map(p => `<option value="${esc(p.id)}"${p.id === one ? " selected" : ""}>${p.isFavorite ? "★ " : ""}${esc(p.ico)} ${esc(p.name)}</option>`).join("")}</select></label>
      <button class="btn" id="osb" title="Choisir plusieurs montages et les exporter en une fois">Exporter plusieurs vidéos…</button>
      <button class="btn pri" id="osf">Choisir une vidéo…</button>
    </section>
    ${src.length + games.length > 6 ? `<div class="lbar" role="search"><input type="search" id="eq" placeholder="Filtrer les vidéos…" aria-label="Filtrer les vidéos"></div>` : ""}
    <h3 class="sec">Clips (${src.length})</h3>
    ${src.length ? `<div class="rows">${src.map((c, i) => `
      <div class="row" role="button" tabindex="0" data-c="${i}" style="grid-template-columns:4px 1fr 100px 60px auto 70px">
        <span class="bar" style="background:var(--ac)"></span>
        <span class="name"><b title="Double-clic pour renommer">${esc(stem(c.name))}</b><small>${when(c.created)}</small></span>
        <span class="right">${mo(c.size)}</span><span class="right" style="color:var(--ac2)">Éditer</span>${AUTO}
        ${ACTS("le clip")}
      </div>`).join("")}</div>` : `<p class="hint">Aucun clip. Crée-en depuis une partie : il apparaîtra ici automatiquement.</p>`}
    <h3 class="sec">Parties enregistrées (${games.length})</h3>
    ${games.length ? `<div class="rows">${games.map((g, i) => `
      <div class="row ${rc(g)}" role="button" tabindex="0" data-g="${i}" style="grid-template-columns:4px 48px 1fr 100px 60px auto 70px">
        <span class="bar"></span>${avatar(g)}
        <span class="name"><b title="Double-clic pour renommer">${esc(gname(g))}</b><small>${when(g.started_at)}${g.title && g.champion ? " · " + esc(g.champion) : ""}</small></span>
        <span class="right">${fmt(g.duration)}</span><span class="right" style="color:var(--ac2)">Éditer</span>${AUTO}
        ${ACTS("la partie")}
      </div>`).join("")}</div>` : `<p class="hint">Aucune partie enregistrée pour l'instant.</p>`}`;
  fixImgs(pg);
  pg.querySelector<HTMLSelectElement>("#osp")!.onchange = e => choosePreset((e.target as HTMLSelectElement).value);
  pg.querySelector<HTMLElement>("#osb")!.onclick = () => openBatch(batchHost);
  pg.querySelector<HTMLElement>("#osf")!.onclick = async () => { const p = await open({ multiple: false, filters: [{ name: "Vidéos", extensions: VIDEO_EXT }] }); if (typeof p === "string") void montageFromFiles([p]); };
  const eq = pg.querySelector<HTMLInputElement>("#eq");
  if (eq) eq.oninput = () => pg.querySelectorAll<HTMLElement>(".row").forEach(r => (r.hidden = !matches(eq.value, r.textContent ?? "")));
  pg.querySelectorAll<HTMLElement>("[data-c]").forEach(b => {
    const c = src[+b.dataset.c!];
    // un clip cree par l'app est accompagne des donnees de sa partie (touches, objets, vie, evenements) : la frise d'actions s'affiche des l'ouverture
    const edit = () => editClip(c);
    b.onclick = edit;
    b.onkeydown = e => { if (e.target !== b) return; if (e.key === "Enter") edit(); else if (e.key === "Delete") askDeleteClip(c); };
    b.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDeleteClip(c); };
    b.querySelector<HTMLElement>(".os-b")!.onclick = e => { e.stopPropagation(); void autoClip(c); };
    wireRename(b, () => renameClipUi(b, c));
    b.oncontextmenu = e => contextMenu(e, [{ label: "Éditer", run: edit }, { label: "⚡ Montage auto", run: () => void autoClip(c) }, { label: "Renommer", run: () => renameClipUi(b, c) }, { label: "Supprimer le clip…", danger: true, run: () => askDeleteClip(c) }]);
  });
  pg.querySelectorAll<HTMLElement>("[data-g]").forEach(b => {
    const g = games[+b.dataset.g!], k = g.events.find(e => e.mine && e.kind === "kill");
    const edit = async () => openEditor(await fullGame(g), ctx, Math.max(0, (k?.video_time ?? 12) - 12));
    b.onclick = edit;
    b.onkeydown = e => { if (e.target !== b) return; if (e.key === "Enter") edit(); else if (e.key === "Delete") askDelete(g); };
    b.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDelete(g); };
    b.querySelector<HTMLElement>(".os-b")!.onclick = e => { e.stopPropagation(); void autoGame(g); };
    wireRename(b, () => renameGameUi(b, g));
    b.oncontextmenu = e => contextMenu(e, [{ label: "Éditer", run: edit }, { label: "⚡ Montage auto", run: () => void autoGame(g) }, { label: "Renommer", run: () => renameGameUi(b, g) }, { label: "Supprimer la partie…", danger: true, run: () => askDelete(g) }]);
  });
}

/* ---- Page Reglages ---- */
let settings: Settings = { audio: "game", colors: "exact", capture: "window", quality: "high", auto: true, cap_gb: 0, attack_key: "" };
/** Clavier AZERTY : les sorts sont sur A Z E R et l'auto-attaque sur C (voir input.rs). */
let azertyKb = false;
const adminCtx: AdminCtx = {
  toast,
  settings: () => settings,
  save: async patch => { const next = { ...settings, ...patch }; await invoke("set_settings", { settings: next }); settings = next; },
  changed: () => { void refresh(); },
};
const seg = (k: keyof Settings, opts: [string, string][]) =>
  `<div class="seg" data-k="${k}">${opts.map(([val, l]) => `<button data-v="${val}" class="${settings[k] === val ? "on" : ""}" aria-pressed="${settings[k] === val}">${l}</button>`).join("")}</div>`;
/** Ouvre les Reglages sur une section (stockage, diagnostic). */
const showSection = (sel: string) => { go("settings"); document.querySelector(sel)?.previousElementSibling?.scrollIntoView({ block: "start" }); };

/** Applications ajoutees au son du jeu dans les parties enregistrees (ex. Mecha Key). */
async function drawExtraAudio(apps?: AppSrc[]) {
  const box = document.getElementById("xaud"); if (!box) return;
  const list = settings.extra_audio ?? [], global = settings.audio === "global";
  box.innerHTML = `<div class="set col"><div><b>Ajouter une application au son du jeu</b><small>${global ? "« Audio du PC » enregistre déjà toutes les applications." : "Par exemple Mecha Key : tes clips garderont le bruit de ton clavier, sans Discord ni musique. Elle peut être lancée avant ou pendant la partie."}</small></div>
    ${list.map((x, i) => `<div class="edrow xa"><span>${esc(x.exe)}</span><input type="range" min="0" max="200" step="5" value="${x.gain}" data-xg="${i}" aria-label="Volume de ${esc(x.exe)}"><small>${x.gain} %</small><button class="btn s" data-xd="${i}">Retirer</button></div>`).join("")}
    ${global || list.length >= 4 ? "" : `<div class="edrow"><select id="xsel" aria-label="Application à ajouter"><option value="">${apps ? "Choisir une application…" : "Recherche…"}</option>${(apps ?? []).filter(a => !list.some(x => x.exe.toLowerCase() === a.exe.toLowerCase())).map(a => `<option value="${esc(a.exe)}">${esc(a.name)}${a.sound ? " (joue du son)" : ""}</option>`).join("")}<option value="?">Autre : taper son nom…</option></select><input type="text" id="xname" hidden placeholder="MechaKeys.exe, puis Entrée" maxlength="100" aria-label="Nom de l'application" spellcheck="false"><button class="btn s" id="xref">Rafraîchir</button></div>`}</div>`;
  const put = async (l: { exe: string; gain: number }[]) => {
    const old = settings.extra_audio; settings.extra_audio = l;
    try { await invoke("set_settings", { settings }); toast("Pris en compte dès la prochaine partie", undefined, "ok"); } catch (e) { settings.extra_audio = old; toast("Réglage non enregistré : " + String(e), undefined, "err"); }
    void drawExtraAudio(apps);
  };
  box.querySelectorAll<HTMLElement>("[data-xd]").forEach(b => (b.onclick = () => void put(list.filter((_, i) => i !== +b.dataset.xd!))));
  box.querySelectorAll<HTMLInputElement>("[data-xg]").forEach(r => { r.oninput = () => { r.nextElementSibling!.textContent = `${r.value} %`; }; r.onchange = () => void put(list.map((x, i) => (i === +r.dataset.xg! ? { ...x, gain: +r.value } : x))); });
  const sel = box.querySelector<HTMLSelectElement>("#xsel"); if (!sel) return;
  const add = (raw: string) => {
    let exe = raw.trim(); if (exe && !/\.exe$/i.test(exe)) exe += ".exe";
    if (!validExe(exe)) return toast("Ce nom d'application n'est pas valide", undefined, "warn"); void put([...list, { exe, gain: 100 }]);
  };
  const name = box.querySelector<HTMLInputElement>("#xname")!; name.onkeydown = e => { if (e.key === "Enter" && name.value.trim()) add(name.value); };
  sel.onchange = () => { name.hidden = sel.value !== "?"; if (sel.value === "?") name.focus(); else if (sel.value) add(sel.value); };
  const load = async () => { const s = await invoke<Sources | null>("cap_sources").catch(() => null); void drawExtraAudio(s?.apps ?? []); };
  box.querySelector<HTMLElement>("#xref")!.onclick = () => void load(); if (!apps) void load();
}
function renderSettings() {
  const pg = $("#page"), [, , qDetail, qBytes] = QUALITY.find(x => x[0] === settings.quality) ?? QUALITY[0];
  pg.innerHTML = `<h1>Réglages</h1><p class="sub">Les changements s'appliquent dès la prochaine partie, sans redémarrer l'app.</p>${ffmpegWarn()}
    <h3 class="sec">Enregistrement</h3>
    <div class="card">
      <div class="set"><div><b>Enregistrement automatique</b><small>Filme chaque partie dès qu'elle commence.</small></div>
        <button class="switch ${auto ? "on" : ""}" id="sw" aria-label="Enregistrement automatique" aria-pressed="${auto}"></button></div>
      <div class="set"><div><b>Qualité vidéo</b><small>${qDetail} · ≈ ${bytes(qBytes)} pour une partie de 30 min.</small></div>
        ${seg("quality", QUALITY.map(([k, n]) => [k, n]))}</div>
      <div class="set"><div><b>Source audio</b><small>« Jeu uniquement » ignore Discord, le navigateur et les autres sons.</small></div>
        ${seg("audio", [["game", "Jeu uniquement"], ["global", "Audio du PC"]])}</div>
      <div class="set"><div><b>Zone capturée</b><small>La fenêtre du jeu seule, ou l'écran entier.</small></div>
        ${seg("capture", [["window", "Fenêtre du jeu"], ["screen", "Écran entier"]])}</div>
      <div class="set"><div><b>Couleurs</b><small>« Exactes » : conversion Rec.709 précise (léger coût CPU). « Rapide » : tout sur le GPU.</small></div>
        ${seg("colors", [["exact", "Exactes"], ["fast", "Rapide (GPU)"]])}</div>
      <div class="set"><div><b>Touche d'auto-attaque</b><small>Ta touche « attaquer-déplacer » en jeu : elle s'affiche « AA » sur la frise. Vide = automatique (${azertyKb ? "C" : "A"}).</small></div>
        <input type="text" id="akey" maxlength="1" value="${esc(settings.attack_key ?? "")}" placeholder="${azertyKb ? "C" : "A"}" aria-label="Touche d'auto-attaque" autocomplete="off" spellcheck="false" style="width:56px;text-align:center;text-transform:uppercase"></div>
    </div>
    <div class="card" id="xaud"></div>
    <div class="card" id="hls"></div>
    <h3 class="sec">Sons</h3>
    <div class="card" id="snd">${soundHtml()}</div>
    <h3 class="sec">Stockage</h3>
    <div class="card" id="stor">${storageHtml(settings)}</div>
    <h3 class="sec">Application</h3>
    <div class="card" id="uic">
      <div id="astart">${autostartHtml()}</div>
      <div class="set"><div><b>Thème</b><small>Sombre, clair, ou « Auto » (suit Windows). L'éditeur reste sombre.</small></div>
        <div class="seg" data-u="theme">${[["dark", "Sombre"], ["light", "Clair"], ["auto", "Auto"]].map(([v2, l]) => `<button data-v="${v2}" class="${prefs.theme === v2 ? "on" : ""}">${l}</button>`).join("")}</div></div>
      <div class="set"><div><b>Mode épuré</b><small>Masque les astuces et textes secondaires.</small></div>
        <button class="switch ${prefs.clean ? "on" : ""}" id="uclean" aria-pressed="${prefs.clean}" aria-label="Mode épuré"></button></div>
      <div class="set col"><div><b>Menu latéral</b><small>Réordonne ou masque les entrées. « Réglages » reste toujours visible pour pouvoir tout rouvrir.</small></div>
        <div class="orow">${prefs.nav.order.map((k, i) => `<div class="oi"><span>${NAVS.find(n => n[0] === k)?.[1] ?? k}</span>
          <button class="btn s" data-mv="${k}:-1" ${i === 0 ? "disabled" : ""} title="Monter" aria-label="Monter">▲</button><button class="btn s" data-mv="${k}:1" ${i === prefs.nav.order.length - 1 ? "disabled" : ""} title="Descendre" aria-label="Descendre">▼</button>
          <label class="chk"><input type="checkbox" data-vis="${k}" ${prefs.nav.hidden.includes(k) ? "" : "checked"} ${k === "settings" ? "disabled" : ""}> Afficher</label></div>`).join("")}</div></div>
      <div class="set col"><div><b>Panneaux de la page Partie</b><small>Aussi accessibles par le bouton « Panneaux » en haut de la partie.</small></div>
        <div class="orow">${PANELS.map(([k, l]) => `<label class="chk"><input type="checkbox" data-pn="${k}" ${prefs.panels[k] ? "checked" : ""}> ${l}</label>`).join("")}</div></div>
      <div class="set"><div><b>Partage Discord</b><small>Taille maximale visée par « Préparer pour Discord » (vérifie la limite actuelle de ton compte).</small></div>
        <span><input type="number" id="slim" min="1" max="500" step="1" value="${prefs.share.limit_mb}" style="width:72px"> Mo</span></div>
      <div class="set"><div><b>« Copier le lien »</b><small>Chemin local, adresse file://, ou modèle perso (ex. https://exemple.fr/clips/{name}).</small></div>
        <span><select id="slm">${[["path", "Chemin local"], ["uri", "Adresse file://"], ["template", "Modèle perso"]].map(([v2, l]) => `<option value="${v2}" ${prefs.share.link_mode === v2 ? "selected" : ""}>${l}</option>`).join("")}</select>
        <input type="text" id="slt" placeholder="https://…/{name}" value="${esc(prefs.share.template)}" ${prefs.share.link_mode === "template" ? "" : "hidden"} style="width:220px"></span></div>
      <div class="set"><div><b>Réinitialiser le layout</b><small>Rétablit menu, panneaux et tailles (l'accessibilité et le partage ne changent pas).</small></div><button class="btn danger" id="urst">Réinitialiser</button></div>
    </div>
    <h3 class="sec">Accessibilité</h3>
    <div class="card" id="a11y">
      <div class="set"><div><b>Échelle de l'interface</b><small id="asch">Agrandit ou réduit tout, texte compris.</small></div>
        <span class="zset"><output id="ascv" for="asc">${prefs.a11y.scale} %</output><input type="range" id="asc" min="${SCALE.min}" max="${SCALE.max}" step="${SCALE.step}" value="${prefs.a11y.scale}" aria-label="Échelle de l'interface" aria-describedby="asch"><button class="btn s" id="ascr" title="Revenir à la taille normale"${prefs.a11y.scale === SCALE.def ? " disabled" : ""}>100 %</button></span></div>
      <div class="set"><div><b>Contraste</b><small>« Élevé » : fond noir/blanc pur, bordures nettes.</small></div>
        <div class="seg" data-a="contrast">${[["normal", "Normal"], ["high", "Élevé"]].map(([v2, l]) => `<button data-v="${v2}" class="${prefs.a11y.contrast === v2 ? "on" : ""}">${l}</button>`).join("")}</div></div>
      <div class="set"><div><b>Couleur d'accent</b><small>Boutons, sélection, focus.</small></div>
        <span><input type="color" id="aac" value="${prefs.a11y.accent || "#5b8cff"}" aria-label="Couleur d'accent" style="width:44px;height:32px;padding:2px"> <button class="btn s" id="aacr">Par défaut</button></span></div>
      ${[["big_targets", "Grandes cibles cliquables", "Boutons et lignes de 44 px minimum."], ["thick_focus", "Focus clavier renforcé", "Contour épais et très visible."], ["reduce_motion", "Réduire les animations", "Supprime transitions et animations."], ["autosave", "Sauvegarde automatique", "Brouillon du montage, repris après un plantage."]]
        .map(([k, l, d]) => `<div class="set"><div><b>${l}</b><small>${d}</small></div><button class="switch ${(prefs.a11y as any)[k] ? "on" : ""}" data-ak="${k}" aria-pressed="${(prefs.a11y as any)[k]}" aria-label="${l}"></button></div>`).join("")}
      <div class="set"><div><b>Raccourcis clavier</b><small>Alt+1 à 6 : pages · Ctrl+Maj+P : palette de commandes · ? : liste des raccourcis · flèches : menu et séparateurs.</small></div><button class="btn" id="akeys">Voir la liste</button></div>
      <div class="set"><div><b>Tout réinitialiser</b><small>Rétablit aussi thème, accessibilité et partage.</small></div><button class="btn danger" id="uall">Tout réinitialiser</button></div>
    </div>
    <h3 class="sec">Diagnostic</h3>
    <div class="card" id="diag">${diagHtml()}</div>
    <ul class="tips">
      <li>Dans League of Legends, règle Vidéo → Mode fenêtre sur « Sans bordure ».</li>
      <li>Fermer cette fenêtre ne coupe pas l'enregistrement : l'app reste dans la barre des tâches.</li>
      <li>Pour quitter complètement : clic droit sur l'icône près de l'horloge → Quitter.</li>
    </ul>`;
  bindSound($("#snd"), { toast: (t, l) => toast(t, undefined, l) }); void drawExtraAudio(); bindPanel($("#hls"), settings.highlight ?? hlDefaults(), hl, hlHost);
  $("#sw").onclick = () => void toggleAuto();
  const ui = $("#uic"), persist = async (msg = "Préférence enregistrée") => { if (await savePrefs()) toast(msg); else toast("Enregistrement impossible"); renderSettings(); };
  ui.querySelectorAll<HTMLElement>(".seg[data-u] button").forEach(b => b.onclick = () => { prefs.theme = b.dataset.v === "light" ? "light" : b.dataset.v === "auto" ? "auto" : "dark"; void persist(); });
  $("#uclean").onclick = () => { prefs.clean = !prefs.clean; void persist(); };
  ui.querySelectorAll<HTMLElement>("[data-mv]").forEach(b => b.onclick = () => {
    const [k, d] = b.dataset.mv!.split(":"), o = prefs.nav.order, i = o.indexOf(k), j = i + Number(d); if (i < 0 || j < 0 || j >= o.length) return;
    [o[i], o[j]] = [o[j], o[i]]; void persist("Ordre enregistré");
  });
  ui.querySelectorAll<HTMLInputElement>("[data-vis]").forEach(i => i.onchange = () => {
    const k = i.dataset.vis!; prefs.nav.hidden = prefs.nav.hidden.filter(x => x !== k); if (!i.checked && k !== "settings") prefs.nav.hidden.push(k); void persist();
  });
  ui.querySelectorAll<HTMLInputElement>("[data-pn]").forEach(i => i.onchange = () => { prefs.panels[i.dataset.pn as keyof typeof prefs.panels] = i.checked; void persist(); });
  $<HTMLInputElement>("#slim").onchange = e => { const n = Number((e.target as HTMLInputElement).value); prefs.share.limit_mb = Number.isFinite(n) ? Math.min(500, Math.max(1, n)) : 10; void persist(); };
  $<HTMLSelectElement>("#slm").onchange = e => { prefs.share.link_mode = (e.target as HTMLSelectElement).value as typeof prefs.share.link_mode; void persist(); };
  $<HTMLInputElement>("#slt").onchange = e => { prefs.share.template = (e.target as HTMLInputElement).value.trim(); void persist(); };
  $("#urst").onclick = async () => { const d = defaults(); prefs.nav = d.nav; prefs.panels = d.panels; prefs.sizes = d.sizes; await savePrefs(); toast("Layout réinitialisé"); renderSettings(); };
  $("#uall").onclick = async () => { await resetPrefs(); toast("Préférences réinitialisées"); renderSettings(); };
  const A = prefs.a11y, ac = $<HTMLInputElement>("#asc");
  // pendant le glisser, seul le chiffre change : l'echelle s'applique au relachement (voir commitScale)
  const showScale = (moving = false) => {
    $("#ascv").textContent = `${ac.value} %`; ac.setAttribute("aria-valuetext", `${ac.value} %`); $<HTMLButtonElement>("#ascr").disabled = !moving && prefs.a11y.scale === SCALE.def;
    $("#asch").textContent = moving && Number(ac.value) !== prefs.a11y.scale ? "Relâche pour appliquer." : "Agrandit ou réduit tout, texte compris.";
  };
  const setScale = async (x: number) => {
    const y = ac.getBoundingClientRect().top, ok = commitScale(x); ac.value = String(prefs.a11y.scale); showScale();
    let sc: HTMLElement | null = ac.parentElement; while (sc && !(sc.scrollHeight > sc.clientHeight && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    if (sc) sc.scrollTop += (ac.getBoundingClientRect().top - y) / (prefs.a11y.scale / 100);   // la barre reste a la meme hauteur a l'ecran
    if (await ok === false) toast("Enregistrement impossible");
  };
  ac.oninput = () => showScale(true); ac.onchange = () => void setScale(Number(ac.value));
  ac.onpointercancel = () => { ac.value = String(prefs.a11y.scale); showScale(); };   // geste interrompu par Windows : rien ne change
  $("#ascr").onclick = () => { ac.focus({ preventScroll: true }); void setScale(SCALE.def); };
  document.querySelectorAll<HTMLElement>("#a11y .seg[data-a] button").forEach(b => b.onclick = () => { A.contrast = b.dataset.v === "high" ? "high" : "normal"; void persist(); });
  $<HTMLInputElement>("#aac").onchange = e => { A.accent = (e.target as HTMLInputElement).value; void persist(); };
  $("#aacr").onclick = () => { A.accent = ""; void persist(); };
  document.querySelectorAll<HTMLElement>("[data-ak]").forEach(b => b.onclick = () => { const k = b.dataset.ak as "big_targets" | "thick_focus" | "reduce_motion" | "autosave"; A[k] = !A[k]; void persist(); });
  $("#akeys").onclick = showKeys;
  pg.querySelectorAll<HTMLElement>(".seg[data-k] button").forEach(b => (b.onclick = async () => {
    const k = (b.parentElement as HTMLElement).dataset.k as keyof Settings, next = { ...settings, [k]: b.dataset.v } as Settings;
    try { await invoke("set_settings", { settings: next }); settings = next; toast("Réglage enregistré : actif dès la prochaine partie."); }
    catch (e) { toast("Réglage non enregistré : " + String(e), undefined, "err"); }
    renderSettings();
  }));
  $<HTMLInputElement>("#akey").onchange = e => void setAttackKey((e.target as HTMLInputElement).value);
  bindAdmin(pg, adminCtx);
  void refreshAdmin(adminCtx);
}
/** Une lettre ou un chiffre qui ne sert pas deja a un sort ou a un objet (vide = automatique). */
async function setAttackKey(value: string) {
  const k = value.trim().toUpperCase(), used = (azertyKb ? "AZERDF" : "QWERDF") + "1234567";
  if (k && !/^[A-Z0-9]$/.test(k)) toast("Indique une seule lettre ou un chiffre.", undefined, "warn");
  else if (k && used.includes(k)) toast(`La touche « ${k} » sert déjà à un sort ou un objet.`, undefined, "warn");
  else {
    const next = { ...settings, attack_key: k };
    try { await invoke("set_settings", { settings: next }); settings = next; toast("Réglage enregistré : actif dès la prochaine partie."); }
    catch (err) { toast("Réglage non enregistré : " + String(err), undefined, "err"); }
  }
  renderSettings();
}

/* ---- Raccourcis ---- */
/** Vrai pendant une touche : « P », « E » ou « Q » sans selection expliquent quoi faire, alors que la palette masque ces commandes. */
let byKey = false;
document.addEventListener("keydown", e => {
  if (!cur || !v) return;
  if (document.fullscreenElement) document.querySelector("#pc")?.dispatchEvent(new MouseEvent("mousemove"));   // plein ecran : une touche reaffiche les commandes
  byKey = true; try { runKey(e, "replay"); } finally { byKey = false; }
});

/* ---- Toast : delegue au centre d'activite (niveau, actions, historique). Signature d'origine conservee : toast(message, chemin?) ---- */
function toast(msg: string, extra?: string | NoteAct[], level?: Level) {
  const acts: NoteAct[] = Array.isArray(extra) ? extra : extra ? [{ label: "Afficher", run: () => void invoke("reveal", { path: extra }) }] : [];
  notify(msg, { level, acts });
}
const plural = (n: number) => (n > 1 ? "s" : "");
const lastActs = (): NoteAct[] => lastClip ? [{ label: "Éditer le dernier", run: () => void editClip(lastClip!) }, { label: "Afficher", run: () => void invoke("reveal", { path: lastClip!.path }) }] : [];

/* ---- Commandes (palette Ctrl+Maj+P) : l'application et le lecteur ; l'editeur enregistre les siennes a son ouverture ---- */
async function toggleAuto() {
  auto = !auto;
  try { await invoke("set_auto", { on: auto }); } catch (e) { auto = !auto; return toast("Échec : " + String(e), undefined, "err"); }
  paintRec(); registerApp(); toast(auto ? "Enregistrement automatique activé" : "Enregistrement automatique coupé");
  if (page === "settings" && !cur) void renderSettings();
}
const afterPref = async (ok: Promise<boolean>, msg: string) => { toast((await ok) ? msg : "Enregistrement impossible"); if (page === "settings" && !cur) void renderSettings(); };
const setTheme = (t: "dark" | "light" | "auto") => { prefs.theme = t; return afterPref(savePrefs(), "Thème enregistré"); };
const rescale = (d: number) => { const ok = commitScale(prefs.a11y.scale + d).then(x => x !== false); return afterPref(ok, `Échelle de l'interface : ${prefs.a11y.scale} %`); };
function registerApp() {
  const vis = prefs.nav.order.filter(x => x === "settings" || !prefs.nav.hidden.includes(x)), G = "Général";
  registerCmds("app", [
    ...NAVS.map(([k, l]): Cmd => ({ id: "p." + k, group: "Aller à", label: l, keys: vis.includes(k) ? `Alt+${vis.indexOf(k) + 1}` : undefined, kw: "page onglet", run: () => go(k as Page) })),
    { id: "a.act", group: G, label: "Ouvrir l'activité (tâches en cours et notifications)", kw: "historique progression annuler", run: openActivity },
    { id: "a.keys", group: G, label: "Voir tous les raccourcis clavier", keys: "?", kw: "aide", run: showKeys },
    { id: "a.fold", group: G, label: "Ouvrir le dossier des vidéos", kw: "explorateur fichiers", run: () => void invoke("reveal", { path: "" }) },
    { id: "a.auto", group: G, label: `Enregistrement automatique : ${auto ? "couper" : "activer"}`, kw: "capture record", run: () => void toggleAuto() },
    { id: "a.find", group: G, label: "Rechercher une partie", kw: "champion filtre favori", run: () => { go("games"); focusSearch("gq"); } },
    { id: "a.stor", group: G, label: "Stockage : espace disque et limite", kw: "supprimer taille sauvegarde restaurer", run: () => showSection("#stor") },
    { id: "a.diag", group: G, label: "Diagnostic et journal", kw: "erreur probleme ffmpeg encodeur aide rapport", run: () => showSection("#diag") },
    { id: "a.th.d", group: "Apparence", label: "Thème sombre", run: () => void setTheme("dark") },
    { id: "a.th.l", group: "Apparence", label: "Thème clair", run: () => void setTheme("light") },
    { id: "a.th.a", group: "Apparence", label: "Thème automatique (suit Windows)", run: () => void setTheme("auto") },
    { id: "a.z.p", group: "Apparence", label: "Interface plus grande (+10 %)", kw: "echelle zoom", run: () => void rescale(10) },
    { id: "a.z.m", group: "Apparence", label: "Interface plus petite (−10 %)", kw: "echelle zoom", run: () => void rescale(-10) },
  ]);
}
function registerReplay() {
  const L = "Lecteur", C = "Clip", M = "Moments forts", Z = "Timeline", click = (q: string) => () => document.querySelector<HTMLElement>(q)?.click();
  const sel = () => tIn !== null && tOut !== null && tOut > tIn;
  const speed = (x: number): Cmd => ({ id: "r.spd" + x, group: L, label: `Vitesse de lecture ${x}×`, kw: "vitesse ralenti accelere", run: () => setSpeed(x) });
  const setVol = (d: number) => { volume = clamp(volume + d, 0, 1); muted = false; save(); applyVolume(); }, ready = () => byKey || sel();
  registerCmds("replay", [
    ...bindKeys(REPLAY_KEYS, {
      "r.play": togglePlay, "r.j": () => shuttle(-1), "r.l": () => shuttle(1),
      "r.b5": () => seekBy(-5), "r.f5": () => seekBy(5), "r.b30": () => seekBy(-30), "r.f30": () => seekBy(30), "r.b1": () => seekBy(-1), "r.f1": () => seekBy(1),
      "r.fb": () => step(-1), "r.ff": () => step(1), "r.vu": () => setVol(0.05), "r.vd": () => setVol(-0.05), "r.mute": toggleMute, "r.fs": toggleFs,
      "r.in": setIn, "r.out": setOut, "r.clr": clearSel, "r.prev": startPreview, "r.exp": () => void doExport(), "r.exped": () => void doExport(tIn, tOut, true), "r.q": addQueue,
      "r.nx": () => jump(1), "r.pv": () => jump(-1), "r.lp": click("#lpon"),
    }, { "r.clr": () => tIn !== null || tOut !== null, "r.prev": ready, "r.exp": ready, "r.exped": ready, "r.q": ready }),
    { id: "r.b10", group: L, label: "Reculer de 10 s", run: () => seekBy(-10) }, { id: "r.f10", group: L, label: "Avancer de 10 s", run: () => seekBy(10) },
    ...SPEEDS.map(speed),
    { id: "r.goin", group: C, label: "Aller au début du clip", kw: "point entree", when: () => tIn !== null, run: click("#goin") }, { id: "r.goout", group: C, label: "Aller à la fin du clip", kw: "point sortie", when: () => tOut !== null, run: click("#goout") },
    { id: "r.qgo", group: C, label: "Créer les clips de la file", when: () => queue.length > 0, run: () => void runBatch(queue).then(ok => { if (ok) { queue = []; drawQueue(); } }) },
    { id: "r.qclr", group: C, label: "Vider la file de clips", when: () => queue.length > 0, run: () => { queue = []; drawQueue(); } },
    ...[10, 15, 30, 60].map((n): Cmd => ({ id: "r.len" + n, group: C, label: `Sélectionner ${n} s autour du curseur`, kw: "duree rapide", run: click(`[data-len="${n}"]`) })),
    { id: "r.prec", group: C, label: "Découpe : basculer précis / rapide", kw: "image-clé reencodage", run: togglePrecise },
    { id: "r.loop", group: C, label: "Boucle de l'aperçu : activer / couper", run: click("#loopc") },
    { id: "r.vert", group: C, label: "Ouvrir dans l'éditeur 9:16", kw: "montage short tiktok", run: click("#vert") },
    { id: "r.all", group: M, label: "Tout clipper (moments visibles)", kw: "tous batch", run: click("#rall") }, { id: "r.allq", group: M, label: "Tout → file (moments visibles)", run: click("#rq") },
    ...ROLL_MODES.map(([k, l]): Cmd => ({ id: "r.roll." + k, group: M, label: `Marge : ${l}`, kw: "pre post avant apres", run: () => setRollMode(k) })),
    ...CHIPS.map(([c, l]): Cmd => ({ id: "r.chip." + c, group: M, label: `Afficher / masquer : ${l}`, kw: "filtre", run: click(`.chip[data-c="${c}"]`) })),
    { id: "r.zall", group: Z, label: "Zoom : voir toute la partie", run: click("#zall") }, { id: "r.zsel", group: Z, label: "Zoom : sur la sélection", run: click("#zsel") },
    { id: "r.zin", group: Z, label: "Zoom avant", run: click("#zin") }, { id: "r.zout", group: Z, label: "Zoom arrière", run: click("#zout") },
    ...LP_SIZES.map((n): Cmd => ({ id: "r.lp" + n, group: Z, label: `Vue précise : ± ${n / 2} s`, kw: "loupe largeur", run: () => { const e = document.querySelector<HTMLSelectElement>("#lpw"); if (e) { e.value = String(n); e.dispatchEvent(new Event("change")); } } })),
    { id: "r.mag", group: Z, label: "Aimant sur les moments forts : activer / couper", kw: "magnetisme snap", run: () => setMagnet(!magnet) },
    { id: "r.fav", group: L, label: "Partie : ajouter / retirer des favoris", kw: "etoile garder", run: click("#rfav") },
    { id: "r.back", group: "Aller à", label: "Retour aux parties", run: click("#back") },
  ]);
}

/* ---- Accessibilite : navigation clavier ---- */
const showKeys = () => openKeyHelp(isEditorOpen() ? "editor" : cur ? "replay" : "app");
document.addEventListener("keydown", e => {
  const tg = e.target as HTMLElement, typing = ["INPUT", "SELECT", "TEXTAREA"].includes(tg.tagName) || tg.isContentEditable;
  const dg = /^(?:Digit|Numpad)([1-6])$/.exec(e.code)?.[1] ?? (/^[1-6]$/.test(e.key) ? e.key : "");   // touche physique : sur clavier AZERTY, Alt+& ne produit jamais key "1"
  if (e.altKey && dg) { const k = prefs.nav.order.filter(x => x === "settings" || !prefs.nav.hidden.includes(x))[Number(dg) - 1]; if (k) { e.preventDefault(); go(k as Page); } }
  else if (e.key === "?" && !typing && !e.ctrlKey && !e.altKey) { e.preventDefault(); showKeys(); }
});
document.querySelector<HTMLElement>(".side")!.addEventListener("keydown", e => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...document.querySelectorAll<HTMLElement>(".nav:not([hidden])")], i = items.indexOf(document.activeElement as HTMLElement); if (i < 0) return;
  e.preventDefault(); items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
});
document.addEventListener("click", e => { if ((e.target as HTMLElement).id === "skip") { e.preventDefault(); $("#page").focus(); } });
window.addEventListener("pagehide", () => endDraft());

/* ---- Reprise apres plantage : brouillon d'une session non fermee proprement ---- */
async function recover() {
  try {
    for (const d of await invoke<{ video: string; saved_at: number }[]>("draft_list")) {
      const c = clips.find(x => x.path === d.video), g: Game | undefined = games.find(x => x.video === d.video) ?? (c && (await clipData(c) as Game));
      if (!g) { await invoke("draft_clear", { video: d.video }); continue; }
      const r = await confirmDialog({ title: "Reprendre ton montage ?", body: `La session précédente ne s'est pas fermée correctement. Un brouillon de <b>${esc(gname(g))}</b> a été retrouvé (${esc(new Date(d.saved_at).toLocaleString())}).`,
        note: "« Ignorer » supprime ce brouillon.", confirm: "Restaurer le brouillon" });
      const json = r.ok ? await invoke<string | null>("draft_load", { video: d.video }) : null;
      if (!r.ok || !json) { await invoke("draft_clear", { video: d.video }); if (r.ok) toast("Brouillon introuvable"); continue; }
      openEditor(c ? g : await fullGame(g), { toast, back: () => (c ? go("clips") : openGame(g)), changed: () => { refresh(); } }, 0, json); break;
    }
  } catch (e) { console.error(e); }
}

/* ---- Demarrage ---- */
async function refresh() {
  [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
  if (!cur && !isEditorOpen() && page !== "presets" && page !== "record" && page !== "settings") go(page);   // l'onglet Presets lit la bibliotheque lui-meme : ne pas interrompre une saisie
}
/** Avancement d'un lot de clips (tache de fond). */
function onBatch(e: { payload: BatchEv }) {
  const d = e.payload;
  if (d.path) { lastClip = { path: d.path, name: baseName(d.path) }; batchOk++; }
  if (jobRunning(BATCH)) jobUpdate(BATCH, { pct: d.total ? d.done / d.total : null, text: `${d.done} / ${d.total} terminé${plural(d.done)}${d.error ? " · 1 erreur" : ""}` });
  if (d.cancelled) {
    jobEnd(BATCH); notify(d.done ? `Annulé : ${batchOk} clip${plural(batchOk)} créé${plural(batchOk)} sur ${d.total}` : "Création annulée", { level: "info", acts: lastActs() });
    if (batchOk) void refresh();
    return;
  }
  if (d.error) notify(`Clip ${d.done}/${d.total} : ${d.error}`, { level: "err" });
  if (d.done >= d.total) {
    jobEnd(BATCH);
    notify(batchOk === d.total ? `${d.total} clip${plural(d.total)} créé${plural(d.total)}` : `${batchOk} clip${plural(batchOk)} créé${plural(batchOk)} sur ${d.total}`, { level: batchOk === d.total ? "ok" : "warn", acts: lastActs() });
    void refresh();
  } else if (!d.error) notify(`Clip ${d.done}/${d.total} créé…`, { level: "info", log: false, quiet: true });
}
wirePalette();
// les ecouteurs d'abord : la reprise d'une video interrompue peut finir tres tot apres le demarrage
initSound(); paintMute(); addEventListener("sound-prefs", paintMute);
$("#mutebtn").onclick = () => { setSound({ ...soundPrefs(), mute: !soundPrefs().mute }); paintMute(); if (page === "settings" && !cur) renderSettings(); };
$("#caprun").onclick = () => go("record");
void invoke<CapState | null>("cap_state").then(s => { if (s) onCap(s); }).catch(() => { /* hors de l'application */ });
void invoke<HlState | null>("hl_state").then(s => { if (s) onHl(s); }).catch(() => { /* hors de l'application */ });
const subs = Promise.all([
  listen<HlState>("hl-state", e => onHl(e.payload)), listen<Settled>("hl-done", e => { void refresh(); void onSettled(e.payload, hlHost); }),
  listen<CapState>("cap-state", e => onCap(e.payload)),
  listen<Mp4Item[]>("mp4-state", e => onMp4(e.payload)),
  listen<number>("import-progress", e => jobUpdate("import", { pct: e.payload, text: `Conversion en MP4 : ${Math.round(e.payload * 100)} %` })),
  listen("game-saved", refresh),
  listen<BatchEv>("clip-batch", onBatch),
  listen("audio-fallback", () => toast("Audio du jeu isolé indisponible : l'audio global a été enregistré.")),
  listen<{ recording: boolean; since: number }>("rec-state", e => setRec(e.payload)),
  listen<string>("rec-error", e => { toast(e.payload, [{ label: "Voir le diagnostic", run: () => showSection("#diag") }], "err"); void loadDiag(); }),
  listen<boolean>("auto-changed", e => {   // bascule depuis l'icone pres de l'horloge
    if (e.payload === auto) return;
    auto = settings.auto = e.payload; paintRec(); registerApp(); if (page === "settings" && !cur) renderSettings();
  }),
  listen<number>("recovered", e => { const n = e.payload; toast(`${n} partie${plural(n)} interrompue${plural(n)} récupérée${plural(n)}`, undefined, "ok"); void refresh(); }),
  listen<{ count: number; freed: string; ids?: string[] }>("cleanup", e => { const n = e.payload.count; e.payload.ids?.forEach(forgetEdits); toast(`Limite d'espace : ${n} ancienne${plural(n)} partie${plural(n)} supprimée${plural(n)} (${e.payload.freed} libérés)`, undefined, "info"); void refresh(); }),
]);
// les appels independants partent ensemble (listes, etat, preferences) : un seul aller-retour d'attente au lieu de quatre
const lists = Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
const [autoOn, cfg] = await Promise.all([invoke<boolean>("get_auto"), invoke<Settings>("get_settings"), loadPrefs()]);
auto = autoOn; settings = { ...settings, ...cfg };
[games, clips] = await lists;
go(page);
void invoke<Mp4Item[] | null>("mp4_state").then(l => { if (l?.length && !mp4.length) { mp4 = l; moveMedia(l); paintMp4(); } }).catch(() => { /* hors de l'application */ });
bindDrop(); void applyPar();
void recover(); void takeMontages(hlHost);
void invoke<boolean>("kb_azerty").then(a => { azertyKb = !!a; if (azertyKb && page === "settings" && !cur) renderSettings(); }).catch(() => { /* hors de l'application */ });
void invoke<{ recording: boolean; since: number } | null>("rec_state").then(st => { if (st) setRec(st); }).catch(() => {});
void loadDiag().then(d => {
  if (!d) return;
  if (unseenError(d)) {
    toast(`Un enregistrement a posé problème : ${d.last_error!.msg}`, [{ label: "Voir le diagnostic", run: () => showSection("#diag") }], "warn");
    localStorage.setItem("errSeen", String(d.last_error!.at));
  }
  if (!d.ffmpeg && !cur && !isEditorOpen()) repaint();   // bandeau « ffmpeg introuvable »
});
setTimeout(() => void autoBackup(), 5000);
// lecteur hors de vue (fenetre reduite / onglet masque) : pause, la boucle d'animation s'arrete d'elle-meme
document.addEventListener("visibilitychange", () => { if (document.hidden && v && !v.paused) v.pause(); });
await subs;
fetch("https://ddragon.leagueoflegends.com/api/versions.json").then(r => r.json())
  .then((vs: string[]) => { ddv = vs[0]; if (!cur && page === "games") renderGames(); }).catch(() => {});
