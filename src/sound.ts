/* Moteur des sons d'interface et de clavier (Web Audio). (agent `player`)
   Les sons des switches sont calcules a partir de switches.ts, une fois, puis gardes en memoire. Le choix du son d'une touche est dans soundprefs.ts.
   Clavier : ecouteurs de CETTE fenetre seulement. La touche sert a choisir un son, elle n'est ni gardee ni journalisee, et rien n'est jamais bloque. */
import { invoke } from "@tauri-apps/api/core";
import { chooseSound, cleanSound, gainFor, isBig, rateFor, readSound, SOUND_KEY, type Phase, type SoundPrefs } from "./soundprefs";
import { findSwitch, type Hit, type SwitchDef } from "./switches";

/* ---------- synthese (calcul pur : ni AudioContext ni DOM) ---------- */
const SR = 48000, VARIANTS = 3, MAX_S = 0.24;
/** Hasard reproductible : une variante sonne toujours pareil. */
const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/** Force percue approchee : 30 ms les plus fortes, graves attenues (une petite enceinte ne les rend pas). */
export function loudness(d: Float32Array): number {
  const a = 1 - Math.exp(-2 * Math.PI * 200 / SR), w = Math.round(SR * 0.03), e = new Float32Array(d.length); let lp = 0, s = 0, m = 0;
  for (let i = 0; i < d.length; i++) { lp += a * (d[i] - lp); e[i] = (d[i] - lp) ** 2; s += e[i] - (i >= w ? e[i - w] : 0); if (s > m) m = s; }
  return Math.sqrt(m / w);
}
/** Un choc : corps resonant (sinus amortis, legerement descendants), souffle filtre, claquement facultatif. `big` < 1 : plus grave et plus long. */
export function renderHit(h: Hit, big = 1, seed = 1): Float32Array {
  const r = rng(seed), long = 1 / Math.sqrt(big), tb = h.bodyMs / 1000 * long / 3, tn = h.noiseMs / 1000 * long / 3, tau = 2 * Math.PI / SR;
  const len = Math.round(SR * Math.min(MAX_S, Math.max(0.03, 8 * Math.max(tb, tn)))), out = new Float32Array(len), fb = h.body * big * (0.98 + r() * 0.04);
  // souffle : bruit blanc dans un passe-bande, ramene au meme niveau quelle que soit la frequence
  const w = Math.min(0.9, h.noise * (0.5 + big / 2) / SR) * 2 * Math.PI, al = Math.sin(w) / 1.6, a0 = 1 + al, b0 = al / a0, a1 = -2 * Math.cos(w) / a0, a2 = (1 - al) / a0, lvl = 1.1 * Math.sqrt(1.6 * Math.PI / w);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0, p1 = 0, p2 = 0;
  for (let i = -200; i < len; i++) {   // les 200 premiers echantillons lancent le filtre : l'attaque est pleine tout de suite
    const x = r() * 2 - 1, y = b0 * (x - x2) - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; if (i < 0) continue;
    const t = i / SR, f = fb * (1 + 0.25 * Math.exp(-t / 0.006)), on = 1 - Math.exp(-t / 0.0002); p1 += f * tau; p2 += f * 2.76 * tau;
    let v = h.bodyVol * (Math.sin(p1) * Math.exp(-t / tb) + 0.28 * Math.sin(p2) * Math.exp(-t / (tb * 0.45))) + h.noiseVol * lvl * 0.6 * y * Math.exp(-t / tn);
    if (h.click && h.clickVol) v += h.clickVol * (Math.sin(h.click * tau * i) * Math.exp(-t / 0.0022) + 0.4 * Math.sin(h.click * 1.53 * tau * i) * Math.exp(-t / 0.0012));
    out[i] = v * on;
  }
  const f = Math.min(len, Math.round(SR * 0.008)); for (let i = 0; i < f; i++) out[len - 1 - i] *= 0.5 - 0.5 * Math.cos(Math.PI * i / f);   // fin a zero : pas de clic parasite
  return out;
}
export type Bank = Record<"down" | "up" | "bigDown" | "bigUp", Float32Array[]>;
/** Tous les sons d'un switch, ramenes a une force voisine d'un switch a l'autre (un modele discret le reste un peu). */
export function renderSwitch(s: SwitchDef): Bank {
  const l = loudness(renderHit(s.down)), char = Math.min(1.3, Math.max(0.6, (l / 0.14) ** 0.35)), g = 0.13 * char / Math.max(1e-4, l);
  const mk = (h: Hit, big: number, k: number) => Array.from({ length: VARIANTS }, (_, i) => { const d = renderHit(h, big, 1 + i * 97 + k); let m = 0; for (const x of d) m = Math.max(m, Math.abs(x)); const q = Math.min(g, 0.85 / Math.max(1e-4, m)); return d.map(x => x * q); });
  return { down: mk(s.down, 1, 0), up: mk(s.up, 1, 11), bigDown: mk(s.down, s.big, 23), bigUp: mk(s.up, s.big, 31) };
}
/** Passe-bas a deux poles (12 dB par octave), sur place. */
function lowpass(d: Float32Array, hz: number) { const a = 1 - Math.exp(-2 * Math.PI * hz / SR); let u = 0, v = 0; for (let i = 0; i < d.length; i++) { u += a * (d[i] - u); v += a * (u - v); d[i] = v; } }
/** Clic d'un bouton : petit « toc » feutre. Montee progressive (4 ms) et descente en cosinus, donc ni claquement ni coupure ; presque rien au-dessus de 2,5 kHz. */
export function renderClick(i = 0): Float32Array {
  const len = Math.round(SR * 0.07), out = new Float32Array(len), r = rng(40 + i * 97), f0 = 430 * (1 + (i - 1) * 0.035); let a = 0, b = 0;
  for (let k = 0; k < len; k++) {
    const t = k / SR, f = f0 * (1 + 0.12 * Math.exp(-t / 0.01)), up = t < 0.004 ? 0.5 - 0.5 * Math.cos(Math.PI * t / 0.004) : 1, end = Math.min(1, (len - 1 - k) / (SR * 0.02)); a += 2 * Math.PI * f / SR; b += 2 * Math.PI * f * 2 / SR;
    out[k] = up * (0.5 - 0.5 * Math.cos(Math.PI * end)) * (Math.sin(a) * Math.exp(-t / 0.014) + 0.15 * Math.sin(b) * Math.exp(-t / 0.007) + 0.12 * (r() * 2 - 1) * Math.exp(-t / 0.005));
  }
  lowpass(out, 2000); const g = UI_LOUD / Math.max(1e-4, loudness(out)); return out.map(x => x * g);
}
/** Force des sons d'interface : moitie de l'ancien clic (0,07). Fixe ici, et non dans le volume : les reglages deja enregistres en profitent aussi. */
const UI_LOUD = 0.035;
/** Glissement discret d'un onglet : souffle grave dont la hauteur monte un peu. */
export function renderTab(): Float32Array {
  const r = rng(7), len = Math.round(SR * 0.12), out = new Float32Array(len); let lo = 0, bp = 0;
  for (let i = 0; i < len; i++) { const u = i / len, f = 2 * Math.sin(Math.PI * (380 + 620 * u) / SR), hi = (r() * 2 - 1) - lo - 0.9 * bp; bp += f * hi; lo += f * bp; out[i] = bp * Math.sin(Math.PI * Math.sqrt(u)) ** 2; }
  lowpass(out, 1800); const g = UI_LOUD / Math.max(1e-4, loudness(out)); return out.map(x => x * g);
}
/** Entre deux sons d'interface : des clics tres rapproches ne s'empilent pas. */
export const UI_GAP_MS = 45;

