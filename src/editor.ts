/* Editeur de Shorts 9:16 : timeline multipiste (sequences, texte/stickers, audio, sous-titres), transitions,
   vitesse, zoom, cadrage et export. Module isole : rien ne tourne tant que l'editeur n'est pas ouvert. */
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { label, LEv, LGame } from "./labels";
import { confirmDialog } from "./dialog";

export interface EdGame extends LGame {
  title?: string | null;
  id: string; video: string; duration: number; champion: string; events: (LEv & { video_time: number })[];
  hp_log?: { t: number; hp: number }[];
  inputs?: { t: number; k: string }[]; loadout?: { champion_id: string; spell_d: string; spell_f: string; item_log: { t: number; items: { slot: number; id: number }[] }[] };
}
export interface Ctx { toast: (m: string, path?: string) => void; back: () => void; changed?: () => void }
interface Box { x: number; y: number; w: number; h: number }
interface Seg { s: number; e: number; speed: number; zoom: number; anim: boolean; tr: string; trd: number }
interface Cap { s: number; e: number; t: string }
interface Aud { path: string; name: string; at: number; src_in: number; len: number; fdur: number; vol: number; fi: number; fo: number; duck: boolean; el: HTMLAudioElement }
interface Ovl { path: string; name: string; x: number; y: number; w: number; at: number; src_in: number; len: number; fdur: number; vol: number; el: HTMLVideoElement }
interface Lib { path: string; name: string; kind: "video" | "audio"; dur: number }
/** Overlay d'actions (sorts, objets, touches) : reglages memorises. */
interface Kb { on: boolean; x: number; y: number; scale: number; orient: "h" | "v"; gap: number; opacity: number; dur: number; hist: number; rc: boolean; cats: Record<ActCat, boolean>; v?: number }
/** Categories de la frise d'actions (filtres). */
type ActCat = "spell" | "aa" | "item" | "clutch" | "event";
/** Une action de la partie (temps = temps VIDEO source). */
interface Act { id: string; cat: ActCat; key: string; label: string; name: string; icon: string; glyph: string; t: number; est?: boolean }
/** Retouches de l'utilisateur sur une action : decalage du debut (s), duree d'affichage (s), suppression. */
interface ActEdit { ds?: number; len?: number; del?: boolean }
/** Action placee sur la timeline de sortie (apres coupes, vitesse et retouches). */
interface KAct extends Act { T: number; len: number }
/** Une apparition d'icone : glisse de (x0,y0) vers (x1,y1) (centre de la carte, pixels de SORTIE). */
interface KInst { col: string; chev: number; cs: number; key: string; icon: string; glyph: string; ts: number; te: number; slide: number; fi: number; fo: number; x0: number; y0: number; x1: number; y1: number; S: number; cardH: number }
interface Preset { name: string; layout: Layout; A: Box; B: Box; pipTop: boolean; pipRatio: number; asp?: string; rects?: Record<"gameplay" | "background", { x: number; y: number; w: number; h: number }>; bgCrop?: Box; blurSigma?: number }
interface Txt { t: string; x: number; y: number; s: number; e: number; size: number; color: string }
interface Stk { emoji: string; x: number; y: number; size: number; s: number; e: number }
interface Style { font: string; size: number; color: string; hl: string; outline: string; outlineW: number; shadow: number; anim: "none" | "word" | "highlight"; pos: number }
type Layout = "center" | "blur" | "split";
type K = "A" | "B";
type Kind = "txt" | "stk" | "aud" | "cap" | "ovl";
type Sel = { k: Kind; i: number } | null;

export const isEditorOpen = () => alive;
let W = 540, H = 960, OW = 1080, OH = 1920;   // apercu = moitie de la sortie
const MAXT = 180;
const ASP: Record<string, [number, number]> = { "9:16": [1080, 1920], "16:9": [1920, 1080], "1:1": [1080, 1080], "4:5": [1080, 1350] };
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const fmt = (t: number) => { const s = Math.max(0, Math.floor(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const fmt1 = (t: number) => `${fmt(t)}.${Math.floor((Math.max(0, t) % 1) * 10)}`;
const FONTS = ["Impact", "Arial Black", "Segoe UI Black", "Bahnschrift", "Comic Sans MS"];
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const TRANS: [string, string][] = [["cut", "Coupe franche"], ["fade", "Fondu"], ["fadeblack", "Fondu au noir"], ["slideleft", "Glissement"],
  ["wipeleft", "Balayage"], ["circleopen", "Cercle"], ["zoomin", "Zoom"], ["pixelize", "Pixels"]];
const STICKERS = ["🔥", "💀", "😂", "👑", "⚔️", "🎯", "❤️", "👀", "😮", "💯", "🏆", "🤯"];
const DEF: Style = { font: "Impact", size: 84, color: "#ffffff", hl: "#ffe14a", outline: "#000000", outlineW: 6, shadow: 3, anim: "highlight", pos: 0.72 };
const TABTIP: Record<string, string> = { seq: "Séquences : vitesse, zoom, transitions, ordre", layout: "Cadrage : mise en page, presets, zone de sécurité", media: "Médias : importer des vidéos et des sons", text: "Texte et autocollants", kb: "Actions : overlay des sorts, objets et touches", audio: "Audio : volumes, fondus, atténuation auto", caps: "Sous-titres", style: "Style des textes et sous-titres" };
const TABS: [string, string][] = [["seq", "Séquences"], ["layout", "Cadrage"], ["media", "Médias"], ["text", "Texte"], ["kb", "Actions"], ["audio", "Audio"], ["caps", "Sous-titres"], ["style", "Style"]];
const VEXT = ["mp4", "mov", "webm", "mkv", "m4v"], AEXT = ["mp3", "wav", "ogg", "m4a", "aac", "flac"];

let alive = false, g: EdGame, ctx: Ctx, v: HTMLVideoElement, cv: CanvasRenderingContext2D, tc: CanvasRenderingContext2D, bg: CanvasRenderingContext2D, cvEl: HTMLCanvasElement;
let SW = 1920, SH = 1080, layout: Layout = "blur", boxes: Record<K, Box>, active: K = "A", pipTop = true, pipRatio = 0.35, tab = "seq";
let segs: Seg[] = [], sel = 0, ci = 0, cursor = 0, starts: number[] = [], lens: number[] = [], total = 0;
let peaks: number[] = [], manual: number[] = [], caps: Cap[] = [], txts: Txt[] = [], stks: Stk[] = [], auds: Aud[] = [], ovls: Ovl[] = [], mainVol = 1;
let lib: Lib[] = [], safe = localStorage.getItem("vsafe") === "1", unl2: UnlistenFn | null = null;
let style: Style = { ...DEF }, selItem: Sel = null, dirty = true, raf = 0, exporting = false, dragO = false;
let asp = "9:16", mz = "fit", tool: "sel" | "razor" = "sel", tz = 1, ro: ResizeObserver | null = null;
/* calques du moniteur programme (mise en page « Fond flouté ») : deux rectangles libres posés sur le cadre de sortie */
type Rect = { x: number; y: number; w: number; h: number };      // fractions du cadre de sortie ; x, y = coin haut-gauche (peut déborder du cadre)
type LayerKey = "gameplay" | "background";
const LAYER_NAMES: Record<LayerKey, string> = { gameplay: "Gameplay", background: "Arrière-plan flou" };
const MINR = 0.03, MAXR = 5;
let rects: Record<LayerKey, Rect> = { gameplay: { x: 0, y: 0.2, w: 1, h: 0.6 }, background: { x: 0, y: 0, w: 1, h: 1 } };
let bgCrop: Box = { x: 0, y: 0, w: 1, h: 1 };                     // zone de la vidéo source montrée dans le fond (le gameplay utilise boxes.A)
let blurSigma = 5, cropMode = false, selectedLayer: LayerKey | null = "gameplay";
let layerLock: Record<LayerKey, boolean> = { gameplay: true, background: true };
const DEFKB: Kb = { on: true, x: 0.5, y: 0.86, scale: 100, orient: "h", gap: 30, opacity: 1, dur: 4, hist: 5, rc: false, v: 2, cats: { spell: true, aa: true, item: true, clutch: true, event: true } };
let kb: Kb = { ...DEFKB, cats: { ...DEFKB.cats } }, actsCache: Act[] | null = null, actEd: Record<string, ActEdit> = {}, actSel = new Set<string>(), itemNames: Record<number, string> = {}, kbSel = false, dragKb = false, kbCache: KInst[] | null = null, ddv = "", champSp: string[] = [];
const imgs = new Map<string, HTMLImageElement>();
let tipEl: HTMLElement | null = null, fsFn: (() => void) | null = null;
let unl: UnlistenFn | null = null, keyFn: ((e: KeyboardEvent) => void) | null = null;
const dur = () => g.duration || 1;

/* ================= modele de la timeline ================= */
const lenOf = (s: Seg) => (s.e - s.s) / s.speed;
/** Duree effective de la transition d'entree de la sequence i (meme regle que le rendu Rust). */
const tdur = (i: number, cur: number) => { const d = Math.min(segs[i].trd, 0.5 * Math.min(cur, lens[i])); return segs[i].tr !== "cut" && d >= 0.05 ? d : 0; };
function lay() {
  kbCache = null;   // l'overlay d'actions depend de la timeline
  lens = segs.map(lenOf); starts = [0]; let cur = lens[0];
  for (let i = 1; i < segs.length; i++) { const d = tdur(i, cur); starts[i] = cur - d; cur += lens[i] - d; }
  total = cur;
}
const segAt = (T: number) => { let c = 0; for (let i = 0; i < segs.length; i++) if (T >= starts[i]) c = i; return c; };
const curOut = () => starts[ci] + (v.currentTime - segs[ci].s) / segs[ci].speed;
function seekOut(T: number) {
  cursor = clamp(T, 0, Math.max(0, total - 0.01)); ci = segAt(cursor);
  const sg = segs[ci]; v.playbackRate = sg.speed;
  if (!v.seeking) v.currentTime = sg.s + clamp(cursor - starts[ci], 0, lens[ci]) * sg.speed;
  dirty = true;
}
const zoomAt = (c: number, T: number) => { const sg = segs[c]; if (sg.zoom <= 1.001) return 1; return sg.anim ? 1 + (sg.zoom - 1) * clamp((T - starts[c]) / lens[c], 0, 1) : sg.zoom; };

/* ================= geometrie du cadrage (presets 9:16 conserves) ================= */
const hb = () => Math.round((pipRatio * OH) / 2) * 2;
const target = (k: K): number | null => layout === "center" ? OW / OH : layout === "blur" ? null : k === "A" ? OW / (OH - hb()) : OW / hb();
const hOf = (w: number, ar: number) => (w * SW) / ar / SH;
const wOf = (h: number, ar: number) => (h * SH * ar) / SW;
function fitBox(k: K) {
  const ar = target(k), b = boxes[k]; if (!ar) return;
  let w = Math.min(b.w, 1), h = hOf(w, ar);
  if (h > 1) { h = 1; w = wOf(h, ar); }
  b.w = w; b.h = h; b.x = clamp(b.x, 0, 1 - w); b.y = clamp(b.y, 0, 1 - h);
}
function resetBoxes() {
  blurSigma = 5; cropMode = false;
  boxes = { A: { x: 0, y: 0, w: 1, h: 1 }, B: { x: 0.78, y: 0.7, w: 0.22, h: 0.2 } };
  if (layout !== "blur") { fitBox("A"); boxes.A.x = (1 - boxes.A.w) / 2; }
  if (layout === "split") { fitBox("B"); boxes.B.y = clamp(0.97 - boxes.B.h, 0, 1 - boxes.B.h); }
  resetLayers();
}

/* ================= ouverture / fermeture ================= */
/* ================= overlay d'actions : sorts, objets, touches ================= */
const saveKb = () => localStorage.setItem("vkb", JSON.stringify(kb));
const champKey = (n: string) => n.replace(/[^A-Za-z]/g, "");
async function ensureKbData() {
  try {
    if (!ddv) { const vs: string[] = await (await fetch("https://ddragon.leagueoflegends.com/api/versions.json")).json(); ddv = vs[0]; }
    const id = g.loadout?.champion_id || champKey(g.champion);
    const j = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ddv}/data/en_US/champion/${id}.json`)).json();
    champSp = (j.data?.[id]?.spells ?? []).map((sp: { image: { full: string } }) => sp.image.full);
  } catch { /* hors ligne : les cartes affichent la touche sans icone */ }
  try {
    const j = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ddv}/data/fr_FR/item.json`)).json();
    itemNames = Object.fromEntries(Object.entries(j.data ?? {}).map(([k, x]) => [Number(k), (x as { name: string }).name]));
  } catch { /* noms de secours integres */ }
  actsCache = null; kbCache = null; dirty = true; drawMaster(); if (tab === "kb") renderPanel();
}
function getImg(url: string): HTMLImageElement {
  let im = imgs.get(url);
  if (!im) { im = new Image(); im.onload = () => { dirty = true; }; im.src = url; imgs.set(url, im); }
  return im;
}
/* ---- objets : activables (touche 1-7) et « clutch » (declenchement passif estime) ---- */
/** Consommables et balises : pas des objets de combat, ignores dans la categorie « Objets activables ». */
const ITEM_NOISE = new Set([2003, 2031, 2033, 2010, 2052, 2055, 2056, 2138, 2139, 2140, 3330, 3340, 3363, 3364]);
/** Noms de secours (hors ligne) ; les noms officiels viennent de Data Dragon (fr_FR). */
const ITEM_FR: Record<number, string> = { 3157: "Sablier de Zhonya", 3152: "Ceinture-fusée Hextech", 3107: "Rédemption", 3190: "Médaillon des Solari de fer", 3142: "Fantôme de Youmuu", 6631: "Éviscérateur (Stridebreaker)", 6656: "Éternelle-glace", 3143: "Présage de Randuin", 3222: "Bénédiction de Mikael", 2065: "Chant de bataille de Shurelya", 3139: "Cimeterre mercuriel", 3140: "Sceau du mercure", 3193: "Plaque de gargouille", 3146: "Lame-pistolet Hextech", 3153: "Lame du roi déchu", 6671: "Lame du vent", 6664: "Réservoir chimtech turbo", 6630: "Buveur de sang", 3074: "Hydre vorace", 3077: "Tiamat", 3748: "Hydre titanesque", 6693: "Griffe du prédateur", 6029: "Fouet d'Ironspike", 6698: "Hydre profane", 3144: "Cimeterre de Bilgewater", 3109: "Vœu du chevalier", 6673: "Arc-bouclier immortel", 3053: "Gage de Sterak", 3156: "Gueule de Malmortius", 3026: "Ange gardien" };
const itemName = (id: number) => itemNames[id] || ITEM_FR[id] || `Objet ${id}`;
const itemUrl = (id: number) => (ddv ? `https://ddragon.leagueoflegends.com/cdn/${ddv}/img/item/${id}.png` : "");
/** Objets a « clutch factor » : delai de recharge approximatif (s) ; Ange gardien = reanimation, les autres = bouclier sous 30 % de vie. */
const CLUTCH: Record<number, { label: string; cd: number; revive?: boolean }> = {
  6673: { label: "Arc", cd: 90 }, 3053: { label: "Sterak", cd: 60 }, 3156: { label: "Gueule", cd: 90 }, 3026: { label: "Ange", cd: 300, revive: true },
};
const EVG: Record<string, string> = { kill: "⚔", death: "☠", multikill: "🔥", dragon: "🐉", baron: "👑", herald: "👁", turret: "🏰", inhibitor: "💠" };
const snapAt = (t: number) => { const log = g.loadout?.item_log ?? []; let sn = log[0]; for (const x of log) if (x.t <= t) sn = x; return sn; };

/** Icone d'une touche a l'instant t (temps video) : sorts du champion, sorts d'invocateur, objet du bon emplacement. */
function kbIcon(key: string, t: number): { url: string; glyph: string; skip?: boolean; item?: number } {
  const lo = g.loadout, base = "https://ddragon.leagueoflegends.com/cdn/" + ddv;
  if (key.length === 1 && "QWER".includes(key)) { const f = champSp["QWER".indexOf(key)]; return { url: f && ddv ? `${base}/img/spell/${f}` : "", glyph: key }; }
  if (key === "D" || key === "F") { const id = key === "D" ? lo?.spell_d : lo?.spell_f; return { url: id && ddv ? `${base}/img/spell/${id}.png` : "", glyph: key }; }
  if (/^[1-7]$/.test(key)) {
    const it = snapAt(t)?.items.find(i => i.slot === Number(key) - 1);
    if (!it || !it.id) return { url: "", glyph: key, skip: true };   // emplacement vide : la touche ne fait rien
    return { url: itemUrl(it.id), glyph: key, item: it.id };
  }
  if (key === "A" || key === "RC") { const cid = lo?.champion_id || champKey(g.champion); return { url: ddv && cid ? `${base}/img/champion/${cid}.png` : "", glyph: key === "A" ? "AA" : "RC" }; }
  return { url: "", glyph: key };
}
/** Declenchements d'objets « clutch » ESTIMES a partir de la vie du joueur (Riot n'expose pas ces procs) :
 *  bouclier = vie qui passe sous 35 % (objet possede et recharge) ; Ange gardien = vie ~0 sans mort enregistree, puis retour a la vie. */
