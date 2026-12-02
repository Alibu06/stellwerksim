import { Dir, GEdge, Graph } from "../sim/graph";
import type { Sim, Train } from "../core/sim";
import type { RouteDef } from "../core/routes";
import { LS, P, edgePoint, edgePoly, nodeXY, trainPointAt } from "./geom";
import { BUCKET, Scenery } from "./scenery";

// Draufsicht: stufenlos zoombar von der ganzen Strecke bis zum einzelnen Gleis.

export type Sel =
  | { k: "train"; id: number }
  | { k: "signal"; id: number }
  | { k: "switch"; id: number }
  | { k: "edge"; id: number }
  | { k: "station"; id: string }
  | null;

interface Hit { k: "signal" | "train" | "switch" | "edge" | "target" | "station"; id: number | string; x: number; y: number; r: number }

const RED = "#ff3b47", GRN = "#2fd27a", YEL = "#ffc93c", WHITE = "#f4f6fa";

export const CAT_COLOR: Record<string, string> = { S: "#4ade80", RE: "#fb923c", RB: "#60a5fa", ICE: "#e6e9ef", G: "#fbbf24" };

export class View {
  ctx: CanvasRenderingContext2D;
  W = 0;
  H = 0;
  dpr = 1;
  cam = { x: 17950, y: 4.5 * LS, z: 1.0 };
  top = 92; // Höhe der Leisten oben (Brotkrumen + Übersicht)
  scenery: Scenery;
  sel: Sel = null;
  startSig = 0; // ausgewähltes Startsignal
  follow = 0;
  hover: Hit | null = null;
  private hits: Hit[] = [];
  private drag: { x: number; y: number; cx: number; cy: number; moved: boolean } | null = null;
  private ballast?: CanvasPattern;
  private grass?: CanvasPattern;
  onSelect?: (s: Sel) => void;
  onRoute?: (start: number, target: number | string) => void;
  onZoomOut?: () => void;
  recFor?: (sid: number) => number | undefined; // empfohlene Fahrstraße laut Fahrplan
  onHover?: (text: string | null, x: number, y: number) => void;
  weatherParts: { x: number; y: number; v: number }[] = [];
  minZ = 0.02;
  maxZ = 7;

  constructor(public cv: HTMLCanvasElement, public sim: Sim) {
    this.ctx = cv.getContext("2d")!;
    this.scenery = new Scenery(sim.g);
    this.makePatterns();
    this.bind();
    for (let i = 0; i < 260; i++) this.weatherParts.push({ x: Math.random(), y: Math.random(), v: 0.6 + Math.random() * 0.8 });
  }

  get g(): Graph { return this.sim.g; }

  resize() {
    const r = this.cv.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.W = r.width;
    this.H = r.height;
    this.cv.width = Math.round(r.width * this.dpr);
    this.cv.height = Math.round(r.height * this.dpr);
    this.minZ = Math.max(0.008, (this.W - 40) / (this.scenery.xmax - this.scenery.xmin));
  }

  private makePatterns() {
    const mk = (w: number, h: number, f: (c: CanvasRenderingContext2D) => void) => {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      f(c.getContext("2d")!);
      return this.ctx.createPattern(c, "repeat")!;
    };
    let s = 7;
    const R = () => (s = (s * 16807) % 2147483647) / 2147483647;
    this.ballast = mk(64, 64, (c) => {
      c.fillStyle = "#57534c"; c.fillRect(0, 0, 64, 64);
      for (let i = 0; i < 900; i++) { c.fillStyle = ["#615c54", "#4a4741", "#6b665d", "#3f3c37"][Math.floor(R() * 4)]; c.fillRect(R() * 64, R() * 64, 1.4, 1.4); }
    });
    this.grass = mk(128, 128, (c) => {
      c.fillStyle = "#3d5a34"; c.fillRect(0, 0, 128, 128);
      for (let i = 0; i < 1400; i++) { c.fillStyle = ["#46663b", "#36512e", "#4b6b40", "#3a5531"][Math.floor(R() * 4)]; c.fillRect(R() * 128, R() * 128, 2, 2); }
    });
  }

  // ---------------------------------------------------------------- Kamera
  sx(x: number) { return (x - this.cam.x) * this.cam.z + this.W / 2; }
  sy(y: number) { return (y - this.cam.y) * this.cam.z + this.top + (this.H - this.top) / 2; }
  wx(sx: number) { return (sx - this.W / 2) / this.cam.z + this.cam.x; }
  wy(sy: number) { return (sy - this.top - (this.H - this.top) / 2) / this.cam.z + this.cam.y; }

  zoomAt(f: number, sx = this.W / 2, sy = this.top + (this.H - this.top) / 2) {
    const wx = this.wx(sx), wy = this.wy(sy);
    const nz = Math.max(this.minZ, Math.min(this.maxZ, this.cam.z * f));
    if (nz === this.minZ && f < 1 && this.cam.z <= this.minZ * 1.001) { this.onZoomOut?.(); return; }
    this.cam.z = nz;
    this.cam.x = wx - (sx - this.W / 2) / nz;
    this.cam.y = wy - (sy - this.top - (this.H - this.top) / 2) / nz;
    this.clampCam();
  }

  clampCam() {
    const s = this.scenery;
    this.cam.x = Math.max(s.xmin, Math.min(s.xmax, this.cam.x));
    this.cam.y = Math.max(-25 * LS, Math.min(35 * LS, this.cam.y));
  }

  lookAt(x: number, y: number, z?: number) {
    this.cam.x = x; this.cam.y = y;
    if (z) this.cam.z = Math.max(this.minZ, Math.min(this.maxZ, z));
    this.clampCam();
  }

  showStation(code: string) {
    const st = this.g.stations[code];
    const ys = this.g.edges.filter((e) => e.platform?.st === code).map((e) => nodeXY(this.g, e.a).y);
    const y = ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : 4.5 * LS;
    this.lookAt(st.s ?? 0, y, Math.max(this.cam.z, 0.9));
  }

  nearestStation(): string {
    let best = "", bd = Infinity;
    for (const [k, v] of Object.entries(this.g.stations)) { const d = Math.abs((v.s ?? 0) - this.cam.x); if (d < bd) { bd = d; best = k; } }
    return best;
  }

