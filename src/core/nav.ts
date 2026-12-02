import type { Graph } from "../sim/graph";
import type { RouteDef } from "./routes";

// Wegweiser: Kosten von jedem Signal bis zu einem Ziel (Bahnsteiggleis oder Ausfahrt), über die Fahrstraßen gerechnet.
// Rückwärts-Dijkstra, Ergebnis wird je Ziel zwischengespeichert.

export type Goal = { portal: string } | { st: string; track?: string; next?: Goal };

export function goalKey(g: Goal): string {
  if ("portal" in g) return `P:${g.portal}`;
  return `S:${g.st}|${g.track ?? "*"}|${g.next ? goalKey(g.next) : ""}`;
}

export class Nav {
  private cache = new Map<string, Map<number, number>>();
  private byEnd = new Map<number, RouteDef[]>();
  constructor(private g: Graph, private defs: RouteDef[]) {
    for (const d of defs) if (d.endSig) { if (!this.byEnd.has(d.endSig)) this.byEnd.set(d.endSig, []); this.byEnd.get(d.endSig)!.push(d); }
  }

  defCost(d: RouteDef): number {
    let c = d.len + (d.diverging ? 150 : 0);
    for (const eid of d.edges) {
      const e = this.g.edges[eid];
      if (e.pref === -d.dir) c += e.len * 3;
      if (e.name) c += 2000;
    }
    return c;
  }

  // Zusatzkosten, wenn Fahrstraße d das Ziel erreicht; undefined = erreicht es nicht
  hit(d: RouteDef, goal: Goal): number | undefined {
    if ("portal" in goal) return d.endPortal === goal.portal ? 0 : undefined;
    for (let i = 0; i < d.edges.length; i++) {
      const p = this.g.edges[d.edges[i]].platform;
      if (!p || p.st !== goal.st) continue;
      if (goal.next) {
        // vom Bahnsteig muss es weitergehen
        if ("portal" in goal.next && d.endPortal === goal.next.portal) { /* ok */ }
        else if (!d.endSig || !isFinite(this.cost(goal.next).get(d.endSig) ?? Infinity)) return undefined;
      }
      return !goal.track || p.track === goal.track ? 0 : 2500;
    }
    return undefined;
  }

  cost(goal: Goal): Map<number, number> {
    const k = goalKey(goal);
    let m = this.cache.get(k);
    if (m) return m;
    m = new Map();
    this.cache.set(k, m);
    const open: [number, number][] = [];
    for (const d of this.defs) {
      const h = this.hit(d, goal);
      if (h === undefined) continue;
      const c = this.defCost(d) + h;
      if (c < (m.get(d.start) ?? Infinity)) { m.set(d.start, c); open.push([d.start, c]); }
    }
    while (open.length) {
      let bi = 0;
      for (let i = 1; i < open.length; i++) if (open[i][1] < open[bi][1]) bi = i;
      const [s, c] = open.splice(bi, 1)[0];
      if (c > (m.get(s) ?? Infinity)) continue;
      for (const d of this.byEnd.get(s) ?? []) {
        const nc = c + this.defCost(d);
        if (nc < (m.get(d.start) ?? Infinity)) { m.set(d.start, nc); open.push([d.start, nc]); }
      }
    }
    return m;
  }

  // Kosten über Fahrstraße d zum Ziel
  via(d: RouteDef, goal: Goal): number {
    const h = this.hit(d, goal);
    if (h !== undefined) return this.defCost(d) + h;
    if (!d.endSig) return Infinity;
    return this.defCost(d) + (this.cost(goal).get(d.endSig) ?? Infinity);
  }
}
