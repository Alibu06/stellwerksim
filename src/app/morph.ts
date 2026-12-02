// Kleines DOM-Morphing: ersetzt nur, was sich geändert hat.
// So bleiben Knöpfe, Auswahllisten und Hover stabil, obwohl die Panels laufend neu berechnet werden.
const tpl = document.createElement("template");

export function patch(el: Element, html: string) {
  if ((el as HTMLElement).dataset.h === html) return;
  (el as HTMLElement).dataset.h = html;
  tpl.innerHTML = html;
  morphChildren(el, tpl.content);
}

function morphChildren(cur: Node, next: Node) {
  const a = Array.from(cur.childNodes), b = Array.from(next.childNodes);
  for (let i = 0; i < b.length; i++) {
    const n = b[i], o = a[i];
    if (!o) { cur.appendChild(n); continue; }
    if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName) { cur.replaceChild(n, o); continue; }
    if (n.nodeType === Node.TEXT_NODE || n.nodeType === Node.COMMENT_NODE) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; continue; }
    const oe = o as Element, ne = n as Element;
    for (const at of Array.from(oe.attributes)) if (!ne.hasAttribute(at.name)) oe.removeAttribute(at.name);
    for (const at of Array.from(ne.attributes)) if (oe.getAttribute(at.name) !== at.value) oe.setAttribute(at.name, at.value);
    if (oe instanceof HTMLSelectElement && document.activeElement === oe) continue; // offene Auswahl nicht stören
    if (oe instanceof HTMLInputElement && document.activeElement === oe) continue;
    morphChildren(oe, ne);
    if (oe instanceof HTMLSelectElement) {
      const sel = (ne as HTMLSelectElement).querySelector("option[selected]") as HTMLOptionElement | null;
      if (sel) oe.value = sel.value;
    }
  }
  for (let i = a.length - 1; i >= b.length; i--) if (a[i].parentNode === cur) cur.removeChild(a[i]);
}
