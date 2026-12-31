/* Editeur de Shorts 9:16 : timeline multipiste (sequences, texte/stickers, audio, sous-titres), transitions,
   vitesse, zoom, cadrage et export. Module isole : rien ne tourne tant que l'editeur n'est pas ouvert. */
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { label, LEv, LGame } from "./labels";
import { videoUrl } from "./mp4";
import { confirmDialog, contextMenu } from "./dialog";
import { groupNear, grpTitle } from "./frise";
import { edgeGain, FXD, fxActive, fxBw, fxCam, fxU, fxVeil, isFx, VEILS, type FxDef, type FxKind } from "./effects";
import { queueDraft, stopDraft, indicator } from "./autosave";
import { prefs, setSize } from "./prefs";
import { Zf, Sp, clampZf, clampSp, zoomRect, spotRadii } from "./focus";
import { clampTrd, trState, TR_ESSENTIAL, TR_MAX } from "./transition";
import { registerCmds, runKey, unregisterCmds, type Cmd } from "./cmd";
import { bindKeys, EDITOR_KEYS, keyText, shortcut, withKeys } from "./shortcuts";
import { Shuttle } from "./shuttle";
import { notify } from "./jobs";
import { carve, clampZone, dragZone, insertSegs, layout as layTimeline, nearestEdge, nudgeBy, opOf, opVal, pasteTimes, pickSegs, removeRange, setZone, SIZES, slipBy, splitAt, stepSize, trimHead, trimTail, type Inserted, type Sized, type Zone } from "./edit";
import swordUrl from "./assets/sword.png";
import { flashTimes, resolveCasts, dropAttacks, deadSpans, type CastEnv, type CastMode, type SkillSnap } from "./casts";
import { AZERTY_LABELS, cancelScan, emptyData, fixLegacy, loadData, mergeScreen, readScreen, scan, type InputLike, type ScreenData, type Span } from "./screen";
import { iconCandidates, phaseCount, phaseLabel, recastOf } from "./spells";
import { applyMontage, AUTO_ID, isCue, isLong, captureStyle, defaultAuto, getAuto, LOOKS, planCut, TAG as MONT, TR_MIXED, type Look, type MEnv, type MEvent, type MontagePreset, type MResult, type MState, type PFrame, type PMusic, type POverlay, type Signals } from "./montage";
import { panelMontage, reportSheet, resetMontageUi, type MHost } from "./montageui";
import { autoAssemble, type ClipRef, type Deps, type MediaInfo, type MontagePlan } from "./autoassemble";
import { listPresets, onPresets } from "./presetstore";
import { activeItem, addItem, cancelItem, enqueueRender, onQueue, queueItems } from "./renderqueue";

export interface EdGame extends LGame {
  title?: string | null;
  /** Images par seconde de la video source (absent = 60). */
  fps?: number | null;
  id: string; video: string; duration: number; champion: string; events: (LEv & { video_time: number })[];
  hp_log?: { t: number; hp: number }[]; skill_log?: SkillSnap[];
  inputs?: { t: number; k: string; x?: number }[]; loadout?: { champion_id: string; spell_d: string; spell_f: string; item_log: { t: number; items: { slot: number; id: number }[] }[] };
  /** Lettres imprimees sur les touches ecoutees (parties recentes) ; absent = enregistrement d'avant la lecture par position. */
  keys?: Record<string, string> | null;
}
export interface Ctx { toast: (m: string, path?: string) => void; back: () => void; changed?: () => void }
interface Box { x: number; y: number; w: number; h: number }
interface Seg { zf?: Zf; sp?: Sp; off?: boolean; s: number; e: number; speed: number; zoom: number; anim: boolean; tr: string; trd: number }
interface Cap { off?: boolean; tag?: string; s: number; e: number; t: string }
interface Aud { off?: boolean; tag?: string; path: string; name: string; at: number; src_in: number; len: number; fdur: number; vol: number; fi: number; fo: number; duck: boolean; el: HTMLAudioElement }
interface Ovl { off?: boolean; /** Opacite 0..1 (absente = 1). */ op?: number; path: string; name: string; x: number; y: number; w: number; at: number; src_in: number; len: number; fdur: number; vol: number; el: HTMLVideoElement }
interface Lib { path: string; name: string; kind: "video" | "audio"; dur: number }
/** Overlay d'actions (sorts, objets, touches) : reglages memorises. */
interface Kb { on: boolean; x: number; y: number; scale: number; orient: "h" | "v"; gap: number; opacity: number; dur: number; hist: number; rc: boolean; cats: Record<ActCat, boolean>; v?: number;
  /** Sorts retenus : 0 = tous les appuis, 1 = lancers reels (conseille), 2 = strict. `ghost` : montrer les appuis ecartes (grises) dans la frise. */
  cast: CastMode; ghost: boolean;
  /** Lire les sorts directement dans la video (barre de sorts) : automatique. */
  screen: boolean;
  /** Lettres affichees : celles du clavier (A Z E R) ou les noms Q W E R. */
  letters: "me" | "qwerty" }
/** Categories de la frise d'actions (filtres). */
type ActCat = "spell" | "aa" | "item" | "clutch" | "event";
/** Une action de la partie (temps = temps VIDEO source). */
interface Act { id: string; cat: ActCat; key: string; label: string; name: string; icon: string; glyph: string; t: number; est?: boolean;
  /** Sorts a phases (ex. Sylas E1 / E2) : phase deduite des touches (0 = lancement) et icone de chaque phase disponible. */
  ph?: number; icons?: string[];
  /** Appui ecarte par le filtre « lancers reels » (recharge, sort pas appris, double appui) : affiche grise, jamais dans l'overlay ni l'export. */
  ghost?: boolean; why?: string }
/** Retouches de l'utilisateur sur une action : decalage du debut (s), duree d'affichage (s), suppression. */
interface ActEdit { ds?: number; len?: number; del?: boolean; ph?: number; force?: boolean; /** Auto-attaque ajoutee a la main : son instant dans la VIDEO source (s). */ add?: number }
/** Action placee sur la timeline de sortie (apres coupes, vitesse et retouches). */
interface KAct extends Act { T: number; len: number }
/** Une apparition d'icone : glisse de (x0,y0) vers (x1,y1) (centre de la carte, pixels de SORTIE). */
interface KInst { col: string; chev: number; cs: number; key: string; icon: string; glyph: string; ts: number; te: number; slide: number; fi: number; fo: number; x0: number; y0: number; x1: number; y1: number; S: number; cardH: number }
interface Preset { name: string; layout: Layout; A: Box; B: Box; pipTop: boolean; pipRatio: number; asp?: string; rects?: Record<"gameplay" | "background", { x: number; y: number; w: number; h: number }>; bgCrop?: Box; blurSigma?: number }
interface Txt { off?: boolean; op?: number; tag?: string; t: string; x: number; y: number; s: number; e: number; size: number; color: string }
interface Stk { off?: boolean; op?: number; emoji: string; x: number; y: number; size: number; s: number; e: number }
interface Style { font: string; size: number; color: string; hl: string; outline: string; outlineW: number; shadow: number; anim: "none" | "word" | "highlight"; pos: number }
type Layout = "center" | "blur" | "split";
type K = "A" | "B";
type Kind = "txt" | "stk" | "aud" | "cap" | "ovl" | "fx";
type Sel = { k: Kind; i: number } | null;
/** Premiere touche d'un raccourci, pour les menus et les textes d'aide : toujours celle du registre. */
const key1 = (id: string) => keyText(shortcut(id)?.keys.split(" · ")[0] ?? "");

export const isEditorOpen = () => alive;
/** Fichiers deposes sur la fenetre pendant l'edition : ajoutes a la mediatheque. */
export const editorImport = (paths: string[]) => (alive ? importPaths(paths) : Promise.resolve());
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
const TRANS: [string, string][] = [["cut", "Coupe franche"], ["fade", "Fondu enchaîné"], ["fadewhite", "Flash blanc"], ["fadegrays", "Fondu gris"], ["hblur", "Whip pan"], ["fadeblack", "Fondu au noir"], ["slideleft", "Glissement ←"], ["slideright", "Glissement →"], ["slideup", "Glissement ↑"], ["slidedown", "Glissement ↓"],
  ["wipeleft", "Balayage"], ["circleopen", "Cercle"], ["zoomin", "Zoom"], ["pixelize", "Pixels"]];
const STICKERS = ["🔥", "💀", "😂", "👑", "⚔️", "🎯", "❤️", "👀", "😮", "💯", "🏆", "🤯"];
const DEF: Style = { font: "Impact", size: 84, color: "#ffffff", hl: "#ffe14a", outline: "#000000", outlineW: 6, shadow: 3, anim: "highlight", pos: 0.72 };
const TABTIP: Record<string, string> = { pre: "Presets : un clic applique toute une recette de montage (découpe, effets, transitions…)", seq: "Séquences : vitesse, zoom, transitions, ordre", layout: "Cadrage : mise en page, presets, zone de sécurité", media: "Médias : importer des vidéos et des sons", text: "Texte et autocollants", fx: "Effets : presets d'effets, vitesse et transitions à glisser sur la timeline", kb: "Actions : overlay des sorts, objets et touches", audio: "Audio : volumes, fondus, atténuation auto", caps: "Sous-titres", style: "Style des textes et sous-titres" };
/** Icones des onglets (trait fin, 24x24) : l'onglet actif est nomme dans l'en-tete du panneau, les autres par leur infobulle. */
const TABSVG: Record<string, string> = {
  pre: "M13 2 4 14h7l-1 8 9-12h-7z", seq: "M4 6h10M4 12h16M4 18h13", layout: "M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2",
  fx: "m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 16l.7 1.8 1.8.7-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7z",
  media: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z", text: "M5 6V4h14v2M12 4v16M9 20h6",
  kb: "M3 6h18v12H3zM7 10h1M11 10h1M15 10h1M7 14h10", audio: "M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13", caps: "M4 5h16v11H9l-5 4z",
  style: "M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.3A3.7 3.7 0 0 0 21 10.7C21 6.4 17 3 12 3zM7.5 11h.01M10 7.5h.01M14 7.5h.01",
};
const tabIcon = (k: string) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${TABSVG[k] ?? ""}"/></svg>`;
const TABS: [string, string][] = [["pre", "Presets"], ["seq", "Séquences"], ["layout", "Cadrage"], ["fx", "Effets"], ["media", "Médias"], ["text", "Texte"], ["kb", "Actions"], ["audio", "Audio"], ["caps", "Sous-titres"], ["style", "Style"]];
const VEXT = ["mp4", "mov", "webm", "mkv", "m4v"], AEXT = ["mp3", "wav", "ogg", "m4a", "aac", "flac"];

let cpFn: (() => void) | null = null, cbFn: ((e: Event) => void) | null = null, alive = false, g: EdGame, ctx: Ctx, v: HTMLVideoElement, cv: CanvasRenderingContext2D, tc: CanvasRenderingContext2D, fxc: CanvasRenderingContext2D, fxg: CanvasRenderingContext2D, bg: CanvasRenderingContext2D, cvEl: HTMLCanvasElement;
let SFPS = 60;   // images par seconde de la video source (pas « image par image »)
let SW = 1920, SH = 1080, layout: Layout = "blur", boxes: Record<K, Box>, active: K = "A", pipTop = true, pipRatio = 0.35, tab = "seq";
let segs: Seg[] = [], sel = 0, ci = 0, cursor = 0, starts: number[] = [], lens: number[] = [], total = 0;
let peaks: number[] = [], manual: number[] = [], caps: Cap[] = [], txts: Txt[] = [], stks: Stk[] = [], auds: Aud[] = [], ovls: Ovl[] = [], mainVol = 1;
let lib: Lib[] = [], safe = localStorage.getItem("vsafe") === "1";
let style: Style = { ...DEF }, selItem: Sel = null, dirty = true, raf = 0, exporting = false, dragO = false;
/** Ouverture en cours : un export ou un montage auto lance dans un editeur ferme depuis ne touche plus a l'etat du nouveau. */
let session = 0, unPresets: (() => void) | null = null;
/** Rendu couleur du montage et volume vise a l'export (LUFS, 0 = tel quel). */
let look: Look = "none", loud = 0;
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
const DEFKB: Kb = { on: true, x: 0.5, y: 0.86, scale: 100, orient: "h", gap: 30, opacity: 1, dur: 4, hist: 5, rc: false, v: 3, cast: 1, ghost: false, screen: true, letters: "me", cats: { spell: true, aa: true, item: true, clutch: true, event: true } };
let kb: Kb = { ...DEFKB, cats: { ...DEFKB.cats } }, actsCache: Act[] | null = null, actEd: Record<string, ActEdit> = {}, actSel = new Set<string>(), itemNames: Record<number, string> = {}, kbSel = false, dragKb = false, kbCache: KInst[] | null = null, ddv = "", champSp: string[] = [], champCd: number[][] = [], castIgnored = 0, castWhy: Record<string, number> = {};
/** Lecture a l'ecran de la video ouverte (voir screen.ts). `ownEvents` : evenements enregistres avec la partie (sinon on prend ceux lus au score). */
let scr: ScreenData = emptyData(), scrErr = "", scrStop = false, scrTimer = 0, azerty = false, ownEvents: EdGame["events"] = [];
/** En dessous de cette duree la video est lue en entier ; au-dela (partie complete) seulement les sequences du montage. */
const SHORT_VIDEO = 600;
const imgs = new Map<string, HTMLImageElement>();
let tipEl: HTMLElement | null = null, fsFn: (() => void) | null = null;
let keyFn: ((e: KeyboardEvent) => void) | null = null;
const dur = () => g.duration || 1;

/* ================= modele de la timeline ================= */
function lay() {
  kbCache = null;   // l'overlay d'actions depend de la timeline
  if (alive && g.duration > SHORT_VIDEO) scheduleScreen(1500);
  ({ lens, starts, total } = layTimeline(segs));   // meme regle que le rendu Rust
}
const segAt = (T: number) => { let c = 0; for (let i = 0; i < segs.length; i++) if (T >= starts[i]) c = i; return c; };
const curOut = () => starts[ci] + (v.currentTime - segs[ci].s) / segs[ci].speed;
/** Deplace la tete de lecture. Une navette arriere en cours s'arrete : elle seule passe par `seekRaw`. */
function seekOut(T: number) { stopRev(); seekRaw(T); }
function seekRaw(T: number) {
  cursor = clamp(T, 0, Math.max(0, total - 0.01)); ci = segAt(cursor);
  const sg = segs[ci]; setRate();
  seekVideo(sg.s + clamp(cursor - starts[ci], 0, lens[ci]) * sg.speed);
  dirty = true;
}
/* ----- navette J / K / L : `playRate` multiplie la vitesse de chaque sequence ----- */
let shut: Shuttle | null = null, playRate = 1;
const setRate = () => { v.playbackRate = clamp(segs[ci].speed * playRate, 0.0625, 16); };   // bornes du navigateur
const stopRev = () => { if (shut && shut.rate < 0) shut.stop(); };
function playAt(rate: number) {
  playRate = rate;
  if (v.paused) { if (cursor >= total - 0.05) seekRaw(0); v.volume = gameVol(); void v.play().catch(() => { /* interrompue par une pause */ }); }
  setRate();
}
function mkShuttle() {
  shut?.dispose(); playRate = 1;
  shut = new Shuttle({ time: () => cursor, end: () => total, seek: seekRaw, play: playAt, pause: () => v.pause(), playing: () => !v.paused,
    onRate: r => { const el = document.querySelector<HTMLElement>("#shut"); if (el) { el.hidden = !r || r === 1; el.textContent = r ? `${r < 0 ? "◀◀" : "▶▶"} ${Math.abs(r)}×` : ""; } } });
}
/** Seek unique : un seek en cours n'est pas empile, il est REMPLACE par le plus recent (applique a `seeked`) ; en scrub : fastSeek (images-cle). */
let seekPend: number | null = null, scrubbing = false;
function seekVideo(t: number) {
  if (v.seeking) { seekPend = t; return; }
  seekPend = null;
  if (scrubbing && typeof v.fastSeek === "function") v.fastSeek(t); else v.currentTime = t;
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
let kbReady: Promise<void> = Promise.resolve();
async function ensureKbData() {
  try {
    if (!ddv) { const vs: string[] = await (await fetch("https://ddragon.leagueoflegends.com/api/versions.json")).json(); ddv = vs[0]; }
    const id = champId0();   // inconnu (video importee) : les icones relevees dans la video serviront
    const j = id ? await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ddv}/data/en_US/champion/${id}.json`)).json() : {};
    const spl: { image: { full: string }; cooldown?: number[] }[] = j.data?.[id]?.spells ?? [];
    champSp = spl.map(sp => sp.image.full); champCd = spl.map(sp => (Array.isArray(sp.cooldown) ? sp.cooldown.filter(x => Number.isFinite(x)) : []));
  } catch { /* hors ligne : les cartes affichent la touche sans icone */ }
  try {   // icones de reactivation (Sylas E2…) : on ne garde que celles qui existent vraiment
    const base = ddv ? "https://ddragon.leagueoflegends.com/cdn/" + ddv : "", cid = champId0(), urls: string[] = [];
    for (const k of "QWER") { const n = phaseCount(recastOf(cid, k)); for (let ph = 1; ph < n; ph++) urls.push(...iconCandidates(cid, k, ph, base)); }
    await probeIcons(urls);
  } catch { /* icone de base conservee */ }
  try {
    const j = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${ddv}/data/fr_FR/item.json`)).json();
    itemNames = Object.fromEntries(Object.entries(j.data ?? {}).map(([k, x]) => [Number(k), (x as { name: string }).name]));
  } catch { /* noms de secours integres */ }
  actsCache = null; kbCache = null; dirty = true; drawMaster(); if (tab === "kb") renderPanel();
}
/** Icone interne (embarquee dans l'application ET dans l'export) : l'epee des auto-attaques. Jamais telechargee. */
const SWORD_ID = "lolclip://icon/sword";
/** Adresse reelle d'une icone : les icones internes pointent vers le fichier embarque, les autres sont des adresses web. */
const iconSrc = (url: string) => (url === SWORD_ID ? swordUrl : url);
function getImg(url: string): HTMLImageElement {
  let im = imgs.get(url);
  if (!im) { im = new Image(); im.onload = () => { dirty = true; }; im.src = iconSrc(url); imgs.set(url, im); }
  return im;
}
/** Icones de reactivation verifiees (charge OK) : seules celles-ci sont utilisees, donc jamais d'image cassee ni a l'ecran ni dans l'export. */
const iconOk = new Map<string, boolean>();
function probeIcons(urls: string[]): Promise<void> {
  const todo = [...new Set(urls)].filter(u => !iconOk.has(u));
  return Promise.all(todo.map(u => new Promise<void>(res => {
    const im = new Image(), done = (ok: boolean) => { iconOk.set(u, ok); res(); };
    im.onload = () => done(im.naturalWidth > 0); im.onerror = () => done(false); window.setTimeout(() => { if (!iconOk.has(u)) done(false); }, 6000); im.src = u;
  }))).then(() => undefined);
}
const champId0 = () => g.loadout?.champion_id || champKey(g.champion);
/** Icone d'une phase de sort : la 1re adresse verifiee, sinon celle de base. */
function phaseIcon(key: string, ph: number, base: string): string {
  if (ph < 1) return base;
  return iconCandidates(champId0(), key, ph, ddv ? "https://ddragon.leagueoflegends.com/cdn/" + ddv : "").find(u => iconOk.get(u)) ?? base;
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
  if (key === "A" || key === "RC") return { url: SWORD_ID, glyph: key === "A" ? "AA" : "RC" };   // auto-attaque : l'epee de l'application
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
/** Donnees du filtre « lancers reels » : recharges Data Dragon, sorts d'invocateur, rangs enregistres. */
function castEnv(): CastEnv {
  const cd: NonNullable<CastEnv["cd"]> = {};
  (["Q", "W", "E", "R"] as const).forEach((k, i) => { if (champCd[i]?.length) cd[k] = champCd[i]; });
  const deaths = g.events.filter(e => e.mine && e.kind === "death").map(e => e.video_time);
  return { champ: champId0(), cd, summ: { D: g.loadout?.spell_d, F: g.loadout?.spell_f }, skills: g.skill_log, dead: deadSpans(g.hp_log, deaths) };
}
/** Lettres imprimees sur les touches : celles de la partie ; sans elles (ancienne partie, video importee), celles du clavier de ce PC. */
function keyLetter(k: string): string {
  return kb.letters === "me" ? g.keys?.[k] ?? (azerty ? AZERTY_LABELS[k] : undefined) ?? k : k;
}
function getActs(): Act[] {
  if (actsCache) return actsCache;
  const out: Act[] = [], cid = champId0(), leg = fixLegacy(g.inputs ?? [], azerty, !!g.keys);
  const m = kb.screen ? mergeScreen(leg.inputs, scr, cid) : { inputs: leg.inputs as InputLike[], hud: [], extra: [] };
  const inputs = m.inputs;
  const rc = resolveCasts(inputs, { ...castEnv(), hud: m.hud }, { mode: kb.cast, force: i => !!actEd[`spell:${inputs[i].ko ?? inputs[i].k}:${inputs[i].t.toFixed(2)}`]?.force });
  const noAa = dropAttacks(inputs, castEnv(), { mode: kb.cast, force: i => !!actEd[`aa:A:${inputs[i].t.toFixed(2)}`]?.force });
  castIgnored = 0; castWhy = {};
  for (let n = 0; n < inputs.length; n++) {
    const e = inputs[n], ic = kbIcon(e.k, e.t), x = m.extra[n]; if (ic.skip) continue;
    const letter = e.k.length === 1 && "QWERDF".includes(e.k) ? keyLetter(e.k) : e.k;
    // instant du lancer lu a l'ecran quand il est connu ; l'identifiant reste celui de l'appui (retouches conservees)
    const mk = (cat: ActCat, label: string, name: string): Act => ({ id: `${cat}:${e.ko ?? e.k}:${e.t.toFixed(2)}`, cat, key: e.k, label, name, icon: ic.url, glyph: cat === "spell" ? letter : ic.glyph, t: cat === "spell" ? rc[n].at ?? e.t : e.t, ...(x?.est ? { est: true } : {}) });
    if (e.k.length === 1 && "QWERDF".includes(e.k) && !rc[n].keep) {   // appui sans effet (recharge, sort pas appris, double appui)
      castIgnored++; { const w = rc[n].why ?? "sans effet"; castWhy[w] = (castWhy[w] ?? 0) + 1; } if (kb.ghost) out.push({ ...mk("spell", letter, `Appui ignoré — ${rc[n].why ?? "sans effet"}`), ghost: true, why: rc[n].why });
      continue;
    }
    if (e.k.length === 1 && "QWER".includes(e.k) && recastOf(cid, e.k)) {   // sort a phases : une icone par phase
      const np = phaseCount(recastOf(cid, e.k)), icons = Array.from({ length: np }, (_, p) => phaseIcon(e.k, p, ic.url)), ph = Math.min(rc[n].ph, np - 1);
      if (ph > 0 && x?.art && icons[ph] === ic.url) icons[ph] = x.art;   // pas d'icone officielle : celle vue dans ta video
      if (!icons[ph] && x?.seen) icons[ph] = x.seen;
      out.push({ ...mk("spell", phaseLabel(letter, ph), ph ? `Sort ${letter} (réactivation ${ph + 1})` : `Sort ${letter}`), icon: icons[ph], ph, icons });
    } else if (e.k.length === 1 && "QWERDF".includes(e.k)) {
      const summ = e.k === "D" || e.k === "F";
      const seen = x?.art ?? (ic.url ? undefined : x?.seen);   // ultime vole / forme, ou icone officielle indisponible (champion inconnu, hors ligne)
      out.push({ ...mk("spell", letter, summ ? `Sort d'invocateur (${letter})` : `Sort ${letter}${x?.art ? (cid === "Sylas" && e.k === "R" ? " (ultime volé)" : " (icône vue en jeu)") : ""}`), ...(seen ? { icon: seen } : {}) });
    }
    else if (e.k === "A") {
      const why = noAa.get(n);   // touche martelee : une epee par attaque possible
      if (why === undefined) out.push(mk("aa", "AA", `Auto-attaque (touche ${g.keys?.A ?? "A"})`));
      else { castIgnored++; castWhy[why] = (castWhy[why] ?? 0) + 1; if (kb.ghost) out.push({ ...mk("aa", "AA", `Appui ignoré — ${why}`), ghost: true, why }); }
    }
    else if (e.k === "RC") out.push(mk("aa", "RC", "Clic droit"));
    else if (/^[1-7]$/.test(e.k) && ic.item && !ITEM_NOISE.has(ic.item)) out.push(mk("item", e.k, `${itemName(ic.item)} (touche ${e.k})`));
  }
  for (const e of g.events) if (e.mine && e.kind !== "assist") { const l = label(g, e); out.push({ id: `event:${e.kind}:${e.video_time.toFixed(2)}`, cat: "event", key: e.kind, label: l.title, name: l.title + (l.sub ? " " + l.sub : ""), icon: "", glyph: EVG[e.kind] ?? "★", t: e.video_time }); }
  for (const [id, ed] of Object.entries(actEd)) if (typeof ed?.add === "number" && Number.isFinite(ed.add)) out.push({ id, cat: "aa", key: "A", label: "AA", name: "Auto-attaque (ajoutée à la main)", icon: SWORD_ID, glyph: "AA", t: ed.add });
  out.push(...detectClutch());
  return (actsCache = out.sort((x, y) => x.t - y.t));
}
/** Actions visibles (filtres, suppressions) placees dans le temps de SORTIE : suivent coupes et vitesse, plus les retouches. `overlay` exclut les evenements. */
function kbActions(overlay = true): KAct[] {
  const out: KAct[] = [];
  for (let a of getActs()) {
    if (!kb.cats[a.cat] || (overlay && a.cat === "event") || (a.cat === "aa" && a.key === "RC" && !kb.rc) || (a.ghost && (overlay || !kb.ghost))) continue;
    const ed = actEd[a.id]; if (ed?.del) continue;
    const k = segs.findIndex(sg => a.t >= sg.s && a.t < sg.e); if (k < 0) continue;
    if (a.icons && ed?.ph !== undefined && ed.ph !== a.ph) {   // phase corrigee a la main (clic droit) : icone, libelle et nom suivent
      const ph = clamp(Math.round(ed.ph), 0, a.icons.length - 1), base = a.label.replace(/\d+$/, ""); a = { ...a, ph, icon: a.icons[ph], label: phaseLabel(base, ph), name: ph ? `Sort ${base} (réactivation ${ph + 1})` : `Sort ${base}` };
    }
    out.push({ ...a, T: Math.max(0, starts[k] + (a.t - segs[k].s) / segs[k].speed + (ed?.ds ?? 0)), len: Math.max(0.3, ed?.len ?? kb.dur) });
  }
  return out.sort((x, y) => x.T - y.T);
}
function loadActEd() { try { actEd = JSON.parse(localStorage.getItem(`vacts:${g.id}`) ?? "{}") ?? {}; } catch { actEd = {}; } actSel = new Set(); actsCache = null; }
/* ---- lecture des sorts a l'ecran : automatique (voir screen.ts) ---- */
/** Zones a lire : la video entiere si elle est courte (clips, videos importees), sinon les sequences du montage. */
function screenWant(): Span[] {
  const d = g.duration; if (!(d > 0)) return [];
  if (d <= SHORT_VIDEO) return [[0, d]];
  return segs.filter(x => !x.off).map(x => [Math.max(0, x.s - 1), Math.min(d, x.e + 1)] as Span);
}
function scheduleScreen(ms = 900) { clearTimeout(scrTimer); scrTimer = window.setTimeout(() => void runScreen(), ms); }
/** Lit les zones qui manquent, puis met la frise et l'overlay a jour. */
async function runScreen(): Promise<void> {
  if (!alive || !kb.screen || scrErr || scrStop) return;
  if (scan.running) { scheduleScreen(2000); return; }
  const gid = g.id, before = scr;
  try {
    const next = await readScreen(gid, g.video, screenWant(), before, scrRefresh);
    if (!alive || g.id !== gid || next === before) return;
    scr = next; applyScreen();
    scheduleScreen();   // les sequences ont pu changer pendant la lecture
  } catch (e) {
    if (!alive || g.id !== gid) return;
    const m = String(e).replace(/^Error: /, "");
    if (m.includes("Annulé")) scrStop = true; else { scrErr = m; ctx.toast("Lecture des sorts impossible : " + m); }
    scrRefresh();
  }
}
/** Attend une lecture complete (montage automatique). */
async function readScreenNow(): Promise<void> {
  const gid = g.id;
  for (let i = 0; i < 4 && alive && g.id === gid && kb.screen && !scrErr && !scrStop; i++) {
    while (scan.running) await new Promise(res => window.setTimeout(res, 250));
    const before = scr; await runScreen();
    if (scr === before) break;
  }
}
function applyScreen() {
  if (!ownEvents.length) g.events = scr.events.map(e => ({ ...e })) as EdGame["events"];
  actsCache = null; kbCache = null; dirty = true;
  const ids = new Set(getActs().map(a => a.id)); actSel = new Set([...actSel].filter(id => ids.has(id)));
  drawMaster(); if (tab === "kb") renderPanel();
}
function scrRefresh() {
  const el = document.getElementById("scrprog");
  if (scan.running && el) el.textContent = `Lecture de la vidéo… ${scan.pct} %`;
  else if (alive && tab === "kb") renderPanel();
}
function saveActEd() { try { localStorage.setItem(`vacts:${g.id}`, JSON.stringify(actEd)); } catch { /* stockage local indisponible */ } }
const actsTouched = () => { kbCache = null; saveActEd(); drawMaster(); if (tab === "kb") renderPanel(); dirty = true; };
function deleteActs() {
  const n = actSel.size; if (!n) return;
  for (const id of actSel) (actEd[id] ??= {}).del = true;
  actSel = new Set(); actsTouched(); ctx.toast(`${n} action${n > 1 ? "s" : ""} supprimée${n > 1 ? "s" : ""} (restaurables dans l'onglet Actions)`);
}
/** Pose une auto-attaque (epee) a l'instant `T` de la timeline de sortie : parties sans touche enregistree, videos importees. Utilisable pendant la lecture. */
function addAttack(T = cursor) {
  if (trk.act.lock) return ctx.toast("La piste Actions est verrouillée");
  const k = segs.findIndex((_, i) => T >= starts[i] - 0.001 && T < starts[i] + lens[i]); if (k < 0) return;
  const t = segs[k].s + Math.max(0, T - starts[k]) * segs[k].speed, id = `aa:+:${t.toFixed(2)}`;
  if (actEd[id] && !actEd[id].del) return;
  actEd[id] = { add: t }; kb.cats.aa = true; saveKb(); actsCache = null; actsTouched();
}
/** Oublie les retouches de la selection, sans perdre les auto-attaques ajoutees a la main. */
function resetTiming() { for (const id of actSel) { const add = actEd[id]?.add; if (add === undefined) delete actEd[id]; else actEd[id] = { add }; } actsCache = null; actsTouched(); }
/** Couleurs des bordures : sorts classiques cyan, sorts d'invocateur dore, auto-attaques rouge (epee), objets vert, clutch rose. */
const KC = { spell: "#4fd8ff", summ: "#ffc83d", aa: "#e8624f", item: "#6df0a9", clutch: "#f472b6" };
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
  const G = kbGeom(), f = W / OW, keys = ["Q", "W", "E", "R", "D", "F", "A", "1"], me = (k: string) => (k === "A" ? "AA" : kb.letters === "me" && azerty ? AZERTY_LABELS[k] ?? k : k);
  for (let j = 0; j < G.N; j++) {
    const x = G.horiz ? kb.x * OW + ((G.N - 1) / 2 - j) * G.pitch : kb.x * OW, y = G.horiz ? kb.y * OH : kb.y * OH + ((G.N - 1) / 2 - j) * G.pitch, key = keys[(G.N - 1 - j) % keys.length];
    paintCard(cv, x * f, y * f, { col: key === "D" || key === "F" ? KC.summ : key === "A" ? KC.aa : KC.spell, chev: j > 0 ? 2 : 0, cs: G.cs, key: me(key), icon: key === "A" ? SWORD_ID : "", glyph: me(key), ts: 0, te: 0, slide: 0, fi: 0, fo: 0, x0: x, y0: y, x1: x, y1: y, S: G.S, cardH: G.cardH }, kb.opacity * 0.55, f);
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
  const under: string[] = [], over: string[] = []; if (!kb.on || !g.inputs?.length || !shown("act")) return { under, over };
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

/* ================= pistes : verrou, visibilite, muet, solo ================= */
type TrkId = "vid" | "act" | "fx" | "ovl" | "txt" | "gam" | "aud" | "cap";
interface TrkState { lock: boolean; hide: boolean; mute: boolean; solo: boolean }
type TrkCap = "lock" | "hide" | "mute" | "solo";
interface TrkDef { id: TrkId; tag: string; name: string; caps: TrkCap[]; tab: string }
const TRKS: TrkDef[] = [
  { id: "vid", tag: "V1", name: "Vidéo", caps: ["lock"], tab: "seq" },
  { id: "act", tag: "ACT", name: "Actions", caps: ["lock", "hide"], tab: "kb" },
  { id: "fx", tag: "FX", name: "Effets", caps: ["lock", "hide"], tab: "fx" },
  { id: "ovl", tag: "V2", name: "Incrustations", caps: ["lock", "hide"], tab: "media" },
  { id: "txt", tag: "T", name: "Textes", caps: ["lock", "hide"], tab: "text" },
  { id: "gam", tag: "A1", name: "Son du jeu", caps: ["lock", "mute", "solo"], tab: "audio" },
  { id: "aud", tag: "A2", name: "Micro / musique", caps: ["lock", "mute", "solo"], tab: "audio" },
  { id: "cap", tag: "ST", name: "Sous-titres", caps: ["lock", "hide"], tab: "caps" },
];
/** Piste de chaque type d'element (pour le verrouillage et l'inspecteur). */
const KIND_TRK: Record<string, TrkId> = { seg: "vid", act: "act", fx: "fx", ovl: "ovl", txt: "txt", stk: "txt", gam: "gam", aud: "aud", cap: "cap" };
const defTrk = (): Record<TrkId, TrkState> => Object.fromEntries(TRKS.map(t => [t.id, { lock: false, hide: false, mute: false, solo: false }])) as Record<TrkId, TrkState>;
let trk: Record<TrkId, TrkState> = defTrk(), snapOn = true, snapPx = 8, snapOff = false, wave: number[] | null = null;
const WAVE_RATE = 10;   // tranches de forme d'onde par seconde de source
const isLocked = (k: string) => !!trk[KIND_TRK[k]]?.lock;
const shown = (id: TrkId) => !trk[id].hide;
/** Une piste audio est audible si elle n'est pas muette et, quand une piste est en solo, si c'est elle. */
const audible = (id: "gam" | "aud") => { const any = trk.gam.solo || trk.aud.solo; return !trk[id].mute && (!any || trk[id].solo); };
const gameVol = () => (audible("gam") ? clamp(mainVol, 0, 1) : 0);
function loadTrk() { try { const sv = JSON.parse(localStorage.getItem(`vtrk:${g.id}`) ?? "{}"); trk = { ...defTrk(), ...sv }; } catch { trk = defTrk(); } snapOn = localStorage.getItem("vsnap") !== "0"; snapPx = clamp(Number(localStorage.getItem("vsnappx")) || 8, 2, 30); }
function saveTrk() { try { localStorage.setItem(`vtrk:${g.id}`, JSON.stringify(trk)); localStorage.setItem("vsnap", snapOn ? "1" : "0"); localStorage.setItem("vsnappx", String(snapPx)); } catch { /* stockage indisponible */ } }
/** Forme d'onde de l'audio de la partie (pistes « Son du jeu »), calculee par FFmpeg cote Rust. */
async function loadWave() {
  if (!g.video) return;
  const ses = session; let w: number[] | null = null;
  try { const r = await invoke<number[] | null>("waveform", { video: g.video, perSec: WAVE_RATE }); if (Array.isArray(r) && r.length) w = r; } catch { /* sans son */ }
  if (!alive || session !== ses) return;   // reponse tardive d'une video deja refermee
  wave = w;
  drawMaster();
}

/* ================= effets : camera, transitions rapides, VFX (piste « Effets ») ================= */
interface Fx { off?: boolean; tag?: string; kind: FxKind; s: number; e: number; a: number; /** Second reglage (contraste du noir et blanc). */ b?: number }
let fxs: Fx[] = [], pWin = 2, pWhole = false;
function fxBlur(sigmaPx: number) {   // flou de mouvement horizontal : moyenne de copies decalees (ecart-type = sigma)
  fxc.clearRect(0, 0, W, H); fxc.drawImage(cvEl, 0, 0);
  const n = 11, half = sigmaPx * 1.73;
  cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H);
  for (let i = 0; i < n; i++) { cv.globalAlpha = 1 / (i + 1); cv.drawImage(fxc.canvas, -half + (2 * half * i) / (n - 1), 0); }
  cv.globalAlpha = 1;
}
/** Grain : bruit de luminosite, renouvele a chaque image. Trois tuiles pretes, posees a un endroit different : aucun calcul par pixel pendant la lecture. */
let grainTiles: HTMLCanvasElement[] = [];
function fxGrain(a: number, t: number) {
  const S = 256;
  if (!grainTiles.length) grainTiles = [0, 1, 2].map(() => {
    const c = document.createElement("canvas"); c.width = c.height = S; const x = c.getContext("2d")!, d = x.createImageData(S, S);
    for (let i = 0; i < d.data.length; i += 4) { const n = (Math.random() + Math.random() + Math.random() + Math.random() - 2) * 1.73; d.data[i] = d.data[i + 1] = d.data[i + 2] = n > 0 ? 255 : 0; d.data[i + 3] = Math.min(255, Math.abs(n) * 40); }   // ecart-type 20/255 a pleine quantite, comme l'export
    x.putImageData(d, 0, 0); return c;
  });
  const n = Math.floor(t * 60), ox = -((n * 97) % S), oy = -((n * 61) % S); cv.globalAlpha = a;
  for (let y = oy; y < H; y += S) for (let x = ox; x < W; x += S) cv.drawImage(grainTiles[n % 3], x, y);
  cv.globalAlpha = 1;
}
function fxRgb(d: number) {   // glitch : canaux rouge / bleu decales de part et d'autre du vert
  fxc.clearRect(0, 0, W, H); fxc.drawImage(cvEl, 0, 0);
  cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H); cv.globalCompositeOperation = "lighter";
  for (const [col, dx] of [["#f00", -d], ["#0f0", 0], ["#00f", d]] as const) {
    fxg.globalCompositeOperation = "source-over"; fxg.clearRect(0, 0, W, H); fxg.drawImage(fxc.canvas, dx, 0);
    fxg.globalCompositeOperation = "multiply"; fxg.fillStyle = col; fxg.fillRect(0, 0, W, H); fxg.globalCompositeOperation = "source-over";
    cv.drawImage(fxg.canvas, 0, 0);
  }
  cv.globalCompositeOperation = "source-over";
}
/* ----- rendu couleur : matrice RVB (lignes R, V, B) puis droite `x * pente + decalage`. MEMES nombres que `look_chain` (shorts.rs) : tout changement se fait des deux cotes. ----- */
const LOOKM: Record<Exclude<Look, "none">, [number[], number, number]> = {
  vif: [[1.2756, -0.2503, -0.0253, -0.0744, 1.0997, -0.0253, -0.0744, -0.2503, 1.3247], 1.08, -0.04],
  cinema: [[0.9254, 0.1041, 0.0105, 0.0298, 0.9601, 0.0101, 0.0286, 0.0961, 0.8353], 1.14, -0.07],
  chaud: [[1.148, -0.0618, -0.0062, -0.0172, 1.033, -0.0058, -0.0146, -0.0492, 0.9238], 1, 0],
  froid: [[0.8939, -0.0126, -0.0013, -0.0043, 1.0057, -0.0014, -0.0047, -0.0157, 1.1204], 1, 0],
  nb: [[0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722], 1.1, -0.05],
};
/** Filtres SVG utilises par le canevas de l'apercu (calcul en sRGB, comme ffmpeg). */
const lookSvg = () => `<svg width="0" height="0" style="position:absolute" aria-hidden="true">${Object.entries(LOOKM).map(([k, [m, a, b]]) => `<filter id="lk-${k}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feColorMatrix values="${[0, 3, 6].map(i => m.slice(i, i + 3).join(" ") + " 0 0").join(" ")} 0 0 0 1 0"/><feComponentTransfer>${["R", "G", "B"].map(c => `<feFunc${c} type="linear" slope="${a}" intercept="${b}"/>`).join("")}</feComponentTransfer></filter>`).join("")}</svg>`;
/** Rendu couleur de l'image composee, avant les effets, les incrustations, les textes et l'overlay d'actions (meme place que dans l'export). */
function applyLook() {
  if (look === "none") return;
  fxc.save(); fxc.clearRect(0, 0, W, H); fxc.filter = `url(#lk-${look})`; fxc.drawImage(cvEl, 0, 0); fxc.restore();
  cv.drawImage(fxc.canvas, 0, 0);
}
const lookOf = (x: unknown): Look => LOOKS.find(l => l[0] === x)?.[0] ?? "none";
const loudOf = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x < 0 ? clamp(x, -30, -8) : 0);
/** Applique les effets actifs a l'image deja composee (avant incrustations, textes et overlay d'actions). */
function applyFx() {
  if (!fxs.length || !shown("fx")) return;
  const t = cursor, act = fxs.filter(f => !f.off && fxActive(f, t)); if (!act.length) return;
  const f = W / OW, cam = fxCam(act, t, OW, OH);
  if (cam.z !== 1 || cam.dx || cam.dy) {
    fxc.clearRect(0, 0, W, H); fxc.drawImage(cvEl, 0, 0);
    cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H);
    const w = W * cam.z, h = H * cam.z; cv.drawImage(fxc.canvas, (W - w) / 2 - cam.dx * f, (H - h) / 2 - cam.dy * f, w, h);
  }
  for (const x of act) {
    const u = fxU(x, t);
    if (x.kind === "mblur") fxBlur(clamp(x.a * OW, 2, 90) * f);
    else if (x.kind === "glitch") { if (t % 0.12 < 0.06) fxRgb(Math.round(clamp(x.a * OW, 2, 70)) * f); }
    else if (x.kind === "chroma") fxRgb(Math.max(1, Math.round(clamp(x.a, 0.0005, 0.02) * OW)) * f);
    else if (x.kind === "bw") { const k = fxBw(x, t, total); fxc.save(); fxc.clearRect(0, 0, W, H); fxc.filter = `grayscale(${k.gray.toFixed(3)}) contrast(${k.contrast.toFixed(3)})`; fxc.drawImage(cvEl, 0, 0); fxc.restore(); cv.drawImage(fxc.canvas, 0, 0); }
    else if (x.kind === "grain") fxGrain(clamp(x.a, 0, 1), t);
    else if (x.kind === "vig") {
      const ang = clamp(x.a, 0.1, 1) * (Math.PI / 3) * Math.min(1, u / 0.25, (1 - u) / 0.25), R = Math.hypot(W / 2, H / 2);
      const gr = cv.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, R);
      for (let i = 0; i <= 20; i++) gr.addColorStop(i / 20, `rgba(0,0,0,${(1 - Math.pow(Math.cos(ang * 1.053 * (i / 20)), 4)).toFixed(3)})`);   // meme courbe que le filtre vignette de FFmpeg
      cv.fillStyle = gr; cv.fillRect(0, 0, W, H);
    } else if (x.kind === "bars") {
      const bh = Math.max(0, Math.round((OH - OW / clamp(x.a, 1.6, 3.6)) / 4) * 2) * f; cv.fillStyle = "#000"; cv.fillRect(0, 0, W, bh); cv.fillRect(0, H - bh, W, bh);
    }
  }
  for (const x of act) if (VEILS.includes(x.kind)) { cv.globalAlpha = fxVeil(x, t); cv.fillStyle = x.kind === "flash" ? "#fff" : "#000"; cv.fillRect(0, 0, W, H); cv.globalAlpha = 1; }
}
function loadFx() { try { fxs = (JSON.parse(localStorage.getItem(`vfx:${g.id}`) ?? "[]") as Fx[]).filter(f => f && FXD[f.kind] && Number.isFinite(f.s) && Number.isFinite(f.e)); } catch { fxs = []; } }
function saveFx() { try { localStorage.setItem(`vfx:${g.id}`, JSON.stringify(fxs)); } catch { /* stockage indisponible */ } }
function addFx(kind: FxKind, at = cursor, len?: number): number {
  const d = FXD[kind], st = clamp(at, 0, Math.max(0, total - 0.3)), e = Math.max(st + 0.3, Math.min(Math.max(total, st + 0.3), st + (len ?? d.len)));
  fxs.push({ kind, s: st, e, a: d.a, ...(d.b ? { b: d.b.def } : {}) }); const i = fxs.length - 1;
  selItem = { k: "fx", i }; actSel = new Set(); tab = "fx"; saveFx(); drawMaster(); renderPanel(); dirty = true; return i;
}
/** Temps de sortie d'un instant de la source (null s'il est coupe du montage). */
function outTime(srcT: number): number | null { for (let i = 0; i < segs.length; i++) if (srcT >= segs[i].s && srcT < segs[i].e) return starts[i] + (srcT - segs[i].s) / segs[i].speed; return null; }
/** « Zoom punch » automatique sur chacun de tes kills. */
function punchKills() {
  let n = 0;
  for (const e of g.events) if (e.mine && e.kind === "kill") { const T = outTime(e.video_time); if (T !== null) { fxs.push({ kind: "punch", s: Math.max(0, T - 0.1), e: T + 0.6, a: FXD.punch.a }); n++; } }
  if (n) { saveFx(); drawMaster(); renderPanel(); dirty = true; }
  ctx.toast(n ? `Zoom punch ajouté sur ${n} kill${n > 1 ? "s" : ""}` : "Aucun de tes kills dans la partie montée");
}