  // ---------------------------------------------------------------- Eingabe
  private bind() {
    const cv = this.cv;
    cv.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      this.zoomAt(Math.exp(-e.deltaY * 0.0016), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    cv.addEventListener("pointerdown", (e) => {
      const r = cv.getBoundingClientRect();
      this.drag = { x: e.clientX - r.left, y: e.clientY - r.top, cx: this.cam.x, cy: this.cam.y, moved: false };
      cv.setPointerCapture(e.pointerId);
    });
    cv.addEventListener("pointermove", (e) => {
      const r = cv.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      if (this.drag) {
        const dx = x - this.drag.x, dy = y - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 4) this.drag.moved = true;
        if (this.drag.moved) {
          this.follow = 0;
          this.cam.x = this.drag.cx - dx / this.cam.z;
          this.cam.y = this.drag.cy - dy / this.cam.z;
          this.clampCam();
        }
        return;
      }
      this.hover = this.pick(x, y);
      cv.style.cursor = this.hover ? "pointer" : "grab";
      this.onHover?.(this.hover ? this.hoverText(this.hover) : null, x, y);
    });
    cv.addEventListener("pointerup", (e) => {
      const r = cv.getBoundingClientRect();
      const d = this.drag;
      this.drag = null;
      if (d && !d.moved) this.click(e.clientX - r.left, e.clientY - r.top, e.shiftKey);
    });
    cv.addEventListener("pointerleave", () => { this.hover = null; this.onHover?.(null, 0, 0); });
    cv.addEventListener("contextmenu", (e) => { e.preventDefault(); this.startSig = 0; });
  }

