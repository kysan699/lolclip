/* Reglages et etat du mode « Moments seulement ». (agent `da`)
   La carte n'est ecrite qu'une fois par `bindPanel` ; ensuite seuls les textes et attributs changent, donc le focus et un curseur en cours de reglage restent en place. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { gameBytes, type Quality } from "./admin";
import { confirmDialog } from "./dialog";
import { bufferBytes, cleanHl, HL_IDLE, hlDefaults, LIMITS, OUTCOMES, sourceOf, stateText, tagSummary, TRIGGERS, validKey, type HlHost, type HlSettings, type HlState, type Pending, type Tag } from "./highlights";
import { bytes } from "./listing";

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const errText = (e: unknown) => String(e).replace(/^Error: /, "");
type Slider = keyof typeof LIMITS;
const SLIDERS: [Slider, string, string][] = [
  ["pre", "Secondes gardées avant", "Ce que le buffer garde en permanence avant un moment."],
  ["post", "Secondes gardées après", "Le clip continue un peu après le moment."],
  ["cooldown", "Regrouper les moments", "Deux moments plus proches que ce délai font un seul clip."],
];
const ASKED = "hl_asked", OK_MS = 3500;

/* ---------- etat du panneau ---------- */
let root: HTMLElement | null = null, host: HlHost | null = null, cur: HlSettings = hlDefaults(), st: HlState = HL_IDLE;
/** `starting` / `stopping` : demande envoyee, l'etat n'a pas encore change. `refused` : refus d'une commande de simulation. */
let starting = false, stopping = false, refused = "", okT = 0, said = "", listening = false;
/** Curseur en cours de reglage : jamais replace par un enregistrement qui se termine. */
let drag: HTMLInputElement | null = null;
/** Dernier controle utilise dans la carte : la page Reglages se redessine en entier a la fin d'une simulation. */
let last = "";
const q = <T extends HTMLElement = HTMLElement>(s: string) => root!.querySelector<T>(s)!;
const setText = (e: HTMLElement, t: string) => { if (e.textContent !== t) e.textContent = t; };
const setAttr = (e: HTMLElement, k: string, v: string) => { if (e.getAttribute(k) !== v) e.setAttribute(k, v); };

/* ---------- enregistrement : un a la fois, dans l'ordre ; un echec rend la valeur precedente ---------- */
let queue: Promise<unknown> = Promise.resolve(), waiting = 0;
function commit(patch: (h: HlSettings) => Partial<HlSettings>): Promise<boolean> {
  waiting++;
  const run = queue.then(async () => {
    const prev = cur, next = cleanHl({ ...prev, ...patch(prev) }), same = JSON.stringify(next) === JSON.stringify(prev);
    let ok = same; if (!same) try { ok = await host!.save(next); } catch (e) { host!.toast("Réglage non enregistré : " + errText(e), "err"); }
    cur = ok ? next : prev;
    if (--waiting === 0) { sync(); if (ok && !same) host!.toast("Réglage enregistré : actif dès la prochaine partie.", "ok"); }
    return ok;
  });
  queue = run; return run;
}

