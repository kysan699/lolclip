/* Lecture des sorts a l'ecran : fenetre de CALIBRAGE (l'utilisateur clique ses icones Q W E R, une fois pour toutes) et lancement de l'ANALYSE
   d'une partie (Rust lit les icones dans la video, hud.ts interprete). Memoire locale : le calibrage (`vhudcal`) et, par partie, le resultat (`vhud:<id>`).
   Rien ici ne modifie la video ni le projet : l'analyse ne fait que fournir des verdicts au filtre de sorts (casts.ts). */
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { jobStart, jobUpdate, jobEnd } from "./jobs";
import { HUD_KEYS, analyzeHud, calHash, calRegions, decodeWins, hudWindows, makeCal, packVerdicts, unpackVerdicts, type HudCal, type KeyStat, type RawWin } from "./hud";
import type { HudVerdict } from "./casts";

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/* ---------- memoire locale ---------- */
export interface SavedCal { cal: HudCal; ar: number }
export function loadCal(): SavedCal | null {
  try {
    const s = JSON.parse(localStorage.getItem("vhudcal") ?? "null") as SavedCal | null;
    if (!s?.cal || s.cal.v !== 1 || !s.cal.pts || !(s.cal.size > 0)) return null;
    return makeCal(s.cal.pts) ? { cal: s.cal, ar: Number(s.ar) || 16 / 9 } : null;
  } catch { return null; }
}
export function saveCal(s: SavedCal) { try { localStorage.setItem("vhudcal", JSON.stringify(s)); } catch { /* stockage indisponible */ } }
export function clearCal() { try { localStorage.removeItem("vhudcal"); } catch { /* idem */ } }

export interface HudResult { verdicts: (HudVerdict | undefined)[]; stats: Record<string, KeyStat>; at: number }
/** Signature des appuis : change si les touches enregistrees changent (le resultat ne s'applique alors plus). */
export const hudSig = (inputs: readonly { t: number }[]) => `${inputs.length}:${Math.round(inputs.reduce((s, e) => s + (Number.isFinite(e.t) ? e.t : 0), 0) * 10)}`;
export function loadResult(gameId: string, cal: HudCal | null, inputs: readonly { t: number }[]): HudResult | null {
  if (!cal) return null;
  try {
    const s = JSON.parse(localStorage.getItem(`vhud:${gameId}`) ?? "null");
    if (!s || s.ver !== 1 || s.h !== calHash(cal) || s.sig !== hudSig(inputs)) return null;
    return { verdicts: unpackVerdicts(s.v, inputs.length), stats: s.stats ?? {}, at: Number(s.at) || 0 };
  } catch { return null; }
}
export function saveResult(gameId: string, cal: HudCal, inputs: readonly { t: number }[], r: HudResult) {
  try { localStorage.setItem(`vhud:${gameId}`, JSON.stringify({ ver: 1, h: calHash(cal), sig: hudSig(inputs), at: r.at, v: packVerdicts(r.verdicts), stats: r.stats })); } catch { /* idem */ }
}
export function clearResult(gameId: string) { try { localStorage.removeItem(`vhud:${gameId}`); } catch { /* idem */ } }

/* ---------- analyse d'une partie ---------- */
export const scan = { running: false, done: 0, total: 0, id: "" };
export type ScanOut = { ok: true; res: HudResult } | { ok: false; msg: string; cancelled?: boolean };

export function cancelScan() { if (scan.running) void invoke("hud_cancel").catch(() => { /* rien a annuler */ }); }

/** Lance la lecture des icones dans la video de la partie. `onChange` : progression (rafraichir le panneau). */
export async function runScan(g: { id: string; video: string; duration: number; champion?: string }, inputs: readonly { t: number; k: string; x?: number }[], cal: HudCal, onChange: () => void): Promise<ScanOut> {
  if (scan.running) return { ok: false, msg: "Une analyse est déjà en cours." };
  const keys = HUD_KEYS.filter(k => cal.pts[k]), windows = hudWindows(inputs, keys, g.duration > 0 ? g.duration : 1e5);
  if (!windows.length) return { ok: false, msg: "Aucun appui sur Q W E R D F dans cette partie : rien à lire." };
  const id = `hud:${g.id}`;
  Object.assign(scan, { running: true, done: 0, total: windows.length, id });
  jobStart(id, "Lecture des sorts à l'écran", cancelScan); onChange();
  let un: UnlistenFn | null = null;
  try {
    un = await listen<{ done: number; total: number }>("hud-progress", e => {
      scan.done = e.payload.done; scan.total = e.payload.total;
      jobUpdate(id, { pct: e.payload.total ? Math.round(100 * e.payload.done / e.payload.total) : null, text: `${e.payload.done} / ${e.payload.total} passages` }); onChange();
    });
    const raw = await invoke<RawWin[]>("hud_scan", { video: g.video, regions: calRegions(cal), size: cal.size, windows });
    const wins = decodeWins(raw);
    if (!wins.length) return { ok: false, msg: "La vidéo n'a pas pu être lue (aucune image reçue)." };
    const a = analyzeHud(wins, inputs, { champ: g.champion });
    return { ok: true, res: { verdicts: a.verdict, stats: a.stats, at: Date.now() } };
  } catch (e) {
    const m = String(e);
    return /annul/i.test(m) ? { ok: false, msg: "Analyse annulée.", cancelled: true } : { ok: false, msg: `Lecture impossible : ${m}` };
  } finally {
    un?.(); scan.running = false; jobEnd(id); onChange();
  }
}

