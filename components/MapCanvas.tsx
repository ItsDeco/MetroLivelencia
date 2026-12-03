"use client";

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { demoPlans, demoState } from "@/lib/map/demo";
import { pairKey, pointOnSeg, type Pt, type RenderModel } from "@/lib/map/model";
import { makeProjection } from "@/lib/network/projection";
import type { NetworkGraph } from "@/lib/network/schema";

export interface MapHandle {
  zoomBy: (factor: number) => void;
  fit: () => void;
  focus: (stationId: string) => void;
}

interface Props {
  graph: NetworkGraph;
  model: RenderModel;
  hidden: ReadonlySet<number>;
  handleRef?: Ref<MapHandle>;
  /** Con false, la rueda hace scroll de la página y solo Ctrl/⌘ + rueda (o pellizco) hace zoom. */
  wheelZoom: boolean;
}

const INK = "#18201D";
const PAD = { top: 40, right: 76, bottom: 84, left: 40 };
// LÍMITE DE ARRASTRE: metros que se puede alejar el centro de la vista del borde de la red
// (por cada lado). Súbelo para más libertad, bájalo para ceñirlo a las líneas.
const PAN_MARGIN_M = 2500;
const TILE_MIN_Z = 8;
const TILE_MAX_Z = 17;
// Mapa base: tiles estándar de OpenStreetMap (sin clave). Su política limita el uso intensivo:
// para producción, autoalojar (p. ej. Protomaps) o usar un proveedor con plan propio.
const tileUrl = (z: number, x: number, y: number) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
const lngOf = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const latOf = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
const tileX = (lng: number, z: number) => ((lng + 180) / 360) * 2 ** z;
const tileY = (lat: number, z: number) => ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;
const LABEL_PX = 12;
const MAX_ZOOM_OVER_FIT = 90;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

// Desplaza una polilínea (en píxeles) perpendicularmente; en los vértices usa la bisectriz con límite.
function offsetPoly(pts: Pt[], off: number): Pt[] {
  if (off === 0) return pts;
  const n = pts.length;
  const normals: Pt[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    const dy = pts[i + 1].y - pts[i].y;
    const d = Math.hypot(dx, dy) || 1;
    normals.push({ x: -dy / d, y: dx / d });
  }
  return pts.map((p, i) => {
    const a = normals[Math.max(i - 1, 0)];
    const b = normals[Math.min(i, n - 2)];
    let nx = a.x + b.x;
    let ny = a.y + b.y;
    const nl = Math.hypot(nx, ny) || 1;
    nx /= nl;
    ny /= nl;
    const miter = 1 / Math.max(nx * b.x + ny * b.y, 0.5);
    return { x: p.x + nx * off * miter, y: p.y + ny * off * miter };
  });
}

function strokeRounded(ctx: CanvasRenderingContext2D, pts: Pt[], radius: number) {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const r = Math.min(
      radius,
      Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) / 2,
      Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y) / 2,
    );
    ctx.arcTo(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y, r);
  }
  ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
  ctx.stroke();
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