/* ---------- HTML ---------- */
const seg = (id: string, label: string, opts: readonly (readonly [string, string])[]) => `<div class="seg" id="${id}" role="group" aria-label="${label}">${opts.map(([v, l]) => `<button data-v="${v}">${l}</button>`).join("")}</div>`;
const html = () => `
  <div class="set"><div><b>Que garder de tes parties ?</b><small>« Moments seulement » garde quelques secondes autour de tes actions, pas la partie entière.</small></div>${seg("hlon", "Que garder de tes parties", [["full", "Partie entière"], ["clips", "Moments seulement"]])}</div>
  <div class="hl-b">
    <p class="hl-off">Ces réglages servent dès que « Moments seulement » est choisi.</p>
    <div class="hl-tr" role="group" aria-label="Moments à garder">${TRIGGERS.map(t => `<label class="hl-t" data-t="${t.id}"><input type="checkbox" aria-labelledby="hlt-${t.id}" aria-describedby="hld-${t.id} hls-${t.id}"><b id="hlt-${t.id}">${esc(t.label)}</b><small id="hld-${t.id}">${esc(t.desc)}</small><em class="hl-src" id="hls-${t.id}"></em></label>`).join("")}</div>
    <p class="hl-warn" role="alert" hidden></p>
    ${SLIDERS.map(([k, l, d]) => `<div class="set"><div><b>${l}</b><small>${d}</small></div><span class="hl-r"><input type="range" id="hl${k}" min="${LIMITS[k][0]}" max="${LIMITS[k][1]}" step="1" aria-label="${l}"><output class="hl-v" for="hl${k}"></output></span></div>`).join("")}
    <div class="set"><div><b>Touche manuelle</b><small>F1 à F12, une lettre ou un chiffre. Choisis une touche que LoL n'utilise pas ; elle n'est lue qu'en jeu.</small><p class="hl-kerr" id="hlkerr" role="alert" hidden></p></div>
      <input type="text" id="hlkey" maxlength="3" aria-label="Touche manuelle" aria-describedby="hlkerr" autocomplete="off" spellcheck="false"></div>
    <div class="set"><div><b>Garder les clips</b><small>Les autres sont effacés à la fin de la partie. Résultat inconnu : tu décides dans l'onglet Clips.</small></div>${seg("hlout", "Garder les clips selon le résultat", OUTCOMES)}</div>
    <div class="set"><div><b>Montage automatique</b><small>Prépare un montage de chaque clip gardé avec ton preset : il attend dans l'onglet Presets.</small></div><button class="switch" id="hlauto" aria-label="Montage automatique"></button></div>
    <p class="hint hl-est"></p>
  </div>
  <div class="hl-live"><i class="hl-dot" aria-hidden="true"></i><b class="hl-st"></b><small class="hl-n"></small><span class="hl-ok" role="status"></span>
    <span class="hl-g" role="progressbar" aria-label="Remplissage du buffer" aria-valuemin="0" aria-valuemax="100"><i></i></span><p class="hl-err" role="alert" hidden></p><span class="hl-sr" role="status"></span></div>
  <div class="hl-sim"><b>Tester sans jouer (72 s)</b>
    <small>Filme ton écran et le son du PC environ 72 s, avec de faux moments : deux kills, un multikill, une tour, une mort. Tes réglages s'appliquent, et seuls des clips « Simulation » sont créés.</small>
    <div class="hl-sa"><button class="btn" id="hlwin">Simuler une victoire</button><button class="btn" id="hllose">Simuler une défaite</button><button class="btn danger-t" id="hlstop" hidden>Arrêter</button></div>
    <small>Arrêter avant la fin simule une partie au résultat inconnu : avec « Victoires » ou « Défaites », les clips attendent ta décision dans l'onglet Clips.</small></div>`;