function detectClutch(): Act[] {
  const hp = g.hp_log ?? [], out: Act[] = []; if (hp.length < 2) return out;
  const deaths = g.events.filter(e => e.mine && e.kind === "death").map(e => e.video_time), ready: Record<number, number> = {};
  const add = (id: number, t: number) => { ready[id] = t + CLUTCH[id].cd; out.push({ id: `clutch:${id}:${t.toFixed(2)}`, cat: "clutch", key: String(id), label: CLUTCH[id].label, name: `${itemName(id)} — déclenchement estimé`, icon: itemUrl(id), glyph: "✚", t, est: true }); };
  for (let i = 1; i < hp.length; i++) {
    const a = hp[i - 1], b = hp[i], own = (snapAt(b.t)?.items ?? []).map(x => x.id).filter(id => CLUTCH[id]);
    if (!own.length) continue;
    if (a.hp > 0.35 && b.hp <= 0.35) for (const id of own) if (!CLUTCH[id].revive && (ready[id] ?? 0) <= b.t) add(id, Math.max(0, b.t - 0.3));
    if (a.hp > 0.02 && b.hp <= 0.02 && own.includes(3026) && (ready[3026] ?? 0) <= b.t) {
      const back = hp.slice(i + 1, i + 12).some(x => x.t - b.t <= 9 && x.hp >= 0.25), died = deaths.some(d => d >= b.t - 3 && d <= b.t + 9);
      if (back && !died) add(3026, b.t);
    }
  }
  return out;
}
/** Toutes les actions de la partie (sorts, auto-attaques, objets activables, objets clutch, evenements), temps video. */
function getActs(): Act[] {
  if (actsCache) return actsCache;
  const out: Act[] = [];
  for (const e of g.inputs ?? []) {
    const ic = kbIcon(e.k, e.t); if (ic.skip) continue;
    const mk = (cat: ActCat, label: string, name: string): Act => ({ id: `${cat}:${e.k}:${e.t.toFixed(2)}`, cat, key: e.k, label, name, icon: ic.url, glyph: ic.glyph, t: e.t });
    if (e.k.length === 1 && "QWERDF".includes(e.k)) out.push(mk("spell", e.k, e.k === "D" || e.k === "F" ? `Sort d'invocateur (${e.k})` : `Sort ${e.k}`));
    else if (e.k === "A") out.push(mk("aa", "AA", "Attaque-déplacement (touche A)"));
    else if (e.k === "RC") out.push(mk("aa", "RC", "Clic droit"));
    else if (/^[1-7]$/.test(e.k) && ic.item && !ITEM_NOISE.has(ic.item)) out.push(mk("item", e.k, `${itemName(ic.item)} (touche ${e.k})`));
  }
  for (const e of g.events) if (e.mine && e.kind !== "assist") { const l = label(g, e); out.push({ id: `event:${e.kind}:${e.video_time.toFixed(2)}`, cat: "event", key: e.kind, label: l.title, name: l.title + (l.sub ? " " + l.sub : ""), icon: "", glyph: EVG[e.kind] ?? "★", t: e.video_time }); }
  out.push(...detectClutch());
  return (actsCache = out.sort((x, y) => x.t - y.t));
}
/** Actions visibles (filtres, suppressions) placees dans le temps de SORTIE : suivent coupes et vitesse, plus les retouches. `overlay` exclut les evenements. */
function kbActions(overlay = true): KAct[] {
  const out: KAct[] = [];
  for (const a of getActs()) {
    if (!kb.cats[a.cat] || (overlay && a.cat === "event") || (a.cat === "aa" && a.key === "RC" && !kb.rc)) continue;
    const ed = actEd[a.id]; if (ed?.del) continue;
    const k = segs.findIndex(sg => a.t >= sg.s && a.t < sg.e); if (k < 0) continue;
    out.push({ ...a, T: Math.max(0, starts[k] + (a.t - segs[k].s) / segs[k].speed + (ed?.ds ?? 0)), len: Math.max(0.3, ed?.len ?? kb.dur) });
  }
  return out.sort((x, y) => x.T - y.T);
}
function loadActEd() { try { actEd = JSON.parse(localStorage.getItem(`vacts:${g.id}`) ?? "{}") ?? {}; } catch { actEd = {}; } actSel = new Set(); actsCache = null; }
function saveActEd() { try { localStorage.setItem(`vacts:${g.id}`, JSON.stringify(actEd)); } catch { /* stockage local indisponible */ } }
const actsTouched = () => { kbCache = null; saveActEd(); drawMaster(); if (tab === "kb") renderPanel(); dirty = true; };
function deleteActs() {
  const n = actSel.size; if (!n) return;
  for (const id of actSel) (actEd[id] ??= {}).del = true;
  actSel = new Set(); actsTouched(); ctx.toast(`${n} action${n > 1 ? "s" : ""} supprimée${n > 1 ? "s" : ""} (restaurables dans l'onglet Actions)`);
}
/** Couleurs des bordures : sorts classiques cyan, sorts d'invocateur dore, auto-attaques rouge corail, objets vert, clutch rose. */
const KC = { spell: "#4fd8ff", summ: "#ffc83d", aa: "#ff6b6b", item: "#6df0a9", clutch: "#f472b6" };
const actCol = (a: Act) => (a.cat === "spell" ? (a.key === "D" || a.key === "F" ? KC.summ : KC.spell) : a.cat === "aa" ? KC.aa : a.cat === "item" ? KC.item : a.cat === "clutch" ? KC.clutch : KC.spell);
const kbBd = (S: number) => Math.max(2, S * 0.05), kbRad = (S: number) => S * 0.2;
/** Largeur du badge de touche (estimee, identique a l'apercu et a l'export). */
const badgeW = (key: string, S: number) => Math.min(S * 0.95, Math.max(S * 0.42, key.length * S * 0.13 + S * 0.24));
/** Chevron « > » (ou « v » en vertical) : points relatifs a son centre. */
function chevPts(cs: number, horiz: boolean): [number, number][] {
  const cw = cs * 0.6, ch = cs, t = cs * 0.3, p: [number, number][] = [[0, 0], [t, 0], [cw, ch / 2], [t, ch], [0, ch], [cw - t, ch / 2]];
  const w = horiz ? cw : ch, h = horiz ? ch : cw;
  return p.map(([x, y]) => (horiz ? [x - w / 2, y - h / 2] : [y - w / 2, x - h / 2]) as [number, number]);
}
function kbGeom() {
  const S = (110 * kb.scale) / 100, chipH = S * 0.3, cardH = S + chipH / 2 + 3, N = kb.hist, horiz = kb.orient === "h";
  const pitch = horiz ? S + kb.gap : cardH + kb.gap, cs = clamp(kb.gap * 0.75, S * 0.16, S * 0.3);
  return { S, chipH, cardH, N, horiz, pitch, cs, bw: horiz ? N * S + (N - 1) * kb.gap : S, bh: horiz ? cardH : N * cardH + (N - 1) * kb.gap };
}
/** Historique : la nouvelle action arrive en bout de bande, les precedentes reculent d'un cran ; chacune disparait apres `len` s. */
function kbInst(): KInst[] {
  if (kbCache) return kbCache;
  const A = kbActions(true), G = kbGeom(), res: KInst[] = [];
  const slot = (j: number): [number, number] => G.horiz ? [kb.x * OW + ((G.N - 1) / 2 - j) * G.pitch, kb.y * OH] : [kb.x * OW, kb.y * OH + ((G.N - 1) / 2 - j) * G.pitch];
  const enter = (): [number, number] => { const [x, y] = slot(0); return G.horiz ? [x + G.pitch * 0.6, y] : [x, y + G.pitch * 0.6]; };
  for (let i = 0; i < A.length; i++) {
    const end = Math.min(A[i].T + A[i].len, i + G.N < A.length ? A[i + G.N].T : Infinity);
    for (let j = 0; j < G.N; j++) {
      const a = j === 0 ? A[i].T : i + j < A.length ? A[i + j].T : Infinity;
      if (a >= end) break;
      const b = Math.min(i + j + 1 < A.length ? A[i + j + 1].T : Infinity, end);
      if (b - a < 0.02) continue;
      const [x1, y1] = slot(j), [x0, y0] = j === 0 ? enter() : slot(j - 1);
      res.push({ col: actCol(A[i]), chev: j === 0 ? 0 : j === 1 ? 1 : 2, cs: G.cs, key: A[i].label, icon: A[i].icon, glyph: A[i].glyph, ts: a, te: b, slide: 0.15, fi: j === 0 ? 0.15 : 0, fo: b === end ? Math.min(0.3, b - a) : 0, x0, y0, x1, y1, S: G.S, cardH: G.cardH });
      if (res.length >= 600) return (kbCache = res);
    }
  }
  return (kbCache = res);
}
function rrPath(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}
/** Carte d'action : icone carree arrondie, bordure lumineuse coloree, badge sombre de la touche a cheval sur le bas, chevron vers l'action suivante. */
function paintCard(c: CanvasRenderingContext2D, cx: number, cy: number, k: KInst, a: number, f: number, ca = 1) {
  const S = k.S * f, bd = kbBd(S), x = cx - S / 2, y = cy - (k.cardH * f) / 2, r = kbRad(S), chipH = S * 0.3, ix = x + bd, iy = y + bd, is = S - 2 * bd;
  c.save(); c.globalAlpha = a;
  c.shadowColor = k.col; c.shadowBlur = S * 0.22; rrPath(c, x, y, S, S, r); c.fillStyle = k.col; c.fill(); c.shadowBlur = 0;   // halo + bordure
  c.save(); rrPath(c, ix, iy, is, is, r - bd); c.clip(); c.fillStyle = "#0b1020"; c.fillRect(ix, iy, is, is);
  const img = k.icon ? getImg(k.icon) : null;
  if (img && img.complete && img.naturalWidth) c.drawImage(img, ix, iy, is, is);
  else { c.fillStyle = "#fff"; c.font = `bold ${S * (k.glyph.length > 1 ? 0.34 : 0.5)}px "Segoe UI Symbol","Segoe UI"`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText(k.glyph, cx, y + S / 2 + 1); }
  c.restore();
  const bw2 = badgeW(k.key, S), by = y + S;   // badge centre sur le bord bas de l'icone
  rrPath(c, cx - bw2 / 2, by - chipH / 2, bw2, chipH, chipH * 0.35); c.fillStyle = "rgba(10,14,24,.94)"; c.fill(); c.lineWidth = Math.max(1, f); c.strokeStyle = "rgba(255,255,255,.28)"; c.stroke();
  c.fillStyle = "#fff"; c.font = `bold ${chipH * 0.72}px "Segoe UI"`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText(k.key, cx, by + 1);
  if (k.chev) {   // chevron blanc entre cette action et la suivante (la plus recente)
    const horiz = kb.orient === "h", off = (horiz ? S + kb.gap * f : k.cardH * f + kb.gap * f) / 2, px = horiz ? cx + off : cx, py = horiz ? y + S / 2 : cy + off;
    c.globalAlpha = a * ca; c.beginPath(); chevPts(k.cs * f, horiz).forEach(([dx, dy], i) => (i ? c.lineTo(px + dx, py + dy) : c.moveTo(px + dx, py + dy))); c.closePath();
    c.fillStyle = "#fff"; c.strokeStyle = "rgba(8,12,22,.65)"; c.lineWidth = 1.5 * f; c.lineJoin = "round"; c.stroke(); c.fill();
  }
  c.restore();
}
/** Aperçu de placement (jamais exporte) : sans touches enregistrees, on montre l'overlay avec des actions d'exemple pour pouvoir le placer et le dimensionner. */
function drawKbDemo() {
  const G = kbGeom(), f = W / OW, keys = ["Q", "W", "E", "R", "D", "F", "A", "1"];
  for (let j = 0; j < G.N; j++) {
    const x = G.horiz ? kb.x * OW + ((G.N - 1) / 2 - j) * G.pitch : kb.x * OW, y = G.horiz ? kb.y * OH : kb.y * OH + ((G.N - 1) / 2 - j) * G.pitch, key = keys[(G.N - 1 - j) % keys.length];
    paintCard(cv, x * f, y * f, { col: key === "D" || key === "F" ? KC.summ : key === "A" ? KC.aa : KC.spell, chev: j > 0 ? 2 : 0, cs: G.cs, key, icon: "", glyph: key, ts: 0, te: 0, slide: 0, fi: 0, fo: 0, x0: x, y0: y, x1: x, y1: y, S: G.S, cardH: G.cardH }, kb.opacity * 0.55, f);
  }
  cv.save(); cv.font = `${Math.max(10, 11 * f * 2)}px "Segoe UI"`; cv.textAlign = "center"; cv.textBaseline = "top"; cv.fillStyle = "rgba(255,255,255,.75)"; cv.shadowColor = "#000"; cv.shadowBlur = 4;
  cv.fillText("Aperçu — aucune touche enregistrée pour cette partie", kb.x * W, Math.min(H - 16, (kb.y * OH + G.bh / 2) * f + 6)); cv.restore();
}
function drawKb() {
  if (!kb.on) return;
  if (!g.inputs?.length) { drawKbDemo(); return; }
  const f = W / OW, t = cursor;
  for (const k of kbInst()) {
    if (t < k.ts || t >= k.te) continue;
    const e = clamp((t - k.ts) / k.slide, 0, 1);
    let a = kb.opacity; if (k.fi > 0) a *= clamp((t - k.ts) / k.fi, 0, 1); if (k.fo > 0) a *= clamp((k.te - t) / k.fo, 0, 1);
    if (a > 0.01) paintCard(cv, (k.x0 + (k.x1 - k.x0) * e) * f, (k.y0 + (k.y1 - k.y0) * e) * f, k, a, f, k.chev === 1 ? e : 1);
  }
}
/** Meme overlay pour l'export : fonds arrondis, touches et glissements en ASS (les icones sont incrustees par FFmpeg). */
function kbAssParts(): { under: string[]; over: string[] } {
  const under: string[] = [], over: string[] = []; if (!kb.on || !g.inputs?.length) return { under, over };
  const R = Math.round, ms = (x: number) => R(x * 1000);
  const hexA = (op: number) => R((1 - clamp(op, 0, 1)) * 255).toString(16).padStart(2, "0").toUpperCase();
  const bgr = (h: string) => h.slice(5, 7) + h.slice(3, 5) + h.slice(1, 3);   // #RRGGBB -> BBGGRR
  const path = (w: number, h: number, r: number) => { const a = R(w), b = R(h), q = R(r); return `m ${q} 0 l ${a - q} 0 b ${a} 0 ${a} 0 ${a} ${q} l ${a} ${b - q} b ${a} ${b} ${a} ${b} ${a - q} ${b} l ${q} ${b} b 0 ${b} 0 ${b} 0 ${b - q} l 0 ${q} b 0 0 0 0 ${q} 0`; };
  for (const k of kbInst()) {
    if (k.ts >= total) continue;
    const S = k.S, cH = k.cardH, chipH = S * 0.3, bd = kbBd(S), r = kbRad(S), op = kb.opacity, horiz = kb.orient === "h", col = bgr(k.col);
    const put = (arr: string[], txt: string) => arr.push(`Dialogue: 1,${ts(k.ts)},${ts(Math.min(k.te, total))},Default,,0,0,0,,${txt}`);
    const mv = (dx: number, dy: number) => `\\move(${R(k.x0 + dx)},${R(k.y0 + dy)},${R(k.x1 + dx)},${R(k.y1 + dy)},0,${ms(k.slide)})`, fad = `\\fad(${ms(k.fi)},${ms(k.fo)})`, top = -cH / 2;
    const gl = S * 0.1;   // halo : forme plus large, floutee
    put(under, `{\\an7${mv(-S / 2 - gl, top - gl)}${fad}\\p1\\bord0\\shad0\\blur${R(S * 0.1)}\\1c&H${col}&\\1a&H${hexA(0.55 * op)}&}${path(S + 2 * gl, S + 2 * gl, r + gl)}{\\p0}`);
    put(under, `{\\an7${mv(-S / 2, top)}${fad}\\p1\\bord0\\shad0\\1c&H${col}&\\1a&H${hexA(op)}&}${path(S, S, r)}{\\p0}`);
    put(under, `{\\an7${mv(-S / 2 + bd, top + bd)}${fad}\\p1\\bord0\\shad0\\1c&H20100B&\\1a&H${hexA(op)}&}${path(S - 2 * bd, S - 2 * bd, r - bd)}{\\p0}`);
    if (!k.icon) put(under, `{\\an5${mv(0, top + S / 2)}${fad}\\fnSegoe UI Symbol\\b1\\fs${R(S * (k.glyph.length > 1 ? 0.34 : 0.5))}\\bord0\\shad0\\1c&HFFFFFF&\\alpha&H${hexA(op)}&}${k.glyph}`);
    const bw2 = badgeW(k.key, S), by = top + S;   // badge : a cheval sur le bord bas de l'icone, au-dessus des icones incrustees
    put(over, `{\\an7${mv(-bw2 / 2, by - chipH / 2)}${fad}\\p1\\bord1\\shad0\\1c&H180E0A&\\1a&H${hexA(0.94 * op)}&\\3c&HFFFFFF&\\3a&H${hexA(0.28 * op)}&}${path(bw2, chipH, chipH * 0.35)}{\\p0}`);
    put(over, `{\\an5${mv(0, by)}${fad}\\fnSegoe UI\\b1\\fs${R(chipH * 0.72)}\\bord0\\shad0\\1c&HFFFFFF&\\alpha&H${hexA(op)}&}${k.key}`);
    if (k.chev) {   // chevron vers l'action suivante ; celui du 2e cran apparait pendant le glissement
      const off = (horiz ? S + kb.gap : cH + kb.gap) / 2, pts = chevPts(k.cs, horiz), mx = Math.min(...pts.map(p => p[0])), my = Math.min(...pts.map(p => p[1]));
      const d = "m " + pts.map(p => `${R((p[0] - mx) * 10) / 10} ${R((p[1] - my) * 10) / 10}`).join(" l ");
      const cx0 = horiz ? off : 0, cy0 = horiz ? top + S / 2 : cH / 2 + kb.gap / 2;
      put(over, `{\\an7${mv(cx0 + mx, cy0 + my)}\\fad(${k.chev === 1 ? ms(k.slide) : 0},${ms(k.fo)})\\p1\\bord1.5\\shad0\\1c&HFFFFFF&\\1a&H${hexA(op)}&\\3c&H201008&\\3a&H${hexA(0.65 * op)}&}${d}{\\p0}`);
    }
  }
  return { under, over };
}
const kbAss = () => kbAssParts().under;

/* ================= format de sortie, moniteur, panneaux ================= */
function setAspect(a: string, init = false) {
  const [w, h] = ASP[a] ?? ASP["9:16"]; asp = ASP[a] ? a : "9:16"; OW = w; OH = h; W = w / 2; H = h / 2;
  localStorage.setItem("vasp", asp);
  if (init) return;
  cvEl.width = W; cvEl.height = H; tc.canvas.width = W; tc.canvas.height = H;
  bg.canvas.width = Math.round(W / 10); bg.canvas.height = Math.round(H / 10);
  fitBox("A"); fitBox("B"); resetLayers(); saveComposition(); applyBoxes(); layoutMonitor(); applySafe(); renderPanel(); dirty = true;
}
/** Taille du moniteur de programme : Ajuster (Fit) ou pourcentage de la resolution de sortie. */
function layoutMonitor() {
  const view = document.querySelector<HTMLElement>("#pmview"), box = document.querySelector<HTMLElement>("#cvw"); if (!view || !box) return;
  let cw: number, ch: number;
  if (mz === "fit" || document.fullscreenElement) { const k = Math.max(0.05, Math.min((view.clientWidth - 16) / OW, (view.clientHeight - 16) / OH)); cw = OW * k; ch = OH * k; }
  else { const z = Number(mz) / 100; cw = OW * z; ch = OH * z; }
  box.style.width = `${Math.round(cw)}px`; box.style.height = `${Math.round(ch)}px`;
  const f = document.querySelector("#pmfmt"); if (f) f.textContent = `${OW}×${OH} · ${asp}`;
}
const MZ = ["25", "50", "75", "100", "150", "200", "300"];
function setMonitorZoom(z: string) { mz = z; localStorage.setItem("vmz", mz); const sl = document.querySelector<HTMLSelectElement>("#mzoom"); if (sl) sl.value = z; layoutMonitor(); }
function stepMonitorZoom(dir: 1 | -1) {
  const box = document.querySelector<HTMLElement>("#cvw"), cur = mz !== "fit" ? Number(mz) : box ? (box.clientWidth / OW) * 100 : 100;
  setMonitorZoom(dir > 0 ? MZ.find(z => Number(z) > cur + 1) ?? MZ[MZ.length - 1] : [...MZ].reverse().find(z => Number(z) < cur - 1) ?? MZ[0]);
}
/** Vue du moniteur : Ctrl+molette = zoom, clic molette (ou Espace + glisser) = déplacer la vue quand elle déborde. */
function bindMonitorView() {
  const pv = $("#pmview"); let pan2: { x: number; y: number; sl: number; st: number } | null = null;
  $("#mzm").onclick = () => stepMonitorZoom(-1); $("#mzp").onclick = () => stepMonitorZoom(1);
  pv.addEventListener("wheel", e => { if (!e.ctrlKey) return; e.preventDefault(); stepMonitorZoom(e.deltaY < 0 ? 1 : -1); }, { passive: false });
  pv.addEventListener("pointerdown", e => { if (e.button !== 1) return; e.preventDefault(); pv.setPointerCapture(e.pointerId); pan2 = { x: e.clientX, y: e.clientY, sl: pv.scrollLeft, st: pv.scrollTop }; pv.style.cursor = "grabbing"; });
  pv.addEventListener("pointermove", e => { if (pan2) { pv.scrollLeft = pan2.sl - (e.clientX - pan2.x); pv.scrollTop = pan2.st - (e.clientY - pan2.y); } });
  const end = () => { pan2 = null; pv.style.cursor = ""; };
  pv.addEventListener("pointerup", end); pv.addEventListener("pointercancel", end);
}
function layoutSource() {
  const body = document.querySelector<HTMLElement>(".srcbody"), box = document.querySelector<HTMLElement>("#srcw"); if (!body || !box) return;
  const k = Math.max(0.05, Math.min((body.clientWidth - 16) / SW, (body.clientHeight - 16) / SH));
  box.style.width = `${Math.round(SW * k)}px`; box.style.height = `${Math.round(SH * k)}px`;
}
function togglePreviewFs() { const pm = $("#pm"); document.fullscreenElement ? document.exitFullscreen() : pm.requestFullscreen(); }
function relayout() { layoutMonitor(); layoutSource(); drawMaster(); dirty = true; }
function setActivePanel(p: Element | null) { document.querySelectorAll("#ed .pnl").forEach(x => x.classList.toggle("active", x === p)); }
/** Infobulles : nom de l'action + raccourci, sans etre rognees par les panneaux. */
function bindTips() {
  const root = $("#ed"); tipEl = document.createElement("div"); tipEl.id = "tip"; tipEl.style.display = "none"; document.body.appendChild(tipEl);
  const hide = () => { if (tipEl) tipEl.style.display = "none"; };
  root.addEventListener("mouseover", e => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[title],[data-tip]");
    if (!el || !root.contains(el) || !tipEl) return hide();
    if (el.hasAttribute("title")) { el.dataset.tip = el.getAttribute("title") ?? ""; el.removeAttribute("title"); }
    const txt = el.dataset.tip; if (!txt) return hide();
    const m = /^(.*?)\s*\(([^()]{1,16})\)\s*$/.exec(txt);
    tipEl.innerHTML = m ? `${esc(m[1])}<kbd>${esc(m[2])}</kbd>` : esc(txt);
    tipEl.style.display = "block";
    const r = el.getBoundingClientRect(), t = tipEl.getBoundingClientRect();
    tipEl.style.left = `${clamp(r.left + r.width / 2 - t.width / 2, 6, innerWidth - t.width - 6)}px`;
    tipEl.style.top = `${r.top - t.height - 8 < 6 ? r.bottom + 8 : r.top - t.height - 8}px`;
  });
  root.addEventListener("mouseleave", hide); root.addEventListener("pointerdown", hide, true);
}
function applySafe() {
  document.querySelector("#safe")?.classList.toggle("on", safe && asp === "9:16");   // zones TikTok / Shorts : format vertical uniquement
  document.querySelector("#safeb")?.classList.toggle("on", safe);
}

