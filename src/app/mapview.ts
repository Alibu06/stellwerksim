import type { Sim, Train } from "../core/sim";
import { CAT_COLOR } from "./view";

// Streckenkarte im Stil der Leitstelle: echte Lage der Strecke (OpenStreetMap), Flüsse, Orte, Bahnhöfe, Züge.

type Pt = [number, number];
export interface Geo {
  main: Pt[][];
  svc: Pt[][];
  riv: { n: string | null; pts: Pt[] }[];
  places: { n: string; t: string; p: Pt }[];
  stations: { n: string; p: Pt }[];
}

const MAIN = ["PW", "SP", "TR", "SB", "HN", "HS", "BL", "ME", "EI", "HE", "DA", "SL", "RO", "AU", "EZ", "WI", "NH", "SF", "BZ"];
const RHEIN = ["TR", "FH", "SM", "BB"];

export class MapView {
  ctx: CanvasRenderingContext2D;
  W = 0;
  H = 0;
  dpr = 1;
  cx = 262;
  cy = 120;
  sc = 3;
  anchors: Record<string, Pt> = {};
  hits: { code?: string; train?: number; x: number; y: number; r: number }[] = [];
  onStation?: (code: string) => void;
  onTrain?: (id: number) => void;
  onZoomIn?: (s: number) => void;
  private drag: { x: number; y: number; cx: number; cy: number; moved: boolean } | null = null;
  top = 92;

