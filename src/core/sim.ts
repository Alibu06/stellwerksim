import { Dir, GEdge, Graph, nextEdge, trailingOk, vEdge } from "../sim/graph";
import { Cat, RawTimetable, TripSpec, buildTrips, rng } from "../sim/timetable";
import { RouteDef, buildRoutes, explore, farNode, isExit, nearNode, sigAt } from "./routes";
import { planTracks } from "./plan";
import { Goal, Nav } from "./nav";

// ======================================================================================
// Stellwerk Sieg v2 – Kern
// Grundsatz: Belegung wird in jedem Schritt aus den Zugpositionen neu berechnet (keine Geisterbelegung),
// Züge fahren nur mit Fahrerlaubnis (Bremskurve auf den nächsten Haltepunkt), Fahrstraßen werden
// hinter dem Zugschluss abschnittsweise aufgelöst.
// ======================================================================================

export const DT = 0.5; // Simulationsschritt (s)

export interface StopState {
  st: string;
  arr: number;
  dep: number;
  track?: string; // geplantes Gleis
  announced?: boolean; // Gleisänderung vom Spieler angekündigt
  aArr?: number;
  aDep?: number;
  usedTrack?: string;
  skipped?: boolean;
}

export type Mode = "run" | "dwell" | "ready" | "turn" | "end" | "stabled" | "shuntWait";

export interface Train {
  id: number;
  trip: TripSpec;
  no: string;
  cat: Cat;
  dir: Dir;
  occ: number[]; // Kanten, Kopf zuerst
  hx: number; // Position des Zugkopfs auf der Kopfkante (Meter ab Westende)
  v: number; // m/s
  len: number;
  vmax: number; // m/s
  acc: number;
  dec: number;
  stops: StopState[];
  si: number;
  mode: Mode;
  readyAt: number;
  outDist: number;
  exiting: boolean;
  entryDelay: number;
  shunt?: number; // Rangierfahrstraße
  cap?: number; // Geschwindigkeitsbegrenzung bis Fahrstraßenende (Zs1)
  capRoute?: number;
  broken?: number; // liegengeblieben bis
  limp?: boolean; // nach Hilfe nur 40 km/h
  waitSig?: number;
  waitSince: number;
  why: string; // Grund für Halt (Anzeige)
  dStop: number;
  tfAsked?: number;
  stableAt?: string; // Bahnhof, an dem der Zug abgestellt ist
  delayNow: number; // aktuelle Verspätung (s)
  spawnedAt: number;
}

export interface RouteInst {
  id: number;
  def: RouteDef;
  state: "setting" | "set" | "used";
  ready: number;
  train: number;
  rel: number;
  maxIdx: number;
  shunt: boolean;
  zs1?: boolean;
  setAt: number;
}

export interface Msg {
  id: number;
  t: number;
  who: "tf" | "fdl" | "sys" | "me" | "zza";
  from: string;
  text: string;
  train?: number;
  acts?: { k: string; label: string; pri?: boolean }[];
  done?: boolean;
}

export type FaultKind = "weiche" | "signal" | "bue" | "wetter" | "bau" | "ol" | "zug" | "personal" | "umleitung";

export interface Fault {
  id: number;
  kind: FaultKind;
  text: string;
  from: number;
  until: number;
  edges?: number[];
  node?: number;
  sig?: number;
  train?: number;
  slow?: number;
}

export interface Settings {
  faults: Record<FaultKind, boolean>;
  simple: boolean; // Störungen nur als Sperrung mit Endzeit
  faultRate: number; // je Stunde
  neighbors: boolean;
}

export const FAULT_NAMES: Record<FaultKind, string> = {
  weiche: "Weichenstörung", signal: "Signalstörung", bue: "Bahnübergang gestört", wetter: "Unwetter",
  bau: "Baustelle / Rotte", ol: "Oberleitungsstörung", zug: "Liegengebliebener Zug", personal: "Personal fehlt", umleitung: "Umleitung",
};

export interface Weather { kind: "klar" | "bewölkt" | "Regen" | "Nebel" | "Schnee" | "Sturm"; temp: number; until: number; }

export interface Score {
  points: number;
  deps: number;
  punctual: number;
  delayMin: number; // im Bereich verursachte Verspätungsminuten
  missed: number;
  trackChanges: number;
  done: number;
  waitMin: number;
}

export interface DayStat { day: number; score: Score; }

const H = (t: number) => {
  const d = ((t % 86400) + 86400) % 86400;
  return `${String(Math.floor(d / 3600)).padStart(2, "0")}:${String(Math.floor(d / 60) % 60).padStart(2, "0")}`;
};
export const hm = H;

export class Sim {
  time: number;
  readonly defs: RouteDef[];
  readonly bySig: Map<number, RouteDef[]>;
  readonly nav: Nav;
  routes = new Map<number, RouteInst>();
  trains: Train[] = [];
  pending: TripSpec[] = [];
  queue: { def: RouteDef; at: number }[] = [];
  msgs: Msg[] = [];
  faults: Fault[] = [];
  swReady = new Map<number, number>(); // Weiche in Bewegung bis
  swFault = new Set<number>();
  sigFault = new Set<number>();
  portalBlock = new Map<string, { until: number; why: string }>();
  weather: Weather;
  score: Score = Sim.emptyScore();
  days: DayStat[] = [];
  nodeSpan = new Set<number>();
  plan = new Map<string, string>();
  stationSpan: Record<string, { min: number; max: number }> = {};
  violations: string[] = [];
  onMsg?: (m: Msg) => void;
  private nextRid = 1;
  private nextTid = 1;
  private nextMid = 1;
  private nextFid = 1;
  private loadedDays = new Set<number>();
  private rand: () => number;
  private auths = new Map<number, Auth>();

  static emptyScore(): Score { return { points: 0, deps: 0, punctual: 0, delayMin: 0, missed: 0, trackChanges: 0, done: 0, waitMin: 0 }; }

  constructor(public g: Graph, private raw: RawTimetable, private table: Record<string, string>, start: number, public settings: Settings, public seed = 17) {
    this.time = start;
    this.rand = rng(seed * 31 + Math.floor(start));
    const r = buildRoutes(g);
    this.defs = r.defs;
    this.bySig = r.bySig;
    this.nav = new Nav(g, r.defs);
    for (const e of g.edges) {
      if (!e.platform) continue;
      const sa = g.nodes[e.a].s ?? 0, sb = g.nodes[e.b].s ?? 0;
      const cur = this.stationSpan[e.platform.st] ?? { min: Infinity, max: -Infinity };
      this.stationSpan[e.platform.st] = { min: Math.min(cur.min, sa), max: Math.max(cur.max, sb) };
    }
    this.weather = { kind: "bewölkt", temp: 4, until: start + 3600 };
    this.newWeather();
    this.loadDay(Math.floor(start / 86400) - 1, start);
    this.loadDay(Math.floor(start / 86400), start);
  }

  // ---------------------------------------------------------------- Fahrplan
  private loadDay(day: number, start: number) {
    if (this.loadedDays.has(day)) return;
    this.loadedDays.add(day);
    const off = day * 86400;
    const trips = buildTrips(this.g, this.raw, this.seed + day * 101);
    for (const t of trips) {
      t.key += (day + 10) * 1000000;
      t.entryTime += off;
      for (const s of t.stops) { s.arr += off; s.dep += off; }
    }
    const pl = planTracks(this.g, trips, this.table);
    for (const [k, v] of pl) this.plan.set(k, v);
    // Fahrten, die beim Spielstart schon im Bereich wären, entfallen
    for (const t of trips) {
      if (t.turnedFrom) continue; // kommt aus einer Wende
      const first = t.entryPortal ? t.entryTime : t.stops[0].dep - 480;
      if (first < start - 300) continue;
      this.pending.push(t);
    }
    this.pending.sort((a, b) => this.firstTime(a) - this.firstTime(b));
  }

  firstTime(t: TripSpec) { return t.entryPortal ? t.entryTime + t.initialDelay : t.stops[0].dep - 480; }
  planned(trip: TripSpec, st: string) { return this.plan.get(`${trip.key}|${st}`); }

  // Ziel des Zuges ab Halt idx (Bahnsteig mit geplantem Gleis und dem Ziel danach, oder Ausfahrt)
  goalFrom(t: { stops: StopState[]; trip: TripSpec }, idx: number): Goal | null {
    const mk = (i: number, deep: boolean): Goal | null => {
      const s = t.stops[i];
      if (s) {
        const nx = deep ? mk(i + 1, false) : null;
        return { st: s.st, track: s.track, next: nx ?? undefined };
      }
      if (t.trip.exitPortal) return { portal: t.trip.exitPortal };
      return null;
    };
    return mk(idx, true);
  }