/* ---------- etat ---------- */
type Ctx = AudioContext & { setSinkId?: (id: string) => Promise<void>; sinkId?: string };
interface Graph { ctx: Ctx; all: GainNode; ui: GainNode; key: GainNode }
interface Voice { src: AudioBufferSourceNode; g: GainNode }
const MAX_VOICES = 24, IDLE_MS = 20000, LATE_MS = 150, /** Le compresseur demarre en fondu : seul le tout premier son attend ces 60 ms, sinon il serait etouffe. */ WARM_S = 0.06;
let p: SoundPrefs = readSound(null), held = false, wired = false, stored = true;
let G: Graph | null = null, retryAt = 0, asleep = false, idle = 0, voices: Voice[] = [], preview: Voice[] = [], previewId = 0;
const quiet = <T>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };
const store = () => quiet(() => localStorage.getItem(SOUND_KEY)) ?? null;

export const soundPrefs = () => p;
/** Faux si le dernier reglage n'a pas pu etre enregistre (stockage plein) : il reste actif jusqu'a la fermeture. */
export const soundStored = () => stored;
export function setSound(next: SoundPrefs) {
  p = cleanSound(next); stored = quiet(() => { localStorage.setItem(SOUND_KEY, JSON.stringify(p)); return true; }) ?? false;
  for (const id of files.keys()) if (!p.files.some(f => f.id === id)) files.delete(id);
  if (p.mute) stopAll(); levels(); applySink(); preload(); window.dispatchEvent(new Event("sound-prefs"));
}
export function initSound() {
  p = readSound(store()); preload(); levels(); if (wired) return; wired = true;
  const o = { capture: true, passive: true };
  window.addEventListener("keydown", e => { if (!e.repeat) strike(e.code, "down"); }, o); window.addEventListener("keyup", e => strike(e.code, "up"), o);
  window.addEventListener("pointerdown", onPointer, o);
  quiet(() => navigator.mediaDevices?.addEventListener("devicechange", () => { if (p.sink) applySink(true); }));
}
/** Coupe les sons sans toucher aux reglages (enregistrement du son du PC en cours). */
export function holdSounds(on: boolean) { held = on; if (on) stopAll(); }
export const soundsHeld = () => held;