/* ---- presets : vitesse (decoupe en sous-sequences), transitions (a la coupe), effets (piste Effets) ---- */
interface FxPreset { id: string; name: string; sub: string; ico: string }
const PRESET_GROUPS: [string, string, FxPreset[]][] = [
  ["time", "Temps · vitesse", [
    { id: "s:0.5", name: "Ralenti 50 %", sub: "action clé fluide", ico: "🐢" }, { id: "s:0.25", name: "Ralenti 25 %", sub: "super slow-mo", ico: "🐌" },
    { id: "s:2", name: "Accéléré ×2", sub: "temps morts", ico: "⏩" }, { id: "s:4", name: "Accéléré ×4", sub: "déplacements", ico: "⏭" },
    { id: "s:ramp", name: "Speed ramp", sub: "accélère puis impact au ralenti", ico: "🚀" }]],
  ["cam", "Caméra · mouvement", [
    { id: "punch", name: "Zoom punch", sub: "impact, retour fluide", ico: "💥" }, { id: "zin", name: "Zoom avant", sub: "ease-in-out", ico: "🔎" },
    { id: "zout", name: "Zoom arrière", sub: "ease-in-out", ico: "🔍" }, { id: "shake", name: "Camera shake", sub: "tremblement d'impact", ico: "📳" }, { id: "impact", name: "Coup d'impact", sub: "choc sec, retour rapide", ico: "🥊" }]],
  ["trans", "Transitions (à la coupe)", [
    { id: "t:fade", name: "Fondu enchaîné", sub: "cross dissolve", ico: "🌗" }, { id: "t:fadeblack", name: "Fondu au noir", sub: "dip to black", ico: "🌑" },
    { id: "t:fadewhite", name: "Flash blanc", sub: "outplays", ico: "⚡" }, { id: "t:pixelize", name: "Glitch", sub: "pixelisation", ico: "👾" },
    { id: "t:hblur", name: "Whip pan", sub: "balayage rapide", ico: "↔" }, { id: "t:slideleft", name: "Glissement", sub: "le plan suivant pousse", ico: "⬅" }, { id: "t:fadegrays", name: "Fondu gris", sub: "passe par le noir et blanc", ico: "🎞️" }]],
  ["mood", "Ambiance · image", [
    { id: "bw", name: "Noir et blanc", sub: "désaturation et contraste", ico: "🎞️" }, { id: "grain", name: "Grain de pellicule", sub: "texture argentique", ico: "📽️" },
    { id: "chroma", name: "Aberration légère", sub: "liseré coloré discret", ico: "🌈" }]],
  ["edge", "Entrée et sortie", [
    { id: "fadein", name: "Ouverture", sub: "image et son montent", ico: "🌅" }, { id: "fadeout", name: "Fermeture", sub: "image et son descendent", ico: "🌇" }]],
  ["vfx", "Effets visuels", [
    { id: "flash", name: "Flash d'impact", sub: "à la tête de lecture", ico: "⚡" }, { id: "dip", name: "Fondu au noir", sub: "dans le plan", ico: "🌑" },
    { id: "vig", name: "Vignette cinéma", sub: "bords assombris", ico: "◐" }, { id: "bars", name: "Bandes cinéma", sub: "format 21:9", ico: "🎬" },
    { id: "mblur", name: "Flou de mouvement", sub: "filé horizontal", ico: "💨" }, { id: "glitch", name: "Glitch RVB", sub: "décalage des couleurs", ico: "👾" }]],
];
function srcAt(T: number): { i: number; p: number } { const i = segAt(T); return { i, p: segs[i].s + (T - starts[i]) * segs[i].speed }; }
/** Remplace une sequence par plusieurs (copie des reglages) ; annule tout si le montage depasse la duree maximale. */
function replaceSeg(i: number, pieces: Seg[]): boolean {
  const old = segs.slice(); segs.splice(i, 1, ...pieces); lay();
  if (total > MAXT || segs.length > 30) { segs = old; lay(); ctx.toast(total > MAXT ? `Le montage dépasserait ${MAXT} s` : "Trop de séquences (30 maximum)"); return false; }
  return true;
}
/** Preset de vitesse : sur la sequence entiere, ou sur une zone autour de la tete de lecture (decoupee en sous-sequences). */
function applySpeed(kind: string, T: number) {
  const { i, p } = srcAt(T), sg = segs[i];
  let plan: [number, number, number][];   // [debut source, fin source, vitesse] autour du point d'impact p
  if (kind === "ramp") plan = [[-2, -1.5, 1.3], [-1.5, -1, 1.9], [-1, -0.5, 2.8], [-0.5, 0, 4], [0, 0.4, 0.25], [0.4, 1, 0.5]];
  else if (pWhole) plan = [[-1e9, 1e9, Number(kind)]];
  else plan = [[-pWin / 2, pWin / 2, Number(kind)]];
  // zones bornees a la sequence, contigues, de 0,2 s minimum (les trop courtes sont absorbees par leur voisine)
  const z: [number, number, number][] = [];
  for (const [a, b, sp] of plan) { const x = clamp(p + a, sg.s, sg.e), y = clamp(p + b, sg.s, sg.e); if (y - x < 0.01) continue; if (z.length && x - z[z.length - 1][1] > 1e-6) z[z.length - 1][1] = x; z.push([x, y, sp]); }
  for (let j = z.length - 1; j >= 0; j--) if (z[j][1] - z[j][0] < 0.2) { if (j > 0) { z[j - 1][1] = z[j][1]; z.splice(j, 1); } else if (z.length > 1) { z[1][0] = z[0][0]; z.splice(0, 1); } }
  if (!z.length) return ctx.toast("Zone trop courte pour cet effet");
  const pieces: Seg[] = []; let first = true, selPiece = 0;
  const mk = (s0: number, e0: number, speed: number): Seg => { const r: Seg = { ...sg, s: s0, e: e0, speed, tr: first ? sg.tr : "cut", trd: first ? sg.trd : 0.4 }; first = false; return r; };
  if (z[0][0] - sg.s >= 0.2) pieces.push(mk(sg.s, z[0][0], sg.speed)); else z[0][0] = sg.s;
  selPiece = pieces.length;
  for (const [a, b, sp] of z) pieces.push(mk(a, b, sp));
  const last = z[z.length - 1];
  if (sg.e - last[1] >= 0.2) pieces.push(mk(last[1], sg.e, sg.speed)); else pieces[pieces.length - 1].e = sg.e;
  if (replaceSeg(i, pieces)) { sel = i + selPiece; update(); seekOut(starts[sel]); renderPanel(); ctx.toast(kind === "ramp" ? "Speed ramp appliqué" : `Vitesse ${Number(kind)}× appliquée`); }
}
/** Transition : sur la coupe la plus proche, ou en coupant la sequence a la tete de lecture. */
function applyTransition(tr: string, T: number) {
  let j = segAt(T);
  if (!(j > 0 && T - starts[j] < 0.25)) {
    seekOut(T); const n0 = segs.length; sel = segAt(T); splitSeg();
    if (segs.length === n0) return ctx.toast("Place la tête de lecture à l'intérieur d'une séquence, à plus de 0,3 s de ses bords");
    j = sel;
  }
  if (j <= 0) return ctx.toast("Une transition relie deux séquences : place la tête de lecture plus loin dans la vidéo");
  segs[j].tr = tr; segs[j].trd = tr === "hblur" ? 0.25 : tr === "fadewhite" ? 0.3 : tr === "pixelize" ? 0.35 : 0.5;
  lay(); update(); seekOut(starts[j]); renderPanel(); ctx.toast("Transition appliquée à la coupe");
}
function applyFxPreset(id: string, T = cursor) {
  if (id.startsWith("s:")) applySpeed(id.slice(2), T); else if (id.startsWith("t:")) applyTransition(id.slice(2), T); else if (isFx(id)) addFx(id, id === "fadein" ? 0 : id === "fadeout" ? Math.max(0, total - FXD.fadeout.len) : T);
}
function panelFx(pn: HTMLElement) {
  const sf = selItem?.k === "fx" ? fxs[selItem.i] : null, i = selItem?.i ?? -1;
  const insp = sf ? (() => { const d = FXD[sf.kind]; return `<div class="grp"><div class="lbl">${d.ico} ${d.name}</div>
    <div class="lgrid"><label>Début (s)<input id="fxs" type="number" step="0.05" min="0" value="${sf.s.toFixed(2)}"></label><label>Fin (s)<input id="fxe" type="number" step="0.05" min="0" value="${sf.e.toFixed(2)}"></label></div>
    ${row(`${d.param} : <b id="fxav">${d.fmt(sf.a)}</b>`, `<input id="fxa" type="range" min="${d.lo}" max="${d.hi}" step="${d.step}" value="${sf.a}">`)}
    ${d.b ? row(`${d.b.param} : <b id="fxbv">${d.b.fmt(sf.b ?? d.b.def)}</b>`, `<input id="fxb" type="range" min="${d.b.lo}" max="${d.b.hi}" step="${d.b.step}" value="${sf.b ?? d.b.def}">`) : ""}
    ${fxs.length > 1 ? row("Ordre", `<span class="edrow"><button class="btn s" id="fxdn" title="Appliqué plus tôt : les autres effets passent par-dessus"${i <= 0 ? " disabled" : ""}>↓ Dessous</button><button class="btn s" id="fxup" title="Appliqué plus tard : passe par-dessus les autres effets"${i >= fxs.length - 1 ? " disabled" : ""}>↑ Dessus</button></span>`) : ""}
    <div class="edrow"><button class="btn s" id="fxdup">Dupliquer</button><button class="btn s" id="fxdel">Supprimer</button></div></div>`; })()
    : `<p class="hint">Clique un effet de la piste « Effets » pour régler sa durée et son intensité.</p>`;
  pn.innerHTML = `${insp}<div class="grp"><div class="lbl">Rendu couleur</div>
    ${row("Toute la vidéo", `<select id="lookb" title="Appliqué à l'image du jeu, pas aux textes ni aux icônes">${opts(LOOKS, look)}</select>`)}</div>
    <div class="grp"><div class="lbl">Bibliothèque de presets</div>
    <p class="hint">Clique un preset pour l'appliquer à la tête de lecture, ou glisse-le sur la timeline.</p>
    ${PRESET_GROUPS.map(([gid, gname, list]) => `<div class="plbl">${gname}</div><div class="pgrid">${list.map(p => `<button class="pcard" data-p="${p.id}" title="${esc(p.sub)}"><i>${p.ico}</i><b>${esc(p.name)}</b><small>${esc(p.sub)}</small></button>`).join("")}</div>${gid === "time" ? `
      <div class="popt">${row(`Zone autour de la tête de lecture : <b id="pwv">${pWin.toFixed(1)} s</b>`, `<input id="pw" type="range" min="0.6" max="8" step="0.2" value="${pWin}">`)}
      <label class="chk"><input id="pwh" type="checkbox"${pWhole ? " checked" : ""}><span>Appliquer à toute la séquence</span></label></div>` : ""}${gid === "cam" ? `<div class="edrow"><button class="btn s" id="pkill">Zoom punch sur tous mes kills</button></div>` : ""}`).join("")}</div>`;
  pn.querySelectorAll<HTMLElement>(".pcard").forEach(dragPreset);
  const lk = pn.querySelector<HTMLSelectElement>("#lookb")!; lk.onchange = () => { look = lookOf(lk.value); dirty = true; };
  const pw = pn.querySelector<HTMLInputElement>("#pw"); if (pw) pw.oninput = () => { pWin = Number(pw.value); $("#pwv").textContent = `${pWin.toFixed(1)} s`; };
  const ph = pn.querySelector<HTMLInputElement>("#pwh"); if (ph) ph.onchange = () => { pWhole = ph.checked; };
  const pk = pn.querySelector<HTMLElement>("#pkill"); if (pk) pk.onclick = punchKills;
  if (sf) {
    const touch = () => { saveFx(); drawMaster(); dirty = true; };
    const fs = pn.querySelector<HTMLInputElement>("#fxs")!, fe = pn.querySelector<HTMLInputElement>("#fxe")!, fa = pn.querySelector<HTMLInputElement>("#fxa")!;
    fs.onchange = () => { if (Number.isFinite(fs.valueAsNumber)) { sf.s = clamp(fs.valueAsNumber, 0, sf.e - 0.1); touch(); renderPanel(); } };
    fe.onchange = () => { if (Number.isFinite(fe.valueAsNumber)) { sf.e = Math.max(sf.s + 0.1, fe.valueAsNumber); touch(); renderPanel(); } };
    fa.oninput = () => { sf.a = Number(fa.value); $("#fxav").textContent = FXD[sf.kind].fmt(sf.a); touch(); };
    const fb = pn.querySelector<HTMLInputElement>("#fxb"); if (fb) fb.oninput = () => { sf.b = Number(fb.value); $("#fxbv").textContent = FXD[sf.kind].b!.fmt(sf.b); touch(); };
    const swap = (j: number) => { if (!fxs[j]) return; [fxs[i], fxs[j]] = [fxs[j], fxs[i]]; selItem = { k: "fx", i: j }; touch(); renderPanel(); };
    const dn = pn.querySelector<HTMLElement>("#fxdn"), up = pn.querySelector<HTMLElement>("#fxup"); if (dn) dn.onclick = () => swap(i - 1); if (up) up.onclick = () => swap(i + 1);
    pn.querySelector<HTMLElement>("#fxdup")!.onclick = () => { const len = sf.e - sf.s; fxs.push({ ...sf, s: sf.e, e: sf.e + len }); selItem = { k: "fx", i: fxs.length - 1 }; touch(); renderPanel(); };
    pn.querySelector<HTMLElement>("#fxdel")!.onclick = () => { fxs.splice(i, 1); selItem = null; touch(); renderPanel(); };
  }
}

