import { confirmDialog, contextMenu, inlineRename } from "./dialog";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openEditor, closeEditor, isEditorOpen, endDraft, EdGame } from "./editor";
import { indicator } from "./autosave";
import { label } from "./labels";
import { prefs, savePrefs, resetPrefs, loadPrefs, applyPrefs, setSize, defaults, NAVS, PANELS, SIZE_BOUNDS } from "./prefs";
import { mountShare, copyWithFeedback, linkFor } from "./share";
import "./style.css";

type Kind = "kill" | "death" | "assist" | "dragon" | "baron" | "herald" | "turret" | "inhibitor" | "multikill";
interface Ev { kind: Kind; game_time: number; video_time: number; mine: boolean; detail?: string | null; killer?: string | null; victim?: string | null }
interface Game { title?: string | null; id: string; video: string; started_at: number; duration: number; champion: string;
  kills: number; deaths: number; assists: number; result?: string | null; events: Ev[];
  players?: { name: string; champion: string; team: string }[]; my_team?: string | null }
interface ClipInfo { path: string; name: string; created: number; size: number; short: boolean }
type Page = "games" | "clips" | "editor" | "settings";

const LABEL: Record<Kind, string> = { kill: "Kill", death: "Mort", assist: "Assist", dragon: "Dragon", baron: "Baron",
  herald: "Héraut", turret: "Tourelle", inhibitor: "Inhibiteur", multikill: "Multikill" };
const CHIPS = [["k", "Kills"], ["d", "Morts"], ["a", "Assists"], ["o", "Objectifs"]] as const;
const cat = (k: Kind) => k === "kill" || k === "multikill" ? "k" : k === "death" ? "d" : k === "assist" ? "a" : "o";
const ICON = {
  games: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/><path d="M8 21h8"/></svg>',
  clips: '<svg viewBox="0 0 24 24"><path d="M4 4l16 16M4 20L20 4"/><circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/></svg>',
  editor: '<svg viewBox="0 0 24 24"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M10 9l4 3-4 3z"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/></svg>',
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
  const img = ddv ? `<img alt="" src="https://ddragon.leagueoflegends.com/cdn/${ddv}/img/champion/${champId(g.champion)}.png">` : "";
  return `<span class="av ${cls}">${esc(g.champion.charAt(0).toUpperCase())}${img}</span>`;
}
const fixImgs = (root: ParentNode) => root.querySelectorAll("img").forEach(i => (i.onerror = () => i.remove()));

/* ---- Etat ---- */
let games: Game[] = [], clips: ClipInfo[] = [], auto = true;
let page: Page = "games", cur: Game | null = null;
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
      <button class="nav" data-p="settings">${ICON.settings}Réglages</button>
      <span class="grow"></span>
      <div class="rec" id="rec"><span class="dot"></span><span id="rect"></span></div>
      ${indicator()}
    </nav>
    <main id="page" tabindex="-1"></main>
  </div>`;
document.querySelectorAll<HTMLElement>(".nav").forEach(b => (b.onclick = () => go(b.dataset.p as Page)));

function go(p: Page) {
  closeEditor();
  if (cur && v) { v.pause(); v.removeAttribute("src"); v.load(); }
  if (document.fullscreenElement) document.exitFullscreen();
  page = p; cur = null;
  document.querySelectorAll<HTMLElement>(".nav").forEach(b => b.classList.toggle("on", b.dataset.p === p));
  $("#rec").classList.toggle("on", auto);
  $("#rect").textContent = auto ? "Enregistrement auto activé" : "Enregistrement auto coupé";
  if (p === "games") renderGames(); else if (p === "clips") renderClips(); else if (p === "editor") renderEditorHome(); else renderSettings();
}

/* ---- Page Parties ---- */
function renderGames() {
  const pg = $("#page");
  if (!games.length) {
    pg.innerHTML = `<div class="empty"><b>Aucune partie pour l'instant</b>Lance League of Legends : l'enregistrement démarre tout seul au début de la partie et s'arrête à la fin.</div>`;
    return;
  }
  const wins = games.filter(g => g.result === "Win").length, decided = games.filter(g => g.result).length;
  const K = games.reduce((s, g) => s + g.kills, 0), D = games.reduce((s, g) => s + g.deaths, 0), A = games.reduce((s, g) => s + g.assists, 0);
  const total = games.reduce((s, g) => s + g.duration, 0);
  pg.innerHTML = `
    <h1>Tes parties</h1><p class="sub">Clique sur une partie pour la revoir et créer un clip.</p>
    <div class="stats">
      <div class="stat"><b>${games.length}</b><span>Parties enregistrées</span></div>
      <div class="stat win"><b>${decided ? Math.round((wins / decided) * 100) : 0}%</b><span>Victoires</span></div>
      <div class="stat"><b>${((K + A) / Math.max(1, D)).toFixed(2)}</b><span>KDA moyen</span></div>
      <div class="stat"><b>${(total / 3600).toFixed(1)} h</b><span>De vidéo</span></div>
    </div>
    <div class="rows">${games.map(g => `
      <div class="row ${rc(g)}" role="button" tabindex="0" data-id="${esc(g.id)}">
        <span class="bar"></span>${avatar(g)}
        <span class="name"><b title="Double-clic pour renommer">${esc(gname(g))}</b><small>${when(g.started_at)}${g.title ? " · " + esc(g.champion) : ""}</small></span>
        <span class="res ${rc(g)}">${rt(g)}</span>
        <span class="n right">${fmt(g.duration)}</span>
        <span class="kda right">${g.kills} / ${g.deaths} / ${g.assists}<small>${g.events.filter(e => e.kind === "kill").length} kills</small></span>
        ${ACTS("la partie")}
      </div>`).join("")}</div>`;
  fixImgs(pg);
  pg.querySelectorAll<HTMLElement>(".row").forEach(r => {
    const g = games.find(x => x.id === r.dataset.id)!;
    r.onclick = () => openGame(g);
    r.onkeydown = e => { if (e.key === "Enter" && e.target === r) openGame(g); };
    r.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDelete(g); };
    r.addEventListener("keydown", e => { if (e.key === "Delete" && e.target === r) askDelete(g); });
    wireRename(r, () => renameGameUi(r, g));
    r.oncontextmenu = e => contextMenu(e, [{ label: "Ouvrir", run: () => openGame(g) }, { label: "Renommer", run: () => renameGameUi(r, g) }, { label: "Supprimer la partie…", danger: true, run: () => askDelete(g) }]);
  });
}