export function MapCanvas({ graph, model, hidden, handleRef, wheelZoom }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hiddenRef = useRef(hidden);
  const wheelRef = useRef(wheelZoom);
  const api = useRef<MapHandle>({ zoomBy: () => {}, fit: () => {}, focus: () => {} });

  useEffect(() => {
    hiddenRef.current = hidden;
    wheelRef.current = wheelZoom;
  }, [hidden, wheelZoom]);
  useImperativeHandle(
    handleRef,
    () => ({ zoomBy: (f) => api.current.zoomBy(f), fit: () => api.current.fit(), focus: (id) => api.current.focus(id) }),
    [],
  );

  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const plans = demoPlans(graph);

    const v = { tx: 0, ty: 0, k: 1, tk: 1, ax: 0, ay: 0, vx: 0, vy: 0 };
    let w = 0;
    let h = 0;
    let dpr = 1;
    let fitK = 1;
    let family = "system-ui, sans-serif";
    let raf = 0;
    let last = performance.now();
    let dragging = false;
    const pointers = new Map<number, Pt>();
    let pinch = 0;
    const textW = new Map<string, number>();
    let touched = false; // mientras no se toque, un cambio de tamaño vuelve a encuadrar la red

    const { lat: lat0, lng: lng0 } = graph.origin;
    const proj = makeProjection(lat0, lng0);
    const mLng = proj.x(lng0 + 1);
    const mLat = -proj.y(lat0 + 1);
    const cosLat = Math.cos((lat0 * Math.PI) / 180);
    const tiles = new Map<string, HTMLImageElement>();
    const getTile = (z: number, x: number, y: number, load: boolean) => {
      const key = `${z}/${x}/${y}`;
      let img = tiles.get(key);
      if (!img && load) {
        img = new Image();
        img.src = tileUrl(z, x, y);
        tiles.set(key, img);
        if (tiles.size > 400) tiles.delete(tiles.keys().next().value!);
      }
      return img?.complete && img.naturalWidth ? img : undefined;
    };

    const fit = () => {
      touched = false;
      const { minX, minY, maxX, maxY } = model.bounds;
      const availW = Math.max(w - PAD.left - PAD.right, 120);
      const availH = Math.max(h - PAD.top - PAD.bottom, 120);
      fitK = Math.min(availW / (maxX - minX), availH / (maxY - minY));
      v.k = v.tk = fitK;
      v.tx = PAD.left + (availW - (maxX - minX) * fitK) / 2 - minX * fitK;
      v.ty = PAD.top + (availH - (maxY - minY) * fitK) / 2 - minY * fitK;
      v.vx = v.vy = 0;
    };
    // Mantiene el centro de la zona visible dentro de la red más un margen.
    const clampView = () => {
      const { minX, minY, maxX, maxY } = model.bounds;
      const m = PAN_MARGIN_M;
      const px = (PAD.left + w - PAD.right) / 2;
      const py = (PAD.top + h - PAD.bottom) / 2;
      const cx = clamp((px - v.tx) / v.k, minX - m, maxX + m);
      const cy = clamp((py - v.ty) / v.k, minY - m, maxY + m);
      v.tx = px - cx * v.k;
      v.ty = py - cy * v.k;
    };
    const zoomAt = (factor: number, ax: number, ay: number) => {
      touched = true;
      v.tk = clamp(v.tk * factor, fitK * 0.7, fitK * MAX_ZOOM_OVER_FIT);
      v.ax = ax;
      v.ay = ay;
    };
    api.current = {
      zoomBy: (f) => zoomAt(f, (PAD.left + w - PAD.right) / 2, (PAD.top + h - PAD.bottom) / 2),
      fit,
      focus: (id) => {
        const st = model.stations.find((q) => q.id === id);
        if (!st) return;
        touched = true;
        v.k = v.tk = fitK * 14;
        v.tx = (PAD.left + w - PAD.right) / 2 - st.x * v.k;
        v.ty = (PAD.top + h - PAD.bottom) / 2 - st.y * v.k;
        v.vx = v.vy = 0;
      },
    };

    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const first = w === 0;
      w = r.width;
      h = r.height;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      if (first || !touched) fit();
      else {
        const { minX, minY, maxX, maxY } = model.bounds;
        fitK = Math.min(
          Math.max(w - PAD.left - PAD.right, 120) / (maxX - minX),
          Math.max(h - PAD.top - PAD.bottom, 120) / (maxY - minY),
        );
      }
      family = getComputedStyle(canvas).getPropertyValue("--font-sans").trim() || family;
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    // ---- Interacción -------------------------------------------------------
    const onDown = (e: PointerEvent) => {
      touched = true;
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      dragging = true;
      v.vx = v.vy = 0;
      if (pointers.size === 2) {
        const [p, q] = [...pointers.values()];
        pinch = Math.hypot(p.x - q.x, p.y - q.y);
      }
      canvas.style.cursor = "grabbing";
    };
    const onMove = (e: PointerEvent) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const cur = { x: e.offsetX, y: e.offsetY };
      if (pointers.size === 1) {
        v.tx += cur.x - prev.x;
        v.ty += cur.y - prev.y;
        v.vx = 0.7 * v.vx + 0.3 * (cur.x - prev.x);
        v.vy = 0.7 * v.vy + 0.3 * (cur.y - prev.y);
      }
      pointers.set(e.pointerId, cur);
      if (pointers.size === 2) {
        const [p, q] = [...pointers.values()];
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (pinch > 0) {
          const f = d / pinch;
          const nk = clamp(v.k * f, fitK * 0.7, fitK * MAX_ZOOM_OVER_FIT);
          const mx = (p.x + q.x) / 2;
          const my = (p.y + q.y) / 2;
          v.tx = mx - ((mx - v.tx) / v.k) * nk;
          v.ty = my - ((my - v.ty) / v.k) * nk;
          v.k = v.tk = nk;
        }
        pinch = d;
      }
    };
    const onUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      pinch = 0;
      if (pointers.size === 0) {
        dragging = false;
        canvas.style.cursor = "grab";
        if (reduced) v.vx = v.vy = 0;
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (!wheelRef.current && !e.ctrlKey && !e.metaKey) return; // deja que la página haga scroll
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 100 : e.deltaY;
      zoomAt(Math.exp(-dy * 0.0016), e.offsetX, e.offsetY);
    };
    const onKey = (e: KeyboardEvent) => {
      const step = 80;
      const moves: Record<string, [number, number]> = {
        ArrowLeft: [step, 0],
        ArrowRight: [-step, 0],
        ArrowUp: [0, step],
        ArrowDown: [0, -step],
      };
      if (moves[e.key]) {
        touched = true;
        v.tx += moves[e.key][0];
        v.ty += moves[e.key][1];
      } else if (e.key === "+" || e.key === "=") api.current.zoomBy(1.4);
      else if (e.key === "-") api.current.zoomBy(1 / 1.4);
      else if (e.key === "0") fit();
      else return;
      e.preventDefault();
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("keydown", onKey);

    // ---- Dibujo ------------------------------------------------------------
    const measure = (text: string, font: string) => {
      const key = font + text;
      let m = textW.get(key);
      if (m === undefined) {
        ctx.font = font;
        m = ctx.measureText(text).width;
        textW.set(key, m);
      }
      return m;
    };

    const draw = (now: number) => {
      const k = v.k;
      const vis = (l: number) => !hiddenRef.current.has(l);
      const lw = clamp(2.4 + Math.log2(k / fitK) * 1.1, 2.4, 6.5);
      const gap = lw + 1.6;
      const sx = (x: number) => x * k + v.tx;
      const sy = (y: number) => y * k + v.ty;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Mapa base: tiles del nivel de zoom que mejor encaja; mientras carga uno, se estira su ancestro.
      ctx.filter = "grayscale(0.85) contrast(0.88) brightness(1.1)"; // tiles más apagados para que destaquen las líneas
      const z = clamp(Math.round(Math.log2(156543.03 * cosLat * k)), TILE_MIN_Z, TILE_MAX_Z);
      const ta = tileX(lng0 + (0 - v.tx) / k / mLng, z);
      const tb = tileX(lng0 + (w - v.tx) / k / mLng, z);
      const tc = tileY(lat0 - (0 - v.ty) / k / mLat, z);
      const td = tileY(lat0 - (h - v.ty) / k / mLat, z);
      if ((Math.floor(tb) - Math.floor(ta) + 1) * (Math.floor(td) - Math.floor(tc) + 1) <= 80) {
        for (let ty = Math.floor(tc); ty <= Math.floor(td); ty++) {
          for (let tx = Math.floor(ta); tx <= Math.floor(tb); tx++) {
            const x0 = Math.floor(sx(proj.x(lngOf(tx, z))));
            const x1 = Math.ceil(sx(proj.x(lngOf(tx + 1, z))));
            const y0 = Math.floor(sy(proj.y(latOf(ty, z))));
            const y1 = Math.ceil(sy(proj.y(latOf(ty + 1, z))));
            const img = getTile(z, tx, ty, true);
            if (img) {
              ctx.drawImage(img, x0, y0, x1 - x0, y1 - y0);
              continue;
            }
            for (let up = 1; up <= 4 && z - up >= 0; up++) {
              const parent = getTile(z - up, tx >> up, ty >> up, false);
              if (!parent) continue;
              const size = parent.naturalWidth / 2 ** up;
              ctx.drawImage(parent, (tx - ((tx >> up) << up)) * size, (ty - ((ty >> up) << up)) * size, size, size, x0, y0, x1 - x0, y1 - y0);
              break;
            }
          }
        }
      }

      ctx.filter = "none";

      // Líneas: primero los halos de todas, luego los trazos, para que ningún halo tape a otra línea.
      const strokes: Array<{ pts: Pt[]; color: string }> = [];
      for (const seg of model.segs) {
        const lanes = seg.lines.filter(vis);
        if (!lanes.length) continue;
        const sp = seg.pts.map((p) => ({ x: sx(p.x), y: sy(p.y) }));
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const p of sp) {
          minX = Math.min(minX, p.x);
          maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y);
          maxY = Math.max(maxY, p.y);
        }
        if (maxX < -40 || minX > w + 40 || maxY < -40 || minY > h + 40) continue;
        lanes.forEach((line, i) => {
          strokes.push({ pts: offsetPoly(sp, (i - (lanes.length - 1) / 2) * gap), color: model.color[line] });
        });
      }
      const radius = 16;
      ctx.lineWidth = lw + 4;
      for (const s of strokes) {
        ctx.strokeStyle = s.color + "2E";
        strokeRounded(ctx, s.pts, radius);
      }
      ctx.lineWidth = lw;
      for (const s of strokes) {
        ctx.strokeStyle = s.color;
        strokeRounded(ctx, s.pts, radius);
      }

      // Estaciones.
      const nr = lw * 0.9 + 1.5;
      const detailed = k > fitK * 1.5;
      const nodeBoxes: Box[] = [];
      const shown: Array<{ id: string; x: number; y: number; priority: number; name: string; half: number }> = [];
      for (const st of model.stations) {
        const eff = st.lines.filter(vis);
        if (!eff.length) continue;
        const x = sx(st.x);
        const y = sy(st.y);
        if (x < -60 || x > w + 60 || y < -60 || y > h + 60) continue;
        const par = Math.max(1, ...st.segs.map((s) => s.lines.filter(vis).length));
        const transfer = eff.length > 1;
        const thick = nr * 2;
        const long = transfer && detailed ? (par - 1) * gap + thick : thick;
        ctx.save();
        ctx.translate(x, y);
        if (transfer) {
          ctx.rotate(st.angle);
          if (detailed) {
            ctx.beginPath();
            ctx.roundRect(-thick / 2 - 3, -long / 2 - 3, thick + 6, long + 6, (thick + 6) / 2);
            ctx.strokeStyle = "rgba(24,32,29,0.28)";
            ctx.lineWidth = 1;
            ctx.stroke();
          }
          ctx.beginPath();
          ctx.roundRect(-thick / 2, -long / 2, thick, long, thick / 2);
          ctx.fillStyle = "#FFFFFF";
          ctx.fill();
          ctx.strokeStyle = INK;
          ctx.lineWidth = detailed ? 2 : 1.25;
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, nr, 0, Math.PI * 2);
          ctx.fillStyle = "#FFFFFF";
          ctx.fill();
          ctx.strokeStyle = model.color[eff[0]];
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        ctx.restore();
        const half = transfer ? long / 2 + 4 : nr + 2;
        nodeBoxes.push({ x: x - half, y: y - half, w: half * 2, h: half * 2 });
        shown.push({ id: st.id, x, y, priority: st.priority, name: st.name, half });
      }

      // Trenes de prueba.
      const nowSec = now / 1000;
      for (const plan of plans) {
        if (!vis(plan.lineId)) continue;
        const state = demoState(plan, nowSec);
        const seg = model.segByKey.get(pairKey(state.from, state.to));
        if (!seg) continue;
        const forward = seg.a === state.from;
        const pos = pointOnSeg(seg, forward ? state.s : 1 - state.s);
        const lanes = seg.lines.filter(vis);
        const off = (lanes.indexOf(plan.lineId) - (lanes.length - 1) / 2) * gap;
        const travel = (forward ? 1 : -1) * state.dir;
        const heading = Math.atan2(pos.ty * travel, pos.tx * travel);
        const px = sx(pos.x) - pos.ty * off;
        const py = sy(pos.y) + pos.tx * off;
        const len = clamp(lw * 3.4, 12, 24);
        const wid = clamp(lw * 1.7, 6, 12);
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(heading);
        ctx.beginPath();
        ctx.roundRect(-len / 2, -wid / 2, len, wid, wid / 2);
        ctx.fillStyle = model.color[plan.lineId];
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(len / 2 - 1.5, 0);
        ctx.lineTo(len / 2 - wid * 0.55, -wid * 0.3);
        ctx.lineTo(len / 2 - wid * 0.55, wid * 0.3);
        ctx.closePath();
        ctx.fillStyle = model.textColor[plan.lineId];
        ctx.fill();
        ctx.restore();
      }

      // Etiquetas con nivel de detalle y sin colisiones.
      const minorOk = k >= fitK * 1.8;
      const order = shown
        .filter((s) => s.priority >= 2 || minorOk)
        .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
      const placed: Box[] = [];
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      for (const s of order) {
        const font = `${s.priority >= 2 ? 600 : 500} ${LABEL_PX}px ${family}`;
        const tw = measure(s.name, font);
        const th = LABEL_PX + 4;
        const g = s.half + 5;
        const candidates: Array<[number, number, CanvasTextAlign]> = [
          [s.x + g, s.y, "left"],
          [s.x - g, s.y, "right"],
          [s.x, s.y - g - th / 2, "center"],
          [s.x, s.y + g + th / 2, "center"],
        ];
        for (const [x, y, align] of candidates) {
          const bx = align === "left" ? x : align === "right" ? x - tw : x - tw / 2;
          const box: Box = { x: bx - 2, y: y - th / 2, w: tw + 4, h: th };
          if (box.x < 4 || box.x + box.w > w - 4 || box.y < 4 || box.y + box.h > h - 4) continue;
          if (placed.some((p) => overlaps(p, box))) continue;
          if (nodeBoxes.some((p) => overlaps(p, box))) continue;
          placed.push(box);
          ctx.font = font;
          ctx.textAlign = align;
          ctx.lineWidth = 4;
          ctx.strokeStyle = "rgba(247,248,245,0.92)";
          ctx.strokeText(s.name, x, y);
          ctx.fillStyle = INK;
          ctx.fillText(s.name, x, y);
          break;
        }
      }
    };

    const frame = (now: number) => {
      const dt = Math.min(now - last, 64);
      last = now;
      if (Math.abs(v.tk - v.k) > v.k * 1e-4) {
        const nk = v.k + (v.tk - v.k) * (1 - Math.exp(-dt / 90));
        v.tx = v.ax - ((v.ax - v.tx) / v.k) * nk;
        v.ty = v.ay - ((v.ay - v.ty) / v.k) * nk;
        v.k = nk;
      }
      if (!dragging && (Math.abs(v.vx) > 0.02 || Math.abs(v.vy) > 0.02)) {
        const f = dt / 16.67;
        v.tx += v.vx * f;
        v.ty += v.vy * f;
        const damp = Math.pow(0.92, f);
        v.vx *= damp;
        v.vy *= damp;
      }
      clampView();
      draw(now);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("keydown", onKey);
    };
  }, [graph, model]);

  return (
    <canvas
      ref={canvasRef}
      className="map-canvas"
      tabIndex={0}
      role="img"
      aria-label="Mapa de la red de Metrovalencia. Flechas para desplazar, más y menos para hacer zoom, cero para encuadrar."
    />
  );
}