/** Glisser un preset d'effet : gere a la souris, car l'application Windows bloque le glisser-deposer HTML (reserve aux fichiers). */
let fxDrop: ((x: number, y: number, id: string | null) => void) | null = null;
function dragPreset(b: HTMLElement) {
  let dragged = false;
  b.onclick = () => { if (!dragged) applyFxPreset(b.dataset.p!); };
  b.onpointerdown = e => {
    if (e.button !== 0) return;
    let ghost: HTMLElement | null = null;
    const move = (ev: PointerEvent) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 6) return;
        ghost = b.cloneNode(true) as HTMLElement; ghost.classList.add("pghost"); document.body.appendChild(ghost);
      }
      ghost.style.left = `${ev.clientX + 12}px`; ghost.style.top = `${ev.clientY + 12}px`;
      fxDrop?.(ev.clientX, ev.clientY, null);
    };
    const up = (ev: PointerEvent) => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
      if (!ghost) return;   // simple clic : applique a la tete de lecture
      ghost.remove(); dragged = true; window.setTimeout(() => { dragged = false; }, 0);
      if (ev.type === "pointerup") fxDrop?.(ev.clientX, ev.clientY, b.dataset.p!);
      showSnap(null);
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
  };
}

/* ================= selection multiple + menu contextuel (clic droit) ================= */
/** Selection multiple de clips et d'elements (cles « seg:3 », « fx:1 »...) ; l'element principal reste `sel` / `selItem`. */
let msel = new Set<string>();
interface Tg { k: string; i: number }
/** Tableau d'elements d'un type (cle -> tableau), pour les operations communes. */
function itemsOf(k: string): { off?: boolean; op?: number }[] {
  return (k === "seg" ? segs : k === "txt" ? txts : k === "stk" ? stks : k === "cap" ? caps : k === "ovl" ? ovls : k === "aud" ? auds : k === "fx" ? fxs : []) as { off?: boolean; op?: number }[];
}
/** Cibles des actions : la selection multiple, sinon l'element principal (choisi sur le moniteur ou dans un panneau). Pistes verrouillees et index invalides ecartes. */
function selTargets(): Tg[] {
  const out: Tg[] = [], ok = (k: string, i: number) => Number.isInteger(i) && i >= 0 && i < itemsOf(k).length && !isLocked(k);
  for (const key of selItem && !msel.has(`${selItem.k}:${selItem.i}`) ? [] : msel) { const [k, n] = key.split(":"); if (ok(k, Number(n))) out.push({ k, i: Number(n) }); }
  if (!out.length) { if (selItem && ok(selItem.k, selItem.i)) out.push({ k: selItem.k, i: selItem.i }); else if (!selItem && ok("seg", sel)) out.push({ k: "seg", i: sel }); }
  return out;
}
/** Active / desactive : si au moins un element est actif on les desactive tous, sinon on les active. Un clip desactive garde sa duree. */
function toggleOff(t: Tg[]) {
  if (!t.length) return;
  const off = t.some(x => !itemsOf(x.k)[x.i].off);
  for (const x of t) itemsOf(x.k)[x.i].off = off || undefined;
  if (t.some(x => x.k === "fx")) saveFx();
  drawMaster(); dirty = true; ctx.toast(off ? "Désactivé" : "Activé");
}
function dupItem(k: string, i: number) {
  const [s0, e0] = seItem(k as Kind, i), len = e0 - s0;
  if (k === "txt") txts.push({ ...structuredClone(txts[i]), s: e0, e: e0 + len });
  else if (k === "stk") stks.push({ ...structuredClone(stks[i]), s: e0, e: e0 + len });
  else if (k === "cap") caps.push({ ...structuredClone(caps[i]), s: e0, e: e0 + len });
  else if (k === "fx") { fxs.push({ ...structuredClone(fxs[i]), s: e0, e: e0 + len }); saveFx(); }
  else if (k === "ovl") ovls.push({ ...ovls[i], at: e0, el: mkVideo(ovls[i].path) });
  else if (k === "aud") auds.push({ ...auds[i], at: e0, el: mkAudio(auds[i].path) });
  else return;
  selItem = { k: k as Kind, i: itemsOf(k).length - 1 };
}
/** Duplique : une sequence est copiee juste apres elle-meme (verifie la duree max et les 30 sequences), un element est copie a la suite. */
function dupTargets(t = selTargets()) {
  if (!t.length) return;
  const si = t.filter(x => x.k === "seg").map(x => x.i).sort((a, b) => b - a);
  if (si.length) {
    const old = segs.slice();
    for (const i of si) segs.splice(i + 1, 0, { ...segs[i], tr: "cut", trd: 0.4 });
    lay();
    if (total > MAXT || segs.length > 30) { segs = old; lay(); return ctx.toast(total > MAXT ? `Le montage dépasserait ${MAXT} s` : "Trop de séquences (30 maximum)"); }
    sel = si[si.length - 1] + 1; selItem = null; msel = new Set([`seg:${sel}`]); update();
  }
  for (const x of t.filter(x => x.k !== "seg")) dupItem(x.k, x.i);
  drawMaster(); renderPanel(); dirty = true; ctx.toast("Dupliqué");
}
/** Decale (ripple) les elements des types `kinds` situes apres chaque intervalle supprime. Complexite O(n x m) (n elements, m intervalles). */
function shiftAfter(cuts: [number, number][], kinds: Kind[]) {
  for (const k of kinds) for (let i = 0; i < itemsOf(k).length; i++) {
    const s0 = seItem(k, i)[0]; let sh = 0;
    for (const [a, b] of cuts) if (b <= s0 + 1e-6) sh += b - a;
    if (sh > 0) moveTo(k, i, s0 - sh);
  }
}
/** Supprime la selection. `ripple` : les elements de la meme piste qui suivent se decalent ; pour une sequence, TOUTES les pistes (hors actions,
 *  deja liees au temps de la source) se decalent. Les sequences se suivent toujours : leur suppression referme le vide dans tous les cas. */
function deleteTargets(ripple: boolean, msg = ripple ? "Supprimé (éléments suivants décalés)" : "Supprimé") {
  const t = selTargets(); if (!t.length) return;
  const si = t.filter(x => x.k === "seg").map(x => x.i).sort((a, b) => b - a), gen = t.filter(x => x.k !== "seg");
  if (si.length && si.length >= segs.length) return ctx.toast("Il doit rester au moins une séquence.");
  const cuts = new Map<string, [number, number][]>(), segCuts: [number, number][] = [];
  for (const x of gen) { const [a, b] = seItem(x.k as Kind, x.i), tr = KIND_TRK[x.k]; if (!cuts.has(tr)) cuts.set(tr, []); cuts.get(tr)!.push([a, b]); }
  for (const i of si) segCuts.push([starts[i], starts[i] + lens[i]]);
  for (const k of ["txt", "stk", "cap", "ovl", "aud", "fx"]) {
    const idx = gen.filter(x => x.k === k).map(x => x.i).sort((a, b) => b - a);
    for (const i of idx) { if (k === "ovl") ovls[i].el.pause(); if (k === "aud") auds[i].el.pause(); itemsOf(k).splice(i, 1); }
  }
  if (gen.some(x => x.k === "fx")) saveFx();
  for (const i of si) segs.splice(i, 1);
  lay();
  if (ripple) {
    for (const [tr, c] of cuts) shiftAfter(c, tr === "txt" ? ["txt", "stk"] : [tr as Kind]);
    if (segCuts.length) shiftAfter(segCuts, ["txt", "stk", "cap", "ovl", "aud", "fx"]);
  }
  selItem = null; msel = new Set(); sel = clamp(sel, 0, segs.length - 1); update(); seekOut(Math.min(cursor, total)); drawMaster(); renderPanel(); dirty = true;
  if (msg) ctx.toast(msg);
}
/* ----- operations de la timeline : les calculs sont dans edit.ts (testes), ici on les applique a toutes les pistes deverrouillees ----- */
const ITEMS: Kind[] = ["txt", "stk", "cap", "ovl", "aud", "fx"];
type AnyItem = { s: number; e: number; at: number; len: number; src_in: number; fi: number; fo: number; path: string; tag?: string; op?: number; el: HTMLMediaElement };
const under = (x: Tg) => { const [a, b] = x.k === "seg" ? [starts[x.i], starts[x.i] + lens[x.i]] : seItem(x.k as Kind, x.i); return cursor > a + 0.05 && cursor < b - 0.05; };
const LOCKED = "La piste Vidéo est verrouillée", FULL = "Trop de séquences (30 maximum)";
const mkEl = (k: Kind, path: string) => (k === "ovl" ? mkVideo(path) : mkAudio(path));
/** Deplace un element sans changer sa duree. */
function moveTo(k: Kind, i: number, s: number) {
  const it = itemsOf(k)[i] as unknown as AnyItem; s = Math.max(0, s);
  if (k === "aud" || k === "ovl") it.at = s; else { it.e = s + it.e - it.s; it.s = s; }
}
/** Apres une operation sur tout le montage : selection videe, tete placee en T. */
function endEdit(T: number) {
  selItem = null; msel = new Set(); actSel = new Set(); saveFx(); lay(); sel = segAt(clamp(T, 0, total)); update(); seekOut(T); renderPanel(); dirty = true;
}
/** Coupe a la tete de lecture. `all` : tout ce qui est deverrouille sous la tete de lecture, sinon la selection. Chaque element est coupe une fois. */
function cutTargets(all: boolean) {
  stopRev();
  const t: Tg[] = (all ? [...ITEMS.filter(k => !isLocked(k)).flatMap(k => itemsOf(k).map((_, i) => ({ k, i }))), ...(isLocked("seg") ? [] : [{ k: "seg", i: segAt(cursor) }])] : selTargets()).filter(x => x.k === "seg" || under(x));
  let n = 0;
  for (const x of t.filter(x => x.k !== "seg").sort((a, b) => b.i - a.i)) if (splitItem(x.k as Kind, x.i)) n++;
  if (t.some(x => x.k === "seg" && x.i === segAt(cursor)) && splitVideo()) n++;
  if (!n) ctx.toast(segs.length >= 30 ? FULL : "Rien à couper ici : place la tête de lecture à l'intérieur d'un élément, pas trop près de ses bords");
  selItem = null; msel = new Set(); drawMaster(); renderPanel(); dirty = true;
}
/** Raccourci « couper » : la selection si elle est sous la tete de lecture, sinon la sequence et tous les elements. */
function cutHere() { cutTargets(!((msel.size || selItem) && selTargets().some(under))); }

/* presse-papiers interne : garde quand on ouvre un autre montage (pas celui du systeme) */
let clipb: { video: string; segs: { seg: Seg; st: number }[]; items: { k: Kind; s: number; it: object }[] } | null = null;
const itemData = (k: Kind, i: number): object => { const { el: _e, tag: _t, ...m } = itemsOf(k)[i] as unknown as AnyItem; return structuredClone(m); };   // sans l'etiquette « preset » : une copie est un element a toi
/** Ajoute un element copie, a l'instant `s` ; renvoie son index. */
function placeCopy(k: Kind, data: object, s: number): number {
  const it = structuredClone(data) as AnyItem; if (k === "aud" || k === "ovl") it.el = mkEl(k, it.path);
  const arr = itemsOf(k) as unknown as AnyItem[]; arr.push(it); moveTo(k, arr.length - 1, s); return arr.length - 1;
}
const cloneItem = (k: Kind, i: number) => placeCopy(k, itemData(k, i), seItem(k, i)[0]);
function copySel(menu = false): boolean {
  if (!menu && String(getSelection() ?? "")) return false;   // texte selectionne dans la page : c'est lui que la touche copie
  if (actSel.size && !msel.size && !selItem) return false;
  const t = selTargets(), si = t.filter(x => x.k === "seg").map(x => x.i).sort((a, b) => a - b); if (!t.length) return false;
  clipb = { video: g.video, segs: structuredClone(pickSegs(segs, si)), items: t.filter(x => x.k !== "seg").map(x => ({ k: x.k as Kind, s: seItem(x.k as Kind, x.i)[0], it: itemData(x.k as Kind, x.i) })) };
  ctx.toast(t.length > 1 ? `${t.length} éléments copiés` : "Copié"); return true;
}
function cutClip(): boolean {
  if (!copySel()) return false;
  deleteTargets(false, "Coupé : colle-le où tu veux"); return true;
}
/** Insere des sequences en T et decale les elements qui suivent. Null (avec message) si c'est impossible. */
function insertVideo(news: Seg[], T: number): Inserted<Seg> | null {
  const r = insertSegs(segs, T, structuredClone(news), 3 / 60);
  if (!r) { ctx.toast("Impossible d'insérer ici : trop près d'un bord"); return null; }
  if (r.segs.length > 30 || total + r.by > MAXT + 1e-6) { ctx.toast(r.segs.length > 30 ? FULL : `Le montage dépasserait ${MAXT} s`); return null; }
  for (const k of ITEMS) if (!isLocked(k)) itemsOf(k).forEach((_, i) => { const s = seItem(k, i)[0]; if (s >= r.from - 1e-3) moveTo(k, i, s + r.by); });
  segs = r.segs; lay(); return r;
}
/** Colle a la tete de lecture : les sequences s'inserent (le reste suit), les autres elements se posent avec leurs ecarts. */
function pasteClip(): boolean {
  const c = clipb; if (!c) return false; stopRev();
  const items = c.items.filter(x => !isLocked(x.k)), notes = items.length < c.items.length ? ["piste verrouillée ignorée"] : []; let put: Inserted<Seg> | null = null;
  if (c.segs.length) {
    if (c.video !== g.video) notes.push("une séquence d'une autre vidéo ne peut pas être collée ici");
    else if (isLocked("seg")) notes.push("piste Vidéo verrouillée");
    else if (!(put = insertVideo(c.segs.map(x => x.seg), cursor))) return true;
  }
  if (!put && !items.length) { ctx.toast(`Rien collé : ${notes.join(" ; ")}`); return true; }
  const T = cursor, first = put?.first ?? 0, news = put ? c.segs.map((_, j) => first + j) : [], at = items.length ? pasteTimes(items.map(x => x.s), T, put ? c.segs.map(x => x.st) : [], news.map(i => starts[i])) : [];
  const keys = items.map((x, j) => ({ k: x.k, i: placeCopy(x.k, x.it, at[j]) }));
  actSel = new Set(); selItem = put || !keys.length ? null : { ...keys[0] }; msel = new Set([...news.map(i => `seg:${i}`), ...keys.map(x => `${x.k}:${x.i}`)]);
  if (put) sel = first; saveFx(); update(); seekOut(T); renderPanel(); dirty = true;
  ctx.toast(`Collé${notes.length ? ` — ${notes.join(" ; ")}` : ""}`); return true;
}
/** Alt+glisser une sequence : la copie s'insere au bord de sequence le plus proche du depot. */
function dropCopy(i: number, T: number) {
  const many = selTargets().filter(x => x.k === "seg").map(x => x.i).sort((a, b) => a - b), idx = many.includes(i) ? many : [i];
  const r = insertVideo(pickSegs(segs, idx).map(x => x.seg), nearestEdge(segs, T)); if (!r) return;
  selItem = null; sel = r.first; msel = new Set(idx.map((_, j) => `seg:${r.first + j}`)); update(); seekOut(starts[sel]); renderPanel(); ctx.toast("Dupliqué");
}

/** Retire [a ; b] des pistes deverrouillees (hors video). `close` : la suite avance d'autant. */
function carveTracks(a: number, b: number, close: boolean) {
  for (const k of ITEMS) {
    if (isLocked(k)) continue;
    const media = k === "aud" || k === "ovl", arr = itemsOf(k) as unknown as AnyItem[], out: AnyItem[] = [];
    arr.forEach((it, i) => {
      const [s, e] = seItem(k, i), ps = carve(s, e, a, b, close, media); if (media && !ps.length) it.el.pause();
      ps.forEach((p, j) => out.push(!media ? { ...it, s: p.s, e: p.e } : { ...it, at: p.s, len: p.e - p.s, src_in: it.src_in + p.cut, el: j ? mkEl(k, it.path) : it.el,
        ...(k === "aud" ? { fi: p.cut > 0 ? 0 : it.fi, fo: p.cut + p.e - p.s < e - s - 1e-6 ? 0 : it.fo } : {}) }));   // comme une coupe : pas de fondu au milieu
    });
    arr.splice(0, arr.length, ...out);
  }
}
/* ----- zone In / Out (temps de sortie) ----- */
let zone: Zone | null = null;
const headT = () => (cursor >= total - 0.02 ? total : cursor);   // la tete s'arrete juste avant la fin : « ici » veut dire la fin
function markZone(edge: "a" | "b") { zone = setZone(zone, edge, edge === "a" ? cursor : headT(), total); drawMaster(); }
function zoneFromSel() {
  const r: [number, number][] = actSel.size ? kbActions(false).filter(a => actSel.has(a.id)).map(a => [a.T, a.T + a.len]) : selTargets().map(x => (x.k === "seg" ? [starts[x.i], starts[x.i] + lens[x.i]] : seItem(x.k as Kind, x.i)));
  const z = r.length ? clampZone({ a: Math.min(...r.map(x => x[0])), b: Math.max(...r.map(x => x[1])) }, total) : null;
  if (!z) return ctx.toast("Sélectionne d'abord un élément"); zone = z; drawMaster();
}
function clearZone() { zone = null; drawMaster(); }
const noZone = () => ctx.toast(`Aucune zone : pose son début (${key1("z.in")}) et sa fin (${key1("z.out")})`);
function goZone(edge: "a" | "b") { const z = clampZone(zone, total); if (!z) return noZone(); seekOut(z[edge]); }
/** Vide la zone (`close` faux : la place reste, image noire) ou l'extrait en refermant. */
function cutZone(close: boolean) {
  const z = clampZone(zone, total), vid = !isLocked("seg"); if (!z) return noZone();
  if (close && !vid) return ctx.toast(`${LOCKED} : déverrouille-la pour extraire la zone`);
  let { a, b } = z; stopRev();
  if (vid) {
    const r = removeRange(segs, a, b, close);
    if ("err" in r) return ctx.toast(r.err === "all" ? "La zone couvre tout le montage : il ne resterait rien" : "Zone trop courte ou trop près d'un bord de séquence");
    if (r.segs.length > 30) return ctx.toast(FULL);
    if (!close && !trk.act.lock) { for (const x of kbActions(false)) if (x.T >= a - 1e-6 && x.T < b) (actEd[x.id] ??= {}).del = true; saveActEd(); }   // restaurables dans l'onglet Actions
    segs = r.segs; if (close) ({ a, b } = r);
  }
  carveTracks(a, b, close); zone = null; endEdit(close ? a : cursor); ctx.toast(close ? "Zone extraite, le reste a avancé" : "Zone vidée");
}
const zoneItems = () => (!clampZone(zone, total) ? [] : [{ sep: true, label: "" },
  { label: "Vider la zone (la place reste)", hint: key1("z.lift"), run: () => cutZone(false) }, { label: "Extraire la zone et refermer", hint: key1("z.ext"), disabled: isLocked("seg"), run: () => cutZone(true) },
  { label: "Effacer la zone", hint: key1("z.clr"), run: clearZone }]);
/** Ripple jusqu'a la tete de lecture : l'element selectionne sous la tete (sa piste suit), sinon la sequence (toutes les pistes suivent). */
function rippleTrim(head: boolean) {
  const none = () => ctx.toast("Rien à rogner ici : il ne resterait presque rien, ou la tête est déjà au bord"), T = cursor; stopRev();
  const t = msel.size || selItem ? selTargets().filter(x => x.k !== "seg").filter(under) : [], x = t.find(y => selItem?.k === y.k && selItem.i === y.i) ?? t[0];
  if (x) {
    const k = x.k as Kind, [s, e] = seItem(k, x.i), d = head ? T - s : e - T, it = itemsOf(k)[x.i] as unknown as AnyItem; if (e - s - d < 0.1) return none();
    for (const o of ITEMS) if (KIND_TRK[o] === KIND_TRK[k]) itemsOf(o).forEach((_, i) => { const s1 = seItem(o, i)[0]; if (!(o === k && i === x.i) && s1 >= e - 1e-3) moveTo(o, i, s1 - d); });
    if (k === "aud" || k === "ovl") { it.len -= d; if (head) it.src_in += d; if (k === "aud") { if (head) it.fi = 0; else it.fo = 0; } } else it.e -= d;
    saveFx(); if (head) seekOut(s); drawMaster(); renderPanel(); dirty = true; return;
  }
  if (isLocked("seg")) return ctx.toast(LOCKED);
  const r = head ? trimHead(segs, T) : trimTail(segs, T); if (!r) return none();
  segs = r.segs; carveTracks(r.a, r.b, true); endEdit(r.a);
}
/** Decale la selection de `n` images (1/60 s). Une sequence reste en place (la video se suit sans trou) : c'est son contenu qui glisse. */
function nudgeSel(n: number) {
  const d = n / 60, t = selTargets(), items = t.filter(x => x.k !== "seg"), acts = trk.act.lock ? [] : kbActions(false).filter(a => actSel.has(a.id));
  if (items.length || acts.length) {
    const by = nudgeBy([...items.map(x => seItem(x.k as Kind, x.i)[0]), ...acts.map(a => a.T)], d); if (!by) return;
    for (const x of items) moveTo(x.k as Kind, x.i, seItem(x.k as Kind, x.i)[0] + by);
    for (const a of acts) { const ed = (actEd[a.id] ??= {}); ed.ds = (ed.ds ?? 0) + by; }
    if (acts.length) saveActEd(); saveFx(); kbCache = null; drawMaster(); renderPanel(); dirty = true; return;
  }
  if (actSel.size) return ctx.toast("La piste Actions est verrouillée");
  if (!t.length) return ctx.toast(LOCKED);
  const list = t.map(x => segs[x.i]), by = slipBy(list, d, dur()); if (!by) return;
  for (const x of list) { x.s += by; x.e += by; }
  if (!localStorage.getItem("vslip")) { localStorage.setItem("vslip", "1"); ctx.toast("La séquence reste en place : c'est son contenu qui glisse, image par image"); }
  update(); seekOut(cursor); renderPanel();
}
/** Taille ou opacite de la selection (texte, sticker, incrustation), avec la valeur affichee sans remplir l'historique d'activite. */
function styleSel(what: "size" | "op", dir: 1 | -1) {
  const t = selTargets().filter(x => x.k in SIZES), say = (m: string) => void notify(m, { log: false, level: "info", ms: 1600 });
  if (!t.length) return say("Sélectionne un texte, un sticker ou une incrustation");
  for (const x of t) {
    const it = itemsOf(x.k)[x.i] as { op?: number; size: number; w: number };
    if (what === "op") { const o = opVal(opOf(it) + dir * 0.05); if (o === undefined) delete it.op; else it.op = o; }
    else if (x.k === "ovl") it.w = stepSize("ovl", it.w, dir); else it.size = stepSize(x.k as Sized, it.size, dir);
  }
  const m = t.find(x => selItem?.k === x.k && selItem.i === x.i) ?? t[0], o = itemsOf(m.k)[m.i] as { op?: number; size: number; w: number };
  say(what === "op" ? `Opacité ${Math.round(opOf(o) * 100)} %` : `Taille ${m.k === "ovl" ? `${Math.round(o.w * 100)} %` : Math.round(o.size)}`);
  drawMaster(); if (tab === "text" || tab === "media") renderPanel(); dirty = true;
}
function selectActs() { actSel = new Set(kbActions(false).map(a => a.id)); drawMaster(); renderPanel(); dirty = true; }
function selectAll() {
  if (tab === "kb" || actSel.size) return selectActs();
  msel = new Set(["seg", ...ITEMS].filter(k => !isLocked(k)).flatMap(k => itemsOf(k).map((_, i) => `${k}:${i}`))); selItem = null; drawMaster(); renderPanel(); dirty = true;
}
/** Par etapes, comme Echap : recadrage, calque du moniteur, puis selection. */
function deselect() {
  if (layout === "blur" && (cropMode || selectedLayer)) { if (cropMode) cropMode = false; else selectedLayer = null; refreshLayerUi(); }
  else if (selItem || msel.size || actSel.size) { selItem = null; msel = new Set(); actSel = new Set(); drawMaster(); renderPanel(); dirty = true; }
}
/** Menu du clic droit : sur un clip ou element (selon la selection), sur une action, ou sur le vide d'une piste. */
/** Ajoute / modifie / supprime la transition d'entree de la sequence i (la duree reelle est bornee par clampTrd). */
function setTrans(i: number, tr: string, trd?: number) {
  if (i <= 0 || i >= segs.length) return;
  const g = segs[i], was = g.tr; g.tr = tr;
  if (tr !== "cut") g.trd = clamp(trd ?? (was === "cut" ? 0.5 : g.trd), 0.05, TR_MAX);
  lay(); update(); seekOut(Math.max(0, starts[i] - 0.3)); renderPanel(); dirty = true;
  if (tr !== "cut" && clampTrd(g.trd, starts[i - 1] + lens[i - 1], lens[i]) < g.trd - 0.001) ctx.toast(`Durée limitée à ${(effTr(i)).toFixed(2)} s (séquences voisines trop courtes)`);
}
function trItems(i: number): { label: string; hint?: string; danger?: boolean; disabled?: boolean; sep?: boolean; run?: () => void }[] {
  const g = segs[i], has = g.tr !== "cut", lk = isLocked("seg");
  return [
    ...TR_ESSENTIAL.map(([id, name]) => ({ label: (g.tr === id ? "✓ " : "") + name, disabled: lk, run: () => setTrans(i, id) })),
    { label: "Durée +0,1 s", disabled: lk || !has, run: () => setTrans(i, g.tr, g.trd + 0.1) },
    { label: "Durée −0,1 s", disabled: lk || !has, run: () => setTrans(i, g.tr, g.trd - 0.1) },
    { label: "Supprimer la transition", danger: true, disabled: lk || !has, run: () => setTrans(i, "cut") },
  ];
}
/** Fait defiler la timeline pour que l'instant T soit au centre de la fenetre visible. */
function centerView(T: number) {
  const mt = $("#mt"), mtr = document.querySelector<HTMLElement>("#mtr"); if (!mtr) return;
  mt.scrollLeft = Math.max(0, (T / Math.max(total, 1)) * mtr.offsetWidth + TH_W - mt.clientWidth / 2); drawMaster(); dirty = true;
}
/** Decoupe la sequence 3 s avant et apres l'action (fin d'abord : les index restent valides), puis selectionne la partie centrale. */
function clipAround(T: number, len: number) {
  const a = Math.max(0, T - 3), b = Math.min(total, T + len + 3);
  for (const t of [b, a]) { if (t <= 0.3 || t >= total - 0.3) continue; seekOut(t); sel = ci; splitSeg(); }
  seekOut(T + 0.01); sel = ci; selItem = null; msel = new Set([`seg:${sel}`]); update(); centerView(T); renderPanel();
}
/** Zoom dynamique / spotlight : ajout, bascule ou suppression sur la sequence i (annulable via l'historique). */
function setFocus(i: number, k: "zf" | "sp", on: boolean) {
  const g = segs[i]; if (!g) return;
  if (!on) delete g[k]; else if (k === "zf") g.zf = { z0: 1, z1: 1.6, fx: 0.5, fy: 0.5, ease: "io" }; else g.sp = { x: 0.5, y: 0.5, r: 0.3, dim: 0.6, feather: 0.4 };
  update(); renderPanel(); drawMaster(); dirty = true;
}
const focusItems = (i: number) => { const g = segs[i], lk = isLocked("seg"); return [
  { label: g.zf ? "Supprimer le zoom dynamique" : "Ajouter un zoom dynamique (1× → 1,6×)", danger: !!g.zf, disabled: lk, run: () => setFocus(i, "zf", !g.zf) },
  { label: g.sp ? "Supprimer le spotlight" : "Ajouter un spotlight", danger: !!g.sp, disabled: lk, run: () => setFocus(i, "sp", !g.sp) },
]; };
function timelineMenu(e: MouseEvent, tAt: (x: number) => number) {
  const tg = e.target as HTMLElement, b = tg.closest<HTMLElement>(".blk"), row = tg.closest<HTMLElement>("[data-trk]")?.dataset.trk as TrkId | undefined, T = tAt(e.clientX);
  const tb = tg.closest<HTMLElement>(".trb");
  if (tb) { const i = +tb.dataset.i!; sel = i; selItem = null; msel = new Set([`seg:${i}`]); drawMaster(); return contextMenu(e, trItems(i)); }
  if (b && b.dataset.k === "act") {
    const id = b.dataset.id!; if (!actSel.has(id)) actSel = new Set(b.dataset.ids ? b.dataset.ids.split("|") : [id]); selItem = null; msel = new Set(); drawMaster(); dirty = true;
    const n = actSel.size, A0 = kbActions(false).find(a => a.id === id);
    return contextMenu(e, [
      { label: "Centrer la timeline sur cette action", disabled: !A0, run: () => { if (A0) { seekOut(A0.T); centerView(A0.T); } } },
      ...(A0?.ghost ? [{ label: "Compter comme un lancer", hint: "appui ignoré : " + (A0.why ?? "sans effet"), run: () => { for (const x of actSel) (actEd[x] ??= {}).force = true; actsCache = null; actsTouched(); } }] : []),
      ...(A0?.icons && A0.icons.length > 1 ? [{ sep: true, label: "" }, ...A0.icons.map((_, ph) => ({ label: `Sort ${A0.key} : ${phaseLabel(A0.key, ph)}${ph ? " (réactivation)" : " (lancement)"}${A0.ph === ph ? "  ✓" : ""}`,
        run: () => { for (const x of actSel) { const t0 = getActs().find(a => a.id === x); if (t0?.icons && t0.key === A0.key) (actEd[x] ??= {}).ph = ph; } actsTouched(); } }))] : []),
      { label: "Ajouter une auto-attaque ici", hint: key1("e.aa"), run: () => addAttack(T) },
      { label: "Découper ±3 s autour (clip)", disabled: !A0 || isLocked("seg"), run: () => { if (A0) clipAround(A0.T, A0.len); } },
      { sep: true, label: "" },
      { label: n > 1 ? `Supprimer ${n} actions` : "Supprimer l'action", hint: key1("e.del"), danger: true, run: deleteActs },
      { label: "Réinitialiser le timing", run: resetTiming },
      { sep: true, label: "" }, { label: "Tout sélectionner", hint: key1("e.all"), run: selectActs },
    ]);
  }
  if (b) {
    let k = b.dataset.k!; const i = +b.dataset.i!; if (k === "gam") k = "seg";
    const key = `${k}:${i}`;
    if (!msel.has(key)) { msel = new Set([key]); if (k === "seg") { sel = i; selItem = null; } else selItem = { k: k as Kind, i }; }
    actSel = new Set(); drawMaster(); dirty = true;
    const t = selTargets(), n = t.length, locked = isLocked(k);
    const allOff = t.length > 0 && t.every(x => itemsOf(x.k)[x.i].off), inside = t.some(x => { const [a, c] = x.k === "seg" ? [starts[x.i], starts[x.i] + lens[x.i]] : seItem(x.k as Kind, x.i); return T0() > a + 0.05 && T0() < c - 0.05; });
    function T0() { return cursor; }
    const segOnly = t.every(x => x.k === "seg");
    return contextMenu(e, [
      { label: "Copier", hint: key1("e.copy"), disabled: locked, run: () => void copySel(true) },
      { label: "Coller à la tête de lecture", hint: key1("e.paste"), disabled: !clipb, run: () => void pasteClip() },
      { sep: true, label: "" },
      { label: "Couper à la tête de lecture", hint: key1("e.cut"), disabled: locked || !inside, run: () => cutTargets(false) },
      { label: n > 1 ? `Dupliquer (${n})` : "Dupliquer", hint: key1("e.dup"), disabled: locked, run: () => dupTargets(t) },
      ...(segOnly && n === 1 ? [{ sep: true, label: "" }, ...focusItems(t[0].i)] : []),
      ...(segOnly && n === 1 && t[0].i > 0 ? [{ sep: true, label: "" }, ...trItems(t[0].i).map(x => x.sep ? x : { ...x, label: x.label === "Supprimer la transition" ? x.label : "Transition : " + x.label })] : []),
      { label: allOff ? "Activer" : "Désactiver", hint: key1("e.off"), disabled: locked, run: () => toggleOff(t) },
      { sep: true, label: "" },
      { label: n > 1 ? `Supprimer (${n})` : "Supprimer", hint: key1("e.del"), danger: true, disabled: locked, run: () => deleteTargets(false) },
      { label: segOnly ? "Supprimer et décaler les autres pistes" : "Supprimer et combler le vide (ripple)", hint: key1("e.rip"), danger: true, disabled: locked, run: () => deleteTargets(true) },
      ...zoneItems(),
      { sep: true, label: "" },
      { label: trk[KIND_TRK[k]].lock ? "Déverrouiller la piste" : "Verrouiller la piste", run: () => toggleTrk(KIND_TRK[k], "lock") },
    ]);
  }
  // vide : tete de lecture, coupe globale, piste
  const tr = row ? trk[row] : null;
  contextMenu(e, [
    { label: "Placer la tête de lecture ici", run: () => seekOut(T) },
    ...(row === "act" ? [{ label: "Ajouter une auto-attaque ici", hint: key1("e.aa"), run: () => addAttack(T) }] : []),
    { label: "Couper tout à la tête de lecture", hint: key1("e.cutall"), run: () => cutTargets(true) },
    { label: "Coller à la tête de lecture", hint: key1("e.paste"), disabled: !clipb, run: () => void pasteClip() },
    ...zoneItems(),
    { sep: true, label: "" },
    { label: snapOn ? "Couper l'aimant" : "Activer l'aimant", hint: key1("e.snap"), run: toggleSnap },
    { label: "Ajuster le zoom à la fenêtre", hint: key1("n.zf"), run: () => $("#tzfit").click() },
    ...(row && tr ? [{ sep: true, label: "" }, { label: tr.lock ? "Déverrouiller la piste" : "Verrouiller la piste", run: () => toggleTrk(row, "lock") }] : []),
  ]);
}
/* ================= historique Undo / Redo ================= */
/** Instantane du MONTAGE (metadonnees uniquement : sequences, elements, retouches d'actions). Les medias importes sont references par leur
 *  chemin ; leurs elements <video>/<audio> (donc leurs tampons) ne sont jamais conserves dans l'historique. */
