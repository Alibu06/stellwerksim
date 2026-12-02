// Zweiter Monitor: zeigt Plan/Soll/Ist, Bahnhofstafel, Zugmeldungen und Bildfahrplan.
// Bekommt alle Daten über BroadcastChannel vom Hauptfenster.
import { drawBild, BildData } from "./bild";

interface MStop { st: string; arr: number; dep: number; aArr?: number; aDep?: number; track?: string; used?: string; skipped?: boolean }
interface MTrain { no: string; cat: string; from: string; to: string; where: string; delay: number; why?: string; stops: MStop[] }
interface MUp { no: string; cat: string; from: string; to: string; at: number; delay: number }
interface MMsg { id: number; t: number; who: string; from: string; text: string }
interface Packet { now: number; trains: MTrain[]; up: MUp[]; bild: BildData; light: boolean; msgs: MMsg[] }

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const hm = (t?: number) => {
  if (t === undefined || t === null) return "";
  const d = ((Math.round(t / 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(d / 60)).padStart(2, "0")}:${String(d % 60).padStart(2, "0")}`;
};

let last: Packet | null = null;
let lastAt = 0;
let mode = "zuege";
let seenMsg = -1;

const bc = new BroadcastChannel("stellwerk-sieg-v2");
bc.onmessage = (e) => { last = e.data as Packet; lastAt = performance.now(); render(); };

$("msel").onclick = (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b) return;
  mode = b.dataset.m!;
  for (const x of $("msel").querySelectorAll("button")) x.classList.toggle("on", x === b);
  $("stSel").classList.toggle("hidden", mode !== "bf");
  render();
};
$("stSel").onchange = () => render();
window.addEventListener("resize", () => last && drawBild($("bcv") as HTMLCanvasElement, last.bild));
setInterval(() => {
  const ok = last && performance.now() - lastAt < 3000;
  $("conn").textContent = ok ? "verbunden" : "wartet auf Stellwerk …";
  $("conn").style.color = ok ? "var(--green)" : "var(--red)";
}, 1000);

function delayCell(plan: number, act: number | undefined, prog: number) {
  const v = act ?? prog;
  const d = Math.round((v - plan) / 60);
  const cls = d >= 3 ? "late" : "ok";
  return `<td>${hm(plan)}</td><td class="${cls}">${act !== undefined ? hm(act) : `~${hm(prog)}`}${d > 0 ? ` (+${d})` : ""}</td>`;
}

function render() {
  if (!last) return;
  const p = last;
  document.documentElement.dataset.theme = p.light ? "light" : "dark";
  $("clock").textContent = hm(p.now);
  // Bahnhofsliste
  const sel = $("stSel") as HTMLSelectElement;
  const names = p.bild.stations.map((s) => s.name);
  if (sel.options.length !== names.length) sel.innerHTML = names.map((n) => `<option>${esc(n)}</option>`).join("");
  if (mode === "zuege") {
    const rows = p.trains.map((t) => {
      const next = t.stops.find((s) => s.aDep === undefined && !s.skipped);
      const plan = next ? next.dep || next.arr : 0;
      const prog = plan + t.delay * 60;
      const trk = next ? (next.used && next.used !== next.track ? `<span class="chg">${esc(next.used)}</span>` : esc(next.track ?? "")) : "";
      return `<tr><td class="no">${esc(t.no)}</td><td>${esc(t.from)} → ${esc(t.to)}</td><td>${esc(t.where)}</td><td>${next ? esc(next.st) : "–"}</td><td>${trk}</td>${next ? delayCell(plan, undefined, prog) : "<td></td><td></td>"}<td class="${t.delay >= 3 ? "late" : "ok"}">${t.delay > 0 ? "+" + t.delay : "0"}</td><td class="muted">${esc(t.why ?? "")}</td></tr>`;
    });
    const ups = p.up.map((u) => `<tr class="gone"><td class="no">${esc(u.no)}</td><td>${esc(u.from)} → ${esc(u.to)}</td><td>kommt ${hm(u.at)}</td><td></td><td></td><td></td><td></td><td>${u.delay > 0 ? "+" + u.delay : ""}</td><td></td></tr>`);
    $("tab").innerHTML = `<table class="mt"><tr><th>Zug</th><th>Lauf</th><th>Ort</th><th>Nächster Halt</th><th>Gleis</th><th>Plan</th><th>Soll/Ist</th><th>Vsp.</th><th>Grund</th></tr>${rows.join("")}${ups.join("")}</table>`;
  } else {
    const st = sel.value;
    const rows: { t: number; html: string }[] = [];
    for (const t of p.trains) {
      const s = t.stops.find((x) => x.st === st);
      if (!s) continue;
      const done = s.aDep !== undefined;
      const prog = (s.dep || s.arr) + t.delay * 60;
      const trk = s.used && s.used !== s.track ? `<span class="chg">${esc(s.used)} statt ${esc(s.track ?? "")}</span>` : esc(s.track ?? "");
      rows.push({ t: s.dep || s.arr, html: `<tr class="${done ? "gone" : ""}"><td class="no">${esc(t.no)}</td><td>${esc(t.to)}</td><td>${trk}</td><td>${hm(s.arr)}</td><td>${s.aArr !== undefined ? hm(s.aArr) : ""}</td>${delayCell(s.dep || s.arr, s.aDep, prog)}<td>${s.skipped ? '<span class="late">Halt ausgefallen</span>' : ""}</td></tr>` });
    }
    rows.sort((a, b) => a.t - b.t);
    $("tab").innerHTML = `<table class="mt"><tr><th>Zug</th><th>nach</th><th>Gleis</th><th>an Plan</th><th>an Ist</th><th>ab Plan</th><th>ab Soll/Ist</th><th></th></tr>${rows.map((r) => r.html).join("") || '<tr><td colspan="8" class="muted">Gerade keine Züge für diesen Bahnhof.</td></tr>'}</table>`;
  }
  // Meldungen
  const top = p.msgs[p.msgs.length - 1]?.id ?? 0;
  if (top !== seenMsg) {
    seenMsg = top;
    $("msgs").innerHTML = [...p.msgs].reverse().map((m) => `<div class="msg ${m.who}"><div class="mh"><b>${esc(m.from)}</b><span class="tm">${hm(m.t)}</span></div><p>${esc(m.text)}</p></div>`).join("");
  }
  drawBild($("bcv") as HTMLCanvasElement, { ...p.bild, light: p.light });
}