const PENCIL = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z M14.5 7.5l3 3"/></svg>';
/** Crayon (renommer) + poubelle (supprimer), visibles au survol. */
const ACTS = (what: string) => `<span class="racts"><button class="edt" title="Renommer ${what} (F2)" aria-label="Renommer ${what}">${PENCIL}</button><button class="del" title="Supprimer ${what}" aria-label="Supprimer ${what}">${TRASH}</button></span>`;
const gname = (g: { title?: string | null; champion: string }) => g.title || g.champion;
const stem = (n: string) => n.replace(/\.mp4$/i, "");
const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const TRASH = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

/* ---- Renommage (crayon, double-clic sur le titre, clic droit, F2) ---- */
/** Les retouches d'editeur d'un clip sont rangees sous son nom de fichier : on les suit quand il change. */
function moveEdits(from: string, to: string) {
  for (const p of ["vcomp:", "vacts:"]) { const v = localStorage.getItem(p + from); if (v !== null) { localStorage.setItem(p + to, v); localStorage.removeItem(p + from); } }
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
/** Oublie les retouches d'editeur d'une video supprimee (composition, actions). */
const forgetEdits = (id: string) => { for (const k of [`vcomp:${id}`, `vacts:${id}`]) localStorage.removeItem(k); };
/** Redessine la vue affichee (Replays, Clips ou accueil de l'Edition). */
function repaint() {
  if (page === "games") renderGames(); else if (page === "clips") renderClips(); else if (page === "editor" && !isEditorOpen()) void renderEditorHome();
}
async function askDelete(g: Game) {
  const r = await confirmDialog({
    title: "Supprimer cette partie ?", body: `<b>${esc(gname(g))}</b> · ${when(g.started_at)} · ${g.kills} / ${g.deaths} / ${g.assists}`,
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
const FPS = 60;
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
let vw = { a: 0, b: 1 };                    // fenetre visible de la timeline (zoom)
let previewing = false, dragging = false, dragMode: "" | "scrub" | "in" | "out" = "", pend: number | null = null;
let precise = localStorage.getItem("precise") === "1", loopPrev = localStorage.getItem("loop") !== "0";
const px = (t: number) => (t - vw.a) / Math.max(0.001, vw.b - vw.a);
const fmtp = (t: number) => { const c = Math.round(Math.max(0, t) * 100); return `${Math.floor(c / 6000)}:${String(Math.floor((c % 6000) / 100)).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`; };

let uiTxt = "", uiW = "";   // le DOM n'est touche que si la valeur a change (pas de reflow inutile pendant la lecture)
const ui = (t = v.currentTime) => {
  const tx = `${fmt(t)} / ${fmt(dur())}`, w = `${clamp(px(t), 0, 1) * 100}%`;
  if (tx !== uiTxt) { uiTxt = tx; $("#time").textContent = tx; }
  if (w !== uiW) { uiW = w; $("#prog").style.width = w; }
};
const redraw = () => { drawMarks(); drawTrim(); ui(); };

function openGame(g: Game) {
  cur = g; tIn = tOut = null; previewing = false; vw = { a: 0, b: g.duration || 1 };
  const pg = $("#page");
  const nudgeRow = (w: "in" | "out", name: string) => `
    <div class="trow"><b>${name}</b><span class="tv" id="t${w}">—</span>
      <button class="btn s" data-n="${w}:-1">−1 s</button><button class="btn s" data-n="${w}:-f">−1 img</button>
      <button class="btn s" data-n="${w}:f">+1 img</button><button class="btn s" data-n="${w}:1">+1 s</button>
      <span class="sp"></span><button class="btn s" id="go${w}">Aller au point</button><button class="btn s" id="set${w}">Définir ici (${w === "in" ? "I" : "O"})</button></div>`;
  pg.innerHTML = `
    <button class="back" id="back">← Retour aux parties</button>
    <div class="head">${avatar(g, "sm")}<h1 title="Double-clic pour renommer">${esc(gname(g))}</h1>
      <button class="btn s" id="pnl" title="Afficher / masquer les panneaux">Panneaux ▾</button><span class="kda">${g.kills} / ${g.deaths} / ${g.assists}</span><span class="res ${rc(g)}">${rt(g)}</span></div>
    <div class="detail">
      <section>
        <div class="pc" id="pc">
          <div class="vwrap">
            <video id="v" preload="auto"></video>
            <button class="bigplay" id="bigplay" title="Lecture (Espace)" aria-label="Lecture"></button>
            <div class="vload" id="vload" hidden><i></i><span>Chargement…</span></div>
            <div class="verr" id="verr" hidden><b>Lecture impossible</b><span id="verrt"></span><button class="btn pri" id="vretry">Réessayer</button></div>
          </div>
          <div class="ctl">
            <div id="tl"><div id="trim"><span class="th l" title="Début du clip"></span><span class="th r" title="Fin du clip"></span></div><div id="prog"></div><div id="marks"></div><div id="hov" hidden></div></div>
            <div class="crow">
              <button class="ib" id="play" title="Lecture / Pause (Espace)" aria-label="Lecture / Pause"></button>
              <button class="ib" id="b5" title="Reculer de 5 s (←)" aria-label="Reculer de 5 secondes">${I.b5}</button>
              <button class="ib" id="bk" title="Image précédente (Maj+←)" aria-label="Image précédente">${I.bk}</button>
              <button class="ib" id="fw" title="Image suivante (Maj+→)" aria-label="Image suivante">${I.fw}</button>
              <button class="ib" id="f5" title="Avancer de 5 s (→)" aria-label="Avancer de 5 secondes">${I.f5}</button>
              <span id="time">0:00 / ${fmt(g.duration)}</span><span class="sp"></span>
              <select id="spd" title="Vitesse de lecture" aria-label="Vitesse">${SPEEDS.map(x => `<option value="${x}"${x === 1 ? " selected" : ""}>${x}×</option>`).join("")}</select>
              <button class="ib" id="mute" title="Muet (M)" aria-label="Muet"></button>
              <input id="vol" type="range" min="0" max="1" step="0.01" aria-label="Volume">
              <button class="ib" id="fs" title="Plein écran (F)" aria-label="Plein écran">${I.fs}</button>
            </div>
          </div>
        </div>
        <div class="zrow"><span class="mu">Zoom de la timeline</span>
          <button class="btn s" id="zout">−</button><button class="btn s" id="zin">+</button>
          <button class="btn s" id="zall">Tout</button><button class="btn s" id="zsel">Sur le clip</button>
          <span class="sp"></span><div class="ctrl" style="margin:0">${CHIPS.map(([c, l]) => `<button class="chip ${shown.has(c) ? "on" : ""}" data-c="${c}">${l}</button>`).join("")}</div></div>
        <div class="trim">
          ${nudgeRow("in", "Début")}${nudgeRow("out", "Fin")}
          <div class="trow"><span>Durée <b id="tdur" class="tv">—</b></span><span class="sp"></span>
            <label class="chk"><input type="checkbox" id="loopc"> Boucle</label>
            <button class="btn" id="prev">Aperçu (P)</button>
            <div class="seg" title="Rapide : instantané, coupe sur image-clé (~0,5 s). Précis : ré-encodage, coupe à l'image près.">
              <button data-pm="0">Rapide</button><button data-pm="1">Précis</button></div>
            <button class="btn" id="vert">Éditeur 9:16</button>
            <button class="btn pri" id="export">Créer le clip</button></div>
        </div>
        <p class="hint">Molette sur la timeline = zoom · glisse les poignées bleues · I / O début / fin · P aperçu · E créer · Espace lecture · ← → ±5 s · Maj+← → image par image · ↑ ↓ volume · F plein écran · N B moment suivant / précédent</p>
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

  v = $<HTMLVideoElement>("#v");
  v.src = convertFileSrc(g.video);
  const pc = $("#pc"), tl = $("#tl"), vol = $<HTMLInputElement>("#vol"), spd = $<HTMLSelectElement>("#spd");

  /* lecture + apercu de la selection */
  const icon = () => { $("#play").innerHTML = v.paused ? I.play : I.pause; $("#bigplay").innerHTML = I.play; $("#bigplay").classList.toggle("show", v.paused && $("#verr").hidden); };
  const setLoad = (on: boolean) => { $("#vload").hidden = !on; };
  const showErr = (msg: string) => { $("#verrt").textContent = msg; $("#verr").hidden = false; setLoad(false); icon(); };
  v.onwaiting = v.onloadstart = () => { if (!v.paused || v.readyState < 2) setLoad(true); };
  v.oncanplay = v.onplaying = () => { setLoad(false); $("#verr").hidden = true; icon(); };
  v.onerror = () => showErr(v.error?.code === 4 ? "Fichier vidéo introuvable ou format non pris en charge." : v.error?.code === 3 ? "La vidéo est corrompue ou incomplète." : "Erreur de lecture de la vidéo.");
  $("#vretry").onclick = () => { $("#verr").hidden = true; setLoad(true); v.load(); };
  setLoad(true);
  let raf = 0;
  const loop = () => {
    ui(); follow();
    if (previewing && tOut !== null && v.currentTime >= tOut) {
      if (loopPrev) v.currentTime = tIn ?? 0; else { previewing = false; v.pause(); }
    }
    raf = v.paused ? 0 : requestAnimationFrame(loop);
  };
  v.onplay = () => { icon(); cancelAnimationFrame(raf); raf = requestAnimationFrame(loop); };
  v.onpause = () => { icon(); ui(); if (!dragging) previewing = false; };
  v.onseeked = v.onloadedmetadata = v.ontimeupdate = () => { if (!dragging) ui(); };
  icon();
  $("#play").onclick = togglePlay; $("#bigplay").onclick = togglePlay; v.onclick = togglePlay;
  $("#b5").onclick = () => skip(-5); $("#f5").onclick = () => skip(5); v.ondblclick = toggleFs; $("#fs").onclick = toggleFs;
  $("#bk").onclick = () => step(-1); $("#fw").onclick = () => step(1);

  /* volume (memorise) et vitesse */
  vol.oninput = () => { volume = Number(vol.value); muted = false; save(); applyVolume(); };
  vol.onchange = () => vol.blur();
  $("#mute").onclick = toggleMute; applyVolume();
  spd.onchange = () => { v.playbackRate = Number(spd.value); spd.blur(); };

  /* timeline : scrubbing fluide, poignees de debut / fin, zoom molette */
  const tAtX = (x: number) => { const r = tl.getBoundingClientRect(); return vw.a + clamp((x - r.left) / r.width, 0, 1) * (vw.b - vw.a); };
  const mv = (e: PointerEvent) => {
    const t = tAtX(e.clientX);
    if (dragMode === "in") { tIn = clamp(t, 0, (tOut ?? dur()) - 0.05); pend = tIn; drawTrim(); }
    else if (dragMode === "out") { tOut = clamp(t, (tIn ?? 0) + 0.05, dur()); pend = Math.max(0, tOut - 1 / FPS); drawTrim(); }
    else pend = t;
    ui(pend ?? t); requestAnimationFrame(pump);
  };
  tl.onpointerdown = e => {
    const tg = e.target as HTMLElement; if (tg.closest(".mk")) return;
    dragging = true; previewing = false;
    dragMode = tg.classList.contains("th") ? (tg.classList.contains("l") ? "in" : "out") : "scrub";
    tl.setPointerCapture(e.pointerId); mv(e);
  };
  const hov = $("#hov");
  tl.onpointermove = e => {
    if (dragging) mv(e);
    const t = tAtX(e.clientX), r = tl.getBoundingClientRect(), near = visible().find(x => Math.abs(px(x.video_time) - px(t)) * r.width < 6);
    hov.hidden = false; hov.style.left = `${clamp(e.clientX - r.left, 24, r.width - 24)}px`; hov.textContent = `${fmt(t)}${near ? " · " + label(cur!, near).title : ""}`;
  };
  tl.onpointerleave = () => { hov.hidden = true; };
  tl.onpointerup = tl.onpointercancel = () => { dragging = false; dragMode = ""; };
  tl.onwheel = e => { e.preventDefault(); zoomBy(e.deltaY < 0 ? 0.8 : 1.25, tAtX(e.clientX)); };
  $("#zin").onclick = () => zoomBy(0.6, v.currentTime); $("#zout").onclick = () => zoomBy(1.6, v.currentTime);
  $("#zall").onclick = () => { vw = { a: 0, b: dur() }; redraw(); }; $("#zsel").onclick = zoomSel;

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
  $("#goin").onclick = () => { if (tIn !== null) { v.pause(); v.currentTime = tIn; } };
  $("#goout").onclick = () => { if (tOut !== null) { v.pause(); v.currentTime = Math.max(0, tOut - 1 / FPS); } };
  $("#prev").onclick = startPreview;
  const lc = $<HTMLInputElement>("#loopc"); lc.checked = loopPrev;
  lc.onchange = () => { loopPrev = lc.checked; localStorage.setItem("loop", loopPrev ? "1" : "0"); };
  const pm = () => document.querySelectorAll<HTMLElement>("[data-pm]").forEach(b => b.classList.toggle("on", (b.dataset.pm === "1") === precise));
  document.querySelectorAll<HTMLElement>("[data-pm]").forEach(b => (b.onclick = () => { precise = b.dataset.pm === "1"; localStorage.setItem("precise", precise ? "1" : "0"); pm(); }));
  pm();
  $("#export").onclick = () => doExport();
  $("#vert").onclick = () => {
    const t = v.currentTime; v.pause(); v.removeAttribute("src"); v.load(); cur = null;
    openEditor(g as EdGame, { toast, back: () => openGame(g), changed: () => { refresh(); } }, tIn ?? Math.max(0, t - 8));
  };
  drawMarks(); drawEvents(); drawTrim();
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
function skip(d: number) { v.currentTime = clamp(v.currentTime + d, 0, dur()); }
function togglePlay() { v.paused ? v.play() : v.pause(); }
function toggleMute() { muted = !muted; save(); applyVolume(); }
function toggleFs() { const pc = $("#pc"); document.fullscreenElement ? document.exitFullscreen() : pc.requestFullscreen(); }
function step(n: number) { v.pause(); v.currentTime = clamp(v.currentTime + n / FPS, 0, dur()); }
function seekBy(d: number) { v.currentTime = clamp(v.currentTime + d, 0, dur()); }
function jump(dir: 1 | -1) {
  const evs = visible(), t = v.currentTime;
  const e = dir === 1 ? evs.find(x => x.video_time - 3 > t + 0.5) : [...evs].reverse().find(x => x.video_time - 3 < t - 1.5);
  if (e) v.currentTime = Math.max(0, e.video_time - 3);
}

/* zoom de la timeline */
function zoomBy(f: number, pivot: number) {
  const len = vw.b - vw.a, nl = clamp(len * f, Math.min(5, dur()), dur());
  const a = clamp(pivot - (pivot - vw.a) * (nl / len), 0, dur() - nl);
  vw = { a, b: a + nl }; redraw();
}
function zoomSel() {
  if (tIn === null || tOut === null) return toast("Place d'abord un début et une fin.");
  const pad = Math.max(2, (tOut - tIn) * 0.25);
  const a = clamp(tIn - pad, 0, dur()), b = clamp(tOut + pad, 0, dur());
  vw = { a, b: Math.max(b, a + 1) }; redraw();
}
function follow() {
  if (v.paused || vw.b - vw.a >= dur() - 0.01) return;
  const t = v.currentTime;
  if (t < vw.a || t > vw.b) { const len = vw.b - vw.a, a = clamp(t - len * 0.15, 0, dur() - len); vw = { a, b: a + len }; redraw(); }
}

/* points d'entree / sortie */
function setIn() { tIn = v.currentTime; if (tOut !== null && tOut <= tIn) tOut = null; drawTrim(); }
function setOut() { tOut = v.currentTime; if (tIn !== null && tIn >= tOut) tIn = null; drawTrim(); }
function nudge(w: "in" | "out", d: number) {
  v.pause(); previewing = false;
  if (w === "in") { tIn = clamp((tIn ?? v.currentTime) + d, 0, (tOut ?? dur()) - 0.05); v.currentTime = tIn; }
  else { tOut = clamp((tOut ?? v.currentTime) + d, (tIn ?? 0) + 0.05, dur()); v.currentTime = Math.max(0, tOut - 1 / FPS); }
  drawTrim();
}
function startPreview() {
  if (tIn === null || tOut === null) return toast("Place un début (I) et une fin (O) pour lancer l'aperçu.");
  previewing = true; v.currentTime = tIn; v.play();
}
/** Pre / post-roll des clips (s), memorises. */
const roll = { pre: Number(localStorage.getItem("roll:pre") ?? 8) || 8, post: Number(localStorage.getItem("roll:post") ?? 4) || 4 };
const rollSet = (k: "pre" | "post", n: number) => { roll[k] = clamp(Number.isFinite(n) ? n : roll[k], 0, 60); try { localStorage.setItem("roll:" + k, String(roll[k])); } catch { /* stockage indisponible */ } };
function selectAround(t: number) {   // bouton "Clip" d'un moment fort : selectionne, zoome, lance l'apercu
  tIn = Math.max(0, t - roll.pre); tOut = Math.min(dur(), t + roll.post);
  zoomSel(); startPreview();
}

const tip = (e: Ev) => { const l = label(cur!, e); return `${l.title}${l.sub ? " · " + l.sub : ""} · ${fmt(e.video_time)}`; };

function drawMarks() {
  $("#marks").innerHTML = visible().filter(e => px(e.video_time) >= -0.01 && px(e.video_time) <= 1.01).map(e =>
    `<button class="mk ${cat(e.kind)}${e.mine ? "" : " dim"}" style="left:${px(e.video_time) * 100}%" data-t="${e.video_time}" title="${esc(tip(e))}"></button>`).join("");
  document.querySelectorAll<HTMLElement>(".mk").forEach(m => (m.onclick = () => { v.currentTime = Math.max(0, Number(m.dataset.t) - 3); }));
}

function drawEvents() {
  const evs = visible();
  $("#evs").innerHTML = `<h3>Moments forts (${evs.length})</h3>
    <input id="evq" class="evq" type="search" placeholder="Filtrer les moments…" value="${esc(evQ)}" aria-label="Filtrer les moments forts">
    <div class="rollbar" title="Marge ajoutée avant / après chaque moment"><label>Avant <input id="rpre" type="number" min="0" max="60" step="1" value="${roll.pre}"> s</label>
      <label>Après <input id="rpost" type="number" min="0" max="60" step="1" value="${roll.post}"> s</label>
      <button class="btn s" id="rall" ${evs.length ? "" : "disabled"} title="Crée un clip par moment (les plages qui se chevauchent sont fusionnées), en tâche de fond">Tout clipper</button></div>` + (evs.length ? evs.map((e, i) => {
    const l = label(cur!, e);
    return `<div class="ev ${cat(e.kind)}"><i></i>
      <button class="go" data-i="${i}"><b>${esc(l.title)}</b>${l.sub ? `<small>${esc(l.sub)}</small>` : ""}</button>
      <span class="t">${fmt(e.video_time)}</span>
      <button class="clipit" data-i="${i}" title="Sélectionne 8 s avant et 4 s après, puis lance l'aperçu">Clip</button>
    </div>`;
  }).join("") : `<div class="evempty">${evQ ? "Aucun moment ne correspond à « " + esc(evQ) + " »." : "Aucun moment fort avec ces filtres."}<br><small>${evQ ? "Efface la recherche ou" : "Active"} une autre catégorie (Kills, Morts, Assists, Objectifs).</small></div>`);
  const q = $<HTMLInputElement>("#evq"); q.oninput = () => { evQ = q.value.trim().toLowerCase(); const p = q.selectionStart; drawEvents(); drawMarks(); const q2 = $<HTMLInputElement>("#evq"); q2.focus(); q2.setSelectionRange(p, p); };
  $<HTMLInputElement>("#rpre").onchange = e => rollSet("pre", Number((e.target as HTMLInputElement).value));
  $<HTMLInputElement>("#rpost").onchange = e => rollSet("post", Number((e.target as HTMLInputElement).value));
  $("#rall").onclick = async () => {
    if (!cur) return;
    try { const n = await invoke<number>("export_clips", { video: cur.video, ranges: evs.map(e => ({ start: e.video_time, end: e.video_time })), pre: roll.pre, post: roll.post, dur: dur(), precise });
      toast(`${n} clip${n > 1 ? "s" : ""} en file (tâche de fond)…`); } catch (e) { toast("Échec : " + String(e)); }
  };
  document.querySelectorAll<HTMLElement>(".ev .go").forEach(b => (b.onclick = () => { v.currentTime = Math.max(0, evs[+b.dataset.i!].video_time - 3); v.play(); }));
  document.querySelectorAll<HTMLElement>(".ev .clipit").forEach(b => (b.onclick = () => selectAround(evs[+b.dataset.i!].video_time)));
}

function drawTrim() {
  const el = $("#trim"), d = dur();
  $("#tin").textContent = tIn === null ? "—" : fmtp(tIn);
  $("#tout").textContent = tOut === null ? "—" : fmtp(tOut);
  $("#tdur").textContent = tIn !== null && tOut !== null ? `${(tOut - tIn).toFixed(2)} s` : "—";
  if (tIn === null && tOut === null) { el.style.display = "none"; return; }
  const a = px(tIn ?? 0), b = px(tOut ?? d);
  el.style.display = "block"; el.style.left = `${a * 100}%`; el.style.width = `${(b - a) * 100}%`;
}

async function doExport(a = tIn, b = tOut) {
  if (!cur || a === null || b === null || b <= a) return toast("Place un début (I) et une fin (O) avant de créer le clip.");
  const btn = document.querySelector<HTMLButtonElement>("#export"); if (btn) btn.disabled = true;
  if (precise) toast("Export précis en cours…");
  try {
    const path = await invoke<string>("export_clip", { video: cur.video, start: a, end: b, precise });
    toast(precise ? "Clip précis créé" : "Clip créé", path);
    refresh(); // disponible tout de suite dans les onglets Clips et Editeur
  } catch (e) { toast("Échec du clip : " + String(e)); }
  if (btn) btn.disabled = false;
}

/* ---- Page Clips ---- */
function renderClips() {
  const pg = $("#page");
  pg.innerHTML = `<h1>Tes clips</h1><p class="sub">Les clips créés depuis tes parties.</p>` + (clips.length
    ? `<div class="rows">${clips.map((c, i) => `
        <div class="row clip" role="button" tabindex="0" data-i="${i}" style="grid-template-columns:4px 1fr 110px 90px 70px">
          <span class="bar" style="background:var(--ac)"></span>
          <span class="name"><b title="Double-clic pour renommer">${esc(stem(c.name))}</b><small>${when(c.created)}${c.short ? " · Short 9:16" : ""}</small></span>
          <span class="right">${mo(c.size)}</span><span class="right" style="color:var(--ac2)">Lire</span>
          ${ACTS("le clip")}
        </div>`).join("")}</div>`
    : `<div class="empty"><b>Pas encore de clip</b>Ouvre une partie, puis clique sur « Clip » à côté d'un moment fort.</div>`);
  pg.querySelectorAll<HTMLElement>(".row.clip").forEach(r => {
    const c = clips[+r.dataset.i!];
    r.onclick = () => playClip(c);
    r.onkeydown = e => { if (e.target !== r) return; if (e.key === "Enter") playClip(c); else if (e.key === "Delete") askDeleteClip(c); };
    r.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDeleteClip(c); };
    wireRename(r, () => renameClipUi(r, c));
    r.oncontextmenu = e => contextMenu(e, [{ label: "Lire", run: () => playClip(c) }, { label: "Renommer", run: () => renameClipUi(r, c) }, { label: `Préparer pour Discord (≤ ${prefs.share.limit_mb} Mo)`, run: () => playClip(c, true) }, { label: "Copier le lien", run: async () => { toast((await copyWithFeedback(null, linkFor(c.path, c.name, prefs.share))) ? "Lien copié dans le presse-papiers" : "Copie impossible"); } }, { label: "Afficher le fichier", run: () => void invoke("reveal", { path: c.path }) }, { label: "Supprimer le clip…", danger: true, run: () => askDeleteClip(c) }]);
  });
}
function playClip(c: ClipInfo, share = false) {
  const m = document.createElement("div");
  m.className = "modal";
  m.innerHTML = `<div class="box"><div class="top"><b>${esc(c.name)}</b>
    <span><button class="btn" id="mr">Afficher le fichier</button> <button class="btn" id="mc">Fermer</button></span></div>
    <video controls autoplay src="${convertFileSrc(c.path)}"></video><div id="shr"></div></div>`;
  const stopShare = mountShare(m.querySelector<HTMLElement>("#shr")!, c, share);
  const close = () => { stopShare(); m.remove(); };
  m.onclick = e => { if (e.target === m) close(); };
  document.body.appendChild(m);
  m.querySelector<HTMLElement>("#mc")!.onclick = close;
  m.querySelector<HTMLElement>("#mr")!.onclick = () => invoke("reveal", { path: c.path });
}

/* ---- Page Editeur : choix de la video source ---- */
async function renderEditorHome() {
  [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
  if (page !== "editor" || isEditorOpen()) return;
  const pg = $("#page"), src = clips.filter(c => !c.short);
  const ctx = { toast, back: () => go("editor"), changed: () => { refresh(); } };
  pg.innerHTML = `<h1>Éditeur vertical</h1>
    <p class="sub">Choisis une vidéo : elle s'ouvre dans l'éditeur 9:16 (recadrage, sous-titres, export TikTok / Shorts / Reels).</p>
    <h3 class="sec">Clips (${src.length})</h3>
    ${src.length ? `<div class="rows">${src.map((c, i) => `
      <div class="row" role="button" tabindex="0" data-c="${i}" style="grid-template-columns:4px 1fr 100px 90px 70px">
        <span class="bar" style="background:var(--ac)"></span>
        <span class="name"><b title="Double-clic pour renommer">${esc(stem(c.name))}</b><small>${when(c.created)}</small></span>
        <span class="right">${mo(c.size)}</span><span class="right" style="color:var(--ac2)">Éditer</span>
        ${ACTS("le clip")}
      </div>`).join("")}</div>` : `<p class="hint">Aucun clip. Crée-en depuis une partie : il apparaîtra ici automatiquement.</p>`}
    <h3 class="sec">Parties enregistrées (${games.length})</h3>
    ${games.length ? `<div class="rows">${games.map((g, i) => `
      <div class="row ${rc(g)}" role="button" tabindex="0" data-g="${i}" style="grid-template-columns:4px 48px 1fr 100px 90px 70px">
        <span class="bar"></span>${avatar(g)}
        <span class="name"><b title="Double-clic pour renommer">${esc(gname(g))}</b><small>${when(g.started_at)}${g.title ? " · " + esc(g.champion) : ""}</small></span>
        <span class="right">${fmt(g.duration)}</span><span class="right" style="color:var(--ac2)">Éditer</span>
        ${ACTS("la partie")}
      </div>`).join("")}</div>` : `<p class="hint">Aucune partie enregistrée pour l'instant.</p>`}`;
  fixImgs(pg);
  pg.querySelectorAll<HTMLElement>("[data-c]").forEach(b => {
    const c = src[+b.dataset.c!];
    // un clip cree par l'app est accompagne des donnees de sa partie (touches, objets, vie, evenements) : la frise d'actions s'affiche des l'ouverture
    const edit = async () => {
      const meta = await invoke<EdGame | null>("clip_meta", { path: c.path }).catch(() => null);
      openEditor({ events: [], ...(meta ?? {}), id: c.name, video: c.path, duration: 0, champion: meta?.champion || stem(c.name), title: stem(c.name) } as EdGame, ctx, 0);
    };
    b.onclick = edit;
    b.onkeydown = e => { if (e.target !== b) return; if (e.key === "Enter") edit(); else if (e.key === "Delete") askDeleteClip(c); };
    b.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDeleteClip(c); };
    wireRename(b, () => renameClipUi(b, c));
    b.oncontextmenu = e => contextMenu(e, [{ label: "Éditer", run: edit }, { label: "Renommer", run: () => renameClipUi(b, c) }, { label: "Supprimer le clip…", danger: true, run: () => askDeleteClip(c) }]);
  });
  pg.querySelectorAll<HTMLElement>("[data-g]").forEach(b => {
    const g = games[+b.dataset.g!], k = g.events.find(e => e.mine && e.kind === "kill");
    const edit = () => openEditor(g, ctx, Math.max(0, (k?.video_time ?? 12) - 12));
    b.onclick = edit;
    b.onkeydown = e => { if (e.target !== b) return; if (e.key === "Enter") edit(); else if (e.key === "Delete") askDelete(g); };
    b.querySelector<HTMLElement>(".del")!.onclick = e => { e.stopPropagation(); askDelete(g); };
    wireRename(b, () => renameGameUi(b, g));
    b.oncontextmenu = e => contextMenu(e, [{ label: "Éditer", run: edit }, { label: "Renommer", run: () => renameGameUi(b, g) }, { label: "Supprimer la partie…", danger: true, run: () => askDelete(g) }]);
  });
}

/* ---- Page Reglages ---- */
interface Settings { audio: "game" | "global"; colors: "exact" | "fast"; capture: "window" | "screen" }
let settings: Settings = { audio: "game", colors: "exact", capture: "window" };
const ENC: Record<string, string> = { Nvenc: "NVIDIA NVENC", Amf: "AMD AMF", Qsv: "Intel QuickSync", Software: "Processeur (x264)" };
const seg = (k: keyof Settings, opts: [string, string][]) =>
  `<div class="seg" data-k="${k}">${opts.map(([val, l]) => `<button data-v="${val}" class="${settings[k] === val ? "on" : ""}">${l}</button>`).join("")}</div>`;

async function renderSettings() {
  const pg = $("#page");
  const st = await invoke<{ encoder: string | null; window_capture: boolean | null }>("get_status");
  pg.innerHTML = `<h1>Réglages</h1><p class="sub">Les changements s'appliquent dès la prochaine partie, sans redémarrer l'app.</p>
    <div class="card">
      <div class="set"><div><b>Enregistrement automatique</b><small>Filme chaque partie dès qu'elle commence.</small></div>
        <button class="switch ${auto ? "on" : ""}" id="sw" aria-label="Enregistrement automatique" aria-pressed="${auto}"></button></div>
      <div class="set"><div><b>Source audio</b><small>« Jeu uniquement » ignore Discord, le navigateur et les autres sons.</small></div>
        ${seg("audio", [["game", "Jeu uniquement"], ["global", "Audio du PC"]])}</div>
      <div class="set"><div><b>Zone capturée</b><small>La fenêtre du jeu seule, ou l'écran entier.</small></div>
        ${seg("capture", [["window", "Fenêtre du jeu"], ["screen", "Écran entier"]])}</div>
      <div class="set"><div><b>Couleurs</b><small>« Exactes » : conversion Rec.709 précise (léger coût CPU). « Rapide » : tout sur le GPU.</small></div>
        ${seg("colors", [["exact", "Exactes"], ["fast", "Rapide (GPU)"]])}</div>
      <div class="set"><div><b>Dossier des vidéos</b><small>Dans Vidéos\\LoLClip</small></div>
        <button class="btn" id="fold">Ouvrir</button></div>
    </div>
    <div class="card"><div class="set"><div><b>État de la capture</b>
      <small>Encodeur : ${st.encoder ? ENC[st.encoder] ?? st.encoder : "détection en cours…"}<br>
      Capture de la fenêtre du jeu : ${st.window_capture === null ? "vérification…" : st.window_capture ? "disponible" : "indisponible (l'écran entier sera utilisé)"}</small></div></div></div>
    <div class="card" id="uic">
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
    <div class="card" id="a11y">
      <div class="set"><div><b>Échelle de l'interface</b><small>Agrandit ou réduit tout (texte compris) : ${prefs.a11y.scale} %.</small></div>
        <input type="range" id="asc" min="80" max="160" step="10" value="${prefs.a11y.scale}" aria-label="Échelle de l'interface" style="width:180px"></div>
      <div class="set"><div><b>Contraste</b><small>« Élevé » : fond noir/blanc pur, bordures nettes.</small></div>
        <div class="seg" data-a="contrast">${[["normal", "Normal"], ["high", "Élevé"]].map(([v2, l]) => `<button data-v="${v2}" class="${prefs.a11y.contrast === v2 ? "on" : ""}">${l}</button>`).join("")}</div></div>
      <div class="set"><div><b>Couleur d'accent</b><small>Boutons, sélection, focus.</small></div>
        <span><input type="color" id="aac" value="${prefs.a11y.accent || "#5b8cff"}" aria-label="Couleur d'accent" style="width:44px;height:32px;padding:2px"> <button class="btn s" id="aacr">Par défaut</button></span></div>
      ${[["big_targets", "Grandes cibles cliquables", "Boutons et lignes de 44 px minimum."], ["thick_focus", "Focus clavier renforcé", "Contour épais et très visible."], ["reduce_motion", "Réduire les animations", "Supprime transitions et animations."], ["autosave", "Sauvegarde automatique", "Brouillon du montage, repris après un plantage."]]
        .map(([k, l, d]) => `<div class="set"><div><b>${l}</b><small>${d}</small></div><button class="switch ${(prefs.a11y as any)[k] ? "on" : ""}" data-ak="${k}" aria-pressed="${(prefs.a11y as any)[k]}" aria-label="${l}"></button></div>`).join("")}
      <div class="set"><div><b>Raccourcis clavier</b><small>Alt+1 à 4 : pages · ? : liste des raccourcis · flèches : menu et séparateurs.</small></div><button class="btn" id="akeys">Voir la liste</button></div>
      <div class="set"><div><b>Tout réinitialiser</b><small>Rétablit aussi thème, accessibilité et partage.</small></div><button class="btn danger" id="uall">Tout réinitialiser</button></div>
    </div>
    <ul class="tips">
      <li>Dans League of Legends, règle Vidéo → Mode fenêtre sur « Sans bordure ».</li>
      <li>Fermer cette fenêtre ne coupe pas l'enregistrement : l'app reste dans la barre des tâches.</li>
      <li>Pour quitter complètement : clic droit sur l'icône près de l'horloge → Quitter.</li>
    </ul>`;
  $("#sw").onclick = async () => { auto = !auto; await invoke("set_auto", { on: auto }); go("settings"); };
  $("#fold").onclick = () => invoke("reveal", { path: "" });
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
  ac.oninput = () => { A.scale = Number(ac.value); applyPrefs(); };
  ac.onchange = () => void persist("Échelle enregistrée");
  document.querySelectorAll<HTMLElement>("#a11y .seg[data-a] button").forEach(b => b.onclick = () => { A.contrast = b.dataset.v === "high" ? "high" : "normal"; void persist(); });
  $<HTMLInputElement>("#aac").onchange = e => { A.accent = (e.target as HTMLInputElement).value; void persist(); };
  $("#aacr").onclick = () => { A.accent = ""; void persist(); };
  document.querySelectorAll<HTMLElement>("[data-ak]").forEach(b => b.onclick = () => { const k = b.dataset.ak as "big_targets" | "thick_focus" | "reduce_motion" | "autosave"; A[k] = !A[k]; void persist(); });
  $("#akeys").onclick = showKeys;
  document.querySelectorAll<HTMLElement>(".seg button").forEach(b => (b.onclick = async () => {
    const k = (b.parentElement as HTMLElement).dataset.k as keyof Settings;
    (settings as any)[k] = b.dataset.v;
    await invoke("set_settings", { settings });
    renderSettings();
    toast("Réglage enregistré : actif dès la prochaine partie.");
  }));
}

/* ---- Raccourcis ---- */
document.addEventListener("keydown", e => {
  if (!cur || !v) return;
  const tg = e.target as HTMLElement;
  if (tg.tagName === "INPUT" || tg.tagName === "SELECT") return;
  const k = e.key.toLowerCase();
  const setVol = (d: number) => { volume = clamp(volume + d, 0, 1); muted = false; save(); applyVolume(); };
  if (k === " " || k === "k") { e.preventDefault(); togglePlay(); }
  else if (k === "arrowleft") { e.preventDefault(); e.shiftKey ? step(-1) : seekBy(-5); }
  else if (k === "arrowright") { e.preventDefault(); e.shiftKey ? step(1) : seekBy(5); }
  else if (k === "j") seekBy(-10);
  else if (k === "l") seekBy(10);
  else if (k === "arrowup") { e.preventDefault(); setVol(0.05); }
  else if (k === "arrowdown") { e.preventDefault(); setVol(-0.05); }
  else if (k === "m") toggleMute();
  else if (k === "f") toggleFs();
  else if (k === ",") step(-1);
  else if (k === ";" || k === ".") step(1);
  else if (k === "n") jump(1);
  else if (k === "b") jump(-1);
  else if (k === "i") setIn();
  else if (k === "o") setOut();
  else if (k === "p") startPreview();
  else if (k === "e") doExport();
});

/* ---- Toast ---- */
let tt: number;
function toast(msg: string, path?: string) {
  const el = $("#toast");
  clearTimeout(tt);
  el.innerHTML = `<span>${esc(msg)}</span>${path ? `<button class="btn" id="rv">Afficher</button>` : ""}`;
  el.classList.add("show");
  if (path) $("#rv").onclick = () => invoke("reveal", { path });
  tt = window.setTimeout(() => el.classList.remove("show"), 5000);
}

/* ---- Accessibilite : navigation clavier ---- */
const KEYS: [string, string][] = [["Alt + 1 à 4", "Aller à Parties / Clips / Éditeur / Réglages"], ["Tab / Maj+Tab", "Parcourir les contrôles"], ["↑ ↓ dans le menu", "Changer de page"], ["← → sur un séparateur", "Redimensionner un panneau (Maj : plus grand)"],
  ["Espace · K", "Lecture / pause"], ["← →  (Maj)", "±5 s (image par image)"], ["I · O · P · E", "Début · fin · aperçu · créer le clip"], ["Ctrl+Z · Ctrl+Y", "Annuler · rétablir (éditeur)"], ["?", "Cette liste"], ["Échap", "Fermer une fenêtre"]];
function showKeys() { void confirmDialog({ title: "Raccourcis clavier", body: `<table class="keys">${KEYS.map(([k, d]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(d)}</td></tr>`).join("")}</table>`, confirm: "Fermer" }); }
document.addEventListener("keydown", e => {
  const tg = e.target as HTMLElement, typing = ["INPUT", "SELECT", "TEXTAREA"].includes(tg.tagName) || tg.isContentEditable;
  if (e.altKey && /^[1-4]$/.test(e.key)) { const k = prefs.nav.order.filter(x => x === "settings" || !prefs.nav.hidden.includes(x))[Number(e.key) - 1]; if (k) { e.preventDefault(); go(k as Page); } }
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
      const g = games.find(x => x.video === d.video);
      if (!g) { await invoke("draft_clear", { video: d.video }); continue; }
      const r = await confirmDialog({ title: "Reprendre ton montage ?", body: `La session précédente ne s'est pas fermée correctement. Un brouillon de <b>${esc(gname(g))}</b> a été retrouvé (${esc(new Date(d.saved_at).toLocaleString())}).`,
        note: "« Ignorer » supprime ce brouillon.", confirm: "Restaurer le brouillon" });
      const json = r.ok ? await invoke<string | null>("draft_load", { video: d.video }) : null;
      if (!r.ok || !json) { await invoke("draft_clear", { video: d.video }); if (r.ok) toast("Brouillon introuvable"); continue; }
      openEditor(g as EdGame, { toast, back: () => openGame(g), changed: () => { refresh(); } }, 0, json); break;
    }
  } catch (e) { console.error(e); }
}