/* ---------- affichage ---------- */
const kbps = () => (gameBytes((document.querySelector<HTMLElement>(".seg[data-k=quality] .on")?.dataset.v ?? "high") as Quality) * 8) / 1800 / 1000;
/** Reglages -> controles. */
function sync() {
  if (!root?.isConnected) return;
  const press = (id: string, v: string) => root!.querySelectorAll<HTMLElement>(`#${id} button`).forEach(b => { const on = b.dataset.v === v; b.classList.toggle("on", on); setAttr(b, "aria-pressed", String(on)); });
  press("hlon", cur.on ? "clips" : "full"); press("hlout", cur.outcome);
  q(".hl-b").toggleAttribute("data-off", !cur.on); q(".hl-off").hidden = cur.on;
  root.querySelectorAll<HTMLElement>(".hl-t").forEach(l => { l.querySelector("input")!.checked = cur.triggers.includes(l.dataset.t!); });
  for (const [k] of SLIDERS) { const r = q<HTMLInputElement>("#hl" + k); if (r !== drag) { r.value = String(cur[k]); slide(r); } }
  const key = q<HTMLInputElement>("#hlkey"); if (document.activeElement !== key || validKey(key.value)) key.value = cur.key;
  const a = q("#hlauto"); a.classList.toggle("on", cur.auto_montage); setAttr(a, "aria-pressed", String(cur.auto_montage));
  const none = !cur.triggers.length, noKey = cur.triggers.length === 1 && cur.triggers[0] === "manual" && !validKey(cur.key), w = q(".hl-warn");
  w.hidden = !none && !noKey; setText(w, none ? "Aucun moment coché : rien ne sera gardé de tes parties." : noKey ? "Aucune touche choisie : rien ne sera gardé de tes parties." : "");
  estimate(); paintState();
}
/** Valeur d'un curseur, en direct. */
function slide(r: HTMLInputElement) { const t = `${r.value} s`; setText(r.nextElementSibling as HTMLElement, t); setAttr(r, "aria-valuetext", `${r.value} seconde${+r.value > 1 ? "s" : ""}`); }
function estimate() {
  const h = { ...cur }; for (const [k] of SLIDERS) h[k] = +q<HTMLInputElement>("#hl" + k).value;
  setText(q(".hl-est"), `Buffer : environ ${bytes(bufferBytes(h, kbps()))} sur le disque, remplacés au fur et à mesure. La partie entière n'est pas gardée : aucun replay, et un moment non coché est perdu.`);
}
/** Etat de l'enregistreur -> bloc d'etat, sources, boutons de simulation. */
function paintState() {
  const s = st, live = s.phase === "buffering", sim = s.simulated && s.phase !== "idle", box = q(".hl-live"); setAttr(box, "data-p", s.phase);
  const text = s.phase === "idle" ? (starting ? "Démarrage de la simulation…" : cur.on ? "Prêt : le buffer démarre avec ta prochaine partie enregistrée" : "Mode coupé : tes parties sont enregistrées en entier") : (sim ? "Simulation · " : "") + (stopping && live ? "Arrêt…" : stateText(s));
  setText(q(".hl-st"), text);
  setText(q(".hl-n"), live ? `${Math.min(cur.pre, Math.max(0, Math.round(s.buffer)))} s prêtes sur ${cur.pre} s${s.bytes ? ` · ${bytes(s.bytes)}` : ""}` : "");
  const pct = live ? Math.round(Math.min(1, Math.max(0, s.buffer / cur.pre)) * 100) : 0, g = q(".hl-g"); g.hidden = !live; setAttr(g, "aria-valuenow", String(pct)); (g.firstElementChild as HTMLElement).style.width = `${pct}%`;
  const say = `${s.phase}|${sim}`; if (said !== say) { setText(q(".hl-sr"), s.phase === "idle" ? (said && !said.startsWith("idle") ? "Buffer arrêté" : "") : live ? (sim ? "Simulation : buffer actif" : "Buffer actif") : "Tri des moments"); said = say; }
  const err = refused || s.error || "", e = q(".hl-err"); e.hidden = !err; setText(e, err);
  root!.querySelectorAll<HTMLElement>(".hl-t").forEach(l => { const r = sourceOf(l.dataset.t!, cur, s), em = l.querySelector<HTMLElement>(".hl-src")!; setAttr(em, "data-ok", String(r.ok)); setText(em, r.text); });
  // aria-disabled et non `disabled` : le bouton garde le focus
  const busy = starting || s.phase !== "idle", why = busy && !sim && !starting ? "Une partie est en cours d'enregistrement" : "";
  for (const id of ["#hlwin", "#hllose"]) { const b = q(id); setAttr(b, "aria-disabled", String(busy)); if (b.title !== why) b.title = why; }
  const stop = q("#hlstop"), had = document.activeElement === stop; stop.hidden = !(sim && live); setAttr(stop, "aria-disabled", String(stopping)); if (had && stop.hidden) q("#hlwin").focus();
}
/** « Clip sauvegardé », quelques secondes. */
function clipSaved(p: { tags?: Tag[]; len?: number }) {
  if (!root?.isConnected) return;
  const o = q(".hl-ok"), t = tagSummary(p.tags ?? []); setText(o, `Clip sauvegardé${t ? ` : ${t}` : ""}`);
  clearTimeout(okT); okT = window.setTimeout(() => { o.textContent = ""; }, OK_MS);
}

