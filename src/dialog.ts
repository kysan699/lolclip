/** Boites de dialogue partagees : confirmation (avec case a cocher facultative) et menu contextuel (clic droit). */
const escH = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

export interface DlgOpts {
  title: string;
  /** HTML deja echappe par l'appelant. */
  body: string;
  note?: string;
  confirm?: string;
  check?: { label: string; checked?: boolean };
}

/** Demande une confirmation. Echap, clic a cote ou Annuler = refus ; le focus est sur Annuler (Entree ne supprime jamais par erreur). */
export function confirmDialog(o: DlgOpts): Promise<{ ok: boolean; checked: boolean }> {
  return new Promise(resolve => {
    document.querySelectorAll(".modal.confirm").forEach(m => m.remove());
    const m = document.createElement("div");
    m.className = "modal confirm";
    m.innerHTML = `<div class="box dlg" role="alertdialog" aria-modal="true" aria-label="${escH(o.title)}">
      <h2>${escH(o.title)}</h2><p>${o.body}</p>
      ${o.note ? `<p class="sub">${escH(o.note)}</p>` : ""}
      ${o.check ? `<label class="dchk"><input type="checkbox" id="dck"${o.check.checked ? " checked" : ""}><span>${escH(o.check.label)}</span></label>` : ""}
      <div class="dact"><button class="btn" id="dn">Annuler</button><button class="btn danger" id="dy">${escH(o.confirm ?? "Supprimer")}</button></div></div>`;
    const done = (ok: boolean) => {
      const checked = !!m.querySelector<HTMLInputElement>("#dck")?.checked;
      m.remove(); document.removeEventListener("keydown", onKey, true); resolve({ ok, checked });
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); done(false); } };
    document.addEventListener("keydown", onKey, true);
    m.onclick = e => { if (e.target === m) done(false); };
    document.body.appendChild(m);
    m.querySelector<HTMLElement>("#dn")!.onclick = () => done(false);
    m.querySelector<HTMLElement>("#dy")!.onclick = () => done(true);
    m.querySelector<HTMLElement>("#dn")!.focus();
  });
}

/** Fenetre a contenu libre (`body` : HTML deja echappe). Echap, ✕ et clic a cote la ferment, sauf si `locked()` ; Tab reste dedans et le focus revient a sa place. */
export interface Sheet { el: HTMLElement; $<T extends HTMLElement = HTMLElement>(sel: string): T | null; close(): void }
export function openSheet(o: { title: string; cls?: string; body: string; closed?: () => void; locked?: () => boolean }): Sheet {
  const from = document.activeElement as HTMLElement | null, m = document.createElement("div");
  m.className = "modal sheet"; m.innerHTML = `<div class="box dlg ${o.cls ?? ""}" role="dialog" aria-modal="true" aria-label="${escH(o.title)}" tabindex="-1"><div class="sh-h"><h2>${escH(o.title)}</h2><button class="ib" data-close aria-label="Fermer" title="Fermer (Échap)">✕</button></div><div class="sh-b">${o.body}</div></div>`;
  const box = m.firstElementChild as HTMLElement; let open = true;
  const close = () => { if (!open) return; open = false; m.remove(); removeEventListener("keydown", key, true); o.closed?.(); if (from?.isConnected) from.focus({ preventScroll: true }); };
  const ask = () => { if (!o.locked?.()) close(); };
  // ecoute sur `window` : les raccourcis de l'ecran situe derriere (poses sur `document`) ne recoivent rien
  function key(e: KeyboardEvent) {
    if (document.querySelector(".modal.confirm")) return;
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); return ask(); }
    if (!box.contains(e.target as Node)) { e.preventDefault(); box.focus(); return; }
    if (e.key !== "Tab") return;
    const f = [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href]")].filter(x => !(x as HTMLButtonElement).disabled && x.offsetParent), i = f.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey ? i <= 0 : i === f.length - 1) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0])?.focus(); }
  }
  addEventListener("keydown", key, true);
  m.addEventListener("pointerdown", e => { if (e.target === m) ask(); });
  m.querySelector<HTMLElement>("[data-close]")!.onclick = ask;
  document.body.appendChild(m); box.focus({ preventScroll: true });
  return { el: box, $: s => box.querySelector(s), close };
}

