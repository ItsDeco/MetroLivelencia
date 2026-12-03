import { z } from "zod";

export type LineId = number;

const hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "color hexadecimal #RRGGBB");

// Formato del bloque ```json network de LogicaMetros.md (sección 11).
export const networkDocSchema = z.object({
  metadata: z.object({
    version: z.string().min(1),
    validFrom: z.string().min(1),
    timezone: z.literal("Europe/Madrid"),
    defaultDwellTimeSec: z.number().positive(),
    source: z.string().optional(),
  }),
  lines: z
    .array(
      z.object({
        id: z.number().int().positive(),
        name: z.string().min(1),
        from: z.string().min(1),
        to: z.string().min(1),
        color: hex,
        textColor: hex,
      }),
    )
    .min(1),
  stations: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        dwellTimeSec: z.number().positive().optional(),
      }),
    )
    .min(1),
  segments: z
    .array(
      z.object({
        a: z.string().min(1),
        b: z.string().min(1),
        lines: z.array(z.number().int()).min(1),
        t: z.number().positive(),
        w: z.array(z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)])),
      }),
    )
    .min(1),
});

export interface Line {
  id: LineId;
  name: string;
  from: string;
  to: string;
  color: string;
  textColor: string;
}

export interface Station {
  id: string;
  name: string;
  coords: { x: number; y: number; lat: number; lng: number };
  lines: LineId[];
  isTransfer: boolean;
  isTerminus: boolean;
  dwellTimeSec: number;
}

export interface Edge {
  id: string;
  lineId: LineId;
  from: string;
  to: string;
  travelTimeSec: number;
  waypoints?: Array<{ x: number; y: number }>;
  isSharedTrack?: boolean;
}

export interface NetworkGraph {
  metadata: { version: string; validFrom: string; timezone: "Europe/Madrid" };
  origin: { lat: number; lng: number };
  lines: Line[];
  stations: Record<string, Station>;
  edges: Edge[];
}

export type NetworkResult =
  | { ok: true; graph: NetworkGraph }
  | { ok: false; errors: string[] };
