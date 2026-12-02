import { GEdge, Graph } from "../sim/graph";
import type { Sim, Train } from "../core/sim";

// Weltkoordinaten der Draufsicht: x = Streckenmeter, y = Spur * LS (Meter)
export const LS = 26;

export interface P { x: number; y: number; a: number } // a = Richtung (rad)

export function nodeXY(g: Graph, n: number) {
  const nd = g.nodes[n];
  return { x: nd.s ?? 0, y: nd.y * LS };
}

// Punkt auf Kante e bei Abstand u (Meter ab Westende); Weichenverbindungen als weiche S-Kurve
export function edgePoint(g: Graph, e: GEdge, u: number): P {
  const A = nodeXY(g, e.a), B = nodeXY(g, e.b);
  const t = Math.max(0, Math.min(1, u / e.len));
  const x = A.x + (B.x - A.x) * t;
  if (A.y === B.y) return { x, y: A.y, a: 0 };
  const k = (1 - Math.cos(Math.PI * t)) / 2;
  const y = A.y + (B.y - A.y) * k;
  const dk = (Math.PI / 2) * Math.sin(Math.PI * t);
  const a = Math.atan2((B.y - A.y) * dk, B.x - A.x);
  return { x, y, a };
}

// Polylinie einer Kante (für Zeichnen)
export function edgePoly(g: Graph, e: GEdge, step = 6): P[] {
  const A = nodeXY(g, e.a), B = nodeXY(g, e.b);
  if (A.y === B.y) return [{ x: A.x, y: A.y, a: 0 }, { x: B.x, y: B.y, a: 0 }];
  const n = Math.max(4, Math.ceil((B.x - A.x) / step));
  const out: P[] = [];
  for (let i = 0; i <= n; i++) out.push(edgePoint(g, e, (e.len * i) / n));
  return out;
}

// Punkte entlang eines Zuges vom Kopf rückwärts: Abstand d hinter dem Kopf
export function trainPointAt(sim: Sim, t: Train, d: number): P | undefined {
  const g = sim.g;
  let e = g.edges[t.occ[0]];
  if (t.exiting) d -= t.outDist;
  if (d < 0) return undefined;
  let cov = t.exiting ? e.len : t.dir > 0 ? t.hx : e.len - t.hx;
  if (d <= cov) {
    const u = t.exiting ? (t.dir > 0 ? e.len - d : d) : t.hx - t.dir * d;
    return edgePoint(g, e, u);
  }
  for (let i = 1; i < t.occ.length; i++) {
    e = g.edges[t.occ[i]];
    if (d <= cov + e.len) {
      const r = d - cov; // Abstand vom vorderen Ende dieser Kante
      return edgePoint(g, e, t.dir > 0 ? e.len - r : r);
    }
    cov += e.len;
  }
  return undefined;
}
