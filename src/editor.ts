/* Editeur de Shorts 9:16 : timeline multipiste (sequences, texte/stickers, audio, sous-titres), transitions,
   vitesse, zoom, cadrage et export. Module isole : rien ne tourne tant que l'editeur n'est pas ouvert. */
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { label, LEv, LGame } from "./labels";

export interface EdGame extends LGame { id: string; video: string; duration: number; champion: string; events: (LEv & { video_time: number })[] }
export interface Ctx { toast: (m: string, path?: string) => void; back: () => void; changed?: () => void }
interface Box { x: number; y: number; w: number; h: number }
interface Seg { s: number; e: number; speed: number; zoom: number; anim: boolean; tr: string; trd: number }
interface Cap { s: number; e: number; t: string }
interface Txt { t: string; x: number; y: number; s: number; e: number; size: number; color: string }
interface Stk { emoji: string; x: number; y: number; size: number; s: number; e: number }
interface Aud { path: string; name: string; at: number; vol: number; dur: number; el: HTMLAudioElement }
interface Style { font: string; size: number; color: string; hl: string; outline: string; outlineW: number; shadow: number; anim: "none" | "word" | "highlight"; pos: number }
type Layout = "center" | "blur" | "split";
type K = "A" | "B";
type Kind = "txt" | "stk" | "aud" | "cap";
type Sel = { k: Kind; i: number } | null;

export const isEditorOpen = () => alive;
const W = 540, H = 960, MAXT = 180;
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
const TABS: [string, string][] = [["seq", "Séquences"], ["layout", "Cadrage"], ["text", "Texte"], ["audio", "Audio"], ["caps", "Sous-titres"], ["style", "Style"]];

let alive = false, g: EdGame, ctx: Ctx, v: HTMLVideoElement, cv: CanvasRenderingContext2D, tc: CanvasRenderingContext2D, bg: CanvasRenderingContext2D, cvEl: HTMLCanvasElement;
let SW = 1920, SH = 1080, layout: Layout = "blur", boxes: Record<K, Box>, active: K = "A", pipTop = true, pipRatio = 0.35, tab = "seq";
let segs: Seg[] = [], sel = 0, ci = 0, cursor = 0, starts: number[] = [], lens: number[] = [], total = 0;
let peaks: number[] = [], manual: number[] = [], caps: Cap[] = [], txts: Txt[] = [], stks: Stk[] = [], auds: Aud[] = [], mainVol = 1;
let style: Style = { ...DEF }, selItem: Sel = null, dirty = true, raf = 0, exporting = false, dragO = false;
let unl: UnlistenFn | null = null, keyFn: ((e: KeyboardEvent) => void) | null = null;
const dur = () => g.duration || 1;