  private pick(x: number, y: number): Hit | null {
    let best: Hit | null = null, bd = Infinity;
    const prio = { target: 0, signal: 1, train: 2, switch: 3, station: 4, edge: 5 };
    for (const h of this.hits) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d > h.r) continue;
      const score = prio[h.k] * 1000 + d;
      if (score < bd) { bd = score; best = h; }
    }
    if (best) return best;
    // Gleis
    if (this.cam.z > 0.05) {
      const wx = this.wx(x), wy = this.wy(y);
      let be = -1, bdd = Math.max(8, 10 / this.cam.z);
      for (const e of this.g.edges) {
        const A = nodeXY(this.g, e.a), B = nodeXY(this.g, e.b);
        if (wx < A.x - 5 || wx > B.x + 5) continue;
        const p = edgePoint(this.g, e, ((wx - A.x) / Math.max(1, B.x - A.x)) * e.len);
        const d = Math.abs(p.y - wy);
        if (d < bdd) { bdd = d; be = e.id; }
      }
      if (be >= 0) return { k: "edge", id: be, x, y, r: 0 };
    }
    return null;
  }

  private click(x: number, y: number, shift: boolean) {
    const h = this.pick(x, y);
    if (!h) { this.startSig = 0; this.setSel(null); return; }
    if (h.k === "target") {
      const start = this.startSig;
      const tgt = h.id;
      this.onRoute?.(start, typeof tgt === "string" ? tgt : Number(tgt));
      this.startSig = 0;
      void shift;
      return;
    }
    if (h.k === "signal") {
      const sid = Number(h.id);
      const s = this.g.signals[sid - 1];
      if (this.startSig === sid) { this.startSig = 0; this.setSel({ k: "signal", id: sid }); return; }
      if (s.kind === "main" && !s.route && (this.sim.bySig.get(sid) ?? []).length) this.startSig = sid;
      else this.startSig = 0;
      this.setSel({ k: "signal", id: sid });
      return;
    }
    this.startSig = 0;
    if (h.k === "train") this.setSel({ k: "train", id: Number(h.id) });
    else if (h.k === "switch") this.setSel({ k: "switch", id: Number(h.id) });
    else if (h.k === "station") this.setSel({ k: "station", id: String(h.id) });
    else if (h.k === "edge") this.setSel({ k: "edge", id: Number(h.id) });
  }

  setSel(s: Sel) { this.sel = s; this.onSelect?.(s); }

  hoverText(h: Hit): string {
    const sim = this.sim, g = this.g;
    if (h.k === "target") return typeof h.id === "string" ? `Ziel: Ausfahrt Richtung ${g.portals[h.id]?.label ?? "Gleisende"}` : `Ziel: Signal ${g.signals[Number(h.id) - 1].name}`;
    if (h.k === "signal") {
      const s = g.signals[Number(h.id) - 1];
      const a = sim.aspect(s.id);
      const txt = { hp0: "Halt", ks1: "Fahrt", ks2: "Fahrt, Halt erwarten", zs1: "Ersatzsignal", fahrt: "Fahrt" }[a.main];
      return `<b>${s.kind === "block" ? "Blocksignal" : "Hauptsignal"} ${s.name}</b><br>${txt}${a.zs3 ? `, Zs3 ${a.zs3 * 10} km/h` : ""}${sim.sigFault.has(s.id) ? "<br><span class='bad'>gestört</span>" : ""}${s.kind === "main" ? "<br><span class='muted'>anklicken, dann Ziel wählen</span>" : "<br><span class='muted'>stellt sich selbst</span>"}`;
    }
    if (h.k === "train") {
      const t = sim.trains.find((x) => x.id === Number(h.id));
      if (!t) return "";
      const d = Math.round(sim.liveDelay(t) / 60);
      return `<b>${t.no}</b> → ${t.trip.to}<br>${Math.round(t.v * 3.6)} km/h · ${d > 0 ? `+${d} min` : "pünktlich"}${t.why ? `<br>${t.why}` : ""}`;
    }
    if (h.k === "switch") {
      const n = g.nodes[Number(h.id)];
      return `<b>Weiche ${n.swName}</b><br>${n.swPos ? "abzweigend" : "gerade"}${sim.swFault.has(n.id) ? "<br><span class='bad'>gestört</span>" : ""}`;
    }
    if (h.k === "station") return `<b>${g.stations[String(h.id)]?.name}</b><br>Bahnhofsübersicht`;
    if (h.k === "edge") {
      const e = g.edges[Number(h.id)];
      const what = e.platform ? `${sim.stName(e.platform.st)} Gleis ${e.platform.track}` : e.name ?? `Gleis bei km ${((g.nodes[e.a].s ?? 0) / 1000).toFixed(1).replace(".", ",")}`;
      return `<b>${what}</b><br>${e.vmax} km/h${e.slow ? ` · La ${e.slow}` : ""}${e.closed ? " · gesperrt" : ""}${e.occ ? " · besetzt" : ""}`;
    }
    return "";
  }

  // ---------------------------------------------------------------- Zeichnen
  darkness(): number {
    const h = (((this.sim.time % 86400) + 86400) % 86400) / 3600;
    if (h >= 8.6 && h <= 16.2) return 0;
    if (h > 16.2 && h < 17.4) return ((h - 16.2) / 1.2) * 0.62;
    if (h > 7.4 && h < 8.6) return ((8.6 - h) / 1.2) * 0.62;
    return 0.62;
  }

  draw() {
    const c = this.ctx, z = this.cam.z;
    this.hits = [];
    if (this.follow) {
      const t = this.sim.trains.find((x) => x.id === this.follow);
      const p = t && trainPointAt(this.sim, t, Math.min(t.len / 2, 60));
      if (p) { this.cam.x += (p.x - this.cam.x) * 0.15; this.cam.y += (p.y - this.cam.y) * 0.15; }
    }
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const x1 = this.wx(0) - 50, x2 = this.wx(this.W) + 50;
    // Welt
    c.save();
    c.translate(this.W / 2, this.top + (this.H - this.top) / 2);
    c.scale(z, z);
    c.translate(-this.cam.x, -this.cam.y);
    const detail = z >= 0.12;
    this.drawGround(c, x1, x2, detail);
    this.drawTracks(c, x1, x2, z);
    this.drawTrains(c, x1, x2, z);
    c.restore();
    // Nacht
    const dk = this.darkness();
    if (dk > 0) { c.fillStyle = `rgba(6,12,28,${dk})`; c.fillRect(0, 0, this.W, this.H); }
    this.drawWeather(c);
    // Bildschirmraum
    this.drawLabels(c, x1, x2, z);
    this.drawSignals(c, x1, x2, z, dk);
    this.drawTrainTags(c, x1, x2, z, dk);
    this.drawTargets(c, z);
  }

  private drawGround(c: CanvasRenderingContext2D, x1: number, x2: number, detail: boolean) {
    const s = this.scenery, z = this.cam.z;
    const y1 = this.wy(0) - 50, y2 = this.wy(this.H) + 50;
    if (this.grass && detail) {
      c.fillStyle = this.grass;
      c.save(); c.scale(0.35, 0.35); c.fillRect(x1 / 0.35, y1 / 0.35, (x2 - x1) / 0.35, (y2 - y1) / 0.35); c.restore();
    } else { c.fillStyle = "#3a5532"; c.fillRect(x1, y1, x2 - x1, y2 - y1); }
    // Orte (bei kleinem Maßstab als Flächen)
    for (const t of s.towns) {
      if (t.x + t.r < x1 || t.x - t.r > x2) continue;
      c.fillStyle = detail ? "rgba(120,110,95,0.18)" : "rgba(150,140,120,0.35)";
      c.beginPath(); c.ellipse(t.x, t.y, t.r, Math.max(160, t.r * 0.3), 0, 0, 7); c.fill();
    }
    // Fluss
    c.lineJoin = c.lineCap = "round";
    const rv = s.river.filter((p) => p.x > x1 - 200 && p.x < x2 + 200);
    if (rv.length > 1) {
      c.strokeStyle = "#2a5274"; c.lineWidth = Math.max(rv[0].w, 3 / z);
      c.beginPath(); rv.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); c.stroke();
      if (detail) { c.strokeStyle = "#356a92"; c.lineWidth = rv[0].w * 0.6; c.stroke(); }
    }
    // Straße
    const rd = s.road.filter((p) => p.x > x1 - 100 && p.x < x2 + 100);
    if (rd.length > 1) {
      c.strokeStyle = "#5c6068"; c.lineWidth = Math.max(9, 2 / z);
      c.beginPath(); rd.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); c.stroke();
      if (z > 0.6) { c.strokeStyle = "#d6c27a"; c.lineWidth = 0.4; c.setLineDash([4, 5]); c.stroke(); c.setLineDash([]); }
    }
    if (!detail) return;
    const [b1, b2] = s.bucketRange(x1, x2);
    // Häuser
    for (let k = b1; k <= b2; k++) for (const h of s.houses.get(k) ?? []) {
      c.save(); c.translate(h.x, h.y); c.rotate(h.a);
      c.fillStyle = "rgba(0,0,0,0.3)"; c.fillRect(-h.w / 2 + 2, -h.h / 2 + 2, h.w, h.h);
      c.fillStyle = h.roof; c.fillRect(-h.w / 2, -h.h / 2, h.w, h.h);
      c.fillStyle = "rgba(255,255,255,0.12)"; c.fillRect(-h.w / 2, -h.h / 2, h.w, h.h / 2);
      c.restore();
    }
    // Bahnsteige
    for (const p of s.plats) {
      if (p.x2 < x1 || p.x1 > x2) continue;
      c.fillStyle = "#9aa0a8"; c.fillRect(p.x1, p.y1, p.x2 - p.x1, p.y2 - p.y1);
      if (z > 0.5) { c.fillStyle = "#8a9098"; for (let x = p.x1; x < p.x2; x += 12) c.fillRect(x, p.y1, 0.4, p.y2 - p.y1); }
      c.fillStyle = "#f0c93f";
      c.fillRect(p.x1, p.y1 + 0.6, p.x2 - p.x1, 0.5);
      c.fillRect(p.x1, p.y2 - 1.1, p.x2 - p.x1, 0.5);
      if (p.roof) {
        const m = (p.x1 + p.x2) / 2, w = (p.x2 - p.x1) * 0.35;
        c.fillStyle = "rgba(0,0,0,0.25)"; c.fillRect(m - w / 2 + 1.5, p.y1 + 2.5, w, p.y2 - p.y1 - 3);
        c.fillStyle = "#59636e"; c.fillRect(m - w / 2, p.y1 + 1.5, w, p.y2 - p.y1 - 3);
        c.fillStyle = "#6c7681"; c.fillRect(m - w / 2, p.y1 + 1.5, w, 1);
      }
    }
    // Empfangsgebäude
    for (const b of s.buildings) {
      if (b.x + b.w < x1 || b.x > x2) continue;
      c.fillStyle = "rgba(0,0,0,0.3)"; c.fillRect(b.x + 3, b.y + 3, b.w, b.h);
      c.fillStyle = "#7a6655"; c.fillRect(b.x, b.y, b.w, b.h);
      c.fillStyle = "#8d7866"; c.fillRect(b.x, b.y, b.w, b.h / 2);
    }
    // Bäume
    const dk = this.darkness();
    for (let k = b1; k <= b2; k++) for (const t of s.trees.get(k) ?? []) {
      c.fillStyle = "rgba(0,0,0,0.28)";
      c.beginPath(); c.arc(t.x + t.r * 0.4, t.y + t.r * 0.4, t.r, 0, 7); c.fill();
      c.fillStyle = ["#2f5a33", "#3b6a3c", "#28492c"][t.c];
      c.beginPath(); c.arc(t.x, t.y, t.r, 0, 7); c.fill();
      if (z > 0.35 && dk < 0.3) { c.fillStyle = "rgba(255,255,255,0.08)"; c.beginPath(); c.arc(t.x - t.r * 0.3, t.y - t.r * 0.3, t.r * 0.55, 0, 7); c.fill(); }
    }
  }

  private visibleEdges(x1: number, x2: number): GEdge[] {
    const g = this.g;
    return g.edges.filter((e) => (g.nodes[e.b].s ?? 0) >= x1 && (g.nodes[e.a].s ?? 0) <= x2);
  }

  private path(c: CanvasRenderingContext2D, pts: P[]) {
    c.beginPath();
    pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
  }

  private drawTracks(c: CanvasRenderingContext2D, x1: number, x2: number, z: number) {
    const sim = this.sim, g = this.g;
    const es = this.visibleEdges(x1, x2);
    const polys = new Map<number, P[]>();
    for (const e of es) polys.set(e.id, edgePoly(g, e, z > 1 ? 3 : 8));
    c.lineCap = "butt"; c.lineJoin = "round";
    const detail = z >= 0.12;
    if (detail) {
      // Schotterbett
      c.strokeStyle = this.ballast ?? "#57534c"; c.lineWidth = 10;
      for (const e of es) { this.path(c, polys.get(e.id)!); c.stroke(); }
    }
    // Zustände unter den Schienen (Leuchtband)
    const blink = Math.floor(performance.now() / 400) % 2 === 0;
    for (const e of es) {
      let col = "";
      if (e.occ) col = "#ff4d5a";
      else if (e.lock) {
        const r = sim.routes.get(e.lock);
        col = r?.state === "setting" ? (blink ? "#ffc93c" : "") : r?.shunt ? "#7ab3ff" : "#2fd27a";
      }
      if (e.closed) col = "#ff7a1a";
      if (!col) continue;
      c.strokeStyle = col; c.globalAlpha = detail ? 0.38 : 0.95; c.lineWidth = detail ? 13 : Math.max(3.2 / z, 6);
      this.path(c, polys.get(e.id)!); c.stroke();
      c.globalAlpha = 1;
    }
    // vorgemerkte Fahrstraßen gestrichelt
    if (sim.queue.length) {
      c.strokeStyle = "#ffc93c"; c.lineWidth = detail ? 3 : 2.5 / z; c.setLineDash(detail ? [8, 6] : [10 / z, 8 / z]);
      for (const q of sim.queue) for (const eid of q.def.edges) { const pl = polys.get(eid); if (pl) { this.path(c, pl); c.stroke(); } }
      c.setLineDash([]);
    }
    if (!detail) {
      c.strokeStyle = "#1c2128"; c.lineWidth = 2.2 / z;
      for (const e of es) { if (e.occ || e.lock || e.closed) continue; this.path(c, polys.get(e.id)!); c.stroke(); }
      return;
    }
    // Schwellen
    if (z > 0.45) {
      c.fillStyle = "#4a3b2d";
      for (const e of es) {
        const pl = polys.get(e.id)!;
        if (pl.length === 2 && pl[0].y === pl[1].y) {
          const a = Math.max(pl[0].x, x1), b = Math.min(pl[1].x, x2);
          const start = Math.ceil(a / 1.6) * 1.6;
          if (z > 1.2) for (let x = start; x < b; x += 1.6) c.fillRect(x - 0.3, pl[0].y - 3.6, 0.6, 7.2);
          else { c.fillStyle = "#4f4133"; c.fillRect(a, pl[0].y - 3.6, b - a, 7.2); c.fillStyle = "#4a3b2d"; }
        } else {
          for (let u = 0; u < e.len; u += z > 1.2 ? 1.6 : 3) {
            const p = edgePoint(g, e, u);
            c.save(); c.translate(p.x, p.y); c.rotate(p.a); c.fillRect(-0.3, -3.6, 0.6, 7.2); c.restore();
          }
        }
      }
    }
    // Schienen
    c.strokeStyle = z > 0.45 ? "#b7c0ca" : "#8d96a0"; c.lineWidth = z > 0.45 ? 0.45 : 1.2 / z;
    for (const e of es) {
      const pl = polys.get(e.id)!;
      if (z > 0.45) {
        for (const off of [-1.6, 1.6]) {
          c.beginPath();
          pl.forEach((p, i) => { const x = p.x - Math.sin(p.a) * off, y = p.y + Math.cos(p.a) * off; i ? c.lineTo(x, y) : c.moveTo(x, y); });
          c.stroke();
        }
      } else { this.path(c, pl); c.stroke(); }
    }
    // Sperrungen: rot-weiße Kreuze; La-Tafeln
    for (const e of es) {
      if (!e.closed && !e.slow) continue;
      const p = edgePoint(g, e, e.len / 2);
      if (e.closed) {
        c.strokeStyle = "#ff3b47"; c.lineWidth = 1.6;
        for (let u = 20; u < e.len; u += 60) { const q = edgePoint(g, e, u); c.beginPath(); c.moveTo(q.x - 3, q.y - 3); c.lineTo(q.x + 3, q.y + 3); c.moveTo(q.x + 3, q.y - 3); c.lineTo(q.x - 3, q.y + 3); c.stroke(); }
      }
      void p;
    }
  }

  // ---------------------------------------------------------------- Züge
  private cars(t: Train): { len: number; body: string; roof: string; stripe?: string; loco?: boolean }[] {
    const out: { len: number; body: string; roof: string; stripe?: string; loco?: boolean }[] = [];
    const n = (l: number) => Math.max(1, Math.round(t.len / l));
    if (t.cat === "S") { const k = n(34); for (let i = 0; i < k; i++) out.push({ len: t.len / k, body: "#ececec", roof: "#cfd3d8", stripe: "#d23b3b", loco: i === 0 || i === k - 1 }); }
    else if (t.cat === "ICE") { const k = n(25); for (let i = 0; i < k; i++) out.push({ len: t.len / k, body: "#f4f4f4", roof: "#dcdfe3", stripe: "#e2001a", loco: i === 0 || i === k - 1 }); }
    else if (t.cat === "RE") { const k = n(27); for (let i = 0; i < k; i++) out.push({ len: t.len / k, body: i === 0 ? "#c8102e" : "#d02a3a", roof: "#9aa0a6", stripe: "#f2f2f2", loco: i === 0 || i === k - 1 }); }
    else if (t.cat === "RB") { const k = n(42); for (let i = 0; i < k; i++) out.push({ len: t.len / k, body: "#e7e9ec", roof: "#c3c8ce", stripe: "#1f6fd1", loco: i === 0 || i === k - 1 }); }
    else {
      out.push({ len: 19, body: "#b3261e", roof: "#8a1c17", loco: true });
      const cols = ["#6b4a35", "#2f5f8a", "#7a3330", "#6b4a35", "#3d6b4a", "#6f737a", "#7a6a30"];
      const k = Math.max(1, Math.round((t.len - 19) / 17));
      for (let i = 0; i < k; i++) { const col = cols[(t.id * 3 + i * 7) % cols.length]; out.push({ len: (t.len - 19) / k, body: col, roof: col }); }
    }
    return out;
  }

  private drawTrains(c: CanvasRenderingContext2D, x1: number, x2: number, z: number) {
    const sim = this.sim;
    for (const t of sim.trains) {
      const head = trainPointAt(sim, t, 0) ?? trainPointAt(sim, t, Math.max(0, t.outDist));
      if (!head) continue;
      if (head.x < x1 - t.len - 50 || head.x > x2 + t.len + 50) continue;
      if (z < 0.12) {
        // Kartenmaßstab: Zug als dicker Strich
        const pts: P[] = [];
        for (let d = 0; d <= t.len; d += Math.max(10, t.len / 8)) { const p = trainPointAt(sim, t, d); if (p) pts.push(p); }
        if (pts.length < 1) continue;
        c.strokeStyle = CAT_COLOR[t.cat]; c.lineWidth = Math.max(7 / z, 8); c.lineCap = "round";
        if (pts.length === 1) pts.push({ ...pts[0], x: pts[0].x + 0.1 });
        this.path(c, pts); c.stroke();
        continue;
      }
      let d = 0;
      const cars = this.cars(t);
      cars.forEach((car, i) => {
        const a = trainPointAt(sim, t, d + 0.6), b = trainPointAt(sim, t, d + car.len - 0.6);
        d += car.len;
        if (!a || !b) return;
        const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, ang = Math.atan2(a.y - b.y, a.x - b.x), L = Math.hypot(a.x - b.x, a.y - b.y);
        c.save(); c.translate(cx, cy); c.rotate(ang);
        const w = 3.6;
        c.fillStyle = "rgba(0,0,0,0.35)"; c.fillRect(-L / 2 + 0.8, -w / 2 + 0.8, L, w);
        c.fillStyle = car.body;
        if (car.loco && i === 0) { c.beginPath(); c.moveTo(-L / 2, -w / 2); c.lineTo(L / 2 - 2.2, -w / 2); c.quadraticCurveTo(L / 2, -w / 2, L / 2, 0); c.quadraticCurveTo(L / 2, w / 2, L / 2 - 2.2, w / 2); c.lineTo(-L / 2, w / 2); c.closePath(); c.fill(); }
        else c.fillRect(-L / 2, -w / 2, L, w);
        if (z > 0.5) {
          c.fillStyle = car.roof; c.fillRect(-L / 2 + 1.2, -w / 2 + 0.8, L - 2.4, w - 1.6);
          if (car.stripe) { c.fillStyle = car.stripe; c.fillRect(-L / 2 + 0.4, -w / 2, L - 0.8, 0.45); c.fillRect(-L / 2 + 0.4, w / 2 - 0.45, L - 0.8, 0.45); }
          if (t.cat !== "G" || i === 0) { c.fillStyle = "rgba(20,25,30,0.6)"; for (let x = -L / 2 + 3; x < L / 2 - 3; x += 5) c.fillRect(x, -0.5, 1.6, 1); }
        }
        c.restore();
        // Licht vorne und hinten
        if (i === 0) { this.lamp(c, a, ang, "#fff3c4", z); }
        if (i === cars.length - 1) { this.lamp(c, b, ang + Math.PI, "#ff4040", z); }
      });
      this.hits.push({ k: "train", id: t.id, x: this.sx(head.x), y: this.sy(head.y), r: 14 });
      const mid = trainPointAt(sim, t, t.len / 2);
      if (mid) this.hits.push({ k: "train", id: t.id, x: this.sx(mid.x), y: this.sy(mid.y), r: Math.max(14, (t.len / 2) * z) });
    }
  }

  private lamp(c: CanvasRenderingContext2D, p: P, ang: number, col: string, z: number) {
    if (z < 0.35) return;
    c.fillStyle = col;
    const nx = Math.cos(ang), ny = Math.sin(ang);
    for (const s of [-1.1, 1.1]) { c.beginPath(); c.arc(p.x + nx * 0.2 - ny * s, p.y + ny * 0.2 + nx * s, 0.35, 0, 7); c.fill(); }
  }

  // ---------------------------------------------------------------- Bildschirmraum
  private rr(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

  private lampS(c: CanvasRenderingContext2D, x: number, y: number, r: number, col: string, on: boolean) {
    if (on) { c.shadowColor = col; c.shadowBlur = 9; }
    c.fillStyle = on ? col : "#20262e";
    c.beginPath(); c.arc(x, y, r, 0, 7); c.fill();
    c.shadowBlur = 0;
  }

  private drawSignals(c: CanvasRenderingContext2D, x1: number, x2: number, z: number, dk: number) {
    const sim = this.sim, g = this.g;
    if (z < 0.05) return;
    const sc = Math.max(0.6, Math.min(1.15, z * 1.1));
    const tiny = z < 0.22;
    // Vorsignale
    if (!tiny) for (const d of g.distants ?? []) {
      const e = g.edges[d.edge];
      const p = edgePoint(g, e, d.pos);
      if (p.x < x1 || p.x > x2) continue;
      const asp = sim.distantAspect(d.main);
      const side = d.dir > 0 ? 1 : -1;
      const x = this.sx(p.x), y = this.sy(p.y + side * 9);
      const top = side > 0 ? y : y - 26 * sc;
      c.save(); c.translate(x, top); c.scale(sc, sc);
      c.strokeStyle = "#9aa4b0"; c.lineWidth = 1.6; c.beginPath(); c.moveTo(0, 13); c.lineTo(0, 26); c.stroke();
      c.fillStyle = "#06080b"; this.rr(c, -5, 0, 10, 13, 3); c.fill(); c.strokeStyle = "#dfe5ec"; c.lineWidth = 1; c.stroke();
      this.lampS(c, 0, 6.5, 2.7, asp === "ks1" ? GRN : YEL, true);
      // Ne-2-ähnliche Tafel
      c.fillStyle = "#fff"; c.fillRect(-4, 15, 8, 7); c.fillStyle = "#111"; c.beginPath(); c.moveTo(-3, 21); c.lineTo(0, 16); c.lineTo(3, 21); c.fill();
      if (z > 0.5) {
        c.font = "700 9px JetBrains Mono, monospace"; c.textAlign = "left";
        const nm = g.signals[d.main - 1].name.replace(/^[A-Z]{2} /, "");
        const w = c.measureText(nm).width + 6;
        c.fillStyle = "rgba(13,17,23,0.85)"; this.rr(c, 7, 1, w, 12, 3); c.fill();
        c.fillStyle = YEL; c.fillText(nm, 10, 10);
      }
      c.restore();
    }
    // Hauptsignale und Blocksignale
    for (const s of g.signals) {
      const nd = nodeXY(g, s.node);
      if (nd.x < x1 || nd.x > x2) continue;
      const a = sim.aspect(s.id);
      const side = s.dir > 0 ? 1 : -1;
      const x = this.sx(nd.x), yT = this.sy(nd.y);
      const sel = this.startSig === s.id || (this.sel?.k === "signal" && this.sel.id === s.id);
      if (tiny) {
        c.fillStyle = a.main === "hp0" ? RED : a.main === "ks2" ? YEL : a.main === "zs1" ? WHITE : GRN;
        c.beginPath(); c.arc(x, yT + side * 6, s.kind === "block" ? 2.2 : 3.2, 0, 7); c.fill();
        if (sel) { c.strokeStyle = "#f5a524"; c.lineWidth = 2; c.stroke(); }
        if (s.kind === "main") this.hits.push({ k: "signal", id: s.id, x, y: yT + side * 6, r: 9 });
        continue;
      }
      const y = this.sy(nd.y + side * 9);
      const hh = 22 * sc;
      const top = side > 0 ? y : y - (hh + 24 * sc);
      c.save(); c.translate(x, top); c.scale(sc, sc);
      // Mast
      c.strokeStyle = "#9aa4b0"; c.lineWidth = 2; c.beginPath(); c.moveTo(0, 22); c.lineTo(0, 46); c.stroke();
      c.beginPath(); c.moveTo(-5, 46); c.lineTo(5, 46); c.stroke();
      // Mastschild
      const cols = s.kind === "block" ? ["#fff", "#f2c200", "#fff", "#f2c200", "#fff"] : ["#fff", "#e0262f", "#fff", "#e0262f", "#fff"];
      cols.forEach((cc, i) => { c.fillStyle = cc; c.fillRect(-3, 26 + i * 2.6, 6, 2.6); });
      // Schirm
      if (sel) { c.shadowColor = "#f5a524"; c.shadowBlur = 14; }
      c.fillStyle = "#06080b"; this.rr(c, -5.5, 0, 11, 22, 3); c.fill();
      c.shadowBlur = 0;
      c.strokeStyle = sel ? "#f5a524" : "#dfe5ec"; c.lineWidth = sel ? 2 : 1.2; c.stroke();
      const go = a.main === "ks1" || a.main === "ks2" || a.main === "fahrt";
      this.lampS(c, 0, 6.5, 3, a.main === "ks2" ? YEL : GRN, go);
      this.lampS(c, 0, 15.5, 3, RED, !go);
      if (a.main === "zs1" && Math.floor(performance.now() / 500) % 2 === 0) {
        for (const [dx, dy] of [[-3.5, -3], [3.5, -3], [0, -7]]) this.lampS(c, dx, dy, 1.3, WHITE, true);
      }
      if (a.zs3) { c.font = "700 8px JetBrains Mono, monospace"; c.textAlign = "center"; c.fillStyle = WHITE; c.fillText(String(a.zs3), 0, -2); }
      if (a.zs3v) { c.font = "700 8px JetBrains Mono, monospace"; c.textAlign = "center"; c.fillStyle = YEL; c.fillText(String(a.zs3v), 0, 31); }
      if (sim.sigFault.has(s.id)) { c.strokeStyle = "#ff3b47"; c.lineWidth = 1.5; c.beginPath(); c.moveTo(-6, -1); c.lineTo(6, 23); c.stroke(); }
      // Name
      if (z > 0.3) {
        c.font = "700 10.5px JetBrains Mono, monospace"; c.textAlign = "left";
        const nm = s.name;
        const w = c.measureText(nm).width + 8;
        c.fillStyle = "rgba(13,17,23,0.85)"; this.rr(c, 9, 3, w, 15, 4); c.fill();
        c.fillStyle = s.kind === "block" ? "#c9d0db" : "#eef1f5"; c.fillText(nm, 13, 14);
      }
      c.restore();
      void dk;
      this.hits.push({ k: "signal", id: s.id, x, y: top + 11 * sc, r: 16 });
    }
    // Weichen
    if (z > 0.35) for (const n of g.nodes) {
      if (n.swSide === undefined) continue;
      const p = nodeXY(g, n.id);
      if (p.x < x1 || p.x > x2) continue;
      const x = this.sx(p.x), y = this.sy(p.y);
      const sel = this.sel?.k === "switch" && this.sel.id === n.id;
      c.fillStyle = sim.swFault.has(n.id) ? "#ff3b47" : (sim.swReady.get(n.id) ?? 0) > sim.time ? "#ffc93c" : "rgba(230,233,239,0.85)";
      c.beginPath(); c.arc(x, y, sel ? 4 : 2.6, 0, 7); c.fill();
      if (sel) { c.strokeStyle = "#f5a524"; c.lineWidth = 2; c.stroke(); }
      if (z > 1.1) {
        c.font = "600 9px JetBrains Mono, monospace"; c.textAlign = "center"; c.fillStyle = "rgba(230,233,239,0.75)";
        c.fillText(n.swName ?? "", x, y + (n.y < 4.6 ? -7 : 13));
      }
      this.hits.push({ k: "switch", id: n.id, x, y, r: 7 });
    }
  }

  private drawLabels(c: CanvasRenderingContext2D, x1: number, x2: number, z: number) {
    const g = this.g;
    // Bahnhofsnamen
    for (const [code, st] of Object.entries(g.stations)) {
      const x = st.s ?? 0;
      if (x < x1 - 2000 || x > x2 + 2000) continue;
      const ys = g.edges.filter((e) => e.platform?.st === code || (Math.abs((g.nodes[e.a].s ?? 0) - x) < 300)).map((e) => nodeXY(g, e.a).y);
      const yTop = ys.length ? Math.min(...ys) : 4 * LS;
      const sx = this.sx(x), sy = Math.max(this.top + 16, this.sy(yTop) - (z < 0.12 ? 18 : 70 * Math.min(1, z)));
      c.font = z < 0.12 ? "600 11.5px Inter, sans-serif" : "650 15px Inter, sans-serif";
      c.textAlign = "center";
      const w = c.measureText(st.name).width + 18;
      if (z < 0.12) {
        c.fillStyle = "#e6e9ef"; c.strokeStyle = "#0c0f13"; c.lineWidth = 2.5;
        c.beginPath(); c.arc(sx, this.sy(5 * LS), 4, 0, 7); c.stroke(); c.fill();
        if (z * 1000 < 15 && !["TR", "SB", "HN", "EI", "SL", "AU", "WI", "BZ", "BL"].includes(code)) continue;
      }
      c.fillStyle = "rgba(14,17,22,0.82)"; this.rr(c, sx - w / 2, sy - 13, w, 22, 11); c.fill();
      c.fillStyle = "#e6e9ef"; c.fillText(st.name, sx, sy + 3);
      this.hits.push({ k: "station", id: code, x: sx, y: sy, r: w / 2 });
    }
    // Streckenenden
    for (const [code, p] of Object.entries(g.portals)) {
      const n = nodeXY(g, p.inNode);
      if (n.x < x1 || n.x > x2) continue;
      const west = p.dir > 0;
      const txt = west ? `◀ ${p.label}` : `${p.label} ▶`;
      c.font = "600 11.5px Inter, sans-serif";
      const w = c.measureText(txt).width + 14;
      const sx = this.sx(n.x) + (west ? -w - 6 : 6), sy = this.sy(n.y);
      c.fillStyle = "rgba(17,21,27,0.85)"; this.rr(c, sx, sy - 10, w, 20, 6); c.fill();
      c.fillStyle = "#e6e9ef"; c.textAlign = "left"; c.fillText(txt, sx + 7, sy + 4);
      void code;
    }
    // Gleisnummern an Bahnsteigen
    if (z > 0.4) for (const e of g.edges) {
      if (!e.platform) continue;
      const A = nodeXY(g, e.a);
      if (A.x < x1 || A.x > x2) continue;
      const x = this.sx(A.x) - 16, y = this.sy(A.y);
      c.font = "700 11px JetBrains Mono, monospace"; c.textAlign = "center";
      c.fillStyle = "rgba(13,17,23,0.85)"; this.rr(c, x - 12, y - 8, 24, 16, 4); c.fill();
      c.fillStyle = "#d3dee9"; c.fillText(e.platform.track, x, y + 4);
    }
    // Namen von Abstellgleisen und La-Tafeln
    if (z > 0.6) for (const e of g.edges) {
      const A = nodeXY(g, e.a);
      if (A.x < x1 - 600 || A.x > x2) continue;
      if (e.slow) {
        const p = edgePoint(g, e, Math.min(30, e.len / 2));
        const x = this.sx(p.x), y = this.sy(p.y) - 16;
        c.fillStyle = "#111"; c.fillRect(x - 10, y - 8, 20, 16); c.strokeStyle = "#ffc93c"; c.lineWidth = 1.5; c.strokeRect(x - 10, y - 8, 20, 16);
        c.fillStyle = "#ffc93c"; c.font = "700 9px JetBrains Mono, monospace"; c.textAlign = "center"; c.fillText(String(e.slow / 10), x, y + 3.5);
      }
    }
  }

  private drawTrainTags(c: CanvasRenderingContext2D, x1: number, x2: number, z: number, dk: number) {
    const sim = this.sim;
    void dk;
    for (const t of sim.trains) {
      const p = trainPointAt(sim, t, Math.min(t.len / 2, 40));
      if (!p || p.x < x1 || p.x > x2) continue;
      if (t.mode === "stabled" && z < 0.5) continue;
      const x = this.sx(p.x), y = this.sy(p.y) - (z < 0.12 ? 16 : Math.max(14, 7 * z + 10));
      c.font = "700 11px JetBrains Mono, monospace"; c.textAlign = "center";
      const no = t.no;
      const w = c.measureText(no).width + 12;
      const col = CAT_COLOR[t.cat];
      const sel = this.sel?.k === "train" && this.sel.id === t.id;
      if (sel) { c.strokeStyle = "#f5a524"; c.lineWidth = 3; this.rr(c, x - w / 2 - 2, y - 11, w + 4, 22, 6); c.stroke(); }
      c.fillStyle = col; this.rr(c, x - w / 2, y - 9, w, 18, 5); c.fill();
      c.fillStyle = "#111"; c.fillText(no, x, y + 4);
      const d = Math.round(sim.liveDelay(t) / 60);
      if (d >= 1) {
        const tx = `+${d}`;
        c.font = "700 10px JetBrains Mono, monospace";
        const dw = c.measureText(tx).width + 8;
        c.fillStyle = "#0d1117"; this.rr(c, x + w / 2 + 3, y - 8, dw, 16, 4); c.fill();
        c.fillStyle = d >= 5 ? "#ff8a80" : "#fbbf24"; c.textAlign = "left"; c.fillText(tx, x + w / 2 + 7, y + 4);
      }
      if (t.v === 0 && t.waitSig && sim.time - t.waitSince > 60) {
        c.fillStyle = "#f5a524"; c.beginPath(); c.arc(x - w / 2 - 8, y, 6, 0, 7); c.fill();
        c.fillStyle = "#1a1100"; c.font = "800 9px Inter"; c.textAlign = "center"; c.fillText("!", x - w / 2 - 8, y + 3.5);
      }
      this.hits.push({ k: "train", id: t.id, x, y, r: w / 2 + 4 });
    }
  }

  // Ziele für die Fahrstraße ab dem gewählten Startsignal
  private drawTargets(c: CanvasRenderingContext2D, z: number) {
    if (!this.startSig) return;
    const sim = this.sim, g = this.g;
    const defs = sim.bySig.get(this.startSig) ?? [];
    const seen = new Set<string>();
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 220);
    const keyOf = (d: RouteDef) => d.endSig ? `s${d.endSig}` : d.endPortal ? `p${d.endPortal}` : `b${d.endBuffer}`;
    const rd = defs.find((d) => d.id === this.recFor?.(this.startSig));
    const rec = rd ? keyOf(rd) : "";
    for (const d of defs) {
      const key = d.endSig ? `s${d.endSig}` : d.endPortal ? `p${d.endPortal}` : `b${d.endBuffer}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let x: number, y: number, label = "";
      if (d.endSig) {
        const s = g.signals[d.endSig - 1];
        const nd = nodeXY(g, s.node);
        const side = s.dir > 0 ? 1 : -1;
        const sc = Math.max(0.6, Math.min(1.15, z * 1.1));
        x = this.sx(nd.x);
        y = z < 0.22 ? this.sy(nd.y) + side * 6 : side > 0 ? this.sy(nd.y + 9) + 11 * sc : this.sy(nd.y - 9) - (22 * sc + 24 * sc) + 11 * sc;
        label = s.name;
      } else {
        const last = g.edges[d.edges[d.edges.length - 1]];
        const n = nodeXY(g, d.dir > 0 ? last.b : last.a);
        x = this.sx(n.x); y = this.sy(n.y);
        label = d.endPortal ? `Ausfahrt ${g.portals[d.endPortal].label}` : "Gleisende";
      }
      const ok = !sim.routeCheck(d);
      c.strokeStyle = ok ? `rgba(47,210,122,${0.5 + 0.5 * pulse})` : `rgba(245,165,36,${0.5 + 0.5 * pulse})`;
      c.lineWidth = 3;
      c.beginPath(); c.arc(x, y, 13 + 3 * pulse, 0, 7); c.stroke();
      if (rec === key) {
        c.fillStyle = ok ? "rgba(47,210,122,.9)" : "rgba(245,165,36,.9)";
        c.beginPath(); c.arc(x, y, 5, 0, 7); c.fill();
        c.font = "700 10px Inter"; c.textAlign = "center";
        const w = c.measureText("Fahrplan").width + 10;
        c.fillStyle = "rgba(12,14,18,.85)"; c.fillRect(x - w / 2, y + 18, w, 15);
        c.fillStyle = ok ? "#2fd27a" : "#f5a524"; c.fillText("Fahrplan", x, y + 29);
      }
      if (!d.endSig) {
        c.font = "600 11px Inter"; c.textAlign = "center"; c.fillStyle = "#e6e9ef";
        c.fillText(label, x, y - 20);
      }
      this.hits.push({ k: "target", id: d.endSig ?? d.endPortal ?? `B${d.endBuffer}`, x, y, r: 18 });
    }
    // Startsignal hervorheben
    const s = g.signals[this.startSig - 1];
    const nd = nodeXY(g, s.node);
    c.strokeStyle = "#f5a524"; c.lineWidth = 2; c.setLineDash([4, 3]);
    c.beginPath(); c.arc(this.sx(nd.x), this.sy(nd.y), 20, 0, 7); c.stroke(); c.setLineDash([]);
  }

  private drawWeather(c: CanvasRenderingContext2D) {
    const w = this.sim.weather.kind;
    if (w === "Nebel") { c.fillStyle = "rgba(200,205,212,0.28)"; c.fillRect(0, this.top, this.W, this.H - this.top); return; }
    if (w !== "Regen" && w !== "Schnee" && w !== "Sturm") return;
    const t = performance.now() / 1000;
    c.strokeStyle = w === "Schnee" ? "rgba(255,255,255,0.8)" : "rgba(170,190,215,0.45)";
    c.fillStyle = "rgba(255,255,255,0.85)";
    c.lineWidth = 1;
    for (const p of this.weatherParts) {
      const x = ((p.x * this.W + t * (w === "Sturm" ? 220 : 60) * p.v) % this.W + this.W) % this.W;
      const y = this.top + ((p.y * (this.H - this.top) + t * (w === "Schnee" ? 40 : 520) * p.v) % (this.H - this.top));
      if (w === "Schnee") { c.beginPath(); c.arc(x, y, 1.4 * p.v, 0, 7); c.fill(); }
      else { c.beginPath(); c.moveTo(x, y); c.lineTo(x - (w === "Sturm" ? 8 : 2), y + 10); c.stroke(); }
    }
  }
}

export type { Dir };