/* ---------- moteur ---------- */
function build(): Graph {
  const ctx = new AudioContext({ latencyHint: "interactive" }) as Ctx, gain = (v: number) => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const all = gain(1), ui = gain(gainFor(p.ui.vol)), key = gain(gainFor(p.key.vol)), c = ctx.createDynamicsCompressor(), trim = gain(OUT_TRIM), sh = ctx.createWaveShaper();
  c.threshold.value = -10; c.knee.value = 8; c.ratio.value = 6; c.attack.value = 0.002; c.release.value = 0.09;
  sh.curve = softCurve(); ui.connect(all); key.connect(all); all.connect(c).connect(trim).connect(sh).connect(ctx.destination);
  return { ctx, all, ui, key };
}
/** Compense le gain que le compresseur ajoute de lui-meme. */
const OUT_TRIM = 0.72;
/** Dernier garde-fou : droit jusqu'a 0,7, puis arrondi, jamais au-dela de 0,97. */
function softCurve() { const n = 2049, c = new Float32Array(n); for (let i = 0; i < n; i++) { const x = i / (n - 1) * 2 - 1, a = Math.abs(x); c[i] = Math.sign(x) * (a < 0.7 ? a : 0.7 + 0.27 * Math.tanh((a - 0.7) / 0.27)); } return c; }
/** Moteur pret a jouer, cree au premier son (donc apres un geste). Null : sons coupes ou audio indisponible. */
function engine(): Graph | null {
  if (held || p.mute) return null;
  try {
    if (G?.ctx.state === "closed") { G = null; voices = []; }
    if (!G) { if (performance.now() < retryAt) return null; retryAt = performance.now() + 5000; G = build(); asleep = false; sinkTried = ""; applySink(); }
    const { ctx } = G; clearTimeout(idle); idle = window.setTimeout(sleep, IDLE_MS);
    if (ctx.state !== "running" || asleep) {
      asleep = false; ctx.resume().catch(() => { /* reessaye au prochain geste */ });
      setTimeout(() => { if (ctx.state !== "running") stopAll(); }, 600);   // reveil impossible : pas de rafale en retard
    }
    return G;
  } catch { return null; }
}
function sleep() { if (G?.ctx.state === "running") { asleep = true; G.ctx.suspend().catch(() => { asleep = false; }); } }
function levels() { const g = G; if (g) quiet(() => { const t = g.ctx.currentTime; g.ui.gain.setTargetAtTime(gainFor(p.ui.vol), t, 0.01); g.key.gain.setTargetAtTime(gainFor(p.key.vol), t, 0.01); }); }
function cut(v: Voice) { quiet(() => { const c = v.g.context; if (c.state !== "running") { v.src.stop(); v.g.disconnect(); return; } v.g.gain.setTargetAtTime(0, c.currentTime, 0.004); v.src.stop(c.currentTime + 0.03); }); }
function stopAll() { previewId++; const l = voices; voices = []; preview = []; l.forEach(cut); }
function fire(b: AudioBuffer, bus: "ui" | "key", rate = 1, delay = 0): Voice | null {
  const g = engine(); if (!g) return null;
  try {
    while (voices.length >= MAX_VOICES) cut(voices.shift()!);
    const src = g.ctx.createBufferSource(), out = g.ctx.createGain(), v = { src, g: out }; src.buffer = b; src.playbackRate.value = rate; src.connect(out).connect(g[bus]);
    src.onended = () => { voices = voices.filter(x => x !== v); quiet(() => out.disconnect()); };
    const t = g.ctx.currentTime; voices.push(v); src.start(Math.max(WARM_S, t) + delay); return v;
  } catch { return null; }
}

