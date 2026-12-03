import type { LineId, NetworkGraph } from "@/lib/network/schema";

export interface Pt {
  x: number;
  y: number;
}

// Tramo físico entre dos estaciones consecutivas, común a todas las líneas que lo recorren.
export interface SegGeo {
  key: string;
  a: string;
  b: string;
  lines: LineId[];
  pts: Pt[];
  cum: number[];
  len: number;
}

export interface StationGeo {
  id: string;
  name: string;
  x: number;
  y: number;
  lines: LineId[];
  isTransfer: boolean;
  isTerminus: boolean;
  priority: number;
  segs: SegGeo[];
  angle: number;
}

export interface RenderModel {
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  segs: SegGeo[];
  stations: StationGeo[];
  segByKey: Map<string, SegGeo>;
  color: Record<LineId, string>;
  textColor: Record<LineId, string>;
}

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export function buildModel(graph: NetworkGraph): RenderModel {
  const segByKey = new Map<string, SegGeo>();
  for (const e of graph.edges) {
    const key = pairKey(e.from, e.to);
    let seg = segByKey.get(key);
    if (!seg) {
      const A = graph.stations[e.from].coords;
      const B = graph.stations[e.to].coords;
      const pts = [{ x: A.x, y: A.y }, ...(e.waypoints ?? []), { x: B.x, y: B.y }];
      const cum = [0];
      for (let i = 1; i < pts.length; i++) {
        cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
      }
      seg = { key, a: e.from, b: e.to, lines: [], pts, cum, len: cum[cum.length - 1] };
      segByKey.set(key, seg);
    }
    if (!seg.lines.includes(e.lineId)) seg.lines.push(e.lineId);
  }
  const segs = [...segByKey.values()];
  for (const s of segs) s.lines.sort((p, q) => p - q);

  const stations: StationGeo[] = Object.values(graph.stations).map((st) => {
    const incident = segs.filter((s) => s.a === st.id || s.b === st.id);
    // El capsulado de correspondencia se orienta según el tramo con más líneas en paralelo.
    const main = incident.reduce((best, s) => (s.lines.length > best.lines.length ? s : best), incident[0]);
    const atStart = main.a === st.id;
    const p = atStart ? main.pts[0] : main.pts[main.pts.length - 1];
    const q = atStart ? main.pts[1] : main.pts[main.pts.length - 2];
    return {
      id: st.id,
      name: st.name,
      x: st.coords.x,
      y: st.coords.y,
      lines: st.lines,
      isTransfer: st.isTransfer,
      isTerminus: st.isTerminus,
      priority: st.isTransfer ? (st.lines.length > 2 ? 4 : 3) : st.isTerminus ? 2 : 1,
      segs: incident,
      angle: Math.atan2(q.y - p.y, q.x - p.x),
    };
  });

  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of segs) {
    for (const p of s.pts) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }

  return {
    bounds: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) },
    segs,
    stations,
    segByKey,
    color: Object.fromEntries(graph.lines.map((l) => [l.id, l.color])),
    textColor: Object.fromEntries(graph.lines.map((l) => [l.id, l.textColor])),
  };
}

// Punto y tangente (en coordenadas del mundo) a la fracción f del recorrido a→b del tramo.
export function pointOnSeg(seg: SegGeo, f: number): { x: number; y: number; tx: number; ty: number } {
  const target = Math.min(Math.max(f, 0), 1) * seg.len;
  let i = 1;
  while (i < seg.cum.length - 1 && seg.cum[i] < target) i++;
  const p = seg.pts[i - 1];
  const q = seg.pts[i];
  const span = seg.cum[i] - seg.cum[i - 1] || 1;
  const u = (target - seg.cum[i - 1]) / span;
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  const d = Math.hypot(dx, dy) || 1;
  return { x: p.x + dx * u, y: p.y + dy * u, tx: dx / d, ty: dy / d };
}
