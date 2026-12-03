"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { Line } from "@/lib/network/schema";

const svg = (children: ReactNode) => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

const icons = {
  search: svg(<><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4-4" /></>),
  pulse: svg(<path d="M3 12h4l2.5-6 4 12 2.5-6H21" />),
  sliders: svg(<><path d="M4 7h10M18 7h2M4 17h2M10 17h10" /><circle cx="16" cy="7" r="2" /><circle cx="8" cy="17" r="2" /></>),
  plus: svg(<path d="M12 5v14M5 12h14" />),
  minus: svg(<path d="M5 12h14" />),
  expand: svg(<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />),
  fit: svg(<path d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4" />),
};

export const expandIcon = icons.expand;

const SOON = "Próximamente";

export function Header() {
  return (
    <header className="floating header">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">m</span>
        <span className="brand-name">
          <b>metro</b>valencia
        </span>
        <span className="brand-word">Live Tracker</span>
      </div>
      <nav className="nav" aria-label="Principal">
        <span className="nav-item active" aria-current="page">
          Mapa en vivo
        </span>
        {["Líneas", "Horarios", "Planificador"].map((label) => (
          <button key={label} className="nav-item" disabled title={SOON}>
            {label}
          </button>
        ))}
      </nav>
      <div className="header-actions">
        <button className="circle" disabled title={SOON} aria-label="Buscar estación (próximamente)">
          {icons.search}
        </button>
        <button className="circle" disabled title={SOON} aria-label="Estado del servicio (próximamente)">
          {icons.pulse}
        </button>
        <button className="circle" disabled title={SOON} aria-label="Preferencias (próximamente)">
          {icons.sliders}
        </button>
      </div>
    </header>
  );
}

export function ZoomControls({ onZoom, onFit }: { onZoom: (factor: number) => void; onFit: () => void }) {
  return (
    <div className="floating zoom" role="group" aria-label="Zoom del mapa">
      <button className="rail-btn" onClick={() => onZoom(1.6)} aria-label="Acercar">
        {icons.plus}
      </button>
      <button className="rail-btn" onClick={() => onZoom(1 / 1.6)} aria-label="Alejar">
        {icons.minus}
      </button>
      <button className="rail-btn" onClick={onFit} aria-label="Encuadrar toda la red">
        {icons.fit}
      </button>
    </div>
  );
}

const clockFormat = new Intl.DateTimeFormat("es-ES", {
  timeZone: "Europe/Madrid",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const dateFormat = new Intl.DateTimeFormat("es-ES", {
  timeZone: "Europe/Madrid",
  weekday: "long",
  day: "numeric",
  month: "long",
});

export function Clock() {
  const [now, setNow] = useState<[string, string] | null>(null);
  useEffect(() => {
    const tick = () => {
      const d = new Date();
      setNow([clockFormat.format(d), dateFormat.format(d)]);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="clock-block">
      <span className="mono clock">{now?.[0] ?? "--:--:--"}</span>
      <span className="dock-label">{now?.[1] ?? "València"}</span>
    </div>
  );
}

interface DockProps {
  lines: Line[];
  hidden: ReadonlySet<number>;
  onToggle: (id: number) => void;
  onIsolate: (id: number) => void;
  onAll: () => void;
}

export function Dock({ lines, hidden, onToggle, onIsolate, onAll }: DockProps) {
  return (
    <footer className="floating dock">
      <div className="dock-cell">
        <span className="status-dot" aria-hidden="true" />
        <span>
          <strong>Modo demo</strong>
          <span className="dock-label">Trenes de prueba, no son reales</span>
        </span>
      </div>
      <div className="dock-cell chips" role="group" aria-label="Filtrar líneas">
        <button className={hidden.size === 0 ? "chip all active" : "chip all"} onClick={onAll} aria-pressed={hidden.size === 0}>
          Todas
        </button>
        {lines.map((l) => {
          const on = !hidden.has(l.id);
          return (
            <button
              key={l.id}
              className={on ? "chip line on" : "chip line"}
              style={{ ["--c" as string]: l.color, ["--t" as string]: l.textColor }}
              onClick={(e) => (e.shiftKey ? onIsolate(l.id) : onToggle(l.id))}
              onDoubleClick={() => onIsolate(l.id)}
              aria-pressed={on}
              aria-label={`${l.name}: ${l.from} – ${l.to}`}
              title={`${l.name}: ${l.from} – ${l.to}. Mayús + clic o doble clic: aislar`}
            >
              {l.id}
            </button>
          );
        })}
      </div>
    </footer>
  );
}
