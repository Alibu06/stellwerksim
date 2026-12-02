// Testbot: spielt mehrere Tage als Fahrdienstleiter und prüft, ob Züge hängen bleiben oder Sicherheitsregeln verletzt werden.
// Aufruf: npx tsx tools/bot.ts [Startstunde] [Stunden] [Störungen je Stunde]
import { readFileSync } from "fs";
import { buildCorridor } from "../src/data/corridor";
import { Sim, Settings, hm } from "../src/core/sim";
import { Bot } from "../src/core/bot";

const g = buildCorridor();
const raw = JSON.parse(readFileSync(new URL("../public/data/timetable.json", import.meta.url), "utf8"));
const table = JSON.parse(readFileSync(new URL("../public/data/tracks.json", import.meta.url), "utf8"));
const start = Number(process.argv[2] ?? 5) * 3600, hours = Number(process.argv[3] ?? 24), rate = Number(process.argv[4] ?? 0);
const settings: Settings = {
  faults: { weiche: true, signal: true, bue: true, wetter: true, bau: true, ol: true, zug: true, personal: true, umleitung: true },
  simple: !!process.env.SIMPLE, faultRate: rate, neighbors: true,
};
const sim = new Sim(g, raw, table, start, settings, Number(process.env.SEED ?? 17));
const bot = new Bot(sim);
console.log(`Seed ${process.env.SEED ?? 17}, Start ${start / 3600} Uhr, ${hours} h, Störungen ${rate}/h${settings.simple ? " (einfach)" : ""}`);
console.log(`Knoten ${g.nodes.length}, Kanten ${g.edges.length}, Signale ${g.signals.length}, Fahrstraßen ${sim.defs.length}`);
const noRoute = g.signals.filter((s) => !(sim.bySig.get(s.id) ?? []).length).map((s) => s.name);
if (noRoute.length) console.log("Signale ohne Fahrstraße:", noRoute.join(", "));

const problems: string[] = [];
const seen = new Set<string>();
const report = (k: string, text: string) => { if (seen.has(k)) return; seen.add(k); problems.push(`${hm(sim.time)} ${text}`); };
const end = start + hours * 3600;
const LIM = rate > 0 ? 3000 : 1200;
let lastCheck = 0;
const t0 = Date.now();
while (sim.time < end) {
  sim.step();
  if (sim.time % 5 === 0) bot.tick();
  if (sim.time - lastCheck >= 60) {
    lastCheck = sim.time;
    // hängende Züge
    for (const t of sim.trains) {
      if (t.mode === "stabled" || t.mode === "shuntWait") continue;
      if (t.v === 0 && (t.mode === "run" || t.mode === "ready") && t.waitSince && sim.time - t.waitSince > LIM) report("stuck" + t.id + ":" + Math.floor(t.waitSince / LIM), `HÄNGT ${t.no} seit ${hm(t.waitSince)}: ${t.why} – ${sim.where(t)}`);
      if (t.mode === "end" && sim.time - t.readyAt > 1500) report("end" + t.id, `ABSTELLEN HÄNGT ${t.no} ${sim.where(t)}`);
    }
    // Verschlüsse ohne Fahrstraße
    for (const e of g.edges) if (e.lock && !sim.routes.has(e.lock)) report("lock" + e.id, `GEISTERVERSCHLUSS Kante ${e.id}`);
    // Zwei Züge auf derselben Kante dürfen sich nicht überlappen
    const iv = new Map<number, [number, number, string][]>();
    for (const t of sim.trains) {
      const tl = sim.tail(t);
      t.occ.forEach((eid, i) => {
        const e = g.edges[eid];
        let a = 0, b = e.len;
        if (i === 0) { if (t.dir > 0) b = t.hx; else a = t.hx; }
        if (eid === tl.e) { if (t.dir > 0) a = Math.max(a, tl.x); else b = Math.min(b, tl.x); }
        if (!iv.has(eid)) iv.set(eid, []);
        iv.get(eid)!.push([a, b, t.no]);
      });
    }
    for (const [eid, l] of iv) for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) {
      if (l[i][0] < l[j][1] - 0.5 && l[j][0] < l[i][1] - 0.5) report("col" + eid + l[i][2] + l[j][2], `ZUSAMMENSTOSS ${l[i][2]} / ${l[j][2]} auf Kante ${eid}`);
    }
  }
}
const overdue = sim.pending.filter((p) => sim.firstTime(p) < sim.time - 1800).length;
console.log(`Simuliert ${hours} h in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(`Züge fertig ${sim.score.done + sim.days.reduce((a, d) => a + d.score.done, 0)}, im Bereich ${sim.trains.length}, überfällig (nicht eingefahren) ${overdue}`);
console.log(`Pünktlich ${sim.punctuality()} %, Wartezeit vor Hauptsignalen ${sim.score.waitMin} min, ausgelassene Halte ${sim.score.missed}, Gleisänderungen ${sim.score.trackChanges}, Punkte ${sim.score.points}`);
console.log(`Störungen aktiv ${sim.faults.length}`);
for (const v of sim.violations.slice(0, 30)) console.log("VERLETZUNG", v);
for (const p of problems.slice(0, 60)) console.log(p);
if (process.env.TRAINS) for (const t of sim.trains) console.log(" ", t.no, t.mode, t.why, sim.where(t));
process.exitCode = sim.violations.length || problems.length ? 1 : 0;