  // Kann ein Zug von Bahnsteigkante e in Richtung d sein nächstes Ziel erreichen?
  canLeave(eid: number, d: Dir, goal: Goal | null): boolean {
    if (!goal) return true;
    let e = this.g.edges[eid];
    for (let k = 0; k < 30; k++) {
      const n = farNode(e, d);
      const sid = sigAt(this.g, n, d);
      if (sid) return isFinite(Math.min(...(this.bySig.get(sid) ?? []).map((x) => this.nav.via(x, goal))));
      const ne = nextEdge(this.g, n, d);
      if (ne === undefined) return false;
      e = this.g.edges[ne];
      if (e.platform && "st" in goal && e.platform.st === goal.st) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- Hauptschleife
  advance(seconds: number) {
    let n = Math.round(seconds / DT);
    while (n-- > 0) this.step();
  }

  step() {
    const day = Math.floor((this.time + 3 * 3600) / 86400);
    if (!this.loadedDays.has(day)) this.loadDay(day, this.time);
    const prevDay = Math.floor(this.time / 86400);
    this.time += DT;
    if (Math.floor(this.time / 86400) !== prevDay) this.closeDay(prevDay);

    this.computeOcc();
    this.spawn();
    this.updateRoutes();
    this.auths.clear();
    for (const t of [...this.trains]) this.moveTrain(t);
    this.computeOcc();
    this.releaseRoutes();
    this.processQueue();
    if (Math.floor(this.time) % 5 === 0 && this.time % 1 === 0) this.slowTick();
  }

  private closeDay(day: number) {
    this.days.push({ day, score: { ...this.score } });
    this.msg("sys", "Leitstelle", `Tagesbilanz ${day + 1}. Tag: ${this.score.points} Punkte, ${this.punctuality()} % pünktlich.`);
    this.score = Sim.emptyScore();
  }

  punctuality() { return this.score.deps ? Math.round((this.score.punctual / this.score.deps) * 100) : 100; }

  // ---------------------------------------------------------------- Belegung
  computeOcc() {
    for (const e of this.g.edges) e.occ = 0;
    this.nodeSpan.clear();
    for (const t of this.trains) {
      for (let i = 0; i < t.occ.length; i++) {
        this.g.edges[t.occ[i]].occ++;
        if (i > 0) {
          const e = this.g.edges[t.occ[i]];
          this.nodeSpan.add(farNode(e, t.dir));
        }
      }
    }
  }

  // ---------------------------------------------------------------- Signale
  // Zeigt das Signal einen Fahrtbegriff?
  shows(sid: number): boolean {
    const s = this.g.signals[sid - 1];
    if (!s.route) return false;
    const r = this.routes.get(s.route);
    return !!r && r.state === "set" && !this.sigFault.has(sid);
  }

  aspect(sid: number): { main: "hp0" | "ks1" | "ks2" | "zs1" | "fahrt"; zs3?: number; zs3v?: number } {
    const s = this.g.signals[sid - 1];
    const r = s.route ? this.routes.get(s.route) : undefined;
    if (r && r.state === "set" && r.zs1) return { main: "zs1" };
    if (!this.shows(sid)) return { main: "hp0" };
    const zs3 = r!.def.vmin < 100 && r!.def.diverging ? Math.floor(r!.def.vmin / 10) : undefined;
    if (r!.def.endSig) {
      const nx = this.shows(r!.def.endSig) ? "go" : "stop";
      let zs3v: number | undefined;
      if (nx === "go") {
        const s2 = this.g.signals[r!.def.endSig - 1];
        const r2 = s2.route ? this.routes.get(s2.route) : undefined;
        if (r2 && r2.def.diverging && r2.def.vmin < 100) zs3v = Math.floor(r2.def.vmin / 10);
      }
      return { main: nx === "go" ? "ks1" : "ks2", zs3, zs3v };
    }
    if (r!.def.endBuffer) return { main: "ks2", zs3 };
    return { main: "ks1", zs3 };
  }

  // Vorsignal zeigt, was das Hauptsignal zeigen wird
  distantAspect(mainSid: number): "ks1" | "ks2" {
    return this.shows(mainSid) ? "ks1" : "ks2";
  }

  // ---------------------------------------------------------------- Fahrstraßen
  routeCheck(def: RouteDef, forShunt = false): string | null {
    const g = this.g;
    if (def.start > 0) {
      const s = g.signals[def.start - 1];
      if (s.route) return "Am Startsignal ist schon eine Fahrstraße eingestellt";
    }
    for (const eid of def.edges) {
      const e = g.edges[eid];
      if (e.closed) return `Gleis gesperrt${e.name ? ` (${e.name})` : ""}`;
      if (e.lock) return "Fahrweg ist durch eine andere Fahrstraße belegt";
      if (e.occ) return "Fahrweg ist besetzt";
    }
    for (const w of def.sw) {
      const n = g.nodes[w.n];
      if (n.swPos === w.p) continue;
      if (this.swFault.has(w.n)) return `Weiche ${n.swName} gestört, lässt sich nicht umstellen`;
      if (this.nodeSpan.has(w.n)) return `Weiche ${n.swName} ist besetzt`;
      for (const eid of [...n.east, ...n.west]) if (g.edges[eid].lock) return `Weiche ${n.swName} liegt in einer anderen Fahrstraße`;
    }
    if (def.endPortal && !forShunt) {
      const pb = this.portalBlock.get(def.endPortal);
      if (pb && pb.until > this.time) return `Nachbar nimmt keine Züge an bis ${H(pb.until)} (${pb.why})`;
    }
    return null;
  }

  setRoute(def: RouteDef, shuntTrain = 0): string | null {
    const why = this.routeCheck(def, !!shuntTrain);
    if (why) return why;
    const id = this.nextRid++;
    let moved = false;
    for (const w of def.sw) {
      const n = this.g.nodes[w.n];
      if (n.swPos !== w.p) { n.swPos = w.p; this.swReady.set(w.n, this.time + 3); moved = true; }
    }
    for (const eid of def.edges) this.g.edges[eid].lock = id;
    const r: RouteInst = { id, def, state: "setting", ready: this.time + (moved ? 4 : 1.5), train: shuntTrain, rel: 0, maxIdx: -1, shunt: !!shuntTrain, setAt: this.time };
    this.routes.set(id, r);
    if (def.start > 0) this.g.signals[def.start - 1].route = id;
    this.queue = this.queue.filter((q) => q.def.start !== def.start || def.start < 0);
    return null;
  }

  // Fahrstraße vom Signal sid zum Ziel (Signal-ID oder Ausfahrt-Code); wählt den direktesten freien Weg
  findDefs(sid: number, target: number | string): RouteDef[] {
    const list = (this.bySig.get(sid) ?? []).filter((d) => (typeof target === "number" ? d.endSig === target : d.endPortal === target || `B${d.endBuffer}` === target));
    return list.sort((a, b) => Number(a.diverging) - Number(b.diverging) || a.len - b.len);
  }

  setRouteTo(sid: number, target: number | string): string | null {
    const defs = this.findDefs(sid, target);
    if (!defs.length) return "Dorthin gibt es keine Fahrstraße";
    let first: string | null = null;
    for (const d of defs) {
      const why = this.setRoute(d);
      if (!why) return null;
      first ??= why;
    }
    return first;
  }

  queueRoute(def: RouteDef): string | null {
    if (this.queue.some((q) => q.def.start === def.start)) return "Am Signal ist schon eine Fahrstraße vorgemerkt";
    this.queue.push({ def, at: this.time });
    return null;
  }

  unqueue(sid: number) { this.queue = this.queue.filter((q) => q.def.start !== sid); }

  private processQueue() {
    if (!this.queue.length) return;
    for (const q of [...this.queue]) {
      if (this.g.signals[q.def.start - 1].route) continue;
      if (!this.routeCheck(q.def)) this.setRoute(q.def);
    }
  }

  // Fahrstraße zurücknehmen. Geht nicht, wenn ein Zug schon darin fährt oder nicht mehr vor dem Signal halten kann.
  cancelRoute(sid: number): string | null {
    const s = this.g.signals[sid - 1];
    if (!s.route) { this.unqueue(sid); return null; }
    const r = this.routes.get(s.route)!;
    if (r.state === "used") return "Der Zug fährt schon in der Fahrstraße, sie löst sich hinter ihm selbst auf";
    for (const t of this.trains) {
      const a = this.auths.get(t.id) ?? this.auth(t);
      if (a.passed.has(r.id) && t.v > 0.5) {
        const dSig = this.distToNode(t, s.node);
        const need = (t.v * t.v) / (2 * t.dec) + 5;
        if (dSig !== undefined && dSig < need) return `${t.no} ist zu nah am Signal und kann nicht mehr halten`;
      }
    }
    this.dropRoute(r);
    return null;
  }

  private dropRoute(r: RouteInst) {
    for (const eid of r.def.edges) if (this.g.edges[eid].lock === r.id) this.g.edges[eid].lock = 0;
    if (r.def.start > 0) {
      const s = this.g.signals[r.def.start - 1];
      if (s.route === r.id) s.route = 0;
    }
    this.routes.delete(r.id);
  }

  private updateRoutes() {
    for (const r of this.routes.values()) {
      if (r.state === "setting") {
        const swOk = r.def.sw.every((w) => (this.swReady.get(w.n) ?? 0) <= this.time);
        if (swOk && this.time >= r.ready) r.state = "set";
      }
    }
  }

  // Fahrstraßen hinter dem Zug auflösen
  private releaseRoutes() {
    const headEdge = new Map<number, Train>();
    for (const t of this.trains) headEdge.set(t.occ[0], t);
    for (const r of [...this.routes.values()]) {
      if (r.state === "set" || (r.shunt && r.state !== "setting")) {
        // Zug fährt in die Fahrstraße ein: Signal fällt in Halt
        const t = headEdge.get(r.def.edges[0]);
        if (t && t.dir === r.def.dir && (!r.shunt || t.id === r.train) && r.state === "set") {
          r.state = "used";
          r.train = t.id;
          r.maxIdx = 0;
          if (r.def.start > 0) this.g.signals[r.def.start - 1].route = 0;
          if (r.zs1) { t.cap = 40 / 3.6; t.capRoute = r.id; }
        }
      }
      if (r.state !== "used") continue;
      const t = this.trains.find((x) => x.id === r.train);
      if (t) {
        const hi = r.def.edges.indexOf(t.occ[0]);
        if (hi >= 0) r.maxIdx = Math.max(r.maxIdx, hi);
        else if (!t.occ.some((e) => r.def.edges.includes(e))) r.maxIdx = r.def.edges.length;
        else if (t.dir === r.def.dir) r.maxIdx = Math.max(r.maxIdx, this.maxIdxInRoute(t, r));
      } else r.maxIdx = r.def.edges.length;
      while (r.rel < r.def.edges.length) {
        const e = this.g.edges[r.def.edges[r.rel]];
        if (e.occ || r.rel >= r.maxIdx) break;
        if (e.lock === r.id) e.lock = 0;
        r.rel++;
      }
      // letzter Abschnitt: frei, wenn der Zug ihn verlassen hat
      if (r.rel === r.def.edges.length - 1 && r.maxIdx >= r.def.edges.length) {
        const e = this.g.edges[r.def.edges[r.rel]];
        if (!e.occ) { if (e.lock === r.id) e.lock = 0; r.rel++; }
      }
      if (r.rel >= r.def.edges.length) this.dropRoute(r);
    }
  }

  private maxIdxInRoute(t: Train, r: RouteInst) {
    let m = -1;
    for (const e of t.occ) m = Math.max(m, r.def.edges.indexOf(e));
    return m;
  }

  // ---------------------------------------------------------------- Weichen, Sperrungen, La
  throwSwitch(n: number): string | null {
    const node = this.g.nodes[n];
    if (node.swSide === undefined) return "Keine Weiche";
    if (this.swFault.has(n)) return `Weiche ${node.swName} ist gestört`;
    if (this.nodeSpan.has(n)) return `Weiche ${node.swName} ist besetzt`;
    for (const eid of [...node.east, ...node.west]) {
      const e = this.g.edges[eid];
      if (e.lock) return `Weiche ${node.swName} liegt in einer Fahrstraße`;
    }
    node.swPos = node.swPos ? 0 : 1;
    this.swReady.set(n, this.time + 3);
    return null;
  }

  toggleClosure(eid: number): string | null {
    const e = this.g.edges[eid];
    if (!e.closed && e.lock) return "Gleis liegt in einer Fahrstraße";
    e.closed = !e.closed;
    (e as any).byPlayer = e.closed;
    return null;
  }

  setLa(eid: number, v: number): string | null {
    const e = this.g.edges[eid];
    e.slow = v > 0 ? v : undefined;
    return null;
  }

  giveZs1(sid: number): string | null {
    const s = this.g.signals[sid - 1];
    if (!this.sigFault.has(sid)) return "Das Signal ist nicht gestört, Ersatzsignal nicht nötig";
    if (!s.route) return "Erst die Fahrstraße einstellen, dann Ersatzsignal geben";
    const r = this.routes.get(s.route)!;
    if (r.state !== "set") return "Fahrstraße wird noch eingestellt";
    r.zs1 = true;
    return null;
  }

  // ---------------------------------------------------------------- Züge einsetzen
  private spawn() {
    let i = 0;
    while (i < this.pending.length && this.firstTime(this.pending[i]) <= this.time) {
      const trip = this.pending[i];
      const ok = trip.entryPortal ? this.spawnPortal(trip) : this.spawnPlatform(trip);
      if (ok === "wait") i++;
      else { this.pending.splice(i, 1); }
      if (i > 40) break;
    }
  }

  private makeTrain(trip: TripSpec, dir: Dir, occ: number[], hx: number): Train {
    const t: Train = {
      id: this.nextTid++, trip, no: trip.no, cat: trip.cat, dir, occ, hx, v: 0, len: trip.len,
      vmax: trip.vmax / 3.6, acc: trip.acc, dec: trip.dec,
      stops: trip.stops.map((s) => ({ st: s.st, arr: s.arr, dep: s.dep, track: this.planned(trip, s.st) })),
      si: 0, mode: "run", readyAt: 0, outDist: 0, exiting: false, entryDelay: 0, waitSince: 0, why: "", dStop: 0, delayNow: 0,
      spawnedAt: this.time,
    };
    this.trains.push(t);
    return t;
  }

  private spawnPortal(trip: TripSpec): "ok" | "wait" {
    const p = this.g.portals[trip.entryPortal!];
    const n = this.g.nodes[p.inNode];
    const dir = p.dir;
    // eingleisiges Streckenende: erst kreuzen lassen, wenn ein Zug von hier gleich dorthin ausfahren will
    if (p.inNode === p.outNode && this.trains.some((t) => t.trip.exitPortal === trip.entryPortal && !t.exiting && t.mode !== "stabled" && (t.stops.length === 0 || t.stops[t.stops.length - 1].dep - this.time < 900))) return "wait";
    const first = (dir > 0 ? n.east : n.west)[0];
    // Strecke bis zum ersten Signal muss frei sein
    let eid: number | undefined = first, guard = 0;
    while (eid !== undefined && guard++ < 30) {
      const e = this.g.edges[eid];
      if (e.occ || e.lock || e.closed) return "wait";
      const m = farNode(e, dir);
      if (sigAt(this.g, m, dir)) break;
      eid = nextEdge(this.g, m, dir);
    }
    const e = this.g.edges[first];
    const t = this.makeTrain(trip, dir, [first], dir > 0 ? 1 : e.len - 1);
    t.entryDelay = Math.max(0, this.time - trip.entryTime);
    const a = this.auth(t);
    t.v = Math.min(t.vmax, vEdge(e) / 3.6, Math.sqrt(2 * t.dec * Math.max(0, a.d - 30)), 100 / 3.6);
    this.computeOcc();
    return "ok";
  }

  // Zug beginnt im Bereich: steht am Bahnsteig bereit (oder kommt aus dem Abstellgleis)
  private spawnPlatform(trip: TripSpec): "ok" | "wait" {
    const st = trip.stops[0].st;
    // abgestellter Zug derselben Gattung vorhanden? Dann Bereitstellung durch Rangierfahrt
    const stab = this.trains.find((x) => x.mode === "stabled" && x.stableAt === st && x.cat === trip.cat && !(x as any).reserved);
    if (stab) {
      (stab as any).reserved = trip.key;
      stab.trip = trip; stab.no = trip.no;
      stab.stops = trip.stops.map((s) => ({ st: s.st, arr: s.arr, dep: s.dep, track: this.planned(trip, s.st) }));
      stab.si = 0;
      stab.mode = "shuntWait";
      this.askProvide(stab);
      return "ok";
    }
    const want = this.planned(trip, st);
    const plats = this.g.edges.filter((e) => e.platform?.st === st && !e.occ && !e.lock && !e.closed);
    plats.sort((a, b) => Number(b.platform!.track === want) - Number(a.platform!.track === want) || Number(b.pref === trip.dir) - Number(a.pref === trip.dir));
    const goal = this.goalFrom({ stops: trip.stops.map((s) => ({ ...s, track: this.planned(trip, s.st) })), trip }, 1);
    for (const e of plats) {
      if (!this.canLeave(e.id, trip.dir, goal)) continue;
      const hx = trip.dir > 0 ? Math.max(1, e.len - 10) : Math.min(e.len - 1, 10);
      // Zug muss hinter dem Kopf Platz haben (Zugschluss in freien, nicht verschlossenen Gleisen)
      const trail = this.trailFor(e.id, trip.dir, hx, trip.len);
      if (!trail) continue;
      const t = this.makeTrain(trip, trip.dir, trail, hx);
      t.mode = "dwell";
      t.stops[0].aArr = this.time;
      t.stops[0].usedTrack = e.platform!.track;
      if (e.platform!.track !== t.stops[0].track) t.stops[0].track = e.platform!.track;
      t.readyAt = Math.max(trip.stops[0].dep, this.time + 60);
      this.computeOcc();
      return "ok";
    }
    if (this.time > this.firstTime(trip) + 1800) return "ok"; // fällt aus
    return "wait";
  }

  // Kanten hinter einem Kopf bei (eid, hx) für einen Zug der Länge len; undefined, wenn kein Platz
  private trailFor(eid: number, dir: Dir, hx: number, len: number): number[] | undefined {
    const out = [eid];
    const e0 = this.g.edges[eid];
    let cov = dir > 0 ? hx : e0.len - hx;
    let cur = e0;
    let guard = 0;
    while (cov < len && guard++ < 20) {
      const n = nearNode(cur, dir);
      const back = nextEdge(this.g, n, (-dir) as Dir);
      if (back === undefined) return undefined;
      const e = this.g.edges[back];
      if (e.occ || e.lock || e.closed) return undefined;
      if (this.g.nodes[n].swSide !== undefined && !trailingOk(this.g, n, back) && (dir > 0 ? this.g.nodes[n].west : this.g.nodes[n].east).length > 1) return undefined;
      out.push(back);
      cov += e.len;
      cur = e;
    }
    return out;
  }

  // ---------------------------------------------------------------- Fahrerlaubnis
  auth(t: Train): Auth {
    const g = this.g;
    const lims: [number, number][] = [];
    const passed = new Set<number>();
    const own = (lock: number) => lock === 0 || passed.has(lock) || this.routes.get(lock)?.train === t.id;
    let e = g.edges[t.occ[0]];
    if (t.exiting) return { d: Infinity, why: "exit", lims, passed };
    let d = t.dir > 0 ? e.len - t.hx : t.hx;
    const ps = this.stopPos(t, e);
    if (ps !== undefined) {
      const ds = t.dir > 0 ? ps - t.hx : t.hx - ps;
      return { d: Math.max(0, ds), why: "stop", edge: e.id, lims, passed };
    }
    const shuntR = t.shunt ? this.routes.get(t.shunt) : undefined;
    if (shuntR && shuntR.def.edges[shuntR.def.edges.length - 1] === e.id) return { d: Math.max(0, d - 10), why: "shuntEnd", lims, passed };
    const horizon = (t.vmax * t.vmax) / (2 * t.dec) + 600;
    let n = farNode(e, t.dir);
    let from = e.id;
    for (let k = 0; k < 300; k++) {
      if (d > horizon) return { d, why: "free", lims, passed };
      if (!shuntR && isExit(g, n, t.dir)) return { d: Infinity, why: "exit", lims, passed };
      const ne = nextEdge(g, n, t.dir);
      const inShunt = shuntR && ne !== undefined && shuntR.def.edges.includes(ne);
      const sid = sigAt(g, n, t.dir);
      if (sid && !inShunt) {
        const s = g.signals[sid - 1];
        const r = s.route ? this.routes.get(s.route) : undefined;
        if (r && r.state === "set" && (this.shows(sid) || r.zs1)) {
          passed.add(r.id);
          if (r.zs1) lims.push([d, 40 / 3.6]);
        } else return { d, why: "sig", sig: sid, lims, passed };
      }
      if (g.nodes[n].buffer) return { d: Math.max(0, d - 5), why: "buf", lims, passed };
      if (ne === undefined) return { d: Math.max(0, d - 5), why: "end", lims, passed };
      if ((this.swReady.get(n) ?? 0) > this.time) return { d: Math.max(0, d - 10), why: "sw", lims, passed };
      if (!trailingOk(g, n, from)) return { d: Math.max(0, d - 10), why: "sw", lims, passed };
      const ee = g.edges[ne];
      if (ee.occ) return { d: Math.max(0, d - 15), why: "occ", edge: ne, lims, passed };
      if (ee.closed) return { d: Math.max(0, d - 10), why: "closed", edge: ne, lims, passed };
      if (!own(ee.lock)) return { d: Math.max(0, d - 10), why: "lock", edge: ne, lims, passed };
      if (!shuntR && ee.lock === 0 && !passed.size && !this.routes.get(e.lock)?.train) {
        // frei, aber ohne Fahrstraße: nur bis vor das nächste Signal (Einfahrt vom Streckenende)
      }
      lims.push([d, vEdge(ee) / 3.6]);
      const p2 = this.stopPos(t, ee);
      if (p2 !== undefined) return { d: d + (t.dir > 0 ? p2 : ee.len - p2), why: "stop", edge: ne, lims, passed };
      if (shuntR && shuntR.def.edges[shuntR.def.edges.length - 1] === ne) return { d: d + ee.len - (g.nodes[farNode(ee, t.dir)].buffer ? 5 : 10), why: "shuntEnd", lims, passed };
      d += ee.len;
      from = ne;
      e = ee;
      n = farNode(ee, t.dir);
    }
    return { d, why: "free", lims, passed };
  }

  // Haltepunkt auf Kante e für den nächsten Halt des Zuges (x ab Westende) oder undefined
  stopPos(t: Train, e: GEdge): number | undefined {
    if (t.mode !== "run" || t.shunt) return undefined;
    const s = t.stops[t.si];
    if (!s || !e.platform || e.platform.st !== s.st) return undefined;
    const m = Math.min(10, e.len * 0.1);
    return t.dir > 0 ? e.len - m : m;
  }

  distToNode(t: Train, node: number): number | undefined {
    let e = this.g.edges[t.occ[0]];
    let d = t.dir > 0 ? e.len - t.hx : t.hx;
    let n = farNode(e, t.dir);
    for (let k = 0; k < 60; k++) {
      if (n === node) return d;
      const ne = nextEdge(this.g, n, t.dir);
      if (ne === undefined) return undefined;
      e = this.g.edges[ne];
      d += e.len;
      n = farNode(e, t.dir);
      if (d > 20000) return undefined;
    }
    return undefined;
  }

  // ---------------------------------------------------------------- Fahren
  private moveTrain(t: Train) {
    if (t.mode === "stabled" || t.mode === "shuntWait") { t.v = 0; return; }
    if (t.mode === "dwell" || t.mode === "turn" || t.mode === "end") { t.v = 0; t.waitSince = 0; t.why = t.mode === "dwell" ? "hält" : t.mode === "turn" ? "wendet" : "endet"; this.dwellLogic(t); return; }
    const a = this.auth(t);
    this.auths.set(t.id, a);
    t.dStop = a.d;
    if (t.broken && t.broken > this.time) { t.v = Math.max(0, t.v - t.dec * 1.5 * DT); t.why = "liegengeblieben"; if (t.v === 0) return; }
    // Selbstblock: Blocksignal vor dem Zug stellt sich selbst
    if (a.why === "sig" && a.sig) {
      const s = this.g.signals[a.sig - 1];
      if (s.kind === "block" && !s.route) {
        for (const d of this.bySig.get(s.id) ?? []) if (!this.setRoute(d)) break;
      }
    }
    const wf = this.weatherBrake();
    const b = t.dec * wf;
    let vNow = t.vmax;
    for (const eid of t.occ) vNow = Math.min(vNow, vEdge(this.g.edges[eid]) / 3.6);
    if (t.shunt) vNow = Math.min(vNow, 25 / 3.6);
    if (t.limp) vNow = Math.min(vNow, 40 / 3.6);
    if (t.cap) {
      if (t.capRoute && this.routes.get(t.capRoute)?.def.edges.includes(t.occ[0])) vNow = Math.min(vNow, t.cap);
      else { t.cap = undefined; t.capRoute = undefined; }
    }
    let vAllow = Math.min(vNow, Math.sqrt(2 * b * Math.max(0, a.d)));
    for (const [dl, vl] of a.lims) vAllow = Math.min(vAllow, Math.sqrt(vl * vl + 2 * b * Math.max(0, dl)));
    if (t.mode === "ready" && t.v === 0 && a.d < 1) vAllow = 0;
    const acc = t.acc * (this.weather.kind === "Schnee" ? 0.8 : 1);
    if (t.v < vAllow) t.v = Math.min(vAllow, t.v + acc * DT);
    else t.v = vAllow;
    let ds = Math.min(t.v * DT, a.d);
    if (a.d - ds < 0.3 && t.v < 1.2 && a.why !== "exit" && a.why !== "free") { ds = a.d; t.v = 0; }
    if (ds > 0) {
      if (t.mode === "ready") this.departed(t);
      this.advanceHead(t, ds);
    }
    if (!this.trains.includes(t)) return;
    // Halt erreicht?
    if (t.v === 0) {
      if (a.why === "stop" && a.d - ds < 0.6 && t.mode === "run") this.arrive(t);
      else if (a.why === "shuntEnd" && t.shunt) this.shuntArrived(t);
    }
    // Wartegrund
    const md = t.mode as Mode;
    if (md === "dwell" || md === "turn" || md === "end" || md === "stabled") return;
    if (t.v === 0) {
      if (!t.waitSince) t.waitSince = this.time;
      t.waitSig = a.why === "sig" ? a.sig : undefined;
      t.why = a.why === "sig" ? `wartet vor Signal ${this.g.signals[a.sig! - 1].name}` : a.why === "occ" ? "wartet: Gleis vor ihm besetzt" : a.why === "sw" ? "wartet: Weiche läuft um" : a.why === "closed" ? "wartet: Gleis gesperrt" : a.why === "lock" ? "wartet: Fahrweg verschlossen" : t.mode === "ready" ? "abfahrbereit" : a.why === "buf" ? "steht am Prellbock" : "steht";
      if (a.why === "sig" && this.time - t.waitSince >= 60 && (this.time - t.waitSince) % 60 < DT) {
        const s = this.g.signals[a.sig! - 1];
        if (s.kind === "main") { this.score.waitMin++; this.score.points -= 1; }
      }
    } else { t.waitSince = 0; t.waitSig = undefined; t.why = t.mode === "ready" ? "abfahrbereit" : ""; }
    if (a.why === "sig" && t.v === 0 && this.time - (t.waitSince || this.time) > 120 && !t.tfAsked) this.tfAtSignal(t, a.sig!);
  }

  private advanceHead(t: Train, ds: number) {
    const g = this.g;
    let guard = 0;
    while (ds > 1e-9 && guard++ < 50) {
      if (t.exiting) { t.outDist += ds; break; }
      const e = g.edges[t.occ[0]];
      const rem = t.dir > 0 ? e.len - t.hx : t.hx;
      if (ds <= rem) { t.hx += t.dir * ds; ds = 0; break; }
      t.hx = t.dir > 0 ? e.len : 0;
      ds -= rem;
      const n = farNode(e, t.dir);
      if (!t.shunt && isExit(g, n, t.dir)) { t.exiting = true; t.outDist += ds; ds = 0; break; }
      const ne = nextEdge(g, n, t.dir);
      if (ne === undefined) { this.violation(`${t.no} fährt über Gleisende`); ds = 0; break; }
      // Sicherheitsprüfung: Signal am Knoten muss Fahrt zeigen (oder Rangierfahrt)
      const sid = sigAt(g, n, t.dir);
      if (sid && !(t.shunt && this.routes.get(t.shunt)?.def.edges.includes(ne))) {
        const s = g.signals[sid - 1];
        const r = s.route ? this.routes.get(s.route) : undefined;
        if (!r || r.state !== "set") this.violation(`${t.no} hat Signal ${s.name} in Haltstellung überfahren`);
      }
      if (!trailingOk(g, n, e.id)) this.violation(`${t.no} hat Weiche ${g.nodes[n].swName} aufgefahren`);
      t.occ.unshift(ne);
      t.hx = t.dir > 0 ? 0 : g.edges[ne].len;
      this.passedStations(t);
    }
    this.trimTrail(t);
  }

  private trimTrail(t: Train) {
    const need = t.len - t.outDist;
    if (need <= 0) { this.leave(t); return; }
    const e0 = this.g.edges[t.occ[0]];
    let cov = t.exiting ? e0.len : t.dir > 0 ? t.hx : e0.len - t.hx;
    let keep = 1;
    while (keep < t.occ.length && cov < need) { cov += this.g.edges[t.occ[keep]].len; keep++; }
    if (keep < t.occ.length) t.occ.length = keep;
  }

  // Zugschluss: Kante und Position (x ab Westende)
  tail(t: Train): { e: number; x: number } {
    const need = Math.max(0, t.len - t.outDist);
    const e0 = this.g.edges[t.occ[0]];
    let cov = t.exiting ? e0.len : t.dir > 0 ? t.hx : e0.len - t.hx;
    if (t.occ.length === 1) {
      const x = t.dir > 0 ? Math.max(0, t.hx - need) : Math.min(e0.len, t.hx + need);
      return { e: t.occ[0], x };
    }
    for (let i = 1; i < t.occ.length; i++) {
      const e = this.g.edges[t.occ[i]];
      if (cov + e.len >= need || i === t.occ.length - 1) {
        const part = Math.min(e.len, need - cov);
        return { e: e.id, x: t.dir > 0 ? e.len - part : part };
      }
      cov += e.len;
    }
    return { e: t.occ[0], x: t.hx };
  }

  private reverse(t: Train) {
    const tl = this.tail(t);
    const trailComplete = this.coverLen(t) >= t.len - 0.5;
    if (!trailComplete) return false;
    t.occ = t.occ.slice(0, t.occ.indexOf(tl.e) + 1).reverse();
    t.hx = tl.x;
    t.dir = (-t.dir) as Dir;
    t.v = 0;
    return true;
  }

  private coverLen(t: Train) {
    const e0 = this.g.edges[t.occ[0]];
    let cov = t.dir > 0 ? t.hx : e0.len - t.hx;
    for (let i = 1; i < t.occ.length; i++) cov += this.g.edges[t.occ[i]].len;
    return cov;
  }

  headS(t: Train): number {
    const e = this.g.edges[t.occ[0]];
    const sa = this.g.nodes[e.a].s ?? 0, sb = this.g.nodes[e.b].s ?? 0;
    return sa + ((sb - sa) * t.hx) / e.len;
  }

  // Halt ausgelassen? (Zug ist an den Bahnsteigen seines nächsten Halts vorbeigefahren)
  private passedStations(t: Train) {
    if (t.mode !== "run" || t.shunt) return;
    const s = t.stops[t.si];
    if (!s) return;
    const sp = this.stationSpan[s.st];
    if (!sp) return;
    const hs = this.headS(t);
    if ((t.dir > 0 && hs > sp.max + 40) || (t.dir < 0 && hs < sp.min - 40)) {
      s.skipped = true;
      this.score.missed++;
      this.score.points -= 15;
      this.msg("tf", t.no, `Ich bin an ${this.stName(s.st)} vorbeigeleitet worden – kein Bahnsteig. Halt fällt aus.`, t.id);
      t.si++;
    }
  }

  private leave(t: Train) {
    this.trains = this.trains.filter((x) => x !== t);
    const delay = this.trainDelay(t);
    this.finishTrip(t, delay);
    this.computeOcc();
  }

  private finishTrip(t: Train, exitDelay: number) {
    this.score.done++;
    this.score.points += 5;
    const own = Math.max(0, exitDelay - t.entryDelay);
    this.score.delayMin += Math.round(own / 60);
    this.score.points -= Math.floor(own / 120);
  }

  trainDelay(t: Train): number {
    // letzte bekannte Verspätung: Abfahrt am letzten Halt bzw. Plan-Ausfahrt
    for (let i = t.stops.length - 1; i >= 0; i--) {
      const s = t.stops[i];
      if (s.aDep !== undefined) return s.aDep - s.dep;
      if (s.aArr !== undefined) return s.aArr - s.arr;
    }
    return t.entryDelay;
  }

  // ---------------------------------------------------------------- Halt, Wende, Abstellen
  private arrive(t: Train) {
    const s = t.stops[t.si];
    const e = this.g.edges[t.occ[0]];
    s.aArr = this.time;
    s.usedTrack = e.platform?.track;
    if (s.track && s.usedTrack && s.usedTrack !== s.track) {
      this.score.trackChanges++;
      if (!s.announced) {
        this.score.points -= 3;
        this.msg("zza", this.stName(s.st), `Gleisänderung: ${t.no} nach ${t.trip.to} fährt heute auf Gleis ${s.usedTrack} statt ${s.track} ein.`);
      }
    }
    const last = t.si === t.stops.length - 1 && !t.trip.exitPortal;
    if (last) {
      if (t.trip.turnInto) { t.mode = "turn"; t.readyAt = this.time + (t.trip.turnInto.dir !== t.dir ? 150 : 30); }
      else { t.mode = "end"; t.readyAt = this.time + 120; this.askStable(t); }
      s.aDep = s.aArr;
      this.depScore(t, s, true);
      return;
    }
    t.mode = "dwell";
    t.readyAt = Math.max(s.dep, this.time + this.minDwell(s.st, t.cat));
  }

  minDwell(st: string, cat: Cat) {
    const h = (((this.time % 86400) + 86400) % 86400) / 3600;
    const peak = (h >= 6.5 && h < 9) || (h >= 15.5 && h < 18.5) ? 1 : h >= 9 && h < 15.5 ? 0.6 : h >= 18.5 && h < 21 ? 0.45 : 0.25;
    const size = ["TR", "SB"].includes(st) ? 60 : ["HN", "AU", "BZ", "PW", "SP", "EI", "WI"].includes(st) ? 35 : 20;
    return Math.round(20 + size * peak * (cat === "ICE" ? 1.5 : 1));
  }

  private dwellLogic(t: Train) {
    if (this.time < t.readyAt) return;
    if (t.mode === "dwell") {
      if (t.broken && t.broken > this.time) return;
      t.mode = "ready";
      const s = t.stops[t.si];
      // Abfahrbereit melden, wenn das Ausfahrsignal Halt zeigt
      const a = this.auth(t);
      if (a.why === "sig" && a.d < 200) {
        this.msg("tf", t.no, `${t.no} in ${this.stName(s.st)} Gleis ${s.usedTrack ?? "?"} abfahrbereit.`, t.id);
      }
      return;
    }
    if (t.mode === "turn") {
      const nx = t.trip.turnInto!;
      if (nx.dir !== t.dir && !this.reverse(t)) { t.readyAt = this.time + 30; return; }
      this.finishTrip(t, this.trainDelay(t));
      t.trip = nx; t.no = nx.no;
      t.stops = nx.stops.map((s) => ({ st: s.st, arr: s.arr, dep: s.dep, track: this.planned(nx, s.st) }));
      t.si = 0;
      t.entryDelay = 0;
      t.tfAsked = undefined;
      const e = this.g.edges[t.occ[0]];
      const s0 = t.stops[0];
      if (s0.st === e.platform?.st || this.g.edges[t.occ[t.occ.length - 1]].platform?.st === s0.st) {
        s0.aArr = this.time;
        s0.usedTrack = e.platform?.track ?? this.g.edges[t.occ[t.occ.length - 1]].platform?.track;
        if (s0.track && s0.usedTrack && s0.track !== s0.usedTrack) s0.track = s0.usedTrack;
        t.mode = "dwell";
        t.readyAt = Math.max(s0.dep, this.time + 60);
      } else t.mode = "run";
      return;
    }
    if (t.mode === "end") {
      // ohne Abstellmöglichkeit: Zug wird nach kurzer Zeit abgestellt und verlässt die Anlage
      if (!this.stableTargets(t).length && this.time > t.readyAt) {
        this.removeQuiet(t);
      } else if (this.time > t.readyAt + 1800) {
        this.msg("tf", t.no, `Ich stehe seit 30 Minuten in ${this.stName(t.stops[t.stops.length - 1].st)} und warte auf die Rangierfahrt ins Abstellgleis.`, t.id);
        t.readyAt = this.time;
      }
    }
  }

  private removeQuiet(t: Train) {
    this.trains = this.trains.filter((x) => x !== t);
    this.finishTrip(t, this.trainDelay(t));
    this.computeOcc();
  }

  private departed(t: Train) {
    const s = t.stops[t.si];
    if (s) {
      s.aDep = this.time;
      this.depScore(t, s, false);
    }
    t.si++;
    t.mode = "run";
    t.tfAsked = undefined;
  }

  private depScore(t: Train, s: StopState, arrivalOnly: boolean) {
    const late = arrivalOnly ? (s.aArr! - s.arr) : (s.aDep! - s.dep);
    this.score.deps++;
    if (late < 180) { this.score.punctual++; this.score.points += 3; }
    t.delayNow = late;
  }

  // Abstellgleise in der Nähe, die der Zug ohne Sägefahrt erreicht
  stableTargets(t: Train): { def: RouteDef; name: string; dirChange: boolean }[] {
    const out: { def: RouteDef; name: string; dirChange: boolean }[] = [];
    for (const d of [t.dir, -t.dir] as Dir[]) {
      const startNode = d === t.dir ? farNode(this.g.edges[t.occ[0]], d) : nearNode(this.g.edges[this.tail(t).e], d);
      const paths = explore(this.g, startNode, d, (m, edges) => {
        const last = this.g.edges[edges[edges.length - 1]];
        if (last.name && /Abstell|Gleis 3[12]|Gbf/.test(last.name)) {
          const nx = nextEdge(this.g, m, d);
          const nb = this.g.nodes[m];
          if (nb.buffer || nx === undefined || this.g.edges[nx].name !== last.name) return "end";
          const opts = d > 0 ? nb.east : nb.west;
          if (opts.length > 1) return "end";
          return "go";
        }
        if (this.g.nodes[m].portal) return "dead";
        if (edges.length > 14) return "dead";
        return "go";
      }, 2500);
      for (const p of paths) {
        const last = this.g.edges[p.edges[p.edges.length - 1]];
        let run = 0;
        for (let i = p.edges.length - 1; i >= 0 && this.g.edges[p.edges[i]].name === last.name; i--) run += this.g.edges[p.edges[i]].len;
        if (run < t.len + 15) continue;
        const def: RouteDef = { id: -1, start: -1, dir: d, edges: p.edges, sw: p.sw, len: 0, vmin: 25, diverging: true };
        out.push({ def, name: last.name!, dirChange: d !== t.dir });
      }
    }
    // pro Gleisname nur der kürzeste Weg
    const best = new Map<string, { def: RouteDef; name: string; dirChange: boolean }>();
    for (const o of out) { const b = best.get(o.name); if (!b || o.def.edges.length < b.def.edges.length) best.set(o.name, o); }
    return [...best.values()];
  }

  private askStable(t: Train) {
    const tg = this.stableTargets(t);
    const st = t.stops[t.stops.length - 1].st;
    if (!tg.length) {
      this.msg("tf", t.no, `${t.no} endet in ${this.stName(st)}. Ich rüste auf und fahre in ca. 2 Minuten zur Abstellung.`, t.id);
      return;
    }
    this.msg("tf", t.no, `${t.no} endet in ${this.stName(st)}. Wohin soll ich abstellen?`, t.id, tg.map((x, i) => ({ k: `stable:${t.id}:${x.name}`, label: x.name, pri: i === 0 })));
  }

  // Rangierfahrt ins Abstellgleis
  stable(trainId: number, name?: string): string | null {
    const t = this.trains.find((x) => x.id === trainId);
    if (!t || t.mode !== "end") return "Zug wartet nicht auf Abstellung";
    const tg = this.stableTargets(t).filter((x) => !name || x.name === name);
    let why: string | null = "Kein Abstellgleis erreichbar";
    for (const x of tg) {
      const w = this.routeCheck(x.def, true);
      if (w) { why = w; continue; }
      if (x.dirChange && !this.reverse(t)) { why = "Zug kann nicht umsetzen"; continue; }
      this.setRoute(x.def, t.id);
      const r = [...this.routes.values()].find((q) => q.train === t.id && q.shunt && q.state === "setting")!;
      t.shunt = r.id;
      t.mode = "run";
      (t as any).shuntGoal = "stable";
      t.stableAt = this.nearStation(this.g.nodes[this.g.edges[x.def.edges[x.def.edges.length - 1]].a].s ?? 0);
      return null;
    }
    return why;
  }

  private shuntArrived(t: Train) {
    const r = this.routes.get(t.shunt!);
    if (r) { r.maxIdx = r.def.edges.length; }
    t.shunt = undefined;
    if ((t as any).shuntGoal === "stable") {
      t.mode = "stabled";
      (t as any).reserved = undefined;
      this.msg("tf", t.no, `${t.no} steht im Abstellgleis. Feierabend.`, t.id);
      t.no = `${t.cat === "S" ? "S-Bahn" : t.cat} (abgestellt)`;
    } else if ((t as any).shuntGoal === "provide") {
      const e = this.g.edges[t.occ[0]];
      const s0 = t.stops[0];
      if (t.dir !== t.trip.dir) this.reverse(t);
      s0.aArr = this.time;
      s0.usedTrack = e.platform?.track;
      t.mode = "dwell";
      t.readyAt = Math.max(s0.dep, this.time + 60);
    }
    (t as any).shuntGoal = undefined;
  }

  provideTargets(t: Train): { def: RouteDef; track: string; dirChange: boolean }[] {
    const st = t.stops[0].st;
    const out: { def: RouteDef; track: string; dirChange: boolean }[] = [];
    for (const d of [t.dir, -t.dir] as Dir[]) {
      const startNode = d === t.dir ? farNode(this.g.edges[t.occ[0]], d) : nearNode(this.g.edges[this.tail(t).e], d);
      const paths = explore(this.g, startNode, d, (m, edges) => {
        const last = this.g.edges[edges[edges.length - 1]];
        if (last.platform?.st === st) return "end";
        if (this.g.nodes[m].portal || this.g.nodes[m].buffer || edges.length > 14) return "dead";
        return "go";
      }, 2500);
      for (const p of paths) {
        const last = this.g.edges[p.edges[p.edges.length - 1]];
        out.push({ def: { id: -1, start: -1, dir: d, edges: p.edges, sw: p.sw, len: 0, vmin: 25, diverging: true }, track: last.platform!.track, dirChange: d !== t.dir });
      }
    }
    return out.sort((a, b) => Number(b.track === t.stops[0].track) - Number(a.track === t.stops[0].track) || a.def.edges.length - b.def.edges.length);
  }

  private askProvide(t: Train) {
    const tg = this.provideTargets(t);
    const s0 = t.stops[0];
    this.msg("tf", t.no, `${t.no} (ab ${H(s0.dep)} nach ${t.trip.to}) steht im Abstellgleis. Bitte Bereitstellung an den Bahnsteig, geplant Gleis ${s0.track ?? "?"}.`, t.id,
      [...new Set(tg.map((x) => x.track))].map((tr, i) => ({ k: `provide:${t.id}:${tr}`, label: `Gleis ${tr}`, pri: i === 0 })));
  }

  provide(trainId: number, track?: string): string | null {
    const t = this.trains.find((x) => x.id === trainId);
    if (!t || t.mode !== "shuntWait") return "Zug wartet nicht auf Bereitstellung";
    const tg = this.provideTargets(t).filter((x) => !track || x.track === track);
    let why: string | null = "Kein Bahnsteig erreichbar";
    for (const x of tg) {
      const w = this.routeCheck(x.def, true);
      if (w) { why = w; continue; }
      if (x.dirChange && !this.reverse(t)) continue;
      this.setRoute(x.def, t.id);
      const r = [...this.routes.values()].find((q) => q.train === t.id && q.shunt && q.state === "setting")!;
      t.shunt = r.id;
      t.mode = "run";
      (t as any).shuntGoal = "provide";
      t.stableAt = undefined;
      if (x.track !== t.stops[0].track) t.stops[0].announced = true;
      return null;
    }
    return why;
  }

  // ---------------------------------------------------------------- Gleisänderung
  setTrack(trainId: number, st: string, track: string): string | null {
    const t = this.trains.find((x) => x.id === trainId);
    if (!t) return "Zug nicht gefunden";
    const s = t.stops.find((x) => x.st === st && x.aArr === undefined);
    if (!s) return "Halt schon erledigt";
    if (s.track !== track) {
      s.track = track;
      s.announced = true;
      this.msg("zza", this.stName(st), `Gleisänderung angesagt: ${t.no} nach ${t.trip.to} heute von Gleis ${track}.`);
    }
    return null;
  }

  // ---------------------------------------------------------------- Funk
  msg(who: Msg["who"], from: string, text: string, train?: number, acts?: Msg["acts"]) {
    const m: Msg = { id: this.nextMid++, t: this.time, who, from, text, train, acts };
    this.msgs.push(m);
    if (this.msgs.length > 400) this.msgs.splice(0, this.msgs.length - 400);
    this.onMsg?.(m);
    return m;
  }

  private tfAtSignal(t: Train, sid: number) {
    const s = this.g.signals[sid - 1];
    if (s.kind === "block" && !this.sigFault.has(sid)) return;
    t.tfAsked = this.time;
    const acts: Msg["acts"] = [{ k: `ack:${t.id}:soon`, label: "Kommt gleich", pri: true }, { k: `ack:${t.id}:wait`, label: "Bitte warten" }];
    if (this.sigFault.has(sid)) acts.unshift({ k: `zs1:${sid}`, label: "Ersatzsignal geben", pri: true });
    this.msg("tf", t.no, this.sigFault.has(sid) ? `Stehe vor ${s.name}, das Signal ist dunkel bzw. zeigt nichts. Bekomme ich Ersatzsignal?` : `Stehe seit zwei Minuten vor ${s.name}. Wann geht es weiter?`, t.id, acts);
  }

  act(key: string, msgId?: number): string | null {
    const [k, a, b] = key.split(":");
    let r: string | null = null;
    if (k === "stable") r = this.stable(Number(a), b);
    else if (k === "provide") r = this.provide(Number(a), b);
    else if (k === "zs1") r = this.giveZs1(Number(a));
    else if (k === "ack") {
      const t = this.trains.find((x) => x.id === Number(a));
      if (t) this.msg("tf", t.no, b === "soon" ? "Verstanden, ich warte auf Fahrt." : "Verstanden, ich warte.", t.id);
    }
    if (!r && msgId) { const m = this.msgs.find((x) => x.id === msgId); if (m) m.done = true; }
    return r;
  }

  // Freier Funktext an einen Zug
  say(trainId: number, text: string): void {
    const t = this.trains.find((x) => x.id === trainId);
    if (!t) return;
    this.msg("me", "Fdl", text, t.id);
    const tl = text.toLowerCase();
    let ans = "Verstanden.";
    if (/warum|wieso|was ist/.test(tl)) ans = t.why ? `Ich ${t.why.replace(/^wartet/, "warte")}.` : "Bei mir ist alles in Ordnung, ich fahre nach Plan.";
    else if (/versp|wie spät|pünktlich/.test(tl)) ans = `Ich habe gerade ${Math.max(0, Math.round(this.liveDelay(t) / 60))} Minuten Verspätung.`;
    else if (/warten|halt/.test(tl)) ans = "Verstanden, ich warte.";
    else if (/fahrt|los|weiter/.test(tl)) ans = "Verstanden, ich fahre, sobald mein Signal Fahrt zeigt.";
    else if (/gleis\s*(\d+)/.test(tl)) { const m = tl.match(/gleis\s*(\d+)/)!; ans = `Verstanden, Gleis ${m[1]}.`; }
    else if (/wo|position|stand/.test(tl)) ans = `Ich bin ${this.where(t)}.`;
    this.msg("tf", t.no, ans, t.id);
  }

  // ---------------------------------------------------------------- Auskunft
  stName(st: string) { return this.g.stations[st]?.name ?? st; }

  nearStation(s: number): string {
    let best = "", bd = Infinity;
    for (const [k, v] of Object.entries(this.g.stations)) { const d = Math.abs((v.s ?? 0) - s); if (d < bd) { bd = d; best = k; } }
    return best;
  }

  where(t: Train): string {
    const e = this.g.edges[t.occ[0]];
    if (e.platform) return `in ${this.stName(e.platform.st)} Gleis ${e.platform.track}`;
    if (e.name) return `auf ${e.name} bei ${this.stName(this.nearStation(this.headS(t)))}`;
    return `bei ${this.stName(this.nearStation(this.headS(t)))} (km ${(this.headS(t) / 1000).toFixed(1).replace(".", ",")})`;
  }

  liveDelay(t: Train): number {
    const s = t.stops[t.si];
    if (!s) return this.trainDelay(t);
    if (t.mode === "dwell" || t.mode === "ready") return Math.max(0, Math.max(this.time, t.readyAt) - s.dep);
    // geschätzte Ankunft
    const sp = this.stationSpan[s.st];
    if (!sp) return this.trainDelay(t);
    const dist = Math.abs((t.dir > 0 ? sp.max : sp.min) - this.headS(t));
    const eta = this.time + dist / Math.max(8, Math.min(t.vmax, 25)) + 20;
    return Math.max(this.trainDelay(t), eta - s.arr);
  }

  authOf(t: Train) { return this.auths.get(t.id) ?? this.auth(t); }

  // Züge, die demnächst von außen kommen (Zugmeldungen)
  upcoming(minutes = 20): { trip: TripSpec; at: number; from: string }[] {
    const out: { trip: TripSpec; at: number; from: string }[] = [];
    for (const p of this.pending) {
      const at = this.firstTime(p);
      if (at > this.time + minutes * 60) break;
      out.push({ trip: p, at, from: p.entryPortal ? this.g.portals[p.entryPortal].label : this.stName(p.stops[0].st) });
    }
    return out;
  }

  private violation(text: string) {
    this.violations.push(`${H(this.time)} ${text}`);
  }

  // ---------------------------------------------------------------- Wetter und Störungen
  weatherBrake() { return this.weather.kind === "Schnee" ? 0.8 : this.weather.kind === "Regen" || this.weather.kind === "Sturm" ? 0.9 : 1; }

  private newWeather() {
    const r = this.rand();
    const kinds: Weather["kind"][] = ["klar", "bewölkt", "bewölkt", "Regen", "Nebel", "Schnee", "Sturm"];
    const w = this.settings.faults.wetter ? kinds[Math.floor(r * kinds.length)] : r < 0.5 ? "klar" : "bewölkt";
    const h = (((this.time % 86400) + 86400) % 86400) / 3600;
    const base = 1 + 4 * Math.sin(((h - 9) / 24) * Math.PI * 2);
    this.weather = { kind: w, temp: Math.round(base + (w === "Schnee" ? -3 : 0) + this.rand() * 2), until: this.time + 3600 * (1 + this.rand() * 3) };
  }

  private slowTick() {
    if (this.time >= this.weather.until) this.newWeather();
    // Störungen beenden
    for (const f of [...this.faults]) if (f.until <= this.time) this.endFault(f);
    // neue Störungen
    const on = (Object.keys(this.settings.faults) as FaultKind[]).filter((k) => this.settings.faults[k]);
    if (on.length && this.settings.faultRate > 0) {
      const p = (this.settings.faultRate / 3600) * 5 * (this.weather.kind === "Sturm" ? 2 : 1);
      if (this.rand() < p) this.randomFault(on[Math.floor(this.rand() * on.length)]);
    }
    // Nachbarn: nehmen gelegentlich kurz keine Züge an
    if (this.settings.neighbors && this.rand() < 5 / 3600 / 3) {
      const codes = Object.keys(this.g.portals);
      const c = codes[Math.floor(this.rand() * codes.length)];
      const why = ["Strecke noch belegt", "Kreuzung abwarten", "Gleis im Nachbarbahnhof belegt"][Math.floor(this.rand() * 3)];
      const until = this.time + 180 + Math.floor(this.rand() * 420);
      this.portalBlock.set(c, { until, why });
      this.msg("fdl", this.g.portals[c].label, `Nehme bis ${H(until)} keine Züge Richtung ${this.g.portals[c].label} an – ${why}.`);
    }
  }

  private pickEdges(filter: (e: GEdge) => boolean, n = 1): number[] {
    const c = this.g.edges.filter(filter);
    if (!c.length) return [];
    const e = c[Math.floor(this.rand() * c.length)];
    if (n === 1) return [e.id];
    // zusammenhängende Kanten gleicher Spur
    const out = [e.id];
    let cur = e;
    for (let i = 1; i < n; i++) {
      const nx = nextEdge(this.g, cur.b, 1);
      if (nx === undefined) break;
      const ne = this.g.edges[nx];
      if (this.g.nodes[ne.b].y !== this.g.nodes[e.a].y || !filter(ne)) break;
      out.push(nx);
      cur = ne;
    }
    return out;
  }

  randomFault(kind: FaultKind) {
    const r = this.rand;
    const dur = Math.round((10 + r() * 35) * 60);
    const until = this.time + dur;
    const f: Fault = { id: this.nextFid++, kind, text: "", from: this.time, until };
    const where = (eid: number) => this.stName(this.nearStation(this.g.nodes[this.g.edges[eid].a].s ?? 0));
    const dbl = (e: GEdge) => !e.platform && !e.name && !e.lock && !e.occ && e.len > 300 && (this.g.nodes[e.a].y === 4 || this.g.nodes[e.a].y === 5 || this.g.nodes[e.a].y === 10 || this.g.nodes[e.a].y === 11) && this.g.nodes[e.a].y === this.g.nodes[e.b].y && !e.closed;
    if (this.settings.simple && kind !== "personal" && kind !== "umleitung") {
      const es = this.pickEdges(dbl);
      if (!es.length) return;
      f.edges = es;
      f.text = `${FAULT_NAMES[kind]} bei ${where(es[0])}: Gleis gesperrt bis ${H(until)}`;
    } else if (kind === "weiche") {
      const ns = this.g.nodes.filter((n) => n.swSide !== undefined && !this.swFault.has(n.id));
      if (!ns.length) return;
      const n = ns[Math.floor(r() * ns.length)];
      f.node = n.id;
      f.text = `Weiche ${n.swName} gestört (bleibt in ${n.swPos ? "abzweigender" : "gerader"} Lage) bis ca. ${H(until)}`;
    } else if (kind === "signal") {
      const ss = this.g.signals.filter((s) => s.kind === "main" && !this.sigFault.has(s.id));
      const s = ss[Math.floor(r() * ss.length)];
      f.sig = s.id;
      f.text = `Signal ${s.name} gestört: zeigt keinen Fahrtbegriff. Züge mit Ersatzsignal (Zs1) vorbeilassen. Bis ca. ${H(until)}`;
    } else if (kind === "bue" || kind === "wetter") {
      const es = this.pickEdges(dbl, kind === "wetter" ? 3 : 1);
      if (!es.length) return;
      f.edges = es;
      f.slow = kind === "bue" ? 20 : 60;
      f.text = kind === "bue" ? `Bahnübergang bei ${where(es[0])} gestört: Langsamfahrt 20 km/h bis ${H(until)}` : `Unwetter bei ${where(es[0])}: Langsamfahrt 60 km/h bis ${H(until)}`;
    } else if (kind === "bau" || kind === "ol") {
      const es = this.pickEdges(dbl, kind === "bau" ? 1 : 2);
      if (!es.length) return;
      f.edges = es;
      f.text = kind === "bau" ? `Rotte arbeitet bei ${where(es[0])}: Gleis gesperrt bis ${H(until)}. Andere Gleise nutzen.` : `Oberleitungsstörung bei ${where(es[0])}: Gleis gesperrt bis ${H(until)}, Ersatzbusse sind bestellt.`;
    } else if (kind === "zug") {
      const ts = this.trains.filter((t) => t.mode === "run" && t.v > 5 && !t.exiting && !t.shunt && t.cat !== "G" || (t.cat === "G" && t.mode === "run" && t.v > 5 && !t.exiting));
      if (!ts.length) return;
      const t = ts[Math.floor(r() * ts.length)];
      t.broken = until;
      f.train = t.id;
      f.text = `${t.no} ist liegengeblieben (${this.where(t)}). Hilfslok ist unterwegs, Weiterfahrt ca. ${H(until)} mit 40 km/h.`;
      this.msg("tf", t.no, `Mein Zug hat eine Störung, ich komme nicht weiter. ${this.where(t)}.`, t.id);
    } else if (kind === "personal") {
      const ts = this.trains.filter((t) => t.mode === "dwell" || t.mode === "ready");
      if (!ts.length) return;
      const t = ts[Math.floor(r() * ts.length)];
      const add = Math.round((3 + r() * 9) * 60);
      t.readyAt = Math.max(t.readyAt, this.time + add);
      if (t.mode === "ready") t.mode = "dwell";
      f.train = t.id;
      f.until = this.time + add;
      f.text = `${t.no}: Tf-Wechsel verspätet sich, Abfahrt frühestens ${H(this.time + add)}`;
    } else if (kind === "umleitung") {
      const fr = this.pending.find((p) => p.cat === "G" && (p.exitPortal === "E_BZ" || p.exitPortal === "S_BB") && this.firstTime(p) > this.time + 600);
      if (!fr) return;
      const old = fr.exitPortal!;
      fr.exitPortal = old === "E_BZ" ? "S_BB" : "E_BZ";
      fr.to = old === "E_BZ" ? "Koblenz-Lützel (Umleitung)" : "Siegen-Ost (Umleitung)";
      f.until = this.time + 60;
      f.text = `${fr.no} wird umgeleitet: fährt nach ${this.g.portals[fr.exitPortal].label} statt ${this.g.portals[old].label}.`;
    }
    this.applyFault(f, true);
    this.faults.push(f);
    this.msg("sys", "Störung", f.text);
  }

  private applyFault(f: Fault, on: boolean) {
    if (f.node !== undefined) { if (on) this.swFault.add(f.node); else this.swFault.delete(f.node); }
    if (f.sig !== undefined) { if (on) this.sigFault.add(f.sig); else this.sigFault.delete(f.sig); }
    for (const eid of f.edges ?? []) {
      const e = this.g.edges[eid];
      if (f.slow) e.slow = on ? f.slow : undefined;
      else { e.closed = on; (e as any).fault = on ? f.id : undefined; }
    }
    if (!on && f.train) {
      const t = this.trains.find((x) => x.id === f.train);
      if (t && f.kind === "zug") { t.broken = undefined; t.limp = true; this.msg("tf", t.no, "Hilfslok ist da, ich fahre mit 40 km/h weiter.", t.id); }
    }
  }

  private endFault(f: Fault) {
    this.applyFault(f, false);
    this.faults = this.faults.filter((x) => x !== f);
    if (f.kind !== "umleitung" && f.kind !== "personal") this.msg("sys", "Störung behoben", f.text.split(":")[0] + " – behoben.");
  }
}

export interface Auth {
  d: number;
  why: "sig" | "stop" | "buf" | "occ" | "end" | "sw" | "closed" | "lock" | "exit" | "free" | "shuntEnd";
  sig?: number;
  edge?: number;
  lims: [number, number][];
  passed: Set<number>;
}