interface HState { segs: Seg[]; txts: Txt[]; stks: Stk[]; caps: Cap[]; fxs: Fx[]; ovls: Omit<Ovl, "el">[]; auds: Omit<Aud, "el">[]; actEd: Record<string, ActEdit>; look: Look; loud: number; /** Zone In / Out (absente des anciens brouillons). */ zone?: Zone | null }
const HIST_MAX = 50;
let undoS: HState[] = [], redoS: HState[] = [], histCur: HState | null = null, histKey = "";
const histSnap = (): HState => ({
  segs: structuredClone(segs), txts: structuredClone(txts), stks: structuredClone(stks), caps: structuredClone(caps), fxs: structuredClone(fxs),
  ovls: ovls.map(o => { const { el: _e, ...m } = o; return m; }), auds: auds.map(a => { const { el: _e, ...m } = a; return m; }), actEd: structuredClone(actEd), look, loud, zone: clampZone(zone, total),
});
function histBtns() {
  const u = document.querySelector<HTMLButtonElement>("#undob"), r = document.querySelector<HTMLButtonElement>("#redob");
  if (u) u.disabled = !undoS.length; if (r) r.disabled = !redoS.length;
}
/** Etat de depart : appele une fois le montage charge. */
function histReset() { undoS = []; redoS = []; histCur = histSnap(); histKey = JSON.stringify(histCur); histBtns(); }
/** Appele apres chaque geste (relachement de la souris, touche, changement de champ, menu) : si le montage a change depuis le dernier point
 *  de controle, l'etat precedent est empile (50 maximum, le plus ancien est ecarte) et la pile Redo est videe. Cout O(taille du montage). */
