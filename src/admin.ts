/* Cote « administration » du PC : stockage et limite d'espace, demarrage avec Windows, sauvegarde des presets et
   reglages, diagnostic. La page Reglages (main.ts) pose ces blocs : la derniere valeur connue s'affiche tout de suite,
   puis chacun se rafraichit seul (pas de saut de page). */
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { confirmDialog } from "./dialog";
import { bytes } from "./listing";

export type Quality = "high" | "standard" | "light";
/** Application qui peut etre ajoutee au son du jeu (sources.rs). */
export interface AppSrc { exe: string; name: string; /** Joue du son en ce moment. */ sound: boolean }
/** Nom d'executable saisi a la main : jamais un chemin. Meme regle que `valid_exe` (sources.rs). */
export const validExe = (s: string) => !!s.trim() && s.length <= 100 && !/[<>:"/\\|?*\u0000-\u001f]/.test(s);
export interface Settings { audio: "game" | "global"; colors: "exact" | "fast"; capture: "window" | "screen"; quality: Quality; auto: boolean; cap_gb: number; attack_key: string; /** Applications melangees au son du jeu. */ extra_audio?: { exe: string; gain: number }[]; /** Mode « Moments seulement ». */ highlight?: import("./highlights").HlSettings }
/** (valeur, nom, detail, octets pour une partie de 30 min) : memes debits que le moteur (models.rs). */
export const QUALITY: [Quality, string, string, number][] = [
  ["high", "Haute", "60 i/s · 12 Mb/s", 2.55 * 1024 ** 3], ["standard", "Standard", "60 i/s · 8 Mb/s", 1.71 * 1024 ** 3], ["light", "Légère", "30 i/s · 5 Mb/s", 1.08 * 1024 ** 3],
];
export const gameBytes = (q: Quality) => QUALITY.find(x => x[0] === q)?.[3] ?? QUALITY[0][3];
const CAPS = [0, 20, 50, 100, 200, 500];
const ENC: Record<string, string> = { Nvenc: "NVIDIA NVENC", Amf: "AMD AMF", Qsv: "Intel QuickSync", Software: "Processeur (x264)" };
const WEEK = 7 * 86400;

export interface Usage { games: number; clips: number; shorts: number; shares: number; originals: number; other: number; free: number | null; total: number | null }
export interface Diag { version: string; ffmpeg: string | null; encoder: string | null; window_capture: boolean | null; dir: string; free: number | null;
  last_error: { at: number; msg: string } | null; log_path: string; log: string }
interface Autostart { supported: boolean; enabled: boolean; other_copy: boolean }
interface Victim { id: string; bytes: number }

export interface AdminCtx {
  toast: (m: string, path?: string) => void;
  settings: () => Settings;
  save: (patch: Partial<Settings>) => Promise<void>;
  /** Des parties ont ete supprimees : recharger les listes. */
  changed: () => void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const at = (s: number) => new Date(s * 1000).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const seen = () => Number(localStorage.getItem("errSeen") ?? 0);

let usage: Usage | null = null, diag: Diag | null = null, boot: Autostart | null = null;
export const diagNow = () => diag;
/** Erreur d'enregistrement pas encore vue dans les Reglages (7 jours au plus). */
export const unseenError = (d: Diag | null = diag) => !!d?.last_error && d.last_error.at > seen() && Date.now() / 1000 - d.last_error.at < WEEK;

export async function loadDiag(): Promise<Diag | null> {
  try { diag = (await invoke<Diag | null>("get_diag")) ?? null; } catch (e) { console.error(e); }
  return diag;
}

/* ---------- stockage ---------- */
const PARTS: [keyof Usage, string, string][] = [["games", "Parties", "var(--ac)"], ["clips", "Clips", "var(--k)"], ["shorts", "Shorts", "var(--a)"], ["shares", "Partages", "var(--o)"], ["originals", "Originaux", "var(--ac2)"], ["other", "Autres", "var(--mu)"]];

export function storageHtml(s: Settings): string {
  const u = usage;
  const sum = u ? PARTS.reduce((t, [k]) => t + ((u[k] as number) || 0), 0) : 0;
  const free = u?.free ?? null;
  const left = free === null ? "" : ` · ${bytes(free)} libres sur le disque (≈ ${Math.max(0, Math.floor(free / gameBytes(s.quality)))} parties de 30 min)`;
  return `<div class="set col"><div><b>Espace occupé</b><small>${u ? `${bytes(sum)} utilisés par LoL Clip${left}` : "Calcul…"}</small></div>
      <div class="usebar" aria-hidden="true">${u ? PARTS.map(([k, l, c]) => `<i style="flex:${(u[k] as number) || 0} 0 0;background:${c}" title="${l} : ${bytes((u[k] as number) || 0)}"></i>`).join("") : ""}</div>
      <div class="uselg">${u ? PARTS.map(([k, l, c]) => `<span><i style="background:${c}"></i>${l} <b>${bytes((u[k] as number) || 0)}</b></span>`).join("") : ""}</div></div>
    <div class="set"><div><b>Limite des parties</b><small>Au-delà, les plus anciennes sont supprimées. Favoris (★), vidéos importées, dernière partie et clips sont gardés.</small></div>
      <select id="cap" aria-label="Limite d'espace des parties">${CAPS.map(g => `<option value="${g}"${g === s.cap_gb ? " selected" : ""}>${g ? g + " Go" : "Illimité"}</option>`).join("")}${CAPS.includes(s.cap_gb) ? "" : `<option value="${s.cap_gb}" selected>${s.cap_gb} Go</option>`}</select></div>
    <div class="set"><div><b>Dossier des vidéos</b><small>${diag ? esc(diag.dir) : "Dans Vidéos\\LoLClip"}</small></div><button class="btn" id="fold">Ouvrir</button></div>
    <div class="set"><div><b>Copies pour Discord</b><small>Versions compressées (dossier « Partages »), recréées à la demande.</small></div>
      <button class="btn" id="clsh"${u && u.shares ? "" : " disabled"}>Vider${u && u.shares ? ` (${bytes(u.shares)})` : ""}</button></div>
    <div class="set"><div><b>Originaux convertis</b><small>Vidéos d'origine gardées après leur passage en MP4 (dossier « originals »). Vérifie le MP4 avant de les supprimer.</small></div>
      <button class="btn" id="clor"${u && u.originals ? "" : " disabled"}>Supprimer${u && u.originals ? ` (${bytes(u.originals)})` : ""}</button></div>
    <div class="set"><div><b>Presets et réglages</b><small>Copie automatique chaque semaine dans « Sauvegardes » : utile pour changer de PC (copie le dossier LoLClip).</small></div>
      <span class="edrow"><button class="btn" id="bksave">Sauvegarder</button><button class="btn" id="bkload">Restaurer…</button></span></div>`;
}

export function autostartHtml(): string {
  if (!boot?.supported) return "";
  return `<div class="set"><div><b>Démarrer avec Windows</b><small>Lancée cachée près de l'horloge : tes parties sont enregistrées sans y penser.${boot.other_copy ? " <em>Activé pour une autre copie de l'application : active-le ici pour utiliser celle-ci.</em>" : ""}</small></div>
    <button class="switch ${boot.enabled ? "on" : ""}" id="ast" role="switch" aria-checked="${boot.enabled}" aria-label="Démarrer avec Windows"></button></div>`;
}

export function diagHtml(): string {
  const d = diag;
  if (!d) return `<div class="set"><div><b>Diagnostic</b><small>Vérification…</small></div></div>`;
  const cap = d.window_capture === null ? "vérification…" : d.window_capture ? "disponible" : "indisponible (l'écran entier sera utilisé)";
  return `<div class="set col"><div><b>Diagnostic</b><small>LoL Clip ${esc(d.version)} · ${d.ffmpeg ? esc(d.ffmpeg) : "<em class=\"bad\">ffmpeg introuvable : garde ffmpeg.exe à côté de lolclip.exe</em>"}<br>
      Encodeur : ${d.encoder ? ENC[d.encoder] ?? esc(d.encoder) : "détection en cours…"}<br>Capture de la fenêtre du jeu : ${cap}</small></div>
    ${d.last_error ? `<p class="warnbox">⚠ Dernière erreur d'enregistrement (${at(d.last_error.at)}) : ${esc(d.last_error.msg)}</p>` : ""}
    <div class="edrow"><button class="btn s" id="dcopy">Copier le rapport</button><button class="btn s" id="dlog">Afficher le journal</button></div>
    <details><summary>Dernières lignes du journal</summary><pre class="log">${esc(d.log || "(vide)")}</pre></details></div>`;
}

/** Rapport a coller dans un message pour demander de l'aide. */
export function reportText(d: Diag, s: Settings): string {
  return [`LoL Clip ${d.version}`, `ffmpeg : ${d.ffmpeg ?? "introuvable"}`, `Encodeur : ${d.encoder ?? "?"}`, `Capture fenêtre : ${d.window_capture ?? "?"}`,
    `Dossier : ${d.dir}`, `Espace libre : ${d.free === null ? "?" : bytes(d.free)}`, `Réglages : ${JSON.stringify(s)}`,
    `Dernière erreur : ${d.last_error ? `${at(d.last_error.at)} ${d.last_error.msg}` : "aucune"}`, "--- journal ---", d.log].join("\n");
}

/* ---------- sauvegarde des presets et reglages ---------- */
/** Tout ce que l'interface garde (presets, calibrage HUD, retouches...) + preferences + reglages. */
export async function collectBackup(): Promise<string> {
  const local: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i)!; if (k.startsWith("vauto:")) continue; /* caches recalculables */ local[k] = localStorage.getItem(k)!; }
  const [settings, prefs] = await Promise.all([invoke("get_settings"), invoke("get_prefs")]);
  return JSON.stringify({ app: "LoLClip", v: 1, at: Date.now(), local, settings, prefs });
}
/** Vrai s'il y a des presets, un calibrage ou des retouches a proteger (une installation vierge ne doit pas
 *  faire tourner les anciennes copies automatiques avec des fichiers vides). */
const worthSaving = () => Object.keys(localStorage).some(k => /^(vcomp:|vacts:|vfx:|vtrk:|vpresets$|vmont|vstyle$|vlib$|vkb$)/.test(k));
export async function autoBackup() {
  if (!worthSaving()) return;
  try {
    const age = await invoke<number | null>("backup_age");
    if (age === null || age > WEEK) await invoke("backup_save", { data: await collectBackup(), auto: true });
  } catch (e) { console.error(e); }   // la sauvegarde est un filet : jamais bloquante
}
async function restore(ctx: AdminCtx) {
  const p = await open({ multiple: false, filters: [{ name: "Sauvegarde LoL Clip", extensions: ["json"] }] });
  if (typeof p !== "string") return;
  try {
    const b = JSON.parse(await invoke<string>("backup_read", { path: p }));
    const r = await confirmDialog({ title: "Restaurer cette sauvegarde ?", body: `Sauvegarde du <b>${esc(new Date(Number(b.at) || 0).toLocaleString("fr-FR"))}</b>.`,
      note: "Les presets, calibrages et réglages actuels sont remplacés (une copie de sécurité est faite avant). L'application se recharge.", confirm: "Restaurer" });
    if (!r.ok) return;
    await invoke("backup_save", { data: await collectBackup(), auto: false });
    for (const [k, v] of Object.entries((b.local ?? {}) as Record<string, unknown>)) if (typeof v === "string") localStorage.setItem(k, v);
    if (b.prefs) await invoke("set_prefs", { prefs: b.prefs });
    if (b.settings) await invoke("set_settings", { settings: b.settings });
    location.reload();
  } catch (e) { ctx.toast("Restauration impossible : " + String(e)); }
}

/* ---------- branchement ---------- */
async function setCap(sel: HTMLSelectElement, ctx: AdminCtx) {
  const gb = Number(sel.value), prev = ctx.settings().cap_gb;
  try {
    const out = gb > 0 ? (await invoke<Victim[]>("cleanup_preview", { capGb: gb })) ?? [] : [];
    if (out.length) {
      const r = await confirmDialog({ title: `Limiter les parties à ${gb} Go ?`, body: `<b>${out.length} partie${out.length > 1 ? "s" : ""}</b> parmi les plus anciennes (${bytes(out.reduce((t, x) => t + x.bytes, 0))}) seront supprimées maintenant.`,
        note: "Les favoris, la dernière partie et tes clips sont conservés. Pense à mettre en favori (★) les parties à garder.", confirm: "Supprimer et limiter" });
      if (!r.ok) { sel.value = String(prev); return; }
    }
    await ctx.save({ cap_gb: gb });
    if (gb > 0 && (await invoke<number>("cleanup_now")) > 0) ctx.changed();
    ctx.toast(gb ? `Parties limitées à ${gb} Go` : "Espace des parties illimité");
  } catch (e) { sel.value = String(prev); ctx.toast("Impossible : " + String(e)); }
  void refreshAdmin(ctx);
}

export function bindAdmin(root: ParentNode, ctx: AdminCtx) {
  const q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s);
  const cap = q<HTMLSelectElement>("#cap"); if (cap) cap.onchange = () => void setCap(cap, ctx);
  const fold = q("#fold"); if (fold) fold.onclick = () => void invoke("reveal", { path: "" });
  const sh = q("#clsh"); if (sh) sh.onclick = async () => {
    try { ctx.toast(`${bytes(await invoke<number>("clear_shares"))} libérés`); } catch (e) { ctx.toast(String(e)); }
    void refreshAdmin(ctx);
  };
  const or = q("#clor"); if (or) or.onclick = async () => {
    const r = await confirmDialog({ title: "Supprimer les vidéos d'origine ?", body: `<b>${bytes(usage?.originals ?? 0)}</b> seront libérés. Les versions MP4 restent dans l'application.`, note: "Cette suppression est définitive.", confirm: "Supprimer" });
    if (!r.ok) return;
    try { ctx.toast(`${bytes(await invoke<number>("clear_originals"))} libérés`); } catch (e) { ctx.toast(String(e)); }
    void refreshAdmin(ctx);
  };
  const bs = q("#bksave"); if (bs) bs.onclick = async () => {
    try { const p = await invoke<string>("backup_save", { data: await collectBackup(), auto: false }); ctx.toast("Sauvegarde créée", p); } catch (e) { ctx.toast("Sauvegarde impossible : " + String(e)); }
  };
  const bl = q("#bkload"); if (bl) bl.onclick = () => void restore(ctx);
  const ast = q("#ast"); if (ast) ast.onclick = async () => {
    const on = !boot?.enabled;
    try { await invoke("set_autostart", { on }); ctx.toast(on ? "LoL Clip démarrera avec Windows" : "Démarrage avec Windows désactivé"); } catch (e) { ctx.toast(String(e)); }
    void refreshAdmin(ctx);
  };
  const dc = q("#dcopy"); if (dc) dc.onclick = async () => {
    if (!diag) return;
    try { await navigator.clipboard.writeText(reportText(diag, ctx.settings())); ctx.toast("Rapport copié : colle-le dans un message"); } catch { ctx.toast("Copie impossible"); }
  };
  const dl = q("#dlog"); if (dl) dl.onclick = () => { if (diag) invoke("reveal", { path: diag.log_path }).catch(e => ctx.toast(String(e))); };
  if (q("#diag") && diag?.last_error) localStorage.setItem("errSeen", String(diag.last_error.at));
}

/** Relit les donnees puis met a jour les blocs presents (rien a faire si la page a change entre-temps). */
export async function refreshAdmin(ctx: AdminCtx) {
  const [u, a] = await Promise.all([
    invoke<Usage>("storage_info").catch(() => null), invoke<Autostart>("get_autostart").catch(() => null), loadDiag(),
  ]);
  usage = u; boot = a;
  const fill = (id: string, html: string) => { const el = document.getElementById(id); if (el) { el.innerHTML = html; bindAdmin(el.parentElement ?? document, ctx); } };
  fill("stor", storageHtml(ctx.settings()));
  fill("astart", autostartHtml());
  fill("diag", diagHtml());
}