/* ---------- sons prets ---------- */
const toBuffer = (d: Float32Array) => { const b = new AudioBuffer({ length: d.length, sampleRate: SR, numberOfChannels: 1 }); b.getChannelData(0).set(d); return b; };
const banks = new Map<string, Record<keyof Bank, AudioBuffer[]>>(), one = new Map<string, AudioBuffer>();
const cached = (k: string, f: () => Float32Array) => { let b = one.get(k); if (!b) one.set(k, b = toBuffer(f())); return b; };
function switchBuffer(id: string, code: string, phase: Phase): AudioBuffer | null {
  let b = banks.get(id); const s = findSwitch(id); if (!s) return null;
  if (!b) { const r = renderSwitch(s); banks.set(id, b = { down: r.down.map(toBuffer), up: r.up.map(toBuffer), bigDown: r.bigDown.map(toBuffer), bigUp: r.bigUp.map(toBuffer) }); }
  const l = b[isBig(code) ? (phase === "down" ? "bigDown" : "bigUp") : phase]; return l[Math.floor(Math.random() * l.length)];
}
/** Fichiers importes deja decodes (les 64 derniers utilises). */
const files = new Map<string, { b: AudioBuffer | null; job: Promise<AudioBuffer | null> }>();
function loadFile(id: string): Promise<AudioBuffer | null> {
  const had = files.get(id); if (had) { files.delete(id); files.set(id, had); return had.job; }
  const e: { b: AudioBuffer | null; job: Promise<AudioBuffer | null> } = { b: null, job: Promise.resolve(null) };
  e.job = (async () => {
    try {
      const raw = await invoke<ArrayBuffer>("sound_read", { id }), b = await new OfflineAudioContext(1, 1, SR).decodeAudioData(raw instanceof ArrayBuffer ? raw : new Uint8Array(raw as ArrayLike<number>).buffer);
      const f = Math.min(b.length, Math.round(b.sampleRate * 0.008)); for (let c = 0; c < b.numberOfChannels; c++) { const d = b.getChannelData(c); for (let i = 0; i < f; i++) d[b.length - 1 - i] *= i / f; }   // fichier coupe net : fin adoucie
      return (e.b = b);
    } catch { if (files.get(id) === e) files.delete(id); return null; }
  })();
  files.set(id, e); while (files.size > 64) files.delete(files.keys().next().value!);
  return e.job;
}
/** Decode d'avance les sons du switch choisi : la premiere frappe n'attend pas le disque. */
function preload() { const c = p.key.on && !p.mute && p.custom.find(x => x.id === p.key.sw); if (c) for (const id of [...new Set(c.maps.flatMap(m => [...m.down, ...m.up]))].slice(0, 60)) if (!files.has(id)) void loadFile(id); }

/* ---------- declencheurs ---------- */
function strike(code: string, phase: Phase) {
  if (held) return;
  try {
    const c = chooseSound(p, code, phase, Math.random()); if (!c) return; const rate = rateFor(p, Math.random());
    if ("sw" in c) { const b = switchBuffer(c.sw, code, phase); if (b) fire(b, "key", rate); return; }
    const f = files.get(c.file); if (f?.b) { fire(f.b, "key", rate); return; }
    const t = performance.now(); void loadFile(c.file).then(b => { if (b && performance.now() - t < LATE_MS) fire(b, "key", rate); });   // trop tard : mieux vaut rien qu'un son en retard
  } catch { /* un son ne doit jamais gener la frappe */ }
}
const CLICKABLE = "button,a[href],[role=button],[role=switch],[role=tab],[role=radio],[role=option],[role=menuitem],select,summary,label,input[type=checkbox],input[type=radio],.row,.nav,.chip";
/** Zones ou l'on glisse, dessine ou ecrit ; `data-quiet` : le bouton joue deja son propre son. */
const SILENT = "#tl,#mt,#cvw,canvas,video,input:not([type=checkbox],[type=radio],[type=button]),textarea,[contenteditable=true],[role=slider],[role=separator],[data-quiet]";
function onPointer(e: PointerEvent) {
  if (!G && p.key.on) engine();   // moteur pret avant la premiere frappe
  if (e.button !== 0 || held || p.mute || !p.ui.on || !(e.target instanceof Element)) return;
  const el = e.target.closest<HTMLElement>(CLICKABLE); if (!el || e.target.closest(SILENT) || e.target.closest(":disabled,[aria-disabled=true]")) return;
  if (el.matches("label")) { const c = (el as HTMLLabelElement).control; if (!c || c.matches(":disabled") || !c.matches("input[type=checkbox],input[type=radio]")) return; }
  if (el.matches(".nav[data-p]")) playTab(); else playClick();
}
let uiAt = -Infinity;
/** Son d'interface, sauf s'il suit de trop pres le precedent. */
function ui(b: () => AudioBuffer, rate = 1, delay = 0) { const t = performance.now(); if (!p.ui.on || p.mute || held || t - uiAt < UI_GAP_MS) return; uiAt = t; quiet(() => fire(b(), "ui", rate, delay)); }
/** Une des 3 variantes, a peine plus grave ou plus aigue (±3 %) et decalee de 0 a 4 ms : deux clics ne sonnent jamais tout a fait pareil. */
export function playClick() { const i = Math.floor(Math.random() * 3); ui(() => cached("click" + i, () => renderClick(i)), 0.97 + Math.random() * 0.06, Math.random() * 0.004); }
export function playTab() { ui(() => cached("tab", renderTab), 0.98 + Math.random() * 0.04); }

