import { Landing } from "@/components/Landing";
import { loadNetwork } from "@/lib/network/load";

export default async function Home() {
  const result = await loadNetwork();

  if (!result.ok) {
    return (
      <main className="diagnostic">
        <h1>No se pudo cargar la red</h1>
        <p>LogicaMetros.md contiene datos que no pasan la validación, así que el mapa no se inicia.</p>
        <ul>
          {result.errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      </main>
    );
  }

  return <Landing graph={result.graph} />;
}
