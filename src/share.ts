/* Partage rapide : « Preparer pour Discord » (compression locale) et « Copier le lien ». */
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { prefs, Prefs } from "./prefs";

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const mo = (b: number) => `${(b / 1048576).toFixed(1).replace(".", ",")} Mo`;

/** Lien a copier selon le profil : chemin local, URI file:// ou modele configure ({name}, {path}). Fonction pure. */
export function linkFor(path: string, name: string, s: Prefs["share"]): string {
  if (s.link_mode === "uri") return "file:///" + encodeURI(path.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (s.link_mode === "template" && /^https?:\/\//.test(s.template)) return s.template.split("{name}").join(encodeURIComponent(name)).split("{path}").join(encodeURIComponent(path));
  return path;
}
export async function copyText(t: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* repli ci-dessous */ }
  try { const a = document.createElement("textarea"); a.value = t; a.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(a); a.select(); const ok = document.execCommand("copy"); a.remove(); return ok; } catch { return false; }
}
/** Bouton avec retour visuel : « Copié ✓ » (ou « Échec ») pendant 1,6 s. */
export async function copyWithFeedback(btn: HTMLElement | null, text: string): Promise<boolean> {
  const ok = await copyText(text); if (!btn) return ok;
  const old = btn.dataset.l ?? (btn.dataset.l = btn.textContent ?? "");
  btn.textContent = ok ? "Copié ✓" : "Copie impossible"; btn.classList.toggle("okc", ok);
  window.setTimeout(() => { btn.textContent = old; btn.classList.remove("okc"); }, 1600);
  return ok;
}

/** Monte la zone de partage d'un clip dans `root`. Retourne la fonction de nettoyage (ecouteur de progression). */
export function mountShare(root: HTMLElement, clip: { path: string; name: string }, autoStart = false): () => void {
  let path = clip.path, busy = false, un: UnlistenFn | null = null, dead = false;
  const lim = () => prefs.share.limit_mb;
  root.innerHTML = `<div class="share">
    <button class="btn pri" id="shd">Préparer pour Discord (≤ ${lim()} Mo)</button>
    <button class="btn" id="shl">Copier le lien</button>
    <div class="sprog" id="shp" hidden><div class="bar"><i id="shb"></i></div><span id="sht">Compression…</span><button class="btn s" id="shx">Annuler</button></div>
    <p class="sres" id="shr" hidden></p></div>`;
  const $ = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const res = (html: string, bad = false) => { const r = $("#shr"); r.hidden = false; r.className = "sres" + (bad ? " bad" : ""); r.innerHTML = html; };
  const wireReveal = () => { root.querySelector<HTMLElement>("#shv")?.addEventListener("click", () => void invoke("reveal", { path })); };
  $("#shl").onclick = () => void copyWithFeedback($("#shl"), linkFor(path, path.split(/[\\/]/).pop() ?? "", prefs.share));
  $("#shx").onclick = () => { void invoke("share_cancel"); $("#sht").textContent = "Annulation…"; };
  const start = async () => {
    if (busy) return; busy = true;
    $<HTMLButtonElement>("#shd").disabled = true; $("#shp").hidden = false; $("#shr").hidden = true; $("#shb").style.width = "0%"; $("#sht").textContent = "Compression…";
    try {
      const r = await invoke<{ path: string; size: number; skipped: boolean; note: string }>("share_prepare", { video: clip.path, limitMb: lim() });
      path = r.path;
      res(`${r.skipped ? "✓ Déjà sous la limite" : "✓ Prêt pour Discord"} · <b>${mo(r.size)}</b>${r.skipped ? "" : " · " + esc(r.note)}<br><button class="btn s" id="shv">Afficher le fichier</button> <small>Glisse-le ensuite dans Discord, ou copie le lien.</small>`);
      wireReveal();
    } catch (e) {
      const m = String(e); res(m === "Annulé" ? "Compression annulée." : "✗ " + esc(m), m !== "Annulé");
    } finally { busy = false; $<HTMLButtonElement>("#shd").disabled = false; $("#shp").hidden = true; }
  };
  $("#shd").onclick = start;
  void listen<number>("share-progress", e => { if (dead) return; const p = Math.round(e.payload * 100); $("#shb").style.width = p + "%"; if (!$("#shp").hidden) $("#sht").textContent = `Compression… ${p} %`; }).then(f => { if (dead) f(); else un = f; });
  if (autoStart) void start();
  return () => { dead = true; un?.(); if (busy) void invoke("share_cancel"); };
}