/** Separateur glissable entre deux panneaux (taille memorisee). */
function bindSplit(id: string, axis: "x" | "y", panel: string, prop: string, sign: 1 | -1, min: number, max: () => number) {
  const el = $(id); let p0 = 0, v0 = 0, down = false;
  el.onpointerdown = e => { down = true; el.setPointerCapture(e.pointerId); el.classList.add("on"); p0 = axis === "x" ? e.clientX : e.clientY; const r = $(panel).getBoundingClientRect(); v0 = axis === "x" ? r.width : r.height; };
  el.onpointermove = e => {
    if (!down) return;
    const d = (axis === "x" ? e.clientX : e.clientY) - p0, nv = clamp(v0 + sign * d, min, max());
    $("#edws").style.setProperty(prop, `${Math.round(nv)}px`);
  };
  el.onpointerup = el.onpointercancel = () => {
    down = false; el.classList.remove("on");
    const ws = $("#edws"); localStorage.setItem("edlayout", JSON.stringify({ lw: ws.style.getPropertyValue("--lw"), pw: ws.style.getPropertyValue("--pw"), bh: ws.style.getPropertyValue("--bh") }));
  };
}

/* ================= calques : modele, aimantation, redimensionnement, recadrage ================= */
const cropOf = (k: LayerKey): Box => (k === "gameplay" ? boxes.A : bgCrop);
const inRect = (r: Rect, nx: number, ny: number) => nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h;
/** Rectangle par défaut du gameplay : pleine largeur, proportions de la zone source A, centré verticalement. */
function defaultGameRect(): Rect {
  const A = boxes.A, h = (OW * (A.h * SH)) / (A.w * SW) / OH;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}
/** Zone source « remplir » : partie centrée de la vidéo qui a les proportions du rectangle (aucune déformation). */
function coverCrop(r: Rect): Box {
  const ar = (r.w * OW) / (r.h * OH); let cw = SH * ar, ch = SH; if (cw > SW) { cw = SW; ch = SW / ar; }
  return { x: (SW - cw) / 2 / SW, y: (SH - ch) / 2 / SH, w: cw / SW, h: ch / SH };
}
function resetLayers() {
  rects = { gameplay: defaultGameRect(), background: { x: 0, y: 0, w: 1, h: 1 } };
  bgCrop = coverCrop(rects.background);
}
function resetLayer(k: LayerKey) {
  if (k === "gameplay") { boxes.A = { x: 0, y: 0, w: 1, h: 1 }; rects.gameplay = defaultGameRect(); applyBoxes(); }
  else { rects.background = { x: 0, y: 0, w: 1, h: 1 }; bgCrop = coverCrop(rects.background); }
}
/** « Remplir » : le calque couvre tout le cadre ; « Ajuster » : il tient entièrement dans le cadre. Proportions conservées. */
function fitLayer(k: LayerKey, mode: "fill" | "fit") {
  const R = rects[k], ar = (R.w * OW) / (R.h * OH), wide = ar >= OW / OH, byW = mode === "fit" ? wide : !wide;
  const w = byW ? 1 : (OH * ar) / OW, h = byW ? OW / ar / OH : 1;
  rects[k] = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
  if (k === "background") bgCrop = coverCrop(rects[k]);
}
/** Le calque le plus haut sous le pointeur (le gameplay est au-dessus du fond ; `under` = prendre celui du dessous). */
function hitLayer(nx: number, ny: number, under = false): LayerKey | null {
  const gh = inRect(rects.gameplay, nx, ny), bh = inRect(rects.background, nx, ny);
  if (gh && !(under && bh)) return "gameplay";
  return bh ? "background" : null;
}
/** La zone source A a changé de proportions (moniteur source) : le calque gameplay suit, en gardant la déformation voulue. */
function syncGameRect(prev: Box) {
  const A = boxes.A, R = rects.gameplay, ca0 = (prev.w * SW) / (prev.h * SH), ca1 = (A.w * SW) / (A.h * SH);
  if (Math.abs(ca1 - ca0) < 1e-6) return;
  const h = clamp(R.h * (ca0 / ca1), MINR, MAXR);
  rects.gameplay = { x: R.x, y: R.y + R.h / 2 - h / 2, w: R.w, h };
}
/** Repères magnétiques : bords et centre du cadre, bords et centre de l'autre calque. */
function snapTargets(except: LayerKey | null): [number[], number[]] {
  const xs = [0, 0.5, 1], ys = [0, 0.5, 1];
  (["gameplay", "background"] as LayerKey[]).forEach(k => { if (k === except) return; const r = rects[k]; xs.push(r.x, r.x + r.w / 2, r.x + r.w); ys.push(r.y, r.y + r.h / 2, r.y + r.h); });
  return [xs, ys];
}
function nearest(v: number, targets: number[], tol: number): number | null {
  let best: number | null = null, bd = tol;
  for (const t of targets) { const d = Math.abs(t - v); if (d <= bd) { bd = d; best = t; } }
  return best;
}
/** Déplacement libre (le calque peut dépasser du cadre, il en reste toujours un bout visible). */
function moveLayer(key: LayerKey, st: Rect, dx: number, dy: number, tolX: number, tolY: number, snap: boolean) {
  let x = st.x + dx, y = st.y + dy; const gx: number[] = [], gy: number[] = [];
  if (snap) {
    const [xs, ys] = snapTargets(key); let bx: [number, number] | null = null, by: [number, number] | null = null;
    for (const o of [0, st.w / 2, st.w]) { const t = nearest(x + o, xs, tolX); if (t !== null && (!bx || Math.abs(t - x - o) < Math.abs(bx[0]))) bx = [t - x - o, t]; }
    for (const o of [0, st.h / 2, st.h]) { const t = nearest(y + o, ys, tolY); if (t !== null && (!by || Math.abs(t - y - o) < Math.abs(by[0]))) by = [t - y - o, t]; }
    if (bx) { x += bx[0]; gx.push(bx[1]); }
    if (by) { y += by[0]; gy.push(by[1]); }
  }
  rects[key] = { ...st, x: clamp(x, 0.05 - st.w, 0.95), y: clamp(y, 0.05 - st.h, 0.95) };
  showGuidesAt(gx, gy);
}
/** Redimensionnement par une poignée : le bord (ou coin) opposé reste fixe ; `lock` = proportions conservées ; `center` = depuis le centre. */
function resizeLayer(key: LayerKey, st: Rect, edge: string, dx: number, dy: number, lock: boolean, center: boolean, tolX: number, tolY: number): Rect {
  const hw = edge.includes("w"), he = edge.includes("e"), hn = edge.includes("n"), hs = edge.includes("s");
  const hor = he || hw, ver = hn || hs, gx: number[] = [], gy: number[] = [];
  if (!center) {   // aimantation du bord déplacé ; coin + proportions verrouillées : seul l'axe dominant est aimanté
    const [xs, ys] = snapTargets(key), domX = Math.abs(dx) / st.w >= Math.abs(dy) / st.h, both = lock && hor && ver;
    if (hor && (!both || domX)) { const e0 = he ? st.x + st.w : st.x, t = nearest(e0 + dx, xs, tolX); if (t !== null) { dx = t - e0; gx.push(t); } }
    if (ver && (!both || !domX)) { const e0 = hs ? st.y + st.h : st.y, t = nearest(e0 + dy, ys, tolY); if (t !== null) { dy = t - e0; gy.push(t); } }
  }
  const m = center ? 2 : 1;
  let w = clamp(st.w + (he ? dx : hw ? -dx : 0) * m, MINR, MAXR), h = clamp(st.h + (hs ? dy : hn ? -dy : 0) * m, MINR, MAXR);
  if (lock) {
    if (hor && ver) { const kx = w / st.w, ky = h / st.h, k = Math.abs(kx - 1) >= Math.abs(ky - 1) ? kx : ky; w = st.w * k; h = st.h * k; }
    else if (hor) h = st.h * (w / st.w); else w = st.w * (h / st.h);
    const lo = Math.max(1, MINR / Math.min(w, h)), hi = Math.min(1, MAXR / Math.max(w, h)), f = lo > 1 ? lo : hi; w *= f; h *= f;
  }
  const cx = st.x + st.w / 2, cy = st.y + st.h / 2;
  showGuidesAt(gx, gy);
  return {
    x: center || !hor ? cx - w / 2 : hw ? st.x + st.w - w : st.x,
    y: center || !ver ? cy - h / 2 : hn ? st.y + st.h - h : st.y,
    w, h,
  };
}
/** Recadrage : les poignées rognent le calque, son contenu reste en place (le rectangle et la zone source se réduisent ensemble, et se rallongent jusqu'aux limites de la vidéo). */
function cropLayer(key: LayerKey, st: Rect, sc: Box, edge: string, dx: number, dy: number, tolX: number, tolY: number): [Rect, Box] {
  const r: Rect = { ...st }, c: Box = { ...sc }, kx = sc.w / st.w, ky = sc.h / st.h, [xs, ys] = snapTargets(key), gx: number[] = [], gy: number[] = [];
  if (edge.includes("w")) { const t = nearest(st.x + dx, xs, tolX); if (t !== null) { dx = t - st.x; gx.push(t); } const d = clamp(dx, -sc.x / kx, st.w - MINR); r.x = st.x + d; r.w = st.w - d; c.x = sc.x + d * kx; c.w = sc.w - d * kx; }
  if (edge.includes("e")) { const e0 = st.x + st.w, t = nearest(e0 + dx, xs, tolX); if (t !== null) { dx = t - e0; gx.push(t); } const d = clamp(dx, MINR - st.w, (1 - sc.x - sc.w) / kx); r.w = st.w + d; c.w = sc.w + d * kx; }
  if (edge.includes("n")) { const t = nearest(st.y + dy, ys, tolY); if (t !== null) { dy = t - st.y; gy.push(t); } const d = clamp(dy, -sc.y / ky, st.h - MINR); r.y = st.y + d; r.h = st.h - d; c.y = sc.y + d * ky; c.h = sc.h - d * ky; }
  if (edge.includes("s")) { const e0 = st.y + st.h, t = nearest(e0 + dy, ys, tolY); if (t !== null) { dy = t - e0; gy.push(t); } const d = clamp(dy, MINR - st.h, (1 - sc.y - sc.h) / ky); r.h = st.h + d; c.h = sc.h + d * ky; }
  showGuidesAt(gx, gy);
  return [r, c];
}
/** Champs X / Y / Largeur / Hauteur du panneau Cadrage (pixels de sortie) mis à jour pendant les gestes. */
function syncLayerFields(force = false) {
  const k = selectedLayer; if (!k || layout !== "blur") return; const r = rects[k];
  const set = (id: string, v: number) => { const el = document.querySelector<HTMLInputElement>(id); if (el && (force || document.activeElement !== el)) el.value = String(Math.round(v)); };
  set("#lx", r.x * OW); set("#ly", r.y * OH); set("#lw", r.w * OW); set("#lh", r.h * OH);
}
function refreshLayerUi() { dirty = true; if (tab === "layout") renderPanel(); }

/* ================= poignees sur le moniteur + reperes magnetiques ================= */
type GT = { cx: number; cy: number; w: number; h: number; kind: "ovl" | "stk" | "txt" | "fg" | "bg" | "kb" };
const isLayerKind = (k: GT["kind"]) => k === "fg" || k === "bg";
function gizTarget(): GT | null {
  if (selItem) {
    const { k, i } = selItem;
    if (k === "ovl" && ovls[i] && cursor >= ovls[i].at && cursor < ovls[i].at + ovls[i].len) { const o = ovls[i]; return { cx: o.x, cy: o.y, w: o.w, h: ovlH(o), kind: "ovl" }; }
    if (k === "stk" && stks[i] && cursor >= stks[i].s && cursor < stks[i].e) { const t = stks[i]; return { cx: t.x, cy: t.y, w: t.size / OW, h: t.size / OH, kind: "stk" }; }
    if (k === "txt" && txts[i] && cursor >= txts[i].s && cursor < txts[i].e) {
      const t = txts[i]; cv.font = `bold ${t.size / 2}px "${style.font}"`;
      const tw = cv.measureText(t.t).width, lines = Math.max(1, Math.ceil(tw / (W * 0.88)));
      return { cx: t.x, cy: t.y, w: Math.min(tw + 14, W * 0.92) / W, h: (lines * (t.size / 2) * 1.2 + 8) / H, kind: "txt" };
    }
  }
  if (kbSel && kb.on && !selItem) { const G = kbGeom(); return { cx: kb.x, cy: kb.y, w: G.bw / OW, h: G.bh / OH, kind: "kb" }; }
  if (layout === "blur" && selectedLayer && !selItem && !kbSel) { const r = rects[selectedLayer]; return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h, kind: selectedLayer === "background" ? "bg" : "fg" }; }
  return null;
}
function drawGizmo() {
  const gz = document.querySelector<HTMLElement>("#gz"), box = gz?.querySelector<HTMLElement>(".gbox"); if (!gz || !box) return;
  const t = gizTarget(), selK: LayerKey | null = t && isLayerKind(t.kind) ? (t.kind === "bg" ? "background" : "gameplay") : null;
  const pc = (r: Rect) => `display:block;left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`;
  gz.querySelectorAll<HTMLElement>(".lout").forEach((o, i) => {   // contour discret des calques non sélectionnés : on voit où ils sont
    const k: LayerKey = i === 0 ? "gameplay" : "background";
    o.style.cssText = layout === "blur" && k !== selK ? pc(rects[k]) : "display:none";
  });
  if (!t) { box.style.display = "none"; return; }
  const lay = isLayerKind(t.kind);
  box.className = "gbox" + (lay ? ` lay ${t.kind}` : "") + (lay && cropMode ? " crop" : "");
  box.style.cssText = `display:block;left:${(t.cx - t.w / 2) * 100}%;top:${(t.cy - t.h / 2) * 100}%;width:${t.w * 100}%;height:${t.h * 100}%`;
  const lab = box.querySelector<HTMLElement>(".glab");
  if (lab) { lab.style.display = lay ? "" : "none"; if (lay && selK) lab.textContent = `${LAYER_NAMES[selK]}${cropMode ? " · recadrage" : ""} · ${Math.round(t.w * OW)}×${Math.round(t.h * OH)}`; }
}
const showGuides = (v2: boolean, h2: boolean) => { document.querySelector("#gz .gl.v")?.classList.toggle("on", v2); document.querySelector("#gz .gl.h")?.classList.toggle("on", h2); };
/** Repères magnétiques à des positions quelconques (fractions du cadre). */
function showGuidesAt(xs: number[], ys: number[]) {
  const h = document.querySelector<HTMLElement>("#gz .gdyn"); if (!h) return;
  h.innerHTML = xs.map(x => `<i class="gl v on" style="left:${x * 100}%"></i>`).join("") + ys.map(y => `<i class="gl h on" style="top:${y * 100}%"></i>`).join("");
}
/** Aimantation au centre du cadre (tolerance 1,5 %). */
function snapXY(nx: number, ny: number): [number, number, boolean, boolean] {
  const sx = Math.abs(nx - 0.5) < 0.015, sy = Math.abs(ny - 0.5) < 0.015;
  return [sx ? 0.5 : nx, sy ? 0.5 : ny, sx, sy];
}
function gizSize(k: GT["kind"]): number { if (k === "kb") return kb.scale; const i = selItem?.i ?? 0; return k === "ovl" ? ovls[i].w : k === "stk" ? stks[i].size : k === "txt" ? txts[i].size : 1; }
function gizSet(k: GT["kind"], val: number) {
  if (k === "kb") { kb.scale = clamp(val, 30, 300); kbCache = null; return; }
  if (isLayerKind(k)) return;
  const i = selItem?.i ?? 0;
  if (k === "ovl") ovls[i].w = clamp(val, 0.1, 1); else if (k === "stk") stks[i].size = clamp(val, 80, 900); else if (k === "txt") txts[i].size = clamp(val, 30, 220);
}
const HANDLES = ["nw", "ne", "sw", "se", "n", "e", "s", "w"];
function bindGizmo() {
  const gz = $("#gz"); let mode = "", ox = 0, oy = 0, d0 = 1, v0 = 1, edge = "", key: LayerKey = "gameplay", st: Rect = rects.gameplay, sc: Box = boxes.A, p0: [number, number] = [0, 0];
  const pos = (e: PointerEvent): [number, number, DOMRect] => { const r = $("#cvw").getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, r]; };
  gz.onpointerdown = e => {
    const tg = e.target as HTMLElement; if (!tg.closest(".gbox")) return;
    const t = gizTarget(); if (!t) return; const [px, py, r] = pos(e);
    gz.setPointerCapture(e.pointerId); e.preventDefault();
    if (tg.classList.contains("gh")) {
      edge = HANDLES.find(x => tg.classList.contains(x)) ?? "se";
      if (isLayerKind(t.kind)) { key = t.kind === "bg" ? "background" : "gameplay"; st = { ...rects[key] }; sc = { ...cropOf(key) }; p0 = [px, py]; mode = cropMode ? "lcrop" : "lsize"; return; }
      mode = "size"; d0 = Math.max(1, Math.hypot((px - t.cx) * r.width, (py - t.cy) * r.height)); v0 = gizSize(t.kind);
    } else if (!isLayerKind(t.kind)) { mode = "move"; ox = px - t.cx; oy = py - t.cy; }
  };
  gz.onpointermove = e => {
    if (!mode) return; const t = gizTarget(); if (!t) return; const [px, py, r] = pos(e), tolX = 7 / r.width, tolY = 7 / r.height;
    if (mode === "lsize") { rects[key] = resizeLayer(key, st, edge, px - p0[0], py - p0[1], layerLock[key] !== e.shiftKey, e.altKey, tolX, tolY); syncLayerFields(); }
    else if (mode === "lcrop") {
      const [nr, nc] = cropLayer(key, st, sc, edge, px - p0[0], py - p0[1], tolX, tolY);
      rects[key] = nr; Object.assign(cropOf(key), nc); if (key === "gameplay") applyBoxes(); syncLayerFields();
    }
    else if (mode === "size") gizSet(t.kind, v0 * (Math.hypot((px - t.cx) * r.width, (py - t.cy) * r.height) / d0));
    else {
      const [nx, ny, sx, sy] = snapXY(clamp(px - ox, 0.03, 0.97), clamp(py - oy, 0.03, 0.97)); showGuides(sx, sy);
      if (t.kind === "kb") { kb.x = nx; kb.y = ny; kbCache = null; }
      else if (!isLayerKind(t.kind)) { const it = t.kind === "ovl" ? ovls[selItem!.i] : t.kind === "stk" ? stks[selItem!.i] : txts[selItem!.i]; it.x = nx; it.y = ny; }
    }
    saveComposition(); dirty = true;
  };
  gz.onpointerup = gz.onpointercancel = () => { if ((mode === "size" || mode === "move") && (selItem || kbSel)) renderPanel(); if (mode) saveKb(); saveComposition(); mode = ""; showGuides(false, false); showGuidesAt([], []); };
}