/* ---------- actions ---------- */
async function setMode(on: boolean) {
  if (on === cur.on && !waiting) return;
  let asked = false; try { asked = localStorage.getItem(ASKED) === "1"; } catch { /* stockage indisponible : on redemande */ }
  if (on && !asked) {
    const { ok } = await confirmDialog({ title: "Garder seulement les moments ?", body: "La partie entière ne sera plus enregistrée : seuls les clips autour des moments cochés resteront. Tu ne pourras pas revoir le reste.", note: "Tes parties déjà enregistrées ne changent pas. Tu peux revenir à « Partie entière » quand tu veux.", confirm: "Garder les moments" });
    root?.querySelector<HTMLElement>(`#hlon [data-v=${ok ? "clips" : "full"}]`)?.focus();
    if (!ok) return;
  }
  if (await commit(() => ({ on })) && on) try { localStorage.setItem(ASKED, "1"); } catch { /* idem */ }
}
function setKey(inp: HTMLInputElement) {
  const v = inp.value.trim().toUpperCase(), e = q("#hlkerr"), bad = !validKey(v);
  e.hidden = !bad; setText(e, bad ? `${v ? `« ${v} » n'est pas une touche acceptée` : "Il faut une touche"} : ${cur.key ? `${cur.key} est gardée` : "aucune touche n'est choisie"}.` : "");
  if (bad) { inp.value = cur.key; return; }
  inp.value = v; void commit(() => ({ key: v }));
}
async function simulate(result: "Win" | "Lose") {
  if (starting || st.phase !== "idle") return;
  starting = true; refused = ""; paintState();
  try { await queue; await invoke("hl_simulate", { result }); }   // les reglages en cours d'ecriture comptent
  catch (e) { starting = false; refused = "Simulation impossible : " + errText(e); if (root?.isConnected) paintState(); }
}
async function stopSim() {
  if (stopping) return;
  stopping = true; paintState();
  try { await invoke("hl_sim_stop"); } catch (e) { stopping = false; refused = "Arrêt impossible : " + errText(e); if (root?.isConnected) paintState(); }
}

/** Remplit la carte des Reglages. */
export function bindPanel(box: HTMLElement, h: HlSettings, s: HlState, hst: HlHost) {
  root = box; host = hst; st = s; drag = null; said = `${s.phase}|${s.simulated && s.phase !== "idle"}`; if (!waiting) cur = cleanHl(h);
  if (!listening) { listening = true; try { listen<{ tags: Tag[]; len: number }>("hl-clip", e => clipSaved(e.payload)).catch(() => { listening = false; }); } catch { listening = false; /* hors de l'application */ } }
  box.innerHTML = html().replace(/« /g, "«\u00a0").replace(/ »/g, "\u00a0»").replace(/72 s/g, "72\u00a0s");   // jamais coupes en fin de ligne
  box.querySelectorAll<HTMLElement>("#hlon button").forEach(b => (b.onclick = () => void setMode(b.dataset.v === "clips")));
  box.querySelectorAll<HTMLElement>("#hlout button").forEach(b => (b.onclick = () => void commit(() => ({ outcome: b.dataset.v as HlSettings["outcome"] }))));
  box.querySelectorAll<HTMLInputElement>(".hl-t input").forEach(i => (i.onchange = () => { const id = i.closest<HTMLElement>(".hl-t")!.dataset.t!, on = i.checked; void commit(p => ({ triggers: [...p.triggers.filter(t => t !== id), ...(on ? [id] : [])] })); }));
  for (const [k] of SLIDERS) {
    const r = q<HTMLInputElement>("#hl" + k), free = () => { if (drag === r) drag = null; };
    r.oninput = () => { drag = r; slide(r); estimate(); }; r.onchange = () => { free(); const v = +r.value; void commit(() => ({ [k]: v })); }; r.onblur = free; r.onpointerup = free;
  }
  const key = q<HTMLInputElement>("#hlkey"); key.onchange = () => setKey(key); key.onfocus = () => key.select();
  key.onkeydown = e => { if (/^F([1-9]|1[0-2])$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); key.value = e.key; setKey(key); } };   // appuyer sur F9 suffit
  q("#hlauto").onclick = () => void commit(p => ({ auto_montage: !p.auto_montage }));
  q("#hlwin").onclick = () => void simulate("Win"); q("#hllose").onclick = () => void simulate("Lose"); q("#hlstop").onclick = () => void stopSim();
  sync();
  const sel = (e: HTMLElement) => (e.id ? `#${e.id}` : e.dataset.v ? `#${e.parentElement!.id} [data-v=${e.dataset.v}]` : `[data-t=${e.closest<HTMLElement>("[data-t]")?.dataset.t}] input`);
  if (last && document.activeElement === document.body) { const e = box.querySelector<HTMLElement>(last); (e && !e.hidden ? e : q("#hlwin")).focus(); }
  box.addEventListener("focusin", e => { last = sel(e.target as HTMLElement); });
}
// le focus ou un clic ailleurs : rien a rendre au prochain redessin
for (const ev of ["focusin", "pointerdown"]) document.addEventListener(ev, e => { if (last && !root?.contains(e.target as Node)) last = ""; }, true);

