import { Dir, Graph } from "../sim/graph";
import { TripSpec } from "../sim/timetable";

// Regelgleise: aus data/tracks.json (je Linie, Richtung, Bahnhof, Ziel). Wenn zwei Züge zur selben Zeit
// dasselbe Gleis hätten (Wende, langer Halt), bekommt der spätere ein freies anderes Gleis.
export function planTracks(g: Graph, trips: TripSpec[], table: Record<string, string>): Map<string, string> {
  const m = new Map<string, string>();
  const cand = new Map<string, Set<string>>();
  for (const [k, v] of Object.entries(table)) {
    const [, d, st] = k.split("|");
    const kk = `${st}|${d}`;
    if (!cand.has(kk)) cand.set(kk, new Set());
    cand.get(kk)!.add(v);
  }
  const fallback = (st: string, dir: Dir) => {
    const es = g.edges.filter((e) => e.platform?.st === st);
    const num = (x: string) => parseInt(x, 10) || 99;
    const pick = (l: typeof es) => [...new Set(l.map((e) => e.platform!.track))].sort((a, b) => num(a) - num(b))[0];
    return pick(es.filter((e) => e.pref === dir)) ?? pick(es.filter((e) => !e.pref)) ?? pick(es);
  };
  const vis: { st: string; a: number; b: number; dir: Dir; def: string; keys: string[] }[] = [];
  for (const t0 of trips) {
    if (t0.cat === "G" || t0.turnedFrom) continue;
    const seen = new Set<number>();
    for (let cur: TripSpec | undefined = t0; cur && !seen.has(cur.key); cur = cur.turnInto) {
      seen.add(cur.key);
      const c = cur;
      c.stops.forEach((s, i) => {
        if (i === 0 && c.turnedFrom && c.turnedFrom.stops[c.turnedFrom.stops.length - 1]?.st === s.st) return;
        const last = i === c.stops.length - 1 && !c.exitPortal;
        const keys = [`${c.key}|${s.st}`];
        let b = s.dep + 60;
        if (last && c.turnInto && c.turnInto.stops[0]?.st === s.st) { keys.push(`${c.turnInto.key}|${s.st}`); b = c.turnInto.stops[0].dep + 60; }
        else if (last) b = s.dep + 600;
        const a = i === 0 && !c.entryPortal && !c.turnedFrom ? s.dep - 900 : s.arr - 60;
        const def = table[`${c.line}|${c.dir}|${s.st}|${c.to}`] ?? fallback(s.st, c.dir);
        if (def) vis.push({ st: s.st, a, b, dir: c.dir, def, keys });
      });
    }
  }
  vis.sort((x, y) => x.a - y.a);
  const occ = new Map<string, { a: number; b: number }[]>();
  const busy = (st: string, tr: string, a: number, b: number) => (occ.get(`${st}|${tr}`) ?? []).some((o) => o.a < b && a < o.b);
  for (const v of vis) {
    let tr = v.def;
    if (busy(v.st, tr, v.a, v.b)) {
      const alt = [...(cand.get(`${v.st}|${v.dir}`) ?? []), ...(cand.get(`${v.st}|${-v.dir}`) ?? [])].find((x) => x !== tr && !busy(v.st, x, v.a, v.b));
      if (alt) tr = alt;
    }
    for (const k of v.keys) m.set(k, tr);
    const k = `${v.st}|${tr}`;
    if (!occ.has(k)) occ.set(k, []);
    occ.get(k)!.push({ a: v.a, b: v.b });
  }
  return m;
}