export interface MenuItem { label: string; danger?: boolean; disabled?: boolean; hint?: string; sep?: boolean; run?: () => void }

/** Menu contextuel a l'emplacement du clic droit. Se ferme par clic exterieur, Echap, defilement, redimensionnement ou perte du focus ;
 *  fleches haut / bas pour naviguer, Entree pour valider. Les entrees desactivees ne sont pas selectionnables. */
export function contextMenu(e: MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  document.querySelectorAll(".ctxm").forEach(m => m.remove());
  const m = document.createElement("div");
  m.className = "ctxm"; m.setAttribute("role", "menu");
  m.innerHTML = items.map((it, i) => it.sep ? `<hr role="separator">` : `<button role="menuitem" class="${it.danger ? "danger" : ""}" data-i="${i}"${it.disabled ? " disabled" : ""}><span>${escH(it.label)}</span>${it.hint ? `<kbd>${escH(it.hint)}</kbd>` : ""}</button>`).join("");
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();   // le menu reste entierement dans la fenetre, meme pres d'un bord
  m.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4))}px`;
  const btns = [...m.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
  const close = () => { m.remove(); removeEventListener("pointerdown", away, true); removeEventListener("keydown", key, true); removeEventListener("blur", close); removeEventListener("resize", close); removeEventListener("scroll", close, true); removeEventListener("wheel", close, true); };
  const away = (ev: Event) => { if (!m.contains(ev.target as Node)) close(); };
  const key = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") { ev.stopPropagation(); close(); }
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { ev.preventDefault(); const i = btns.indexOf(document.activeElement as HTMLButtonElement); btns[(i + (ev.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length]?.focus(); }
  };
  addEventListener("pointerdown", away, true); addEventListener("keydown", key, true); addEventListener("blur", close); addEventListener("resize", close); addEventListener("scroll", close, true); addEventListener("wheel", close, { capture: true, passive: true });
  btns.forEach(b => (b.onclick = () => { const it = items[+b.dataset.i!]; close(); it.run?.(); }));
  btns[0]?.focus();
}

/**
 * Renommage « sur place » : le titre `host` devient un champ de saisie.
 * Entree = valider, Echap = annuler, perte du focus = valider (comme l'Explorateur Windows).
 * `commit` effectue le renommage et renvoie le texte a afficher ; s'il echoue (il doit alors prevenir l'utilisateur), l'ancien titre est restaure.
 */
export function inlineRename(host: HTMLElement, current: string, commit: (v: string) => Promise<string | void>, opts: { max?: number } = {}) {
  if (host.querySelector("input")) return;
  const old = host.innerHTML, inp = document.createElement("input");
  inp.className = "rn"; inp.type = "text"; inp.value = current; inp.maxLength = opts.max ?? 100; inp.spellcheck = false; inp.setAttribute("aria-label", "Nouveau nom");
  host.textContent = ""; host.appendChild(inp);
  let done = false;
  const restore = () => { host.innerHTML = old; };
  const finish = async (ok: boolean) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    if (!ok || v === current.trim()) { restore(); return; }
    inp.disabled = true;
    try { const shown = await commit(v); host.textContent = typeof shown === "string" ? shown : v; } catch { restore(); }
  };
  for (const ev of ["click", "dblclick", "pointerdown", "mousedown"]) inp.addEventListener(ev, e => e.stopPropagation());   // ne pas ouvrir la ligne
  inp.addEventListener("keydown", e => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); void finish(true); } else if (e.key === "Escape") { e.preventDefault(); void finish(false); }
  });
  inp.addEventListener("blur", () => void finish(true));
  inp.focus(); inp.select();
}
