import { deepFreeze } from "./freeze";
import { makeProjection } from "./projection";
import {
  networkDocSchema,
  type Edge,
  type LineId,
  type NetworkGraph,
  type NetworkResult,
  type Station,
} from "./schema";

const BLOCK = /^```json network[^\n]*\n([\s\S]*?)\n```$/m;

const fail = (errors: string[]): NetworkResult => ({ ok: false, errors });
const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export function parseNetwork(markdown: string): NetworkResult {
  const block = BLOCK.exec(markdown);
  if (!block) return fail(["No se encontró el bloque ```json network en LogicaMetros.md."]);

  let raw: unknown;
  try {
    raw = JSON.parse(block[1]);
  } catch (e) {
    return fail([`El bloque network no es JSON válido: ${(e as Error).message}`]);
  }

  const parsed = networkDocSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(
      parsed.error.issues.slice(0, 20).map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`),
    );
  }
  const doc = parsed.data;

  const errors: string[] = [];
  const lineIds = new Set<LineId>();
  for (const l of doc.lines) {
    if (lineIds.has(l.id)) errors.push(`Línea duplicada: ${l.id}`);
    lineIds.add(l.id);
  }
  const stationIds = new Set<string>();
  for (const s of doc.stations) {
    if (stationIds.has(s.id)) errors.push(`Estación duplicada: ${s.id}`);
    stationIds.add(s.id);
  }

  const seenPairs = new Set<string>();
  const referenced = new Set<string>();
  const linesOfStation = new Map<string, Set<LineId>>();
  const neighbours = new Map<LineId, Map<string, Set<string>>>();
  const link = (line: LineId, x: string, y: string) => {
    const m = neighbours.get(line) ?? new Map<string, Set<string>>();
    neighbours.set(line, m);
    (m.get(x) ?? m.set(x, new Set()).get(x)!).add(y);
  };

  doc.segments.forEach((seg, i) => {
    const where = `segments.${i} (${seg.a}-${seg.b})`;
    if (seg.a === seg.b) errors.push(`${where}: une una estación consigo misma`);
    for (const id of [seg.a, seg.b]) {
      if (!stationIds.has(id)) errors.push(`${where}: la estación ${id} no existe`);
      referenced.add(id);
    }
    const key = pairKey(seg.a, seg.b);
    if (seen(seenPairs, key)) errors.push(`${where}: tramo duplicado`);
    for (const line of seg.lines) {
      if (!lineIds.has(line)) errors.push(`${where}: la línea ${line} no existe`);
      for (const id of [seg.a, seg.b]) {
        (linesOfStation.get(id) ?? linesOfStation.set(id, new Set()).get(id)!).add(line);
      }
      link(line, seg.a, seg.b);
      link(line, seg.b, seg.a);
    }
  });

  for (const id of stationIds) if (!referenced.has(id)) errors.push(`Estación huérfana (sin tramos): ${id}`);
  for (const id of lineIds) if (!neighbours.has(id)) errors.push(`La línea ${id} no tiene tramos`);
  if (errors.length) return fail(errors.slice(0, 30));

  // Proyección equirrectangular en metros alrededor del centro de la red.
  const lats = doc.stations.map((s) => s.lat);
  const lngs = doc.stations.map((s) => s.lng);
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const lng0 = (Math.min(...lngs) + Math.max(...lngs)) / 2;
  const proj = makeProjection(lat0, lng0);
  const project = (lat: number, lng: number) => ({ x: proj.x(lng), y: proj.y(lat) });

  const stations: Record<string, Station> = {};
  for (const s of doc.stations) {
    const lines = [...(linesOfStation.get(s.id) ?? [])].sort((p, q) => p - q);
    const isTerminus = lines.some((l) => neighbours.get(l)?.get(s.id)?.size === 1);
    stations[s.id] = {
      id: s.id,
      name: s.name,
      coords: { ...project(s.lat, s.lng), lat: s.lat, lng: s.lng },
      lines,
      isTransfer: lines.length > 1,
      isTerminus,
      dwellTimeSec: s.dwellTimeSec ?? doc.metadata.defaultDwellTimeSec,
    };
  }

  const edges: Edge[] = [];
  for (const seg of doc.segments) {
    const fwd = seg.w.map(([lat, lng]) => project(lat, lng));
    const shared = seg.lines.length > 1;
    for (const line of seg.lines) {
      const base = { lineId: line, travelTimeSec: seg.t, isSharedTrack: shared };
      edges.push({
        ...base,
        id: `L${line}_${seg.a}_${seg.b}`,
        from: seg.a,
        to: seg.b,
        ...(fwd.length ? { waypoints: fwd } : {}),
      });
      edges.push({
        ...base,
        id: `L${line}_${seg.b}_${seg.a}`,
        from: seg.b,
        to: seg.a,
        ...(fwd.length ? { waypoints: [...fwd].reverse() } : {}),
      });
    }
  }

  const graph: NetworkGraph = {
    metadata: {
      version: doc.metadata.version,
      validFrom: doc.metadata.validFrom,
      timezone: doc.metadata.timezone,
    },
    origin: { lat: lat0, lng: lng0 },
    lines: doc.lines,
    stations,
    edges,
  };
  return { ok: true, graph: deepFreeze(graph) };
}

function seen(set: Set<string>, key: string) {
  if (set.has(key)) return true;
  set.add(key);
  return false;
}
