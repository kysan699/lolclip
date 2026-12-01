/* Editeur de Shorts verticaux 9:16 : cadrage, timeline, moments forts, sous-titres, export.
   Module isole : aucun code ne tourne tant que l'editeur n'est pas ouvert. */
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";

export interface EdGame { id: string; video: string; duration: number; champion: string;
  events: { kind: string; video_time: number; mine: boolean; detail?: string | null }[] }
export interface Ctx { toast: (m: string, path?: string) => void; back: () => void; changed?: () => void }
export const isEditorOpen = () => alive;
interface Box { x: number; y: number; w: number; h: number }
interface Cap { s: number; e: number; t: string }
interface Style { font: string; size: number; color: string; hl: string; outline: string; outlineW: number; shadow: number; anim: "none" | "word" | "highlight"; pos: number }
type Layout = "center" | "blur" | "split";
type K = "A" | "B";

const W = 540, H = 960; // apercu = moitie de 1080x1920
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const fmt = (t: number) => { const s = Math.max(0, Math.floor(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const FONTS = ["Impact", "Arial Black", "Segoe UI Black", "Bahnschrift", "Comic Sans MS"];
const DEF: Style = { font: "Impact", size: 84, color: "#ffffff", hl: "#ffe14a", outline: "#000000", outlineW: 6, shadow: 3, anim: "highlight", pos: 0.72 };

let alive = false, g: EdGame, ctx: Ctx, v: HTMLVideoElement, cv: CanvasRenderingContext2D, bg: CanvasRenderingContext2D;
let SW = 1920, SH = 1080, layout: Layout = "blur", boxes: Record<K, Box>, active: K = "A";
let pipTop = true, pipRatio = 0.35, t0 = 0, t1 = 30, tab = "layout";
let peaks: number[] = [], manual: number[] = [], caps: Cap[] = [], style: Style = { ...DEF };
let dirty = true, raf = 0, exporting = false, unl: UnlistenFn | null = null, keyFn: ((e: KeyboardEvent) => void) | null = null;
const dur = () => g.duration || v?.duration || 1;

/* ---------- geometrie ---------- */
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

/* ---------- ouverture ---------- */
export function openEditor(game: EdGame, c: Ctx, at = 0) {
  closeEditor();
  g = game; ctx = c; alive = true; layout = "blur"; active = "A"; tab = "layout";
  peaks = []; manual = []; caps = []; exporting = false; dirty = true;
  try { style = { ...DEF, ...JSON.parse(localStorage.getItem("vstyle") ?? "{}") }; } catch { style = { ...DEF }; }
  t0 = Math.max(0, g.duration ? Math.min(at, g.duration - 3) : at);
  t1 = g.duration ? Math.min(g.duration, t0 + 30) : t0 + 30; // duree inconnue (clip) : corrigee au chargement

  $("#page").innerHTML = `
  <div class="ed">
    <div class="edtop"><button class="back" id="eback">← Retour</button><h1>Éditeur vertical</h1><small>${esc(g.champion)} · 9:16 · 1080×1920 · 60 fps</small></div>
    <div class="edgrid">
      <section class="edl">
        <div class="srcw" id="srcw"><video id="ev" preload="auto"></video><div id="boxes"></div></div>
        <div class="edrow">
          <button class="btn" id="eplay">Lecture</button><span id="etime" class="mu">0:00</span><span class="sp"></span>
          <button class="btn" id="mk">+ Marqueur (M)</button>
          <button class="btn" id="pk">Détecter les moments forts audio</button>
        </div>
        <div class="lbl">Partie entière — glisse les poignées pour choisir 10 à 60 s</div>
        <div id="ovw"></div>
        <div class="edrow">
          <span>Début <b id="ts"></b></span><button class="btn s" data-n="s-">−1 s</button><button class="btn s" data-n="s+">+1 s</button>
          <span class="sp"></span><span id="elen"></span><span class="sp"></span>
          <span>Fin <b id="te"></b></span><button class="btn s" data-n="e-">−1 s</button><button class="btn s" data-n="e+">+1 s</button>
        </div>
        <div class="lbl">Clip sélectionné (zoom) — sous-titres et marqueurs</div>
        <div id="cb"></div>
        <div class="lbl">Moments suggérés <span class="mu">(clique pour cadrer un clip de 30 s)</span></div>
        <div id="sug" class="chips"></div>
        <p class="hint">Espace lecture · I début · O fin · M marqueur · ← → ±1 s · , ; image par image</p>
      </section>
      <aside class="edr">
        <canvas id="cv" width="${W}" height="${H}"></canvas>
        <button class="btn pri wide" id="eexp">Exporter le Short</button>
        <div class="prog" id="eprog" hidden><div id="ebar"></div><span id="epct">0 %</span><button class="btn s" id="ecan">Annuler</button></div>
        <div class="tabs" id="tabs">
          <button data-t="layout">Mise en page</button><button data-t="caps">Sous-titres</button><button data-t="style">Style</button>
        </div>
        <div id="pn"></div>
      </aside>
    </div>
  </div>`;

  v = $<HTMLVideoElement>("#ev");
  cv = $<HTMLCanvasElement>("#cv").getContext("2d")!;
  bg = document.createElement("canvas").getContext("2d")!; bg.canvas.width = 54; bg.canvas.height = 96;
  v.volume = Number(localStorage.getItem("vol") ?? 0.6);
  v.src = convertFileSrc(g.video);
  v.onloadedmetadata = () => {
    SW = v.videoWidth || 1920; SH = v.videoHeight || 1080;
    if (!g.duration) { g.duration = v.duration; t0 = clamp(t0, 0, Math.max(0, g.duration - 3)); t1 = Math.min(g.duration, t0 + 30); }
    $("#srcw").style.aspectRatio = `${SW} / ${SH}`;
    resetBoxes(); buildBoxes(); v.currentTime = t0; update();
  };
  v.onseeked = () => { dirty = true; };
  v.onplay = () => { $("#eplay").textContent = "Pause"; };
  v.onpause = () => { $("#eplay").textContent = "Lecture"; dirty = true; };

  $("#eback").onclick = () => { closeEditor(); ctx.back(); };
  $("#eplay").onclick = togglePlay; v.onclick = togglePlay;
  $("#mk").onclick = addMarker;
  $("#pk").onclick = detect;
  $("#eexp").onclick = exportNow;
  $("#ecan").onclick = () => invoke("cancel_export");
  document.querySelectorAll<HTMLElement>(".btn.s[data-n]").forEach(b => (b.onclick = () => nudge(b.dataset.n!)));
  $("#tabs").onclick = e => { const t = (e.target as HTMLElement).dataset.t; if (t) { tab = t; renderPanel(); } };
  bindOverview(); bindClipBar();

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
  if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
  if (keyFn) document.removeEventListener("keydown", keyFn);
  keyFn = null; unl?.(); unl = null;
}

/* ---------- boucle de rendu ---------- */
function tick() {
  if (!alive) return;
  if (!v.paused && (v.currentTime >= t1 || v.currentTime < t0 - 0.3)) v.currentTime = t0; // lecture en boucle sur le clip
  if (!v.paused || dirty) { draw(); playhead(); dirty = false; }
  raf = requestAnimationFrame(tick);
}
function togglePlay() {
  if (v.paused) { if (v.currentTime < t0 || v.currentTime >= t1) v.currentTime = t0; v.play(); } else v.pause();
}
const seek = (t: number) => { if (!v.seeking) v.currentTime = t; };
function update() {
  drawOverview(); drawClipBar(); drawSuggestions(); applyBoxes();
  $("#ts").textContent = fmt(t0); $("#te").textContent = fmt(t1);
  const len = t1 - t0;
  $("#elen").innerHTML = `Durée <b class="${len >= 10 ? "" : "warn"}">${len.toFixed(1)} s</b>${len < 10 ? ' <span class="mu">(idéal : 10 à 60 s)</span>' : ""}`;
  dirty = true;
}
function nudge(k: string) {
  const d = k.endsWith("+") ? 1 : -1;
  if (k[0] === "s") t0 = clamp(t0 + d, Math.max(0, t1 - 60), t1 - 3); else t1 = clamp(t1 + d, t0 + 3, Math.min(dur(), t0 + 60));
  seek(k[0] === "s" ? t0 : Math.max(t0, t1 - 0.1)); update();
}
function addMarker() { manual.push(v.currentTime); manual.sort((a, b) => a - b); update(); }
function focusAt(t: number) { t0 = clamp(t - 12, 0, Math.max(0, dur() - 30)); t1 = Math.min(dur(), t0 + 30); seek(t0); update(); }

function onKey(e: KeyboardEvent) {
  const tg = e.target as HTMLElement;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tg.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === " ") { e.preventDefault(); togglePlay(); }
  else if (k === "i") { t0 = clamp(v.currentTime, Math.max(0, t1 - 60), t1 - 3); update(); }
  else if (k === "o") { t1 = clamp(v.currentTime, t0 + 3, Math.min(dur(), t0 + 60)); update(); }
  else if (k === "m") addMarker();
  else if (k === "arrowleft") { e.preventDefault(); seek(Math.max(0, v.currentTime - 1)); }
  else if (k === "arrowright") { e.preventDefault(); seek(Math.min(dur(), v.currentTime + 1)); }
  else if (k === ",") { v.pause(); seek(Math.max(0, v.currentTime - 1 / 60)); }
  else if (k === ";" || k === ".") { v.pause(); seek(v.currentTime + 1 / 60); }
}

/* ---------- apercu vertical (canvas) ---------- */
function draw() {
  if (v.readyState < 2) return;
  cv.fillStyle = "#000"; cv.fillRect(0, 0, W, H);
  cv.imageSmoothingEnabled = true; cv.imageSmoothingQuality = "high";
  const src = (b: Box): [number, number, number, number] => [b.x * SW, b.y * SH, b.w * SW, b.h * SH];
  const A = boxes.A;
  if (layout === "center") cv.drawImage(v, ...src(A), 0, 0, W, H);
  else if (layout === "blur") {
    const sw = (SH * 9) / 16; // fond : meme flux, zoome (cover) puis agrandi depuis une petite image = flou leger
    bg.drawImage(v, (SW - sw) / 2, 0, sw, SH, 0, 0, 54, 96);
    cv.drawImage(bg.canvas, 0, 0, W, H); cv.fillStyle = "rgba(0,0,0,.28)"; cv.fillRect(0, 0, W, H);
    const h = (W * (A.h * SH)) / (A.w * SW);
    cv.drawImage(v, ...src(A), 0, (H - h) / 2, W, h);
  } else {
    const h2 = hb() / 2, ha = H - h2, ty = pipTop ? h2 : 0, by = pipTop ? 0 : ha;
    cv.drawImage(v, ...src(A), 0, ty, W, ha);
    cv.drawImage(v, ...src(boxes.B), 0, by, W, h2);
  }
  drawCaption(v.currentTime);
}
function drawCaption(t: number) {
  const c = caps.find(x => t >= x.s && t < x.e); if (!c) return;
  const words = c.t.trim().split(/\s+/).filter(Boolean); if (!words.length) return;
  const idx = Math.min(words.length - 1, Math.floor(((t - c.s) / (c.e - c.s)) * words.length));
  const shown = style.anim === "word" ? idx + 1 : words.length, hi = style.anim === "none" ? -1 : idx;
  const px = style.size / 2;
  cv.font = `bold ${px}px "${style.font}"`; cv.textBaseline = "middle"; cv.textAlign = "left"; cv.lineJoin = "round";
  const sp = cv.measureText(" ").width, ws = words.slice(0, shown).map(w => cv.measureText(w).width);
  const lines: number[][] = []; let line: number[] = [], lw = 0;
  ws.forEach((m, i) => {
    if (line.length && lw + sp + m > W * 0.88) { lines.push(line); line = []; lw = 0; }
    lw += (line.length ? sp : 0) + m; line.push(i);
  });
  if (line.length) lines.push(line);
  const lh = px * 1.15; let y = style.pos * H - ((lines.length - 1) * lh) / 2;
  for (const ln of lines) {
    let x = (W - (ln.reduce((s, i) => s + ws[i], 0) + sp * (ln.length - 1))) / 2;
    for (const i of ln) {
      if (style.outlineW > 0) {
        cv.shadowColor = "rgba(0,0,0,.85)"; cv.shadowOffsetX = cv.shadowOffsetY = style.shadow / 2;
        cv.lineWidth = style.outlineW; cv.strokeStyle = style.outline; cv.strokeText(words[i], x, y);
      }
      cv.shadowColor = "transparent"; cv.fillStyle = i === hi ? style.hl : style.color; cv.fillText(words[i], x, y);
      x += ws[i] + sp;
    }
    y += lh;
  }
}

/* ---------- recadrage sur la video source ---------- */
function buildBoxes() {
  const host = $("#boxes");
  const ks: K[] = layout === "split" ? ["A", "B"] : ["A"];
  host.innerHTML = ks.map(k => `<div class="cb ${k}" data-k="${k}"><span class="hd"></span><i>${k}</i></div>`).join("");
  host.querySelectorAll<HTMLElement>(".cb").forEach(el => {
    const k = el.dataset.k as K; let mode = "", sx = 0, sy = 0, st: Box = boxes[k];
    el.onpointerdown = e => {
      active = k; mode = (e.target as HTMLElement).classList.contains("hd") ? "size" : "move";
      sx = e.clientX; sy = e.clientY; st = { ...boxes[k] }; el.setPointerCapture(e.pointerId); e.preventDefault(); applyBoxes();
    };
    el.onpointermove = e => {
      if (!mode) return;
      const r = $("#srcw").getBoundingClientRect(), dx = (e.clientX - sx) / r.width, dy = (e.clientY - sy) / r.height, b = boxes[k];
      if (mode === "move") { b.x = clamp(st.x + dx, 0, 1 - b.w); b.y = clamp(st.y + dy, 0, 1 - b.h); }
      else {
        const ar = target(k);
        if (ar) {
          let w = clamp(st.w + dx, 0.06, 1 - st.x), h = hOf(w, ar);
          if (st.y + h > 1) { h = 1 - st.y; w = wOf(h, ar); }
          b.w = w; b.h = h;
        } else { b.w = clamp(st.w + dx, 0.06, 1 - st.x); b.h = clamp(st.h + dy, 0.06, 1 - st.y); }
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

/* ---------- timeline : vue d'ensemble ---------- */
const catOf = (k: string) => k === "kill" || k === "multikill" ? "k" : k === "death" ? "d" : k === "assist" ? "a" : "o";
function drawOverview() {
  const d = dur(), pc = (t: number) => (t / d) * 100;
  const ev = g.events.filter(e => e.mine && e.kind !== "assist").map(e => `<i class="m ${catOf(e.kind)}" style="left:${pc(e.video_time)}%"></i>`).join("");
  const pk = peaks.map(t => `<i class="m p" style="left:${pc(t)}%"></i>`).join("");
  const mn = manual.map(t => `<i class="m u" style="left:${pc(t)}%"></i>`).join("");
  $("#ovw").innerHTML = `${ev}${pk}${mn}<div class="sel" style="left:${pc(t0)}%;width:${pc(t1 - t0)}%"><span class="hl"></span><span class="hr"></span></div>`;
}
function bindOverview() {
  const el = $("#ovw"); let mode = "", off = 0;
  const tAt = (e: PointerEvent) => { const r = el.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * dur(); };
  el.onpointerdown = e => {
    const t = tAt(e), c = (e.target as HTMLElement).classList;
    if (c.contains("hl")) mode = "l"; else if (c.contains("hr")) mode = "r";
    else if (c.contains("sel")) { mode = "m"; off = t - t0; }
    else { focusAt(t + 12); return; }
    el.setPointerCapture(e.pointerId);
  };
  el.onpointermove = e => {
    if (!mode) return;
    const t = tAt(e), len = t1 - t0;
    if (mode === "l") { t0 = clamp(t, Math.max(0, t1 - 60), t1 - 3); seek(t0); }
    else if (mode === "r") { t1 = clamp(t, t0 + 3, Math.min(dur(), t0 + 60)); seek(Math.max(t0, t1 - 0.1)); }
    else { t0 = clamp(t - off, 0, dur() - len); t1 = t0 + len; seek(t0); }
    update();
  };
  el.onpointerup = el.onpointercancel = () => { mode = ""; };
}

/* ---------- timeline : clip (zoom) ---------- */
function drawClipBar() {
  const len = t1 - t0, pc = (t: number) => clamp(((t - t0) / len) * 100, 0, 100);
  const cb = caps.filter(c => c.e > t0 && c.s < t1).map(c => `<b class="cap" style="left:${pc(c.s)}%;width:${pc(c.e) - pc(c.s)}%" title="${esc(c.t)}">${esc(c.t)}</b>`).join("");
  const mk = [...peaks.map(t => ["p", t]), ...manual.map(t => ["u", t]), ...g.events.filter(e => e.mine).map(e => [catOf(e.kind), e.video_time])]
    .filter(([, t]) => (t as number) >= t0 && (t as number) <= t1).map(([c, t]) => `<i class="m ${c}" style="left:${pc(t as number)}%"></i>`).join("");
  $("#cb").innerHTML = `${mk}${cb}<div id="ph"></div>`;
}
function bindClipBar() {
  const el = $("#cb"); let down = false;
  const at = (e: PointerEvent) => { const r = el.getBoundingClientRect(); seek(t0 + clamp((e.clientX - r.left) / r.width, 0, 1) * (t1 - t0)); };
  el.onpointerdown = e => { down = true; el.setPointerCapture(e.pointerId); at(e); };
  el.onpointermove = e => { if (down) at(e); };
  el.onpointerup = el.onpointercancel = () => { down = false; };
}
function playhead() {
  const ph = document.querySelector<HTMLElement>("#ph");
  if (ph) ph.style.left = `${clamp(((v.currentTime - t0) / (t1 - t0)) * 100, 0, 100)}%`;
  const t = document.querySelector<HTMLElement>("#etime"); if (t) t.textContent = `${fmt(v.currentTime)} / ${fmt(dur())}`;
}

/* ---------- moments forts ---------- */
const NAMES: Record<string, string> = { kill: "Kill", multikill: "Multikill", death: "Mort", dragon: "Dragon", baron: "Baron", herald: "Héraut", turret: "Tourelle", inhibitor: "Inhib." };
function drawSuggestions() {
  const items = [
    ...g.events.filter(e => e.mine && e.kind !== "assist").map(e => ({ t: e.video_time, c: catOf(e.kind), l: NAMES[e.kind] ?? e.kind })),
    ...peaks.map(t => ({ t, c: "p", l: "Pic audio" })),
    ...manual.map(t => ({ t, c: "u", l: "Marqueur" })),
  ].sort((a, b) => a.t - b.t);
  $("#sug").innerHTML = items.length
    ? items.map((x, i) => `<button class="chip2 ${x.c}" data-i="${i}">${x.l} ${fmt(x.t)}${x.c === "u" ? ' <span class="rm" data-rm="1">×</span>' : ""}</button>`).join("")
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

/* ---------- panneaux ---------- */
function renderPanel() {
  document.querySelectorAll<HTMLElement>("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === tab));
  const pn = $("#pn");
  if (tab === "layout") {
    pn.innerHTML = `<div class="grp"><div class="lbl">Mise en page</div>
      <div class="lay">${([["center", "Plein cadre"], ["blur", "Fond flouté"], ["split", "Split / PiP"]] as [Layout, string][])
        .map(([k, l]) => `<button data-l="${k}" class="${layout === k ? "on" : ""}"><span class="lg ${k}"></span>${l}</button>`).join("")}</div></div>
      ${layout === "split" ? `<div class="grp"><div class="lbl">Zone B (mini-carte, HUD…)</div>
        <div class="seg"><button data-p="top" class="${pipTop ? "on" : ""}">En haut</button><button data-p="bottom" class="${pipTop ? "" : "on"}">En bas</button></div>
        <div class="lbl">Taille de la zone B : <b id="prl">${Math.round(pipRatio * 100)} %</b></div><input id="pr" type="range" min="20" max="50" value="${Math.round(pipRatio * 100)}">
        <div class="lbl">Zone modifiée sur la vidéo</div>
        <div class="seg"><button data-a="A" class="${active === "A" ? "on" : ""}">A · principale</button><button data-a="B" class="${active === "B" ? "on" : ""}">B · mini-carte</button></div></div>` : ""}
      <p class="hint">Déplace le cadre sur la vidéo et agrandis-le avec la poignée en bas à droite.</p>
      <button class="btn" id="rst">Réinitialiser le cadre</button>`;
    pn.querySelectorAll<HTMLElement>("[data-l]").forEach(b => (b.onclick = () => { layout = b.dataset.l as Layout; active = "A"; resetBoxes(); buildBoxes(); renderPanel(); update(); }));
    pn.querySelectorAll<HTMLElement>("[data-p]").forEach(b => (b.onclick = () => { pipTop = b.dataset.p === "top"; renderPanel(); dirty = true; }));
    pn.querySelectorAll<HTMLElement>("[data-a]").forEach(b => (b.onclick = () => { active = b.dataset.a as K; renderPanel(); applyBoxes(); }));
    const pr = pn.querySelector<HTMLInputElement>("#pr");
    if (pr) pr.oninput = () => { pipRatio = Number(pr.value) / 100; fitBox("A"); fitBox("B"); $("#prl").textContent = pr.value + " %"; applyBoxes(); dirty = true; };
    $("#rst").onclick = () => { resetBoxes(); applyBoxes(); dirty = true; };
  } else if (tab === "caps") {
    pn.innerHTML = `<div class="grp"><div class="lbl">Texte rapide : collé puis réparti sur tout le clip</div>
      <textarea id="ct" rows="3" placeholder="Colle ou écris ton texte ici…"></textarea>
      <button class="btn" id="csp">Répartir sur le clip</button></div>
      <div class="grp"><div class="lbl">Ajouter une ligne à la position de lecture</div>
      <div class="edrow"><input id="cl" class="tx" placeholder="Texte…"><button class="btn" id="cad">Ajouter</button></div></div>
      <div class="lbl">Lignes (${caps.length})</div><div id="clist"></div>
      <p class="hint">Transcription automatique (Whisper) : pas encore incluse, la saisie est manuelle.</p>`;
    $("#csp").onclick = () => {
      const w = $<HTMLTextAreaElement>("#ct").value.trim().split(/\s+/).filter(Boolean); if (!w.length) return;
      const n = 4, chunks: string[] = []; for (let i = 0; i < w.length; i += n) chunks.push(w.slice(i, i + n).join(" "));
      const d = (t1 - t0) / chunks.length; caps = chunks.map((t, i) => ({ s: t0 + i * d, e: t0 + (i + 1) * d, t })); capsChanged();
    };
    $("#cad").onclick = () => {
      const i = $<HTMLInputElement>("#cl"), t = i.value.trim(); if (!t) return;
      const s = clamp(v.currentTime, t0, t1 - 0.5); caps.push({ s, e: Math.min(t1, s + 2.5), t }); i.value = ""; capsChanged();
    };
    renderCapList();
  } else {
    const row = (l: string, inner: string) => `<div class="srow"><span>${l}</span>${inner}</div>`;
    pn.innerHTML = `<div class="grp">
      ${row("Police", `<select data-s="font">${FONTS.map(f => `<option${f === style.font ? " selected" : ""}>${f}</option>`).join("")}</select>`)}
      ${row("Taille", `<input type="range" data-s="size" min="40" max="130" value="${style.size}">`)}
      ${row("Couleur du texte", `<input type="color" data-s="color" value="${style.color}">`)}
      ${row("Mot en surbrillance", `<input type="color" data-s="hl" value="${style.hl}">`)}
      ${row("Contour", `<input type="color" data-s="outline" value="${style.outline}">`)}
      ${row("Épaisseur du contour", `<input type="range" data-s="outlineW" min="0" max="14" value="${style.outlineW}">`)}
      ${row("Ombre portée", `<input type="range" data-s="shadow" min="0" max="10" value="${style.shadow}">`)}
      ${row("Position verticale", `<input type="range" data-s="pos" min="30" max="92" value="${Math.round(style.pos * 100)}">`)}
      ${row("Animation", `<select data-s="anim"><option value="none"${style.anim === "none" ? " selected" : ""}>Aucune</option><option value="word"${style.anim === "word" ? " selected" : ""}>Mot par mot</option><option value="highlight"${style.anim === "highlight" ? " selected" : ""}>Surbrillance</option></select>`)}
    </div>`;
    pn.querySelectorAll<HTMLInputElement>("[data-s]").forEach(i => (i.oninput = i.onchange = () => {
      const k = i.dataset.s as keyof Style, val = i.value;
      (style as any)[k] = k === "font" || k === "color" || k === "hl" || k === "outline" || k === "anim" ? val : k === "pos" ? Number(val) / 100 : Number(val);
      localStorage.setItem("vstyle", JSON.stringify(style)); dirty = true;
    }));
  }
}
function capsChanged() { caps.sort((a, b) => a.s - b.s); renderCapList(); drawClipBar(); dirty = true; }
function renderCapList() {
  const l = document.querySelector<HTMLElement>("#clist"); if (!l) return;
  l.innerHTML = caps.map((c, i) => `<div class="cr"><input class="n" type="number" step="0.1" value="${c.s.toFixed(1)}" data-i="${i}" data-f="s">
    <input class="n" type="number" step="0.1" value="${c.e.toFixed(1)}" data-i="${i}" data-f="e"><input class="tx" value="${esc(c.t)}" data-i="${i}" data-f="t">
    <button class="x" data-d="${i}" aria-label="Supprimer">×</button></div>`).join("");
  l.querySelectorAll<HTMLInputElement>("input").forEach(i => (i.onchange = () => {
    const c = caps[+i.dataset.i!], f = i.dataset.f!;
    if (f === "t") c.t = i.value; else (c as any)[f] = Math.max(0, Number(i.value));
    if (c.e <= c.s) c.e = c.s + 0.5;
    capsChanged();
  }));
  l.querySelectorAll<HTMLElement>(".x").forEach(b => (b.onclick = () => { caps.splice(+b.dataset.d!, 1); capsChanged(); }));
}

/* ---------- sous-titres ASS (temps relatifs au debut du clip) ---------- */
const bgr = (hex: string) => hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3);
const ts = (t: number) => { const c = Math.round(Math.max(0, t) * 100), h = Math.floor(c / 360000), m = Math.floor((c % 360000) / 6000), s = Math.floor((c % 6000) / 100); return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`; };
function buildAss(): string | null {
  const list = caps.filter(c => c.e > t0 && c.s < t1 && c.t.trim()); if (!list.length) return null;
  const y = Math.round(style.pos * 1920), pre = `{\\an5\\pos(540,${y})}`, rel = (t: number) => clamp(t, t0, t1) - t0;
  const out: string[] = [];
  const ev = (s: number, e: number, txt: string) => { if (e > s) out.push(`Dialogue: 0,${ts(rel(s))},${ts(rel(e))},Default,,0,0,0,,${pre}${txt}`); };
  for (const c of list) {
    const w = c.t.replace(/[{}\\]/g, "").trim().split(/\s+/), per = (c.e - c.s) / w.length, at = (i: number) => c.s + i * per;
    if (style.anim === "none") ev(c.s, c.e, w.join(" "));
    else if (style.anim === "word") w.forEach((_, i) => ev(at(i), i === w.length - 1 ? c.e : at(i + 1), w.slice(0, i + 1).join(" ")));
    else w.forEach((_, i) => ev(at(i), i === w.length - 1 ? c.e : at(i + 1),
      w.map((x, j) => j === i ? `{\\c&H${bgr(style.hl)}&}${x}{\\c&H${bgr(style.color)}&}` : x).join(" ")));
  }
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 0\n\n[V4+ Styles]\n` +
    `Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
    `Style: Default,${style.font},${style.size},&H00${bgr(style.color)},&H00${bgr(style.color)},&H00${bgr(style.outline)},&H99000000,-1,0,0,0,100,100,0,0,1,${style.outlineW},${style.shadow},5,80,80,0,1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${out.join("\n")}\n`;
}

/* ---------- export ---------- */
async function exportNow() {
  if (exporting) return;
  exporting = true; v.pause();
  const btn = $<HTMLButtonElement>("#eexp"), pg = $("#eprog");
  btn.disabled = true; pg.hidden = false; $("#ebar").style.width = "0%"; $("#epct").textContent = "0 %";
  const spec = { video: g.video, start: t0, end: t1, layout, a: boxes.A, b: layout === "split" ? boxes.B : null, pip_top: pipTop, pip_ratio: pipRatio, ass: buildAss() };
  try { const p = await invoke<string>("render_vertical", { spec }); ctx.toast("Short exporté (1080×1920, 60 fps)", p); ctx.changed?.(); }
  catch (e) { ctx.toast(String(e)); }
  exporting = false; btn.disabled = false; pg.hidden = true;
}