/** Etat change : met a jour la carte si elle est affichee, sans la redessiner. */
export function updatePanel(s: HlState) {
  if (s.phase !== "idle") refused = "";   // nouveau demarrage
  if (s.phase !== "buffering") stopping = false;
  st = s; starting = false; if (root?.isConnected) paintState();
}

/* ---------- clips en attente de decision ---------- */
type Act = "play" | "keep" | "del";
let seq = 0, list: Pending[] | null = [], deciding = false, pendErr = "", pendHost: HlHost | null = null;
/** Ou remettre le focus : la page Clips est redessinee en entier apres une decision. */
let want: { act: string; id: string; i: number; at: number } | null = null;
const day = (ts: number) => (ts > 0 ? new Date(ts * 1000).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "date inconnue");
const nameOf = (p: Pending) => `${p.champion || "Partie"} · ${day(p.started_at)}`;
const many = (n: number) => `${n} clip${n > 1 ? "s" : ""}`;
const secs = (n: number) => { const s = Math.max(0, Math.round(n)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")}`; };

/** Clips en attente de decision, en haut de la page Clips (vide s'il n'y en a pas). Appels rapproches : le dernier gagne. */
export async function drawPending(box: HTMLElement, _s: HlState, hst: HlHost) {
  const n = ++seq; let l: Pending[] | null, bad = "";
  try { l = (await invoke<Pending[] | null>("hl_pending")) ?? []; } catch (e) { l = "__TAURI_INTERNALS__" in globalThis ? null : []; bad = "Clips en attente illisibles : " + errText(e); }
  if (n !== seq || !box.isConnected) return;
  list = l; pendHost = hst; if (l) { if (!l.length && !deciding) pendErr = ""; } else pendErr = bad;
  paintPending(box);
}
function paintPending(box: HTMLElement) {
  const at = document.activeElement as HTMLElement | null, held = at && box.contains(at) ? at.closest<HTMLElement>("[data-do]") : null;
  if (held) want = { act: held.dataset.do!, id: held.closest<HTMLElement>("li")?.dataset.id ?? "", i: Math.max(0, (list ?? []).findIndex(p => p.id === held.closest<HTMLElement>("li")?.dataset.id)), at: Date.now() };
  const back = held || at === document.body ? want : null, dis = deciding ? ' aria-disabled="true"' : "", l = list ?? [];
  const btn = (act: Act, t: string, name: string) => `<button class="btn s${act === "del" ? " danger-t" : ""}" data-do="${act}" aria-label="${esc(`${t} : ${name}`)}"${dis}>${t}</button>`;
  box.innerHTML = !l.length && list ? "" : `<section class="hl-p" aria-label="Clips en attente de ta décision" aria-busy="${deciding}"><h3 class="sec">En attente de ta décision</h3>
    ${l.length ? `<p>Résultat de la partie inconnu : ton filtre n'a pas pu choisir. Rien n'est effacé sans toi.</p>` : ""}
    ${pendErr ? `<p class="hl-err" role="alert">${esc(pendErr)}</p>` : ""}
    ${list ? `<ul>${l.map(p => { const n = nameOf(p); return `<li class="hl-pi" data-id="${esc(p.id)}"><b>${esc(n)}</b><small>${esc([tagSummary(p.tags ?? []) || "Moment", secs(p.len), bytes(p.size)].join(" · "))}</small><span class="hl-pa">${btn("play", "Lire", n)}${btn("keep", "Garder", n)}${btn("del", "Supprimer", n)}</span></li>`; }).join("")}</ul>` : ""}
    ${l.length > 1 ? `<div class="hl-all"><button class="btn s" data-do="keepall"${dis}>Tout garder</button><button class="btn s danger-t" data-do="delall"${dis}>Tout supprimer</button></div>` : list ? "" : `<div class="hl-all"><button class="btn s" data-do="retry">Réessayer</button></div>`}</section>`;
  box.querySelectorAll<HTMLElement>("[data-do]").forEach(b => (b.onclick = () => {
    const id = b.closest<HTMLElement>("li")?.dataset.id, p = l.find(x => x.id === id), act = b.dataset.do!;
    if (act === "retry") return void drawPending(box, st, pendHost!);
    if (act === "play") { if (p) pendHost!.play(p.path, nameOf(p)); return; }
    void decide(p ? [p] : l, act.startsWith("keep"), { act, id: id ?? "", i: Math.max(0, l.findIndex(x => x.id === id)) });
  }));
  if (back && Date.now() - back.at < 4000) {
    const li = [...box.querySelectorAll<HTMLElement>("li")], to = (li.find(x => x.dataset.id === back.id) ?? (back.id ? li[Math.min(back.i, li.length - 1)] : null))?.querySelector<HTMLElement>(`[data-do=${back.act}]`) ?? box.querySelector<HTMLElement>(`[data-do=${back.act}]`) ?? box.querySelector<HTMLElement>("[data-do]") ?? document.querySelector<HTMLElement>("#page h1");
    if (to) { if (to.tagName === "H1") to.tabIndex = -1; to.focus({ preventScroll: true }); }
  } else want = null;
}
async function decide(l: Pending[], keep: boolean, from: { act: string; id: string; i: number }) {
  if (deciding || !l.length) return;
  const n = l.length, h = pendHost!, box = () => document.getElementById("hlp"), focusBack = () => { want = { ...from, at: Date.now() }; };
  if (!keep) {
    const { ok } = await confirmDialog({ title: n > 1 ? `Supprimer ${many(n)} ?` : "Supprimer ce clip ?", body: n > 1 ? "Tous les clips en attente seront effacés définitivement." : `« ${esc(nameOf(l[0]))} » sera effacé définitivement.` });
    focusBack(); if (!ok || deciding) { const b = box(); if (b && !deciding) paintPending(b); return; }
  }
  deciding = true; pendErr = ""; focusBack(); { const b = box(); if (b) paintPending(b); }
  try { await invoke("hl_decide", { ids: l.map(p => p.id), keep }); h.toast(`${many(n)} ${keep ? "gardé" : "supprimé"}${n > 1 ? "s" : ""}`, "ok"); }
  catch (e) { pendErr = `${keep ? "Clip non gardé" : "Clip non supprimé"} : ${errText(e)}`; h.toast(pendErr, "err"); }   // en lot, les premiers ont pu passer : la liste est relue dans tous les cas
  deciding = false; focusBack();
  const b = box(); if (b) await drawPending(b, st, h);
  h.changed();
}
