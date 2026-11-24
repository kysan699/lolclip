import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./style.css";

type Kind = "kill" | "death" | "assist" | "dragon" | "baron" | "herald" | "turret" | "inhibitor" | "multikill";
interface Ev { kind: Kind; game_time: number; video_time: number; mine: boolean; detail?: string | null }
interface Game { id: string; video: string; started_at: number; duration: number; champion: string;
  kills: number; deaths: number; assists: number; result?: string | null; events: Ev[] }
interface ClipInfo { path: string; name: string; created: number; size: number }
type Page = "games" | "clips" | "settings";

const LABEL: Record<Kind, string> = { kill: "Kill", death: "Mort", assist: "Assist", dragon: "Dragon", baron: "Baron",
  herald: "Héraut", turret: "Tourelle", inhibitor: "Inhibiteur", multikill: "Multikill" };
const CHIPS = [["k", "Kills"], ["d", "Morts"], ["a", "Assists"], ["o", "Objectifs"]] as const;
const cat = (k: Kind) => k === "kill" || k === "multikill" ? "k" : k === "death" ? "d" : k === "assist" ? "a" : "o";
const ICON = {
  games: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/><path d="M8 21h8"/></svg>',
  clips: '<svg viewBox="0 0 24 24"><path d="M4 4l16 16M4 20L20 4"/><circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/></svg>',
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
const visible = () => cur!.events.filter(e => shown.has(cat(e.kind))).sort((a, b) => a.video_time - b.video_time);

/* ---- Structure ---- */
$("#app").innerHTML = `
  <div id="shell">
    <nav class="side">
      <div class="brand"><span class="logo"></span>LoL Clip</div>
      <button class="nav" data-p="games">${ICON.games}Parties</button>
      <button class="nav" data-p="clips">${ICON.clips}Clips</button>
      <button class="nav" data-p="settings">${ICON.settings}Réglages</button>
      <span class="grow"></span>
      <div class="rec" id="rec"><span class="dot"></span><span id="rect"></span></div>
    </nav>
    <main id="page"></main>
  </div>`;
document.querySelectorAll<HTMLElement>(".nav").forEach(b => (b.onclick = () => go(b.dataset.p as Page)));

function go(p: Page) {
  page = p; cur = null;
  document.querySelectorAll<HTMLElement>(".nav").forEach(b => b.classList.toggle("on", b.dataset.p === p));
  $("#rec").classList.toggle("on", auto);
  $("#rect").textContent = auto ? "Enregistrement auto activé" : "Enregistrement auto coupé";
  if (p === "games") renderGames(); else if (p === "clips") renderClips(); else renderSettings();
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
      <button class="row ${rc(g)}" data-id="${esc(g.id)}">
        <span class="bar"></span>${avatar(g)}
        <span class="name"><b>${esc(g.champion)}</b><small>${when(g.started_at)}</small></span>
        <span class="res ${rc(g)}">${rt(g)}</span>
        <span class="n right">${fmt(g.duration)}</span>
        <span class="kda right">${g.kills} / ${g.deaths} / ${g.assists}<small>${g.events.filter(e => e.kind === "kill").length} kills</small></span>
      </button>`).join("")}</div>`;
  fixImgs(pg);
  pg.querySelectorAll<HTMLElement>(".row").forEach(r => (r.onclick = () => {
    const g = games.find(x => x.id === r.dataset.id); if (g) openGame(g);
  }));
}

/* ---- Detail d'une partie ---- */
function openGame(g: Game) {
  cur = g; tIn = tOut = null;
  const pg = $("#page");
  pg.innerHTML = `
    <button class="back" id="back">← Retour aux parties</button>
    <div class="head">${avatar(g, "sm")}<h1>${esc(g.champion)}</h1>
      <span class="kda">${g.kills} / ${g.deaths} / ${g.assists}</span><span class="res ${rc(g)}">${rt(g)}</span></div>
    <div class="detail">
      <section>
        <div class="player"><video id="v" preload="metadata"></video></div>
        <div class="ctrl">
          <button class="btn" id="play">Lecture</button><span id="time">0:00 / ${fmt(g.duration)}</span><span class="sp"></span>
          ${CHIPS.map(([c, l]) => `<button class="chip ${shown.has(c) ? "on" : ""}" data-c="${c}">${l}</button>`).join("")}
        </div>
        <div id="tl"><div id="trim"></div><div id="prog"></div><div id="marks"></div></div>
        <div class="clipbar">
          <span>Clip : <b id="range">non défini</b></span><span class="sp"></span>
          <button class="btn" id="setin">Début</button><button class="btn" id="setout">Fin</button>
          <button class="btn pri" id="export">Créer le clip</button>
        </div>
        <p class="hint">Raccourcis : Espace lecture · ← → ±5 s · ↑ ↓ événement suivant · I début · O fin · E créer le clip</p>
      </section>
      <aside class="evs" id="evs"></aside>
    </div>`;
  fixImgs(pg);
  $("#back").onclick = () => go("games");

  v = $<HTMLVideoElement>("#v");
  v.src = convertFileSrc(g.video);
  const play = $("#play"), tl = $("#tl");
  const toggle = () => (v.paused ? v.play() : v.pause());
  play.onclick = v.onclick = toggle;
  v.onplay = () => (play.textContent = "Pause");
  v.onpause = () => (play.textContent = "Lecture");
  v.ontimeupdate = v.onloadedmetadata = () => {
    $("#time").textContent = `${fmt(v.currentTime)} / ${fmt(dur())}`;
    $("#prog").style.width = `${(v.currentTime / dur()) * 100}%`;
  };
  document.querySelectorAll<HTMLElement>(".chip").forEach(b => (b.onclick = () => {
    const c = b.dataset.c!;
    shown.has(c) ? shown.delete(c) : shown.add(c);
    b.classList.toggle("on", shown.has(c));
    drawMarks(); drawEvents();
  }));
  const seekAt = (e: PointerEvent) => {
    const r = tl.getBoundingClientRect();
    v.currentTime = clamp((e.clientX - r.left) / r.width, 0, 1) * dur();
  };
  tl.onpointerdown = e => {
    if ((e.target as HTMLElement).closest(".mk")) return;
    tl.setPointerCapture(e.pointerId); seekAt(e); tl.onpointermove = seekAt;
  };
  tl.onpointerup = () => (tl.onpointermove = null);
  $("#setin").onclick = setIn; $("#setout").onclick = setOut; $("#export").onclick = () => doExport();
  drawMarks(); drawEvents(); drawTrim();
}

function setIn() { tIn = v.currentTime; if (tOut !== null && tOut <= tIn) tOut = null; drawTrim(); }
function setOut() { tOut = v.currentTime; if (tIn !== null && tIn >= tOut) tIn = null; drawTrim(); }
const tip = (e: Ev) => `${LABEL[e.kind]}${e.detail ? " · " + e.detail : ""} · ${fmt(e.video_time)}`;

function drawMarks() {
  const d = dur();
  $("#marks").innerHTML = visible().map(e =>
    `<button class="mk ${cat(e.kind)}${e.mine ? "" : " dim"}" style="left:${(e.video_time / d) * 100}%" data-t="${e.video_time}" title="${esc(tip(e))}"></button>`).join("");
  document.querySelectorAll<HTMLElement>(".mk").forEach(m => (m.onclick = () => { v.currentTime = Math.max(0, Number(m.dataset.t) - 3); }));
}

function drawEvents() {
  const evs = visible();
  $("#evs").innerHTML = `<h3>Moments forts (${evs.length})</h3>` + (evs.length ? evs.map((e, i) => `
    <div class="ev ${cat(e.kind)}"><i></i>
      <button class="go" data-i="${i}"><b>${LABEL[e.kind]}</b>${e.detail ? `<small>${esc(e.detail)}</small>` : ""}</button>
      <span class="t">${fmt(e.video_time)}</span>
      <button class="clipit" data-i="${i}" title="Clip de 12 s autour de ce moment">Clip</button>
    </div>`).join("") : `<p class="hint" style="padding:10px">Aucun événement.</p>`);
  document.querySelectorAll<HTMLElement>(".ev .go").forEach(b => (b.onclick = () => { v.currentTime = Math.max(0, evs[+b.dataset.i!].video_time - 3); v.play(); }));
  document.querySelectorAll<HTMLElement>(".ev .clipit").forEach(b => (b.onclick = () => {
    const t = evs[+b.dataset.i!].video_time;
    doExport(Math.max(0, t - 8), Math.min(dur(), t + 4));
  }));
}

function drawTrim() {
  const el = $("#trim"), d = dur();
  if (tIn === null && tOut === null) { el.style.display = "none"; $("#range").textContent = "non défini"; return; }
  const a = tIn ?? 0, b = tOut ?? d;
  el.style.display = "block"; el.style.left = `${(a / d) * 100}%`; el.style.width = `${(Math.max(0, b - a) / d) * 100}%`;
  $("#range").textContent = `${tIn !== null ? fmt(tIn) : "…"} → ${tOut !== null ? fmt(tOut) : "…"}` + (tIn !== null && tOut !== null ? ` (${Math.round(tOut - tIn)} s)` : "");
}

async function doExport(a = tIn, b = tOut) {
  if (!cur || a === null || b === null || b <= a) return toast("Place un début (I) et une fin (O) avant de créer le clip.");
  try {
    const path = await invoke<string>("export_clip", { video: cur.video, start: a, end: b });
    toast("Clip créé", path);
  } catch (e) { toast("Échec du clip : " + String(e)); }
}

/* ---- Page Clips ---- */
function renderClips() {
  const pg = $("#page");
  pg.innerHTML = `<h1>Tes clips</h1><p class="sub">Les clips créés depuis tes parties.</p>` + (clips.length
    ? `<div class="rows">${clips.map((c, i) => `
        <button class="row clip" data-i="${i}" style="grid-template-columns:4px 1fr 110px 90px">
          <span class="bar" style="background:var(--ac)"></span>
          <span class="name"><b>${esc(c.name)}</b><small>${when(c.created)}</small></span>
          <span class="right">${mo(c.size)}</span><span class="right" style="color:var(--ac2)">Lire</span>
        </button>`).join("")}</div>`
    : `<div class="empty"><b>Pas encore de clip</b>Ouvre une partie, puis clique sur « Clip » à côté d'un moment fort.</div>`);
  pg.querySelectorAll<HTMLElement>(".row.clip").forEach(r => (r.onclick = () => playClip(clips[+r.dataset.i!])));
}
function playClip(c: ClipInfo) {
  const m = document.createElement("div");
  m.className = "modal";
  m.innerHTML = `<div class="box"><div class="top"><b>${esc(c.name)}</b>
    <span><button class="btn" id="mr">Afficher le fichier</button> <button class="btn" id="mc">Fermer</button></span></div>
    <video controls autoplay src="${convertFileSrc(c.path)}"></video></div>`;
  const close = () => m.remove();
  m.onclick = e => { if (e.target === m) close(); };
  document.body.appendChild(m);
  m.querySelector<HTMLElement>("#mc")!.onclick = close;
  m.querySelector<HTMLElement>("#mr")!.onclick = () => invoke("reveal", { path: c.path });
}

/* ---- Page Reglages ---- */
function renderSettings() {
  const pg = $("#page");
  pg.innerHTML = `<h1>Réglages</h1><p class="sub">Tout est automatique, il n'y a presque rien à régler.</p>
    <div class="card">
      <div class="set"><div><b>Enregistrement automatique</b><small>Filme chaque partie de League of Legends dès qu'elle commence.</small></div>
        <button class="switch ${auto ? "on" : ""}" id="sw" aria-label="Enregistrement automatique" aria-pressed="${auto}"></button></div>
      <div class="set"><div><b>Dossier des vidéos</b><small>Dans Vidéos\\LoLClip</small></div>
        <button class="btn" id="fold">Ouvrir</button></div>
    </div>
    <ul class="tips">
      <li>Dans League of Legends, règle Vidéo → Mode fenêtre sur « Sans bordure ».</li>
      <li>Fermer cette fenêtre ne coupe pas l'enregistrement : l'app reste dans la barre des tâches.</li>
      <li>Pour quitter complètement : clic droit sur l'icône près de l'horloge → Quitter.</li>
    </ul>`;
  $("#sw").onclick = async () => { auto = !auto; await invoke("set_auto", { on: auto }); go("settings"); };
  $("#fold").onclick = () => invoke("reveal", { path: "" });
}

/* ---- Raccourcis ---- */
document.addEventListener("keydown", e => {
  if (!cur || !v) return;
  const k = e.key.toLowerCase();
  if (k === " ") { e.preventDefault(); v.paused ? v.play() : v.pause(); }
  else if (k === "arrowleft") v.currentTime = Math.max(0, v.currentTime - 5);
  else if (k === "arrowright") v.currentTime = Math.min(dur(), v.currentTime + 5);
  else if (k === "arrowdown" || k === "arrowup") {
    e.preventDefault();
    const evs = visible(), t = v.currentTime;
    const nx = k === "arrowdown" ? evs.find(x => x.video_time - 3 > t + 0.5) : [...evs].reverse().find(x => x.video_time - 3 < t - 1.5);
    if (nx) v.currentTime = Math.max(0, nx.video_time - 3);
  } else if (k === "i") setIn();
  else if (k === "o") setOut();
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

/* ---- Demarrage ---- */
async function refresh() {
  [games, clips] = await Promise.all([invoke<Game[]>("list_games"), invoke<ClipInfo[]>("list_clips")]);
  if (!cur) go(page);
}
auto = await invoke<boolean>("get_auto");
await refresh();
await listen("game-saved", refresh);
fetch("https://ddragon.leagueoflegends.com/api/versions.json").then(r => r.json())
  .then((vs: string[]) => { ddv = vs[0]; if (!cur && page === "games") renderGames(); }).catch(() => {});