/* ---- Demarrage ---- */
async function refresh() {
  [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
  if (!cur && !isEditorOpen()) go(page);
}
auto = await invoke<boolean>("get_auto");
settings = await invoke<Settings>("get_settings");
await loadPrefs();
await refresh();
void recover();
await listen("game-saved", refresh);
await listen<{ done: number; total: number; path?: string; error?: string }>("clip-batch", e => {
  const d = e.payload; if (d.error) toast(`Clip ${d.done}/${d.total} : ${d.error}`); else if (d.done === d.total) toast(`${d.total} clip${d.total > 1 ? "s" : ""} créé${d.total > 1 ? "s" : ""}`); else toast(`Clip ${d.done}/${d.total} créé…`);
  if (d.done === d.total) refresh();
});
// lecteur hors de vue (fenetre reduite / onglet masque) : pause, la boucle d'animation s'arrete d'elle-meme
document.addEventListener("visibilitychange", () => { if (document.hidden && v && !v.paused) v.pause(); });
await listen("audio-fallback", () => toast("Audio du jeu isolé indisponible : l'audio global a été enregistré."));
fetch("https://ddragon.leagueoflegends.com/api/versions.json").then(r => r.json())
  .then((vs: string[]) => { ddv = vs[0]; if (!cur && page === "games") renderGames(); }).catch(() => {});