/* ================= ouverture / fermeture ================= */
export function openEditor(game: EdGame, c: Ctx, at = 0) {
  closeEditor();
  g = game; ctx = c; alive = true; layout = "blur"; active = "A"; tab = "seq"; tool = "sel"; tz = 1; rects = { gameplay: { x: 0, y: 0.2, w: 1, h: 0.6 }, background: { x: 0, y: 0, w: 1, h: 1 } }; bgCrop = { x: 0, y: 0, w: 1, h: 1 }; blurSigma = 5; cropMode = false; layerLock = { gameplay: true, background: true }; selectedLayer = "gameplay";
  peaks = []; manual = []; caps = []; txts = []; stks = []; auds = []; ovls = []; mainVol = 1; sel = 0; ci = 0; cursor = 0; selItem = null; exporting = false; dirty = true; loadActEd(); kbSel = false;
  try { lib = JSON.parse(localStorage.getItem("vlib") ?? "[]"); } catch { lib = []; }
  try { style = { ...DEF, ...JSON.parse(localStorage.getItem("vstyle") ?? "{}") }; } catch { style = { ...DEF }; }
  try { const sv = JSON.parse(localStorage.getItem("vkb") ?? "{}"); if ((sv.v ?? 1) < 2) { delete sv.gap; delete sv.dur; delete sv.hist; }   /* nouveau design : espacement, duree et nombre d'actions par defaut */
    kb = { ...DEFKB, ...sv, cats: { ...DEFKB.cats, ...(sv.cats ?? {}) }, v: 2 }; } catch { kb = { ...DEFKB, cats: { ...DEFKB.cats } }; }
  kbSel = false; dragKb = false; kbCache = null; champSp = [];
  setAspect(localStorage.getItem("vasp") ?? "9:16", true); mz = localStorage.getItem("vmz") ?? "fit";
  const s0 = Math.max(0, g.duration ? Math.min(at, g.duration - 3) : at);
  segs = [{ s: s0, e: g.duration ? Math.min(g.duration, s0 + 30) : s0 + 30, speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }];
  lay();

  SW = 1920; SH = 1080; resetBoxes();
  loadComposition();
  // valeurs par defaut : l'editeur reste utilisable meme si la video ne se charge pas
  const host = $("#page"); host.classList.add("ed-mode");
  host.innerHTML = `
  <div class="ed" id="ed">
    <header class="edbar">
      <button class="back" id="eback" title="Retour : ferme l'éditeur">← Retour</button><b class="ttl">Éditeur vertical</b><small>${esc(g.title || g.champion)}</small><span class="sp"></span>
      <div class="prog" id="eprog" hidden><div id="ebar"></div><span id="epct">0 %</span><button class="btn s" id="ecan">Annuler</button></div>
      <button class="btn pri" id="eexp" title="Exporter le Short en MP4 (60 fps)">Exporter</button>
    </header>
    <div class="edws" id="edws">
      <div class="edtop">
        <section class="pnl" id="lp"><div class="ph">Projet <span class="mu">médias · presets · effets</span></div>
          <div class="tabs" id="tabs">${TABS.map(([k, l]) => `<button data-t="${k}" title="${TABTIP[k]}">${l}</button>`).join("")}</div><div id="pn" class="pbody"></div></section>
        <div class="spl x" id="spl1" title="Glisse pour redimensionner"></div>
        <section class="pnl" id="sm"><div class="ph">Moniteur source <span class="mu">cadrage du jeu</span></div>
          <div class="srcbody"><div class="srcw" id="srcw"><video id="ev" preload="auto"></video><div id="boxes"></div></div></div></section>
        <div class="spl x" id="spl2" title="Glisse pour redimensionner"></div>
        <section class="pnl" id="pm"><div class="ph">Moniteur de programme <span class="mu" id="pmfmt"></span></div>
          <div class="pmview" id="pmview"><div class="cvw" id="cvw"><canvas id="cv" width="${W}" height="${H}"></canvas>
            <div id="safe"><i class="sz t">Barre du haut</i><i class="sz r">Boutons</i><i class="sz b">Légende · musique</i></div>
            <div id="gz"><i class="lout" data-n="Gameplay"></i><i class="lout" data-n="Arrière-plan flou"></i><div class="gbox"><span class="glab"></span><i class="gh nw"></i><i class="gh n"></i><i class="gh ne"></i><i class="gh e"></i><i class="gh se"></i><i class="gh s"></i><i class="gh sw"></i><i class="gh w"></i></div><div class="gdyn"></div><i class="gl v"></i><i class="gl h"></i></div></div></div>
          <div class="mctl">
            <button class="ib" id="fbk" title="Image précédente ( , )">${SVGI("M6 6h2v12H6zM20 6v12L9.5 12z")}</button>
            <button class="btn" id="eplay" title="Lecture / Pause (Espace)">Lecture</button>
            <button class="ib" id="ffw" title="Image suivante ( ; )">${SVGI("M16 6h2v12h-2zM4 6v12l10.5-6z")}</button>
            <span id="etime" class="mu" title="Position / durée du montage">0:00 / 0:00</span>
            <button class="ib" id="pfs" title="Plein écran de l'aperçu (F)">${SVGI("M4 4h6v2H6v4H4zM14 4h6v6h-2V6h-4zM4 14h2v4h4v2H4zM18 14h2v6h-6v-2h4z")}</button><span class="sp"></span>
            <select id="asp" title="Format de sortie">${[["9:16", "9:16 Vertical"], ["16:9", "16:9 Paysage"], ["1:1", "1:1 Carré"], ["4:5", "4:5 Portrait"]].map(([k, l]) => `<option value="${k}"${k === asp ? " selected" : ""}>${l}</option>`).join("")}</select>
            <select id="mzoom" title="Zoom du moniteur">${[["fit", "Ajuster"], ["25", "25 %"], ["50", "50 %"], ["75", "75 %"], ["100", "100 %"], ["150", "150 %"], ["200", "200 %"], ["300", "300 %"]].map(([k, l]) => `<option value="${k}"${k === mz ? " selected" : ""}>${l}</option>`).join("")}</select>
            <button class="btn s" id="mzm" title="Dézoomer le moniteur (Ctrl+molette)">−</button><button class="btn s" id="mzp" title="Zoomer le moniteur (Ctrl+molette)">+</button>
            <button class="btn s" id="safeb" title="Affiche l'emplacement des boutons TikTok / Shorts / Reels (format vertical)">Zone de sécurité</button>
          </div></section>
      </div>
      <div class="spl y" id="spl3" title="Glisse pour redimensionner"></div>
      <section class="pnl" id="tp">
        <div class="tbar">
          <button class="btn s tool on" id="tsel" title="Sélection (V)">Sélection</button><button class="btn s tool" id="trz" title="Outil Rasoir : clique sur un élément pour le couper (C)">Rasoir</button><span class="vsep"></span>
          <button class="btn s" id="splitb" title="Scinder le clip à la position de lecture (S)">Scinder (S)</button><button class="btn s" id="delb" title="Supprime la sélection (Suppr)">Supprimer</button><button class="btn s" id="addb" title="Ajouter une séquence à la position de lecture">+ Séquence</button><span class="vsep"></span>
          <button class="btn s" id="mk" title="Ajouter un marqueur à la position de lecture (M)">+ Marqueur (M)</button><button class="btn s" id="pk" title="Détecter les pics audio : analyse le son pour suggérer des moments forts">Détecter les pics audio</button>
          <span class="sp"></span><span class="mu">Sortie <b id="tot"></b></span><span class="vsep"></span>
          <span class="mu">Zoom</span><button class="btn s" id="tzout" title="Dézoomer la timeline (Ctrl+molette)">−</button><button class="btn s" id="tzin" title="Zoomer la timeline (Ctrl+molette)">+</button><button class="btn s" id="tzfit" title="Ajuster la timeline à la largeur">Ajuster</button>
        </div>
        <div class="tover"><div id="ovw"></div></div>
        <div class="edrow" id="bnd"></div>
        <div id="mt" class="mscroll"></div>
        <div id="sug" class="chips"></div>
      </section>
    </div>
  </div>`;

  v = $<HTMLVideoElement>("#ev");
  cvEl = $<HTMLCanvasElement>("#cv"); cv = cvEl.getContext("2d")!;
  const mkc = () => { const c2 = document.createElement("canvas"); c2.width = W; c2.height = H; return c2.getContext("2d")!; };
  tc = mkc(); bg = document.createElement("canvas").getContext("2d")!; bg.canvas.width = Math.round(W / 10); bg.canvas.height = Math.round(H / 10);
  v.volume = clamp(Number(localStorage.getItem("vol") ?? 0.6), 0, 1);
  v.src = convertFileSrc(g.video);
  v.onloadedmetadata = () => {
    SW = v.videoWidth || 1920; SH = v.videoHeight || 1080;
    if (!g.duration) { g.duration = v.duration; const s0b = clamp(segs[0].s, 0, Math.max(0, g.duration - 3)); segs[0].s = s0b; segs[0].e = Math.min(g.duration, s0b + 30); }
    resetBoxes(); loadComposition(); buildBoxes(); lay(); layoutSource(); layoutMonitor(); seekOut(0); update();
  };
  v.onseeked = () => { dirty = true; };
  v.onplay = () => { $("#eplay").textContent = "Pause"; };
  v.onpause = () => { $("#eplay").textContent = "Lecture"; dirty = true; auds.forEach(a => a.el.pause()); ovls.forEach(o => o.el.pause()); };

  /* disposition : separateurs glissables, tailles memorisees, adaptation a la fenetre */
  const ws = $("#edws");
  try { const l = JSON.parse(localStorage.getItem("edlayout") ?? "{}"); for (const [k, p] of [["lw", "--lw"], ["pw", "--pw"], ["bh", "--bh"]]) if (l[k]) ws.style.setProperty(p, l[k]); } catch { /* defaut */ }
  const wsW = () => ws.clientWidth, wsH = () => ws.clientHeight, pwid = (id: string) => $(id).getBoundingClientRect().width;
  bindSplit("#spl1", "x", "#lp", "--lw", 1, 220, () => wsW() - pwid("#pm") - 12 - 200);
  bindSplit("#spl2", "x", "#pm", "--pw", -1, 250, () => wsW() - pwid("#lp") - 12 - 200);
  bindSplit("#spl3", "y", "#tp", "--bh", -1, 170, () => wsH() - 6 - 200);
  ro = new ResizeObserver(relayout);
  fsFn = relayout; window.addEventListener("resize", fsFn); document.addEventListener("fullscreenchange", fsFn);
  ro.observe(ws); ro.observe($("#pmview")); ro.observe(document.querySelector(".srcbody")!); ro.observe($("#mt"));

  $("#eback").onclick = () => { closeEditor(); ctx.back(); };
  $("#eplay").onclick = togglePlay; v.onclick = togglePlay; $("#pfs").onclick = togglePreviewFs;
  $("#edws").addEventListener("pointerdown", e => setActivePanel((e.target as HTMLElement).closest(".pnl")), true); setActivePanel($("#pm")); bindTips();
  $("#fbk").onclick = () => { v.pause(); seekOut(cursor - 1 / 60); }; $("#ffw").onclick = () => { v.pause(); seekOut(cursor + 1 / 60); };
  $("#splitb").onclick = splitAtCursor; $("#delb").onclick = deleteSel; $("#addb").onclick = addSeg;
  $("#mk").onclick = addMarker; $("#pk").onclick = detect;
  $("#tsel").onclick = () => setTool("sel"); $("#trz").onclick = () => setTool("razor");
  $("#tzin").onclick = () => setTz(tz * 1.5); $("#tzout").onclick = () => setTz(tz / 1.5); $("#tzfit").onclick = () => setTz(1);
  const asel = $<HTMLSelectElement>("#asp"); asel.onchange = () => { setAspect(asel.value); asel.blur(); };
  const zsel = $<HTMLSelectElement>("#mzoom"); zsel.onchange = () => { mz = zsel.value; localStorage.setItem("vmz", mz); layoutMonitor(); zsel.blur(); };
  bindMonitorView();
  $("#safeb").onclick = () => { safe = !safe; localStorage.setItem("vsafe", safe ? "1" : "0"); applySafe(); }; applySafe();
  listen<{ paths: string[] }>("tauri://drag-drop", e => { if (alive) importPaths(e.payload.paths ?? []); }).then(u => { if (alive) unl2 = u; else u(); });
  $("#eexp").onclick = exportNow; $("#ecan").onclick = () => invoke("cancel_export");
  $("#tabs").onclick = e => { const t = (e.target as HTMLElement).dataset.t; if (t) { tab = t; if (t === "kb" && kb.on) { kbSel = true; selItem = null; } else if (t !== "kb") kbSel = false; renderPanel(); dirty = true; } };
  bindOverview(); bindMaster(); bindCanvas(); bindGizmo();
  keyFn = onKey; document.addEventListener("keydown", keyFn);
  listen<number>("export-progress", e => {
    const p = Math.round(e.payload * 100);
    const bar = document.querySelector<HTMLElement>("#ebar"); if (bar) bar.style.width = p + "%";
    const t = document.querySelector<HTMLElement>("#epct"); if (t) t.textContent = p + " %";
  }).then(u => { if (alive) unl = u; else u(); });

  layoutMonitor(); renderPanel(); update(); ensureKbData();
  raf = requestAnimationFrame(tick);
}
const SVGI = (d: string) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="${d}"/></svg>`;

export function closeEditor() {
  if (!alive) return;
  alive = false; cancelAnimationFrame(raf);
  auds.forEach(a => { a.el.pause(); a.el.removeAttribute("src"); }); ovls.forEach(o => { o.el.pause(); o.el.removeAttribute("src"); });
  unl2?.(); unl2 = null;
  if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
  if (keyFn) document.removeEventListener("keydown", keyFn);
  keyFn = null; unl?.(); unl = null;
  if (fsFn) { window.removeEventListener("resize", fsFn); document.removeEventListener("fullscreenchange", fsFn); fsFn = null; }
  if (document.fullscreenElement) document.exitFullscreen();
  tipEl?.remove(); tipEl = null;
  ro?.disconnect(); ro = null; document.querySelector("#page")?.classList.remove("ed-mode");
}

/* ================= lecture : sequences, vitesse, audio additionnel ================= */
function tick() {
  if (!alive) return;
  if (!v.paused && segs.length) {
    cursor = curOut();
    const nextStart = ci + 1 < segs.length ? starts[ci + 1] : total;
    if (cursor >= nextStart - 0.001 || v.currentTime >= segs[ci].e) {
      if (ci + 1 < segs.length) { ci++; v.playbackRate = segs[ci].speed; v.currentTime = segs[ci].s; cursor = starts[ci]; }
      else seekOut(0);
    }
    syncAudio(); syncOvl(true);
  }
  if (!v.paused || dirty) {
    if (v.paused && ovls.length) syncOvl(false); try { draw(); drawGizmo(); } catch (e) { console.error(e); } playhead(); dirty = false; }
  raf = requestAnimationFrame(tick);
}
function syncAudio() {
  for (const a of auds) {
    const rel = cursor - a.at, el = a.el;
    if (rel >= 0 && rel < a.len) {
      const f = Math.min(a.fi > 0 ? rel / a.fi : 1, a.fo > 0 ? (a.len - rel) / a.fo : 1, 1);   // fondus d'entree / sortie
      el.volume = clamp(a.vol * Math.max(0, f), 0, 1);
      const want = a.src_in + rel;
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.35) el.currentTime = want;
    } else if (!el.paused) el.pause();
  }
}
function syncOvl(playing: boolean) {
  for (const o of ovls) {
    const rel = cursor - o.at, el = o.el;
    if (rel < 0 || rel >= o.len) { if (!el.paused) el.pause(); continue; }
    const want = o.src_in + rel; el.volume = clamp(o.vol, 0, 1);
    if (playing) {
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.3) el.currentTime = want;
    } else { if (!el.paused) el.pause(); if (!el.seeking && Math.abs(el.currentTime - want) > 0.04) el.currentTime = want; }
  }
}
function togglePlay() {
  if (v.paused) { if (cursor >= total - 0.05) seekOut(0); v.volume = clamp(mainVol, 0, 1); v.play(); } else v.pause();
}
function update() {
  lay(); drawOverview(); drawMaster(); drawBounds(); drawSuggestions(); applyBoxes();
  $("#tot").textContent = `${total.toFixed(1)} s`; $("#tot").className = total > MAXT ? "warn" : "";
  dirty = true;
}
function addMarker() { manual.push(segs[ci].s + (v.currentTime - segs[ci].s)); manual.sort((a, b) => a - b); update(); }

/* ================= edition des sequences ================= */
/** Applique une modification ; annulee si la duree totale depasse la limite. */
function setSeg(i: number, p: Partial<Seg>, quiet = false): boolean {
  const old = { ...segs[i] }; Object.assign(segs[i], p);
  const s = segs[i]; s.s = clamp(s.s, 0, dur() - 0.3); s.e = clamp(s.e, s.s + 0.3, dur());
  lay();
  if (total > MAXT) { segs[i] = old; lay(); if (!quiet) ctx.toast(`Durée maximale : ${MAXT} s`); return false; }
  return true;
}
function splitSeg() {
  const sg = segs[ci], T = sg.s + (cursor - starts[ci]) * sg.speed;   // position source calculee depuis la timeline
  if (T - sg.s < 0.2 || sg.e - T < 0.2) return ctx.toast("Place la tête de lecture à l'intérieur d'une séquence.");
  segs.splice(ci, 1, { ...sg, e: T }, { ...sg, s: T, tr: "cut", trd: 0.4 });
  sel = ci + 1; update(); seekOut(starts[sel]); renderPanel();
}
/** Rasoir : scinde l'element selectionne (texte, sticker, sous-titre, audio, incrustation) ou, sinon, la sequence video. */
function splitAtCursor() {
  if (!selItem) { splitSeg(); return; }
  const { k, i } = selItem, T = cursor, bad = () => ctx.toast("Place la tête de lecture à l'intérieur de l'élément sélectionné.");
  if (k === "txt" || k === "stk" || k === "cap") {
    const arr = (k === "txt" ? txts : k === "stk" ? stks : caps) as { s: number; e: number }[], it = arr[i];
    if (T <= it.s + 0.15 || T >= it.e - 0.15) return bad();
    arr.splice(i, 1, { ...it, e: T }, { ...it, s: T });
  } else if (k === "aud") {
    const it = auds[i]; if (T <= it.at + 0.15 || T >= it.at + it.len - 0.15) return bad();
    const cut = T - it.at; auds.splice(i, 1, { ...it, len: cut, fo: 0 }, { ...it, at: T, src_in: it.src_in + cut, len: it.len - cut, fi: 0, el: mkAudio(it.path) });
  } else {
    const it = ovls[i]; if (T <= it.at + 0.15 || T >= it.at + it.len - 0.15) return bad();
    const cut = T - it.at; ovls.splice(i, 1, { ...it, len: cut }, { ...it, at: T, src_in: it.src_in + cut, len: it.len - cut, el: mkVideo(it.path) });
  }
  selItem = null; drawMaster(); renderPanel(); dirty = true;
}
function deleteSel() {
  if (actSel.size) { deleteActs(); return; }
  if (selItem) { deleteItem(); return; }
  if (segs.length < 2) return ctx.toast("Il doit rester au moins une séquence.");
  segs.splice(sel, 1); sel = Math.min(sel, segs.length - 1); update(); seekOut(starts[sel]); renderPanel();
}
function addSeg() {
  const t = v.currentTime, e = Math.min(dur(), t + 10), s = Math.max(0, e - 10);
  segs.splice(sel + 1, 0, { s, e, speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }); lay();
  if (total > MAXT) { segs.splice(sel + 1, 1); lay(); return ctx.toast(`Durée maximale : ${MAXT} s`); }
  sel++; update(); seekOut(starts[sel]); renderPanel();
}
function moveSeg(d: number) {
  const j = sel + d; if (j < 0 || j >= segs.length) return;
  [segs[sel], segs[j]] = [segs[j], segs[sel]]; sel = j; update(); seekOut(starts[sel]); renderPanel();
}
function dupSeg() { segs.splice(sel + 1, 0, { ...segs[sel], tr: "cut" }); lay(); if (total > MAXT) { segs.splice(sel + 1, 1); lay(); return ctx.toast(`Durée maximale : ${MAXT} s`); } sel++; update(); renderPanel(); }
function focusAt(t: number) {
  const len = Math.min(30, segs[sel].e - segs[sel].s), s = clamp(t - 12, 0, Math.max(0, dur() - len));
  if (setSeg(sel, { s, e: s + len })) { update(); seekOut(starts[sel]); renderPanel(); }
}
function nudge(k: string) {
  const [w, d] = k.split(":"), dd = d === "f" ? 1 / 60 : d === "-f" ? -1 / 60 : Number(d);
  if (!setSeg(sel, w === "s" ? { s: segs[sel].s + dd } : { e: segs[sel].e + dd })) return;
  update(); seekOut(w === "s" ? starts[sel] : starts[sel] + lens[sel] - 0.02); v.pause();
}

function onKey(e: KeyboardEvent) {
  const tg = e.target as HTMLElement;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tg.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === "escape" && layout === "blur" && (cropMode || selectedLayer)) { if (cropMode) cropMode = false; else selectedLayer = null; refreshLayerUi(); }
  else if (k === " ") { e.preventDefault(); togglePlay(); }
  else if (k === "s") splitAtCursor();
  else if (k === "f") togglePreviewFs();
  else if (k === "v") setTool("sel");
  else if (k === "c") setTool("razor");
  else if (k === "delete" || k === "backspace") { e.preventDefault(); deleteSel(); }
  else if (k === "a" && (e.ctrlKey || e.metaKey) && tab === "kb") { e.preventDefault(); actSel = new Set(kbActions(false).map(a => a.id)); drawMaster(); renderPanel(); }
  else if (k === "i") { if (setSeg(sel, { s: segs[ci].s + (v.currentTime - segs[ci].s) })) update(); }
  else if (k === "o") { if (setSeg(sel, { e: v.currentTime })) update(); }
  else if (k === "m") addMarker();
  else if (k === "arrowleft") { e.preventDefault(); seekOut(cursor - 1); }
  else if (k === "arrowright") { e.preventDefault(); seekOut(cursor + 1); }
  else if (k === ",") { v.pause(); seekOut(cursor - 1 / 60); }
  else if (k === ";" || k === ".") { v.pause(); seekOut(cursor + 1 / 60); }
}

/* ================= apercu vertical (canvas) ================= */
/** Calque d'arrière-plan : zone source -> petit canevas flouté (léger) -> découpé au rectangle du calque. Même échelle de flou que l'export. */
function paintBlurLayer(c: CanvasRenderingContext2D) {
  const R = rects.background, K = bgCrop, bw = bg.canvas.width, bh = bg.canvas.height, sd = (blurSigma * bw) / 108;
  const dx = R.x * bw, dy = R.y * bh, dw = R.w * bw, dh = R.h * bh, sx = K.x * SW, sy = K.y * SH, sw = K.w * SW, sh = K.h * SH;
  const m = Math.ceil(sd * 2.5), kx = sw / dw, ky = sh / dh;   // marge source : évite les bords assombris par le flou
  const l = Math.min(sx, m * kx), t = Math.min(sy, m * ky), rr = Math.min(SW - sx - sw, m * kx), bb = Math.min(SH - sy - sh, m * ky);
  bg.save(); bg.clearRect(0, 0, bw, bh); bg.filter = sd > 0.05 ? `blur(${sd}px)` : "none";
  bg.drawImage(v, sx - l, sy - t, sw + l + rr, sh + t + bb, dx - l / kx, dy - t / ky, dw + (l + rr) / kx, dh + (t + bb) / ky);
  bg.restore();
  c.save(); c.beginPath(); c.rect(R.x * W, R.y * H, R.w * W, R.h * H); c.clip();
  c.drawImage(bg.canvas, 0, 0, W, H); c.fillStyle = "rgba(0,0,0,.2)"; c.fillRect(R.x * W, R.y * H, R.w * W, R.h * H); c.restore();
}
function compose(c: CanvasRenderingContext2D) {
  c.fillStyle = "#000"; c.fillRect(0, 0, W, H); c.imageSmoothingEnabled = true; c.imageSmoothingQuality = "high";
  const src = (b: Box): [number, number, number, number] => [b.x * SW, b.y * SH, b.w * SW, b.h * SH];
  const A = boxes.A;
  if (layout === "center") c.drawImage(v, ...src(A), 0, 0, W, H);
  else if (layout === "blur") {
    paintBlurLayer(c);
    const R = rects.gameplay; c.drawImage(v, ...src(A), R.x * W, R.y * H, R.w * W, R.h * H);
  } else {
    const h2 = hb() / 2, ha = H - h2;
    c.drawImage(v, ...src(A), 0, pipTop ? h2 : 0, W, ha);
    c.drawImage(v, ...src(boxes.B), 0, pipTop ? 0 : ha, W, h2);
  }
}
function draw() {
  if (v.readyState < 2) return;
  const z = zoomAt(ci, cursor);
  if (z === 1) compose(cv);
  else { compose(tc); cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H); cv.drawImage(tc.canvas, (W * (1 - z)) / 2, (H * (1 - z)) / 2, W * z, H * z); }
  for (const o of ovls) if (cursor >= o.at && cursor < o.at + o.len && o.el.readyState >= 2 && o.el.videoWidth) {
    const w = o.w * W, h = w * (o.el.videoHeight / o.el.videoWidth);
    cv.drawImage(o.el, o.x * W - w / 2, o.y * H - h / 2, w, h);
  }
  for (const s of stks) if (cursor >= s.s && cursor < s.e) {
    cv.font = `${s.size / 2}px "Segoe UI Emoji","Apple Color Emoji",sans-serif`; cv.textAlign = "center"; cv.textBaseline = "middle"; cv.fillStyle = "#fff";
    cv.fillText(s.emoji, s.x * W, s.y * H);
  }
  drawKb();
  for (const t of txts) if (cursor >= t.s && cursor < t.e) paintWords(t.t.trim().split(/\s+/).filter(Boolean), 999, -1, t.y * H, t.size / 2, t.color, t.x * W);
  const c = caps.find(x => cursor >= x.s && cursor < x.e);
  if (c) {
    const words = c.t.trim().split(/\s+/).filter(Boolean); if (!words.length) return;
    const idx = Math.min(words.length - 1, Math.floor(((cursor - c.s) / (c.e - c.s)) * words.length));
    paintWords(words, style.anim === "word" ? idx + 1 : words.length, style.anim === "none" ? -1 : idx, style.pos * H, style.size / 2, style.color, W / 2);
  }
}
function paintWords(words: string[], shown: number, hi: number, yc: number, px: number, color: string, cx: number) {
  if (!words.length) return;
  cv.font = `bold ${px}px "${style.font}"`; cv.textBaseline = "middle"; cv.textAlign = "left"; cv.lineJoin = "round";
  const sp = cv.measureText(" ").width, ws = words.slice(0, shown).map(w => cv.measureText(w).width);
  const lines: number[][] = []; let line: number[] = [], lw = 0;
  ws.forEach((m, i) => { if (line.length && lw + sp + m > W * 0.88) { lines.push(line); line = []; lw = 0; } lw += (line.length ? sp : 0) + m; line.push(i); });
  if (line.length) lines.push(line);
  const lh = px * 1.15; let y = yc - ((lines.length - 1) * lh) / 2;
  for (const ln of lines) {
    let x = cx - (ln.reduce((s, i) => s + ws[i], 0) + sp * (ln.length - 1)) / 2;
    for (const i of ln) {
      if (style.outlineW > 0) {
        cv.shadowColor = "rgba(0,0,0,.85)"; cv.shadowOffsetX = cv.shadowOffsetY = style.shadow / 2;
        cv.lineWidth = style.outlineW; cv.strokeStyle = style.outline; cv.strokeText(words[i], x, y);
      }
      cv.shadowColor = "transparent"; cv.fillStyle = i === hi ? style.hl : color; cv.fillText(words[i], x, y);
      x += ws[i] + sp;
    }
    y += lh;
  }
}
/** Bande de l'apercu occupee par un calque (pour cadrer directement sur le canevas). */
function bandAt(ny: number): { k: K; hgt: number } {
  if (layout === "split") { const f = hb() / OH; return pipTop ? (ny < f ? { k: "B", hgt: f } : { k: "A", hgt: 1 - f }) : (ny < 1 - f ? { k: "A", hgt: 1 - f } : { k: "B", hgt: f }); }
  if (layout === "blur") return { k: "A", hgt: Math.min(1, (W * (boxes.A.h * SH)) / (boxes.A.w * SW) / H) };
  return { k: "A", hgt: 1 };
}
const ovlH = (o: Ovl) => (o.w * W * ((o.el.videoHeight || 9) / (o.el.videoWidth || 16))) / H;
function hitOvl(nx: number, ny: number): number {
  for (let i = ovls.length - 1; i >= 0; i--) { const o = ovls[i]; if (cursor >= o.at && cursor < o.at + o.len && Math.abs(nx - o.x) <= o.w / 2 && Math.abs(ny - o.y) <= ovlH(o) / 2) return i; }
  return -1;
}
/** Texte / sticker / incrustation : on les deplace en glissant sur l'apercu ; sinon, glisser = cadrer la video, molette = zoom. */
function bindCanvas() {
  let pan: { k: K; st: Box; x0: number; y0: number; hpx: number } | null = null;
  let ld: { key: LayerKey; st: Rect; x0: number; y0: number; moved: boolean } | null = null;
  cvEl.onpointerdown = e => {
    if (e.button !== 0) return;
    const r = cvEl.getBoundingClientRect(), nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height;
    let best: Sel = null, bd = 0.13;
    txts.forEach((t, i) => { if (cursor >= t.s && cursor < t.e) { const d = Math.hypot(nx - t.x, ny - t.y); if (d < bd) { bd = d; best = { k: "txt", i }; } } });
    stks.forEach((t, i) => { if (cursor >= t.s && cursor < t.e) { const d = Math.hypot(nx - t.x, ny - t.y); if (d < bd) { bd = d; best = { k: "stk", i }; } } });
    if (!best) { const oi = hitOvl(nx, ny); if (oi >= 0) best = { k: "ovl", i: oi }; }
    cvEl.setPointerCapture(e.pointerId);
    if (!best && kb.on) {   // clic sur l'overlay d'actions : on le selectionne pour le deplacer / redimensionner
      const G = kbGeom();
      if (Math.abs(nx - kb.x) <= G.bw / OW / 2 && Math.abs(ny - kb.y) <= G.bh / OH / 2) { kbSel = true; selItem = null; dragO = true; dragKb = true; drawMaster(); dirty = true; return; }
    }
    if (best) kbSel = false;
    if (best) { selItem = best; dragO = true; drawMaster(); dirty = true; return; }
    kbSel = false;
    if (layout === "blur") {   // clic sur un calque : on le selectionne et on peut le glisser dans le meme geste (Alt = calque du dessous)
      const hit = hitLayer(nx, ny, e.altKey), hadItem = selItem !== null; selItem = null;
      if (hadItem) drawMaster();
      if (hit !== selectedLayer) { selectedLayer = hit; refreshLayerUi(); }
      if (hit) ld = { key: hit, st: { ...rects[hit] }, x0: nx, y0: ny, moved: false };
      dirty = true; return;
    }
    const bd2 = bandAt(ny); pan = { k: bd2.k, st: { ...boxes[bd2.k] }, x0: e.clientX, y0: e.clientY, hpx: bd2.hgt * r.height }; active = bd2.k; applyBoxes();
  };
  cvEl.onpointermove = e => {
    const r = cvEl.getBoundingClientRect();
    if (ld) {
      const nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height;
      if (!ld.moved && Math.hypot((nx - ld.x0) * r.width, (ny - ld.y0) * r.height) < 3) return;   // simple clic : pas de glissement involontaire
      ld.moved = true; moveLayer(ld.key, ld.st, nx - ld.x0, ny - ld.y0, 7 / r.width, 7 / r.height, !e.ctrlKey);
      syncLayerFields(); saveComposition(); dirty = true;
    } else if (dragO && dragKb) {
      const [sx2, sy2, gx, gy] = snapXY(clamp((e.clientX - r.left) / r.width, 0.03, 0.97), clamp((e.clientY - r.top) / r.height, 0.03, 0.97));
      kb.x = sx2; kb.y = sy2; kbCache = null; showGuides(gx, gy); dirty = true;
    } else if (dragO && selItem) {
      const it = selItem.k === "txt" ? txts[selItem.i] : selItem.k === "stk" ? stks[selItem.i] : ovls[selItem.i];
      const [sx2, sy2, gx, gy] = snapXY(clamp((e.clientX - r.left) / r.width, 0.03, 0.97), clamp((e.clientY - r.top) / r.height, 0.03, 0.97));
      it.x = sx2; it.y = sy2; showGuides(gx, gy); dirty = true;
    } else if (pan) {
      const b = boxes[pan.k];
      b.x = clamp(pan.st.x - ((e.clientX - pan.x0) / r.width) * pan.st.w, 0, 1 - b.w);
      b.y = clamp(pan.st.y - ((e.clientY - pan.y0) / pan.hpx) * pan.st.h, 0, 1 - b.h);
      applyBoxes(); dirty = true;
    } else if (layout === "blur" && !e.buttons) cvEl.style.cursor = hitLayer((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height) ? "move" : "";
  };
  cvEl.onpointerup = cvEl.onpointercancel = () => { if (dragKb) saveKb(); if (ld) saveComposition(); dragO = false; dragKb = false; pan = null; ld = null; showGuides(false, false); showGuidesAt([], []); };
  cvEl.onwheel = e => {
    if (e.ctrlKey) return;   // Ctrl + molette : zoom du moniteur (gere par la vue)
    e.preventDefault();
    const r = cvEl.getBoundingClientRect(), nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height;
    const oi = hitOvl(nx, ny);
    if (oi >= 0) { ovls[oi].w = clamp(ovls[oi].w * (e.deltaY < 0 ? 1.06 : 0.94), 0.1, 1); dirty = true; return; }
    if (layout === "blur") {   // molette : taille du calque survole (ou selectionne), proportions conservees, depuis son centre
      const k = hitLayer(nx, ny) ?? selectedLayer; if (!k) return;
      const R = rects[k], f = e.deltaY < 0 ? 1.05 : 1 / 1.05, w = R.w * f, h = R.h * f;
      if (w < MINR || h < MINR || w > MAXR || h > MAXR) return;
      rects[k] = { x: R.x + (R.w - w) / 2, y: R.y + (R.h - h) / 2, w, h };
      if (selectedLayer !== k) { selectedLayer = k; refreshLayerUi(); }
      syncLayerFields(); saveComposition(); dirty = true; return;
    }
    const k = bandAt(ny).k, b = boxes[k], f = e.deltaY < 0 ? 0.93 : 1.07, ar = target(k), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    if (ar) { let w = clamp(b.w * f, 0.06, 1), h = hOf(w, ar); if (h > 1) { h = 1; w = wOf(h, ar); } b.w = w; b.h = h; }
    else { b.w = clamp(b.w * f, 0.06, 1); b.h = clamp(b.h * f, 0.06, 1); }
    b.x = clamp(cx - b.w / 2, 0, 1 - b.w); b.y = clamp(cy - b.h / 2, 0, 1 - b.h); active = k; applyBoxes(); dirty = true;
  };
}

/* ================= recadrage sur la video source ================= */
function buildBoxes() {
  const host = $("#boxes"), ks: K[] = layout === "split" ? ["A", "B"] : ["A"];
  host.innerHTML = ks.map(k => `<div class="cb ${k}" data-k="${k}"><span class="hd"></span><i>${k}</i></div>`).join("");
  host.querySelectorAll<HTMLElement>(".cb").forEach(el => {
    const k = el.dataset.k as K; let mode = "", sx = 0, sy = 0, st: Box = boxes[k];
    el.onpointerdown = e => { active = k; mode = (e.target as HTMLElement).classList.contains("hd") ? "size" : "move"; sx = e.clientX; sy = e.clientY; st = { ...boxes[k] }; el.setPointerCapture(e.pointerId); e.preventDefault(); applyBoxes(); };
    el.onpointermove = e => {
      if (!mode) return;
      const r = $("#srcw").getBoundingClientRect(), dx = (e.clientX - sx) / r.width, dy = (e.clientY - sy) / r.height, b = boxes[k], prev = { ...b };
      if (mode === "move") { b.x = clamp(st.x + dx, 0, 1 - b.w); b.y = clamp(st.y + dy, 0, 1 - b.h); }
      else {
        const ar = target(k);
        if (ar) { let w = clamp(st.w + dx, 0.06, 1 - st.x), h = hOf(w, ar); if (st.y + h > 1) { h = 1 - st.y; w = wOf(h, ar); } b.w = w; b.h = h; }
        else { b.w = clamp(st.w + dx, 0.06, 1 - st.x); b.h = clamp(st.h + dy, 0.06, 1 - st.y); }
      }
      if (k === "A" && layout === "blur") syncGameRect(prev);
      applyBoxes(); saveComposition(); dirty = true;
    };
    el.onpointerup = el.onpointercancel = () => { mode = ""; saveComposition(); };
  });
  applyBoxes();
}
function applyBoxes() {
  document.querySelectorAll<HTMLElement>(".cb").forEach(el => {
    const b = boxes[el.dataset.k as K];
    el.style.cssText = `left:${b.x * 100}%;top:${b.y * 100}%;width:${b.w * 100}%;height:${b.h * 100}%`;
    el.classList.toggle("act", el.dataset.k === active);
  });
}

/* ================= vue d'ensemble de la partie ================= */
const catOf = (k: string) => k === "kill" || k === "multikill" ? "k" : k === "death" ? "d" : k === "assist" ? "a" : "o";
function drawOverview() {
  const d = dur(), pc = (t: number) => (t / d) * 100;
  const ev = g.events.filter(e => e.mine && e.kind !== "assist").map(e => `<i class="m ${catOf(e.kind)}" style="left:${pc(e.video_time)}%"></i>`).join("");
  const pk = peaks.map(t => `<i class="m p" style="left:${pc(t)}%"></i>`).join("");
  const mn = manual.map(t => `<i class="m u" style="left:${pc(t)}%"></i>`).join("");
  const bl = segs.map((s, i) => `<div class="sg2${i === sel ? " sel" : ""}" data-i="${i}" style="left:${pc(s.s)}%;width:${pc(s.e - s.s)}%">${i === sel ? '<span class="hl"></span><span class="hr"></span>' : `<b>${i + 1}</b>`}</div>`).join("");
  $("#ovw").innerHTML = `${ev}${pk}${mn}${bl}`;
}
function bindOverview() {
  const el = $("#ovw"); let mode = "", off = 0;
  const tAt = (e: PointerEvent) => { const r = el.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * dur(); };
  el.onpointerdown = e => {
    const t = tAt(e), tg = e.target as HTMLElement, c = tg.classList, blk = tg.closest<HTMLElement>(".sg2");
    if (c.contains("hl")) mode = "l"; else if (c.contains("hr")) mode = "r";
    else if (blk && +blk.dataset.i! === sel) { mode = "m"; off = t - segs[sel].s; }
    else if (blk) { sel = +blk.dataset.i!; update(); seekOut(starts[sel]); renderPanel(); return; }
    else { focusAt(t + 12); return; }
    el.setPointerCapture(e.pointerId);
  };
  el.onpointermove = e => {
    if (!mode) return;
    const t = tAt(e), sg = segs[sel], len = sg.e - sg.s;
    if (mode === "l") setSeg(sel, { s: clamp(t, Math.max(0, sg.e - 180), sg.e - 0.3) }, true);
    else if (mode === "r") setSeg(sel, { e: clamp(t, sg.s + 0.3, dur()) }, true);
    else { const s = clamp(t - off, 0, dur() - len); setSeg(sel, { s, e: s + len }, true); }
    update(); seekOut(mode === "r" ? starts[sel] + lens[sel] - 0.05 : starts[sel]);
  };
  el.onpointerup = el.onpointercancel = () => { if (mode) renderPanel(); mode = ""; };
}
function drawBounds() {
  const sg = segs[sel], btn = (w: string, a: string, b: string) =>
    `<button class="btn s" data-n="${w}:-1">−1 s</button><button class="btn s" data-n="${w}:-f">−1 img</button><button class="btn s" data-n="${w}:f">+1 img</button><button class="btn s" data-n="${w}:1">+1 s</button>`;
  $("#bnd").innerHTML = `<span>Séquence ${sel + 1} · début <b>${fmt1(sg.s)}</b></span>${btn("s", "", "")}<span class="sp"></span><span>fin <b>${fmt1(sg.e)}</b></span>${btn("e", "", "")}`;
  document.querySelectorAll<HTMLElement>("#bnd [data-n]").forEach(b => (b.onclick = () => nudge(b.dataset.n!)));
}

/* ================= timeline multipiste ================= */
function seItem(k: Kind, i: number): [number, number] {
  if (k === "txt") return [txts[i].s, txts[i].e]; if (k === "stk") return [stks[i].s, stks[i].e];
  if (k === "cap") return [caps[i].s, caps[i].e];
  if (k === "ovl") return [ovls[i].at, ovls[i].at + ovls[i].len];
  return [auds[i].at, auds[i].at + auds[i].len];
}
function setSE(k: Kind, i: number, s: number, e: number) {
  if (k === "aud" || k === "ovl") {
    const it = k === "aud" ? auds[i] : ovls[i]; it.at = Math.max(0, s);
    it.len = clamp(e - it.at, 0.3, Math.max(0.3, it.fdur - it.src_in)); return;
  }
  const it = k === "txt" ? txts[i] : k === "stk" ? stks[i] : caps[i]; it.s = Math.max(0, s); it.e = Math.max(it.s + 0.3, e);
}
function drawMaster() {
  const T = Math.max(total, 1), pc = (t: number) => (t / T) * 100;
  const blk = (k: string, i: number, s: number, e: number, txt: string, cls = "", rz = true) =>
    `<div class="blk ${k}${cls}" data-k="${k}" data-i="${i}" style="left:${pc(s)}%;width:${Math.max(0.8, pc(e - s))}%"><span>${esc(txt)}</span>${rz ? '<i class="rz"></i>' : ""}</div>`;
  const on = (k: Kind, i: number) => (selItem && selItem.k === k && selItem.i === i ? " sel" : "");
  const LH = 20, A2 = kbActions(false), laneEnd: number[] = [];
  const lanes = A2.map(a => { let l = laneEnd.findIndex(en => en <= a.T + 0.001); if (l < 0) { l = laneEnd.length; laneEnd.push(0); } laneEnd[l] = a.T + a.len; return Math.min(l, 3); });
  const actH = Math.max(1, Math.min(4, laneEnd.length)) * LH + 6;
  const actsHtml = A2.map((a, i) => `<div class="blk act c-${a.cat}${actSel.has(a.id) ? " sel" : ""}${a.est ? " est" : ""}" data-k="act" data-id="${esc(a.id)}" title="${esc(a.name)} · ${fmt1(a.T)} → ${fmt1(a.T + a.len)}${a.est ? " (estimé)" : ""}" style="left:${pc(a.T)}%;width:${Math.max(0.8, pc(a.len))}%;top:${lanes[i] * LH + 3}px;height:${LH - 2}px"><i class="rl"></i>${a.icon ? `<img src="${esc(a.icon)}" alt="">` : a.glyph !== a.label ? `<em>${esc(a.glyph)}</em>` : ""}<span>${esc(a.label)}</span><i class="rz"></i></div>`).join("");
  const rows = [
    segs.map((s, i) => blk("seg", i, starts[i], starts[i] + lens[i], `${i + 1} · ${s.speed}×${s.zoom > 1.001 ? " ⌕" : ""}`, i === sel ? " sel" : "", false)).join(""),
    ovls.map((o, i) => blk("ovl", i, o.at, o.at + o.len, o.name, on("ovl", i))).join(""),
    txts.map((t, i) => blk("txt", i, t.s, t.e, t.t, on("txt", i))).join("") + stks.map((t, i) => blk("stk", i, t.s, t.e, t.emoji, on("stk", i))).join(""),
    blk("gam", 0, 0, total, `Jeu · ${Math.round(mainVol * 100)} %`, "", false),
    auds.map((a, i) => blk("aud", i, a.at, a.at + a.len, a.name + (a.duck ? " · duck" : ""), on("aud", i))).join(""),
    caps.map((c, i) => blk("cap", i, c.s, c.e, c.t, on("cap", i))).join(""),
    actsHtml,
  ];
  rows.splice(1, 0, rows.pop() as string);   // la piste Actions juste sous la video : visible sans defiler
  const mt = $("#mt"), wpx = Math.max(300, mt.clientWidth - 78) * tz;
  const step = [1, 2, 5, 10, 15, 30, 60, 120].find(s => (s / T) * wpx >= 64) ?? 120;
  let ticks = ""; for (let t = 0; t <= T + 0.01; t += step) ticks += `<i style="left:${pc(t)}%"><b>${fmt(t)}</b></i>`;
  mt.innerHTML = `<div class="mrows" style="width:calc(78px + (100% - 78px) * ${tz})">
    <div class="ml"><span class="rl"></span>${["Vidéo", "Actions", "Incrustation", "Texte", "Audio jeu", "Audio ext.", "Sous-titres"].map((n, i) => i === 1 ? `<span class="l1 lab-act" data-lab="act" style="height:${actH}px;line-height:${actH}px" title="Ouvrir les filtres et réglages des actions">${n}</span>` : `<span class="l${i % 2}">${n}</span>`).join("")}</div>
    <div class="mtr" id="mtr"><div class="ruler">${ticks}</div>${rows.map((r, i) => `<div class="trk r${i % 2}"${i === 1 ? ` data-trk="act" style="height:${actH}px"` : ""}>${r}</div>`).join("")}<div id="mph"></div></div></div>`;
}
function setTool(t: "sel" | "razor") {
  tool = t;
  document.querySelector("#tsel")?.classList.toggle("on", t === "sel"); document.querySelector("#trz")?.classList.toggle("on", t === "razor");
  document.querySelector("#mt")?.classList.toggle("razor", t === "razor");
}
function setTz(z: number) { tz = clamp(z, 1, 30); drawMaster(); dirty = true; }
function bindMaster() {
  const el = $("#mt"); let drag = "", it: { k: Kind; i: number } | null = null, o: [number, number] = [0, 0], x0 = 0, segI = 0, moved = false;
  /** Geste en cours sur la piste Actions : deplacer (mv), rogner le debut (l) ou la fin (r), ou selection par zone (lasso). */
  let ad: { mode: "mv" | "l" | "r" | "lasso"; x0: number; t0: number; base: Set<string>; st: Map<string, { ds: number; len: number; T: number }>; moved: boolean; id: string } | null = null;
  const rect = () => $("#mtr").getBoundingClientRect();
  const tAt = (x: number) => { const r = rect(); return clamp((x - r.left) / r.width, 0, 1) * Math.max(total, 1); };
  el.addEventListener("click", e => { if ((e.target as HTMLElement).closest("[data-lab=act]")) { tab = "kb"; if (kb.on) { kbSel = true; selItem = null; } renderPanel(); dirty = true; } });
  el.onpointerdown = e => {
    const tg = e.target as HTMLElement, b = tg.closest<HTMLElement>(".blk");
    if (!tg.closest("#mtr")) return;
    el.setPointerCapture(e.pointerId);
    const multi = e.shiftKey || e.ctrlKey || e.metaKey;
    if (b?.dataset.k === "act" && tool !== "razor") {
      const id = b.dataset.id!, A = new Map(kbActions(false).map(a => [a.id, a] as const));
      if (multi) { if (actSel.has(id)) actSel.delete(id); else actSel.add(id); } else if (!actSel.has(id)) actSel = new Set([id]);
      selItem = null;
      if (actSel.has(id)) {
        const st = new Map<string, { ds: number; len: number; T: number }>();
        for (const sid of actSel) { const a = A.get(sid); if (a) st.set(sid, { ds: actEd[sid]?.ds ?? 0, len: a.len, T: a.T }); }
        ad = { mode: tg.classList.contains("rz") ? "r" : tg.classList.contains("rl") ? "l" : "mv", x0: e.clientX, t0: 0, base: new Set(), st, moved: false, id };
        if (!multi && A.get(id)) seekOut(A.get(id)!.T);
      }
      drawMaster(); if (tab === "kb") renderPanel(); dirty = true; return;
    }
    if (!b && tg.closest('[data-trk="act"]') && tool !== "razor") {   // glisser sur la piste vide : selection par zone
      ad = { mode: "lasso", x0: e.clientX, t0: tAt(e.clientX), base: multi ? new Set(actSel) : new Set(), st: new Map(), moved: false, id: "" };
      selItem = null; seekOut(tAt(e.clientX)); return;
    }
    actSel = new Set();
    if (!b || b.dataset.k === "gam") { drag = "scrub"; seekOut(tAt(e.clientX)); drawMaster(); if (b) { tab = "audio"; renderPanel(); } return; }
    const k = b.dataset.k as string, i = +b.dataset.i!;
    if (tool === "razor") {   // outil Rasoir : un clic coupe l'element a cet endroit
      seekOut(tAt(e.clientX));
      if (k === "act") { drag = ""; return; }
      if (k === "seg") { sel = ci; selItem = null; splitSeg(); } else { selItem = { k: k as Kind, i }; splitAtCursor(); }
      drag = ""; return;
    }
    if (k === "seg") { sel = i; selItem = null; segI = i; x0 = e.clientX; moved = false; drag = "seg"; update(); seekOut(tAt(e.clientX)); renderPanel(); return; }
    it = { k: k as Kind, i }; selItem = it; o = seItem(it.k, i); x0 = e.clientX;
    drag = tg.classList.contains("rz") ? "rz" : "mv"; drawMaster(); renderPanel(); dirty = true;
  };
  el.onpointermove = e => {
    if (ad) {
      const dt = ((e.clientX - ad.x0) / rect().width) * Math.max(total, 1);
      if (Math.abs(e.clientX - ad.x0) > 4) ad.moved = true;
      if (ad.mode === "lasso") {
        if (!ad.moved) return;
        const a1 = tAt(e.clientX), lo = Math.min(ad.t0, a1), hi = Math.max(ad.t0, a1), sel2 = new Set(ad.base);
        for (const a of kbActions(false)) if (a.T <= hi && a.T + a.len >= lo) sel2.add(a.id);
        actSel = sel2; drawMaster(); dirty = true; return;
      }
      if (!ad.moved) return;
      let d = dt; const p = ad.st.get(ad.id), tol = (6 / rect().width) * Math.max(total, 1);
      if (p) { const edge = ad.mode === "r" ? p.T + p.len + d : p.T + d; if (Math.abs(edge - cursor) < tol) d += cursor - edge; }   // aimantation sur la tete de lecture
      for (const sv of ad.st.values()) {
        if (ad.mode === "mv") d = Math.max(d, -sv.T);
        else if (ad.mode === "l") d = Math.min(Math.max(d, -sv.T), sv.len - 0.3);
        else d = Math.max(d, 0.3 - sv.len);
      }
      for (const [id, sv] of ad.st) {
        const ed = (actEd[id] ??= {});
        if (ad.mode === "mv") ed.ds = sv.ds + d; else if (ad.mode === "l") { ed.ds = sv.ds + d; ed.len = sv.len - d; } else ed.len = sv.len + d;
      }
      kbCache = null; drawMaster(); dirty = true; return;
    }
    if (drag === "scrub") { seekOut(tAt(e.clientX)); return; }
    if (drag === "seg") { if (Math.abs(e.clientX - x0) > 6) { moved = true; el.classList.add("moving"); } return; }
    if (!drag || !it) return;
    const dt = ((e.clientX - x0) / rect().width) * Math.max(total, 1);
    if (drag === "mv") setSE(it.k, it.i, o[0] + dt, o[1] + dt); else setSE(it.k, it.i, o[0], o[1] + dt);
    drawMaster(); dirty = true;
  };
  el.onpointerup = el.onpointercancel = e => {
    if (ad) {
      if (ad.mode === "lasso" && !ad.moved) actSel = new Set(ad.base);   // simple clic sur la piste vide : on deselectionne
      saveActEd(); ad = null; drawMaster(); if (tab === "kb") renderPanel(); dirty = true; return;
    }
    if (drag === "seg" && moved) {   // glisser-deposer : reordonne les sequences
      const j = segAt(tAt(e.clientX));
      if (j !== segI) { const [m] = segs.splice(segI, 1); segs.splice(j, 0, m); sel = j; update(); seekOut(starts[sel]); renderPanel(); }
    } else if (drag === "mv" || drag === "rz") renderPanel();
    el.classList.remove("moving"); drag = ""; it = null; moved = false;
  };
  el.onwheel = e => { if (e.ctrlKey) { e.preventDefault(); setTz(tz * (e.deltaY < 0 ? 1.25 : 0.8)); } };   // Ctrl + molette = zoom timeline
}
function playhead() {
  const ph = document.querySelector<HTMLElement>("#mph"); if (ph) ph.style.left = `${clamp((cursor / Math.max(total, 1)) * 100, 0, 100)}%`;
  const t = document.querySelector<HTMLElement>("#etime"); if (t) t.textContent = `${fmt1(cursor)} / ${fmt1(total)}`;
  const mtr = document.querySelector<HTMLElement>("#mtr");
  if (tz > 1 && !v.paused && mtr) {   // la timeline suit la lecture quand elle est zoomee
    const mt = $("#mt"), x = (cursor / Math.max(total, 1)) * mtr.offsetWidth + 78;
    if (x < mt.scrollLeft + 90 || x > mt.scrollLeft + mt.clientWidth - 30) mt.scrollLeft = Math.max(0, x - mt.clientWidth * 0.3);
  }
}
function deleteItem() {
  if (!selItem) return; const { k, i } = selItem;
  if (k === "txt") txts.splice(i, 1); else if (k === "stk") stks.splice(i, 1); else if (k === "cap") caps.splice(i, 1);
  else if (k === "ovl") { ovls[i].el.pause(); ovls.splice(i, 1); }
  else { auds[i].el.pause(); auds.splice(i, 1); }
  selItem = null; drawMaster(); renderPanel(); dirty = true;
}

/* ================= moments forts ================= */
const hms = (t: number) => fmt(t);
function drawSuggestions() {
  const items = [
    ...g.events.filter(e => e.mine && e.kind !== "assist").map(e => { const l = label(g, e); return { t: e.video_time, c: catOf(e.kind), l: l.title + (l.sub ? " " + l.sub : "") }; }),
    ...peaks.map(t => ({ t, c: "p", l: "Pic audio" })), ...manual.map(t => ({ t, c: "u", l: "Marqueur" })),
  ].sort((a, b) => a.t - b.t);
  $("#sug").innerHTML = items.length
    ? items.map((x, i) => `<button class="chip2 ${x.c}" data-i="${i}">${esc(x.l)} ${hms(x.t)}${x.c === "u" ? ' <span class="rm" data-rm="1">×</span>' : ""}</button>`).join("")
    : `<span class="mu">Aucun moment pour l'instant. Utilise « Détecter les moments forts audio » ou ajoute des marqueurs.</span>`;
  $("#sug").querySelectorAll<HTMLElement>(".chip2").forEach(b => (b.onclick = e => {
    const it = items[+b.dataset.i!];
    if ((e.target as HTMLElement).dataset.rm) { manual = manual.filter(t => t !== it.t); update(); } else focusAt(it.t);
  }));
}
async function detect() {
  const b = $<HTMLButtonElement>("#pk"); b.disabled = true; b.textContent = "Analyse de l'audio…";
  try { peaks = await invoke<number[]>("detect_peaks", { video: g.video }); update(); ctx.toast(peaks.length ? `${peaks.length} moments forts détectés` : "Aucun pic audio marqué détecté"); }
  catch (e) { ctx.toast("Analyse impossible : " + String(e)); }
  b.disabled = false; b.textContent = "Détecter les moments forts audio";
}

