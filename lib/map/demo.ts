import type { LineId, NetworkGraph } from "@/lib/network/schema";

// TRENES DE PRUEBA: ficticios, recorren cada línea de punta a punta sobre el grafo.
// No usan datos reales de Metrovalencia. El motor real (Fase 2) sustituirá este módulo.

export const DEMO_SPEED = 40;
const TURNAROUND_SEC = 45;

interface Step {
  t0: number;
  t1: number;
  from: string;
  to: string;
  hold: boolean; // true: parado en `to` (s=1) o, en el primer paso, en `from` (s=0)
}

export interface DemoPlan {
  id: string;
  lineId: LineId;
  steps: Step[];
  total: number;
  phase: number;
}

export interface DemoState {
  from: string;
  to: string;
  s: number; // fracción recorrida de from→to, ya suavizada (frena y acelera en estaciones)
  dir: 1 | -1; // 1: el tren avanza from→to; -1: lo recorre al revés
}

function farthest(adj: Map<string, string[]>, start: string): { id: string; prev: Map<string, string> } {
  const prev = new Map<string, string>();
  const seen = new Set([start]);
  const queue = [start];
  let last = start;
  while (queue.length) {
    last = queue.shift()!;
    for (const n of adj.get(last) ?? []) {
      if (seen.has(n)) continue;
      seen.add(n);
      prev.set(n, last);
      queue.push(n);
    }
  }
  return { id: last, prev };
}

export function demoPlans(graph: NetworkGraph, perLine = 3): DemoPlan[] {
  const plans: DemoPlan[] = [];
  for (const line of graph.lines) {
    const adj = new Map<string, string[]>();
    const time = new Map<string, number>();
    for (const e of graph.edges) {
      if (e.lineId !== line.id) continue;
      (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push(e.to);
      time.set(`${e.from}>${e.to}`, e.travelTimeSec);
    }
    const first = adj.keys().next().value as string;
    // Doble barrido: los dos extremos más alejados del grafo de la línea.
    const endA = farthest(adj, first).id;
    const { id: endB, prev } = farthest(adj, endA);
    const path = [endB];
    while (path[path.length - 1] !== endA) path.push(prev.get(path[path.length - 1])!);
    path.reverse();

    const steps: Step[] = [];
    let t = 0;
    const dwell = (id: string, i: number) =>
      i === 0 || i === path.length - 1 ? TURNAROUND_SEC : graph.stations[id].dwellTimeSec;
    steps.push({ t0: t, t1: (t += dwell(path[0], 0)), from: path[0], to: path[1], hold: true });
    for (let i = 0; i < path.length - 1; i++) {
      const run = time.get(`${path[i]}>${path[i + 1]}`)!;
      steps.push({ t0: t, t1: (t += run), from: path[i], to: path[i + 1], hold: false });
      steps.push({ t0: t, t1: (t += dwell(path[i + 1], i + 1)), from: path[i], to: path[i + 1], hold: true });
    }
    for (let n = 0; n < perLine; n++) {
      plans.push({
        id: `demo-L${line.id}-${n + 1}`,
        lineId: line.id,
        steps,
        total: t,
        phase: (n * 2 * t) / perLine + line.id * 97,
      });
    }
  }
  return plans;
}

const ease = (s: number) => s * s * (3 - 2 * s);

export function demoState(plan: DemoPlan, nowSec: number): DemoState {
  const period = plan.total * 2;
  let u = (nowSec * DEMO_SPEED + plan.phase) % period;
  let dir: 1 | -1 = 1;
  if (u >= plan.total) {
    u = period - u;
    dir = -1;
  }
  let step = plan.steps[plan.steps.length - 1];
  for (const st of plan.steps) {
    if (u < st.t1) {
      step = st;
      break;
    }
  }
  if (step.hold) {
    const atStart = step === plan.steps[0];
    return { from: step.from, to: step.to, s: atStart ? 0 : 1, dir };
  }
  return { from: step.from, to: step.to, s: ease((u - step.t0) / (step.t1 - step.t0)), dir };
}