/* ================= modele de la timeline ================= */
const lenOf = (s: Seg) => (s.e - s.s) / s.speed;
/** Duree effective de la transition d'entree de la sequence i (meme regle que le rendu Rust). */
const tdur = (i: number, cur: number) => { const d = Math.min(segs[i].trd, 0.5 * Math.min(cur, lens[i])); return segs[i].tr !== "cut" && d >= 0.05 ? d : 0; };
function lay() {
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
const hb = () => Math.round((pipRatio * 1920) / 2) * 2;
const target = (k: K): number | null => layout === "center" ? 1080 / 1920 : layout === "blur" ? null : k === "A" ? 1080 / (1920 - hb()) : 1080 / hb();
const hOf = (w: number, ar: number) => (w * SW) / ar / SH;
const wOf = (h: number, ar: number) => (h * SH * ar) / SW;
function fitBox(k: K) {
  const ar = target(k), b = boxes[k]; if (!ar) return;
  let w = Math.min(b.w, 1), h = hOf(w, ar);
  if (h > 1) { h = 1; w = wOf(h, ar); }
  b.w = w; b.h = h; b.x = clamp(b.x, 0, 1 - w); b.y = clamp(b.y, 0, 1 - h);
}
function resetBoxes() {
  boxes = { A: { x: 0, y: 0, w: 1, h: 1 }, B: { x: 0.78, y: 0.7, w: 0.22, h: 0.2 } };
  if (layout !== "blur") { fitBox("A"); boxes.A.x = (1 - boxes.A.w) / 2; }
  if (layout === "split") { fitBox("B"); boxes.B.y = clamp(0.97 - boxes.B.h, 0, 1 - boxes.B.h); }
}

/* ================= ouverture / fermeture ================= */
export function openEditor(game: EdGame, c: Ctx, at = 0) {
  closeEditor();
  g = game; ctx = c; alive = true; layout = "blur"; active = "A"; tab = "seq";
  peaks = []; manual = []; caps = []; txts = []; stks = []; auds = []; mainVol = 1; sel = 0; ci = 0; cursor = 0; selItem = null; exporting = false; dirty = true;
  try { style = { ...DEF, ...JSON.parse(localStorage.getItem("vstyle") ?? "{}") }; } catch { style = { ...DEF }; }
  const s0 = Math.max(0, g.duration ? Math.min(at, g.duration - 3) : at);
  segs = [{ s: s0, e: g.duration ? Math.min(g.duration, s0 + 30) : s0 + 30, speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }];
  lay();

  $("#page").innerHTML = `
  <div class="ed">
    <div class="edtop"><button class="back" id="eback">← Retour</button><h1>Éditeur vertical</h1><small>${esc(g.champion)} · 9:16 · 1080×1920 · 60 fps</small></div>
    <div class="edgrid">
      <section class="edl">
        <div class="srcw" id="srcw"><video id="ev" preload="auto"></video><div id="boxes"></div></div>
        <div class="edrow">
          <button class="btn" id="eplay">Lecture</button><span id="etime" class="mu">0:00 / 0:00</span><span class="sp"></span>
          <button class="btn" id="splitb" title="Coupe la séquence à la position de lecture (S)">Scinder (S)</button>
          <button class="btn" id="delb" title="Supprime la séquence sélectionnée (Suppr)">Supprimer</button>
          <button class="btn" id="addb" title="Ajoute une séquence à la position de lecture de la source">+ Séquence</button>
        </div>
        <div class="lbl">Partie entière — poignées bleues = début / fin de la séquence sélectionnée</div>
        <div id="ovw"></div>
        <div class="edrow" id="bnd"></div>
        <div class="lbl">Montage — sortie : <b id="tot"></b> <span class="mu">(max. ${MAXT} s · glisse les blocs texte / audio / sous-titres pour les placer)</span></div>
        <div id="mt"></div>
        <div class="edrow"><button class="btn" id="mk">+ Marqueur (M)</button><button class="btn" id="pk">Détecter les moments forts audio</button></div>
        <div id="sug" class="chips"></div>
        <p class="hint">Espace lecture · S scinder · Suppr supprimer · I / O début / fin de la séquence · M marqueur · ← → ±1 s · , ; image par image. Les transitions et le ralenti sont appliqués à l'export (l'aperçu montre des coupes franches).</p>
      </section>
      <aside class="edr">
        <canvas id="cv" width="${W}" height="${H}"></canvas>
        <button class="btn pri wide" id="eexp">Exporter le Short</button>
        <div class="prog" id="eprog" hidden><div id="ebar"></div><span id="epct">0 %</span><button class="btn s" id="ecan">Annuler</button></div>
        <div class="tabs" id="tabs">${TABS.map(([k, l]) => `<button data-t="${k}">${l}</button>`).join("")}</div>
        <div id="pn"></div>
      </aside>
    </div>
  </div>`;

  v = $<HTMLVideoElement>("#ev");
  cvEl = $<HTMLCanvasElement>("#cv"); cv = cvEl.getContext("2d")!;
  const mk = () => { const c2 = document.createElement("canvas"); c2.width = W; c2.height = H; return c2.getContext("2d")!; };
  tc = mk(); bg = document.createElement("canvas").getContext("2d")!; bg.canvas.width = 54; bg.canvas.height = 96;
  v.volume = clamp(Number(localStorage.getItem("vol") ?? 0.6), 0, 1);
  v.src = convertFileSrc(g.video);
  v.onloadedmetadata = () => {
    SW = v.videoWidth || 1920; SH = v.videoHeight || 1080;
    $("#srcw").style.aspectRatio = `${SW} / ${SH}`;
    if (!g.duration) { g.duration = v.duration; const s0b = clamp(segs[0].s, 0, Math.max(0, g.duration - 3)); segs[0].s = s0b; segs[0].e = Math.min(g.duration, s0b + 30); }
    resetBoxes(); buildBoxes(); lay(); seekOut(0); update();
  };
  v.onseeked = () => { dirty = true; };
  v.onplay = () => { $("#eplay").textContent = "Pause"; };
  v.onpause = () => { $("#eplay").textContent = "Lecture"; dirty = true; auds.forEach(a => a.el.pause()); };

  $("#eback").onclick = () => { closeEditor(); ctx.back(); };
  $("#eplay").onclick = togglePlay; v.onclick = togglePlay;
  $("#splitb").onclick = splitSeg; $("#delb").onclick = deleteSel; $("#addb").onclick = addSeg;
  $("#mk").onclick = addMarker; $("#pk").onclick = detect;
  $("#eexp").onclick = exportNow; $("#ecan").onclick = () => invoke("cancel_export");
  $("#tabs").onclick = e => { const t = (e.target as HTMLElement).dataset.t; if (t) { tab = t; renderPanel(); } };
  bindOverview(); bindMaster(); bindCanvas();
  keyFn = onKey; document.addEventListener("keydown", keyFn);
  listen<number>("export-progress", e => {
    const p = Math.round(e.payload * 100);
    const bar = document.querySelector<HTMLElement>("#ebar"); if (bar) bar.style.width = p + "%";
    const t = document.querySelector<HTMLElement>("#epct"); if (t) t.textContent = p + " %";
  }).then(u => { if (alive) unl = u; else u(); });

  renderPanel(); update();
  raf = requestAnimationFrame(tick);
}

export function closeEditor() {
  if (!alive) return;
  alive = false; cancelAnimationFrame(raf);
  auds.forEach(a => { a.el.pause(); a.el.removeAttribute("src"); });
  if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
  if (keyFn) document.removeEventListener("keydown", keyFn);
  keyFn = null; unl?.(); unl = null;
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
    syncAudio();
  }
  if (!v.paused || dirty) { draw(); playhead(); dirty = false; }
  raf = requestAnimationFrame(tick);
}
function syncAudio() {
  for (const a of auds) {
    const rel = cursor - a.at, el = a.el; el.volume = clamp(a.vol, 0, 1);
    if (rel >= 0 && rel < a.dur) {
      if (el.paused) { el.currentTime = rel; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - rel) > 0.35) el.currentTime = rel;
    } else if (!el.paused) el.pause();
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
  const sg = segs[ci], T = v.currentTime;
  if (T - sg.s < 0.2 || sg.e - T < 0.2) return ctx.toast("Place la tête de lecture à l'intérieur d'une séquence.");
  segs.splice(ci, 1, { ...sg, e: T }, { ...sg, s: T, tr: "cut", trd: 0.4 });
  sel = ci + 1; update(); seekOut(starts[sel]); renderPanel();
}
function deleteSel() {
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
  if (k === " ") { e.preventDefault(); togglePlay(); }
  else if (k === "s") splitSeg();
  else if (k === "delete" || k === "backspace") { e.preventDefault(); deleteSel(); }
  else if (k === "i") { if (setSeg(sel, { s: segs[ci].s + (v.currentTime - segs[ci].s) })) update(); }
  else if (k === "o") { if (setSeg(sel, { e: v.currentTime })) update(); }
  else if (k === "m") addMarker();
  else if (k === "arrowleft") { e.preventDefault(); seekOut(cursor - 1); }
  else if (k === "arrowright") { e.preventDefault(); seekOut(cursor + 1); }
  else if (k === ",") { v.pause(); seekOut(cursor - 1 / 60); }
  else if (k === ";" || k === ".") { v.pause(); seekOut(cursor + 1 / 60); }
}

