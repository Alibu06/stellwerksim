import { Dir } from "../sim/graph";
import { RouteDef } from "./routes";
import { Sim, Train } from "./sim";
import { Goal } from "./nav";

// Spieler-Bot: stellt Fahrstraßen wie ein Fahrdienstleiter (für den Testlauf und als Vorschlag in der Oberfläche).
// Benutzt ausschließlich die öffentlichen Bedienhandlungen des Kerns.

interface Plan { first: RouteDef; cost: number }

export function goalOf(sim: Sim, t: Train): Goal | null {
  const idx = t.mode === "ready" ? t.si + 1 : t.si;
  return sim.goalFrom(t, idx);
}

// Alle sinnvollen Fahrstraßen ab Signal sid in Richtung Ziel, günstigste zuerst
export function plans(sim: Sim, t: Train, sid: number): Plan[] {
  const goal = goalOf(sim, t);
  if (!goal) return [];
  const out: Plan[] = [];
  for (const d of sim.bySig.get(sid) ?? []) {
    const c = sim.nav.via(d, goal);
    if (isFinite(c)) out.push({ first: d, cost: c });
  }
  return out.sort((a, b) => a.cost - b.cost);
}

// Platz vor dem Zielsignal: Länge hinter der letzten Weiche der Fahrstraße
export function room(sim: Sim, d: RouteDef): number {
  let r = 0;
  for (let i = d.edges.length - 1; i >= 0; i--) {
    const e = sim.g.edges[d.edges[i]];
    r += e.len;
    const near = sim.g.nodes[d.dir > 0 ? e.a : e.b];
    if (near.swSide !== undefined || near.sigE || near.sigW) break;
  }
  return r;
}

// Stünde der Zug am Ende der Fahrstraße (ganz oder teilweise) im eingleisigen Abschnitt?
export function single(sim: Sim, d: RouteDef, len: number): boolean {
  let acc = 0;
  for (let i = d.edges.length - 1; i >= 0 && acc < len + 20; i--) {
    const e = sim.g.edges[d.edges[i]];
    if (e.pref === undefined && e.len > 400 && !e.name && !e.platform) return true;
    acc += e.len;
  }
  return false;
}

export class Bot {
  lastTry = new Map<number, number>();
  constructor(public sim: Sim) {}

  tick() {
    const sim = this.sim;
    for (const t of sim.trains) {
      if (t.mode === "end") { if (sim.time - t.readyAt > 30) this.try(t, () => sim.stable(t.id)); continue; }
      if (t.mode === "shuntWait") { if (t.stops[0].dep - sim.time < 600) this.try(t, () => sim.provide(t.id)); continue; }
      if (t.mode !== "run" && t.mode !== "ready") {
        if (t.mode !== "dwell" || t.readyAt - sim.time > 40) continue;
      }
      if (t.shunt) continue;
      const a = sim.authOf(t);
      if (a.why !== "sig" || !a.sig) continue;
      const s = sim.g.signals[a.sig - 1];
      if (s.kind === "block") {
        if (sim.sigFault.has(s.id) && s.route) sim.giveZs1(s.id);
        continue;
      }
      if (s.route) {
        if (sim.sigFault.has(s.id) && t.v === 0) sim.giveZs1(s.id);
        continue;
      }
      if (a.d > 2500 && t.mode === "run") continue;
      const ps = plans(sim, t, s.id);
      const goal = goalOf(sim, t);
      if (!ps.length) continue;
      const lim = t.waitSince && sim.time - t.waitSince > 120 ? Infinity : ps[0].cost + 4000;
      for (const p of ps) {
        if (p.cost > lim) break;
        if (sim.routeCheck(p.first)) continue;
        // langer Zug, der vor dem Zielsignal nicht Platz hat: Anschlussfahrstraße gleich mit stellen
        const stopsHere = goal && "st" in goal && p.first.edges.some((e) => sim.g.edges[e].platform?.st === goal.st);
        if (p.first.endSig && ((!stopsHere && t.len > room(sim, p.first) - 15) || single(sim, p.first, t.len))) {
          const chain = this.chainFor(t, [p.first]);
          if (!chain) continue;
          const done: RouteDef[] = [];
          for (const d of chain) { if (sim.setRoute(d)) break; done.push(d); }
          if (done.length < chain.length) { for (const d of done.reverse()) sim.cancelRoute(d.start); continue; }
          break;
        }
        if (!sim.setRoute(p.first)) break;
      }
    }
  }

  // Fahrstraßenkette, bis der Zug ganz vor einem Signal Platz hat (oder hält bzw. ausfährt)
  chainFor(t: Train, chain: RouteDef[]): RouteDef[] | undefined {
    const sim = this.sim;
    const goal = goalOf(sim, t);
    const d = chain[chain.length - 1];
    if (!goal || !d.endSig || chain.length > 4) return undefined;
    const ps = (sim.bySig.get(d.endSig) ?? []).map((x) => ({ x, c: sim.nav.via(x, goal) })).filter((q) => isFinite(q.c)).sort((a, b) => a.c - b.c);
    for (const q of ps) {
      if (chain.some((c) => q.x.edges.some((e) => c.edges.includes(e)))) continue;
      if (sim.routeCheck(q.x)) continue;
      const next = [...chain, q.x];
      const stops = "st" in goal && q.x.edges.some((e) => sim.g.edges[e].platform?.st === goal.st);
      if (!q.x.endSig || ((stops || t.len <= room(sim, q.x) - 15) && !single(sim, q.x, t.len))) return next;
      const more = this.chainFor(t, next);
      if (more) return more;
    }
    return undefined;
  }

  private try(t: Train, f: () => string | null) {
    const l = this.lastTry.get(t.id) ?? 0;
    if (this.sim.time - l < 20) return;
    this.lastTry.set(t.id, this.sim.time);
    f();
  }
}

export type { Dir };
