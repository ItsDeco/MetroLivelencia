"use client";

import { useEffect, useMemo, useState } from "react";
import type { NetworkGraph } from "@/lib/network/schema";

const norm = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// Horarios de DEMOSTRACIÓN: frecuencia fija por línea y desfase por estación. No son datos reales.
function nextMinutes(nowSec: number, headwayMin: number, seed: number) {
  const hw = headwayMin * 60;
  const first = hw - ((nowSec + seed * 37) % hw);
  return [0, 1, 2].map((i) => Math.max(1, Math.ceil((first + i * hw) / 60)));
}

export function StationSearch({ graph, onPick }: { graph: NetworkGraph; onPick: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 5000);
    return () => clearInterval(id);
  }, []);

  const stations = useMemo(() => Object.values(graph.stations).sort((a, b) => a.name.localeCompare(b.name)), [graph]);
  const matches = useMemo(() => {
    const q = norm(query.trim());
    return q ? stations.filter((s) => norm(s.name).includes(q)).slice(0, 7) : [];
  }, [stations, query]);
  const station = selected ? graph.stations[selected] : null;

  const pick = (id: string) => {
    setSelected(id);
    setQuery(graph.stations[id].name);
    onPick(id);
  };

  const rows = station
    ? station.lines.flatMap((lid) => {
        const line = graph.lines.find((l) => l.id === lid)!;
        const here = norm(station.name);
        return [line.from, line.to]
          .filter((dest) => norm(dest) !== here)
          .map((dest) => ({ line, dest, mins: nextMinutes(now, 5 + (lid % 4) * 2, Number(station.id) + lid + dest.length) }));
      })
    : [];

  return (
    <div className="search">
      <label htmlFor="stop" className="search-label">
        Busca una parada
      </label>
      <input
        id="stop"
        className="search-input"
        value={query}
        placeholder="Ej.: Àngel Guimerà, Xàtiva, Aeroport…"
        autoComplete="off"
        onChange={(e) => {
          setQuery(e.target.value);
          setSelected(null);
        }}
      />
      {!station && matches.length > 0 && (
        <ul className="suggest" role="listbox">
          {matches.map((s) => (
            <li key={s.id}>
              <button role="option" aria-selected={false} onClick={() => pick(s.id)}>
                <span>{s.name}</span>
                <span className="dots">
                  {s.lines.map((l) => (
                    <i key={l} style={{ background: `var(--line-${l})` }} />
                  ))}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {station && (
        <div className="departures">
          <p className="note">Próximos trenes · horario de demostración, no es real</p>
          <ul>
            {rows.map(({ line, dest, mins }) => (
              <li key={`${line.id}-${dest}`}>
                <span className="chip line on static" style={{ ["--c" as string]: line.color, ["--t" as string]: line.textColor }}>
                  {line.id}
                </span>
                <span className="dest">{dest}</span>
                <span className="mono mins">{mins.map((m) => `${m} min`).join(" · ")}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
