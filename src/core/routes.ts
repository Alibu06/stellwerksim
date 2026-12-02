import { Dir, GEdge, Graph } from "../sim/graph";

// Fahrstraßen: vorberechnete Wege von einem Signal bis zum nächsten Signal derselben Richtung,
// bis zum Streckenende (Ausfahrt) oder bis zu einem Prellbock. Kein Durchrutschweg.

export interface RouteDef {
  id: number;
  start: number; // Signal-ID, -1 bei Rangierfahrten
  dir: Dir;
  edges: number[];
  sw: { n: number; p: number }[]; // nötige Weichenlagen
  endSig?: number;
  endPortal?: string;
  endBuffer?: number; // Knoten
  len: number;
  vmin: number; // kleinste zulässige Geschwindigkeit auf den Weichen (für Zs3)
  diverging: boolean;
}

export const farNode = (e: GEdge, d: Dir) => (d > 0 ? e.b : e.a);
export const nearNode = (e: GEdge, d: Dir) => (d > 0 ? e.a : e.b);

export function sigAt(g: Graph, n: number, d: Dir): number | undefined {
  const node = g.nodes[n];
  return d > 0 ? node.sigE : node.sigW;
}

// Ist Knoten n für Fahrtrichtung d ein Ausgang zur Außenwelt?
export function isExit(g: Graph, n: number, d: Dir): string | undefined {
  const node = g.nodes[n];
  if (!node.portal) return undefined;
  const p = g.portals[node.portal];
  return p.outNode === n && p.dir === -d ? node.portal : undefined;
}

// Weg ab Knoten n in Richtung d erkunden; liefert alle Wege bis zu einem Ende
export function explore(
  g: Graph, n0: number, d: Dir,
  stop: (n: number, edges: number[]) => "end" | "dead" | "go",
  maxLen = 16000,
): { edges: number[]; sw: { n: number; p: number }[]; end: number }[] {
  const out: { edges: number[]; sw: { n: number; p: number }[]; end: number }[] = [];
  const walk = (n: number, edges: number[], sw: { n: number; p: number }[], len: number) => {
    const node = g.nodes[n];
    const opts = d > 0 ? node.east : node.west;
    if (!opts.length || edges.length > 80 || len > maxLen) return;
    opts.forEach((eid, i) => {
      const e = g.edges[eid];
      const sw2 = opts.length > 1 ? [...sw, { n, p: i }] : sw;
      const m = farNode(e, d);
      const mn = g.nodes[m];
      // stumpf befahrene Weiche am Zielknoten
      const back = d > 0 ? mn.west : mn.east;
      const sw3 = back.length > 1 ? [...sw2, { n: m, p: back.indexOf(eid) }] : sw2;
      const ed = [...edges, eid];
      const r = stop(m, ed);
      if (r === "end") out.push({ edges: ed, sw: sw3, end: m });
      else if (r === "go") walk(m, ed, sw3, len + e.len);
    });
  };
  walk(n0, [], [], 0);
  return out;
}

export function buildRoutes(g: Graph): { defs: RouteDef[]; bySig: Map<number, RouteDef[]> } {
  const defs: RouteDef[] = [];
  const bySig = new Map<number, RouteDef[]>();
  for (const s of g.signals) {
    const list: RouteDef[] = [];
    const paths = explore(g, s.node, s.dir, (m) => {
      if (sigAt(g, m, s.dir)) return "end";
      if (isExit(g, m, s.dir)) return "end";
      if (g.nodes[m].portal) return "dead"; // Einfahrgleis in falscher Richtung
      if (g.nodes[m].buffer) return "end";
      return "go";
    });
    for (const p of paths) {
      const endSig = sigAt(g, p.end, s.dir);
      const def: RouteDef = {
        id: defs.length + 1, start: s.id, dir: s.dir, edges: p.edges, sw: p.sw,
        endSig, endPortal: endSig ? undefined : isExit(g, p.end, s.dir),
        endBuffer: !endSig && g.nodes[p.end].buffer ? p.end : undefined,
        len: p.edges.reduce((a, e) => a + g.edges[e].len, 0),
        vmin: Math.min(...p.edges.map((e) => g.edges[e].vmax)),
        diverging: p.sw.some((w) => w.p === 1),
      };
      // Blocksignale haben nur den geraden Weg
      if (s.kind === "block" && def.diverging && paths.length > 1) continue;
      defs.push(def);
      list.push(def);
    }
    bySig.set(s.id, list);
  }
  return { defs, bySig };
}