/* ================= mediatheque (import local : MP4 / MOV / WebM / MP3 / WAV) ================= */
const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const kindOf = (p: string): "video" | "audio" | null => { const x = (p.split(".").pop() ?? "").toLowerCase(); return VEXT.includes(x) ? "video" : AEXT.includes(x) ? "audio" : null; };
const mkAudio = (p: string) => { const el = new Audio(convertFileSrc(p)); el.preload = "auto"; return el; };
const mkVideo = (p: string) => { const el = document.createElement("video"); el.src = convertFileSrc(p); el.preload = "auto"; el.playsInline = true; el.onseeked = () => { dirty = true; }; el.onloadeddata = () => { dirty = true; }; return el; };
function probeDur(p: string, kind: string): Promise<number> {
  return new Promise(res => {
    const el = kind === "video" ? document.createElement("video") : new Audio();
    el.preload = "metadata"; el.onloadedmetadata = () => res(isFinite(el.duration) ? el.duration : 0); el.onerror = () => res(0); el.src = convertFileSrc(p);
  });
}
const saveLib = () => localStorage.setItem("vlib", JSON.stringify(lib));
async function addToLib(path: string): Promise<Lib | null> {
  const kind = kindOf(path); if (!kind) return null;
  const ex = lib.find(l => l.path === path); if (ex) return ex;
  const item: Lib = { path, name: base(path), kind, dur: (await probeDur(path, kind)) || 60 };
  lib.push(item); saveLib(); return item;
}
async function importPaths(paths: string[]) {
  let n = 0; for (const p of paths) { if (await addToLib(p)) n++; }
  if (!n) return ctx.toast("Format non pris en charge (MP4, MOV, WebM, MP3, WAV…).");
  ctx.toast(`${n} fichier(s) importé(s) dans la médiathèque`); if (tab === "media") renderPanel();
}
async function importDialog() {
  const p = await open({ multiple: true, filters: [{ name: "Médias", extensions: [...VEXT, ...AEXT] }] });
  await importPaths(Array.isArray(p) ? p : p ? [p] : []);
}
function addAudioFrom(l: Lib) {
  const at = clamp(cursor, 0, Math.max(0, total - 0.5));
  auds.push({ path: l.path, name: l.name, at, src_in: 0, len: Math.min(l.dur, Math.max(total - at, 3)), fdur: l.dur, vol: 1, fi: 0, fo: 0, duck: false, el: mkAudio(l.path) });
  selItem = { k: "aud", i: auds.length - 1 }; drawMaster(); dirty = true;
}
function addOverlayFrom(l: Lib) {
  const at = clamp(cursor, 0, Math.max(0, total - 0.5));
  ovls.push({ path: l.path, name: l.name, x: 0.5, y: 0.28, w: 0.6, at, src_in: 0, len: Math.min(l.dur, 5), fdur: l.dur, vol: 1, el: mkVideo(l.path) });
  selItem = { k: "ovl", i: ovls.length - 1 }; drawMaster(); dirty = true;
}