/** Preparation d'un export groupe : le montage n'est pas « a l'ecran », rien n'est enregistre a sa place (brouillon, versions). */
let quiet = false;
const draft = () => { if (!quiet) queueDraft(g.video, projectJson); };
function checkpoint() {
  if (!histCur || !alive) return;
  const s2 = histSnap(), k = JSON.stringify(s2); if (k === histKey) return;
  undoS.push(histCur); if (undoS.length > HIST_MAX) undoS.shift();
  redoS = []; histCur = s2; histKey = k; histBtns();
  draft();
}
/** Montage serialisable (brouillon, versions) : meme perimetre que l'Undo. Null si l'editeur est ferme. */
function projectJson(): string | null { return alive ? JSON.stringify({ v: 1, video: g.video, state: histSnap() }) : null; }
/** Valide un montage lu sur disque : tableaux presents, sequences finies (1 a 30), types corrects. Retourne un HState sur ou null. */
function parseProject(json: string): HState | null {
  try {
    const st = JSON.parse(json)?.state, arr = (k: string) => (Array.isArray(st?.[k]) ? st[k] : null);
    const segsIn = arr("segs"); if (!segsIn || !segsIn.length || segsIn.length > 30) return null;
    if (!segsIn.every((x: Seg) => x && Number.isFinite(x.s) && Number.isFinite(x.e) && x.e > x.s && x.s >= 0 && Number.isFinite(x.speed) && x.speed > 0)) return null;
    return { segs: segsIn, txts: arr("txts") ?? [], stks: arr("stks") ?? [], caps: arr("caps") ?? [], fxs: arr("fxs") ?? [], ovls: arr("ovls") ?? [], auds: arr("auds") ?? [], actEd: st.actEd && typeof st.actEd === "object" ? st.actEd : {}, look: lookOf(st.look), loud: loudOf(st.loud), zone: clampZone(st.zone, Infinity) };
  } catch { return null; }
}
/** Applique un montage SANS perdre l'etat courant : celui-ci est empile dans l'Undo (Ctrl+Z revient en arriere). */
function applyProject(json: string): boolean {
  const st = parseProject(json); if (!st) return false;
  checkpoint(); if (histCur) { undoS.push(histCur); if (undoS.length > HIST_MAX) undoS.shift(); }
  redoS = []; histRestore(st); draft(); return true;
}
/* ----- versions : snapshots nommes / automatiques, apercu sans engagement, restauration avec sauvegarde de securite ----- */
let autoSnapT = 0, autoKey = "", prevBak: HState | null = null, restoreNext: string | null = null;
const KIND: Record<string, string> = { manual: "Nommée", auto: "Auto", safety: "Sécurité" };
async function snapNow(kind: "manual" | "auto" | "safety", name: string, json = projectJson()) {
  if (!json) return null; return invoke<{ id: string; name: string; kind: string; at: number }>("snap_save", { video: g.video, name, kind, json });
}
function cancelPreview() { if (prevBak) { const b = prevBak; prevBak = null; histRestore(b); } }
async function versionsDrawer() {
  document.querySelector(".vdrawer")?.remove();
  const d = document.createElement("aside"); d.className = "vdrawer"; d.setAttribute("role", "dialog"); d.setAttribute("aria-label", "Versions du montage");
  document.body.appendChild(d);
  const close = () => { cancelPreview(); d.remove(); };
  const render = async () => {
    let list: { id: string; name: string; kind: string; at: number }[] = [];
    try { list = await invoke("snap_list", { video: g.video }); } catch (e) { ctx.toast("Versions illisibles : " + String(e)); }
    d.innerHTML = `<div class="vh"><b>Versions</b><button class="ib" id="vx" aria-label="Fermer" title="Fermer (Échap)">✕</button></div>
      ${prevBak ? `<div class="vprev" role="status">Aperçu en cours — rien n'est encore remplacé.<br><button class="btn pri s" id="vok">Restaurer cette version</button> <button class="btn s" id="vno">Annuler l'aperçu</button></div>` : ""}
      <div class="vnew"><input id="vname" type="text" maxlength="60" placeholder="Nom de la version…" aria-label="Nom de la version"><button class="btn s" id="vadd">Enregistrer</button></div>
      <div class="vlist">${list.length ? list.map(m => `<div class="vrow" data-id="${esc(m.id)}"><div><b>${esc(m.name)}</b><small>${KIND[m.kind] ?? m.kind} · ${new Date(m.at).toLocaleString()}</small></div>
        <button class="btn s" data-a="prev">Aperçu</button><button class="btn s" data-a="del" title="Supprimer" aria-label="Supprimer">✕</button></div>`).join("") : `<p class="hint">Aucune version pour l'instant. Une version automatique est créée toutes les 5 minutes de montage.</p>`}</div>`;
    d.querySelector<HTMLElement>("#vx")!.onclick = close;
    d.querySelector<HTMLElement>("#vadd")!.onclick = async () => { const n = d.querySelector<HTMLInputElement>("#vname")!.value; try { await snapNow("manual", n || "Version " + new Date().toLocaleTimeString()); ctx.toast("Version enregistrée"); } catch (e) { ctx.toast("Échec : " + String(e)); } render(); };
    d.querySelector<HTMLElement>("#vno")?.addEventListener("click", () => { cancelPreview(); render(); });
    d.querySelector<HTMLElement>("#vok")?.addEventListener("click", async () => {
      const cur = histSnap(), bak = prevBak!, target = projectJson(); prevBak = null;
      try { await snapNow("safety", "Avant restauration", JSON.stringify({ v: 1, video: g.video, state: bak })); } catch (e) { ctx.toast("Sauvegarde de sécurité impossible : " + String(e)); prevBak = bak; return; }   // pas de retour en arriere sans filet
      undoS.push(bak); if (undoS.length > HIST_MAX) undoS.shift(); redoS = []; histCur = cur; histKey = JSON.stringify(cur); histBtns(); draft();
      ctx.toast("Version restaurée — état précédent gardé dans « Sécurité » et dans Ctrl+Z"); void target; render();
    });
    d.querySelectorAll<HTMLElement>(".vrow button").forEach(b => b.onclick = async () => {
      const id = b.closest<HTMLElement>(".vrow")!.dataset.id!;
      if (b.dataset.a === "del") { try { await invoke("snap_delete", { video: g.video, id }); } catch (e) { ctx.toast(String(e)); } return render(); }
      try {
        const json = await invoke<string>("snap_load", { video: g.video, id }), st = parseProject(json);
        if (!st) return ctx.toast("Version illisible ou incompatible");
        if (!prevBak) { checkpoint(); prevBak = histSnap(); }
        histRestore(st); render();
      } catch (e) { ctx.toast("Aperçu impossible : " + String(e)); }
    });
    d.querySelector<HTMLInputElement>("#vname")?.addEventListener("keydown", e => { if (e.key === "Enter") d.querySelector<HTMLElement>("#vadd")!.click(); });
  };
  d.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  await render(); d.querySelector<HTMLElement>("#vname")?.focus();
}
/** Remplace le montage par un instantane ; les elements media existants sont reutilises (par chemin), les autres sont recrees, les inutilises mis en pause. */
function histRestore(st: HState) {
  const pool = new Map<string, HTMLMediaElement[]>(), put = (key: string, el: HTMLMediaElement) => { const a = pool.get(key); if (a) a.push(el); else pool.set(key, [el]); };
  ovls.forEach(o => put("v:" + o.path, o.el)); auds.forEach(a => put("a:" + a.path, a.el));
  segs = structuredClone(st.segs); txts = structuredClone(st.txts); stks = structuredClone(st.stks); caps = structuredClone(st.caps); fxs = structuredClone(st.fxs); actEd = structuredClone(st.actEd); look = st.look; loud = st.loud; zone = st.zone ? { ...st.zone } : null;
  ovls = st.ovls.map(m => ({ ...structuredClone(m), el: (pool.get("v:" + m.path)?.pop() ?? mkVideo(m.path)) as HTMLVideoElement })) as Ovl[];
  auds = st.auds.map(m => ({ ...structuredClone(m), el: (pool.get("a:" + m.path)?.pop() ?? mkAudio(m.path)) as HTMLAudioElement })) as Aud[];
  for (const arr of pool.values()) arr.forEach(el => el.pause());
  sel = clamp(sel, 0, segs.length - 1); selItem = null; msel = new Set(); actSel = new Set(); kbCache = null; actsCache = null;   // actEd change la liste des actions
  lay(); saveFx(); saveActEd(); update(); seekOut(Math.min(cursor, total)); drawMaster(); renderPanel(); dirty = true;
  histCur = histSnap(); histKey = JSON.stringify(histCur); histBtns();
}
function undo() {
  checkpoint();
  const st = undoS.pop(); if (!st || !histCur) return ctx.toast("Rien à annuler");
  redoS.push(histCur); histRestore(st); draft(); ctx.toast("Annulé");   // sans quoi le brouillon garderait ce qui vient d'etre annule
}
function redo() {
  checkpoint();
  const st = redoS.pop(); if (!st || !histCur) return ctx.toast("Rien à rétablir");
  undoS.push(histCur); histRestore(st); draft(); ctx.toast("Rétabli");
}
/** Zoom de la timeline autour de la tete de lecture (ou du centre de la zone visible si elle est hors ecran). */
function zoomKey(f: number) {
  const mt = $("#mt"), T = Math.max(total, 1), r0 = $("#mtr").getBoundingClientRect(), mr = mt.getBoundingClientRect();
  let x0 = r0.left + (cursor / T) * r0.width;
  if (x0 < mr.left + TH_W || x0 > mr.right) x0 = (mr.left + TH_W + mr.right) / 2;
  const t0 = ((x0 - r0.left) / r0.width) * T;
  setTz(tz * f); const r1 = $("#mtr").getBoundingClientRect(); mt.scrollLeft += r1.left + (t0 / T) * r1.width - x0;
}
/* ================= format de sortie, moniteur, panneaux ================= */
function setAspect(a: string, init = false) {
  const [w, h] = ASP[a] ?? ASP["9:16"]; asp = ASP[a] ? a : "9:16"; OW = w; OH = h; W = w / 2; H = h / 2;
  localStorage.setItem("vasp", asp);
  if (init) return;
  for (const c of [cvEl, tc.canvas, fxc.canvas, fxg.canvas]) { c.width = W; c.height = H; }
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
/** « Ctrl+D · Échap » : bien des touches, et non une parenthese de texte (« 60 fps », « format vertical »). */
const isKeys = (t: string) => t.split(/ (?:·|ou) /).every(k => /^(?:(?:Ctrl|Maj|Alt)\+)*(?:\S|Espace|Suppr|Échap|Entrée|Home|End|F\d{1,2}|molette)$|^(?:Ctrl|Maj|Alt)$|^(?:Alt \+ molette|[⌥⇧⌘]+(?:\S|esc|Home|End|Espace))$/.test(k.trim()));
/** Infobulles : nom de l'action + raccourci, sans etre rognees par les panneaux. */
function bindTips() {
  const root = $("#ed"); tipEl = document.createElement("div"); tipEl.id = "tip"; tipEl.style.display = "none"; document.body.appendChild(tipEl);
  const hide = () => { if (tipEl) tipEl.style.display = "none"; };
  root.addEventListener("mouseover", e => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[title],[data-tip]");
    if (!el || !root.contains(el) || !tipEl) return hide();
    if (el.hasAttribute("title")) { el.dataset.tip = el.getAttribute("title") ?? ""; el.removeAttribute("title"); }
    const txt = el.dataset.tip; if (!txt) return hide();
    const m = /^(.*?)\s*\(([^()]{1,40})\)\s*$/.exec(txt);
    tipEl.innerHTML = m && isKeys(m[2]) ? `${esc(m[1])}<kbd>${esc(m[2])}</kbd>` : esc(txt);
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
    const k = prop.slice(2) as "lw" | "pw" | "bh"; setSize(k, parseFloat($("#edws").style.getPropertyValue(prop)) || 0);
  };
  // clavier : fleches = 16 px (Maj = 64 px), Entree/Origine = taille par defaut ; bornes identiques a la souris
  el.tabIndex = 0; el.setAttribute("role", "separator"); el.setAttribute("aria-orientation", axis === "x" ? "vertical" : "horizontal");
  el.onkeydown = e => {
    const step = (e.shiftKey ? 64 : 16), dec = axis === "x" ? "ArrowLeft" : "ArrowUp", inc = axis === "x" ? "ArrowRight" : "ArrowDown";
    if (e.key !== dec && e.key !== inc) return; e.preventDefault();
    const r = $(panel).getBoundingClientRect(), cur0 = axis === "x" ? r.width : r.height, nv = clamp(cur0 + sign * (e.key === inc ? step : -step), min, max());
    $("#edws").style.setProperty(prop, `${Math.round(nv)}px`); setSize(prop.slice(2) as "lw" | "pw" | "bh", nv);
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
/** Maj pendant un deplacement : seul l'axe dominant bouge depuis `c0` (centre au debut du geste). */
function axisLock(on: boolean, c0: [number, number], r: DOMRect, nx: number, ny: number, gx: boolean, gy: boolean): [number, number, boolean, boolean] {
  if (!on) return [nx, ny, gx, gy];
  return Math.abs(nx - c0[0]) * r.width >= Math.abs(ny - c0[1]) * r.height ? [nx, c0[1], gx, false] : [c0[0], ny, false, gy];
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
  const gz = $("#gz"); let mode = "", ox = 0, oy = 0, d0 = 1, v0 = 1, edge = "", key: LayerKey = "gameplay", st: Rect = rects.gameplay, sc: Box = boxes.A, p0: [number, number] = [0, 0], c0: [number, number] = [0, 0];
  const pos = (e: PointerEvent): [number, number, DOMRect] => { const r = $("#cvw").getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, r]; };
  gz.onpointerdown = e => {
    const tg = e.target as HTMLElement; if (!tg.closest(".gbox")) return;
    const t = gizTarget(); if (!t) return; const [px, py, r] = pos(e);
    gz.setPointerCapture(e.pointerId); e.preventDefault();
    if (tg.classList.contains("gh")) {
      edge = HANDLES.find(x => tg.classList.contains(x)) ?? "se";
      if (isLayerKind(t.kind)) { key = t.kind === "bg" ? "background" : "gameplay"; st = { ...rects[key] }; sc = { ...cropOf(key) }; p0 = [px, py]; mode = cropMode ? "lcrop" : "lsize"; return; }
      mode = "size"; d0 = Math.max(1, Math.hypot((px - t.cx) * r.width, (py - t.cy) * r.height)); v0 = gizSize(t.kind);
    } else if (!isLayerKind(t.kind)) { mode = "move"; ox = px - t.cx; oy = py - t.cy; c0 = [t.cx, t.cy]; }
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
      const [nx, ny, sx, sy] = axisLock(e.shiftKey && t.kind !== "kb", c0, r, ...snapXY(clamp(px - ox, 0.03, 0.97), clamp(py - oy, 0.03, 0.97))); showGuides(sx, sy);
      if (t.kind === "kb") { kb.x = nx; kb.y = ny; kbCache = null; }
      else if (!isLayerKind(t.kind)) { const it = t.kind === "ovl" ? ovls[selItem!.i] : t.kind === "stk" ? stks[selItem!.i] : txts[selItem!.i]; it.x = nx; it.y = ny; }
    }
    saveComposition(); dirty = true;
  };
  gz.onpointerup = gz.onpointercancel = () => { if ((mode === "size" || mode === "move") && (selItem || kbSel)) renderPanel(); if (mode) saveKb(); saveComposition(); mode = ""; showGuides(false, false); showGuidesAt([], []); };
}

/* ================= ouverture / fermeture ================= */
export function openEditor(game: EdGame, c: Ctx, at = 0, restore: string | null = null, auto: AutoMontage | null = null) {
  closeEditor(); session++; curExp = null; lastPlan = null; restoreNext = restore; resetMontageUi(); look = "none"; loud = 0;
  g = game; ctx = c; alive = true; SFPS = game.fps && game.fps > 0 ? game.fps : 60; layout = "blur"; active = "A"; tab = "seq"; tool = "sel"; tz = 1; rects = { gameplay: { x: 0, y: 0.2, w: 1, h: 0.6 }, background: { x: 0, y: 0, w: 1, h: 1 } }; bgCrop = { x: 0, y: 0, w: 1, h: 1 }; blurSigma = 5; cropMode = false; layerLock = { gameplay: true, background: true }; selectedLayer = "gameplay";
  peaks = []; manual = []; caps = []; txts = []; stks = []; auds = []; ovls = []; mainVol = 1; sel = 0; ci = 0; cursor = 0; selItem = null; exporting = false; dirty = true; fxs = []; wave = null; zone = null; loadActEd(); loadFx(); loadTrk(); void loadWave(); kbSel = false;
  try { lib = JSON.parse(localStorage.getItem("vlib") ?? "[]"); } catch { lib = []; }
  try { style = { ...DEF, ...JSON.parse(localStorage.getItem("vstyle") ?? "{}") }; } catch { style = { ...DEF }; }
  try { const sv = JSON.parse(localStorage.getItem("vkb") ?? "{}"); if ((sv.v ?? 1) < 2) { delete sv.gap; delete sv.dur; delete sv.hist; }   /* nouveau design : espacement, duree et nombre d'actions par defaut */
    if ((sv.v ?? 1) < 3) { delete sv.cast; delete sv.ghost; }   /* un sort = un lancer : un « Tous les appuis » reste d'un essai ne doit plus remettre chaque appui dans la frise et le montage */
    kb = { ...DEFKB, ...sv, cats: { ...DEFKB.cats, ...(sv.cats ?? {}) }, v: 3 }; } catch { kb = { ...DEFKB, cats: { ...DEFKB.cats } }; }
  kbSel = false; dragKb = false; kbCache = null; champSp = []; champCd = []; actsCache = null;
  scr = loadData(g.id) ?? emptyData(); scrErr = ""; scrStop = false; ownEvents = g.events ?? [];
  g = { ...g, events: ownEvents.length ? ownEvents : (scr.events.map(e => ({ ...e })) as EdGame["events"]) };
  void invoke<boolean>("kb_azerty").then(a => { if (a === azerty) return; azerty = a; if (alive) { actsCache = null; kbCache = null; drawMaster(); dirty = true; if (tab === "kb") renderPanel(); } }).catch(() => { /* hors de l'application */ });
  setAspect(localStorage.getItem("vasp") ?? "9:16", true); mz = localStorage.getItem("vmz") ?? "fit";
  const s0 = Math.max(0, g.duration ? Math.min(at, g.duration - 3) : at);
  segs = [{ s: s0, e: g.duration ? Math.min(g.duration, s0 + 30) : s0 + 30, speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }];
  lay();

  SW = 1920; SH = 1080; resetBoxes();
  loadComposition();
  // valeurs par defaut : l'editeur reste utilisable meme si la video ne se charge pas
  const host = $("#page"); host.classList.add("ed-mode");
  host.innerHTML = `
  <div class="ed" id="ed">${lookSvg()}
    <header class="edbar">
      <button class="back" id="eback" title="Retour : ferme l'éditeur">← Retour</button><b class="ttl">Éditeur vertical</b><small>${esc(g.title || g.champion || "Partie récupérée")}</small><span class="sp"></span>
      ${indicator("ed")}<button class="btn s" id="emont" title="Presets de montage : applique une recette en un clic" aria-haspopup="menu">⚡ Presets ▾</button><button class="btn s" id="ever" title="Versions du montage : points de sauvegarde, aperçu, restauration">Versions</button>
      <div class="prog" id="eprog" hidden><div id="ebar"></div><span id="epct">0 %</span><button class="btn s" id="ecan">Annuler</button></div>
      <button class="btn pri" id="eexp" title="${withKeys("p.exp", "Exporter le Short en MP4, 60 i/s")}">Exporter</button>
    </header>
    <div class="edws" id="edws">
      <div class="edtop">
        <section class="pnl" id="lp"><div class="ph">Projet <span class="mu" id="ptl"></span></div>
          <div class="tabs" id="tabs">${TABS.map(([k, l]) => `<button data-t="${k}" title="${l} — ${TABTIP[k]}" aria-label="${l}">${tabIcon(k)}<span class="tl">${l}</span></button>`).join("")}</div><div id="pn" class="pbody"></div></section>
        <div class="spl x" id="spl1" title="Glisse pour redimensionner"></div>
        <section class="pnl" id="sm"><div class="ph">Moniteur source <span class="mu">cadrage du jeu</span></div>
          <div class="srcbody"><div class="srcw" id="srcw"><video id="ev" preload="auto"></video><div id="boxes"></div></div></div></section>
        <div class="spl x" id="spl2" title="Glisse pour redimensionner"></div>
        <section class="pnl" id="pm"><div class="ph">Moniteur de programme <span class="mu" id="pmfmt"></span></div>
          <div class="pmview" id="pmview"><div class="cvw" id="cvw"><canvas id="cv" width="${W}" height="${H}"></canvas>
            <div id="safe"><i class="sz t">Barre du haut</i><i class="sz r">Boutons</i><i class="sz b">Légende · musique</i></div>
            <div id="gz"><i class="lout" data-n="Gameplay"></i><i class="lout" data-n="Arrière-plan flou"></i><div class="gbox"><span class="glab"></span><i class="gh nw"></i><i class="gh n"></i><i class="gh ne"></i><i class="gh e"></i><i class="gh se"></i><i class="gh s"></i><i class="gh sw"></i><i class="gh w"></i></div><div class="gdyn"></div><i class="gl v"></i><i class="gl h"></i></div></div></div>
          <div class="mctl">
            <button class="ib" id="fbk" title="${withKeys("n.fb", "Image précédente")}">${SVGI("M6 6h2v12H6zM20 6v12L9.5 12z")}</button>
            <button class="btn" id="eplay" title="${withKeys("n.play", "Lecture / Pause")}">Lecture</button>
            <button class="ib" id="ffw" title="${withKeys("n.ff", "Image suivante")}">${SVGI("M16 6h2v12h-2zM4 6v12l10.5-6z")}</button>
            <span id="etime" class="mu" title="Position / durée du montage">0:00 / 0:00</span><span id="shut" title="Vitesse de la navette (${key1("n.j")} · ${key1("n.l")})" hidden></span>
            <button class="ib" id="pfs" title="${withKeys("n.fs", "Plein écran de l'aperçu")}">${SVGI("M4 4h6v2H6v4H4zM14 4h6v6h-2V6h-4zM4 14h2v4h4v2H4zM18 14h2v6h-6v-2h4z")}</button><span class="sp"></span>
            <select id="asp" title="Format de sortie">${[["9:16", "9:16 Vertical"], ["16:9", "16:9 Paysage"], ["1:1", "1:1 Carré"], ["4:5", "4:5 Portrait"]].map(([k, l]) => `<option value="${k}"${k === asp ? " selected" : ""}>${l}</option>`).join("")}</select>
            <select id="mzoom" title="Zoom du moniteur">${[["fit", "Ajuster"], ["25", "25 %"], ["50", "50 %"], ["75", "75 %"], ["100", "100 %"], ["150", "150 %"], ["200", "200 %"], ["300", "300 %"]].map(([k, l]) => `<option value="${k}"${k === mz ? " selected" : ""}>${l}</option>`).join("")}</select>
            <button class="btn s" id="mzm" title="Dézoomer le moniteur (Ctrl+molette)">−</button><button class="btn s" id="mzp" title="Zoomer le moniteur (Ctrl+molette)">+</button>
            <button class="btn s" id="safeb" title="Affiche l'emplacement des boutons TikTok / Shorts / Reels (format vertical)">Zone de sécurité</button>
          </div></section>
      </div>
      <div class="spl y" id="spl3" title="Glisse pour redimensionner"></div>
      <section class="pnl" id="tp">
        <div class="tbar">
          <button class="btn s tool on" id="tsel" title="${withKeys("e.sel", "Sélection")}">Sélection</button><button class="btn s tool" id="trz" title="${withKeys("e.rz", "Lame : clique sur un élément pour le couper, Maj + clic coupe toutes les pistes")}">Lame</button><button class="btn s tool on" id="snapb" title="${withKeys("e.snap", "Aimant : cale les éléments, la tête de lecture et les bords des séquences. Alt pendant un glisser le coupe un instant")}">Aimant</button><label class="snapw" title="Seuil d'aimantation en pixels"><input type="number" id="snapw" min="2" max="30" step="1" value="8"> px</label><span class="vsep"></span><button class="btn s ib2" id="undob" title="${withKeys("e.undo", "Annuler")}" disabled aria-label="Annuler">↶</button><button class="btn s ib2" id="redob" title="${withKeys("e.redo", "Rétablir")}" disabled aria-label="Rétablir">↷</button><span class="vsep"></span>
          <button class="btn s" id="splitb" title="${withKeys("e.cut", "Scinder à la tête de lecture")}">Scinder</button><button class="btn s" id="delb" title="${withKeys("e.del", "Supprimer la sélection")}">Supprimer</button><button class="btn s" id="addb" title="Ajouter une séquence à la position de lecture">+ Séquence</button><span class="vsep"></span>
          <button class="btn s ib2" id="tmore" title="Plus d'outils : marqueur, détection des pics audio" aria-haspopup="menu" aria-label="Plus d'outils">⋯</button>
          <span class="tmore" hidden><button id="mk" title="${withKeys("e.mark", "Ajouter un marqueur à la tête de lecture")}">+ Marqueur (${key1("e.mark")})</button><button id="pk" title="Détecter les pics audio : analyse le son pour suggérer des moments forts">Détecter les pics audio</button></span>
          <span class="sp"></span><span class="tc" id="tcode" title="Position de la tête de lecture : heures:minutes:secondes:images (60 i/s)">00:00:00:00</span><span class="mu">Sortie <b id="tot"></b></span><span class="vsep"></span>
          <span class="tzg"><span class="mu">Zoom</span><button class="btn s" id="tzout" title="Dézoomer la timeline (Ctrl+molette)">−</button><button class="btn s" id="tzin" title="Zoomer la timeline (Ctrl+molette)">+</button><button class="btn s" id="tzfit" title="${withKeys("n.zf", "Ajuster la timeline à la largeur")}">Ajuster</button><input type="range" id="tzs" class="tzs" min="0" max="100" value="0" title="Zoom de la timeline (Ctrl ou Alt + molette)"></span>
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
  tc = mkc(); fxc = mkc(); fxg = mkc(); bg = document.createElement("canvas").getContext("2d")!; bg.canvas.width = Math.round(W / 10); bg.canvas.height = Math.round(H / 10);
  v.volume = gameVol();
  v.src = videoUrl(g.video);
  v.onerror = () => { onLoad?.(false); ctx.toast("Impossible de lire la vidéo : fichier introuvable ou abîmé."); };
  v.onloadedmetadata = () => {
    SW = v.videoWidth || 1920; SH = v.videoHeight || 1080;
    if (!g.duration) { g.duration = v.duration; const s0b = clamp(segs[0].s, 0, Math.max(0, g.duration - 3)); segs[0].s = s0b; segs[0].e = Math.min(g.duration, s0b + 30); }
    // memoire de lecture d'une AUTRE video au meme nom (clip supprime puis reimporte) : on repart de zero
    if (scr.dur !== undefined && Math.abs(scr.dur - v.duration) > 0.5) { scr = emptyData(); g.events = ownEvents; actsCache = null; }
    if (Number.isFinite(v.duration)) scr.dur = v.duration;
    resetBoxes(); loadComposition(); buildBoxes(); lay(); layoutSource(); layoutMonitor(); seekOut(0); update(); histReset();
    if (onLoad) onLoad(true);
    else if (restoreNext) { const r = restoreNext; restoreNext = null; if (applyProject(r)) ctx.toast("Brouillon restauré"); else ctx.toast("Brouillon illisible : ignoré"); scheduleScreen(300); }
    else if (auto) void autoMontage(auto);
    else {   // preset choisi « a l'ouverture » (jamais d'export automatique) ; sans evenements (video importee), on lit d'abord le score
      const ap = listPresets().find(x => x.id === getAuto());
      if (ap && ap.cut.on && !g.events.length && kb.screen) void autoMontage({ preset: ap, export: false });
      else { if (ap) void applyMont({ ...ap, export: false }); scheduleScreen(300); }
    }
  };
  v.onseeked = () => { dirty = true; if (seekPend !== null) { const t = seekPend; seekPend = null; v.currentTime = t; } };
  v.onplay = () => { $("#eplay").textContent = "Pause"; };
  mkShuttle();
  v.onpause = () => { $("#eplay").textContent = "Lecture"; dirty = true; auds.forEach(a => a.el.pause()); ovls.forEach(o => o.el.pause()); };

  /* disposition : separateurs glissables, tailles memorisees, adaptation a la fenetre */
  const ws = $("#edws");
  for (const [k, p] of [["lw", "--lw"], ["pw", "--pw"], ["bh", "--bh"]] as const) if (prefs.sizes[k]) ws.style.setProperty(p, `${prefs.sizes[k]}px`);
  const wsW = () => ws.clientWidth, wsH = () => ws.clientHeight, pwid = (id: string) => $(id).getBoundingClientRect().width;
  bindSplit("#spl1", "x", "#lp", "--lw", 1, 220, () => wsW() - pwid("#pm") - 12 - 200);
  bindSplit("#spl2", "x", "#pm", "--pw", -1, 250, () => wsW() - pwid("#lp") - 12 - 200);
  bindSplit("#spl3", "y", "#tp", "--bh", -1, 170, () => wsH() - 6 - 200);
  ro = new ResizeObserver(relayout);
  fsFn = relayout; window.addEventListener("resize", fsFn); document.addEventListener("fullscreenchange", fsFn);
  ro.observe(ws); ro.observe($("#pmview")); ro.observe(document.querySelector(".srcbody")!); ro.observe($("#mt"));

  $("#eback").onclick = () => { closeEditor(); ctx.back(); };
  $("#ever").onclick = () => void versionsDrawer();
  $("#emont").onclick = e => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); montMenu({ clientX: r.left, clientY: r.bottom + 4, preventDefault() { /* menu ouvert au bouton */ } } as unknown as MouseEvent); };
  clearInterval(autoSnapT); autoKey = "";
  autoSnapT = window.setInterval(() => { const j = projectJson(); if (j && j !== autoKey && !prevBak && !quiet) { autoKey = j; void snapNow("auto", "Auto " + new Date().toLocaleTimeString(), j).catch(() => {}); } }, 300000);
  $("#eplay").onclick = togglePlay; v.onclick = togglePlay; $("#pfs").onclick = togglePreviewFs;
  $("#edws").addEventListener("pointerdown", e => setActivePanel((e.target as HTMLElement).closest(".pnl")), true); setActivePanel($("#pm")); bindTips();
  $("#fbk").onclick = () => { v.pause(); seekOut(cursor - 1 / SFPS); }; $("#ffw").onclick = () => { v.pause(); seekOut(cursor + 1 / SFPS); };
  $("#splitb").onclick = cutHere; $("#delb").onclick = () => deleteSel(); $("#addb").onclick = addSeg;
  $("#mk").onclick = addMarker; $("#pk").onclick = detect;
  $("#tmore").onclick = e => contextMenu(e, [{ label: "Ajouter un marqueur", hint: key1("e.mark"), run: addMarker }, { label: "Détecter les pics audio", hint: "moments forts d'après le son", run: () => void detect() }]);
  $("#tzs").oninput = () => setTz(Math.pow(30, Number(($("#tzs") as HTMLInputElement).value) / 100)); $("#snapb").onclick = toggleSnap; $("#snapb").classList.toggle("on", snapOn);
  const sw = $("#snapw") as HTMLInputElement; sw.value = String(snapPx); sw.oninput = () => { snapPx = clamp(Number(sw.value) || 8, 2, 30); saveTrk(); };
  $("#undob").onclick = undo; $("#redob").onclick = redo;
  $("#tsel").onclick = () => setTool("sel"); $("#trz").onclick = () => setTool("razor");
  $("#tzin").onclick = () => setTz(tz * 1.5); $("#tzout").onclick = () => setTz(tz / 1.5); $("#tzfit").onclick = () => setTz(1);
  const asel = $<HTMLSelectElement>("#asp"); asel.onchange = () => { setAspect(asel.value); asel.blur(); };
  const zsel = $<HTMLSelectElement>("#mzoom"); zsel.onchange = () => { mz = zsel.value; localStorage.setItem("vmz", mz); layoutMonitor(); zsel.blur(); };
  bindMonitorView();
  $("#safeb").onclick = () => { safe = !safe; localStorage.setItem("vsafe", safe ? "1" : "0"); applySafe(); }; applySafe();
  $("#eexp").onclick = () => void exportNow(); $("#ecan").onclick = cancelExport;
  $("#tabs").onclick = e => { const t = (e.target as HTMLElement).closest<HTMLElement>("button[data-t]")?.dataset.t; if (t) { tab = t; if (t === "kb" && kb.on) { kbSel = true; selItem = null; } else if (t !== "kb") kbSel = false; renderPanel(); dirty = true; } };
  bindOverview(); bindMaster(); bindCanvas(); bindGizmo();
  keyFn = e => { runKey(e, "editor"); }; document.addEventListener("keydown", keyFn);
  cpFn = () => { setTimeout(checkpoint, 0); }; for (const ev of ["pointerup", "click", "keyup", "change"]) document.addEventListener(ev, cpFn);   // point de controle apres chaque geste
  // et, de facon synchrone, AVANT chaque nouveau geste (phase de capture, avant tout gestionnaire) : deux actions rapprochees ne sont jamais fusionnees
  // touche maintenue (repetition) : pas de point intermediaire, tout l'appui = un seul pas d'annulation
  cbFn = e => { if (!(e as KeyboardEvent).repeat) checkpoint(); };
  for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, cbFn, true);
  layoutMonitor(); renderPanel(); update(); kbReady = ensureKbData();
  registerEditorCmds(); unPresets = onPresets(registerEditorCmds);   // menu et palette suivent les presets (creation, favori, suppression)
  raf = requestAnimationFrame(tick);
}
const SWORD = `<img class="swd" src="${swordUrl}" alt="Auto-attaque" draggable="false">`;
const SVGI = (d: string) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="${d}"/></svg>`;

// editeur hors de vue (fenetre reduite / onglet masque) : tout est mis en pause (video, incrustations, sons additionnels)
document.addEventListener("visibilitychange", () => { if (alive && document.hidden) { stopRev(); v?.pause(); auds.forEach(x => x.el.pause()); ovls.forEach(o => o.el.pause()); } });
/** Fermeture de la fenetre : le brouillon est supprime (arret volontaire), seul un vrai plantage le laisse en place. */
export function endDraft() { if (alive && !quiet) stopDraft(g.video); }
export function closeEditor() {
  if (!alive) return;
  unregisterCmds("editor"); shut?.dispose(); shut = null;
  cancelPreview(); document.querySelector(".vdrawer")?.remove(); clearInterval(autoSnapT); if (!quiet) stopDraft(g.video);
  alive = false; cancelAnimationFrame(raf); clearTimeout(scrTimer);
  if (scan.running && scan.id === g.id) cancelScan();
  auds.forEach(a => { a.el.pause(); a.el.removeAttribute("src"); }); ovls.forEach(o => { o.el.pause(); o.el.removeAttribute("src"); });
  if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
  if (keyFn) document.removeEventListener("keydown", keyFn);
  if (cpFn) { for (const ev of ["pointerup", "click", "keyup", "change"]) document.removeEventListener(ev, cpFn); if (cbFn) for (const ev of ["pointerdown", "keydown"]) document.removeEventListener(ev, cbFn, true); cpFn = cbFn = null; }
  undoS = []; redoS = []; histCur = null;
  keyFn = null; unPresets?.(); unPresets = null;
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
      if (ci + 1 < segs.length) { ci++; setRate(); v.currentTime = segs[ci].s; cursor = starts[ci]; }
      else if (shut && shut.rate > 0) { shut.stop(); seekOut(total); }   // navette : on s'arrete au bout
      else seekOut(0);
    }
    v.volume = segs[ci]?.off ? 0 : gameVol() * edge(); syncAudio(); syncOvl(true);
  }
  if (!v.paused || dirty) {
    if (v.paused && ovls.length) syncOvl(false); try { draw(); drawGizmo(); } catch (e) { console.error(e); } playhead(); dirty = false; }
  raf = requestAnimationFrame(tick);
}
/** Le son de l'apercu suit l'ouverture et la fermeture en fondu, comme dans l'export. */
const edge = () => (shown("fx") ? edgeGain(fxs, cursor, total) : 1);
function syncAudio() {
  for (const a of auds) {
    const rel = cursor - a.at, el = a.el; if (el.playbackRate !== playRate) el.playbackRate = playRate;
    if (!a.off && rel >= 0 && rel < a.len) {
      const f = Math.min(a.fi > 0 ? rel / a.fi : 1, a.fo > 0 ? (a.len - rel) / a.fo : 1, 1);   // fondus d'entree / sortie
      el.volume = audible("aud") ? clamp(a.vol * Math.max(0, f) * edge(), 0, 1) : 0;
      const want = a.src_in + rel;
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.35 * playRate) el.currentTime = want;
    } else if (!el.paused) el.pause();
  }
}
function syncOvl(playing: boolean) {
  for (const o of ovls) {
    const rel = cursor - o.at, el = o.el; if (el.playbackRate !== playRate) el.playbackRate = playRate;
    if (o.off || rel < 0 || rel >= o.len) { if (!el.paused) el.pause(); continue; }
    const want = o.src_in + rel; el.volume = clamp(o.vol * edge(), 0, 1);
    if (playing) {
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.3 * playRate) el.currentTime = want;
    } else { if (!el.paused) el.pause(); if (!el.seeking && Math.abs(el.currentTime - want) > 0.04) el.currentTime = want; }
  }
}
function togglePlay() {   // tout ce qui tourne (navette comprise) se met en pause ; sinon lecture normale
  if (!v.paused || shut?.rate) { shut?.stop(); v.pause(); } else playAt(1);
}
function update() {
  lay(); zone = clampZone(zone, total); drawOverview(); drawMaster(); drawBounds(); drawSuggestions(); applyBoxes();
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
/** Scinde la sequence sous la tete de lecture ; la duree totale ne change pas. Faux si c'est trop pres d'un bord ou si la limite est atteinte. */
function splitVideo(): boolean {
  if (segs.length >= 30) return false;
  const r = splitAt(segs, cursor), i = segAt(cursor), sg = segs[i], T = sg.s + (cursor - starts[i]) * sg.speed;
  if (r) { segs = r.segs; sel = r.i; }
  else {   // dans une transition ou juste apres : coupe simple, la transition raccourcit
    if (T - sg.s < 0.2 || sg.e - T < 0.2) return false;
    segs.splice(i, 1, { ...sg, e: T }, { ...sg, s: T, tr: "cut", trd: 0.4 }); sel = i + 1;
  }
  update(); seekOut(starts[sel]); renderPanel(); return true;
}
function splitSeg() { if (!splitVideo()) ctx.toast(segs.length >= 30 ? FULL : "Place la tête de lecture à l'intérieur d'une séquence."); }
/** Scinde un element (texte, sticker, sous-titre, effet, audio, incrustation) a la tete de lecture. */
function splitItem(k: Kind, i: number): boolean {
  const [s, e] = seItem(k, i), T = cursor, cut = T - s; if (cut < 0.1 || e - T < 0.1) return false;
  if (k === "aud") { const it = auds[i]; auds.splice(i, 1, { ...it, len: cut, fo: 0 }, { ...it, at: T, src_in: it.src_in + cut, len: it.len - cut, fi: 0, el: mkAudio(it.path) }); }
  else if (k === "ovl") { const it = ovls[i]; ovls.splice(i, 1, { ...it, len: cut }, { ...it, at: T, src_in: it.src_in + cut, len: it.len - cut, el: mkVideo(it.path) }); }
  else { const arr = itemsOf(k) as unknown as { s: number; e: number }[], it = arr[i]; arr.splice(i, 1, { ...it, e: T }, { ...it, s: T }); if (k === "fx") saveFx(); }
  return true;
}
/** Lame : scinde l'element selectionne ou, sinon, la sequence video. */
function splitAtCursor() {
  if (!selItem) { splitSeg(); return; }
  if (!splitItem(selItem.k, selItem.i)) return ctx.toast("Place la tête de lecture à l'intérieur de l'élément sélectionné.");
  selItem = null; msel = new Set(); drawMaster(); renderPanel(); dirty = true;
}
function deleteSel(ripple = false) {
  if (actSel.size) { deleteActs(); return; }
  if (msel.size > 1 || ripple) { deleteTargets(ripple); return; }
  if (selItem) { deleteItem(); return; }
  if (segs.length < 2) return ctx.toast("Il doit rester au moins une séquence.");
  if (isLocked("seg")) return ctx.toast("La piste Vidéo est verrouillée");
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
  const [w, d] = k.split(":"), dd = d === "f" ? 1 / SFPS : d === "-f" ? -1 / SFPS : Number(d);
  if (!setSeg(sel, w === "s" ? { s: segs[sel].s + dd } : { e: segs[sel].e + dd })) return;
  update(); seekOut(w === "s" ? starts[sel] : starts[sel] + lens[sel] - 0.02); v.pause();
}

const trimIn = () => { if (setSeg(sel, { s: segs[ci].s + (v.currentTime - segs[ci].s) })) update(); };
const trimOut = () => { if (setSeg(sel, { e: v.currentTime })) update(); };
/** Coupe precedente / suivante : debut des sequences de la timeline de sortie (debut et fin du montage en bornes). */
function jumpCut(dir: 1 | -1) {
  const pts = [...starts.slice(0, segs.length), total], t = dir > 0 ? pts.find(x => x > cursor + 0.05) : [...pts].reverse().find(x => x < cursor - 0.05);
  seekOut(t ?? (dir > 0 ? total : 0));
}
/** Ctrl+S : enregistre tout de suite une version a l'heure, sans ouvrir le tiroir des versions. */
async function quickVersion() {
  try { await snapNow("manual", "Version " + new Date().toLocaleTimeString()); ctx.toast("Version enregistrée"); } catch (e) { ctx.toast("Échec de l'enregistrement : " + String(e)); }
}
/** Raccourcis (registre central : shortcuts.ts) et palette de commandes : tout ce que l'editeur sait faire, retrouvable par son nom. */
function registerEditorCmds() {
  const M = "Montage", N = "Navigation", P = "Projet", click = (q: string) => () => document.querySelector<HTMLElement>(q)?.click();
  const seek = (d: number) => () => seekOut(cursor + d), frame = (d: number) => () => { v.pause(); seekOut(cursor + d / SFPS); };
  const list: Cmd[] = [
    ...bindKeys(EDITOR_KEYS, {
      "e.sel": () => setTool("sel"), "e.rz": () => setTool("razor"), "e.cut": cutHere, "e.cutall": () => cutTargets(true), "e.snap": toggleSnap,
      "e.all": selectAll, "e.desel": deselect,
      "z.in": () => markZone("a"), "z.out": () => markZone("b"), "z.sel": zoneFromSel, "z.clr": clearZone, "z.goin": () => goZone("a"), "z.goout": () => goZone("b"), "z.lift": () => cutZone(false), "z.ext": () => cutZone(true),
      "e.copy": () => copySel(), "e.cutc": cutClip, "e.paste": pasteClip, "e.dup": () => dupTargets(), "e.rpl": () => rippleTrim(true), "e.rpr": () => rippleTrim(false),
      "e.nl": () => nudgeSel(-1), "e.nr": () => nudgeSel(1), "e.nl5": () => nudgeSel(-5), "e.nr5": () => nudgeSel(5),
      "e.del": () => deleteSel(), "e.rip": () => deleteSel(true), "e.off": () => toggleOff(selTargets()), "e.undo": undo, "e.redo": redo, "e.mark": addMarker, "e.aa": () => addAttack(),
      "s.big": () => styleSel("size", 1), "s.small": () => styleSel("size", -1), "s.opup": () => styleSel("op", 1), "s.opdn": () => styleSel("op", -1),
      "n.play": togglePlay, "n.j": () => shut?.press(-1), "n.l": () => shut?.press(1), "n.fb": frame(-1), "n.ff": frame(1), "n.fb5": frame(-5), "n.ff5": frame(5),
      "n.b1": seek(-1), "n.f1": seek(1), "n.b5": seek(-5), "n.f5": seek(5), "n.pc": () => jumpCut(-1), "n.nc": () => jumpCut(1), "n.home": () => seekOut(0), "n.end": () => seekOut(total), "n.fs": togglePreviewFs,
      "n.zi": () => zoomKey(1.25), "n.zo": () => zoomKey(0.8), "n.zf": () => setTz(1), "p.exp": () => void exportNow(), "p.ver": () => void quickVersion(),
    }),
    { id: "e.in", group: M, label: "Début de la séquence ici", run: trimIn }, { id: "e.out", group: M, label: "Fin de la séquence ici", run: trimOut },
    { id: "e.seg", group: M, label: "Ajouter une séquence (10 s)", run: addSeg }, { id: "e.punch", group: M, label: "Zoom punch sur tous mes kills", kw: "impact", run: punchKills },
    { id: "n.safe", group: N, label: "Zones de sécurité TikTok / Shorts", run: click("#safeb") },
    { id: "n.mfit", group: N, label: "Moniteur : ajuster à la fenêtre", run: () => setMonitorZoom("fit") }, { id: "n.m100", group: N, label: "Moniteur : taille réelle 100 %", run: () => setMonitorZoom("100") },
    { id: "p.can", group: P, label: "Annuler l'export en cours", run: cancelExport }, { id: "p.vers", group: P, label: "Ouvrir les versions du montage", kw: "historique restaurer", run: () => void versionsDrawer() },
    { id: "p.pk", group: P, label: "Détecter les moments forts audio", kw: "pics suggestions", run: () => void detect() }, { id: "p.back", group: P, label: "Fermer l'éditeur", run: click("#eback") },
    ...Object.keys(ASP).map((a): Cmd => ({ id: "f." + a, group: "Format", label: `Format de sortie ${a}`, kw: "ratio aspect", run: () => { const sl = document.querySelector<HTMLSelectElement>("#asp"); if (sl) sl.value = a; setAspect(a); } })),
    ...TABS.map(([k, l]): Cmd => ({ id: "t." + k, group: "Panneau", label: `Panneau : ${l}`, run: click(`#tabs [data-t="${k}"]`) })),
    ...PRESET_GROUPS.flatMap(([, gn, items]) => items.map((it): Cmd => ({ id: "x." + it.id, group: gn, label: it.name, kw: `${it.sub} effet preset`, run: () => applyFxPreset(it.id) }))),
    ...listPresets().map((p): Cmd => ({ id: "m." + p.id, group: "Presets de montage", label: `${p.isFavorite ? "★ " : ""}Preset de montage : ${p.name}`, kw: `montage automatique recette ${p.desc}`, run: () => void applyMont(p) })),
    { id: "m.cap", group: "Presets de montage", label: "Enregistrer mon montage actuel comme preset", kw: "capturer style recette", run: () => { tab = "pre"; resetMontageUi(); renderPanel(); document.querySelector<HTMLElement>("#mcap")?.click(); } },
  ];
  registerCmds("editor", list);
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
  if (segs[ci]?.off) return;   // sequence desactivee : image noire, son coupe (la duree est conservee)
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
/** Spotlight : voile sombre autour d'un disque, bord adouci par un degrade radial (apres le zoom, avant les effets). */
function paintSpot() {
  const sp = segs[ci]?.sp; if (!sp || segs[ci].off) return;
  const c = clampSp(sp)!, { rin, rout, dim } = spotRadii(c), x = c.x * W, y = c.y * H;
  const gr = cv.createRadialGradient(x, y, rin * W, x, y, Math.max(rout * W, rin * W + 1));
  gr.addColorStop(0, "rgba(0,0,0,0)"); gr.addColorStop(1, `rgba(0,0,0,${dim})`);
  cv.fillStyle = gr; cv.fillRect(0, 0, W, H);
}
/** Duree effective de la transition d'entree de la sequence i (recouvrement reel sur la timeline). */
const effTr = (i: number) => i > 0 ? Math.max(0, starts[i - 1] + lens[i - 1] - starts[i]) : 0;
const trCv: { snap?: CanvasRenderingContext2D; cur?: CanvasRenderingContext2D; of: number } = { of: -1 };
function trCanvas(k: "snap" | "cur") {
  let c = trCv[k]; if (!c || c.canvas.width !== W || c.canvas.height !== H) { const e = document.createElement("canvas"); e.width = W; e.height = H; c = trCv[k] = e.getContext("2d")!; trCv.of = -1; }
  return c;
}
/** Apercu : la derniere image de la sequence sortante est memorisee juste avant la coupe, puis melangee avec l'image entrante. */
function paintTransition() {
  const nx = ci + 1;
  if (nx < segs.length && cursor < starts[nx] && cursor >= starts[nx] - 0.4 && effTr(nx) > 0) { const sn = trCanvas("snap"); sn.drawImage(cv.canvas, 0, 0); trCv.of = ci; }
  const d = effTr(ci); if (!d || cursor >= starts[ci] + d) return;
  const st = trState(segs[ci].tr, (cursor - starts[ci]) / d), cu = trCanvas("cur"), hasSnap = trCv.of === ci - 1 && !!trCv.snap;
  cu.clearRect(0, 0, W, H); cu.drawImage(cv.canvas, 0, 0);
  cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H);
  if (hasSnap && st.a > 0) { cv.globalAlpha = st.a; cv.drawImage(trCv.snap!.canvas, st.ax * W, st.ay * H); }
  cv.globalAlpha = st.b; cv.drawImage(cu.canvas, st.bx * W, st.by * H); cv.globalAlpha = 1;
  if (st.gray) { fxc.save(); fxc.clearRect(0, 0, W, H); fxc.filter = `grayscale(${st.gray.toFixed(3)})`; fxc.drawImage(cvEl, 0, 0); fxc.restore(); cv.drawImage(fxc.canvas, 0, 0); }
  if (st.black || st.white) { cv.globalAlpha = st.black || st.white || 0; cv.fillStyle = st.white ? "#fff" : "#000"; cv.fillRect(0, 0, W, H); cv.globalAlpha = 1; }
}
function draw() {
  if (v.readyState < 2) return;
  const z = zoomAt(ci, cursor), zf = segs[ci]?.zf;
  if (zf) {   // zoom dynamique : fenetre source bornee dans l'image (zoomRect), point focal + easing
    const r = zoomRect(zf, (cursor - starts[ci]) / Math.max(lens[ci], 0.001));
    compose(tc); cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H); cv.drawImage(tc.canvas, r.x * W, r.y * H, r.w * W, r.h * H, 0, 0, W, H);
  } else if (z === 1) compose(cv);
  else { compose(tc); cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H); cv.drawImage(tc.canvas, (W * (1 - z)) / 2, (H * (1 - z)) / 2, W * z, H * z); }
  paintSpot();
  paintTransition();   // transition d'entree de la sequence (apercu approche : l'export utilise le vrai filtre xfade)
  applyLook();   // rendu couleur
  applyFx();   // effets de la piste « Effets » : sur la video seule, avant incrustations, textes et actions
  if (shown("ovl")) for (const o of ovls) if (!o.off && cursor >= o.at && cursor < o.at + o.len && o.el.readyState >= 2 && o.el.videoWidth) {
    const w = o.w * W, h = w * (o.el.videoHeight / o.el.videoWidth);
    cv.globalAlpha = opOf(o); cv.drawImage(o.el, o.x * W - w / 2, o.y * H - h / 2, w, h); cv.globalAlpha = 1;
  }
  if (shown("txt")) for (const s of stks) if (!s.off && cursor >= s.s && cursor < s.e) {
    cv.font = `${s.size / 2}px "Segoe UI Emoji","Apple Color Emoji",sans-serif`; cv.textAlign = "center"; cv.textBaseline = "middle"; cv.fillStyle = "#fff";
    cv.globalAlpha = opOf(s); cv.fillText(s.emoji, s.x * W, s.y * H); cv.globalAlpha = 1;
  }
  if (shown("act")) drawKb();
  if (shown("txt")) for (const t of txts) if (!t.off && cursor >= t.s && cursor < t.e) faded(opOf(t), () => paintWords(t.t.trim().split(/\s+/).filter(Boolean), 999, -1, t.y * H, t.size / 2, t.color, t.x * W));
  const c = shown("cap") ? caps.find(x => !x.off && cursor >= x.s && cursor < x.e) : undefined;
  if (c) {
    const words = c.t.trim().split(/\s+/).filter(Boolean); if (!words.length) return;
    const idx = Math.min(words.length - 1, Math.floor(((cursor - c.s) / (c.e - c.s)) * words.length));
    paintWords(words, style.anim === "word" ? idx + 1 : words.length, style.anim === "none" ? -1 : idx, style.pos * H, style.size / 2, style.color, W / 2);
  }
}
/** Dessin a l'opacite `op` : compose d'abord a part, pour que contour et remplissage ne se voient pas l'un a travers l'autre (comme libass). */
function faded(op: number, paint: () => void) {
  if (op >= 1) return paint(); if (op <= 0) return;
  const main = cv; fxc.clearRect(0, 0, W, H); cv = fxc; try { paint(); } finally { fxc.shadowColor = "transparent"; cv = main; }
  cv.globalAlpha = op; cv.drawImage(fxc.canvas, 0, 0); cv.globalAlpha = 1;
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
  let from: [number, number] = [0, 0];   // centre de l'element au debut du geste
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
    if (best) { const it = itemsOf((best as { k: Kind; i: number }).k)[(best as { k: Kind; i: number }).i] as unknown as Txt; from = [it.x, it.y]; selItem = best; dragO = true; drawMaster(); dirty = true; return; }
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
      const [sx2, sy2, gx, gy] = axisLock(e.shiftKey, from, r, ...snapXY(clamp((e.clientX - r.left) / r.width, 0.03, 0.97), clamp((e.clientY - r.top) / r.height, 0.03, 0.97)));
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
  if (k === "fx") return [fxs[i].s, fxs[i].e];
  if (k === "ovl") return [ovls[i].at, ovls[i].at + ovls[i].len];
  return [auds[i].at, auds[i].at + auds[i].len];
}
function setSE(k: Kind, i: number, s: number, e: number) {
  if (k === "aud" || k === "ovl") {
    const it = k === "aud" ? auds[i] : ovls[i]; it.at = Math.max(0, s);
    it.len = clamp(e - it.at, 0.3, Math.max(0.3, it.fdur - it.src_in)); return;
  }
  const it = k === "txt" ? txts[i] : k === "stk" ? stks[i] : k === "fx" ? fxs[i] : caps[i]; it.s = Math.max(0, s); it.e = Math.max(it.s + 0.3, e);
  if (k === "fx") saveFx();
}
/** Rognage du bord gauche : le debut avance, la fin ne bouge pas (pour les medias, le point d'entree dans le fichier suit). */
function trimLeft(k: Kind, i: number, ns: number, o: { s: number; e: number; src: number }) {
  if (k === "aud" || k === "ovl") {
    const it = k === "aud" ? auds[i] : ovls[i], d = clamp(ns - o.s, -Math.min(o.s, o.src), o.e - o.s - 0.3);
    it.at = o.s + d; it.src_in = o.src + d; it.len = o.e - o.s - d; return;
  }
  const it = k === "txt" ? txts[i] : k === "stk" ? stks[i] : k === "fx" ? fxs[i] : caps[i]; it.s = clamp(ns, 0, o.e - 0.3); it.e = o.e;
  if (k === "fx") saveFx();
}
const TH_W = 148;
const TB_ICO: Record<TrkCap, string> = {
  lock: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  hide: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  mute: "M", solo: "S",
};
const TB_TIP: Record<TrkCap, [string, string]> = { lock: ["Verrouiller la piste", "Déverrouiller la piste"], hide: ["Masquer la piste (aperçu et export)", "Afficher la piste"], mute: ["Muet", "Réactiver le son"], solo: ["Solo : n'écouter que cette piste", "Retirer le solo"] };
/** Forme d'onde d'une sequence (barres verticales, une par tranche de temps de sortie). */
function wfSvg(i: number): string {
  if (!wave) return "";
  const sg = segs[i], n = clamp(Math.round(lens[i] * 14), 6, 500); let d = "";
  for (let j = 0; j < n; j++) {
    const a = Math.floor((sg.s + (j / n) * (sg.e - sg.s)) * WAVE_RATE), b = Math.max(a + 1, Math.floor((sg.s + ((j + 1) / n) * (sg.e - sg.s)) * WAVE_RATE));
    let m = 0; for (let q = a; q < b && q < wave.length; q++) m = Math.max(m, wave[q]);
    const h = Math.max(0.6, m * 9.5); d += `M${j + 0.5} ${(10 - h).toFixed(1)}V${(10 + h).toFixed(1)}`;
  }
  return `<svg class="wf" viewBox="0 0 ${n} 20" preserveAspectRatio="none"><path d="${d}"/></svg>`;
}
/** Plage de temps de sortie (s) visible dans la timeline selon le defilement horizontal ; infinie quand tout tient a l'ecran. O(1). */
function viewT(wpx?: number): [number, number] {
  const mt = document.querySelector<HTMLElement>("#mt"); if (!mt || tz <= 1) return [-Infinity, Infinity];
  const T = Math.max(total, 1), w = wpx ?? Math.max(300, mt.clientWidth - TH_W) * tz;
  return [((mt.scrollLeft - TH_W) / w) * T, ((mt.scrollLeft + mt.clientWidth) / w) * T];
}
let built: [number, number] = [-Infinity, Infinity];   // plage de temps reellement construite (zone visible + demi-fenetre de marge de chaque cote)
function drawMaster() {
  const T = Math.max(total, 1), pc = (t: number) => (t / T) * 100;
  const mt = $("#mt"), wpx = Math.max(300, mt.clientWidth - TH_W) * tz, [vw0, vw1] = viewT(wpx), pad = (vw1 - vw0) * 0.5, c0 = vw0 - pad, c1 = vw1 + pad;
  built = [c0, c1];
  const inV = (a: number, b: number) => b >= c0 && a <= c1;   // seuls les blocs qui touchent la plage construite sont generes : cout independant de la longueur du montage
  const blk = (k: string, i: number, s: number, e: number, txt: string, cls = "", st = "") => !inV(s, e) ? "" :
    `<div class="blk ${k}${cls}" data-k="${k}" data-i="${i}" style="left:${pc(s)}%;width:${Math.max(0.8, pc(e - s))}%${st}"><i class="rl"></i><span>${esc(txt)}</span><i class="rz"></i></div>`;
  const on = (k: Kind, i: number) => ((selItem && selItem.k === k && selItem.i === i) || msel.has(`${k}:${i}`) ? " sel" : "") + (itemsOf(k)[i]?.off ? " off" : "") + (opOf(itemsOf(k)[i] ?? {}) < 1 ? " op" : "");
  const opS = (x: { op?: number }) => (opOf(x) < 1 ? `;--op:${opOf(x)}` : ""), z = clampZone(zone, total);
  const LH = 20, pps = wpx / T, laneEnd: number[] = [];
  // anti-spam : memes cat+nom dans 0,3 s = 1 marqueur ; au dezoom, les epees (auto-attaques) se regroupent par paquets de 16 px
  const A2 = groupNear(kbActions(false), a => a.cat === "aa" ? `aa|${a.ghost ? 1 : 0}` : `${a.cat}|${a.key}|${a.name}|${a.ghost ? 1 : 0}`, a => a.cat === "aa" ? Math.max(0.3, 16 / pps) : 0.3);
  // un couloir se libere a la fin du bloc AFFICHE (groupe compris) ; jusqu'a 6 couloirs pour que les combos restent lisibles
  const lanes = A2.map(g => {
    let l = laneEnd.findIndex(en => en <= g.T + 0.001);
    if (l < 0) l = laneEnd.length < 6 ? laneEnd.push(0) - 1 : laneEnd.indexOf(Math.min(...laneEnd));   // tout occupe : le couloir qui se libere le plus tot
    laneEnd[l] = g.T + Math.max(g.items.length > 1 ? g.end - g.T : g.first.len, g.first.cat === "aa" ? 40 / pps : 0);
    return l;
  });
  const actH = Math.max(1, laneEnd.length) * LH + 6;
  const actsHtml = A2.map((g, i) => { const a = g.first, n = g.items.length; if (!inV(g.T, g.end)) return ""; const sword = a.cat === "aa";
    return `<div class="blk act c-${a.cat}${sword ? " sword" : ""}${a.ghost ? " ghost" : ""}${n > 1 ? " grp" : ""}${actSel.has(a.id) ? " sel" : ""}${a.est ? " est" : ""}" data-k="act" data-id="${esc(a.id)}"${n > 1 ? ` data-ids="${esc(g.items.map(x => x.id).join("|"))}"` : ""} title="${esc(grpTitle(g, fmt1))}${a.est ? " (estimé)" : ""}" style="left:${pc(g.T)}%;width:${Math.max(sword ? 0 : 0.8, pc(n > 1 ? g.end - g.T : a.len))}%;top:${lanes[i] * LH + 3}px;height:${LH - 2}px"><i class="rl"></i>${sword ? SWORD : a.icon ? `<img src="${esc(iconSrc(a.icon))}" alt="">` : a.glyph !== a.label ? `<em>${esc(a.glyph)}</em>` : ""}<span${sword ? ' class="aat"' : ""}>${esc(a.label)}</span>${n > 1 ? `<u>×${n}</u>` : ""}<i class="rz"></i></div>`; }).join("");
  const fxLaneEnd: number[] = [], fxLane: number[] = [];   // effets qui se chevauchent : empiles sur plusieurs couloirs
  fxs.map((f, i) => [f, i] as const).sort((x, y) => x[0].s - y[0].s).forEach(([f, i]) => { let l = fxLaneEnd.findIndex(en => en <= f.s + 0.001); if (l < 0) { l = fxLaneEnd.length; fxLaneEnd.push(0); } fxLaneEnd[l] = f.e; fxLane[i] = Math.min(l, 2); });
  const fxH = Math.max(1, Math.min(3, fxLaneEnd.length)) * 26 + 4;
  const fxHtml = fxs.map((f, i) => { const d = FXD[f.kind]; if (!inV(f.s, f.e)) return ""; return `<div class="blk fx${on("fx", i)}" data-k="fx" data-i="${i}" title="${esc(d.name)} · ${fmt1(f.s)} → ${fmt1(f.e)}" style="left:${pc(f.s)}%;width:${Math.max(0.8, pc(f.e - f.s))}%;top:${fxLane[i] * 26 + 2}px;height:24px;--c:${d.col}"><i class="rl"></i><em>${d.ico}</em><span>${esc(d.name)}</span><i class="rz"></i></div>`; }).join("");
  const gamHtml = segs.map((_, i) => !inV(starts[i], starts[i] + lens[i]) ? "" : `<div class="blk gam${trk.gam.mute || segs[i].off ? " muted" : ""}" data-k="gam" data-i="${i}" style="left:${pc(starts[i])}%;width:${Math.max(0.8, pc(lens[i]))}%">${wfSvg(i)}${i === 0 ? `<span>Jeu · ${Math.round(mainVol * 100)} %</span>` : ""}</div>`).join("");
  const html: Record<TrkId, string> = {
    vid: segs.map((s, i) => blk("seg", i, starts[i], starts[i] + lens[i], `${i + 1} · ${s.speed}×${s.zoom > 1.001 || s.zf ? " ⌕" : ""}${s.sp ? " ◉" : ""}${i > 0 && s.tr !== "cut" ? " ⇄" : ""}`, (i === sel || msel.has(`seg:${i}`) ? " sel" : "") + (s.off ? " off" : ""))).join("") + segs.map((s, i) => { if (i === 0 || s.tr === "cut" || !inV(starts[i] - 1, starts[i] + 1)) return ""; const d = effTr(i); return `<div class="trb${d ? "" : " bad"}${i === sel ? " sel" : ""}" data-i="${i}" title="${esc((TRANS.find(x => x[0] === s.tr)?.[1] ?? s.tr) + " · " + s.trd.toFixed(2) + " s" + (d ? "" : " (inactive : séquences trop courtes ou désactivées)"))}" style="left:${pc(starts[i])}%;width:max(16px,${pc(d)}%)"><b>⇄</b><i class="trh"></i></div>`; }).join(""),
    act: actsHtml, fx: fxHtml,
    ovl: ovls.map((o, i) => blk("ovl", i, o.at, o.at + o.len, o.name, on("ovl", i), opS(o))).join(""),
    txt: txts.map((t, i) => blk("txt", i, t.s, t.e, t.t, on("txt", i), opS(t))).join("") + stks.map((t, i) => blk("stk", i, t.s, t.e, t.emoji, on("stk", i), opS(t))).join(""),
    gam: gamHtml,
    aud: auds.map((a, i) => blk("aud", i, a.at, a.at + a.len, a.name + (a.duck ? " · duck" : ""), on("aud", i))).join(""),
    cap: caps.map((c, i) => blk("cap", i, c.s, c.e, c.t, on("cap", i))).join(""),
  };
  const HT: Record<TrkId, number> = { vid: 30, act: actH, fx: fxH, ovl: 30, txt: 30, gam: 40, aud: 30, cap: 30 };
  const th = (d: TrkDef, i: number) => {
    const st = trk[d.id];
    const all = d.id === "act" && kb.cast === 0;   // chaque appui affiche : signale sur la piste, sinon on croit a des doublons
    const tip = all ? "Tous les appuis sont affichés : un sort peut apparaître plusieurs fois. Clique pour changer." : "Ouvrir les réglages de la piste";
    return `<div class="th l${i % 2}${st.lock ? " lk" : ""}${st.hide ? " hd" : ""}${all ? " allp" : ""}" data-th="${d.id}" style="height:${HT[d.id]}px"><b class="tg"${all ? ` title="${tip}"` : ""}>${all ? "⚠" : d.tag}</b><span class="tn" title="${tip}">${d.name}</span><span class="tbs">${d.caps.map(c => `<button class="tb${st[c] ? " on" : ""}" data-tb="${c}" data-t="${d.id}" title="${TB_TIP[c][st[c] ? 1 : 0]}" aria-pressed="${st[c]}">${TB_ICO[c]}</button>`).join("")}</span></div>`;
  };
  const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120].find(s2 => (s2 / T) * wpx >= 64) ?? 120;   // graduations adaptees au zoom
  let ticks = ""; for (let n = Math.max(0, Math.floor(c0 / step)); n * step <= Math.min(T + 0.01, c1); n++) { const t = n * step; ticks += `<i style="left:${pc(t)}%"><b>${step < 1 ? fmt1(t) : fmt(t)}</b></i>`; }
  mt.innerHTML = `<div class="mrows" style="width:calc(${TH_W}px + (100% - ${TH_W}px) * ${tz})">
    <div class="ml"><span class="rl"></span>${TRKS.map(th).join("")}</div>
    <div class="mtr" id="mtr"><div class="ruler">${ticks}</div>${TRKS.map((d, i) => `<div class="trk r${i % 2}${trk[d.id].lock ? " lk" : ""}${trk[d.id].hide ? " hd" : ""}" data-trk="${d.id}" style="height:${HT[d.id]}px">${html[d.id]}</div>`).join("")}${z ? `<div class="zone" style="left:${pc(z.a)}%;width:${pc(z.b - z.a)}%"><i class="zi"></i><i class="zo"></i></div>` : ""}<div id="mph"></div><div id="snapl"></div></div></div>`;
}
function setTool(t: "sel" | "razor") {
  tool = t;
  document.querySelector("#tsel")?.classList.toggle("on", t === "sel"); document.querySelector("#trz")?.classList.toggle("on", t === "razor");
  document.querySelector("#mt")?.classList.toggle("razor", t === "razor");
}
function setTz(z: number) {
  tz = clamp(z, 1, 30); drawMaster(); dirty = true;
  const sl = document.querySelector<HTMLInputElement>("#tzs"); if (sl) sl.value = String(Math.round((Math.log(tz) / Math.log(30)) * 100));
}
function toggleSnap() {
  snapOn = !snapOn; saveTrk(); showSnap(null); document.querySelector("#snapb")?.classList.toggle("on", snapOn);
  ctx.toast(snapOn ? "Aimant activé" : "Aimant coupé");
}
function toggleTrk(id: TrkId, cap: TrkCap) {
  trk[id][cap] = !trk[id][cap];
  if (cap === "lock" && trk[id].lock) { if (selItem && KIND_TRK[selItem.k] === id) selItem = null; if (id === "act") actSel = new Set(); }
  if (cap === "mute" || cap === "solo") { v.volume = gameVol(); syncAudio(); }
  saveTrk(); drawMaster(); if (tab === "kb" || tab === "fx") renderPanel(); dirty = true;
}
/** Ouvre le panneau de reglages (inspecteur) correspondant a une piste. */
function openInspector(id: TrkId) {
  tab = TRKS.find(t => t.id === id)!.tab;
  if (tab === "kb" && kb.on) { kbSel = true; selItem = null; }
  renderPanel(); dirty = true;
}
/** Points d'aimantation : debut, fin, tete de lecture, bords des sequences et de tous les elements (sauf celui qu'on deplace). */
function snapPoints(skip?: { keys?: Set<string>; acts?: Set<string>; noCursor?: boolean }): number[] {
  const p = skip?.noCursor ? [0, total] : [0, total, cursor];
  segs.forEach((_, i) => p.push(starts[i], starts[i] + lens[i]));
  const add = (k: string, arr: [number, number][]) => arr.forEach(([a, b], i) => { if (!skip?.keys?.has(`${k}:${i}`)) p.push(a, b); });
  add("txt", txts.map(t => [t.s, t.e])); add("stk", stks.map(t => [t.s, t.e])); add("cap", caps.map(t => [t.s, t.e]));
  add("ovl", ovls.map(t => [t.at, t.at + t.len])); add("aud", auds.map(t => [t.at, t.at + t.len])); add("fx", fxs.map(t => [t.s, t.e]));
  if (zone) p.push(zone.a, zone.b);
  for (const a of kbActions(false)) if (!skip?.acts?.has(a.id)) p.push(a.T, a.T + a.len);
  return p;
}
/** Points d'aimantation tries : calcules UNE fois au debut d'un geste (pas a chaque mouvement de souris), puis interroges par recherche dichotomique. */
type Pts = { readonly length: number; readonly [i: number]: number };
const snapSorted = (skip?: Parameters<typeof snapPoints>[0]): Pts => Float64Array.from(snapPoints(skip)).sort();
function nearestIn(pts: Pts, t: number): number {   // O(log n)
  let lo = 0, hi = pts.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pts[m] < t) lo = m; else hi = m; }
  return Math.abs(pts[lo] - t) <= Math.abs(pts[hi] - t) ? pts[lo] : pts[hi];
}
/** Decalage (s) a ajouter pour qu'un des bords `edges` tombe sur un point d'aimantation a moins de `tol` secondes ; 0 si aucun.
 *  Inactif si le magnetisme est coupe ou si Alt est maintenu pendant le geste. */