/* ================= apercu vertical (canvas) ================= */
function compose(c: CanvasRenderingContext2D) {
  c.fillStyle = "#000"; c.fillRect(0, 0, W, H); c.imageSmoothingEnabled = true; c.imageSmoothingQuality = "high";
  const src = (b: Box): [number, number, number, number] => [b.x * SW, b.y * SH, b.w * SW, b.h * SH];
  const A = boxes.A;
  if (layout === "center") c.drawImage(v, ...src(A), 0, 0, W, H);
  else if (layout === "blur") {
    const sw = (SH * 9) / 16;
    bg.drawImage(v, (SW - sw) / 2, 0, sw, SH, 0, 0, 54, 96);
    c.drawImage(bg.canvas, 0, 0, W, H); c.fillStyle = "rgba(0,0,0,.28)"; c.fillRect(0, 0, W, H);
    const h = (W * (A.h * SH)) / (A.w * SW);
    c.drawImage(v, ...src(A), 0, (H - h) / 2, W, h);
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
  for (const s of stks) if (cursor >= s.s && cursor < s.e) {
    cv.font = `${s.size / 2}px "Segoe UI Emoji","Apple Color Emoji",sans-serif`; cv.textAlign = "center"; cv.textBaseline = "middle"; cv.fillStyle = "#fff";
    cv.fillText(s.emoji, s.x * W, s.y * H);
  }
  for (const t of txts) if (cursor >= t.s && cursor < t.e) paintWords(t.t.trim().split(/\s+/).filter(Boolean), 999, -1, t.y * H, t.size / 2, t.color, t.x * W);
  const c = caps.find(x => cursor >= x.s && cursor < x.e);
  if (c) {
    const words = c.t.trim().split(/\s+/).filter(Boolean); if (!words.length) return;
    const idx = Math.min(words.length - 1, Math.floor(((cursor - c.s) / (c.e - c.s)) * words.length));
    paintWords(words, style.anim === "word" ? idx + 1 : words.length, style.anim === "none" ? -1 : idx, style.pos * H, style.size / 2, style.color, W / 2);
  }
  // cadre de selection d'un texte / sticker
  if (selItem && (selItem.k === "txt" || selItem.k === "stk")) {
    const it = selItem.k === "txt" ? txts[selItem.i] : stks[selItem.i];
    if (it && cursor >= it.s && cursor < it.e) { cv.strokeStyle = "#5b8cff"; cv.lineWidth = 2; cv.setLineDash([5, 4]); cv.strokeRect(it.x * W - 60, it.y * H - 40, 120, 80); cv.setLineDash([]); }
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
/** Texte / sticker : on les deplace en glissant directement sur l'apercu. */
function bindCanvas() {
  cvEl.onpointerdown = e => {
    const r = cvEl.getBoundingClientRect(), nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height;
    let best: Sel = null, bd = 0.13;
    txts.forEach((t, i) => { if (cursor >= t.s && cursor < t.e) { const d = Math.hypot(nx - t.x, ny - t.y); if (d < bd) { bd = d; best = { k: "txt", i }; } } });
    stks.forEach((t, i) => { if (cursor >= t.s && cursor < t.e) { const d = Math.hypot(nx - t.x, ny - t.y); if (d < bd) { bd = d; best = { k: "stk", i }; } } });
    if (best) { selItem = best; dragO = true; cvEl.setPointerCapture(e.pointerId); drawMaster(); dirty = true; }
  };
  cvEl.onpointermove = e => {
    if (!dragO || !selItem) return;
    const r = cvEl.getBoundingClientRect(), it = selItem.k === "txt" ? txts[selItem.i] : stks[selItem.i];
    it.x = clamp((e.clientX - r.left) / r.width, 0.03, 0.97); it.y = clamp((e.clientY - r.top) / r.height, 0.03, 0.97); dirty = true;
  };
  cvEl.onpointerup = cvEl.onpointercancel = () => { dragO = false; };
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
      const r = $("#srcw").getBoundingClientRect(), dx = (e.clientX - sx) / r.width, dy = (e.clientY - sy) / r.height, b = boxes[k];
      if (mode === "move") { b.x = clamp(st.x + dx, 0, 1 - b.w); b.y = clamp(st.y + dy, 0, 1 - b.h); }
      else {
        const ar = target(k);
        if (ar) { let w = clamp(st.w + dx, 0.06, 1 - st.x), h = hOf(w, ar); if (st.y + h > 1) { h = 1 - st.y; w = wOf(h, ar); } b.w = w; b.h = h; }
        else { b.w = clamp(st.w + dx, 0.06, 1 - st.x); b.h = clamp(st.h + dy, 0.06, 1 - st.y); }
      }
      applyBoxes(); dirty = true;
    };
    el.onpointerup = el.onpointercancel = () => { mode = ""; };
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
  if (k === "cap") return [caps[i].s, caps[i].e]; return [auds[i].at, auds[i].at + auds[i].dur];
}
function setSE(k: Kind, i: number, s: number, e: number) {
  if (k === "aud") { auds[i].at = Math.max(0, s); return; }
  const it = k === "txt" ? txts[i] : k === "stk" ? stks[i] : caps[i]; it.s = Math.max(0, s); it.e = Math.max(it.s + 0.3, e);
}
function drawMaster() {
  const T = Math.max(total, 1), pc = (t: number) => (t / T) * 100;
  const blk = (k: string, i: number, s: number, e: number, txt: string, cls = "", rz = true) =>
    `<div class="blk ${k}${cls}" data-k="${k}" data-i="${i}" style="left:${pc(s)}%;width:${Math.max(0.8, pc(e - s))}%"><span>${esc(txt)}</span>${rz ? '<i class="rz"></i>' : ""}</div>`;
  const on = (k: Kind, i: number) => (selItem && selItem.k === k && selItem.i === i ? " sel" : "");
  const rows = [
    segs.map((s, i) => blk("seg", i, starts[i], starts[i] + lens[i], `${i + 1} · ${s.speed}×${s.zoom > 1.001 ? " ⌕" : ""}`, i === sel ? " sel" : "", false)).join(""),
    txts.map((t, i) => blk("txt", i, t.s, t.e, t.t, on("txt", i))).join("") + stks.map((t, i) => blk("stk", i, t.s, t.e, t.emoji, on("stk", i))).join(""),
    auds.map((a, i) => blk("aud", i, a.at, a.at + a.dur, a.name, on("aud", i), false)).join(""),
    caps.map((c, i) => blk("cap", i, c.s, c.e, c.t, on("cap", i))).join(""),
  ];
  $("#mt").innerHTML = `<div class="ml">${["Vidéo", "Texte", "Audio", "Sous-titres"].map(n => `<span>${n}</span>`).join("")}</div>
    <div class="mtr" id="mtr">${rows.map(r => `<div class="trk">${r}</div>`).join("")}<div id="mph"></div></div>`;
}
function bindMaster() {
  const el = $("#mt"); let drag = "", it: { k: Kind; i: number } | null = null, o: [number, number] = [0, 0], x0 = 0;
  const rect = () => $("#mtr").getBoundingClientRect();
  const tAt = (x: number) => { const r = rect(); return clamp((x - r.left) / r.width, 0, 1) * Math.max(total, 1); };
  el.onpointerdown = e => {
    const tg = e.target as HTMLElement, b = tg.closest<HTMLElement>(".blk");
    if (!tg.closest("#mtr")) return;
    el.setPointerCapture(e.pointerId);
    if (!b) { drag = "scrub"; seekOut(tAt(e.clientX)); return; }
    const k = b.dataset.k as string, i = +b.dataset.i!;
    if (k === "seg") { sel = i; drag = "scrub"; selItem = null; update(); seekOut(tAt(e.clientX)); renderPanel(); return; }
    it = { k: k as Kind, i }; selItem = it; o = seItem(it.k, i); x0 = e.clientX;
    drag = tg.classList.contains("rz") ? "rz" : "mv"; drawMaster(); renderPanel(); dirty = true;
  };
  el.onpointermove = e => {
    if (drag === "scrub") { seekOut(tAt(e.clientX)); return; }
    if (!drag || !it) return;
    const dt = ((e.clientX - x0) / rect().width) * Math.max(total, 1);
    if (drag === "mv") setSE(it.k, it.i, o[0] + dt, o[1] + dt); else setSE(it.k, it.i, o[0], o[1] + dt);
    drawMaster(); dirty = true;
  };
  el.onpointerup = el.onpointercancel = () => { if (drag === "mv" || drag === "rz") renderPanel(); drag = ""; it = null; };
}
function playhead() {
  const ph = document.querySelector<HTMLElement>("#mph"); if (ph) ph.style.left = `${clamp((cursor / Math.max(total, 1)) * 100, 0, 100)}%`;
  const t = document.querySelector<HTMLElement>("#etime"); if (t) t.textContent = `${fmt1(cursor)} / ${fmt1(total)}`;
}
function deleteItem() {
  if (!selItem) return; const { k, i } = selItem;
  if (k === "txt") txts.splice(i, 1); else if (k === "stk") stks.splice(i, 1); else if (k === "cap") caps.splice(i, 1);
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

/* ================= panneaux ================= */
const row = (l: string, inner: string) => `<div class="srow"><span>${l}</span>${inner}</div>`;
const opts = (list: [string, string][], cur: string) => list.map(([v2, l]) => `<option value="${v2}"${v2 === cur ? " selected" : ""}>${l}</option>`).join("");
function renderPanel() {
  document.querySelectorAll<HTMLElement>("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === tab));
  const pn = $("#pn");
  if (tab === "seq") panelSeq(pn); else if (tab === "layout") panelLayout(pn); else if (tab === "text") panelText(pn);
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
function panelLayout(pn: HTMLElement) {
  pn.innerHTML = `<div class="grp"><div class="lbl">Mise en page</div>
    <div class="lay">${([["center", "Plein cadre"], ["blur", "Fond flouté"], ["split", "Split / PiP"]] as [Layout, string][])
      .map(([k, l]) => `<button data-l="${k}" class="${layout === k ? "on" : ""}"><span class="lg ${k}"></span>${l}</button>`).join("")}</div></div>
    ${layout === "split" ? `<div class="grp"><div class="lbl">Zone B (mini-carte, HUD…)</div>
      <div class="seg"><button data-p="top" class="${pipTop ? "on" : ""}">En haut</button><button data-p="bottom" class="${pipTop ? "" : "on"}">En bas</button></div>
      <div class="lbl">Taille de la zone B : <b id="prl">${Math.round(pipRatio * 100)} %</b></div><input id="pr" type="range" min="20" max="50" value="${Math.round(pipRatio * 100)}">
      <div class="lbl">Zone modifiée sur la vidéo</div>
      <div class="seg"><button data-a="A" class="${active === "A" ? "on" : ""}">A · principale</button><button data-a="B" class="${active === "B" ? "on" : ""}">B · mini-carte</button></div></div>` : ""}
    <p class="hint">Déplace le cadre sur la vidéo et agrandis-le avec la poignée en bas à droite. Le cadrage s'applique à toutes les séquences.</p>
    <button class="btn" id="rst">Réinitialiser le cadre</button>`;
  pn.querySelectorAll<HTMLElement>("[data-l]").forEach(b => (b.onclick = () => { layout = b.dataset.l as Layout; active = "A"; resetBoxes(); buildBoxes(); renderPanel(); dirty = true; }));
  pn.querySelectorAll<HTMLElement>("[data-p]").forEach(b => (b.onclick = () => { pipTop = b.dataset.p === "top"; renderPanel(); dirty = true; }));
  pn.querySelectorAll<HTMLElement>("[data-a]").forEach(b => (b.onclick = () => { active = b.dataset.a as K; renderPanel(); applyBoxes(); }));
  const pr = pn.querySelector<HTMLInputElement>("#pr");
  if (pr) pr.oninput = () => { pipRatio = Number(pr.value) / 100; fitBox("A"); fitBox("B"); $("#prl").textContent = pr.value + " %"; applyBoxes(); dirty = true; };
  $("#rst").onclick = () => { resetBoxes(); applyBoxes(); dirty = true; };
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
  pn.innerHTML = `<div class="grp"><div class="lbl">Piste principale (le jeu) : <b id="mvv">${Math.round(mainVol * 100)} %</b></div>
    <input id="mv" type="range" min="0" max="200" value="${Math.round(mainVol * 100)}"></div>
    <div class="grp"><div class="lbl">Musique / effets sonores</div><button class="btn" id="aadd">+ Ajouter un fichier audio</button></div>
    <div id="alist"></div>
    <p class="hint">Chaque piste a son volume et son point de départ (glisse son bloc dans la timeline). L'aperçu limite le volume à 100 % ; l'export applique jusqu'à 200 %.</p>`;
  const mv = $<HTMLInputElement>("#mv"); mv.oninput = () => { mainVol = Number(mv.value) / 100; $("#mvv").textContent = mv.value + " %"; v.volume = clamp(mainVol, 0, 1); };
  $("#aadd").onclick = async () => {
    const p = await open({ multiple: false, filters: [{ name: "Audio", extensions: ["mp3", "wav", "ogg", "m4a", "aac", "flac"] }] });
    const path = Array.isArray(p) ? p[0] : p; if (!path || typeof path !== "string") return;
    const el = new Audio(convertFileSrc(path)); el.preload = "auto";
    const a: Aud = { path, name: path.split(/[\\/]/).pop() ?? "audio", at: clamp(cursor, 0, total), vol: 1, dur: 10, el };
    el.onloadedmetadata = () => { if (isFinite(el.duration)) { a.dur = el.duration; drawMaster(); } };
    auds.push(a); selItem = { k: "aud", i: auds.length - 1 }; drawMaster(); panelAudio(pn);
  };
  const l = pn.querySelector<HTMLElement>("#alist")!;
  l.innerHTML = auds.map((a, i) => `<div class="au" data-i="${i}"><b title="${esc(a.path)}">${esc(a.name)}</b>
    <button class="x" aria-label="Supprimer">×</button>
    <label>Départ <input type="number" class="n" step="0.1" min="0" value="${a.at.toFixed(1)}"> s</label>
    <label>Volume <b>${Math.round(a.vol * 100)} %</b><input type="range" min="0" max="200" value="${Math.round(a.vol * 100)}"></label></div>`).join("");
  l.querySelectorAll<HTMLElement>(".au").forEach(r => {
    const a = auds[+r.dataset.i!];
    (r.querySelector(".x") as HTMLElement).onclick = () => { selItem = { k: "aud", i: +r.dataset.i! }; deleteItem(); };
    (r.querySelector("input.n") as HTMLInputElement).onchange = ev => { a.at = Math.max(0, Number((ev.target as HTMLInputElement).value)); drawMaster(); };
    const rg = r.querySelector<HTMLInputElement>("input[type=range]")!;
    rg.oninput = () => { a.vol = Number(rg.value) / 100; (rg.previousElementSibling as HTMLElement).textContent = rg.value + " %"; };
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
  if (!list.length && !tl.length) return null;
  const out: string[] = [], y = Math.round(style.pos * 1920), pre = `{\\an5\\pos(540,${y})}`;
  const ev = (s: number, e: number, txt: string, p = pre) => { if (e > s) out.push(`Dialogue: 0,${ts(s)},${ts(Math.min(e, total))},Default,,0,0,0,,${p}${txt}`); };
  for (const c of list) {
    const w = c.t.replace(/[{}\\]/g, "").trim().split(/\s+/), per = (c.e - c.s) / w.length, at = (i: number) => c.s + i * per;
    if (style.anim === "none") ev(c.s, c.e, w.join(" "));
    else if (style.anim === "word") w.forEach((_, i) => ev(at(i), i === w.length - 1 ? c.e : at(i + 1), w.slice(0, i + 1).join(" ")));
    else w.forEach((_, i) => ev(at(i), i === w.length - 1 ? c.e : at(i + 1), w.map((x, j) => j === i ? `{\\c&H${bgr(style.hl)}&}${x}{\\c&H${bgr(style.color)}&}` : x).join(" ")));
  }
  for (const t of tl) ev(t.s, t.e, t.t.replace(/[{}\\]/g, ""), `{\\an5\\pos(${Math.round(t.x * 1080)},${Math.round(t.y * 1920)})\\fs${t.size}\\c&H${bgr(t.color)}&\\fad(150,150)}`);
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 0\n\n[V4+ Styles]\n` +
    `Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
    `Style: Default,${style.font},${style.size},&H00${bgr(style.color)},&H00${bgr(style.color)},&H00${bgr(style.outline)},&H99000000,-1,0,0,0,100,100,0,0,1,${style.outlineW},${style.shadow},5,80,80,0,1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${out.join("\n")}\n`;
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
  exporting = true; v.pause();
  const btn = $<HTMLButtonElement>("#eexp"), pg = $("#eprog");
  btn.disabled = true; pg.hidden = false; $("#ebar").style.width = "0%"; $("#epct").textContent = "0 %";
  try {
    const stickers = await Promise.all(stks.map(async s => ({ png: await emojiPng(s.emoji), x: s.x, y: s.y, w: s.size, start: s.s, end: s.e })));
    const spec = {
      video: g.video, layout, a: boxes.A, b: layout === "split" ? boxes.B : null, pip_top: pipTop, pip_ratio: pipRatio, ass: buildAss(),
      segs: segs.map(s => ({ start: s.s, end: s.e, speed: s.speed, zoom: s.zoom, anim: s.anim, tr: s.tr, trd: s.trd })),
      main_vol: mainVol, audios: auds.map(a => ({ path: a.path, at: a.at, vol: a.vol })), stickers,
    };
    const p = await invoke<string>("render_vertical", { spec });
    ctx.toast("Short exporté (1080×1920, 60 fps)", p); ctx.changed?.();
  } catch (e) { ctx.toast(String(e)); }
  exporting = false; btn.disabled = false; pg.hidden = true;
}