/* ================= presets personnalises ================= */
const getPresets = (): Preset[] => { try { return JSON.parse(localStorage.getItem("vpresets") ?? "[]"); } catch { return []; } };
function savePreset(name: string) {
  const list = getPresets().filter(p => p.name !== name);
  list.push({ name, layout, A: { ...boxes.A }, B: { ...boxes.B }, pipTop, pipRatio, asp, rects: { gameplay: { ...rects.gameplay }, background: { ...rects.background } }, bgCrop: { ...bgCrop }, blurSigma });
  localStorage.setItem("vpresets", JSON.stringify(list)); ctx.toast(`Preset « ${name} » sauvegardé`);
}
function applyPreset(p: Preset) {
  layout = p.layout; boxes = { A: { ...p.A }, B: { ...p.B } }; pipTop = p.pipTop; pipRatio = p.pipRatio; active = "A"; if (p.rects && p.asp === asp) { rects = { gameplay: { ...p.rects.gameplay }, background: { ...p.rects.background } }; bgCrop = p.bgCrop ? { ...p.bgCrop } : coverCrop(rects.background); blurSigma = p.blurSigma ?? blurSigma; } else resetLayers();
  selectedLayer = layout === "blur" ? "gameplay" : null; cropMode = false;
  fitBox("A"); if (layout === "split") fitBox("B");
  buildBoxes(); renderPanel(); dirty = true;
}

