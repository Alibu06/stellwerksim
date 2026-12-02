// Bildfahrplan (Zeit-Weg-Diagramm), genutzt im Hauptfenster und auf dem zweiten Monitor.

export interface BildData {
  now: number;
  stations: { name: string; s: number; code: string }[];
  plan: { no: string; cat: string; pts: [number, number][] }[];
  ist: { no: string; cat: string; pts: [number, number][] }[];
  light?: boolean;
}

const COL: Record<string, string> = { S: "#2fd27a", RE: "#ff6b57", RB: "#4d8dff", ICE: "#c9d0db", G: "#d9a03a" };

export function drawBild(cv: HTMLCanvasElement, d: BildData, before = 3600, after = 5400) {
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(r.width * dpr);
  cv.height = Math.round(r.height * dpr);
  const c = cv.getContext("2d")!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = r.width, H = r.height;
  const L = 150, T = 30, B = 20, Rr = 16;
  c.fillStyle = d.light ? "#ffffff" : "#0c0f13"; c.fillRect(0, 0, W, H);
  const t0 = d.now - before, t1 = d.now + after;
  const smin = Math.min(...d.stations.map((s) => s.s)) - 500, smax = Math.max(...d.stations.map((s) => s.s)) + 500;
  const X = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - Rr);
  const Y = (s: number) => T + ((s - smin) / (smax - smin)) * (H - T - B);
  c.font = "11px Inter, sans-serif";
  // Stunden-/10-Minuten-Raster
  for (let t = Math.ceil(t0 / 600) * 600; t < t1; t += 600) {
    const x = X(t);
    const full = t % 3600 === 0;
    c.strokeStyle = d.light ? (full ? "#c9d0db" : "#eef1f5") : full ? "#2c3340" : "#181d25"; c.lineWidth = 1;
    c.beginPath(); c.moveTo(x, T); c.lineTo(x, H - B); c.stroke();
    const h = ((Math.floor(t / 3600) % 24) + 24) % 24, m = Math.floor(((t % 3600) + 3600) % 3600 / 60);
    c.fillStyle = d.light ? "#5b6474" : "#8a93a3"; c.textAlign = "center";
    c.fillText(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`, x, T - 10);
  }
  let lastY = -Infinity;
  for (const s of d.stations) {
    const y = Y(s.s);
    c.strokeStyle = d.light ? "#eef1f5" : "#1a1f28"; c.beginPath(); c.moveTo(L, y); c.lineTo(W - Rr, y); c.stroke();
    if (y - lastY < 13) continue; // Namen nicht übereinander schreiben
    lastY = y;
    c.fillStyle = d.light ? "#1b2230" : "#c9d0db"; c.textAlign = "right"; c.fillText(s.name, L - 8, y + 4);
  }
  const line = (pts: [number, number][], col: string, w: number, dash?: number[]) => {
    const p = pts.filter(([t]) => t > t0 - 3600 && t < t1 + 3600);
    if (p.length < 2) return;
    c.strokeStyle = col; c.lineWidth = w; c.setLineDash(dash ?? []);
    c.beginPath(); p.forEach(([t, s], i) => (i ? c.lineTo(X(t), Y(s)) : c.moveTo(X(t), Y(s)))); c.stroke();
    c.setLineDash([]);
  };
  c.save(); c.beginPath(); c.rect(L, T, W - L - Rr, H - T - B); c.clip();
  for (const p of d.plan) line(p.pts, d.light ? "#b8c0cc" : "#3a4250", 1, [4, 3]);
  for (const p of d.ist) {
    line(p.pts, COL[p.cat] ?? "#fff", 2);
    const last = p.pts[p.pts.length - 1];
    if (last && last[0] > t0) {
      c.fillStyle = COL[p.cat] ?? "#fff"; c.font = "700 10px JetBrains Mono, monospace"; c.textAlign = "left";
      c.fillText(p.no, X(last[0]) + 4, Y(last[1]) - 3);
    }
  }
  c.restore();
  // Jetzt-Linie
  c.strokeStyle = "#f5a524"; c.lineWidth = 1.5;
  c.beginPath(); c.moveTo(X(d.now), T - 4); c.lineTo(X(d.now), H - B); c.stroke();
}
