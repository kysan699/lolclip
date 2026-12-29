/* Registre de commandes + palette (Ctrl+Maj+P) : retrouver n'importe quelle action sans connaitre son raccourci,
 * et execution des raccourcis du registre central (shortcuts.ts) : `runKey` retrouve la commande d'une touche dans la portee ouverte. */
export interface Cmd {
  id: string; label: string; group: string;
  /** Raccourci(s) affiche(s), ex. « Ctrl+K » ou « Espace · K ». Prefixes : Ctrl, Maj, Alt. */
  keys?: string;
  /** Mots-cles supplementaires pour la recherche (synonymes). */
  kw?: string;
  /** `false` = rien a faire ici : la touche garde son effet normal dans la page. */
  run: () => void | boolean;
  /** L'action se repete tant que la touche est maintenue. */ repeat?: boolean;
  /** Absente : toujours disponible. */
  when?: () => boolean;
}

/* ---------- logique pure (testee sous Node) ---------- */
/** Minuscules sans accents. */
export const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const subseq = (w: string, t: string) => { let i = 0; for (const c of t) if (c === w[i] && ++i === w.length) return true; return w.length === 0; };

/** Pertinence d'une commande pour une recherche (0 = ne correspond pas). Tous les mots doivent correspondre : debut de libelle > debut de mot > dans le libelle > mot-cle > lettres dans l'ordre. */
export function score(query: string, label: string, kw = ""): number {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  const t = fold(label), k = fold(kw);
  let total = 0;
  for (const w of words) {
    const i = t.indexOf(w);
    if (i === 0) total += 100;
    else if (i > 0) total += /[\s\-:·(]/.test(t[i - 1]) ? 80 : 50;
    else if (k.includes(w)) total += 35;
    else if (w.length >= 3 && subseq(w, t)) total += 15;
    else return 0;
  }
  return total - t.length * 0.05;
}

const MODS: Record<string, string> = { ctrl: "ctrl", control: "ctrl", cmd: "ctrl", maj: "shift", shift: "shift", alt: "alt" };
const KEYN: Record<string, string> = { espace: " ", space: " ", suppr: "delete", del: "delete", echap: "escape", esc: "escape", entree: "enter", "↑": "arrowup", "↓": "arrowdown", "←": "arrowleft", "→": "arrowright", debut: "home", fin: "end" };
/** « Ctrl+Maj+P · F1 » -> ["alt|ctrl|shift:p"...] : une entree normalisee par alternative. Les formes decrites par une phrase (« ← → ») donnent une entree par touche. */
export function parseKeys(keys: string): string[] {
  const out: string[] = [];
  for (const alt of keys.split(/\s+·\s+|\s+\/\s+/)) {
    if (alt.trim() === "+") { out.push(":+"); continue; }
    const toks = alt.split("+").map(x => x.trim()).filter(Boolean);
    if (!toks.length) continue;
    const mods = new Set<string>(); let key = "";
    for (const t of toks) { const m = MODS[fold(t)]; if (m) mods.add(m); else key = KEYN[fold(t)] ?? fold(t); }
    if (key) out.push(`${[...mods].sort().join("|")}:${key}`);
  }
  return out;
}
/** Combinaison d'un evenement clavier, ecrite comme `parseKeys`. Vide : touche morte, modificateur seul ou AltGr (saisie d'un caractere).
 *  Maj est ignoree pour les signes : « . » demande Maj sur un clavier AZERTY et pas en QWERTY. */
export function eventCombo(e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">, altGr = false): string {
  let k = e.key.toLowerCase(); if (altGr || ["control", "shift", "alt", "meta", "altgraph", "dead", "unidentified"].includes(k)) return "";
  if (k === "backspace") k = "delete";
  if (e.altKey && k.length === 1 && !/[a-z0-9]/.test(k)) { const c = /^Key([A-Z])$/.exec(e.code)?.[1]; if (c) k = c.toLowerCase(); }   // Mac : Alt+X tape « ≈ »
  const sign = k.length === 1 && k !== " " && !/\p{L}/u.test(k), mods = [e.altKey && "alt", (e.ctrlKey || e.metaKey) && "ctrl", e.shiftKey && !sign && "shift"].filter(Boolean);
  return `${mods.join("|")}:${k}`;
}
/** L'element qui a le focus garde-t-il cette touche ? Champs de saisie : tout ; curseurs et cases : seulement les touches qui les reglent. */
export function keepsKey(t: { tagName?: string; type?: string; isContentEditable?: boolean; role?: string | null }, combo: string): boolean {
  if (t.isContentEditable) return true;
  const tag = (t.tagName ?? "").toUpperCase(), key = combo.slice(combo.indexOf(":") + 1), arrow = key.startsWith("arrow");
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return ["range", "checkbox", "radio"].includes(t.type ?? "") ? !combo.startsWith("ctrl") && (arrow || ["home", "end", " ", "pageup", "pagedown"].includes(key)) : !["button", "submit"].includes(t.type ?? "");
  return t.role === "separator" && arrow;   // les fleches d'un separateur le deplacent
}
/** Conflits : meme combinaison declaree deux fois dans la meme portee (ou dans « app » et une autre portee). Renvoie des messages lisibles. */
export function findConflicts(table: { scope: string; id: string; keys?: string }[]): string[] {
  const seen = new Map<string, { scope: string; id: string }>(), bad: string[] = [];
  const scopes = [...new Set(table.map(t => t.scope))];
  for (const sc of scopes) {
    seen.clear();
    for (const t of table) {
      if (!t.keys || (t.scope !== sc && t.scope !== "app")) continue;
      for (const k of parseKeys(t.keys)) {
        const o = seen.get(k);
        if (o && o.id !== t.id) bad.push(`${t.keys} : « ${o.id} » et « ${t.id} »`); else seen.set(k, { scope: t.scope, id: t.id });
      }
    }
  }
  return [...new Set(bad)];
}

/* ---------- registre ---------- */
const reg = new Map<string, Map<string, Cmd>>();   // portee (app / replay / editor) -> id -> commande
/** Remplace toutes les commandes d'une portee (idempotent : peut etre rappele a chaque ouverture de page). */
export function registerCmds(scope: string, list: Cmd[]) {
  reg.set(scope, new Map(list.map(c => [c.id, c])));
  const bad = findConflicts(allCmds(true).map(c => ({ scope: c.scope, id: c.id, keys: c.keys })));
  if (bad.length) console.warn("[raccourcis] conflits :", bad);
}
export function unregisterCmds(scope: string) { reg.delete(scope); }
export function allCmds(all = false): (Cmd & { scope: string })[] {
  const out: (Cmd & { scope: string })[] = [];
  for (const [scope, m] of reg) for (const c of m.values()) { let ok = true; if (!all && c.when) { try { ok = c.when(); } catch { ok = false; } } if (ok) out.push({ ...c, scope }); }
  return out;
}
export const conflicts = () => findConflicts(allCmds(true).map(c => ({ scope: c.scope, id: c.id, keys: c.keys })));

/** Execute le raccourci de `e` dans la portee `scope`. Rien n'est intercepte pendant une saisie, sous une fenetre ouverte, ou si aucune commande ne repond. */
export function runKey(e: KeyboardEvent, scope: string): boolean {
  if (e.defaultPrevented || e.isComposing) return false;
  const combo = eventCombo(e, !!e.getModifierState?.("AltGraph")); if (!combo) return false;
  const t = e.target as HTMLElement | null;
  if (t && keepsKey({ tagName: t.tagName, type: (t as HTMLInputElement).type, isContentEditable: t.isContentEditable, role: t.getAttribute?.("role") }, combo)) return false;
  if (document.querySelector(".modal, .ckov, .ctxm")) return false;
  const c = [...(reg.get(scope)?.values() ?? [])].find(x => x.keys && parseKeys(x.keys).includes(combo)); if (!c || (c.when && !c.when())) return false;
  if (e.repeat && !c.repeat) { e.preventDefault(); return true; }   // touche maintenue : une seule fois
  if (c.run() === false) return false;
  e.preventDefault(); return true;
}

const RKEY = "cmd:recent";
const recent = (): string[] => { try { const r = JSON.parse(localStorage.getItem(RKEY) ?? "[]"); return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };
const remember = (id: string) => { try { localStorage.setItem(RKEY, JSON.stringify([id, ...recent().filter(x => x !== id)].slice(0, 6))); } catch { /* stockage indisponible */ } };
const escH = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

/** Resultats pour une saisie : recents d'abord si vide, sinon par pertinence. */
export function search(q: string, list = allCmds()): (Cmd & { scope: string })[] {
  if (!q.trim()) {
    const rec = recent(), by = new Map(list.map(c => [c.id, c]));
    const first = rec.map(id => by.get(id)).filter((c): c is Cmd & { scope: string } => !!c);
    return [...first, ...list.filter(c => !rec.includes(c.id))];
  }
  return list.map(c => ({ c, s: score(q, `${c.group} ${c.label}`, c.kw) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.c);
}

/* ---------- palette ---------- */
let closeFn: (() => void) | null = null;
export const paletteOpen = () => !!closeFn;
export function openPalette() {
  if (closeFn) { closeFn(); return; }
  const prev = document.activeElement as HTMLElement | null;
  const ov = document.createElement("div"); ov.className = "ckov";
  ov.innerHTML = `<div class="ckb" role="dialog" aria-modal="true" aria-label="Commandes">
    <input id="ckq" type="text" role="combobox" aria-expanded="true" aria-controls="ckl" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="Tape une action : couper, exporter, thème, clip…" aria-label="Rechercher une commande">
    <div class="ckl" id="ckl" role="listbox"></div>
    <div class="ckh"><span><kbd>↑</kbd><kbd>↓</kbd> choisir</span><span><kbd>Entrée</kbd> lancer</span><span><kbd>Échap</kbd> fermer</span></div></div>`;
  document.body.appendChild(ov);
  const inp = ov.querySelector<HTMLInputElement>("#ckq")!, list = ov.querySelector<HTMLElement>("#ckl")!;
  let items: (Cmd & { scope: string })[] = [], at = 0;
  const paint = () => {
    const rec = new Set(inp.value.trim() ? [] : recent());
    let last = "";
    list.innerHTML = items.length ? items.slice(0, 80).map((c, i) => {
      const grp = inp.value.trim() ? "" : rec.has(c.id) ? "Récents" : c.group;
      const head = grp && grp !== last ? `<div class="cks" role="presentation">${escH(grp)}</div>` : ""; if (grp) last = grp;
      return `${head}<div class="cki" role="option" id="cko${i}" data-i="${i}" aria-selected="${i === at}"><span class="g">${escH(c.group)}</span><span class="l">${escH(c.label)}</span>${c.keys ? `<kbd>${escH(c.keys)}</kbd>` : ""}</div>`;
    }).join("") : `<div class="ckn">Aucune commande ne correspond à « ${escH(inp.value)} ».</div>`;
    inp.setAttribute("aria-activedescendant", items.length ? `cko${at}` : "");
    list.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  };
  const refresh = () => { items = search(inp.value); at = 0; paint(); };
  const close = () => { closeFn = null; ov.remove(); if (prev && document.contains(prev)) prev.focus(); };
  const run = (c?: Cmd) => { if (!c) return; remember(c.id); close(); setTimeout(() => { try { c.run(); } catch (e) { console.error(e); } }, 0); };
  closeFn = close;
  inp.oninput = refresh;
  inp.onkeydown = e => {
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (items.length) { at = (at + (e.key === "ArrowDown" ? 1 : -1) + Math.min(items.length, 80)) % Math.min(items.length, 80); paint(); } }
    else if (e.key === "Enter") { e.preventDefault(); run(items[at]); }
  };
  ov.onpointerdown = e => { if (e.target === ov) close(); };
  list.onclick = e => { const i = (e.target as HTMLElement).closest<HTMLElement>(".cki"); if (i) run(items[+i.dataset.i!]); };
  list.onpointermove = e => { const i = (e.target as HTMLElement).closest<HTMLElement>(".cki"); if (i && +i.dataset.i! !== at) { at = +i.dataset.i!; list.querySelectorAll(".cki").forEach((x, j) => x.setAttribute("aria-selected", String(j === at))); inp.setAttribute("aria-activedescendant", `cko${at}`); } };
  refresh(); inp.focus();
}

/** Raccourci global : Ctrl+Maj+P (phase de capture : fonctionne aussi pendant une saisie). */
let wired = false;
export function wirePalette() {
  if (wired) return; wired = true;
  document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") { e.preventDefault(); e.stopPropagation(); openPalette(); }
  }, true);
}