/** Resume d'une touche pour le panneau. */
export function statLine(k: string, s: KeyStat | undefined): { txt: string; ok: boolean } {
  if (!s || !s.presses) return { txt: `${k} : aucun appui`, ok: false };
  if (!s.reliable) return { txt: `${k} : non lu — ${s.why ?? "calibrage à refaire"}`, ok: false };
  return { txt: `${k} : ${s.cast} lancer${s.cast > 1 ? "s" : ""} confirmé${s.cast > 1 ? "s" : ""}, ${s.cooldown} appui${s.cooldown > 1 ? "s" : ""} en recharge`, ok: true };
}

/* ---------- fenetre de calibrage ---------- */
const CROP = { x0: 0.25, x1: 0.75, y0: 0.74, y1: 1 };   // zone de l'image montree : le bas du HUD, ou sont les sorts
const ORDER = ["Q", "W", "E", "R", "D", "F"] as const;

/** Ouvre la fenetre de calibrage. Retourne le calibrage valide, ou null si l'utilisateur ferme sans valider. */
export function openCalibration(o: { video: string; duration: number; at: number; prev?: SavedCal | null }): Promise<SavedCal | null> {
  return new Promise(resolve => {
    document.querySelectorAll(".modal.hudcal").forEach(m => m.remove());
    const m = document.createElement("div");
    m.className = "modal hudcal";
    m.innerHTML = `<div class="box dlg hc" role="dialog" aria-modal="true" aria-label="Calibrer la lecture des sorts">
      <h2>Calibrer la lecture des sorts</h2>
      <p id="hcs" class="hcstep" role="status"></p>
      <div class="hcwrap"><canvas id="hcv" aria-label="Barre de sorts de la vidéo : clique le centre de chaque icône"></canvas></div>
      <label class="hct">Moment de la vidéo <input type="range" id="hct" min="0" max="${Math.max(1, Math.floor(o.duration))}" step="1" value="${clamp(Math.floor(o.at), 0, Math.max(1, Math.floor(o.duration)))}" aria-label="Moment de la vidéo"><span id="hctv" class="mu"></span></label>
      <p class="hint">Choisis un moment où tes sorts sont disponibles (icônes claires, sans chiffre). Clique le <b>centre</b> de chaque icône, dans l'ordre. D et F (sorts d'invocateur) sont facultatifs. C'est à faire une seule fois : le calibrage est gardé pour toutes tes parties.</p>
      <div class="dact"><button class="btn s" id="hcu" disabled>Annuler le dernier point</button><button class="btn s" id="hcr" disabled>Recommencer</button><button class="btn" id="hcx">Fermer</button><button class="btn pri" id="hcok" disabled>Valider</button></div></div>`;
    document.body.appendChild(m);
    const $ = <T extends HTMLElement>(s: string) => m.querySelector<T>(s)!;
    const cvs = $<HTMLCanvasElement>("#hcv"), c2 = cvs.getContext("2d")!, rng = $<HTMLInputElement>("#hct"), step = $("#hcs");
    const vid = document.createElement("video"); vid.muted = true; vid.preload = "auto"; vid.playsInline = true; vid.src = convertFileSrc(o.video);
    const pts: Partial<Record<(typeof ORDER)[number], { x: number; y: number }>> = {};
    let order: (typeof ORDER)[number][] = [], ready = false, W = 960, H = 200;

    const done = (r: SavedCal | null) => { document.removeEventListener("keydown", onKey, true); vid.removeAttribute("src"); vid.load(); m.remove(); resolve(r); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); done(null); } };
    document.addEventListener("keydown", onKey, true);

    const cal = () => makeCal(pts);
    function sizeCanvas() {
      const ar = (vid.videoWidth || 1920) / (vid.videoHeight || 1080);
      // zone montree : 50 % de la largeur de l'image sur 26 % de sa hauteur, donc largeur / hauteur = (0,5 x format) / 0,26
      W = 960; H = Math.max(80, Math.round(W * (CROP.y1 - CROP.y0) / ((CROP.x1 - CROP.x0) * ar)));
      cvs.width = W; cvs.height = H;
    }
    function draw() {
      if (ready) c2.drawImage(vid, CROP.x0 * vid.videoWidth, CROP.y0 * vid.videoHeight, (CROP.x1 - CROP.x0) * vid.videoWidth, (CROP.y1 - CROP.y0) * vid.videoHeight, 0, 0, W, H);
      else { c2.fillStyle = "#05080f"; c2.fillRect(0, 0, W, H); c2.fillStyle = "#9fb0d0"; c2.font = "14px sans-serif"; c2.fillText("Chargement de l'image…", 16, 28); }
      const toPx = (p: { x: number; y: number }) => ({ x: (p.x - CROP.x0) / (CROP.x1 - CROP.x0) * W, y: (p.y - CROP.y0) / (CROP.y1 - CROP.y0) * H });
      const k0 = cal(), half = k0 ? k0.size * W / (CROP.x1 - CROP.x0) / 2 : 0;
      for (const k of ORDER) {
        const p = pts[k]; if (!p) continue; const q = toPx(p);
        c2.lineWidth = 2; c2.strokeStyle = "#0ac8b9"; c2.fillStyle = "#0ac8b9";
        if (half) c2.strokeRect(q.x - half, q.y - half, half * 2, half * 2);
        c2.beginPath(); c2.arc(q.x, q.y, 3, 0, 7); c2.fill();
        c2.font = "bold 13px sans-serif"; c2.fillStyle = "#fff"; c2.strokeStyle = "#000"; c2.lineWidth = 3; c2.strokeText(k, q.x - 4, q.y - Math.max(10, half + 5)); c2.fillText(k, q.x - 4, q.y - Math.max(10, half + 5));
      }
    }
    function refresh() {
      const n = order.length, next = ORDER[n], c = cal();
      step.innerHTML = n < 4 ? `Clique le centre de l'icône <b>${next}</b> (${n + 1}/4).`
        : c ? `Les 4 sorts sont placés. Les carrés turquoise doivent tomber <b>à l'intérieur</b> de chaque icône. ${n < 6 ? `Facultatif : clique <b>${next}</b>${n === 4 ? " puis F" : ""}, ou valide.` : "Tout est placé."}` : `Les points sont trop proches : recommence.`;
      $<HTMLButtonElement>("#hcu").disabled = !n; $<HTMLButtonElement>("#hcr").disabled = !n; $<HTMLButtonElement>("#hcok").disabled = !(n >= 4 && !!c);
      draw();
    }
    function seek() { ready = false; $("#hctv").textContent = fmt(+rng.value); draw(); try { vid.currentTime = +rng.value; } catch { /* pas encore pret */ } }
    const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
    vid.onloadedmetadata = () => { sizeCanvas(); seek(); };
    vid.onseeked = () => { ready = true; draw(); };
    vid.onerror = () => { step.textContent = "La vidéo n'a pas pu être chargée."; };
    rng.oninput = seek;
    cvs.onclick = e => {
      if (order.length >= 6 || !ready) return;
      const r = cvs.getBoundingClientRect(), fx = clamp((e.clientX - r.left) / r.width, 0, 1), fy = clamp((e.clientY - r.top) / r.height, 0, 1);
      const k = ORDER[order.length]; pts[k] = { x: CROP.x0 + fx * (CROP.x1 - CROP.x0), y: CROP.y0 + fy * (CROP.y1 - CROP.y0) }; order.push(k); refresh();
    };
    $("#hcu").onclick = () => { const k = order.pop(); if (k) delete pts[k]; refresh(); };
    $("#hcr").onclick = () => { order = []; for (const k of ORDER) delete pts[k]; refresh(); };
    $("#hcx").onclick = () => done(null);
    m.onclick = e => { if (e.target === m) done(null); };
    $("#hcok").onclick = () => { const c = cal(); if (!c) return; done({ cal: c, ar: (vid.videoWidth || 1920) / (vid.videoHeight || 1080) }); };
    sizeCanvas(); $("#hctv").textContent = fmt(+rng.value); refresh();
    $<HTMLElement>("#hcx").focus();
  });
}

/** Phrase d'etat du calibrage pour le panneau. */
export function calText(s: SavedCal | null, videoAr: number): string {
  if (!s) return "Pas encore calibré.";
  const keys = HUD_KEYS.filter(k => s.cal.pts[k]).join(" ");
  const warn = videoAr > 0 && Math.abs(videoAr / s.ar - 1) > 0.03 ? " ⚠ format de vidéo différent du calibrage : à refaire." : "";
  return `Calibré (${esc(keys)}).${warn}`;
}
