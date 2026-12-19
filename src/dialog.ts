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

export interface MenuItem { label: string; danger?: boolean; run: () => void }

/** Menu contextuel a l'emplacement du clic droit. */
export function contextMenu(e: MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  document.querySelectorAll(".ctxm").forEach(m => m.remove());
  const m = document.createElement("div");
  m.className = "ctxm"; m.setAttribute("role", "menu");
  m.innerHTML = items.map((it, i) => `<button role="menuitem" class="${it.danger ? "danger" : ""}" data-i="${i}">${escH(it.label)}</button>`).join("");
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4))}px`;
  const close = () => { m.remove(); removeEventListener("pointerdown", away, true); removeEventListener("keydown", key, true); removeEventListener("blur", close); };
  const away = (ev: Event) => { if (!m.contains(ev.target as Node)) close(); };
  const key = (ev: KeyboardEvent) => { if (ev.key === "Escape") close(); };
  addEventListener("pointerdown", away, true); addEventListener("keydown", key, true); addEventListener("blur", close);
  m.querySelectorAll<HTMLElement>("button").forEach(b => (b.onclick = () => { const it = items[+b.dataset.i!]; close(); it.run(); }));
  m.querySelector<HTMLElement>("button")?.focus();
}