/* ================= panneaux ================= */
const row = (l: string, inner: string) => `<div class="srow"><span>${l}</span>${inner}</div>`;
const opts = (list: [string, string][], cur: string) => list.map(([v2, l]) => `<option value="${v2}"${v2 === cur ? " selected" : ""}>${l}</option>`).join("");
function renderPanel() {
  document.querySelectorAll<HTMLElement>("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === tab));
  const pn = $("#pn");
  if (tab === "seq") panelSeq(pn); else if (tab === "layout") panelLayout(pn); else if (tab === "media") panelMedia(pn); else if (tab === "text") panelText(pn); else if (tab === "kb") panelKb(pn);
  else if (tab === "audio") panelAudio(pn); else if (tab === "caps") panelCaps(pn); else panelStyle(pn);
}
function panelSeq(pn: HTMLElement) {
  const sg = segs[sel];
  pn.innerHTML = `<div class="grp"><div class="lbl">Séquences (${segs.length}) — l'ordre de la liste = l'ordre du montage</div>
    <div class="sgl">${segs.map((s, i) => `<button class="sgc${i === sel ? " on" : ""}" data-i="${i}"><b>${i + 1}</b><span>${fmt1(s.s)} → ${fmt1(s.e)}</span><small>${s.speed}× · ${lens[i].toFixed(1)} s</small></button>`).join("")}</div>
    <div class="edrow"><button class="btn s" id="mvl">◀ Avant</button><button class="btn s" id="mvr">Après ▶</button><button class="btn s" id="dup">Dupliquer</button><button class="btn s" id="rmv">Supprimer</button></div></div>
    <div class="grp"><div class="lbl">Séquence ${sel + 1}</div>
    ${row("Vitesse", `<select id="spd">${SPEEDS.map(x => `<option value="${x}"${x === sg.speed ? " selected" : ""}>${x === 1 ? "Normale" : x < 1 ? `Ralenti ${x}×` : `Accéléré ${x}×`}</option>`).join("")}</select>`)}
    ${row(`Zoom : <b id="zv">${Math.round(sg.zoom * 100)} %</b>`, `<input id="zm" type="range" min="100" max="250" value="${Math.round(sg.zoom * 100)}">`)}
    ${row("Zoom progressif", `<input id="za" type="checkbox"${sg.anim ? " checked" : ""}>`)}
    ${sel > 0 ? row("Transition d'entrée", `<select id="tr">${opts(TRANS, sg.tr)}</select>`) + row(`Durée : <b id="tv">${sg.trd.toFixed(2)} s</b>`, `<input id="td" type="range" min="10" max="150" value="${Math.round(sg.trd * 100)}">`) : ""}
    <p class="hint">Astuce punch-in : scinde la séquence autour de l'action (S), puis donne un zoom à la partie centrale. Ralenti : choisis une vitesse &lt; 1.</p></div>`;
  pn.querySelectorAll<HTMLElement>(".sgc").forEach(b => (b.onclick = () => { sel = +b.dataset.i!; update(); seekOut(starts[sel]); renderPanel(); }));
  $("#mvl").onclick = () => moveSeg(-1); $("#mvr").onclick = () => moveSeg(1); $("#dup").onclick = dupSeg; $("#rmv").onclick = () => { selItem = null; deleteSel(); };
  const apply = (p: Partial<Seg>) => { if (setSeg(sel, p)) { drawMaster(); drawOverview(); drawBounds(); $("#tot").textContent = `${total.toFixed(1)} s`; dirty = true; } else renderPanel(); };
  const spd = $<HTMLSelectElement>("#spd"); spd.onchange = () => { apply({ speed: Number(spd.value) }); renderPanel(); seekOut(cursor); };
  const zm = $<HTMLInputElement>("#zm"); zm.oninput = () => { $("#zv").textContent = zm.value + " %"; apply({ zoom: Number(zm.value) / 100 }); };
  const za = $<HTMLInputElement>("#za"); za.onchange = () => apply({ anim: za.checked });
  if (sel > 0) {
    const tr = $<HTMLSelectElement>("#tr"); tr.onchange = () => apply({ tr: tr.value });
    const td = $<HTMLInputElement>("#td"); td.oninput = () => { $("#tv").textContent = (Number(td.value) / 100).toFixed(2) + " s"; apply({ trd: Number(td.value) / 100 }); };
  }
}
function loadComposition() {
  try {
    const sv = JSON.parse(localStorage.getItem(`vcomp:${g.id}`) ?? "null");
    if (!sv) return;
    layout = sv.layout ?? layout; boxes = sv.boxes ?? boxes; blurSigma = sv.blurSigma ?? blurSigma;
    layerLock = { gameplay: sv.layerLock?.gameplay ?? true, background: sv.layerLock?.background ?? true };
    const ok = (r?: Rect) => !!r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0;
    if (sv.rects && sv.asp === asp && ok(sv.rects.gameplay) && ok(sv.rects.background)) {
      rects = { gameplay: { ...sv.rects.gameplay }, background: { ...sv.rects.background } };
      bgCrop = sv.bgCrop && ok(sv.bgCrop) ? { ...sv.bgCrop } : coverCrop(rects.background);
    } else resetLayers();
  } catch { /* composition par defaut */ }
}
function saveComposition() {
  if (!g?.id || !boxes) return;
  try { localStorage.setItem(`vcomp:${g.id}`, JSON.stringify({ layout, boxes, rects, bgCrop, blurSigma, layerLock, asp })); } catch { /* stockage local indisponible */ }
}
/** Panneau des calques (mise en page « Fond flouté ») : sélection, position / taille précises, proportions, recadrage, flou. */
function layerPanel(): string {
  const k = selectedLayer, r = k ? rects[k] : null;
  const btn = (key: LayerKey) => `<button data-ly="${key}" class="${selectedLayer === key ? "on" : ""}">${LAYER_NAMES[key]}</button>`;
  const body = k && r ? `<div class="lgrid">
      <label>X<input id="lx" type="number" step="1" value="${Math.round(r.x * OW)}"></label>
      <label>Y<input id="ly" type="number" step="1" value="${Math.round(r.y * OH)}"></label>
      <label>Largeur<input id="lw" type="number" step="1" min="8" value="${Math.round(r.w * OW)}"></label>
      <label>Hauteur<input id="lh" type="number" step="1" min="8" value="${Math.round(r.h * OH)}"></label></div>
    <label class="chk"><input id="ratiolock" type="checkbox" ${layerLock[k] ? "checked" : ""}><span>Verrouiller les proportions</span></label>
    <div class="seg"><button id="cropmode" class="${cropMode ? "on" : ""}" title="Les poignées rognent le calque sans bouger son contenu (Échap pour quitter)">${cropMode ? "Recadrage actif" : "Recadrer"}</button><button id="lfill" title="Le calque couvre tout le cadre">Remplir</button><button id="lfit" title="Le calque tient entièrement dans le cadre">Ajuster</button><button id="lctr" title="Centrer dans le cadre">Centrer</button></div>
    <div class="seg"><button id="lreset">Réinitialiser ce calque</button></div>`
    : `<p class="hint">Aucun calque sélectionné : clique sur le gameplay ou sur le fond dans le moniteur.</p>`;
  return `<div class="grp layer-tools"><div class="lbl">Calques du moniteur programme</div>
    <div class="seg">${btn("gameplay")}${btn("background")}</div>${body}
    <label class="srow">Intensité du flou <b id="blurlab">${blurSigma.toFixed(1)}</b></label><input id="blursigma" type="range" min="0" max="20" step="0.5" value="${blurSigma}">
    <p class="hint">Clique un calque dans le moniteur, puis glisse-le (repères magnétiques ; Ctrl = sans aimant). Poignées : taille (Maj = inverser le verrou, Alt = depuis le centre). Alt+clic : calque du dessous. Molette : taille. Ctrl+molette : zoom du moniteur ; clic molette : déplacer la vue.</p></div>`;
}
function panelLayout(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp"><div class="lbl">Mise en page</div>
    <div class="lay">${([["center", "Plein cadre"], ["blur", "Fond flouté"], ["split", "Split / PiP"]] as [Layout, string][])
      .map(([k, l]) => `<button data-l="${k}" class="${layout === k ? "on" : ""}"><span class="lg ${k}"></span>${l}</button>`).join("")}</div></div>
    ${layout === "split" ? `<div class="grp"><div class="lbl">Zone B (mini-carte, HUD…)</div>
      <div class="seg"><button data-p="top" class="${pipTop ? "on" : ""}">En haut</button><button data-p="bottom" class="${pipTop ? "" : "on"}">En bas</button></div>
      <div class="lbl">Taille de la zone B : <b id="prl">${Math.round(pipRatio * 100)} %</b></div><input id="pr" type="range" min="20" max="50" value="${Math.round(pipRatio * 100)}">
      <div class="lbl">Zone modifiée sur la vidéo</div>
      <div class="seg"><button data-a="A" class="${active === "A" ? "on" : ""}">A · principale</button><button data-a="B" class="${active === "B" ? "on" : ""}">B · mini-carte</button></div></div>` : ""}
    ${layout === "blur" ? layerPanel() : ""}
    <p class="hint">Le zoom du moniteur ne change pas la résolution exportée. Les réglages de composition sont mémorisés pour cette partie.</p>
    <button class="btn" id="rst">Réinitialiser le cadre</button>
    <div class="grp" style="margin-top:14px"><div class="lbl">Mes presets</div><div id="plist"></div>
      <div class="edrow"><input id="pname" class="tx" placeholder="Nom du preset…"><button class="btn" id="psave">Sauvegarder comme nouveau preset</button></div></div>`;
  pn.querySelectorAll<HTMLElement>("[data-l]").forEach(b => (b.onclick = () => { layout = b.dataset.l as Layout; active = "A"; resetBoxes(); selectedLayer = layout === "blur" ? "gameplay" : null; buildBoxes(); renderPanel(); saveComposition(); dirty = true; }));
  pn.querySelectorAll<HTMLElement>("[data-ly]").forEach(b => (b.onclick = () => { const hadItem = selItem !== null; selectedLayer = b.dataset.ly as LayerKey; selItem = null; kbSel = false; if (hadItem) drawMaster(); renderPanel(); dirty = true; }));
  const sk = () => selectedLayer;
  const field = (id: string, fn: (r: Rect, v: number, k: LayerKey) => Rect) => {
    const el = pn.querySelector<HTMLInputElement>(id);
    if (el) el.onchange = () => { const k = sk(); if (!k || !Number.isFinite(el.valueAsNumber)) return; rects[k] = fn(rects[k], el.valueAsNumber, k); saveComposition(); dirty = true; syncLayerFields(true); };
  };
  field("#lx", (r, v) => ({ ...r, x: v / OW })); field("#ly", (r, v) => ({ ...r, y: v / OH }));
  field("#lw", (r, v, k) => { const w = clamp(v / OW, MINR, MAXR), h = layerLock[k] ? clamp(r.h * (w / r.w), MINR, MAXR) : r.h; return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h }; });
  field("#lh", (r, v, k) => { const h = clamp(v / OH, MINR, MAXR), w = layerLock[k] ? clamp(r.w * (h / r.h), MINR, MAXR) : r.w; return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h }; });
  const on = (id: string, fn: (k: LayerKey) => void) => { const el = pn.querySelector<HTMLElement>(id); if (el) el.onclick = () => { const k = sk(); if (!k) return; fn(k); saveComposition(); renderPanel(); dirty = true; }; };
  on("#cropmode", () => { cropMode = !cropMode; });
  on("#lfill", k => fitLayer(k, "fill")); on("#lfit", k => fitLayer(k, "fit"));
  on("#lctr", k => { const r = rects[k]; rects[k] = { ...r, x: (1 - r.w) / 2, y: (1 - r.h) / 2 }; });
  on("#lreset", k => resetLayer(k));
  const blur = pn.querySelector<HTMLInputElement>("#blursigma"); if (blur) blur.oninput = () => { blurSigma = Number(blur.value); $("#blurlab").textContent = blurSigma.toFixed(1); dirty = true; saveComposition(); };
  const lock = pn.querySelector<HTMLInputElement>("#ratiolock"); if (lock) lock.onchange = () => { const k = sk(); if (k) layerLock[k] = lock.checked; saveComposition(); };

  pn.querySelectorAll<HTMLElement>("[data-p]").forEach(b => (b.onclick = () => { pipTop = b.dataset.p === "top"; renderPanel(); dirty = true; }));
  pn.querySelectorAll<HTMLElement>("[data-a]").forEach(b => (b.onclick = () => { active = b.dataset.a as K; renderPanel(); applyBoxes(); }));
  const pr = pn.querySelector<HTMLInputElement>("#pr");
  if (pr) pr.oninput = () => { pipRatio = Number(pr.value) / 100; fitBox("A"); fitBox("B"); $("#prl").textContent = pr.value + " %"; applyBoxes(); dirty = true; };
  $("#rst").onclick = () => { resetBoxes(); selectedLayer = layout === "blur" ? "gameplay" : null; applyBoxes(); saveComposition(); dirty = true; renderPanel(); };
  const pl = $("#plist"), ps = getPresets();
  pl.innerHTML = ps.length ? ps.map((p, i) => `<div class="pre"><button data-i="${i}" class="ap">${esc(p.name)}<small>${p.layout === "center" ? "Plein cadre" : p.layout === "blur" ? "Fond flouté" : "Split / PiP"}</small></button><button class="x" data-d="${i}" aria-label="Supprimer">×</button></div>`).join("")
    : `<p class="hint">Aucun preset perso. Règle ton cadrage puis sauvegarde-le pour le réutiliser en un clic.</p>`;
  pl.querySelectorAll<HTMLElement>(".ap").forEach(b => (b.onclick = () => applyPreset(ps[+b.dataset.i!])));
  pl.querySelectorAll<HTMLElement>(".x").forEach(b => (b.onclick = () => { localStorage.setItem("vpresets", JSON.stringify(ps.filter((_, i) => i !== +b.dataset.d!))); renderPanel(); }));
  $("#psave").onclick = () => { const n = $<HTMLInputElement>("#pname").value.trim(); if (!n) return ctx.toast("Donne un nom à ton preset."); savePreset(n); renderPanel(); };
}
const TRASH_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';
/** Retire de la timeline tout ce qui utilise ce fichier (incrustations et pistes audio externes). */
function purgeMedia(path: string): number {
  let n = 0;
  for (let i = ovls.length - 1; i >= 0; i--) if (ovls[i].path === path) { ovls[i].el.pause(); ovls.splice(i, 1); n++; }
  for (let i = auds.length - 1; i >= 0; i--) if (auds[i].path === path) { auds[i].el.pause(); auds.splice(i, 1); n++; }
  selItem = null; return n;
}
/** Supprime un media importe : confirmation, retrait de la timeline, et (au choix) effacement du fichier sur le disque. */
async function askRemoveMedia(i: number) {
  const l = lib[i]; if (!l) return;
  const used = ovls.filter(o => o.path === l.path).length + auds.filter(a => a.path === l.path).length;
  const r = await confirmDialog({
    title: "Supprimer ce média ?", body: `<b>${esc(l.name)}</b> · ${l.kind === "video" ? "Vidéo" : "Audio"} · ${fmt(l.dur)}`,
    note: used ? `Il est utilisé ${used} fois dans le montage : ces éléments seront retirés de la timeline. Sans la case ci-dessous, le fichier d'origine reste sur ton disque.` : "Sans la case ci-dessous, il est seulement retiré de la médiathèque : le fichier d'origine reste sur ton disque.",
    confirm: "Supprimer", check: { label: "Supprimer aussi le fichier du disque (définitif)" },
  });
  if (!r.ok) return;
  if (r.checked) { try { await invoke("delete_media", { path: l.path }); } catch (e) { ctx.toast("Fichier non supprimé : " + String(e)); } }
  const k = lib.indexOf(l); if (k >= 0) lib.splice(k, 1);
  saveLib(); purgeMedia(l.path);
  drawMaster(); update(); renderPanel(); dirty = true;
  ctx.toast(r.checked ? "Média supprimé du disque" : "Média retiré de la médiathèque");
}
function panelMedia(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp"><button class="btn" id="imp">Importer des fichiers…</button>
    <p class="hint">Ou glisse-dépose des vidéos (MP4, MOV, WebM) et des sons (MP3, WAV) dans la fenêtre.</p></div>
    <div class="lbl">Médiathèque (${lib.length})</div><div id="liblist"></div>
    <div class="lbl">Incrustations vidéo (${ovls.length})</div><div id="ovlist"></div>`;
  $("#imp").onclick = importDialog;
  const ll = $("#liblist");
  ll.innerHTML = lib.length ? lib.map((l, i) => `<div class="lib"><b title="${esc(l.path)}">${esc(l.name)}</b><small>${l.kind === "video" ? "Vidéo" : "Audio"} · ${fmt(l.dur)}</small>
    <button class="btn s" data-a="${i}">${l.kind === "video" ? "+ Incrustation" : "+ Piste audio"}</button><button class="x" data-r="${i}" aria-label="Supprimer de la médiathèque" title="Supprimer de la médiathèque">${TRASH_ICON}</button></div>`).join("")
    : `<p class="hint">Aucun média importé.</p>`;
  ll.querySelectorAll<HTMLElement>("[data-a]").forEach(b => (b.onclick = () => { const l = lib[+b.dataset.a!]; if (l.kind === "video") addOverlayFrom(l); else addAudioFrom(l); renderPanel(); }));
  ll.querySelectorAll<HTMLElement>("[data-r]").forEach(b => (b.onclick = () => void askRemoveMedia(+b.dataset.r!)));
  const ol = $("#ovlist");
  ol.innerHTML = ovls.map((o, i) => `<div class="au${selItem && selItem.k === "ovl" && selItem.i === i ? " on" : ""}" data-i="${i}"><b title="${esc(o.path)}">${esc(o.name)}</b><button class="x" aria-label="Supprimer">×</button>
    <label>Départ <input type="number" class="n" step="0.1" min="0" value="${o.at.toFixed(1)}" data-f="at"> s · durée <input type="number" class="n" step="0.1" min="0.3" value="${o.len.toFixed(1)}" data-f="len"> s</label>
    <label>Taille <b>${Math.round(o.w * 100)} %</b><input type="range" min="10" max="100" value="${Math.round(o.w * 100)}" data-f="w"></label>
    <label>Volume <b>${Math.round(o.vol * 100)} %</b><input type="range" min="0" max="200" value="${Math.round(o.vol * 100)}" data-f="vol"></label></div>`).join("")
    || `<p class="hint">Ajoute une vidéo depuis la médiathèque. Glisse-la sur l'aperçu pour la placer, molette = taille.</p>`;
  ol.querySelectorAll<HTMLElement>(".au").forEach(r => {
    const i = +r.dataset.i!, o = ovls[i];
    (r.querySelector(".x") as HTMLElement).onclick = () => { selItem = { k: "ovl", i }; deleteItem(); };
    r.querySelectorAll<HTMLInputElement>("input").forEach(inp => (inp.oninput = inp.onchange = () => {
      const f = inp.dataset.f!, val = Number(inp.value);
      if (f === "at") o.at = Math.max(0, val); else if (f === "len") o.len = clamp(val, 0.3, Math.max(0.3, o.fdur - o.src_in));
      else if (f === "w") { o.w = val / 100; (inp.previousElementSibling as HTMLElement).textContent = inp.value + " %"; }
      else { o.vol = val / 100; (inp.previousElementSibling as HTMLElement).textContent = inp.value + " %"; }
      drawMaster(); dirty = true;
    }));
  });
}
function overlayRows(pn: HTMLElement) {
  const l = pn.querySelector<HTMLElement>("#olist"); if (!l) return;
  const all = [...txts.map((t, i) => ({ k: "txt" as Kind, i, n: t.t, it: t })), ...stks.map((t, i) => ({ k: "stk" as Kind, i, n: t.emoji, it: t }))];
  l.innerHTML = all.map(o => `<div class="cr o${selItem && selItem.k === o.k && selItem.i === o.i ? " on" : ""}" data-k="${o.k}" data-i="${o.i}">
    <input class="n" type="number" step="0.1" value="${o.it.s.toFixed(1)}" data-f="s"><input class="n" type="number" step="0.1" value="${o.it.e.toFixed(1)}" data-f="e">
    <button class="pick">${esc(o.n)}</button><button class="x" aria-label="Supprimer">×</button>
    <input type="range" class="szr" min="${o.k === "txt" ? 30 : 80}" max="${o.k === "txt" ? 160 : 600}" value="${o.it.size}" title="Taille"></div>`).join("");
  l.querySelectorAll<HTMLElement>(".cr").forEach(r => {
    const k = r.dataset.k as Kind, i = +r.dataset.i!, it = (k === "txt" ? txts[i] : stks[i]);
    (r.querySelector(".pick") as HTMLElement).onclick = () => { selItem = { k, i }; seekOut(Math.min(total - 0.05, it.s)); drawMaster(); overlayRows(pn); };
    (r.querySelector(".x") as HTMLElement).onclick = () => { selItem = { k, i }; deleteItem(); };
    r.querySelectorAll<HTMLInputElement>("input.n").forEach(inp => (inp.onchange = () => { const f = inp.dataset.f as "s" | "e"; it[f] = Math.max(0, Number(inp.value)); if (it.e <= it.s) it.e = it.s + 0.5; drawMaster(); dirty = true; }));
    (r.querySelector(".szr") as HTMLInputElement).oninput = ev => { it.size = Number((ev.target as HTMLInputElement).value); dirty = true; };
  });
}
const KCATS: [ActCat, string, string][] = [["spell", "Sorts", "Q W E R et sorts d'invocateur D / F"], ["aa", "Auto-attaques", "touche A (attaque-déplacement)"], ["item", "Objets activables", "Zhonya, Ceinture-fusée, Rédemption, Solari, Youmuu, Éviscérateur…"], ["clutch", "Objets clutch (estimé)", "Arc-bouclier, Sterak, Ange gardien, Malmortius"], ["event", "Événements (frise seule)", "kills, morts, objectifs"]];
function panelKb(pn: HTMLElement) {
  const n = g.inputs?.length ?? 0, all = getActs(), alive2 = (a: Act) => !actEd[a.id]?.del;
  const cnt = (c: ActCat) => all.filter(a => a.cat === c && alive2(a)).length, nDel = all.filter(a => !alive2(a)).length;
  const sA = kbActions(false).filter(a => actSel.has(a.id)), one = sA.length === 1 ? sA[0] : null;
  const f2 = (x: number) => x.toFixed(2);
  const selUi = !sA.length ? `<p class="hint">Aucune action sélectionnée. Clique un bloc de la piste « Actions » (Maj ou Ctrl pour en ajouter, glisser sur la piste vide pour sélectionner une zone, Ctrl+A pour tout prendre).</p>`
    : one ? `<div class="lbl">${esc(one.name)}${one.est ? " · estimé" : ""}</div>
      <div class="lgrid"><label>Début (s)<input id="as" type="number" step="0.05" min="0" value="${f2(one.T)}"></label><label>Fin (s)<input id="ae" type="number" step="0.05" min="0" value="${f2(one.T + one.len)}"></label></div>`
    : `<div class="lbl">${sA.length} actions sélectionnées</div><div class="edrow"><span class="mu">Décaler</span>${[[-1, "−1 s"], [-0.1, "−0,1"], [0.1, "+0,1"], [1, "+1 s"]].map(([d, l]) => `<button class="btn s" data-nd="${d}">${l}</button>`).join("")}</div>`;
  pn.innerHTML = `<div class="grp"><label class="chk"><input type="checkbox" id="kbon"${kb.on ? " checked" : ""}> Afficher l'overlay des actions sur la vidéo</label>
    <p class="hint">${n ? `${n} touches enregistrées. Riot ne fournit ni les sorts réellement lancés ni les auto-attaques : sorts, attaque-déplacement et objets activables viennent des touches pressées ; les objets clutch sont estimés d'après ta vie.` : "Aucune touche enregistrée pour cette partie (les nouvelles parties les enregistrent). L'aperçu grisé sert à placer et dimensionner l'overlay : sa position et sa taille sont mémorisées pour tes prochaines parties."}</p></div>
    <div class="grp"><div class="lbl">Afficher dans la frise et l'overlay</div>
    ${KCATS.map(([c, l, d]) => `<label class="chk kc" title="${esc(d)}"><input type="checkbox" data-cat="${c}"${kb.cats[c] ? " checked" : ""}><span class="kdot c-${c}"></span><span>${l} <b class="mu">${cnt(c)}</b></span></label>`).join("")}
    ${row("Inclure les clics droits (RC)", `<input type="checkbox" id="kbrc"${kb.rc ? " checked" : ""}>`)}</div>
    <div class="grp"><div class="lbl">Frise d'actions</div>${selUi}
    <div class="edrow"><button class="btn s" id="actall">Tout sélectionner</button><button class="btn s" id="actdel"${sA.length ? "" : " disabled"}>Supprimer</button><button class="btn s" id="actrt"${sA.length ? "" : " disabled"} title="Remet début et durée d'origine">Réinitialiser le timing</button><button class="btn s" id="actrs"${nDel ? "" : " disabled"}>Restaurer (${nDel})</button></div>
    <p class="hint">Glisse un bloc pour le déplacer, ses bords pour régler début et fin. Suppr efface la sélection.</p></div>
    ${row("Orientation", `<div class="seg" id="kbo"><button data-o="h" class="${kb.orient === "h" ? "on" : ""}">Horizontal</button><button data-o="v" class="${kb.orient === "v" ? "on" : ""}">Vertical</button></div>`)}
    ${row(`Échelle : <b>${kb.scale} %</b>`, `<input type="range" data-k="scale" min="40" max="250" value="${kb.scale}">`)}
    ${row(`Espacement : <b>${kb.gap} px</b>`, `<input type="range" data-k="gap" min="10" max="80" value="${kb.gap}">`)}
    ${row(`Position horizontale : <b>${Math.round(kb.x * 100)} %</b>`, `<input type="range" data-k="x" min="3" max="97" value="${Math.round(kb.x * 100)}">`)}
    ${row(`Position verticale : <b>${Math.round(kb.y * 100)} %</b>`, `<input type="range" data-k="y" min="3" max="97" value="${Math.round(kb.y * 100)}">`)}
    ${row(`Opacité : <b>${Math.round(kb.opacity * 100)} %</b>`, `<input type="range" data-k="opacity" min="20" max="100" value="${Math.round(kb.opacity * 100)}">`)}
    ${row(`Durée d'affichage : <b>${kb.dur.toFixed(1)} s</b>`, `<input type="range" data-k="dur" min="5" max="60" value="${Math.round(kb.dur * 10)}">`)}
    ${row(`Actions visibles : <b>${kb.hist}</b>`, `<input type="range" data-k="hist" min="1" max="8" value="${kb.hist}">`)}
    <div class="edrow"><button class="btn s" id="kbc" title="Recentrer l'overlay horizontalement">Centrer</button><button class="btn s" id="kbr" title="Remettre la position, la taille et les réglages par défaut">Réinitialiser</button></div>
    <p class="hint">Taille : poignées d'angle de l'overlay sur le moniteur, ou curseur « Échelle ». Glisse l'overlay pour le placer (aimantation au centre). Il est incrusté tel quel à l'export.</p>`;
  const touch = () => { kbCache = null; saveKb(); drawMaster(); dirty = true; };
  $("#kbon").onchange = () => { kb.on = ($("#kbon") as HTMLInputElement).checked; if (!kb.on) kbSel = false; touch(); };
  $("#kbrc").onchange = () => { kb.rc = ($("#kbrc") as HTMLInputElement).checked; touch(); };
  pn.querySelectorAll<HTMLInputElement>("input[data-cat]").forEach(c => (c.onchange = () => { kb.cats[c.dataset.cat as ActCat] = c.checked; actSel = new Set([...actSel].filter(id => kbActions(false).some(a => a.id === id))); touch(); renderPanel(); }));
  $("#actall").onclick = () => { actSel = new Set(kbActions(false).map(a => a.id)); drawMaster(); renderPanel(); };
  $("#actdel").onclick = deleteActs;
  $("#actrt").onclick = () => { for (const id of actSel) delete actEd[id]; actsTouched(); };
  $("#actrs").onclick = () => { for (const id of Object.keys(actEd)) { delete actEd[id].del; if (!Object.keys(actEd[id]).length) delete actEd[id]; } actsTouched(); };
  const setTiming = (st: number | null, en: number | null) => {
    if (!one) return; const ed = (actEd[one.id] ??= {}), a0 = one.T, e0 = one.T + one.len;
    const s2 = Math.max(0, st ?? a0), e2 = Math.max(s2 + 0.3, en ?? e0);
    ed.ds = (ed.ds ?? 0) + (s2 - a0); ed.len = e2 - s2; actsTouched();
  };
  const as = pn.querySelector<HTMLInputElement>("#as"), ae = pn.querySelector<HTMLInputElement>("#ae");
  if (as) as.onchange = () => { if (Number.isFinite(as.valueAsNumber)) setTiming(as.valueAsNumber, null); };
  if (ae) ae.onchange = () => { if (Number.isFinite(ae.valueAsNumber)) setTiming(null, ae.valueAsNumber); };
  pn.querySelectorAll<HTMLElement>("[data-nd]").forEach(b => (b.onclick = () => { const d = Number(b.dataset.nd); for (const a of sA) { const ed = (actEd[a.id] ??= {}); ed.ds = Math.max(-a.T + (ed.ds ?? 0), (ed.ds ?? 0) + d); } actsTouched(); }));
  pn.querySelectorAll<HTMLElement>("#kbo button").forEach(b => (b.onclick = () => { kb.orient = b.dataset.o as "h" | "v"; touch(); renderPanel(); }));
  pn.querySelectorAll<HTMLInputElement>("input[data-k]").forEach(i => (i.oninput = () => {
    const k = i.dataset.k as "scale" | "gap" | "opacity" | "dur" | "hist" | "x" | "y", v2 = Number(i.value);
    if (k === "opacity") kb.opacity = v2 / 100; else if (k === "dur") kb.dur = v2 / 10; else if (k === "x" || k === "y") kb[k] = v2 / 100; else kb[k] = v2;
    const lab = i.previousElementSibling?.querySelector("b");
    if (lab) lab.textContent = k === "scale" || k === "opacity" || k === "x" || k === "y" ? `${v2} %` : k === "gap" ? `${v2} px` : k === "dur" ? `${(v2 / 10).toFixed(1)} s` : `${v2}`;
    touch();
  }));
  $("#kbc").onclick = () => { kb.x = 0.5; touch(); };
  $("#kbr").onclick = () => { kb = { ...DEFKB, on: kb.on, cats: { ...kb.cats } }; touch(); renderPanel(); };
}
function panelText(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp"><div class="lbl">Texte libre</div>
    <div class="edrow"><input id="tt" class="tx" placeholder="Ton texte…"><input id="tcol" type="color" value="#ffffff" title="Couleur"><button class="btn" id="tadd">Ajouter</button></div></div>
    <div class="grp"><div class="lbl">Autocollants</div><div class="stk">${STICKERS.map(s => `<button data-e="${s}">${s}</button>`).join("")}</div></div>
    <div class="lbl">Éléments (début · fin · taille)</div><div id="olist"></div>
    <p class="hint">Glisse un élément directement sur l'aperçu pour le placer. Ajuste sa durée d'apparition avec les blocs de la piste « Texte ».</p>`;
  const at = () => clamp(cursor, 0, Math.max(0, total - 0.5));
  $("#tadd").onclick = () => {
    const i = $<HTMLInputElement>("#tt"), t = i.value.trim(); if (!t) return;
    txts.push({ t, x: 0.5, y: 0.3, s: at(), e: Math.min(Math.max(total, at() + 0.5), at() + 3), size: 80, color: $<HTMLInputElement>("#tcol").value });
    selItem = { k: "txt", i: txts.length - 1 }; i.value = ""; drawMaster(); overlayRows(pn); dirty = true;
  };
  pn.querySelectorAll<HTMLElement>("[data-e]").forEach(b => (b.onclick = () => {
    stks.push({ emoji: b.dataset.e!, x: 0.5, y: 0.4, size: 260, s: at(), e: Math.min(Math.max(total, at() + 0.5), at() + 3) });
    selItem = { k: "stk", i: stks.length - 1 }; drawMaster(); overlayRows(pn); dirty = true;
  }));
  overlayRows(pn);
}
function panelAudio(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp"><div class="lbl">Audio du jeu : <b id="mvv">${Math.round(mainVol * 100)} %</b></div>
    <input id="mv" type="range" min="0" max="200" value="${Math.round(mainVol * 100)}"></div>
    <div class="grp"><div class="lbl">Musiques / effets sonores (fichiers audio)</div><button class="btn" id="aadd">+ Importer et ajouter un son</button></div>
    <div id="alist"></div>
    <p class="hint">Chaque piste a son volume, ses fondus et son point de départ (glisse son bloc dans la timeline, scinde-la avec S). « Atténuation auto » baisse la musique quand l'audio du jeu est fort (appliquée à l'export). L'aperçu limite le volume à 100 %.</p>`;
  const mv = $<HTMLInputElement>("#mv"); mv.oninput = () => { mainVol = Number(mv.value) / 100; $("#mvv").textContent = mv.value + " %"; v.volume = clamp(mainVol, 0, 1); drawMaster(); };
  $("#aadd").onclick = async () => {
    const p = await open({ multiple: false, filters: [{ name: "Audio", extensions: AEXT }] });
    const path = Array.isArray(p) ? p[0] : p; if (!path || typeof path !== "string") return;
    const l = await addToLib(path); if (l && l.kind === "audio") { addAudioFrom(l); panelAudio(pn); }
  };
  const l = pn.querySelector<HTMLElement>("#alist")!;
  l.innerHTML = auds.map((a, i) => `<div class="au${selItem && selItem.k === "aud" && selItem.i === i ? " on" : ""}" data-i="${i}"><b title="${esc(a.path)}">${esc(a.name)}</b>
    <button class="x" aria-label="Supprimer">×</button>
    <label>Départ <input type="number" class="n" step="0.1" min="0" value="${a.at.toFixed(1)}" data-f="at"> s · durée <input type="number" class="n" step="0.1" min="0.3" value="${a.len.toFixed(1)}" data-f="len"> s</label>
    <label>Volume <b>${Math.round(a.vol * 100)} %</b><input type="range" min="0" max="200" value="${Math.round(a.vol * 100)}" data-f="vol"></label>
    <label>Fondu entrant <b>${a.fi.toFixed(1)} s</b><input type="range" min="0" max="50" value="${Math.round(a.fi * 10)}" data-f="fi"></label>
    <label>Fondu sortant <b>${a.fo.toFixed(1)} s</b><input type="range" min="0" max="50" value="${Math.round(a.fo * 10)}" data-f="fo"></label>
    <label><input type="checkbox" data-f="duck"${a.duck ? " checked" : ""}> Atténuation auto quand le jeu est fort</label></div>`).join("");
  l.querySelectorAll<HTMLElement>(".au").forEach(r => {
    const i = +r.dataset.i!, a = auds[i];
    (r.querySelector(".x") as HTMLElement).onclick = () => { selItem = { k: "aud", i }; deleteItem(); };
    r.querySelectorAll<HTMLInputElement>("input").forEach(inp => (inp.oninput = inp.onchange = () => {
      const f = inp.dataset.f!, val = Number(inp.value), lab = inp.previousElementSibling as HTMLElement | null;
      if (f === "at") a.at = Math.max(0, val); else if (f === "len") a.len = clamp(val, 0.3, Math.max(0.3, a.fdur - a.src_in));
      else if (f === "vol") { a.vol = val / 100; if (lab) lab.textContent = inp.value + " %"; }
      else if (f === "fi") { a.fi = val / 10; if (lab) lab.textContent = a.fi.toFixed(1) + " s"; }
      else if (f === "fo") { a.fo = val / 10; if (lab) lab.textContent = a.fo.toFixed(1) + " s"; }
      else if (f === "duck") a.duck = inp.checked;
      drawMaster();
    }));
  });
}
function panelCaps(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp"><div class="lbl">Texte rapide : collé puis réparti sur toute la vidéo</div>
    <textarea id="ct" rows="3" placeholder="Colle ou écris ton texte ici…"></textarea><button class="btn" id="csp">Répartir sur la vidéo</button></div>
    <div class="grp"><div class="lbl">Ajouter une ligne à la position de lecture</div>
    <div class="edrow"><input id="cl" class="tx" placeholder="Texte…"><button class="btn" id="cad">Ajouter</button></div></div>
    <div class="lbl">Lignes (${caps.length})</div><div id="clist"></div>
    <p class="hint">Transcription automatique (Whisper) : pas encore incluse, la saisie est manuelle.</p>`;
  $("#csp").onclick = () => {
    const w = $<HTMLTextAreaElement>("#ct").value.trim().split(/\s+/).filter(Boolean); if (!w.length) return;
    const chunks: string[] = []; for (let i = 0; i < w.length; i += 4) chunks.push(w.slice(i, i + 4).join(" "));
    const d = total / chunks.length; caps = chunks.map((t, i) => ({ s: i * d, e: (i + 1) * d, t })); capsChanged(pn);
  };
  $("#cad").onclick = () => { const i = $<HTMLInputElement>("#cl"), t = i.value.trim(); if (!t) return; const s = clamp(cursor, 0, Math.max(0, total - 0.5)); caps.push({ s, e: Math.min(total, s + 2.5), t }); i.value = ""; capsChanged(pn); };
  renderCapList(pn);
}
function capsChanged(pn: HTMLElement) { caps.sort((a, b) => a.s - b.s); selItem = null; renderCapList(pn); drawMaster(); dirty = true; }
function renderCapList(pn: HTMLElement) {
  const l = pn.querySelector<HTMLElement>("#clist"); if (!l) return;
  l.innerHTML = caps.map((c, i) => `<div class="cr"><input class="n" type="number" step="0.1" value="${c.s.toFixed(1)}" data-i="${i}" data-f="s">
    <input class="n" type="number" step="0.1" value="${c.e.toFixed(1)}" data-i="${i}" data-f="e"><input class="tx" value="${esc(c.t)}" data-i="${i}" data-f="t">
    <button class="x" data-d="${i}" aria-label="Supprimer">×</button></div>`).join("");
  l.querySelectorAll<HTMLInputElement>("input").forEach(i => (i.onchange = () => {
    const c = caps[+i.dataset.i!], f = i.dataset.f!;
    if (f === "t") c.t = i.value; else (c as any)[f] = Math.max(0, Number(i.value));
    if (c.e <= c.s) c.e = c.s + 0.5; capsChanged(pn);
  }));
  l.querySelectorAll<HTMLElement>(".x").forEach(b => (b.onclick = () => { caps.splice(+b.dataset.d!, 1); capsChanged(pn); }));
}
function panelStyle(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp">
    ${row("Police", `<select data-s="font">${FONTS.map(f => `<option${f === style.font ? " selected" : ""}>${f}</option>`).join("")}</select>`)}
    ${row("Taille", `<input type="range" data-s="size" min="40" max="130" value="${style.size}">`)}
    ${row("Couleur du texte", `<input type="color" data-s="color" value="${style.color}">`)}
    ${row("Mot en surbrillance", `<input type="color" data-s="hl" value="${style.hl}">`)}
    ${row("Contour", `<input type="color" data-s="outline" value="${style.outline}">`)}
    ${row("Épaisseur du contour", `<input type="range" data-s="outlineW" min="0" max="14" value="${style.outlineW}">`)}
    ${row("Ombre portée", `<input type="range" data-s="shadow" min="0" max="10" value="${style.shadow}">`)}
    ${row("Position verticale", `<input type="range" data-s="pos" min="30" max="92" value="${Math.round(style.pos * 100)}">`)}
    ${row("Animation", `<select data-s="anim">${opts([["none", "Aucune"], ["word", "Mot par mot"], ["highlight", "Surbrillance"]], style.anim)}</select>`)}
    <p class="hint">Style des sous-titres et des textes libres.</p></div>`;
  pn.querySelectorAll<HTMLInputElement>("[data-s]").forEach(i => (i.oninput = i.onchange = () => {
    const k = i.dataset.s as keyof Style, val = i.value;
    (style as any)[k] = ["font", "color", "hl", "outline", "anim"].includes(k) ? val : k === "pos" ? Number(val) / 100 : Number(val);
    localStorage.setItem("vstyle", JSON.stringify(style)); dirty = true;
  }));
}

