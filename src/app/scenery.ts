import { Graph } from "../sim/graph";
import { rng } from "../sim/timetable";
import { LS, edgePoly, nodeXY } from "./geom";

// Landschaft für die Draufsicht: Bäume, Häuser, Straßen, Sieg, Bahnsteige, Empfangsgebäude.
// Wird einmal erzeugt und nach x in Eimern abgelegt, damit nur Sichtbares gezeichnet wird.

export interface Tree { x: number; y: number; r: number; c: number }
export interface House { x: number; y: number; w: number; h: number; roof: string; a: number }
export interface Plat { x1: number; x2: number; y1: number; y2: number; st: string; label: string; roof: boolean }
export interface Building { x: number; y: number; w: number; h: number; name: string }

export const BUCKET = 250;

export class Scenery {
  trees = new Map<number, Tree[]>();
  houses = new Map<number, House[]>();
  plats: Plat[] = [];
  buildings: Building[] = [];
  road: { x: number; y: number }[] = [];
  river: { x: number; y: number; w: number }[] = [];
  bandMin = new Map<number, number>();
  bandMax = new Map<number, number>();
  xmin = 0;
  xmax = 0;
  towns: { x: number; y: number; r: number; name: string }[] = [];

  constructor(private g: Graph) {
    const R = rng(4711);
    // Gleisbänder je 50-m-Abschnitt
    const SEG = 50;
    for (const e of g.edges) {
      for (const p of edgePoly(g, e, 25)) {
        const k = Math.floor(p.x / SEG);
        this.bandMin.set(k, Math.min(this.bandMin.get(k) ?? Infinity, p.y));
        this.bandMax.set(k, Math.max(this.bandMax.get(k) ?? -Infinity, p.y));
      }
    }
    const xs = g.nodes.map((n) => n.s ?? 0);
    this.xmin = Math.min(...xs) - 400;
    this.xmax = Math.max(...xs) + 400;
    const band = (x: number) => {
      let lo = Infinity, hi = -Infinity;
      for (let k = Math.floor((x - 120) / SEG); k <= Math.floor((x + 120) / SEG); k++) {
        lo = Math.min(lo, this.bandMin.get(k) ?? Infinity);
        hi = Math.max(hi, this.bandMax.get(k) ?? -Infinity);
      }
      if (!isFinite(lo)) { lo = 4 * LS; hi = 5 * LS; }
      return [lo, hi];
    };
    // Orte an den Bahnhöfen
    for (const [code, st] of Object.entries(g.stations)) {
      const big = ["TR", "SB", "HN", "BZ", "AU", "EI", "WI", "PW"].includes(code);
      this.towns.push({ x: st.s ?? 0, y: band(st.s ?? 0)[0] - 220, r: big ? 900 : 450, name: st.name });
    }
    const inTown = (x: number) => this.towns.find((t) => Math.abs(t.x - x) < t.r);
    // Straße nördlich der Bahn
    for (let x = this.xmin; x <= this.xmax; x += 60) {
      const [lo] = band(x);
      this.road.push({ x, y: lo - 95 - 25 * Math.sin(x / 1700) });
    }
    // Sieg südlich (ab Siegburg)
    for (let x = 9500; x <= this.xmax; x += 80) {
      const [, hi] = band(x);
      const w = 38 + 8 * Math.sin(x / 2300);
      this.river.push({ x, y: hi + 170 + 70 * Math.sin(x / 1900) + 40 * Math.sin(x / 650), w });
    }
    const riverY = (x: number) => {
      if (x < 9500) return Infinity;
      const i = Math.max(0, Math.min(this.river.length - 1, Math.round((x - 9500) / 80)));
      return this.river[i].y;
    };
    // Bäume und Häuser
    const add = <T>(m: Map<number, T[]>, x: number, v: T) => {
      const k = Math.floor(x / BUCKET);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(v);
    };
    for (let x = this.xmin; x <= this.xmax; x += 9) {
      const [lo, hi] = band(x);
      const town = inTown(x);
      const ry = riverY(x);
      for (let k = 0; k < 2; k++) {
        const side = R() < 0.5 ? -1 : 1;
        const dist = 30 + Math.pow(R(), 1.6) * 520;
        const y = side < 0 ? lo - dist : hi + dist;
        const xx = x + (R() - 0.5) * 9;
        if (side < 0 && Math.abs(y - (lo - 95)) < 22) continue; // Straße
        if (Math.abs(y - ry) < 40) continue; // Fluss
        if (town && Math.abs(town.x - xx) < town.r * 0.8 && side < 0 && dist > 40 && dist < 420) {
          if (R() < 0.18) add(this.houses, xx, { x: xx, y, w: 12 + R() * 14, h: 9 + R() * 10, roof: ["#7a3f33", "#5a4b40", "#6b6f78", "#8a5a3a"][Math.floor(R() * 4)], a: (R() - 0.5) * 0.3 });
          continue;
        }
        if (R() < (town ? 0.25 : 0.62)) add(this.trees, xx, { x: xx, y, r: 4 + R() * 6, c: Math.floor(R() * 3) });
      }
    }
    // Bahnsteige: Inselbahnsteig zwischen zwei Bahnsteiggleisen, sonst Außenbahnsteig
    const byStation = new Map<string, { y: number; x1: number; x2: number; tr: string }[]>();
    for (const e of g.edges) {
      if (!e.platform) continue;
      const A = nodeXY(g, e.a), B = nodeXY(g, e.b);
      const l = byStation.get(e.platform.st) ?? [];
      l.push({ y: A.y, x1: A.x, x2: B.x, tr: e.platform.track });
      byStation.set(e.platform.st, l);
    }
    for (const [st, l] of byStation) {
      l.sort((a, b) => a.y - b.y);
      const used = new Set<number>();
      for (let i = 0; i < l.length; i++) {
        if (used.has(i)) continue;
        const a = l[i], b = l[i + 1];
        if (b && !used.has(i + 1) && b.y - a.y <= LS * 1.3 + 0.1) {
          used.add(i); used.add(i + 1);
          this.plats.push({ x1: Math.max(a.x1, b.x1) - 10, x2: Math.min(a.x2, b.x2) + 10, y1: a.y + 4.2, y2: b.y - 4.2, st, label: `${a.tr} | ${b.tr}`, roof: true });
        } else {
          used.add(i);
          const top = i === 0;
          const y1 = top ? a.y - 4.2 - 9 : a.y + 4.2;
          this.plats.push({ x1: a.x1 - 10, x2: a.x2 + 10, y1, y2: y1 + 9, st, label: a.tr, roof: false });
        }
      }
      const minY = Math.min(...l.map((p) => p.y)), cx = l.reduce((s, p) => s + (p.x1 + p.x2) / 2, 0) / l.length;
      this.buildings.push({ x: cx - 30, y: minY - 52, w: 60, h: 26, name: g.stations[st]?.name ?? st });
    }
  }

  bucketRange(x1: number, x2: number) { return [Math.floor(x1 / BUCKET), Math.floor(x2 / BUCKET)]; }
}