  constructor(public cv: HTMLCanvasElement, public sim: Sim, public geo: Geo) {
    this.ctx = cv.getContext("2d")!;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-zäöüß]/g, "");
    for (const [code, st] of Object.entries(sim.g.stations)) {
      const f = geo.stations.find((x) => norm(x.n) === norm(st.name)) ?? geo.stations.find((x) => norm(x.n).startsWith(norm(st.name).slice(0, 7)));
      if (f) this.anchors[code] = f.p;
    }
    const bb = geo.stations.find((x) => x.n === "Bonn-Beuel");
    if (bb) this.anchors.BB = bb.p;
    if (!this.anchors.SM) { const m = geo.stations.find((x) => x.n.startsWith("Menden")); if (m) this.anchors.SM = m.p; }
    if (!this.anchors.BZ && this.anchors.SF && this.anchors.WI) {
      const a = this.anchors.SF, b = this.anchors.WI;
      const dx = a[0] - b[0], dy = a[1] - b[1], l = Math.hypot(dx, dy);
      this.anchors.BZ = [a[0] + (dx / l) * 9, a[1] + (dy / l) * 9];
    }
    this.bind();
  }

  resize() {
    const r = this.cv.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.W = r.width; this.H = r.height;
    this.cv.width = Math.round(r.width * this.dpr);
    this.cv.height = Math.round(r.height * this.dpr);
  }

  fit() {
    const pts = Object.values(this.anchors);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
    this.cx = (x1 + x2) / 2; this.cy = (y1 + y2) / 2;
    this.sc = Math.min((this.W - 120) / (x2 - x1), (this.H - this.top - 150) / (y2 - y1));
  }

  X(p: Pt) { return (p[0] - this.cx) * this.sc + this.W / 2; }
  Y(p: Pt) { return (p[1] - this.cy) * this.sc + this.top + (this.H - this.top) / 2; }

  // Streckenmeter -> Kartenpunkt (über die Bahnhöfe interpoliert)
  geoOf(s: number, lane: number): Pt | undefined {
    const list = lane >= 9.5 ? RHEIN : MAIN;
    const pts = list.filter((c) => this.anchors[c] && this.sim.g.stations[c]?.s !== undefined).map((c) => ({ s: this.sim.g.stations[c].s!, p: this.anchors[c] }));
    if (list === RHEIN && this.anchors.BB) pts.push({ s: 17000, p: this.anchors.BB });
    if (pts.length < 2) return undefined;
    pts.sort((a, b) => a.s - b.s);
    let i = 0;
    while (i < pts.length - 2 && s > pts[i + 1].s) i++;
    const a = pts[i], b = pts[i + 1];
    const t = (s - a.s) / (b.s - a.s);
    return [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t];
  }

  // Kartenpunkt -> nächster Streckenmeter
  sOf(p: Pt): number {
    let best = 0, bd = Infinity;
    for (let s = -1500; s < 71000; s += 100) {
      const q = this.geoOf(s, 4);
      if (!q) continue;
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2;
      if (d < bd) { bd = d; best = s; }
    }
    return best;
  }

  private bind() {
    const cv = this.cv;
    cv.addEventListener("wheel", (e) => {
      if (cv.style.display === "none") return;
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      const wx = (mx - this.W / 2) / this.sc + this.cx, wy = (my - this.top - (this.H - this.top) / 2) / this.sc + this.cy;
      const f = Math.exp(-e.deltaY * 0.0016);
      this.sc = Math.max(1, Math.min(60, this.sc * f));
      if (this.sc >= 60 && f > 1) { this.onZoomIn?.(this.sOf([wx, wy])); return; }
      this.cx = wx - (mx - this.W / 2) / this.sc;
      this.cy = wy - (my - this.top - (this.H - this.top) / 2) / this.sc;
    }, { passive: false });
    cv.addEventListener("pointerdown", (e) => { const r = cv.getBoundingClientRect(); this.drag = { x: e.clientX - r.left, y: e.clientY - r.top, cx: this.cx, cy: this.cy, moved: false }; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener("pointermove", (e) => {
      if (!this.drag) return;
      const r = cv.getBoundingClientRect();
      const dx = e.clientX - r.left - this.drag.x, dy = e.clientY - r.top - this.drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) this.drag.moved = true;
      if (this.drag.moved) { this.cx = this.drag.cx - dx / this.sc; this.cy = this.drag.cy - dy / this.sc; }
    });
    cv.addEventListener("pointerup", (e) => {
      const d = this.drag; this.drag = null;
      if (!d || d.moved) return;
      const r = cv.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      let best: (typeof this.hits)[0] | undefined, bd = Infinity;
      for (const h of this.hits) { const dd = Math.hypot(h.x - x, h.y - y); if (dd < h.r && dd < bd) { bd = dd; best = h; } }
      if (best?.train) this.onTrain?.(best.train);
      else if (best?.code) this.onStation?.(best.code);
    });
  }

  private rr(x: number, y: number, w: number, h: number, r: number) {
    const c = this.ctx;
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

  trainPos(t: Train): Pt | undefined {
    const g = this.sim.g;
    const e = g.edges[t.occ[0]];
    return this.geoOf(this.sim.headS(t), g.nodes[e.a].y);
  }

  draw() {
    const c = this.ctx, G = this.geo;
    this.hits = [];
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const light = document.documentElement.dataset.theme === "light";
    c.fillStyle = light ? "#eef1ec" : "#0c0f13"; c.fillRect(0, 0, this.W, this.H);
    c.lineJoin = c.lineCap = "round";
    const line = (pts: Pt[], col: string, lw: number) => { c.strokeStyle = col; c.lineWidth = lw; c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(this.X(p), this.Y(p)) : c.moveTo(this.X(p), this.Y(p)))); c.stroke(); };
    const k = Math.max(1, this.sc / 3);
    for (const r of G.riv) {
      const big = r.n === "Rhein" ? 9 : r.n === "Sieg" ? 5.5 : r.n === "Agger" ? 3 : 1.6;
      line(r.pts, light ? "#9cc3e4" : "#173048", big * Math.min(4, k * 0.8));
    }
    c.font = "500 11px Inter, sans-serif"; c.textAlign = "center";
    for (const p of G.places) {
      if (p.t === "village" && this.sc < 9) continue;
      const x = this.X(p.p), y = this.Y(p.p);
      if (x < 0 || y < this.top || x > this.W || y > this.H) continue;
      if (Object.values(this.anchors).some((q) => Math.hypot(this.X(q) - x, this.Y(q) - y) < 50)) continue;
      const w = c.measureText(p.n).width + 16;
      c.fillStyle = light ? "#dde3da" : "#1a2029"; this.rr(x - w / 2, y - 10, w, 20, 10); c.fill();
      c.fillStyle = light ? "#5b6474" : "#8a93a3"; c.fillText(p.n, x, y + 4);
    }
    for (const w of G.svc) line(w, light ? "#c3c9cf" : "#2a3340", Math.min(3, k));
    for (const w of G.main) line(w, light ? "#ffffff" : "#0a0c10", Math.min(10, 4 + k));
    for (const w of G.main) line(w, light ? "#7b8794" : "#5d6878", Math.min(5, 2 + k * 0.6));
    // Bahnhöfe
    const boxes: [number, number, number, number][] = [];
    const free = (x1: number, y1: number, x2: number, y2: number) => !boxes.some((b) => x1 < b[2] && x2 > b[0] && y1 < b[3] && y2 > b[1]);
    const order = Object.entries(this.anchors).sort((a, b) => Number(["TR", "SB", "HN", "AU", "BZ", "PW", "EI", "WI"].includes(b[0])) - Number(["TR", "SB", "HN", "AU", "BZ", "PW", "EI", "WI"].includes(a[0])));
    for (const [code, p] of order) {
      if (!this.sim.g.stations[code]) continue;
      const x = this.X(p), y = this.Y(p);
      const waiting = this.sim.trains.some((t) => t.v === 0 && t.waitSig && this.sim.time - t.waitSince > 60 && this.sim.nearStation(this.sim.headS(t)) === code);
      c.fillStyle = waiting ? "#f5a524" : "#e6e9ef"; c.strokeStyle = "#0c0f13"; c.lineWidth = 2.5;
      c.beginPath(); c.arc(x, y, 5, 0, 7); c.stroke(); c.fill();
      c.fillStyle = "#0c0f13"; c.beginPath(); c.arc(x, y, 2, 0, 7); c.fill();
      c.font = "600 11.5px Inter, sans-serif"; c.fillStyle = light ? "#1d2430" : "#e6e9ef"; c.textAlign = "center";
      c.strokeStyle = light ? "#eef1ec" : "#0c0f13"; c.lineWidth = 4;
      const nm = this.sim.g.stations[code].name;
      const w = c.measureText(nm).width / 2 + 2;
      for (const ly of [y - 12, y + 22]) {
        if (!free(x - w, ly - 11, x + w, ly + 3)) continue;
        boxes.push([x - w, ly - 11, x + w, ly + 3]);
        c.strokeText(nm, x, ly); c.fillText(nm, x, ly);
        break;
      }
      this.hits.push({ code, x, y, r: 14 });
    }
    // Züge
    for (const t of this.sim.trains) {
      if (t.mode === "stabled") continue;
      const p = this.trainPos(t);
      if (!p) continue;
      const x = this.X(p), y = this.Y(p);
      const col = CAT_COLOR[t.cat];
      c.fillStyle = col; c.shadowColor = col; c.shadowBlur = 8;
      c.beginPath(); c.arc(x, y, 5, 0, 7); c.fill(); c.shadowBlur = 0;
      if (this.sc > 4) {
        c.font = "700 10.5px JetBrains Mono, monospace";
        const w = c.measureText(t.no).width + 12;
        const ly = y + (t.dir > 0 ? 18 : -18);
        c.fillStyle = col; this.rr(x - w / 2, ly - 9, w, 17, 5); c.fill();
        c.fillStyle = "#111"; c.textAlign = "center"; c.fillText(t.no, x, ly + 4);
      }
      if (t.v === 0 && t.waitSig && this.sim.time - t.waitSince > 60) {
        c.fillStyle = "#f5a524"; c.beginPath(); c.arc(x + 8, y - 8, 5.5, 0, 7); c.fill();
        c.fillStyle = "#1a1100"; c.font = "800 9px Inter"; c.textAlign = "center"; c.fillText("!", x + 8, y - 4.5);
      }
      this.hits.push({ train: t.id, x, y, r: 10 });
    }
  }
}