/* ================= sous-titres + textes (ASS, temps = temps de sortie) ================= */
const bgr = (hex: string) => hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3);
const ts = (t: number) => { const c = Math.round(Math.max(0, t) * 100), h = Math.floor(c / 360000), m = Math.floor((c % 360000) / 6000), s = Math.floor((c % 6000) / 100); return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`; };
function buildAss(): string | null {
  const list = caps.filter(c => c.t.trim() && c.s < total), tl = txts.filter(t => t.t.trim() && t.s < total);
  const kbl = kbAss();
  if (!list.length && !tl.length && !kbl.length) return null;
  const out: string[] = [], y = Math.round(style.pos * OH), pre = `{\\an5\\pos(${OW / 2},${y})}`;
  const ev = (s: number, e: number, txt: string, p = pre) => { if (e > s) out.push(`Dialogue: 0,${ts(s)},${ts(Math.min(e, total))},Default,,0,0,0,,${p}${txt}`); };
  for (const c of list) {
    const w = c.t.replace(/[{}\\]/g, "").trim().split(/\s+/), per = (c.e - c.s) / w.length, at = (i: number) => c.s + i * per;
    if (style.anim === "none") ev(c.s, c.e, w.join(" "));
    else if (style.anim === "word") w.forEach((_, i) => ev(at(i), i === w.length - 1 ? c.e : at(i + 1), w.slice(0, i + 1).join(" ")));
    else w.forEach((_, i) => ev(at(i), i === w.length - 1 ? c.e : at(i + 1), w.map((x, j) => j === i ? `{\\c&H${bgr(style.hl)}&}${x}{\\c&H${bgr(style.color)}&}` : x).join(" ")));
  }
  for (const t of tl) ev(t.s, t.e, t.t.replace(/[{}\\]/g, ""), `{\\an5\\pos(${Math.round(t.x * OW)},${Math.round(t.y * OH)})\\fs${t.size}\\c&H${bgr(t.color)}&\\fad(150,150)}`);
  return assDoc([...out, ...kbl]);
}
/** Dessus de l'overlay d'actions (badges de touches, chevrons) : 2e passe ASS, appliquee apres les icones. */
function buildAssTop(): string | null { const o = kbAssParts().over; return o.length ? assDoc(o) : null; }
function assDoc(lines: string[]): string {
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${OW}\nPlayResY: ${OH}\nWrapStyle: 0\n\n[V4+ Styles]\n` +
    `Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
    `Style: Default,${style.font},${style.size},&H00${bgr(style.color)},&H00${bgr(style.color)},&H00${bgr(style.outline)},&H99000000,-1,0,0,0,100,100,0,0,1,${style.outlineW},${style.shadow},5,80,80,0,1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${lines.join("\n")}\n`;
}

/* ================= export ================= */
async function emojiPng(emoji: string): Promise<number[]> {
  const c = document.createElement("canvas"); c.width = c.height = 256;
  const x = c.getContext("2d")!; x.font = '200px "Segoe UI Emoji","Apple Color Emoji",sans-serif'; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(emoji, 128, 140);
  const blob = await new Promise<Blob | null>(r => c.toBlob(r, "image/png"));
  return blob ? Array.from(new Uint8Array(await blob.arrayBuffer())) : [];
}
async function exportNow() {
  if (exporting) return;
  if (total > MAXT) return ctx.toast(`Durée maximale : ${MAXT} s`);
  exporting = true; v.pause(); $("#eprog").hidden = false;
  const btn = $<HTMLButtonElement>("#eexp"), pg = $("#eprog");
  btn.disabled = true; pg.hidden = false; $("#ebar").style.width = "0%"; $("#epct").textContent = "0 %";
  try {
    const stickers = await Promise.all(stks.map(async s => ({ png: await emojiPng(s.emoji), x: s.x, y: s.y, w: s.size, start: s.s, end: s.e })));
    const ki = kb.on ? kbInst().filter(k => k.icon && k.ts < total) : [];
    const kbIcons = [...new Set(ki.map(k => k.icon))].map(u => ({ id: u, url: u }));
    const kbOut = ki.map(k => ({ icon: k.icon, x0: k.x0, y0: k.y0 - k.cardH / 2 + k.S / 2, x1: k.x1, y1: k.y1 - k.cardH / 2 + k.S / 2, ts: k.ts, te: Math.min(k.te, total), slide: k.slide, fi: k.fi, fo: k.fo, size: Math.round(k.S - 2 * kbBd(k.S)), r: kbRad(k.S) - kbBd(k.S), opacity: kb.opacity }));
    const spec = {
      kb_icons: kbIcons, kb: kbOut,
      video: g.video, out_w: OW, out_h: OH, fg_rect: rects.gameplay, bg_rect: rects.background, bg_crop: bgCrop, blur_sigma: blurSigma, layout, a: boxes.A, b: layout === "split" ? boxes.B : null, pip_top: pipTop, pip_ratio: pipRatio, ass: buildAss(), ass_top: buildAssTop(),
      segs: segs.map(s => ({ start: s.s, end: s.e, speed: s.speed, zoom: s.zoom, anim: s.anim, tr: s.tr, trd: s.trd })),
      main_vol: mainVol, stickers,
      audios: auds.map(a => ({ path: a.path, at: a.at, vol: a.vol, src_in: a.src_in, len: a.len, fi: a.fi, fo: a.fo, duck: a.duck })),
      overlays: ovls.map(o => ({ path: o.path, src_in: o.src_in, len: o.len, at: o.at, x: o.x, y: o.y, w: o.w, vol: o.vol })),
    };
    const p = await invoke<string>("render_vertical", { spec });
    ctx.toast(`Short exporté (${OW}×${OH}, 60 fps)`, p); ctx.changed?.();
  } catch (e) { ctx.toast(String(e)); }
  exporting = false; btn.disabled = false; pg.hidden = true;
}