function snapShift(edges: number[], pts: Pts, tol: number): number {
  if (!snapOn || snapOff || !pts.length) { showSnap(null); return 0; }
  let best = 0, bd = tol, hit: number | null = null;
  for (const ed of edges) { const q = nearestIn(pts, ed), d = q - ed; if (Math.abs(d) < bd) { bd = Math.abs(d); best = d; hit = q; } }
  showSnap(hit); return best;
}
function showSnap(t: number | null) {
  const l = document.querySelector<HTMLElement>("#snapl"); if (!l) return;
  if (t === null) { l.style.display = "none"; return; }
  l.style.display = "block"; l.style.left = `${(t / Math.max(total, 1)) * 100}%`;
}
/** Rognage d'une sequence par ses bords : le contenu reste cale, les sequences suivantes se decalent (ripple). */
function trimSeg(i: number, ns: number, ne: number) {
  const sg = segs[i], old: [number, number] = [sg.s, sg.e], max = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
  const e2 = clamp(ne, 0.2, max), s2 = clamp(ns, 0, e2 - 0.2); sg.s = s2; sg.e = e2; lay();
  if (total > MAXT) { sg.s = old[0]; sg.e = old[1]; lay(); }
}
function bindMaster() {
  const el = $("#mt"); let drag = "", it: { k: Kind; i: number } | null = null, o: [number, number] = [0, 0], o2 = 0, x0 = 0, segI = 0, trd0 = 0, moved = false, grp: { k: Kind; i: number; s: number; e: number }[] = [], pend: Tg | null = null, dup: "" | "wait" | "on" = "", sg0 = { s: 0, e: 0, sp: 1 };
  /** Geste en cours sur la piste Actions : deplacer (mv), rogner le debut (l) ou la fin (r), ou selection par zone (lasso). */
  let ad: { mode: "mv" | "l" | "r" | "lasso"; x0: number; t0: number; base: Set<string>; st: Map<string, { ds: number; len: number; T: number }>; moved: boolean; id: string } | null = null;
  const rect = () => $("#mtr").getBoundingClientRect();
  const tAt = (x: number) => { const r = rect(); return clamp((x - r.left) / r.width, 0, 1) * Math.max(total, 1); };
  let gpts: Pts = new Float64Array(0);   // points d'aimantation du geste en cours
  const tol = () => (snapPx / rect().width) * Math.max(total, 1);
  el.addEventListener("click", e => {
    const t = e.target as HTMLElement, tb = t.closest<HTMLElement>(".tb");
    if (tb) { toggleTrk(tb.dataset.t as TrkId, tb.dataset.tb as TrkCap); return; }
    const hd = t.closest<HTMLElement>(".th .tn, .th .tg");
    if (hd) openInspector((hd.closest(".th") as HTMLElement).dataset.th as TrkId);
  });
  // preset glisse depuis la bibliotheque d'effets : applique a l'endroit du depot (`id` nul = simple survol)
  fxDrop = (x, y, id) => {
    const r = el.getBoundingClientRect(), over = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    showSnap(over && !id ? tAt(x) : null);
    if (over && id) { const T = tAt(x); seekOut(T); applyFxPreset(id, T); }
  };
  el.addEventListener("contextmenu", e => { if ((e.target as HTMLElement).closest("#mtr")) timelineMenu(e, tAt); });
  // Maj+clic etendrait une selection de TEXTE dans la page (et Ctrl+C copierait ce texte au lieu des elements)
  el.addEventListener("mousedown", e => { getSelection()?.removeAllRanges(); if (e.shiftKey) { e.preventDefault(); (document.activeElement as HTMLElement | null)?.blur(); } });
  el.onpointerdown = e => {
    if (e.button !== 0) return;
    const tg = e.target as HTMLElement, b = tg.closest<HTMLElement>(".blk");
    if (!tg.closest("#mtr")) return;
    el.setPointerCapture(e.pointerId);
    const tb = tg.closest<HTMLElement>(".trb");
    const ze = tg.closest<HTMLElement>(".zone .zi, .zone .zo");
    if (ze) { drag = ze.classList.contains("zi") ? "za" : "zb"; gpts = snapSorted(); return; }   // bord de la zone In / Out
    if (tool === "razor" && e.shiftKey) { drag = ""; seekOut(tAt(e.clientX)); cutTargets(true); return; }   // lame + Maj : toutes les pistes
    if (tb && tool !== "razor") {   // badge de transition : clic = selection de la coupe, glisser la poignee = duree
      const i = +tb.dataset.i!; sel = i; selItem = null; msel = new Set([`seg:${i}`]); segI = i; x0 = e.clientX; trd0 = segs[i].trd; tab = "seq";
      if (tg.classList.contains("trh") && !isLocked("seg")) drag = "trd"; else { drag = ""; seekOut(starts[i]); }
      drawMaster(); renderPanel(); dirty = true; return;
    }
    if (tg.closest("#mph")) { drag = "scrub"; scrubbing = true; gpts = snapSorted({ noCursor: true }); return; }   // la barre blanche se saisit directement (sans saut)
    const multi = e.shiftKey || e.ctrlKey || e.metaKey, k0 = b?.dataset.k, row = tg.closest<HTMLElement>("[data-trk]")?.dataset.trk as TrkId | undefined;
    if (b && k0 && isLocked(k0)) { drag = "scrub"; scrubbing = true; gpts = snapSorted({ noCursor: true }); seekOut(tAt(e.clientX)); return; }   // piste verrouillee : seule la tete de lecture bouge
    if (b?.dataset.k === "act" && tool !== "razor") {
      const id = b.dataset.id!, A = new Map(kbActions(false).map(a => [a.id, a] as const));
      if (multi) { if (actSel.has(id)) actSel.delete(id); else actSel.add(id); } else if (!actSel.has(id)) actSel = new Set([id]);
      selItem = null; tab = "kb"; if (!multi) msel = new Set();
      if (actSel.has(id)) {
        const st = new Map<string, { ds: number; len: number; T: number }>();
        for (const sid of actSel) { const a = A.get(sid); if (a) st.set(sid, { ds: actEd[sid]?.ds ?? 0, len: a.len, T: a.T }); }
        ad = { mode: tg.classList.contains("rz") ? "r" : tg.classList.contains("rl") ? "l" : "mv", x0: e.clientX, t0: 0, base: new Set(), st, moved: false, id };
        gpts = snapSorted({ acts: new Set(st.keys()) });
        if (!multi && A.get(id)) seekOut(A.get(id)!.T);
      }
      drawMaster(); renderPanel(); dirty = true; return;
    }
    if (!b && row === "act" && tool !== "razor" && !trk.act.lock) {   // glisser sur la piste vide : selection par zone
      ad = { mode: "lasso", x0: e.clientX, t0: tAt(e.clientX), base: multi ? new Set(actSel) : new Set(), st: new Map(), moved: false, id: "" };
      selItem = null; seekOut(tAt(e.clientX)); return;
    }
    actSel = new Set();
    if (!b && !multi) msel = new Set();
    if (!b || k0 === "gam") { drag = "scrub"; scrubbing = true; gpts = snapSorted({ noCursor: true }); seekOut(tAt(e.clientX)); drawMaster(); if (b && tab !== "fx") { tab = "audio"; renderPanel(); } return; }
    const k = b.dataset.k as string, i = +b.dataset.i!;
    if (tool === "razor") {   // outil Lame : un clic coupe l'element a cet endroit
      seekOut(tAt(e.clientX));
      if (k === "act") { drag = ""; return; }
      selItem = k === "seg" ? null : { k: k as Kind, i }; splitAtCursor();
      drag = ""; return;
    }
    if (multi) {   // Maj / Ctrl + clic : ajoute ou retire de la selection multiple (pas de glisser)
      const key = `${k}:${i}`; if (!msel.size) msel = new Set(k === "seg" ? [`seg:${sel}`] : selItem ? [`${selItem.k}:${selItem.i}`] : []);
      if (msel.has(key)) msel.delete(key); else msel.add(key);
      if (selItem && !msel.has(`${selItem.k}:${selItem.i}`)) selItem = null;
      drawMaster(); dirty = true; return;
    }
    // un element deja dans une selection multiple : on garde la selection (elle se deplace en bloc), un simple clic la reduira a lui
    const edge = tg.classList.contains("rl") || tg.classList.contains("rz"), keep = !edge && msel.size > 1 && msel.has(`${k}:${i}`);
    pend = keep ? { k, i } : null; dup = e.altKey && !edge ? "wait" : "";
    if (!keep) msel = new Set([`${k}:${i}`]);
    if (k === "seg") {
      sel = i; selItem = null; segI = i; x0 = e.clientX; moved = false;
      if (tab !== "fx") tab = "seq";
      if (tg.classList.contains("rl") || tg.classList.contains("rz")) { drag = tg.classList.contains("rl") ? "segrl" : "segrz"; sg0 = { s: segs[i].s, e: segs[i].e, sp: segs[i].speed }; update(); renderPanel(); return; }
      drag = "seg"; update(); seekOut(tAt(e.clientX)); renderPanel(); return;
    }
    it = { k: k as Kind, i }; selItem = it; o = seItem(it.k, i); x0 = e.clientX;
    o2 = it.k === "aud" ? auds[i].src_in : it.k === "ovl" ? ovls[i].src_in : 0;
    drag = tg.classList.contains("rz") ? "rz" : tg.classList.contains("rl") ? "rl" : "mv"; 
    grp = drag !== "mv" ? [] : (keep ? selTargets().filter(x => x.k !== "seg") : [{ k, i }]).map(x => { const [s, e2] = seItem(x.k as Kind, x.i); return { k: x.k as Kind, i: x.i, s, e: e2 }; });
    gpts = snapSorted({ keys: new Set(drag === "mv" && !dup ? grp.map(x => `${x.k}:${x.i}`) : [`${k}:${i}`]) }); moved = false;
    tab = TRKS.find(t => t.id === KIND_TRK[k])!.tab;   // l'element selectionne ouvre ses reglages
    drawMaster(); renderPanel(); dirty = true;
  };
  let altUp = false;   // Alt relache depuis le debut d'une copie
  /** Alt+glisser : les copies prennent la place des originaux dans la selection et suivent la souris ; les originaux ne bougent pas. */
  const startDup = () => {
    dup = "on"; el.classList.add("dup");
    const main = grp.findIndex(x => x.k === it!.k && x.i === it!.i);
    grp = grp.map(x => ({ ...x, i: cloneItem(x.k, x.i) })); saveFx();
    it = { k: grp[main].k, i: grp[main].i }; selItem = { ...it }; msel = new Set(grp.map(x => `${x.k}:${x.i}`)); if (pend) pend = { ...it };
  };
  el.onpointermove = e => {
    if (dup && !e.altKey) altUp = true;
    snapOff = e.altKey && (!dup || altUp);   // Alt en cours de geste : pas d'aimantation ; Alt des le depart = copie, qui reste aimantee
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
      let d = dt; const p = ad.st.get(ad.id);
      if (p) d += snapShift(ad.mode === "r" ? [p.T + p.len + d] : ad.mode === "l" ? [p.T + d] : [p.T + d, p.T + p.len + d], gpts, tol());   // aimantation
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
    if (drag === "scrub") {
      let t = tAt(e.clientX); t += snapShift([t], gpts, tol());   // la tete de lecture s'aimante aux bords des clips et elements
      seekOut(clamp(t, 0, total));
      const r = el.getBoundingClientRect(); if (tz > 1) { if (e.clientX > r.right - 40) el.scrollLeft += 24; else if (e.clientX < r.left + TH_W + 40) el.scrollLeft -= 24; }   // defilement automatique au bord
      return;
    }
    if (drag === "za" || drag === "zb") {
      if (!zone) return; let t = tAt(e.clientX); t += snapShift([t], gpts, tol()); zone = dragZone(zone, drag === "za" ? "a" : "b", t, total); drawMaster(); return;
    }
    if (drag === "trd") {
      const g = segs[segI], dt = ((e.clientX - x0) / rect().width) * Math.max(total, 1), cap = Math.min(TR_MAX, 0.5 * Math.min(lens[segI - 1], lens[segI]));
      g.trd = clamp(Math.round((trd0 + dt) * 20) / 20, 0.05, Math.max(0.05, cap)); lay(); drawMaster(); dirty = true; return;
    }
    if (drag === "seg") { if (Math.abs(e.clientX - x0) > 6) { moved = true; el.classList.add(dup ? "dup" : "moving"); } if (moved && dup) showSnap(nearestEdge(segs, tAt(e.clientX))); return; }
    if (drag === "segrl" || drag === "segrz") {
      const dt = ((e.clientX - x0) / rect().width) * Math.max(total, 1);
      if (drag === "segrz") trimSeg(segI, sg0.s, sg0.e + dt * sg0.sp); else trimSeg(segI, sg0.s + dt * sg0.sp, sg0.e);
      drawMaster(); dirty = true; return;
    }
    if (!drag || !it) return;
    const dt = ((e.clientX - x0) / rect().width) * Math.max(total, 1), pts = gpts;
    if (drag === "mv") {
      if (!moved) { if (Math.abs(e.clientX - x0) < ((dup || pend) ? 4 : 1)) return; moved = true; if (dup === "wait") startDup(); }
      const sh = snapShift([o[0] + dt, o[1] + dt], pts, tol()), d = nudgeBy(grp.map(x => x.s), dt + sh);
      for (const x of grp) moveTo(x.k, x.i, x.s + d); if (grp.some(x => x.k === "fx")) saveFx();
    }
    else if (drag === "rz") { const sh = snapShift([o[1] + dt], pts, tol()); setSE(it.k, it.i, o[0], o[1] + dt + sh); }
    else { const sh = snapShift([o[0] + dt], pts, tol()); trimLeft(it.k, it.i, o[0] + dt + sh, { s: o[0], e: o[1], src: o2 }); }
    drawMaster(); dirty = true;
  };
  el.onpointerup = el.onpointercancel = e => {
    showSnap(null);
    if (pend && !moved && drag) { msel = new Set([`${pend.k}:${pend.i}`]); drawMaster(); dirty = true; }   // simple clic sur un element de la selection
    if (scrubbing) { scrubbing = false; seekOut(cursor); }   // fin du scrub : seek exact
    if (ad) {
      if (ad.mode === "lasso" && !ad.moved) actSel = new Set(ad.base);   // simple clic sur la piste vide : on deselectionne
      saveActEd(); ad = null; drawMaster(); if (tab === "kb") renderPanel(); dirty = true; return;
    }
    if (drag === "segrl" || drag === "segrz") { update(); seekOut(cursor); renderPanel(); }
    else if (drag === "trd") { update(); seekOut(Math.max(0, starts[segI] - 0.2)); renderPanel(); }
    else if (drag === "seg" && moved && dup) { if (e.type === "pointerup") dropCopy(segI, tAt(e.clientX)); }
    else if (drag === "seg" && moved) {   // glisser-deposer : reordonne les sequences (toutes celles de la selection, dans l'ordre)
      const j = segAt(tAt(e.clientX)), mv = new Set([segI, ...(pend ? selTargets().filter(x => x.k === "seg").map(x => x.i) : [])]);
      if (!mv.has(j)) {
        const aim = segs[j], main = segs[segI], grpS = segs.filter((_, i) => mv.has(i)), rest = segs.filter((_, i) => !mv.has(i));
        rest.splice(rest.indexOf(aim) + (j > segI ? 1 : 0), 0, ...grpS); segs = rest; sel = segs.indexOf(main); msel = new Set(grpS.map(x => `seg:${segs.indexOf(x)}`)); update(); seekOut(starts[sel]); renderPanel();
      }
    } else if (drag === "mv" || drag === "rz" || drag === "rl") renderPanel();
    el.classList.remove("moving", "dup"); drag = ""; it = null; moved = false; pend = null; dup = ""; altUp = false; grp = [];
  };
  el.onwheel = e => {   // Ctrl ou Alt + molette : zoom ancre sous la souris (le point pointe reste en place)
    if (!(e.ctrlKey || e.altKey)) return;
    e.preventDefault();
    const r0 = rect(), frac = (e.clientX - r0.left) / r0.width; setTz(tz * (e.deltaY < 0 ? 1.25 : 0.8));
    const r1 = rect(); el.scrollLeft += r1.left + frac * r1.width - e.clientX;
  };
  // rendu limite a la zone visible : on redessine quand la fenetre sort de la plage deja construite (marge d'une demi-fenetre)
  let rafS = 0;
  el.addEventListener("scroll", () => {
    if (tz <= 1 || rafS) return;
    rafS = requestAnimationFrame(() => { rafS = 0; const [a, c] = viewT(); if (a < built[0] || c > built[1]) drawMaster(); });
  }, { passive: true });   // Ctrl ou Alt + molette = zoom de la timeline
}
const tcode = (t: number) => { const f = Math.floor(Math.max(0, t) * 60), ff = f % 60, s2 = Math.floor(f / 60), p = (n: number) => String(n).padStart(2, "0"); return `${p(Math.floor(s2 / 3600))}:${p(Math.floor(s2 / 60) % 60)}:${p(s2 % 60)}:${p(ff)}`; };
const phC = { l: "", t: "", c: "" };   // derniere valeur ecrite : on ne touche au DOM que si elle change
function playhead() {
  const ph = document.querySelector<HTMLElement>("#mph"), l = `${clamp((cursor / Math.max(total, 1)) * 100, 0, 100)}%`; if (ph && l !== phC.l) { phC.l = l; ph.style.left = l; }
  const t = document.querySelector<HTMLElement>("#etime"), tt = `${fmt1(cursor)} / ${fmt1(total)}`; if (t && tt !== phC.t) { phC.t = tt; t.textContent = tt; }
  const tcEl = document.querySelector<HTMLElement>("#tcode"), tc2 = tcode(cursor); if (tcEl && tc2 !== phC.c) { phC.c = tc2; tcEl.textContent = tc2; }
  const mtr = document.querySelector<HTMLElement>("#mtr");
  if (tz > 1 && (!v.paused || (shut?.rate ?? 0) < 0) && mtr) {   // la timeline suit la lecture quand elle est zoomee
    const mt = $("#mt"), x = (cursor / Math.max(total, 1)) * mtr.offsetWidth + TH_W;
    if (x < mt.scrollLeft + 90 || x > mt.scrollLeft + mt.clientWidth - 30) mt.scrollLeft = Math.max(0, x - mt.clientWidth * 0.3);
  }
}
function deleteItem() {
  if (!selItem) return; const { k, i } = selItem;
  if (k === "txt") txts.splice(i, 1); else if (k === "stk") stks.splice(i, 1); else if (k === "cap") caps.splice(i, 1);
  else if (k === "fx") { fxs.splice(i, 1); saveFx(); }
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
let detecting = false;
async function detect() {
  if (detecting) return; detecting = true; ctx.toast("Analyse de l'audio…");
  const ses = session;
  try { const p = await invoke<number[]>("detect_peaks", { video: g.video }); if (!alive || session !== ses) return void (detecting = false); peaks = p; update(); ctx.toast(peaks.length ? `${peaks.length} moments forts détectés` : "Aucun pic audio marqué détecté"); }
  catch (e) { ctx.toast("Analyse impossible : " + String(e)); }
  detecting = false;
}

/* ================= mediatheque (import local : MP4 / MOV / WebM / MP3 / WAV) ================= */
const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const kindOf = (p: string): "video" | "audio" | null => { const x = (p.split(".").pop() ?? "").toLowerCase(); return VEXT.includes(x) ? "video" : AEXT.includes(x) ? "audio" : null; };
const mkAudio = (p: string) => { const el = new Audio(videoUrl(p)); el.preload = "auto"; return el; };
const mkVideo = (p: string) => { const el = document.createElement("video"); el.src = videoUrl(p); el.preload = "auto"; el.playsInline = true; el.onseeked = () => { dirty = true; }; el.onloadeddata = () => { dirty = true; }; return el; };
/** Duree (0 = inconnue) et lisibilite dans l'apercu. Une video HEVC peut s'ouvrir avec son seul son : sans image, elle n'est pas lisible. */
function probeMedia(p: string, kind: string): Promise<{ dur: number; ok: boolean }> {
  return new Promise(res => {
    const el = kind === "video" ? document.createElement("video") : new Audio();
    el.preload = "metadata"; el.onloadedmetadata = () => res({ dur: isFinite(el.duration) ? el.duration : 0, ok: !(el instanceof HTMLVideoElement) || el.videoWidth > 0 }); el.onerror = () => res({ dur: 0, ok: false }); el.src = videoUrl(p);
  });
}
const saveLib = () => localStorage.setItem("vlib", JSON.stringify(lib));
/** `bad` recoit les fichiers que l'apercu ne sait pas lire. Un media deja present est relu : son fichier a pu etre remplace depuis. */
async function addToLib(path: string, bad: Lib[]): Promise<Lib | null> {
  const kind = kindOf(path); if (!kind) return null;
  const m = await probeMedia(path, kind); let item = lib.find(l => l.path === path);
  if (!item) lib.push(item = { path, name: base(path), kind, dur: m.dur || 60 }); else if (m.dur) item.dur = m.dur;
  if (!m.ok) bad.push(item);
  saveLib(); return item;
}
/** Ajoute un fichier a la mediatheque enregistree, meme editeur ferme (page « Enregistrer »). `ok` : lisible dans l'apercu. null : format non gere. */
export async function addToMediaLibrary(path: string): Promise<{ added: boolean; ok: boolean } | null> {
  const kind = kindOf(path); if (!kind) return null;
  const m = await probeMedia(path, kind);
  if (!alive) { try { const l = JSON.parse(localStorage.getItem("vlib") ?? "[]"); lib = Array.isArray(l) ? l : []; } catch { lib = []; } }   // relue apres l'attente : elle a pu changer
  const old = lib.find(l => l.path === path); if (!old) lib.push({ path, name: base(path), kind, dur: m.dur || 60 }); else if (m.dur) old.dur = m.dur;
  saveLib(); if (alive && tab === "media") renderPanel();
  return { added: !old, ok: m.ok };
}
const badMsg = (bad: Lib[]) => `${bad.length > 1 ? `${bad.length} fichiers illisibles` : `« ${bad[0].name} » est illisible`} dans l'aperçu. ${bad.some(l => l.kind === "video") ? "Dépose la vidéo dans Vidéos\\LoLClip\\Clips : elle sera convertie en MP4, puis importe ce MP4." : "Fichier abîmé ou format non géré : essaie un autre MP3 ou WAV."}`;
async function importPaths(paths: string[]) {
  const bad: Lib[] = []; let n = 0; for (const p of paths) { if (await addToLib(p, bad)) n++; }
  if (!n) return ctx.toast("Format non pris en charge (MP4, MOV, WebM, MP3, WAV…).");
  ctx.toast(bad.length ? badMsg(bad) : `${n} fichier(s) importé(s) dans la médiathèque`); if (tab === "media") renderPanel();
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

/* ================= presets de montage : un clic = recette complete ================= */
const montEnv = (): MEnv => ({
  events: g.events as unknown as MEvent[], duration: dur(), champion: g.champion, maxTotal: MAXT, maxSegs: 30,
  labelOf: e => label(g, e as never).title, fxDef: k => (k in FXD ? FXD[k as FxKind] : null), transOk: k => TRANS.some(t => t[0] === k),
});
const montState = (): MState => ({ segs: structuredClone(segs), fxs: structuredClone(fxs), txts: structuredClone(txts), caps: structuredClone(caps), look, loud, aspect: asp, layout, kb: { on: kb.on, scale: kb.scale } });
function setLayoutTo(l: Layout) { layout = l; active = "A"; resetBoxes(); selectedLayer = layout === "blur" ? "gameplay" : null; buildBoxes(); saveComposition(); dirty = true; }
/** Ce dont le pipeline (autoassemble.ts) a besoin : sonde ffmpeg, lecture du score a l'ecran, silences, catalogues de l'editeur. */
let reading: Promise<unknown> = Promise.resolve();
export const autoDeps: Deps = {
  ready: video => invoke<string>("mp4_ensure", { video, repair: false }),
  probe: video => invoke<MediaInfo>("media_info", { video }),
  readEvents: (c, d) => {   // une lecture d'ecran a la fois : un lot de clips attend son tour au lieu d'echouer
    const r = reading.catch(() => { /* la lecture precedente a deja signale son echec */ }).then(async () => (await readScreen(c.id, c.video, [[0, d]], loadData(c.id) ?? emptyData())).events);
    reading = r; return r;
  },
  sound: async (video, db, min, d) => {
    const out: [number, number][] = []; let t = 0;
    for (const [a, b] of await invoke<[number, number][]>("silences", { video, db, min })) { if (a > t) out.push([t, Math.min(a, d)]); t = Math.max(t, b); }
    if (t < d) out.push([t, d]);
    return out;
  },
  signals: (video, spans) => invoke<Signals>("signals", { video, spans }), beats: async path => (await invoke<{ beats: number[] }>("music_beats", { path })).beats,
  flashes: c => flashTimes(c as unknown as EdGame, loadData(c.id)),
  labelOf: (c, e) => label(c as never, e as never).title, fxDef: k => fxDefaults(k), transOk: k => transKnown(k),
  store: { get: k => localStorage.getItem(k), set: (k, x) => localStorage.setItem(k, x) },
};
/** Vrai si le preset a besoin de mesurer la video avant (pilote, choix automatique, reperes du son ou de la musique). */
const needsAnalysis = (p: MontagePreset) => p.id === AUTO_ID || ((!!p.auto?.pilot || p.fx.some(r => isCue(r.on))) && !(p.cut.on && p.cut.scope === "range"));
let lastPlan: MontagePlan | null = null, thinking = false;
/** Applique un preset a la demande. Avec analyse : meme chemin que le montage automatique, donc meme resultat. */
async function applyMont(p: MontagePreset): Promise<boolean> {
  if (!needsAnalysis(p)) return runMontage(p);
  if (thinking) { ctx.toast("Analyse déjà en cours…"); return false; }
  const ses = session, still = () => alive && session === ses; thinking = true; ctx.toast(`🤖 « ${p.name} » : analyse de ta vidéo…`);
  try {
    if (!ownEvents.length && !isLong(dur())) await readScreenNow(); if (!still()) return false;
    const plan = await autoAssemble({ ...g, duration: dur(), events: g.events } as unknown as ClipRef, p, autoDeps, { cancelled: () => !still() });
    if (!still() || !runPlan(plan)) return false;
    if (p.export) void exportNow(); return true;
  } catch (e) { if (still()) ctx.toast("Montage : " + String(e).replace(/^\w*(Error|Cancelled): /, "")); return false; }
  finally { thinking = false; }
}
/** Applique un preset de montage au montage en cours, sans analyse. Faux si rien n'a ete applique. */
function runMontage(p: MontagePreset): boolean {
  if (!alive) return false;
  const env = montEnv(), r = applyMontage(p, montState(), env), all: [number, number] = [Math.min(...segs.map(x => x.s)), Math.max(...segs.map(x => x.e))];
  if (p.auto?.fallback === "silence" && !env.sound && (!p.cut.on || !planCut(p.cut, env.events, env.duration, all, env.maxTotal, env.maxSegs).spans.length))
    r.notes.push("Silences non coupés ici : passe par l'auto-montage (onglet Presets du menu)");
  return applyResult(p, r);
}
/** Plan deja construit (autoassemble.ts) : son etat est pris tel quel, les effets, textes et sous-titres poses a la main sont gardes. */
function runPlan(plan: MontagePlan): boolean {
  if (!alive) return false;
  const st = structuredClone(plan.state), d = dur(), mine = <T extends { tag?: string }>(a: T[]) => structuredClone(a.filter(x => x.tag !== MONT));
  st.fxs = [...mine(fxs), ...st.fxs]; st.txts = [...mine(txts), ...st.txts]; st.caps = [...mine(caps), ...(st.caps ?? [])].sort((a, b) => a.s - b.s);
  for (const x of st.segs) if (x.e > d && d - x.s >= 0.2) x.e = d;   // duree lue par ffmpeg et par le lecteur : quelques millisecondes d'ecart
  if (!applyResult(plan.preset, { state: st, notes: plan.notes.slice(), stats: plan.stats, export: false })) return false;
  lastPlan = plan; return true;
}
/** Pose un resultat de montage : un seul pas d'annulation (Ctrl+Z), version de securite « Avant preset », puis resume. */
function applyResult(p: MontagePreset, r: MResult): boolean {
  if (!alive || exporting) return false;
  if (p.cut.on && isLocked("seg")) { ctx.toast("La piste Vidéo est verrouillée : déverrouille-la pour appliquer ce preset."); return false; }
  v.pause(); checkpoint();
  if (!quiet) void snapNow("safety", `Avant preset « ${p.name} »`).catch(() => { /* la version de securite est un plus */ });
  const s = r.state;
  if (p.format.on) { if (s.aspect !== asp) setAspect(s.aspect); if (s.layout !== layout) setLayoutTo(s.layout as Layout); }
  segs = s.segs as Seg[]; fxs = s.fxs as Fx[]; txts = s.txts as Txt[]; caps = s.caps ?? caps; look = lookOf(s.look); loud = loudOf(s.loud);
  if (p.frame) {
    if (p.frame.asp === asp && p.frame.layout === layout) applyPreset({ name: "", ...p.frame });
    else r.notes.push("Cadrage du preset ignoré : son format ou sa mise en page a changé (« Actualiser » dans le preset)");
  }
  if (p.actions.on) { kb.on = s.kb.on; kb.scale = s.kb.scale; }
  if (p.overlay) { const { cats, ...look } = p.overlay; kb = { ...kb, ...look, cats: { ...kb.cats, ...cats } }; actsCache = null; }
  if (p.actions.on || p.overlay) saveKb();
  lay();
  setMusic(p.music);
  sel = 0; selItem = null; msel = new Set(); saveFx(); lay(); update(); seekOut(0); renderPanel(); drawMaster(); dirty = true;
  checkpoint();   // tout le preset = une seule etape d'annulation
  ctx.toast(`Preset « ${p.name} » appliqué : ${segs.length} séquence${segs.length > 1 ? "s" : ""} · ${total.toFixed(1)} s · ${r.stats.fx} effet${r.stats.fx > 1 ? "s" : ""}${r.notes.length ? " — " + r.notes.join(" ; ") : ""} (Ctrl+Z pour annuler)`);
  if (r.export) void exportNow();
  return true;
}
/** Musique du preset : posee en boucle sur toute la duree (remplace celle d'un preset precedent ; les autres pistes ne bougent pas). */
function setMusic(m: PMusic | undefined) {
  auds.filter(a => a.tag === MONT).forEach(a => a.el.pause());
  auds = auds.filter(a => a.tag !== MONT);
  if (!m || total <= 0) return;
  const len = m.dur > 0.5 ? m.dur : total;
  for (let at = 0; at < total - 0.3 && auds.length < 40; at += len)
    auds.push({ tag: MONT, path: m.path, name: m.name, at, src_in: 0, len: Math.min(len, total - at), fdur: len, vol: m.vol, fi: at === 0 ? 0.4 : 0, fo: at + len >= total ? Math.min(1.5, total - at) : 0, duck: true, el: mkAudio(m.path) });
}
const currentFrame = (): PFrame => ({ layout, asp, A: { ...boxes.A }, B: { ...boxes.B }, pipTop, pipRatio, rects: { gameplay: { ...rects.gameplay }, background: { ...rects.background } }, bgCrop: { ...bgCrop }, blurSigma });
const currentOverlay = (): POverlay => ({ x: kb.x, y: kb.y, orient: kb.orient, gap: kb.gap, opacity: kb.opacity, dur: kb.dur, hist: kb.hist, rc: kb.rc, letters: kb.letters, cats: { ...kb.cats } });
const pickMusic = () => pickMusicFile(m => ctx.toast(m));
const montHost: MHost = {
  apply: p => void applyMont(p), toast: m => ctx.toast(m), frame: currentFrame, overlay: currentOverlay, pickMusic,
  capture: name => {
    const music = auds.find(a => !a.off);
    return { ...captureStyle(montState(), { events: montEnv().events, duration: dur() }, name), frame: currentFrame(), overlay: currentOverlay(), ...(music ? { music: { path: music.path, name: music.name, dur: music.fdur, vol: music.vol } } : {}),
      ...(look !== "none" || loud ? { auto: { ...defaultAuto(), look, loud, captions: caps.some(c => c.tag === MONT) } } : {}) };
  },
  fxList: fxCatalog, transList: transCatalog, cat: { fx: k => fxDefaults(k), trans: k => transKnown(k) }, changed: () => registerEditorCmds(), redraw: () => renderPanel(),
};
/** Menu rapide de la barre du haut : un preset = un clic. */
function montMenu(e: MouseEvent) {
  const list = listPresets();
  contextMenu(e, [...list.map(p => ({ label: `${p.isFavorite ? "★ " : ""}${p.ico}  ${p.name}`, hint: getAuto() === p.id ? "auto" : undefined, run: () => void applyMont(p) })), { sep: true, label: "" },
    ...(lastPlan ? [{ label: "Rapport du dernier montage auto…", run: () => reportSheet(lastPlan!) }] : []), { label: "Gérer mes presets…", run: () => { tab = "pre"; resetMontageUi(); renderPanel(); } }]);
}

/* ---- montage en un geste : lire la video (sorts, score), appliquer le preset, exporter ---- */
export interface AutoMontage { preset: MontagePreset; export: boolean; /** Plan deja construit (autoassemble.ts) : ouvert tel quel. */ plan?: MontagePlan; /** Element de la file (renderqueue.ts) a completer. */ itemId?: number }
/** Catalogues d'effets et de transitions, et choix d'une musique : pour l'onglet Presets et le montage automatique. */
export function fxCatalog(): [string, string][] { return (Object.entries(FXD) as [FxKind, FxDef][]).map(([k, d]) => [k, `${d.ico} ${d.name}`]); }
export function transCatalog(): [string, string][] { return [...TRANS, [TR_MIXED, "Variées (alternées)"]]; }
export const fxDefaults = (k: string) => (k in FXD ? FXD[k as FxKind] : null);
export const transKnown = (k: string) => TRANS.some(t => t[0] === k);
export async function pickMusicFile(toast: (m: string) => void): Promise<PMusic | null> {
  const p = await open({ multiple: false, filters: [{ name: "Audio", extensions: AEXT }] });
  if (typeof p !== "string") return null;
  const d = (await probeMedia(p, "audio")).dur;
  if (!d) { toast("Ce fichier audio est illisible."); return null; }
  return { path: p, name: p.split(/[\\/]/).pop() ?? p, dur: d, vol: 0.5 };
}
async function autoMontage({ preset, export: doExport, plan, itemId }: AutoMontage) {
  const ses = session, still = () => alive && session === ses;
  let stop = false, over = false;
  const host = $("#ed");
  host.querySelector("#autom")?.remove();
  host.insertAdjacentHTML("afterbegin", `<div id="autom" class="autom" role="status"><b>⚡ Montage auto</b><span class="am"></span><span class="sp"></span><button class="btn s">Arrêter</button></div>`);
  const box = host.querySelector<HTMLElement>("#autom")!, say = (m: string) => { box.querySelector(".am")!.textContent = `${preset.name} — ${m}`; };
  box.querySelector("button")!.addEventListener("click", () => { if (over) return; stop = true; scrStop = true; cancelScan(); if (still()) cancelExport(); box.remove(); });
  const done = () => { if (box.isConnected) box.remove(); };
  if (plan) {   // tout est deja calcule : le montage s'affiche tout de suite, la lecture qui suit ne sert qu'a la frise d'actions
    say("montage avec ton preset…");
    if (!runPlan(plan)) return done();
    say("lecture de ta vidéo (sorts et score)…");
  } else {
    if (g.duration <= SHORT_VIDEO) { segs = [{ ...segs[0], s: 0, e: Math.min(g.duration, MAXT) }]; sel = 0; lay(); update(); drawMaster(); }
    if (!ownEvents.length || g.duration <= SHORT_VIDEO) { say("lecture de ta vidéo (sorts et score)…"); await readScreenNow(); }   // longue partie enregistree : seules les sequences du montage seront lues
    if (!still() || stop) return done();
    if (g.duration > SHORT_VIDEO && preset.cut.on && !planCut(preset.cut, montEnv().events, dur(), [0, dur()], MAXT, 30).spans.length) {
      done(); return ctx.toast("Montage auto : aucun moment fort trouvé dans cette partie. Choisis les passages à la main, puis applique ton preset.");
    }
    say("montage avec ton preset…");
    await applyMont({ ...preset, export: false }); if (!still() || stop) return done();
  }
  await readScreenNow();   // partie complete : les nouvelles sequences sont lues avant l'export
  if (!still() || stop) return done();
  if (!doExport) return done();
  say("export de la vidéo…");
  await new Promise(res => window.setTimeout(res, 100));   // l'apercu est a jour avant de calculer l'overlay
  const out = still() && !stop ? await exportNow(itemId) : null;
  if (!still()) return;
  if (out) { over = true; box.querySelector("b")!.textContent = "✅ Montage auto terminé"; say("ta vidéo est prête."); if (lastPlan) { const b = document.createElement("button"); b.className = "btn s"; b.textContent = "Rapport"; b.onclick = () => { if (lastPlan) reportSheet(lastPlan); }; box.insertBefore(b, box.querySelector("button")); } box.querySelector<HTMLElement>("button:last-of-type")!.textContent = "Fermer"; box.querySelector("button:last-of-type")!.addEventListener("click", () => box.remove()); }
  else done();
}

/* ---- export groupe : prepare la demande d'export d'un montage sans l'exporter ---- */
/** Prevenu quand la video est chargee (ou illisible), a la place du montage habituel. */
let onLoad: ((ok: boolean) => void) | null = null;
export interface PrepJob { game: EdGame; /** Plan du montage auto… */ plan?: MontagePlan; /** …ou version enregistree. */ json?: string; say(m: string): void; cancelled(): boolean }
/** Ouvre le montage, le laisse se construire comme d'habitude, copie la demande d'export puis referme. Les reglages et retouches memorises (cadrage, overlay, effets, actions)
 *  sont remis exactement comme avant : preparer un lot ne change rien a ce que tu retrouveras dans l'editeur. */
export async function prepareExport(j: PrepJob): Promise<{ video: string; spec: unknown }> {
  if (alive) throw new Error("Ferme l'éditeur, puis réessaie.");
  const keys = ["vasp", "vkb", ...["vcomp:", "vacts:", "vfx:", "vtrk:"].map(k => k + j.game.id)], kept = keys.map(k => [k, localStorage.getItem(k)] as const);
  let why = "", timer = 0; quiet = true;
  let ses = -1; const stop = () => { if (j.cancelled()) throw new Error("Annulé"); if (!alive || session !== ses) throw new Error("Préparation interrompue : réessaie"); };   // un autre montage a pris la place
  try {
    if (j.json) {   // une version ne contient pas son format : c'est celui de la derniere composition de cette video
      try { const a = JSON.parse(localStorage.getItem(`vcomp:${j.game.id}`) ?? "null")?.asp; if (typeof a === "string") localStorage.setItem("vasp", a); } catch { /* format actuel */ }
    }
    j.say("Ouverture de la vidéo…");
    await new Promise<void>((ok, ko) => {
      const t0 = Date.now(); onLoad = y => { onLoad = null; if (y) ok(); else ko(new Error("Vidéo introuvable ou illisible")); };
      openEditor({ ...j.game }, { toast: m => { why = m; }, back() { /* rien derriere */ } }); ses = session;
      timer = window.setInterval(() => { if (j.cancelled()) { scrStop = true; cancelScan(); ko(new Error("Annulé")); } else if (onLoad && Date.now() - t0 > 30_000) ko(new Error("La vidéo met trop de temps à s'ouvrir")); }, 200);
    });
    stop(); j.say("Montage…");
    if (j.plan ? !runPlan(j.plan) : !applyProject(j.json ?? "")) throw new Error(why || "Montage illisible ou incompatible");
    j.say("Lecture des sorts…");
    await Promise.all([readScreenNow(), Promise.race([kbReady, new Promise(res => window.setTimeout(res, 8000))])]);   // icones des sorts : 8 s au plus, hors ligne on fait sans
    stop(); await new Promise(res => window.setTimeout(res, 100)); stop();
    if (total > MAXT) throw new Error(`Montage trop long : ${MAXT} s maximum`);
    if (total < 1) throw new Error("Montage trop court : 1 s minimum");
    return { video: g.video, spec: await buildSpec() };
  } finally {
    clearInterval(timer); onLoad = null; if (session === ses) closeEditor();
    for (const [k, x] of kept) { try { if (x === null) localStorage.removeItem(k); else localStorage.setItem(k, x); } catch { /* stockage indisponible */ } }
    quiet = false;
  }
}

/* ================= panneaux ================= */
const row = (l: string, inner: string) => `<div class="srow"><span>${l}</span>${inner}</div>`;
const opts = (list: [string, string][], cur: string) => list.map(([v2, l]) => `<option value="${v2}"${v2 === cur ? " selected" : ""}>${l}</option>`).join("");
/** Etat replie / deplie des groupes (garde d'un affichage a l'autre) : cle = onglet + titre. */
const foldState = new Map<string, boolean>();
/** Allege le panneau SANS retirer de fonction : les longues explications deviennent un « Aide » replie, et chaque groupe titre se replie.
 *  Les elements sont DEPLACES (pas recrees) : les ecouteurs deja poses restent valides. `data-fold="closed"` = replie par defaut. */
function tidyPanel(pn: HTMLElement) {
  pn.querySelectorAll<HTMLElement>("p.hint").forEach(p => {
    if ((p.textContent ?? "").trim().length < 70 || p.closest("details")) return;
    const d = document.createElement("details"), sm = document.createElement("summary"); d.className = "hlp"; sm.textContent = "Aide"; sm.title = "Afficher / masquer l'explication";
    p.replaceWith(d); d.append(sm, p);
  });
  pn.querySelectorAll<HTMLElement>(":scope > .grp").forEach(gp => {
    const h = gp.firstElementChild as HTMLElement | null; if (!h || !h.classList.contains("lbl") || gp.children.length < 3) return;
    const key = `${tab}:${(h.textContent ?? "").replace(/\d+/g, "#").trim().slice(0, 40)}`, d = document.createElement("details"), sm = document.createElement("summary"), body = document.createElement("div");
    d.className = "fold " + gp.className; body.className = "fb"; d.open = foldState.get(key) ?? gp.dataset.fold !== "closed";
    sm.append(h); [...gp.children].forEach(c => body.append(c)); d.append(sm, body); gp.replaceWith(d);
    d.addEventListener("toggle", () => foldState.set(key, d.open));
  });
}
let lastTab = "";
function renderPanel() {
  document.querySelectorAll<HTMLElement>("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === tab));
  if (tab !== lastTab) { lastTab = tab; $("#pn").scrollTop = 0; }   // nouvel onglet : on repart du haut
  const ptl = document.querySelector("#ptl"); if (ptl) ptl.textContent = TABS.find(t => t[0] === tab)?.[1] ?? "";
  const pn = $("#pn");
  if (tab === "pre") panelMontage(pn, montHost); else if (tab === "seq") panelSeq(pn); else if (tab === "layout") panelLayout(pn); else if (tab === "media") panelMedia(pn); else if (tab === "text") panelText(pn); else if (tab === "kb") panelKb(pn); else if (tab === "fx") panelFx(pn);
  else if (tab === "audio") panelAudio(pn); else if (tab === "caps") panelCaps(pn); else panelStyle(pn);
  tidyPanel(pn);
}
const sl = (f: string, k: string, label: string, min: number, max: number, val: number, u: string) =>
  row(`${label} : <b>${Math.round(val)} ${u}</b>`, `<input type="range" data-f="${f}" data-k="${k}" min="${min}" max="${max}" value="${Math.round(val)}">`);
function panelSeq(pn: HTMLElement) {
  const sg = segs[sel];
  pn.innerHTML = `<div class="grp"><div class="lbl">Séquences (${segs.length})</div>
    <div class="sgl">${segs.map((s, i) => `<button class="sgc${i === sel ? " on" : ""}" data-i="${i}"><b>${i + 1}</b><span>${fmt1(s.s)} → ${fmt1(s.e)}</span><small>${s.speed}× · ${lens[i].toFixed(1)} s</small></button>`).join("")}</div>
    <div class="edrow fill4"><button class="btn s" id="mvl">◀ Avant</button><button class="btn s" id="mvr">Après ▶</button><button class="btn s" id="dup">Dupliquer</button><button class="btn s" id="rmv">Supprimer</button></div>
    <p class="hint">L'ordre de la liste est l'ordre du montage : « Avant » et « Après » déplacent la séquence choisie.</p></div>
    <div class="grp"><div class="lbl">Séquence ${sel + 1}</div>
    ${row("Vitesse", `<select id="spd">${SPEEDS.map(x => `<option value="${x}"${x === sg.speed ? " selected" : ""}>${x === 1 ? "Normale" : x < 1 ? `Ralenti ${x}×` : `Accéléré ${x}×`}</option>`).join("")}</select>`)}
    ${row(`Zoom : <b id="zv">${Math.round(sg.zoom * 100)} %</b>`, `<input id="zm" type="range" min="100" max="250" value="${Math.round(sg.zoom * 100)}">`)}
    ${row("Zoom progressif", `<input id="za" type="checkbox"${sg.anim ? " checked" : ""}>`)}
    ${sel > 0 ? row("Transition d'entrée", `<select id="tr">${opts(TRANS, sg.tr)}</select>`) + row(`Durée : <b id="tv">${sg.trd.toFixed(2)} s</b>`, `<input id="td" type="range" min="10" max="150" value="${Math.round(sg.trd * 100)}">`) : ""}
    ${row("Zoom dynamique", `<input id="zfo" type="checkbox"${sg.zf ? " checked" : ""}>`)}
    ${sg.zf ? sl("zf", "z0", "Zoom début", 100, 400, sg.zf.z0 * 100, "%") + sl("zf", "z1", "Zoom fin", 100, 400, sg.zf.z1 * 100, "%") + sl("zf", "fx", "Point focal X", 0, 100, sg.zf.fx * 100, "%") + sl("zf", "fy", "Point focal Y", 0, 100, sg.zf.fy * 100, "%") + row("Easing", `<select id="zfe">${opts([["io", "Ease in-out"], ["lin", "Linéaire"]], sg.zf.ease)}</select>`) : ""}
    ${row("Spotlight", `<input id="spo" type="checkbox"${sg.sp ? " checked" : ""}>`)}
    ${sg.sp ? sl("sp", "x", "Position X", 0, 100, sg.sp.x * 100, "%") + sl("sp", "y", "Position Y", 0, 100, sg.sp.y * 100, "%") + sl("sp", "r", "Rayon", 2, 100, sg.sp.r * 100, "%") + sl("sp", "dim", "Assombrissement", 0, 95, sg.sp.dim * 100, "%") + sl("sp", "feather", "Bords adoucis", 0, 100, sg.sp.feather * 100, "%") : ""}
    <p class="hint">Astuce punch-in : scinde la séquence autour de l'action (${key1("e.cut")}), puis donne un zoom à la partie centrale. Ralenti : choisis une vitesse &lt; 1.</p></div>`;
  pn.querySelectorAll<HTMLElement>(".sgc").forEach(b => (b.onclick = () => { sel = +b.dataset.i!; update(); seekOut(starts[sel]); renderPanel(); }));
  $("#mvl").onclick = () => moveSeg(-1); $("#mvr").onclick = () => moveSeg(1); $("#dup").onclick = dupSeg; $("#rmv").onclick = () => { selItem = null; deleteSel(); };
  const apply = (p: Partial<Seg>) => { if (setSeg(sel, p)) { drawMaster(); drawOverview(); drawBounds(); $("#tot").textContent = `${total.toFixed(1)} s`; dirty = true; } else renderPanel(); };
  const spd = $<HTMLSelectElement>("#spd"); spd.onchange = () => { apply({ speed: Number(spd.value) }); renderPanel(); seekOut(cursor); };
  const zm = $<HTMLInputElement>("#zm"); zm.oninput = () => { $("#zv").textContent = zm.value + " %"; apply({ zoom: Number(zm.value) / 100 }); };
  const za = $<HTMLInputElement>("#za"); za.onchange = () => apply({ anim: za.checked });
  $<HTMLInputElement>("#zfo").onchange = e => setFocus(sel, "zf", (e.target as HTMLInputElement).checked);
  $<HTMLInputElement>("#spo").onchange = e => setFocus(sel, "sp", (e.target as HTMLInputElement).checked);
  const ze = document.querySelector<HTMLSelectElement>("#zfe"); if (ze) ze.onchange = () => { segs[sel].zf = clampZf({ ...segs[sel].zf, ease: ze.value as Zf["ease"] }) ?? undefined; dirty = true; };
  pn.querySelectorAll<HTMLInputElement>("input[data-f]").forEach(inp => inp.oninput = () => {
    const k = inp.dataset.f as "zf" | "sp", key = inp.dataset.k!, g = segs[sel], v2 = Number(inp.value) / 100;
    if (k === "zf") g.zf = clampZf({ ...g.zf, [key]: v2 }) ?? undefined; else g.sp = clampSp({ ...g.sp, [key]: v2 }) ?? undefined;
    const o = inp.parentElement?.querySelector("b"); if (o) o.textContent = Math.round(Number(inp.value)) + " %"; dirty = true;
  });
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
    <label>Opacité <b>${Math.round(opOf(o) * 100)} %</b><input type="range" min="0" max="100" step="5" value="${Math.round(opOf(o) * 100)}" data-f="op"></label>
    <label>Volume <b>${Math.round(o.vol * 100)} %</b><input type="range" min="0" max="200" value="${Math.round(o.vol * 100)}" data-f="vol"></label></div>`).join("")
    || `<p class="hint">Ajoute une vidéo depuis la médiathèque. Glisse-la sur l'aperçu pour la placer, molette = taille.</p>`;
  ol.querySelectorAll<HTMLElement>(".au").forEach(r => {
    const i = +r.dataset.i!, o = ovls[i];
    (r.querySelector(".x") as HTMLElement).onclick = () => { selItem = { k: "ovl", i }; deleteItem(); };
    r.querySelectorAll<HTMLInputElement>("input").forEach(inp => (inp.oninput = inp.onchange = () => {
      const f = inp.dataset.f!, val = Number(inp.value);
      if (f === "at") o.at = Math.max(0, val); else if (f === "len") o.len = clamp(val, 0.3, Math.max(0.3, o.fdur - o.src_in));
      else if (f === "w") { o.w = val / 100; (inp.previousElementSibling as HTMLElement).textContent = inp.value + " %"; }
      else if (f === "op") { o.op = opVal(val / 100); (inp.previousElementSibling as HTMLElement).textContent = inp.value + " %"; }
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
    <label class="szr">Taille <b>${o.it.size}</b><input type="range" data-f="size" min="${SIZES[o.k as Sized].min}" max="${SIZES[o.k as Sized].max}" value="${o.it.size}" title="${withKeys("s.big", "Taille")}"></label>
    <label class="szr">Opacité <b>${Math.round(opOf(o.it) * 100)} %</b><input type="range" data-f="op" min="0" max="100" step="5" value="${Math.round(opOf(o.it) * 100)}" title="${withKeys("s.opup", "Opacité")}"></label></div>`).join("");
  l.querySelectorAll<HTMLElement>(".cr").forEach(r => {
    const k = r.dataset.k as Kind, i = +r.dataset.i!, it = (k === "txt" ? txts[i] : stks[i]);
    (r.querySelector(".pick") as HTMLElement).onclick = () => { selItem = { k, i }; seekOut(Math.min(total - 0.05, it.s)); drawMaster(); overlayRows(pn); };
    (r.querySelector(".x") as HTMLElement).onclick = () => { selItem = { k, i }; deleteItem(); };
    r.querySelectorAll<HTMLInputElement>("input.n").forEach(inp => (inp.onchange = () => { const f = inp.dataset.f as "s" | "e"; it[f] = Math.max(0, Number(inp.value)); if (it.e <= it.s) it.e = it.s + 0.5; drawMaster(); dirty = true; }));
    r.querySelectorAll<HTMLInputElement>(".szr input").forEach(inp => (inp.oninput = () => {
      const val = Number(inp.value), op = inp.dataset.f === "op"; if (op) it.op = opVal(val / 100); else it.size = val;
      (inp.previousElementSibling as HTMLElement).textContent = op ? `${val} %` : String(val); if (op) drawMaster(); dirty = true;
    }));
  });
}
const KCATS: [ActCat, string, string][] = [["spell", "Sorts", "Q W E R et sorts d'invocateur D / F"], ["aa", "Auto-attaques (AA)", "ta touche d'auto-attaque (réglable dans les réglages)"], ["item", "Objets activables", "Zhonya, Ceinture-fusée, Rédemption, Solari, Youmuu, Éviscérateur…"], ["clutch", "Objets clutch (estimé)", "Arc-bouclier, Sterak, Ange gardien, Malmortius"], ["event", "Événements (frise seule)", "kills, morts, objectifs"]];
function panelKb(pn: HTMLElement) {
  const n = g.inputs?.length ?? 0, all = getActs().filter(a => !a.ghost), alive2 = (a: Act) => !actEd[a.id]?.del;
  const cnt = (c: ActCat) => all.filter(a => a.cat === c && alive2(a)).length, nDel = all.filter(a => !alive2(a)).length;
  const sA = kbActions(false).filter(a => actSel.has(a.id)), one = sA.length === 1 ? sA[0] : null;
  const f2 = (x: number) => x.toFixed(2);
  const selUi = !sA.length ? `<p class="hint">Aucune action sélectionnée. Clique un bloc de la piste « Actions » (Maj ou Ctrl pour en ajouter, glisser sur la piste vide pour sélectionner une zone, ${key1("e.all")} pour tout prendre).</p>`
    : one ? `<div class="lbl">${esc(one.name)}${one.est ? " · estimé" : ""}</div>
      <div class="lgrid"><label>Début (s)<input id="as" type="number" step="0.05" min="0" value="${f2(one.T)}"></label><label>Fin (s)<input id="ae" type="number" step="0.05" min="0" value="${f2(one.T + one.len)}"></label></div>`
    : `<div class="lbl">${sA.length} actions sélectionnées</div><div class="edrow"><span class="mu">Décaler</span>${[[-1, "−1 s"], [-0.1, "−0,1"], [0.1, "+0,1"], [1, "+1 s"]].map(([d, l]) => `<button class="btn s" data-nd="${d}">${l}</button>`).join("")}</div>`;
  const legacy = fixLegacy(g.inputs ?? [], azerty, !!g.keys).fixed, spells = all.filter(a => a.cat === "spell").length;
  pn.innerHTML = `<div class="grp"><label class="chk"><input type="checkbox" id="kbon"${kb.on ? " checked" : ""}> Afficher l'overlay des actions sur la vidéo</label>
    <p class="hint">${n || scr.casts.length ? `Sorts : lus directement dans la vidéo. Auto-attaques (AA), objets et heure exacte : d'après les touches enregistrées${n ? "" : " (aucune pour cette vidéo)"} ; les objets clutch sont estimés d'après ta vie.` : "Aucune action pour l'instant. L'aperçu grisé sert à placer et dimensionner l'overlay : sa position et sa taille sont mémorisées pour tes prochaines vidéos."}</p></div>
    <div class="grp"><div class="lbl">Lecture des sorts à l'écran</div>
    <label class="chk"><input type="checkbox" id="scrtg"${kb.screen ? " checked" : ""}><span>Lire les sorts dans la vidéo (conseillé)</span></label>
    ${!kb.screen ? "" : scan.running && scan.id === g.id ? `<div class="mu" id="scrprog">Lecture de la vidéo… ${scan.pct} %</div><div class="edrow"><button class="btn s" id="scrcx">Annuler</button></div>`
      : scrErr ? `<div class="mu">${esc(scrErr)}</div><div class="edrow"><button class="btn s" id="scrgo">Réessayer</button></div>`
      : `<div class="mu">${spells ? `<b>${spells}</b> sort${spells > 1 ? "s" : ""} dans la frise.` : scr.spans.length ? "Aucun sort lancé dans les zones lues." : "Pas encore lu."}</div>${scrStop || !scr.spans.length ? `<div class="edrow"><button class="btn s" id="scrgo">Lire maintenant</button></div>` : ""}`}
    <p class="hint">Une recharge qui apparaît sur ta barre de sorts = un lancer. Un appui sans effet (recharge, pas de mana) n'apparaît pas. Rien à régler : marche aussi sur une vidéo importée.${legacy ? " Partie enregistrée avant cette mise à jour : tes touches AZERTY sont réinterprétées (A = 1er sort) ; la touche C n'était pas écoutée : pose les AA toi-même avec " + key1("e.aa") + "." : ""}</p>
    ${row("Lettres affichées", `<div class="seg" id="klet">${([["me", "Mon clavier"], ["qwerty", "Q W E R"]] as const).map(([c, l]) => `<button data-l="${c}" class="${kb.letters === c ? "on" : ""}">${l}</button>`).join("")}</div>`)}</div>
    ${n ? `<div class="grp"><div class="lbl">Sorts retenus</div>
      <div class="seg" id="kcast">${([[0, "Tous les appuis"], [1, "Lancers réels"], [2, "Strict"]] as [CastMode, string][]).map(([c, l]) => `<button data-c="${c}" class="${kb.cast === c ? "on" : ""}">${l}</button>`).join("")}</div>
      <div class="mu castinfo">${kb.cast === 0 ? `<span class="warn">⚠ Chaque appui sur Q W E R D F est affiché, même répété : un sort peut apparaître plusieurs fois.</span><div class="edrow"><button class="btn s" id="kcone">Une seule fois par lancer</button></div>` : `<b>${castIgnored}</b> appui${castIgnored > 1 ? "s" : ""} sans effet écarté${castIgnored > 1 ? "s" : ""}${castIgnored ? ` — ${esc(Object.entries(castWhy).sort((a, b) => b[1] - a[1]).map(([w, c]) => `${c} × ${w}`).join(" · "))}` : ""}.`} ${kb.screen && scr.spans.length ? "D'après ta barre de sorts à l'écran." : g.skill_log?.length ? "Recharge exacte (rangs enregistrés)." : "Recharge estimée avec prudence."}</div>
      <label class="chk"><input type="checkbox" id="kghost"${kb.ghost ? " checked" : ""}><span>Montrer les appuis écartés (grisés)</span></label>
      <p class="hint">« Lancers réels » : la barre de sorts de la vidéo fait foi ; hors des zones lues, les appuis en recharge, sur un sort pas appris, en double, avec Ctrl, pendant le chat ou mort sont écartés. « Strict » est plus sévère, « Tous les appuis » montre tout. Un appui écarté à tort : clic droit dessus dans la frise, « Compter comme un lancer ».</p>
      </div>` : ""}
    <div class="grp"><div class="lbl">Afficher dans la frise et l'overlay</div>
    ${KCATS.map(([c, l, d]) => `<label class="chk kc" title="${esc(d)}"><input type="checkbox" data-cat="${c}"${kb.cats[c] ? " checked" : ""}><span class="kdot c-${c}"></span><span>${l} <b class="mu">${cnt(c)}</b></span></label>`).join("")}
    ${row("Inclure les clics droits (RC)", `<input type="checkbox" id="kbrc"${kb.rc ? " checked" : ""}>`)}</div>
    <div class="grp"><div class="lbl">Frise d'actions</div>${selUi}
    <div class="edrow"><button class="btn s" id="actaa" title="${withKeys("e.aa", "Pose une épée à la tête de lecture, même pendant la lecture")}">⚔ Ajouter une AA (${key1("e.aa")})</button></div>
    <div class="edrow"><button class="btn s" id="actall">Tout sélectionner</button><button class="btn s" id="actdel"${sA.length ? "" : " disabled"}>Supprimer</button><button class="btn s" id="actrt"${sA.length ? "" : " disabled"} title="Remet début et durée d'origine">Réinitialiser le timing</button><button class="btn s" id="actrs"${nDel ? "" : " disabled"}>Restaurer (${nDel})</button></div>
    <p class="hint">Glisse un bloc pour le déplacer, ses bords pour régler début et fin. ${key1("e.del")} efface la sélection.</p></div>
    <div class="grp" data-fold="closed"><div class="lbl">Apparence de l'overlay</div>
    ${row("Orientation", `<div class="seg" id="kbo"><button data-o="h" class="${kb.orient === "h" ? "on" : ""}">Horizontal</button><button data-o="v" class="${kb.orient === "v" ? "on" : ""}">Vertical</button></div>`)}
    ${row(`Échelle : <b>${kb.scale} %</b>`, `<input type="range" data-k="scale" min="40" max="250" value="${kb.scale}">`)}
    ${row(`Espacement : <b>${kb.gap} px</b>`, `<input type="range" data-k="gap" min="10" max="80" value="${kb.gap}">`)}
    ${row(`Position horizontale : <b>${Math.round(kb.x * 100)} %</b>`, `<input type="range" data-k="x" min="3" max="97" value="${Math.round(kb.x * 100)}">`)}
    ${row(`Position verticale : <b>${Math.round(kb.y * 100)} %</b>`, `<input type="range" data-k="y" min="3" max="97" value="${Math.round(kb.y * 100)}">`)}
    ${row(`Opacité : <b>${Math.round(kb.opacity * 100)} %</b>`, `<input type="range" data-k="opacity" min="20" max="100" value="${Math.round(kb.opacity * 100)}">`)}
    ${row(`Durée d'affichage : <b>${kb.dur.toFixed(1)} s</b>`, `<input type="range" data-k="dur" min="5" max="60" value="${Math.round(kb.dur * 10)}">`)}
    ${row(`Actions visibles : <b>${kb.hist}</b>`, `<input type="range" data-k="hist" min="1" max="8" value="${kb.hist}">`)}
    <div class="edrow"><button class="btn s" id="kbc" title="Recentrer l'overlay horizontalement">Centrer</button><button class="btn s" id="kbr" title="Remettre la position, la taille et les réglages par défaut">Réinitialiser</button></div>
    <p class="hint">Taille : poignées d'angle de l'overlay sur le moniteur, ou curseur « Échelle ». Glisse l'overlay pour le placer (aimantation au centre). Il est incrusté tel quel à l'export.</p></div>`;
  const touch = () => { kbCache = null; saveKb(); drawMaster(); dirty = true; };
  const setCast = (c: CastMode) => { kb.cast = c; actsCache = null; actSel = new Set(); touch(); renderPanel(); };
  pn.querySelectorAll<HTMLElement>("#kcast button").forEach(b => (b.onclick = () => setCast(Number(b.dataset.c) as CastMode)));
  const once = pn.querySelector<HTMLElement>("#kcone"); if (once) once.onclick = () => setCast(1);
  const kg = pn.querySelector<HTMLInputElement>("#kghost"); if (kg) kg.onchange = () => { kb.ghost = kg.checked; actsCache = null; touch(); renderPanel(); };
  const hb = (id: string, f: () => void) => { const b = pn.querySelector<HTMLElement>(id); if (b) b.onclick = f; };
  hb("#scrgo", () => { scrErr = ""; scrStop = false; void runScreen(); }); hb("#scrcx", () => { scrStop = true; cancelScan(); });
  const st = pn.querySelector<HTMLInputElement>("#scrtg"); if (st) st.onchange = () => { kb.screen = st.checked; scrStop = false; actsCache = null; actSel = new Set(); touch(); renderPanel(); if (kb.screen) scheduleScreen(0); };
  pn.querySelectorAll<HTMLElement>("#klet button").forEach(b => (b.onclick = () => { kb.letters = b.dataset.l as "me" | "qwerty"; actsCache = null; touch(); renderPanel(); }));
  $("#kbon").onchange = () => { kb.on = ($("#kbon") as HTMLInputElement).checked; if (!kb.on) kbSel = false; touch(); };
  $("#kbrc").onchange = () => { kb.rc = ($("#kbrc") as HTMLInputElement).checked; touch(); };
  pn.querySelectorAll<HTMLInputElement>("input[data-cat]").forEach(c => (c.onchange = () => { kb.cats[c.dataset.cat as ActCat] = c.checked; actSel = new Set([...actSel].filter(id => kbActions(false).some(a => a.id === id))); touch(); renderPanel(); }));
  $("#actall").onclick = selectActs;
  $("#actdel").onclick = deleteActs;
  $("#actrt").onclick = resetTiming; $("#actaa").onclick = () => addAttack();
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
  $("#kbr").onclick = () => { kb = { ...DEFKB, on: kb.on, cast: kb.cast, ghost: kb.ghost, screen: kb.screen, letters: kb.letters, cats: { ...kb.cats } }; touch(); renderPanel(); };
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
    <div class="grp"><label class="chk" title="Règle le volume de la vidéo exportée au niveau attendu par YouTube, TikTok et Instagram"><input id="loudb" type="checkbox"${loud ? " checked" : ""}><span>Volume normalisé (−${Math.abs(loud || -14)} LUFS)</span></label>
    <p class="hint">Appliqué à l'export seulement.</p></div>
    <div class="grp"><div class="lbl">Musiques / effets sonores (fichiers audio)</div><button class="btn" id="aadd">+ Importer et ajouter un son</button></div>
    <div id="alist"></div>
    <p class="hint">Chaque piste a son volume, ses fondus et son point de départ (glisse son bloc dans la timeline, scinde-la avec ${key1("e.cut")}). « Atténuation auto » baisse la musique quand l'audio du jeu est fort (appliquée à l'export). L'aperçu limite le volume à 100 %.</p>`;
  const mv = $<HTMLInputElement>("#mv"); mv.oninput = () => { mainVol = Number(mv.value) / 100; $("#mvv").textContent = mv.value + " %"; v.volume = gameVol(); drawMaster(); };
  const lb = $<HTMLInputElement>("#loudb"), aim = loud || -14; lb.onchange = () => { loud = lb.checked ? aim : 0; };
  $("#aadd").onclick = async () => {
    const p = await open({ multiple: false, filters: [{ name: "Audio", extensions: AEXT }] });
    const path = Array.isArray(p) ? p[0] : p; if (!path || typeof path !== "string") return;
    const bad: Lib[] = [], l = await addToLib(path, bad); if (bad.length) ctx.toast(badMsg(bad)); if (l && l.kind === "audio") { addAudioFrom(l); panelAudio(pn); }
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
  pn.innerHTML = `<div class="grp"><div class="lbl">Texte rapide</div>
    <textarea id="ct" rows="3" placeholder="Colle ou écris ton texte : il sera réparti sur toute la vidéo…"></textarea><button class="btn" id="csp">Répartir sur la vidéo</button></div>
    <div class="grp"><div class="lbl">Ajouter une ligne</div>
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
/** Opacite d'un texte : remplissage et contour, et l'ombre (deja a 40 % dans le style) en proportion. \fad s'y multiplie. Rien a 100 %. */
function assOp(op: number): string {
  if (op >= 1) return ""; const h = (a: number) => Math.round((1 - a) * 255).toString(16).padStart(2, "0").toUpperCase();
  return `\\1a&H${h(op)}&\\3a&H${h(op)}&\\4a&H${h(op * 0.4)}&`;
}
function buildAss(): string | null {
  const list = shown("cap") ? caps.filter(c => !c.off && c.t.trim() && c.s < total) : [], tl = shown("txt") ? txts.filter(t => !t.off && t.t.trim() && t.s < total) : [];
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
  for (const t of tl) ev(t.s, t.e, t.t.replace(/[{}\\]/g, ""), `{\\an5\\pos(${Math.round(t.x * OW)},${Math.round(t.y * OH)})\\fs${t.size}\\c&H${bgr(t.color)}&${assOp(opOf(t))}\\fad(150,150)}`);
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
/** Export lance par CET editeur (id = 0 : pas encore dans la file). */
let curExp: { id: number; stop: boolean } | null = null;
function cancelExport() { if (!curExp) return; curExp.stop = true; if (curExp.id) cancelItem(curExp.id); }
/** Demande d'export du montage affiche : une copie complete, faite d'un coup (seuls les stickers sont dessines ensuite). */
async function buildSpec() {
  const ki = kb.on && shown("act") ? kbInst().filter(k => k.icon && k.ts < total) : [];
  const kbIcons = [...new Set(ki.map(k => k.icon))].map(u => ({ id: u, url: u }));
  const kbOut = ki.map(k => ({ icon: k.icon, x0: k.x0, y0: k.y0 - k.cardH / 2 + k.S / 2, x1: k.x1, y1: k.y1 - k.cardH / 2 + k.S / 2, ts: k.ts, te: Math.min(k.te, total), slide: k.slide, fi: k.fi, fo: k.fo, size: Math.round(k.S - 2 * kbBd(k.S)), r: kbRad(k.S) - kbBd(k.S), opacity: kb.opacity }));
  const spec = structuredClone({   // copie : le montage peut etre retouche pendant que l'export attend son tour
    kb_icons: kbIcons, kb: kbOut,
    video: g.video, out_w: OW, out_h: OH, fg_rect: rects.gameplay, bg_rect: rects.background, bg_crop: bgCrop, blur_sigma: blurSigma, layout, a: boxes.A, b: layout === "split" ? boxes.B : null, pip_top: pipTop, pip_ratio: pipRatio, ass: buildAss(), ass_top: buildAssTop(),
    segs: segs.map(s => ({ start: s.s, end: s.e, speed: s.speed, zoom: s.zoom, anim: s.anim, tr: s.tr, trd: s.trd, off: !!s.off, zf: clampZf(s.zf), sp: clampSp(s.sp) })),
    main_vol: gameVol(), stickers: [] as object[], fx: shown("fx") ? fxs.filter(f => !f.off).map(f => ({ kind: f.kind, s: f.s, e: f.e, a: f.a, ...(f.b === undefined ? {} : { b: f.b }) })) : [],
    audios: (audible("aud") ? auds.filter(a => !a.off) : []).map(a => ({ path: a.path, at: a.at, vol: a.vol, src_in: a.src_in, len: a.len, fi: a.fi, fo: a.fo, duck: a.duck })),
    look: look === "none" ? "" : look, loud,
    overlays: (shown("ovl") ? ovls.filter(o => !o.off) : []).map(o => ({ path: o.path, src_in: o.src_in, len: o.len, at: o.at, x: o.x, y: o.y, w: o.w, vol: o.vol, ...(opOf(o) < 1 ? { op: opOf(o) } : {}) })),
  });
  // seule attente avant la file : le reste du montage est deja copie dans `spec`
  spec.stickers = await Promise.all((shown("txt") ? stks.filter(x => !x.off) : []).map(async s => { const { x, y, size: w, s: start, e: end } = s; return { png: await emojiPng(s.emoji), x, y, w, start, end, ...(opOf(s) < 1 ? { op: opOf(s) } : {}) }; }));
  return spec;
}
/** Met le montage dans la file d'export (renderqueue.ts). `itemId` : element deja cree par le montage auto. L'editeur peut etre ferme pendant le rendu :
 *  tout ce qui sert ensuite (elements, contexte, donnees) est capture ici, l'etat global n'est relu que si c'est toujours la meme ouverture. */
async function exportNow(itemId?: number): Promise<string | null> {
  if (exporting) return null;
  if (total > MAXT) { ctx.toast(`Durée maximale : ${MAXT} s`); return null; }
  if (document.querySelector("#rec.live")) ctx.toast("Partie en cours d'enregistrement : l'export peut faire baisser tes images par seconde en jeu.");
  exporting = true; v.pause();
  const ses = session, c = ctx, size = `${OW}×${OH}`, video = g.video, name = g.title || g.champion || "Partie récupérée", job = (curExp = { id: 0, stop: false });
  const btn = $<HTMLButtonElement>("#eexp"), pg = $("#eprog"), bar = $("#ebar"), num = $("#epct");
  let un: (() => void) | null = null;
  btn.disabled = true; pg.hidden = false; bar.style.width = "0%"; num.textContent = "0 %";
  try {
    const spec = await buildSpec();   // copie : le montage peut etre retouche pendant que l'export attend son tour
    if (job.stop) throw new Error("Annulé");
    const given = queueItems().find(x => x.id === itemId && !activeItem(x)), id = job.id = (given ?? addItem(name, "")).id;
    un = onQueue(() => {   // progression de CE rendu, pas d'un autre export de la file
      const it = queueItems().find(x => x.id === id), p = Math.round((it?.pct ?? 0) * 100);
      bar.style.width = p + "%"; num.textContent = it?.status === "attente" ? "En attente" : p + " %";
    });
    const p = await enqueueRender({ label: name, preset: given?.preset ?? "", video, spec, itemId: id });
    c.toast(`Short exporté (${size}, 60 fps)`, p); c.changed?.();
    return p;
  } catch (e) { const m = String(e).replace(/^Error: /, ""); c.toast(m === "Annulé" ? "Export annulé" : m); return null; }
  finally { un?.(); if (session === ses) exporting = false; if (curExp === job) curExp = null; btn.disabled = false; pg.hidden = true; }
}
