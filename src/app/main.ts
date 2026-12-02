import { buildCorridor } from "../data/corridor";
import { FAULT_NAMES, FaultKind, Msg, Settings, Sim, StopState, Train, hm } from "../core/sim";
import { RawTimetable } from "../sim/timetable";
import { LS, nodeXY, trainPointAt } from "./geom";
import { CAT_COLOR, Sel, View } from "./view";
import { Geo, MapView } from "./mapview";
import { BildData, drawBild } from "./bild";
import { patch } from "./morph";
import { Bot, plans } from "../core/bot";


// ======================================================================================
// Stellwerk Sieg v2 – Oberfläche im Stil der Leitstelle
// ======================================================================================

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const CHANNEL = "stellwerk-sieg-v2";

let sim: Sim;
let view: View;
let map: MapView;
let speed = 1;
let testbot: Bot | null = null; // ?testbot in der Adresse: der Testbot stellt die Fahrstraßen
let mode: "view" | "map" = "view";
let qTab = "wait";
let fpTab = "trains";
let page = "strecke";
const history = new Map<number, { no: string; cat: string; pts: [number, number][] }>();
const bc = "BroadcastChannel" in window ? new BroadcastChannel(CHANNEL) : null;
let lastPanel = 0;
let lastInsp = "";
let inspKey = "";
let seenMsg = 0;
let raw: RawTimetable, table: Record<string, string>, geo: Geo;

// ---------------------------------------------------------------- Start
async function boot() {
  let theme = "dark";
  try { theme = localStorage.getItem("sieg-theme") ?? "dark"; } catch { /* kein Speicher */ }
  document.documentElement.dataset.theme = theme;
  const [a, b, c] = await Promise.all([
    fetch("data/timetable.json").then((r) => r.json()),
    fetch("data/tracks.json").then((r) => r.json()),
    fetch("data/geo.json").then((r) => r.json()),
  ]);
  raw = a; table = b; geo = c;
  startScreen();
}