/* ---------- preecoutes (reglages) ---------- */
/** « mute » / « held » : rien n'a ete joue, et pourquoi. */
export type Heard = "ok" | "mute" | "held" | "error";
function begin(): number { const old = preview; preview = []; old.forEach(cut); return ++previewId; }
const blocked = (): Heard | null => (p.mute ? "mute" : held ? "held" : null);
/** Petite frappe de 4 touches, meme si les sons de clavier sont desactives. */
export async function previewSwitch(id: string): Promise<Heard> {
  const no = blocked(); if (no) return no; if (!engine()) return "error";
  const me = begin(), q: SoundPrefs = { ...p, key: { ...p.key, on: true, sw: id } }, l: { b: Promise<AudioBuffer | null> | AudioBuffer | null; at: number }[] = [];
  ["KeyJ", "KeyE", "Space", "Enter"].forEach((code, i) => (["down", "up"] as const).forEach(ph => { const c = chooseSound(q, code, ph, Math.random()); if (c) l.push({ b: "sw" in c ? switchBuffer(c.sw, code, ph) : loadFile(c.file), at: i * 0.13 + (ph === "up" ? 0.075 : 0) }); }));
  const ready = await Promise.all(l.map(async x => ({ b: await x.b, at: x.at }))); if (me !== previewId) return "ok";
  for (const x of ready) if (x.b) { const v = fire(x.b, "key", rateFor(p, Math.random()), x.at + 0.01); if (v) preview.push(v); }
  return ready.length && ready.every(x => !x.b) ? "error" : "ok";
}
export async function previewFile(id: string): Promise<Heard> {
  const no = blocked(); if (no) return no; if (!engine()) return "error";
  const me = begin(), b = await loadFile(id); if (!b) return "error"; if (me !== previewId) return "ok";
  const v = fire(b, "key", rateFor({ ...p, key: { ...p.key, vary: 0 } }, 0.5)); if (v) preview.push(v); return v ? "ok" : "error";
}

/* ---------- sortie audio ---------- */
let sinkTried = "", sinkBad = false, sinkJob: Promise<void> = Promise.resolve();
export const canPickOutput = () => typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype;
function applySink(force = false) {
  const c = G?.ctx; if (!c?.setSinkId || (!force && p.sink === sinkTried)) return; const want = sinkTried = p.sink;
  sinkJob = sinkJob.then(async () => {
    try { if (force) await c.setSinkId!(""); await c.setSinkId!(want); sinkBad = false; }
    catch { sinkBad = !!want; try { await c.setSinkId!(""); } catch { /* deja celle de Windows */ } }   // sortie disparue : celle de Windows, le choix reste enregistre
  });
}
/** Vrai si la sortie choisie est bien utilisee (faux : repli sur celle de Windows). */
export async function outputOk(): Promise<boolean> { await sinkJob; return !sinkBad; }
export interface Output { id: string; name: string }
/** Sorties audio. Leurs noms demandent une autorisation micro : demandee seulement si `ask` (clic explicite), flux coupe aussitot. */
export async function listOutputs(ask: boolean): Promise<Output[]> {
  const md = navigator.mediaDevices; if (!md?.enumerateDevices) { if (ask) throw new Error("La liste des sorties est indisponible sur ce PC."); return []; }
  const get = async () => (await md.enumerateDevices()).filter(d => d.kind === "audiooutput" && d.label && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications").map(d => ({ id: d.deviceId, name: d.label }));
  let l = await get().catch((): Output[] => []); if (l.length || !ask) return l;
  let s: MediaStream; try { s = await md.getUserMedia({ audio: true }); }
  catch (e) { throw new Error((e as DOMException)?.name === "NotFoundError" ? "Aucun micro branché : Windows ne donne pas le nom des sorties." : "Accès au micro refusé : les noms des sorties restent cachés."); }
  try { s.getAudioTracks().forEach(t => (t.enabled = false)); l = await get(); } finally { s.getTracks().forEach(t => t.stop()); }
  return l;
}
