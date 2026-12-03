"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { demoPlans } from "@/lib/map/demo";
import { buildModel } from "@/lib/map/model";
import { deepFreeze } from "@/lib/network/freeze";
import type { NetworkGraph } from "@/lib/network/schema";
import { StationSearch } from "./StationSearch";
import { Clock, Dock, Header, ZoomControls, expandIcon } from "./Chrome";
import { MapCanvas, type MapHandle } from "./MapCanvas";

export function Landing({ graph }: { graph: NetworkGraph }) {
  const frozen = useMemo(() => deepFreeze(graph), [graph]);
  const model = useMemo(() => buildModel(frozen), [frozen]);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const map = useRef<MapHandle>(null);
  const lineTokens = useMemo(
    () => Object.fromEntries(frozen.lines.map((l) => [`--line-${l.id}`, l.color])) as CSSProperties,
    [frozen],
  );

  const stats = useMemo(() => {
    const all = Object.values(frozen.stations);
    const perLine = frozen.lines.map((l) => ({ line: l, count: all.filter((s) => s.lines.includes(l.id)).length }));
    const interchanges = all
      .filter((s) => s.isTransfer)
      .sort((a, b) => b.lines.length - a.lines.length || a.name.localeCompare(b.name));
    return {
      stations: all.length,
      interchanges,
      termini: all.filter((s) => s.isTerminus).length,
      perLine,
      maxCount: Math.max(...perLine.map((p) => p.count)),
      demoTrains: demoPlans(frozen).length,
    };
  }, [frozen]);

  const toggle = useCallback(
    (id: number) =>
      setHidden((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const isolate = useCallback(
    (id: number) => setHidden(new Set(frozen.lines.map((l) => l.id).filter((l) => l !== id))),
    [frozen],
  );

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setExpanded(false);
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [expanded]);

  return (
    <div className="page" style={lineTokens}>
      <div className="topbar">Modo demo · los trenes y horarios mostrados son de prueba, no son reales</div>
      <Header />

      <section className="hero">
        <div className="hero-inner">
          <div>
            <p className="eyebrow">València · Metrovalencia</p>
            <h1>Tu metro, en el mapa.</h1>
            <p className="lede">
              {frozen.lines.length} líneas y {stats.stations} estaciones. Busca una parada y mira los próximos trenes. De momento
              los horarios y los trenes del mapa son de demostración.
            </p>
            <Clock />
          </div>
          <div className="card search-card">
            <StationSearch
              graph={frozen}
              onPick={(id) => {
                map.current?.focus(id);
                document.getElementById("mapa")?.scrollIntoView({ behavior: "smooth", block: "center" });
              }}
            />
          </div>
        </div>
      </section>

      <section className="bento" aria-label="Resumen de la red">
        <article id="mapa" className={expanded ? "card map-card expanded" : "card map-card"}>
          <MapCanvas graph={frozen} model={model} hidden={hidden} handleRef={map} wheelZoom={expanded} />
          <ul className="sr-only" aria-label="Estaciones de la red">
            {model.stations.map((s) => (
              <li key={s.id}>
                {s.name}. Líneas: {s.lines.join(", ")}
              </li>
            ))}
          </ul>
          <button
            className="floating rail-btn expand"
            onClick={() => {
              setExpanded((e) => !e);
              map.current?.fit();
            }}
            aria-label={expanded ? "Cerrar pantalla completa" : "Mapa en pantalla completa"}
            title={expanded ? "Cerrar (Esc)" : "Pantalla completa"}
          >
            {expandIcon}
          </button>
          {!expanded && <span className="map-hint">Ctrl + rueda para hacer zoom</span>}
          <ZoomControls onZoom={(f) => map.current?.zoomBy(f)} onFit={() => map.current?.fit()} />
          <Dock lines={frozen.lines} hidden={hidden} onToggle={toggle} onIsolate={isolate} onAll={() => setHidden(new Set())} />
          <span className="attribution">© OpenStreetMap contributors</span>
        </article>

        <article className="card">
          <h2>Estaciones por línea</h2>
          <ul className="bars">
            {stats.perLine.map(({ line, count }) => (
              <li key={line.id} title={`${line.name}: ${line.from} – ${line.to}`}>
                <span className="chip line on static" style={{ ["--c" as string]: line.color, ["--t" as string]: line.textColor }}>
                  {line.id}
                </span>
                <span className="bar">
                  <span style={{ width: `${(count / stats.maxCount) * 100}%`, background: line.color }} />
                </span>
                <span className="mono">{count}</span>
              </li>
            ))}
          </ul>
        </article>

        <article className="card">
          <h2>Mayores correspondencias</h2>
          <ul className="xfers">
            {stats.interchanges.slice(0, 6).map((s) => (
              <li key={s.id}>
                <span>{s.name}</span>
                <span className="dots">
                  {s.lines.map((l) => (
                    <i key={l} style={{ background: `var(--line-${l})` }} title={`Línea ${l}`} />
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </article>

        <article className="card status">
          <h2>Estado del proyecto</h2>
          <ul className="phases">
            <li className="done">Fase 1 · Red y mapa</li>
            <li className="done">Mapa base de València</li>
            <li>Fase 2 · Posiciones en tiempo real</li>
            <li>Fase 2 · Ficha de tren y de estación</li>
          </ul>
          <p className="note">Modo demo: {stats.demoTrains} trenes de prueba recorren la red. No son reales.</p>
        </article>
      </section>
    </div>
  );
}