function startScreen() {
  const now = new Date();
  const kinds = Object.keys(FAULT_NAMES) as FaultKind[];
  const desc: Record<FaultKind, string> = {
    weiche: "Weiche bleibt in ihrer Lage liegen", signal: "Signal zeigt keine Fahrt, Ersatzsignal nötig", bue: "Langsamfahrt am Bahnübergang",
    wetter: "Sturm, Schnee, Nebel, Regen mit Langsamfahrstellen", bau: "Rotte sperrt ein Gleis", ol: "Oberleitung gestört, Gleis gesperrt",
    zug: "Zug bleibt liegen, Hilfslok kommt", personal: "Tf-Wechsel verspätet sich", umleitung: "Güterzüge werden umgeleitet",
  };
  $("startBox").innerHTML = `
    <div class="startlogo"><span class="sh" style="background:#0e7a4b">SIEG</span><div><b>Stellwerk Sieg</b><small>Porz-Wahn – Troisdorf – Siegburg/Bonn – Au (Sieg) – Betzdorf</small></div></div>
    <p>Du bist Fahrdienstleiter für die ganze Strecke. Stelle Fahrstraßen, damit die Züge pünktlich durchkommen. Die Blocksignale auf der freien Strecke stellen sich selbst.</p>
    <div class="startgrid">
      <div>
        <h4>Schichtbeginn</h4>
        <div class="row"><select id="stHour" class="lsel">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === now.getHours() ? "selected" : ""}>${String(h).padStart(2, "0")}:00 Uhr</option>`).join("")}</select>
        <span class="muted">echter Fahrplan, jeder Tag geht endlos weiter</span></div>
        <h4>Nachbarn</h4>
        <label class="sw"><input type="checkbox" id="stNb" checked><div>Nachbarstellwerke mit Eigenleben<small>nehmen manchmal kurz keine Züge an</small></div></label>
        <h4>Design</h4>
        <div class="seg" id="stTheme"><button data-t="dark">Dunkel</button><button data-t="light">Hell</button></div>
      </div>
      <div>
        <h4>Störungen</h4>
        <label class="sw"><input type="checkbox" id="stSimple"><div>Einfache Variante<small>jede Störung ist nur eine Gleissperrung mit Endzeit</small></div></label>
        ${kinds.map((k) => `<label class="sw"><input type="checkbox" data-f="${k}" checked><div>${FAULT_NAMES[k]}<small>${desc[k]}</small></div></label>`).join("")}
        <div class="row" style="margin-top:8px"><span class="muted">Häufigkeit</span><div class="seg" id="stRate"><button data-r="0">keine</button><button data-r="0.5">selten</button><button data-r="1.2" class="on">normal</button><button data-r="2.5">oft</button></div></div>
      </div>
    </div>
    <div class="row" style="margin-top:18px"><span class="sp"></span><button class="btn" id="stHelp">Hilfe</button><button class="btn pri" id="stGo">Schicht beginnen</button></div>`;
  const th = $("stTheme");
  const markTheme = () => th.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.t === document.documentElement.dataset.theme));
  markTheme();
  th.onclick = (e) => { const t = (e.target as HTMLElement).dataset.t; if (t) { setTheme(t); markTheme(); } };
  let rate = 1.2;
  $("stRate").onclick = (e) => {
    const r = (e.target as HTMLElement).dataset.r;
    if (r === undefined) return;
    rate = Number(r);
    $("stRate").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.r === r));
  };
  $("stHelp").onclick = () => showHelp();
  $("stGo").onclick = () => {
    const faults = {} as Record<FaultKind, boolean>;
    document.querySelectorAll<HTMLInputElement>("#startBox input[data-f]").forEach((i) => (faults[i.dataset.f as FaultKind] = i.checked));
    const settings: Settings = { faults, simple: $<HTMLInputElement>("stSimple").checked, faultRate: rate, neighbors: $<HTMLInputElement>("stNb").checked };
    const hour = Number($<HTMLSelectElement>("stHour").value);
    $("startOv").classList.add("hidden");
    start(hour, settings);
  };
}

function setTheme(t: string) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("sieg-theme", t); } catch { /* kein Speicher */ }
}

function start(hour: number, settings: Settings) {
  const g = buildCorridor();
  sim = new Sim(g, raw, table, hour * 3600, settings, 17 + Math.floor(Math.random() * 1000));
  view = new View($<HTMLCanvasElement>("cv"), sim);
  map = new MapView($<HTMLCanvasElement>("mapcv"), sim, geo);
  testbot = new URLSearchParams(location.search).has("testbot") ? new Bot(sim) : null;
  (window as unknown as { __sieg: unknown }).__sieg = { sim, view, map }; // für Tests im Browser
  view.onSelect = (s) => { inspKey = ""; renderInsp(s); };
  view.onRoute = (start, target) => routeTo(start, target);
  view.recFor = (sid) => recDef(sid);
  view.onZoomOut = () => setMode("map");
  view.onHover = (text, x, y) => {
    const tt = $("tooltip");
    if (!text) { tt.style.display = "none"; return; }
    tt.innerHTML = text; tt.style.display = "block";
    tt.style.left = `${Math.min(x + 14, view.W - 270)}px`; tt.style.top = `${y + 14}px`;
  };
  map.onStation = (code) => { setMode("view"); view.showStation(code); view.setSel({ k: "station", id: code }); };
  map.onTrain = (id) => { setMode("view"); focusTrain(id); };
  map.onZoomIn = (s) => { setMode("view"); view.lookAt(s, 4.5 * LS, view.minZ * 3); };
  sim.onMsg = (m) => onMsg(m);
  window.addEventListener("resize", resize);
  resize();
  view.showStation("TR");
  view.cam.z = 0.75;
  bindUi();
  sim.msg("sys", "Leitstelle", `Schicht beginnt um ${hm(sim.time)}. Die ersten Züge kommen gleich.`);
  last = performance.now();
  requestAnimationFrame(loop);
}

function resize() {
  view.resize();
  map.resize();
  if (!map.sc || map.sc === 3) map.fit();
}

// ---------------------------------------------------------------- Hauptschleife
let last = 0;
let acc = 0;
function loop(now: number) {
  const dt = Math.min(0.25, (now - last) / 1000);
  last = now;
  acc += dt * speed;
  const steps = Math.min(600, Math.floor(acc / 0.5));
  for (let i = 0; i < steps; i++) { sim.step(); if (testbot && sim.time % 5 === 0) testbot.tick(); if (sim.time % 20 === 0) sample(); }
  acc -= steps * 0.5;
  if (acc > 5) acc = 0;
  if (page === "strecke") {
    if (mode === "view") view.draw(); else map.draw();
    drawOverview();
  }
  if (now - lastPanel > 400) { lastPanel = now; panels(); }
  requestAnimationFrame(loop);
}

function sample() {
  for (const t of sim.trains) {
    if (t.mode === "stabled") continue;
    const k = t.trip.key;
    let h = history.get(k);
    if (!h) { h = { no: t.no, cat: t.cat, pts: [] }; history.set(k, h); }
    h.pts.push([sim.time, sim.headS(t)]);
  }
  if (sim.time % 600 === 0) for (const [k, h] of history) if (h.pts.length && h.pts[h.pts.length - 1][0] < sim.time - 4 * 3600) history.delete(k);
}

// ---------------------------------------------------------------- Bedienung
function bindUi() {
  document.querySelectorAll<HTMLButtonElement>("#speed button").forEach((b) => (b.onclick = () => setSpeed(Number(b.dataset.s))));
  window.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).tagName === "INPUT" || (e.target as HTMLElement).tagName === "SELECT") return;
    if (e.code === "Space") { e.preventDefault(); setSpeed(speed === 0 ? 1 : 0); }
    if (e.key === "Escape") { view.startSig = 0; view.setSel(null); }
    if (e.key === "+") view.zoomAt(1.3);
    if (e.key === "-") view.zoomAt(1 / 1.3);
  });
  document.querySelectorAll<HTMLButtonElement>(".rail .it[data-page]").forEach((b) => (b.onclick = () => setPage(b.dataset.page!)));
  $("menuBtn").onclick = () => {
    $("helpBox").innerHTML = `<h2>Neue Schicht?</h2><p>Der jetzige Stand geht verloren.</p><div class="row" style="justify-content:flex-end;gap:8px"><button class="btn" id="newNo">Weiterspielen</button><button class="btn pri" id="newYes">Neu beginnen</button></div>`;
    $("helpOv").classList.remove("hidden");
    $("newNo").onclick = () => $("helpOv").classList.add("hidden");
    $("newYes").onclick = () => location.reload();
  };
  $("helpBtn").onclick = () => showHelp();
  $("themeBtn").onclick = () => setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  $("monBtn").onclick = () => { let w: Window | null = null; try { w = window.open("monitor.html", "sieg-monitor", "width=1400,height=900"); } catch { /* blockiert */ } if (!w) flash("Das zweite Fenster wurde blockiert. Bitte Pop-ups für diese Seite erlauben."); };
  $("zIn").onclick = () => (mode === "map" ? setMode("view") : view.zoomAt(1.5));
  $("zOut").onclick = () => (mode === "map" ? null : view.zoomAt(1 / 1.5));
  $("toMap").onclick = () => setMode(mode === "map" ? "view" : "map");
  const codes = Object.entries(sim.g.stations).sort((a, b) => (a[1].s ?? 0) - (b[1].s ?? 0)).map(([k]) => k);
  $("stPrev").onclick = () => { const i = codes.indexOf(view.nearestStation()); view.showStation(codes[Math.max(0, i - 1)]); setMode("view"); };
  $("stNext").onclick = () => { const i = codes.indexOf(view.nearestStation()); view.showStation(codes[Math.min(codes.length - 1, i + 1)]); setMode("view"); };
  $("qTabs").onclick = (e) => { const q = (e.target as HTMLElement).closest("button")?.dataset.q; if (q) { qTab = q; $("qTabs").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.q === q)); renderQueue(); } };
  $("fpTabs").onclick = (e) => { const f = (e.target as HTMLElement).dataset.f; if (f) { fpTab = f; $("fpTabs").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.f === f)); renderFahrplan(); } };
  $("sayForm").onsubmit = (e) => {
    e.preventDefault();
    const txt = $<HTMLInputElement>("sayIn").value.trim();
    if (!txt) return;
    if (view.sel?.k !== "train") { flash("Erst einen Zug auswählen"); return; }
    sim.say(view.sel.id, txt);
    $<HTMLInputElement>("sayIn").value = "";
  };
  $("ov").addEventListener("click", (e) => {
    const r = $("ov").getBoundingClientRect();
    const s = ovS0 + ((e.clientX - r.left - 90) / Math.max(1, r.width - 110)) * (ovS1 - ovS0);
    setMode("view");
    view.lookAt(s, view.cam.y, Math.max(view.cam.z, 0.12));
  });
  // Aktionen in Listen und im Inspektor (Ereignisdelegation)
  document.body.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (!el) return;
    e.stopPropagation();
    act(el.dataset.act!, el);
  });
  document.body.addEventListener("change", (e) => {
    const el = e.target as HTMLSelectElement;
    if (el.dataset.chg) act(el.dataset.chg, el, el.value);
  });
}


function setSpeed(s: number) {
  speed = s;
  document.querySelectorAll<HTMLButtonElement>("#speed button").forEach((b) => b.classList.toggle("on", Number(b.dataset.s) === s));
}

function setMode(m: "view" | "map") {
  mode = m;
  $("cv").classList.toggle("hidden", m !== "view");
  $("mapcv").classList.toggle("hidden", m !== "map");
  $("toMap").textContent = m === "map" ? "Draufsicht ▶" : "◀ Karte";
  $("crumbMode").textContent = m === "map" ? "Karte" : "Draufsicht";
  if (m === "map") { map.resize(); map.fit(); } else view.resize();
}

function setPage(p: string) {
  page = p;
  document.querySelectorAll<HTMLElement>(".rail .it[data-page]").forEach((b) => b.classList.toggle("on", b.dataset.page === p));
  document.querySelectorAll<HTMLElement>(".page").forEach((el) => el.classList.toggle("hidden", el.id !== `pg-${p}`));
  if (p === "strecke") { view.resize(); map.resize(); }
  panels(true);
}

function flash(text: string) {
  const f = $("flash");
  f.textContent = text;
  f.classList.add("show");
  clearTimeout((flash as any).t);
  (flash as any).t = setTimeout(() => f.classList.remove("show"), 2600);
}

function toast(title: string, text: string) {
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `<b>${esc(title)}</b><small>${esc(text)}</small>`;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

// Welche Fahrstraße am Signal passt zum Fahrplan des nächsten Zuges davor?
function recDef(sid: number): number | undefined {
  let best: Train | undefined, bd = Infinity;
  for (const t of sim.trains) {
    if (t.mode === "stabled" || t.mode === "end") continue;
    let a = sim.authOf(t);
    if (a.why !== "sig" && t.mode === "dwell") a = sim.auth({ ...t, mode: "ready" } as Train);
    if (a.why === "sig" && a.sig === sid && a.d < bd) { bd = a.d; best = t; }
  }
  if (!best) return undefined;
  const pl = plans(sim, best.mode === "dwell" ? ({ ...best, mode: "ready" } as Train) : best, sid);
  return pl[0]?.first.id;
}

function routeTo(start: number, target: number | string) {
  const rid = recDef(start);
  const rd = rid !== undefined ? sim.defs.find((d) => d.id === rid) : undefined;
  const same = rd && (typeof target === "number" ? rd.endSig === target : rd.endPortal === target || `B${rd.endBuffer}` === target);
  const why = same && !sim.setRoute(rd!) ? null : sim.setRouteTo(start, target);
  const s = sim.g.signals[start - 1];
  if (!why) { sim.msg("me", "Fdl", `Fahrstraße ${s.name} → ${targetName(target)} gestellt.`); renderInsp(view.sel, true); return; }
  // nicht frei: vormerken
  const defs = sim.findDefs(start, target);
  if (defs.length && !sim.queue.some((q) => q.def.start === start)) {
    sim.queueRoute(defs[0]);
    flash(`${why} – vorgemerkt, wird gestellt, sobald frei`);
    sim.msg("me", "Fdl", `Fahrstraße ${s.name} → ${targetName(target)} vorgemerkt (${why}).`);
  } else flash(why);
  renderInsp(view.sel, true);
}

function targetName(t: number | string) {
  if (typeof t === "number") return sim.g.signals[t - 1].name;
  if (t.startsWith("B")) return "Gleisende";
  return `Ausfahrt ${sim.g.portals[t]?.label ?? t}`;
}

function act(a: string, el: HTMLElement, val?: string) {
  const [k, x, y] = a.split("|");
  let why: string | null = null;
  switch (k) {
    case "route": why = sim.setRoute(sim.defs[Number(x) - 1]); if (!why) sim.msg("me", "Fdl", `Fahrstraße ${sim.g.signals[sim.defs[Number(x) - 1].start - 1].name} → ${targetName(sim.defs[Number(x) - 1].endSig ?? sim.defs[Number(x) - 1].endPortal ?? "B")} gestellt.`); break;
    case "queue": why = sim.queueRoute(sim.defs[Number(x) - 1]); break;
    case "unqueue": sim.unqueue(Number(x)); break;
    case "cancel": why = sim.cancelRoute(Number(x)); if (!why) sim.msg("me", "Fdl", `Fahrstraße ab ${sim.g.signals[Number(x) - 1].name} aufgelöst.`); break;
    case "zs1": why = sim.giveZs1(Number(x)); if (!why) sim.msg("me", "Fdl", `Ersatzsignal am ${sim.g.signals[Number(x) - 1].name} gegeben.`); break;
    case "sw": why = sim.throwSwitch(Number(x)); break;
    case "close": why = sim.toggleClosure(Number(x)); if (!why) sim.msg("me", "Fdl", `${sim.g.edges[Number(x)].closed ? "Gleis gesperrt" : "Sperrung aufgehoben"}: ${edgeName(Number(x))}.`); break;
    case "la": why = sim.setLa(Number(x), Number(val)); if (!why) sim.msg("me", "Fdl", Number(val) ? `Langsamfahrstelle ${val} km/h eingerichtet: ${edgeName(Number(x))}.` : `Langsamfahrstelle aufgehoben: ${edgeName(Number(x))}.`); break;
    case "track": why = sim.setTrack(Number(x), y, val ?? ""); break;
    case "msg": why = sim.act(x + (y !== undefined ? `:${y}` : "") + (el.dataset.z ? `:${el.dataset.z}` : ""), Number(el.dataset.m)); break;
    case "focus": focusTrain(Number(x)); break;
    case "follow": view.follow = view.follow === Number(x) ? 0 : Number(x); focusTrain(Number(x)); break;
    case "sig": { const s = sim.g.signals[Number(x) - 1]; const p = nodeXY(sim.g, s.node); setMode("view"); view.lookAt(p.x, p.y, Math.max(view.cam.z, 0.9)); view.startSig = s.route ? 0 : s.id; view.setSel({ k: "signal", id: s.id }); break; }
    case "station": setMode("view"); view.showStation(x); view.setSel({ k: "station", id: x }); break;
    case "edge": { const e = sim.g.edges[Number(x)]; const p = nodeXY(sim.g, e.a); setMode("view"); view.lookAt(p.x + e.len / 2, p.y, Math.max(view.cam.z, 0.6)); view.setSel({ k: "edge", id: e.id }); break; }
    case "page": setPage(x); break;
  }
  if (why) flash(why);
  inspKey = "";
  renderInsp(view.sel, true);
  renderQueue();
  renderFeed(true);
}

function edgeName(eid: number) {
  const e = sim.g.edges[eid];
  if (e.platform) return `${sim.stName(e.platform.st)} Gleis ${e.platform.track}`;
  if (e.name) return `${e.name} (${sim.stName(sim.nearStation(sim.g.nodes[e.a].s ?? 0))})`;
  return `Strecke bei ${sim.stName(sim.nearStation(sim.g.nodes[e.a].s ?? 0))}, km ${((sim.g.nodes[e.a].s ?? 0) / 1000).toFixed(1).replace(".", ",")}`;
}

function focusTrain(id: number) {
  const t = sim.trains.find((x) => x.id === id);
  if (!t) return;
  const p = trainPointAt(sim, t, Math.min(t.len / 2, 60));
  setPage("strecke");
  setMode("view");
  if (p) view.lookAt(p.x, p.y, Math.max(view.cam.z, 0.8));
  view.setSel({ k: "train", id });
}

function onMsg(m: Msg) {
  if (m.who === "tf" && m.acts?.length) toast(m.from, m.text);
  if (m.who === "sys" && m.from === "Störung") toast("Störung", m.text);
}

// ---------------------------------------------------------------- Kopfleiste und Übersicht
const days = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
function topbar() {
  $("clock").firstChild!.textContent = `${hm(sim.time)}:${String(Math.floor(sim.time % 60)).padStart(2, "0")}`;
  const d = Math.floor(sim.time / 86400);
  const date = new Date(); date.setDate(date.getDate() + d);
  $("day").textContent = `${days[date.getDay()]} · Tag ${d + 1}`;
  const w = sim.weather;
  const icon = { klar: "☀", bewölkt: "☁", Regen: "🌧", Nebel: "🌫", Schnee: "❄", Sturm: "🌪" }[w.kind];
  $("wx").innerHTML = `${icon} <b>${w.temp} °C</b> ${w.kind}`;
  $("kPts").textContent = String(sim.score.points);
  const p = sim.punctuality();
  $("kPunct").innerHTML = `<span class="${p >= 90 ? "ok" : p >= 75 ? "mid" : "bad"}">${sim.score.deps ? p + " %" : "–"}</span>`;
  $("kDelay").innerHTML = `${sim.score.delayMin} <small>min</small>`;
  $("kTrains").textContent = String(sim.trains.filter((t) => t.mode !== "stabled").length);
  const st = view.nearestStation();
  $("crumbSt").textContent = mode === "map" ? "Ganze Strecke" : `Bahnhof ${sim.stName(st)}`;
  $("crumbSub").textContent = mode === "map" ? "Bahnhof anklicken oder hineinzoomen" : `km ${(view.cam.x / 1000).toFixed(1).replace(".", ",")}`;
  $("hint").textContent = view.startSig ? `Start: ${sim.g.signals[view.startSig - 1].name} – jetzt Ziel anklicken (grüner Kreis frei, gelber Kreis wird vorgemerkt) · Rechtsklick/Esc bricht ab` : "Hauptsignal anklicken, dann Ziel anklicken · Mausrad: stufenlos zoomen · ziehen: verschieben";
}

let ovS0 = -1700, ovS1 = 71000;
function drawOverview() {
  const cv = $<HTMLCanvasElement>("ov");
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(r.width * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
  const c = cv.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const light = document.documentElement.dataset.theme === "light";
  c.fillStyle = light ? "#ffffffee" : "#11151bee"; c.fillRect(0, 0, r.width, r.height);
  c.fillStyle = light ? "#5b6474" : "#8a93a3"; c.font = "500 11.5px Inter, sans-serif"; c.textAlign = "left";
  c.fillText("Übersicht", 14, 22);
  const x0 = 90, x1 = r.width - 20;
  const X = (s: number) => x0 + ((s - ovS0) / (ovS1 - ovS0)) * (x1 - x0);
  const row = (y: number) => (y < 2 ? 8 : y < 9.5 ? 18 : 28) + (y % 1 === 0.5 ? 0 : 0);
  const g = sim.g;
  for (const e of g.edges) {
    const A = g.nodes[e.a], B = g.nodes[e.b];
    if (e.name) continue;
    const yy = row(A.y) + ((A.y + B.y) / 2 > (A.y < 2 ? 0.5 : A.y < 9.5 ? 4.5 : 10.5) ? 3 : 0);
    c.fillStyle = e.occ ? "#ef4444" : e.closed ? "#ff7a1a" : e.lock ? "#22c55e" : light ? "#c9d0db" : "#2c3340";
    c.fillRect(X(A.s ?? 0), yy, Math.max(1, X(B.s ?? 0) - X(A.s ?? 0)), 2.5);
  }
  for (const t of sim.trains) {
    if (t.mode === "stabled") continue;
    const y = row(g.nodes[g.edges[t.occ[0]].a].y);
    c.fillStyle = CAT_COLOR[t.cat]; c.fillRect(X(sim.headS(t)) - 1.5, y - 2, 3, 9);
  }
  c.font = "10px Inter, sans-serif"; c.textAlign = "center";
  let lastR = -Infinity;
  for (const [code, st] of Object.entries(g.stations).sort((a, b) => (a[1].s ?? 0) - (b[1].s ?? 0))) {
    if (!["PW", "TR", "SB", "HN", "BL", "EI", "HE", "SL", "AU", "WI", "BZ"].includes(code)) continue;
    const name = st.name.replace(/ \(.*\)/, ""), w = c.measureText(name).width, x = X(st.s ?? 0);
    if (x - w / 2 < lastR + 8) continue;
    lastR = x + w / 2;
    c.fillStyle = light ? "#5b6474" : "#6b7584"; c.fillText(name, x, 47);
  }
  if (mode === "view") {
    const a = X(view.wx(0)), b = X(view.wx(view.W));
    c.strokeStyle = "#f5a524"; c.lineWidth = 1.5; c.strokeRect(a, 3, Math.max(4, b - a), 34);
  }
}

// ---------------------------------------------------------------- Panels
function panels(force = false) {
  topbar();
  if (page === "strecke") {
    renderQueue();
    renderFeed();
    renderInsp(view.sel, force);
  } else if (page === "fahrplan") { if (force || !document.activeElement?.closest("#fpBody")) renderFahrplan(); }
  else if (page === "bild") renderBild();
  else if (page === "bilanz") renderBilanz();
  else if (page === "log") renderLog();
  broadcast();
}

interface QItem { key: string; col: string; title: string; sub: string; right: string; act: string; prio: number }

function queueItems(): QItem[] {
  const out: QItem[] = [];
  for (const t of sim.trains) {
    if (t.mode === "stabled") continue;
    const dl = Math.round(sim.liveDelay(t) / 60);
    const right = dl > 0 ? `+${dl}` : "";
    if (t.mode === "end") { out.push({ key: `e${t.id}`, col: "#a78bfa", title: `${t.no} endet`, sub: `${sim.where(t)} · wartet auf Abstellen`, right, act: `focus|${t.id}`, prio: 2 }); continue; }
    if (t.mode === "shuntWait") { out.push({ key: `p${t.id}`, col: "#a78bfa", title: `${t.no} Bereitstellung`, sub: `ab ${hm(t.stops[0].dep)} nach ${t.trip.to}`, right, act: `focus|${t.id}`, prio: 3 }); continue; }
    const a = sim.authOf(t);
    if (a.why === "sig" && a.sig) {
      const s = sim.g.signals[a.sig - 1];
      if (s.kind === "block" && !sim.sigFault.has(s.id)) continue;
      if (s.route || sim.queue.some((q) => q.def.start === s.id)) continue;
      const waiting = t.v === 0 && t.waitSince ? Math.floor((sim.time - t.waitSince) / 60) : -1;
      if (t.mode === "ready") out.push({ key: `r${t.id}`, col: "#f5a524", title: `${t.no} abfahrbereit`, sub: `${sim.where(t)} · braucht Fahrt am ${s.name}`, right, act: `sig|${s.id}`, prio: 0 });
      else if (waiting >= 0) out.push({ key: `w${t.id}`, col: "#ef4444", title: `${t.no} vor ${s.name}`, sub: `wartet seit ${waiting} min · nach ${t.trip.to}`, right, act: `sig|${s.id}`, prio: 0 });
      else if (a.d < 2500) out.push({ key: `n${t.id}`, col: "#3b82f6", title: `${t.no} nähert sich ${s.name}`, sub: `noch ${Math.round(a.d)} m · nach ${t.trip.to}`, right, act: `sig|${s.id}`, prio: 1 });
      else if (t.mode === "dwell" && t.readyAt - sim.time < 120) out.push({ key: `d${t.id}`, col: "#64748b", title: `${t.no} fährt gleich ab`, sub: `${sim.where(t)} · ${s.name}`, right, act: `sig|${s.id}`, prio: 2 });
    } else if (t.mode === "dwell" && t.readyAt - sim.time < 90 && !t.exiting) {
      const a2 = sim.auth({ ...t, mode: "ready" } as Train);
      if (a2.why === "sig" && a2.sig && sim.g.signals[a2.sig - 1].kind === "main" && !sim.g.signals[a2.sig - 1].route && !sim.queue.some((q) => q.def.start === a2.sig))
        out.push({ key: `d${t.id}`, col: "#64748b", title: `${t.no} fährt gleich ab`, sub: `${sim.where(t)} · Ausfahrt ${sim.g.signals[a2.sig - 1].name}`, right, act: `sig|${a2.sig}`, prio: 2 });
    }
  }
  // Konfliktwarnung: zwei Züge wollen bald auf dasselbe Bahnsteiggleis
  const want = new Map<string, Train[]>();
  for (const t of sim.trains) {
    const s = t.stops[t.si];
    if (!s || t.mode !== "run" || !s.track) continue;
    const eta = sim.time + (sim.liveDelay(t) + s.arr - sim.time);
    if (eta - sim.time > 600) continue;
    const k = `${s.st}|${s.track}`;
    want.set(k, [...(want.get(k) ?? []), t]);
  }
  for (const [k, ts] of want) {
    const [st, tr] = k.split("|");
    const occ = sim.trains.find((t) => (t.mode === "dwell" || t.mode === "ready" || t.mode === "turn" || t.mode === "end") && sim.g.edges[t.occ[0]].platform?.st === st && sim.g.edges[t.occ[0]].platform?.track === tr);
    if (ts.length > 1 || occ) {
      const names = [...ts.map((t) => t.no), ...(occ ? [`${occ.no} (steht dort)`] : [])];
      if (names.length > 1) out.push({ key: `k${k}`, col: "#f97316", title: `Konflikt ${sim.stName(st)} Gl. ${tr}`, sub: names.join(", "), right: "", act: `station|${st}`, prio: 1 });
    }
  }
  return out.sort((a, b) => a.prio - b.prio);
}

function renderQueue() {
  const items = queueItems();
  const wait = items.filter((i) => i.prio === 0).length;
  $("qN").textContent = String(items.length);
  $("railWait").textContent = String(wait);
  $("railWait").classList.toggle("hidden", wait === 0);
  $("stN").textContent = sim.faults.length ? String(sim.faults.length) : "";
  let html = "";
  if (qTab === "wait") {
    html = items.length ? items.map((i) => `<div class="qi" data-act="${i.act}"><div class="sv" style="background:${i.col}"></div><div><div class="t">${esc(i.title)}</div><div class="m">${esc(i.sub)}</div></div><div class="r">${i.right ? `<span class="dl ${Number(i.right) >= 5 ? "bad" : ""}">${i.right}</span>` : ""}</div></div>`).join("") : `<div class="empty">Kein Zug wartet. Alles im Fluss.</div>`;
  } else if (qTab === "zm") {
    const up = sim.upcoming(25);
    const blocks = [...sim.portalBlock.entries()].filter(([, b]) => b.until > sim.time);
    html = blocks.map(([c, b]) => `<div class="qi"><div class="sv" style="background:#ef4444"></div><div><div class="t">${esc(sim.g.portals[c].label)} nimmt nicht an</div><div class="m">bis ${hm(b.until)} · ${esc(b.why)}</div></div><div class="r"></div></div>`).join("");
    html += up.length ? up.map((u) => {
      const d = Math.round(u.trip.initialDelay / 60);
      return `<div class="qi"><div class="sv" style="background:${CAT_COLOR[u.trip.cat]}"></div><div><div class="t"><span class="tn" style="background:${CAT_COLOR[u.trip.cat]}">${esc(u.trip.no)}</span> ${u.trip.entryPortal ? "von " + esc(u.from) : "beginnt in " + esc(u.from)}</div><div class="m">nach ${esc(u.trip.to)}${u.trip.stops[0] ? ` · ${sim.stName(u.trip.stops[0].st)} plan ${hm(u.trip.stops[0].arr)}` : ""}</div></div><div class="r"><span class="eta">${hm(u.at)}</span>${d > 0 ? `<span class="dl">+${d}</span>` : ""}</div></div>`;
    }).join("") : `<div class="empty">In den nächsten 25 Minuten kommt kein Zug von außen.</div>`;
  } else {
    html = sim.faults.length ? sim.faults.map((f) => {
      const a = f.edges?.length ? `edge|${f.edges[0]}` : f.sig ? `sig|${f.sig}` : f.node !== undefined ? `edge|${sim.g.nodes[f.node].east[0] ?? sim.g.nodes[f.node].west[0]}` : f.train ? `focus|${f.train}` : "";
      return `<div class="qi" ${a ? `data-act="${a}"` : ""}><div class="sv" style="background:#ef4444"></div><div><div class="t">${esc(FAULT_NAMES[f.kind])}</div><div class="m wrapw">${esc(f.text)}</div></div><div class="r"><span class="eta">bis ${hm(f.until)}</span></div></div>`;
    }).join("") : `<div class="empty">Keine Störungen.</div>`;
  }
  const q = $("queue");
  patch(q, html);
}

function renderFeed(force = false) {
  const list = sim.msgs.slice(-80).reverse();
  $("fN").textContent = String(sim.msgs.filter((m) => m.acts?.length && !m.done).length);
  const top = list[0]?.id ?? 0;
  if (!force && top === seenMsg) return;
  seenMsg = top;
  const av = (m: Msg) => m.who === "tf" ? `<span class="av" style="background:#ca8a04">Tf</span>` : m.who === "fdl" ? `<span class="av" style="background:#0f766e">Fdl</span>` : m.who === "zza" ? `<span class="av" style="background:#1d4ed8">ZZA</span>` : m.who === "me" ? `<span class="av" style="background:#15803d">Ich</span>` : `<span class="av" style="background:#b91c1c">!</span>`;
  patch($("feed"), list.map((m) => `<div class="msg ${m.who} ${m.done ? "done" : ""}"><div class="mh">${av(m)}<b ${m.train ? `data-act="focus|${m.train}" style="cursor:pointer"` : ""}>${esc(m.from)}</b><span class="tm">${hm(m.t)}</span></div><p>${esc(m.text)}</p>${m.acts && !m.done ? `<div class="row">${m.acts.map((a) => { const [k, x, y] = a.k.split(":"); return `<button class="btn sm ${a.pri ? "pri" : ""}" data-act="msg|${k}|${x}" ${y !== undefined ? `data-z="${esc(y)}"` : ""} data-m="${m.id}">${esc(a.label)}</button>`; }).join("")}</div>` : ""}</div>`).join(""));
}

// ---------------------------------------------------------------- Inspektor
function renderInsp(s: Sel, force = false) {
  if (page !== "strecke") return;
  const wrap = $("insp");
  if (!force && wrap.contains(document.activeElement) && document.activeElement !== document.body) return;
  let html = "";
  if (!s) html = inspNone();
  else if (s.k === "train") html = inspTrain(s.id);
  else if (s.k === "signal") html = inspSignal(s.id);
  else if (s.k === "switch") html = inspSwitch(s.id);
  else if (s.k === "edge") html = inspEdge(s.id);
  else if (s.k === "station") html = inspStation(s.id);
  const key = JSON.stringify(s) + html;
  if (key === inspKey && !force) return;
  inspKey = key;
  if (html !== lastInsp) { patch(wrap, html); lastInsp = html; }
  if (s?.k === "station") drawCam(s.id);
  if (s?.k === "train") drawTrainStrip(s.id);
}

function inspNone() {
  const waiting = queueItems().filter((i) => i.prio === 0);
  return `<div class="ch" style="padding-left:0">So geht's</div>
  <div class="legend">
    <i style="background:#2fd27a"></i><span>Fahrstraße eingestellt</span>
    <i style="background:#ef4444"></i><span>Gleis besetzt</span>
    <i style="background:#ffc93c"></i><span>Weichen laufen um / vorgemerkt</span>
    <i style="background:#ff7a1a"></i><span>Gleis gesperrt</span>
  </div>
  <ol class="muted" style="padding-left:18px;margin:12px 0">
    <li>Hauptsignal (rot-weißes Mastschild) anklicken.</li>
    <li>Ziel anklicken: grüner Kreis = frei, gelber Kreis = besetzt, wird vorgemerkt.</li>
    <li>Blocksignale (gelb-weißes Schild) stellen sich selbst.</li>
    <li>Links stehen die Züge, die auf dich warten. Anklicken springt hin.</li>
  </ol>
  ${waiting.length ? `<div class="radio">${waiting.length} Zug/Züge warten gerade auf eine Fahrstraße.</div>` : ""}`;
}

function stopRow(t: Train, s: StopState, i: number) {
  const cur = i === t.si && (t.mode === "dwell" || t.mode === "ready");
  const done = s.aDep !== undefined || s.skipped;
  const eta = s.aArr !== undefined ? hm(s.aArr) : done ? "" : hm(Math.max(sim.time, s.arr + sim.liveDelay(t)));
  const tracks = [...new Set(sim.g.edges.filter((e) => e.platform?.st === s.st).map((e) => e.platform!.track))];
  const trk = done ? (s.usedTrack ?? s.track ?? "–") : `<select class="lsel" data-chg="track|${t.id}|${s.st}">${tracks.map((x) => `<option ${x === s.track ? "selected" : ""}>${x}</option>`).join("")}</select>`;
  return `<tr class="${cur ? "sel" : ""}"><td>${esc(sim.stName(s.st))}${s.skipped ? ' <span class="tag red">ausgelassen</span>' : ""}</td><td class="mono">${hm(s.arr)}</td><td class="mono">${eta}</td><td class="mono">${hm(s.dep)}</td><td class="mono">${s.aDep !== undefined ? hm(s.aDep) : ""}</td><td>${trk}</td></tr>`;
}

function inspTrain(id: number) {
  const t = sim.trains.find((x) => x.id === id);
  if (!t) return `<div class="empty">Zug hat den Bereich verlassen.</div>`;
  const col = CAT_COLOR[t.cat];
  const d = Math.round(sim.liveDelay(t) / 60);
  const mtxt = { run: t.v > 0 ? `fährt ${Math.round(t.v * 3.6)} km/h` : t.why || "steht", dwell: "hält am Bahnsteig", ready: "abfahrbereit", turn: "Tf wechselt den Führerstand", end: "endet, wartet aufs Abstellen", stabled: "abgestellt", shuntWait: "wartet auf Bereitstellung" }[t.mode];
  let extra = "";
  if (t.mode === "end") {
    const tg = sim.stableTargets(t);
    extra = tg.length ? `<div class="sect">Abstellen</div><div class="row">${tg.map((x) => `<button class="btn" data-act="msg|stable|${t.id}" data-z="${esc(x.name)}">${esc(x.name)}</button>`).join("")}</div>` : `<div class="radio">Kein Abstellgleis erreichbar, der Zug fährt gleich selbst in die Abstellung.</div>`;
  }
  if (t.mode === "shuntWait") {
    const tg = [...new Set(sim.provideTargets(t).map((x) => x.track))];
    extra = `<div class="sect">Bereitstellung an den Bahnsteig</div><div class="row">${tg.map((x) => `<button class="btn" data-act="msg|provide|${t.id}" data-z="${esc(x)}">Gleis ${esc(x)}</button>`).join("")}</div>`;
  }
  const a = sim.authOf(t);
  const sig = a.why === "sig" && a.sig ? sim.g.signals[a.sig - 1] : undefined;
  return `<div class="ih"><div><h2><span class="tn" style="background:${col}">${esc(t.no)}</span> ${esc(t.trip.from)} → ${esc(t.trip.to)}</h2>
    <div class="sub">${esc(sim.where(t))} · ${esc(mtxt)}${d > 0 ? ` · <span class="dl ${d >= 5 ? "bad" : ""}">+${d} min</span>` : " · pünktlich"}</div></div></div>
    <div class="strip"><canvas id="trStrip"></canvas></div>
    <div class="big2">
      ${sig && sig.kind === "main" && !sig.route ? `<button class="btn pri" data-act="sig|${sig.id}">Signal ${esc(sig.name)} wählen</button>` : ""}
      <button class="btn ${view.follow === t.id ? "on" : ""}" data-act="follow|${t.id}">${view.follow === t.id ? "Verfolgen aus" : "Zug verfolgen"}</button>
      <button class="btn" data-act="focus|${t.id}">Hinzoomen</button>
    </div>
    ${extra}
    ${t.stops.length ? `<div class="sect">Fahrplan · Plan / Soll / Ist</div><table class="t"><tr><th>Halt</th><th>an Plan</th><th>an Soll/Ist</th><th>ab Plan</th><th>ab Ist</th><th>Gleis</th></tr>${t.stops.map((s, i) => stopRow(t, s, i)).join("")}</table>` : `<div class="sect">Güterzug ohne Halt · ${t.trip.mass ?? ""} t · ${t.len} m</div>`}
    <div class="muted" style="margin-top:8px">${t.trip.entryPortal ? `kommt von ${esc(sim.g.portals[t.trip.entryPortal].label)}` : "beginnt im Bereich"} · ${t.trip.exitPortal ? `fährt nach ${esc(sim.g.portals[t.trip.exitPortal].label)}` : t.trip.turnInto ? `wendet als ${esc(t.trip.turnInto.no)}` : "endet im Bereich"} · ${t.len} m · max. ${t.trip.vmax} km/h</div>`;
}

function inspSignal(sid: number) {
  const s = sim.g.signals[sid - 1];
  const a = sim.aspect(sid);
  const txt = { hp0: "Halt", ks1: "Fahrt", ks2: "Fahrt, Halt erwarten", zs1: "Ersatzsignal Zs1", fahrt: "Fahrt" }[a.main];
  const r = s.route ? sim.routes.get(s.route) : undefined;
  const q = sim.queue.find((x) => x.def.start === sid);
  const defs = sim.bySig.get(sid) ?? [];
  let body = "";
  if (s.kind === "block") body = `<p class="muted">Selbstblocksignal: stellt sich auf Fahrt, sobald ein Zug kommt und der Abschnitt dahinter frei ist.</p>`;
  else if (r) {
    body = `<div class="radio">Fahrstraße nach ${esc(targetName(r.def.endSig ?? r.def.endPortal ?? "B"))} ${r.state === "setting" ? "wird eingestellt (Weichen laufen)" : "ist eingestellt"}.</div>
      <div class="big2"><button class="btn red" data-act="cancel|${sid}">Fahrstraße auflösen</button>${sim.sigFault.has(sid) && !r.zs1 ? `<button class="btn pri" data-act="zs1|${sid}">Ersatzsignal (Zs1) geben</button>` : ""}</div>`;
  } else {
    const rec = recDef(sid);
    const list = [...defs].sort((x, y) => Number(y.id === rec) - Number(x.id === rec));
    body = `<div class="sect">Ziele</div><div class="tg">${list.map((d) => {
      const why = sim.routeCheck(d);
      return `<button class="btn ${why ? "blocked" : ""} ${d.id === rec ? "rec" : ""}" data-act="${why ? "queue" : "route"}|${d.id}" title="${esc(why ?? "frei")}">${esc(targetName(d.endSig ?? d.endPortal ?? "B"))}${d.diverging ? " ↗" : ""}${d.id === rec ? " · Fahrplan" : ""}<small>${why ? "vormerken" : "frei"}</small></button>`;
    }).join("")}</div>`;
    if (q) body += `<div class="radio">Vorgemerkt: nach ${esc(targetName(q.def.endSig ?? q.def.endPortal ?? "B"))} (seit ${hm(q.at)}). <button class="btn sm" data-act="unqueue|${sid}">Vormerkung löschen</button></div>`;
    if (sim.sigFault.has(sid)) body += `<div class="radio">Signal gestört: Fahrstraße stellen, dann Ersatzsignal geben.</div>`;
  }
  const waiting = sim.trains.filter((t) => t.waitSig === sid);
  return `<div class="ih"><div><h2>${s.kind === "block" ? "Blocksignal" : "Hauptsignal"} ${esc(s.name)}</h2><div class="sub">zeigt ${txt}${a.zs3 ? ` · Zs3 ${a.zs3 * 10} km/h` : ""}${a.zs3v ? ` · Zs3v ${a.zs3v * 10}` : ""} · Richtung ${s.dir > 0 ? "Betzdorf" : "Köln"}${sim.sigFault.has(sid) ? ' · <span class="bad">gestört</span>' : ""}</div></div></div>
    ${waiting.length ? `<div class="radio">Davor wartet ${waiting.map((t) => `<span class="tn" style="background:${CAT_COLOR[t.cat]}">${esc(t.no)}</span>`).join(" ")}</div>` : ""}
    ${body}`;
}

function inspSwitch(n: number) {
  const node = sim.g.nodes[n];
  const busy = sim.nodeSpan.has(n) || [...node.east, ...node.west].some((e) => sim.g.edges[e].lock);
  return `<div class="ih"><div><h2>Weiche ${esc(node.swName ?? "")}</h2><div class="sub">liegt ${node.swPos ? "abzweigend" : "gerade"}${sim.swFault.has(n) ? ' · <span class="bad">gestört</span>' : ""}${busy ? " · verschlossen (Fahrstraße oder Zug)" : ""}</div></div></div>
    <div class="big2"><button class="btn ${busy || sim.swFault.has(n) ? "dis" : "pri"}" data-act="sw|${n}">Umstellen</button></div>
    <p class="muted">Weichen stellt das Stellwerk beim Einstellen der Fahrstraße selbst um. Einzeln umstellen geht nur, wenn sie frei ist.</p>`;
}

function inspEdge(eid: number) {
  const e = sim.g.edges[eid];
  const t = sim.trains.find((x) => x.occ.includes(eid));
  const fault = sim.faults.find((f) => f.edges?.includes(eid));
  return `<div class="ih"><div><h2>${esc(edgeName(eid))}</h2><div class="sub">${e.len} m · ${e.vmax} km/h${e.lock ? " · in Fahrstraße" : ""}${t ? ` · besetzt von ${esc(t.no)}` : ""}</div></div></div>
    ${fault ? `<div class="radio">${esc(fault.text)}</div>` : ""}
    <div class="big2">
      <button class="btn ${e.closed ? "green" : "red"} ${fault && e.closed ? "dis" : ""}" data-act="close|${eid}">${e.closed ? "Sperrung aufheben" : "Gleis sperren"}</button>
      <span class="row"><span class="muted">Langsamfahrstelle</span><select class="lsel" data-chg="la|${eid}">${[0, 20, 40, 60, 80].map((v) => `<option value="${v}" ${(e.slow ?? 0) === v ? "selected" : ""}>${v ? v + " km/h" : "keine"}</option>`).join("")}</select></span>
    </div>`;
}

function zzaRows(st: string, n = 6) {
  const rows: { t: number; no: string; to: string; tr: string; dl: number }[] = [];
  for (const t of sim.trains) {
    const i = t.stops.findIndex((s, k) => s.st === st && k >= t.si && s.aDep === undefined);
    if (i < 0 || i === t.stops.length - 1 && !t.trip.exitPortal && !t.trip.turnInto) continue;
    const s = t.stops[i];
    rows.push({ t: s.dep, no: t.no, to: t.trip.to, tr: s.track ?? "", dl: Math.round(sim.liveDelay(t) / 60) });
  }
  for (const p of sim.pending) {
    const s = p.stops.find((x) => x.st === st);
    if (!s || s.dep > sim.time + 3600) continue;
    rows.push({ t: s.dep, no: p.no, to: p.to, tr: sim.planned(p, st) ?? "", dl: Math.round(p.initialDelay / 60) });
  }
  return rows.sort((a, b) => a.t - b.t).slice(0, n);
}

function inspStation(code: string) {
  const st = sim.g.stations[code];
  const rows = zzaRows(code, 8);
  const tracks = [...new Set(sim.g.edges.filter((e) => e.platform?.st === code).map((e) => e.platform!.track))];
  return `<div class="ih"><div><h2>${esc(st.name)}</h2><div class="sub">Gleise ${tracks.join(", ")} · km ${((st.s ?? 0) / 1000).toFixed(1).replace(".", ",")}</div></div></div>
    <div class="grid2" style="margin-top:10px">
      <div><div class="sect">Abfahrt (Zugzielanzeiger)</div><div class="zza">${rows.length ? rows.map((r) => `<div class="r"><b>${hm(r.t)}</b><span>${esc(r.no)} ${esc(r.to)}</span><span style="color:${r.dl > 0 ? "#fbbf24" : "#8fe3a7"}">${r.dl > 0 ? `ca. +${r.dl}` : "pünktlich"}</span><span>Gl ${esc(r.tr)}</span></div>`).join("") : "keine Abfahrten in der nächsten Stunde"}</div></div>
      <div><div class="sect">Bahnsteigkamera</div><canvas class="cam" id="camcv"></canvas></div>
    </div>`;
}

// Bahnsteigkamera: Ausschnitt der Draufsicht mit Reisenden auf dem Bahnsteig
function drawCam(code: string) {
  const cv = document.getElementById("camcv") as HTMLCanvasElement | null;
  if (!cv) return;
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  const plats = view.scenery.plats.filter((p) => p.st === code);
  if (!plats.length) return;
  const p = plats[0];
  const cx = (p.x1 + p.x2) / 2, cy = (p.y1 + p.y2) / 2;
  const save = { ...view.cam }, saveCv = view.cv, saveCtx = view.ctx, W = view.W, H = view.H, top = view.top, dprS = view.dpr, hits = (view as any).hits;
  view.cv = cv; view.ctx = cv.getContext("2d")!; view.W = r.width; view.H = r.height; view.top = 0; view.dpr = dpr;
  view.cam = { x: cx, y: cy, z: 2.2 };
  view.draw();
  // Reisende
  const c = view.ctx;
  const now = sim.time;
  const n = Math.round(10 + 14 * Math.abs(Math.sin(now / 900)));
  let s = code.charCodeAt(0) * 7 + code.charCodeAt(1);
  const R = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) {
    const x = view.sx(p.x1 + 10 + R() * (p.x2 - p.x1 - 20)), y = view.sy(p.y1 + 1.5 + R() * (p.y2 - p.y1 - 3));
    c.fillStyle = ["#e6e9ef", "#f5a524", "#60a5fa", "#ef4444", "#a78bfa"][Math.floor(R() * 5)];
    c.beginPath(); c.arc(x, y, 2.2, 0, 7); c.fill();
  }
  c.fillStyle = "rgba(0,0,0,0.5)"; c.fillRect(6, 6, 120, 18);
  c.fillStyle = "#fff"; c.font = "600 11px JetBrains Mono, monospace"; c.textAlign = "left"; c.fillText(`CAM ${code} · Gl. ${p.label}`, 10, 19);
  view.cv = saveCv; view.ctx = saveCtx; view.W = W; view.H = H; view.top = top; view.dpr = dprS; view.cam = save; (view as any).hits = hits;
}

// Zuglauf-Karte: ganze Strecke mit den Halten des Zuges und seiner Position
function drawTrainStrip(id: number) {
  const cv = document.getElementById("trStrip") as HTMLCanvasElement | null;
  const t = sim.trains.find((x) => x.id === id);
  if (!cv || !t) return;
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  const c = cv.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const X = (s: number) => 10 + ((s - ovS0) / (ovS1 - ovS0)) * (r.width - 20);
  c.fillStyle = "#2c3340"; c.fillRect(10, 15, r.width - 20, 3);
  c.font = "10px Inter, sans-serif"; c.textAlign = "center";
  for (const s of t.stops) {
    const x = X(sim.g.stations[s.st].s ?? 0);
    c.fillStyle = s.aDep !== undefined ? "#22c55e" : "#c9d0db";
    c.beginPath(); c.arc(x, 16.5, 4, 0, 7); c.fill();
  }
  const first = t.stops[0], lastS = t.stops[t.stops.length - 1];
  if (first) { c.fillStyle = "#8a93a3"; c.fillText(sim.stName(first.st), X(sim.g.stations[first.st].s ?? 0), 32); }
  if (lastS && lastS !== first) { c.fillStyle = "#8a93a3"; c.fillText(sim.stName(lastS.st), X(sim.g.stations[lastS.st].s ?? 0), 32); }
  const hx = X(sim.headS(t));
  c.fillStyle = CAT_COLOR[t.cat]; c.beginPath(); c.moveTo(hx, 9); c.lineTo(hx + 6 * t.dir, 16.5); c.lineTo(hx, 24); c.fill();
}

// ---------------------------------------------------------------- weitere Seiten
function renderFahrplan() {
  const body = $("fpBody");
  if (fpTab === "trains") {
    const ts = sim.trains.filter((t) => t.mode !== "stabled").sort((a, b) => (a.stops[a.si]?.arr ?? 0) - (b.stops[b.si]?.arr ?? 0));
    patch(body, `<div class="grid"><div class="card"><table class="t"><tr><th>Zug</th><th>Von → Nach</th><th>Position</th><th>nächster Halt</th><th class="mono">Plan</th><th class="mono">Soll</th><th>Gleis</th><th>Versp.</th></tr>
      ${ts.map((t) => {
        const s = t.stops[t.mode === "ready" ? t.si + 1 : t.si] ?? t.stops[t.si];
        const d = Math.round(sim.liveDelay(t) / 60);
        const tracks = s ? [...new Set(sim.g.edges.filter((e) => e.platform?.st === s.st).map((e) => e.platform!.track))] : [];
        return `<tr><td><span class="tn" style="background:${CAT_COLOR[t.cat]};cursor:pointer" data-act="focus|${t.id}">${esc(t.no)}</span></td><td>${esc(t.trip.from)} → ${esc(t.trip.to)}</td><td>${esc(sim.where(t))}</td><td>${s ? esc(sim.stName(s.st)) : t.trip.exitPortal ? "Ausfahrt " + esc(sim.g.portals[t.trip.exitPortal].label) : "–"}</td><td class="mono">${s ? hm(s.arr) : ""}</td><td class="mono">${s ? hm(s.arr + Math.max(0, sim.liveDelay(t))) : ""}</td><td>${s && s.aArr === undefined ? `<select class="lsel" data-chg="track|${t.id}|${s.st}">${tracks.map((x) => `<option ${x === s.track ? "selected" : ""}>${x}</option>`).join("")}</select>` : s?.usedTrack ?? ""}</td><td><span class="dl ${d >= 5 ? "bad" : ""}">${d > 0 ? "+" + d : ""}</span></td></tr>`;
      }).join("")}</table></div>
      <div class="card"><h3>Demnächst (nächste Stunde)</h3><table class="t"><tr><th>Zug</th><th>Von → Nach</th><th>Einbruch</th><th>erster Halt</th><th>Anfangsverspätung</th></tr>
      ${sim.upcoming(60).map((u) => `<tr><td><span class="tn" style="background:${CAT_COLOR[u.trip.cat]}">${esc(u.trip.no)}</span></td><td>${esc(u.trip.from)} → ${esc(u.trip.to)}</td><td class="mono">${hm(u.at)} ${esc(u.from)}</td><td>${u.trip.stops[0] ? `${esc(sim.stName(u.trip.stops[0].st))} ${hm(u.trip.stops[0].arr)} Gl ${esc(sim.planned(u.trip, u.trip.stops[0].st) ?? "")}` : "–"}</td><td>${u.trip.initialDelay >= 60 ? `+${Math.round(u.trip.initialDelay / 60)} min${u.trip.delayCause ? " (" + esc(u.trip.delayCause) + ")" : ""}` : "–"}</td></tr>`).join("")}</table></div></div>`);
  } else {
    const codes = Object.entries(sim.g.stations).filter(([c]) => sim.g.edges.some((e) => e.platform?.st === c)).sort((a, b) => (a[1].s ?? 0) - (b[1].s ?? 0));
    patch(body, `<div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(360px,1fr))">${codes.map(([c, st]) => {
      const rows = zzaRows(c, 30).filter((r) => r.t < sim.time + 1800);
      return `<div class="card"><h3 style="cursor:pointer" data-act="station|${c}">${esc(st.name)}</h3><div class="sub">nächste 30 Minuten</div>${rows.length ? `<table class="t">${rows.map((r) => `<tr><td class="mono">${hm(r.t)}</td><td>${esc(r.no)}</td><td>${esc(r.to)}</td><td>Gl ${esc(r.tr)}</td><td><span class="dl">${r.dl > 0 ? "+" + r.dl : ""}</span></td></tr>`).join("")}</table>` : `<div class="empty">kein Zug</div>`}</div>`;
    }).join("")}</div>`);
  }
}

function bildData(): BildData {
  const stations = Object.entries(sim.g.stations).map(([code, s]) => ({ name: s.name, s: s.s ?? 0, code })).sort((a, b) => a.s - b.s);
  const plan: BildData["plan"] = [];
  const st = (c: string) => sim.g.stations[c]?.s ?? 0;
  const addPlan = (trip: { no: string; cat: string; stops: { st: string; arr: number; dep: number }[] }) => {
    if (trip.stops.length < 1) return;
    const pts: [number, number][] = [];
    for (const s of trip.stops) { pts.push([s.arr, st(s.st)]); if (s.dep !== s.arr) pts.push([s.dep, st(s.st)]); }
    plan.push({ no: trip.no, cat: trip.cat, pts });
  };
  for (const t of sim.trains) addPlan({ no: t.no, cat: t.cat, stops: t.stops });
  for (const p of sim.pending) { if (sim.firstTime(p) > sim.time + 5400) break; addPlan(p); }
  const live = new Map(sim.trains.filter((t) => t.mode !== "stabled").map((t) => [t.trip.key, t]));
  const ist = [...history.entries()].map(([k, h]) => {
    const t = live.get(k);
    return { no: h.no, cat: h.cat, pts: t ? [...h.pts, [sim.time, sim.headS(t)] as [number, number]] : h.pts };
  });
  return { now: sim.time, stations, plan, ist, light: document.documentElement.dataset.theme === "light" };
}

function renderBild() { drawBild($<HTMLCanvasElement>("bildcv"), bildData()); }

function renderBilanz() {
  const s = sim.score;
  const kv = (k: string, v: string) => `<div class="kv"><span>${k}</span><b>${v}</b></div>`;
  patch($("bilBody"), `<div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(300px,1fr))">
    <div class="card"><h3>Heute</h3><div class="big">${s.points} Punkte</div>
      ${kv("Pünktliche Halte (unter 3 min)", `${s.punctual} von ${s.deps} (${sim.punctuality()} %)`)}
      ${kv("Züge durch den Bereich", String(s.done))}
      ${kv("Im Bereich verursachte Verspätung", `${s.delayMin} min`)}
      ${kv("Wartezeit vor roten Hauptsignalen", `${s.waitMin} min`)}
      ${kv("Ausgelassene Halte", String(s.missed))}
      ${kv("Gleisänderungen", String(s.trackChanges))}</div>
    <div class="card"><h3>So gibt es Punkte</h3>
      ${kv("Halt pünktlich bedient", "+3")}${kv("Zug verlässt den Bereich", "+5")}${kv("je 2 Minuten selbst verursachte Verspätung", "−1")}${kv("je Minute vor rotem Hauptsignal", "−1")}${kv("Gleisänderung ohne Ansage", "−3")}${kv("Halt ausgelassen", "−15")}</div>
    <div class="card"><h3>Tagesbilanzen</h3>${sim.days.length ? `<div class="bars" style="margin:10px 0 24px">${sim.days.map((d) => `<div style="height:${Math.max(4, Math.min(100, d.score.points / 20))}%"><span>Tag ${d.day + 1}</span></div>`).join("")}</div>${sim.days.map((d) => kv(`Tag ${d.day + 1}`, `${d.score.points} P · ${d.score.deps ? Math.round((d.score.punctual / d.score.deps) * 100) : 100} % pünktlich`)).join("")}` : `<div class="empty">Die erste Tagesbilanz gibt es um Mitternacht.</div>`}</div>
  </div>`);
}

function renderLog() {
  patch($("logBody"), sim.msgs.slice().reverse().map((m) => `<div class="${m.who === "sys" ? "bad" : m.who === "me" ? "good" : ""}"><span>${hm(m.t)}</span><b>${esc(m.from)}:</b> ${esc(m.text)}</div>`).join(""));
}

function showHelp() {
  $("helpBox").innerHTML = `<h2>Hilfe</h2>
  <div class="cols">
    <div>
      <h4>Fahrstraßen</h4>
      <p>Hauptsignal anklicken (rot-weißes Mastschild), dann das Ziel: ein anderes Signal oder eine Ausfahrt. Grüne Kreise sind frei, gelbe Kreise sind gerade belegt; dorthin wird die Fahrstraße vorgemerkt und gestellt, sobald alles frei ist.</p>
      <p>Die Fahrstraße löst sich hinter dem Zug abschnittsweise selbst auf. Eine Fahrstraße, in die noch kein Zug eingefahren ist, kannst du im Signal-Fenster auflösen.</p>
      <h4>Signale</h4>
      <p><b>Hauptsignal</b>: rot = Halt, grün = Fahrt, gelb = Fahrt, am nächsten Signal Halt erwarten. Weiße Zahl darüber = Geschwindigkeit im Abzweig (Zs3).</p>
      <p><b>Blocksignal</b> (gelb-weißes Schild) auf der freien Strecke stellt sich selbst. <b>Vorsignal</b> (kleiner Schirm, gelbes Namensschild) kündigt das Hauptsignal an.</p>
      <p>Ist ein Signal gestört, stelle die Fahrstraße und gib das Ersatzsignal (Zs1, drei weiße Lichter). Der Zug fährt dann mit 40 km/h.</p>
    </div>
    <div>
      <h4>Bedienen</h4>
      <p>Mausrad: stufenlos zoomen, bis hinaus zur Karte. Ziehen: verschieben. Leertaste: Pause. Esc oder Rechtsklick: Auswahl aufheben.</p>
      <p>Weichen (Punkte am Gleis) lassen sich einzeln umstellen, Gleise anklicken zum Sperren oder für eine Langsamfahrstelle (La).</p>
      <p>Gleisänderung: im Zugfenster oder auf der Fahrplanseite das Gleis wählen. Eine angesagte Gleisänderung kostet keine Punkte.</p>
      <h4>Links: Wartende Züge</h4>
      <p>Hier stehen Züge, die auf dich warten, sich einem roten Signal nähern oder abfahrbereit sind, dazu Konflikte. Anklicken springt zum passenden Signal.</p>
      <h4>Funk</h4>
      <p>Triebfahrzeugführer melden sich mit Fragen. Antworte mit den Knöpfen oder schreibe frei: Zug auswählen und unten funken.</p>
    </div>
  </div>
  <div class="row" style="margin-top:14px"><span class="sp"></span><button class="btn pri" id="helpClose">Verstanden</button></div>`;
  $("helpOv").classList.remove("hidden");
  $("helpClose").onclick = () => $("helpOv").classList.add("hidden");
  $("helpOv").onclick = (e) => { if (e.target === $("helpOv")) $("helpOv").classList.add("hidden"); };
}

// ---------------------------------------------------------------- Zweiter Monitor
function broadcast() {
  if (!bc) return;
  const trains = sim.trains.filter((t) => t.mode !== "stabled").map((t) => ({
    no: t.no, cat: t.cat, from: t.trip.from, to: t.trip.to, where: sim.where(t), delay: Math.round(sim.liveDelay(t) / 60), why: t.why,
    stops: t.stops.map((s) => ({ st: sim.stName(s.st), arr: s.arr, dep: s.dep, aArr: s.aArr, aDep: s.aDep, track: s.track, used: s.usedTrack, skipped: s.skipped })),
  }));
  const up = sim.upcoming(30).map((u) => ({ no: u.trip.no, cat: u.trip.cat, from: u.from, to: u.trip.to, at: u.at, delay: Math.round(u.trip.initialDelay / 60) }));
  bc.postMessage({ now: sim.time, trains, up, bild: bildData(), light: document.documentElement.dataset.theme === "light", msgs: sim.msgs.slice(-30) });
}

boot();
