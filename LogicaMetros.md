# LogicaMetros: cómo calcula la app la posición de los metros

Objetivo: mostrar en un mapa/línea dónde está cada tren de Metrovalencia **ahora mismo**, sin tener GPS ni feed GTFS-RT oficial.

La posición no se mide: se **estima**. Se parte de la única señal en tiempo real que FGV expone (los minutos hasta el próximo tren en cada parada) y se completa con el tiempo de recorrido entre paradas.

---

## 1. Fuentes de datos

| Dato | Origen | Cambia |
|---|---|---|
| Paradas de cada línea, en orden | HTML de `metrovalencia.es/ca/consulta-estaciones/` (`estacion-{id} linea-{n}`). Se extrae una vez y se guarda como `stations.json` | Casi nunca |
| Tiempos de llegada por parada | Endpoint interno no oficial `POST /wp-admin/admin-ajax.php` con `action=formularios_ajax` y `data=action=info-estacion&id={id}` | Cada pocos segundos |
| Tiempo de tramo entre paradas | Aprendido de las propias observaciones (ver sección 5). Opcional: sembrado con GTFS estático (`stop_times.txt`) | Se afina con el tiempo |

La respuesta del endpoint es HTML dentro de un JSON. Por parada devuelve una lista de `(destino, minutos)`:

```
Montortal -> [(Seminari-CEU, 2), (Castelló, 24), (Seminari-CEU, 46), ...]
```

Limitaciones de esta señal (condicionan todo el diseño):

- **No hay `train_id`.** No se sabe si el "2 min" de una parada y el "5 min" de la siguiente son el mismo tren.
- El destino indica la **dirección**, no la línea. En tramos compartidos (p. ej. Torrent, València Sud, Pl. Espanya) aparecen destinos de varias líneas mezclados.
- Pasada una hora el endpoint cambia a "1 h", "2 h". Esos valores se ignoran.
- Los minutos están redondeados: precisión de ±1 min.

---

## 2. Modelo de la red

Cada línea es una lista ordenada de paradas. Una **dirección** es un sentido de recorrido de esa lista.

```
Línea 1:  idx 0 Castelló ── 1 Alberic ── ... ── 36 Seminari-CEU ── 39 Bétera
          sentido "ida"   = índices crecientes   (destino final: Seminari-CEU / Bétera)
          sentido "vuelta" = índices decrecientes (destino final: Castelló)
```

- **Tramo (leg)** = par de paradas consecutivas `(i, i+1)` de una línea y sentido. Es la unidad donde puede estar un tren.
- Cada tramo guarda `legSeconds[i]`: segundos típicos para recorrerlo.
- Una parada puede pertenecer a varias líneas (intercambiadores). Se modela como un nodo con varias aristas.
- **Mapa destino → (línea, sentido)**: tabla estática que traduce la etiqueta "→ Seminari-CEU" a "línea 1, ida". Donde la etiqueta sea ambigua entre líneas, se desambigua con la parada anterior/siguiente observada.

---

## 3. Qué es un tren en la app

La app mantiene una lista de **trenes hipotéticos** que ella misma crea y sigue:

```ts
type Train = {
  id: string;            // generado por la app, no existe en FGV
  line: number;
  direction: "ida" | "vuelta";
  lastStopIdx: number;   // última parada de la que se sabe que salió
  departedAt: number;    // timestamp (ms) de esa salida
  nextStopIdx: number;
  etaAtNext: number;     // segundos estimados hasta nextStopIdx
  confidence: number;    // 0..1, baja si hace tiempo que no se confirma
  lastSeen: number;      // última observación que lo confirmó
};
```

Estados: `approaching` (ETA ≤ 1 min a una parada), `at_station` (ETA 0), `between` (salió y viaja al siguiente), `lost` (sin confirmación demasiado tiempo).

---

## 4. Cálculo de la posición

### 4.1 Eventos que fijan la posición exacta

Una parada solo da dos eventos fiables, y son los **anclajes** de todo el cálculo:

1. **Llegada**: un tren pasa a mostrar `0 min` en la parada `i`.
2. **Salida**: ese tren deja de aparecer en la lista de la parada `i`.

En el instante de la salida se conoce la posición con certeza (parada `i`) y se fija `departedAt`.

### 4.2 Interpolación entre anclajes

Entre dos anclajes el tren viaja por un tramo. Su posición se interpola por tiempo:

```
elapsed   = ahora - departedAt
progreso  = clamp(elapsed / legSeconds[i], 0, 1)      // 0 = parada i, 1 = parada i+1
posición  = lerp(coord(i), coord(i+1), progreso)
etaNext   = max(0, legSeconds[i] - elapsed)
```

Si `progreso` llega a 1 y no se ha visto la llegada, el tren se queda "retenido" al final del tramo (no se adelanta) hasta que llegue la confirmación.

### 4.3 Corrección con la ETA observada

La interpolación asume velocidad nominal. Cuando se consulta la parada `nextStopIdx` y devuelve `m` minutos para ese tren, se contrasta con la predicción:

```
predicho = etaNext (segundos)
observado = m * 60 (±60 s por el redondeo)
si |predicho - observado| <= tolerancia  -> confirma, sube confidence
si no                                    -> reajusta departedAt/etaNext al valor observado
                                            (el tren va con retraso o adelantado)
```

Esto mantiene la estimación pegada a la realidad aunque haya retrasos.

---

## 5. Identificar "el mismo tren" entre paradas

Sin `train_id`, el emparejamiento se hace por **cadena de ETA consistentes**:

Un tren con destino D que va a llegar a la parada `i` en `t` minutos debería llegar a la parada `i+1` en aproximadamente `t + legMinutes[i]`. Se empareja cada ETA observada con el tren cuya predicción esté más cerca (algoritmo húngaro o greedy por distancia mínima), con estas reglas:

- Solo se empareja dentro de la misma `(línea, sentido)`.
- La diferencia máxima aceptada es `±1.5 min` (redondeo + variación normal).
- Una ETA que no empareja con ningún tren existente **crea un tren nuevo** (entró en la zona observada).
- Un tren que no recibe emparejamiento durante N ciclos baja su `confidence`; por debajo de un umbral pasa a `lost` y se elimina.
- Si dos trenes quedan a menos de 1 min entre sí, el emparejamiento es ambiguo: se mantienen ambos y se marca `confidence` reducida.

### Aprendizaje de `legSeconds`

Cada vez que un tren confirmado pasa de `0 min` en la parada `i` a `0 min` en la `i+1`, se obtiene un tiempo real de tramo. Se actualiza con media móvil exponencial:

```
legSeconds[i] = 0.8 * legSeconds[i] + 0.2 * medido
```

Se guardan por franja horaria (punta / valle / noche) porque los tiempos cambian.

---

## 6. Estrategia de consultas: pocas peticiones

El endpoint es el servidor de producción de FGV (Apache, sin caché: `Cache-Control: no-store`, cada llamada ejecuta WordPress completo). No hay límite documentado. Por tanto la regla es **consultar lo mínimo**.

Principios:

1. **Solo el servidor consulta.** Los navegadores de los usuarios nunca llaman a FGV; leen de nuestra propia API (`/api/trains`). Da igual cuántos usuarios haya: el tráfico hacia FGV es constante.
2. **Un único proceso poller**, sin paralelismo.
3. **Consulta dirigida, no barrido total.** En vez de pedir las 40 paradas de una línea cada vez:
   - Cada tren activo tiene una parada "objetivo" (`nextStopIdx`). Solo se consulta esa parada, y justo cuando se espera su llegada.
   - Cadencia adaptativa según la ETA del tren más cercano a cada parada objetivo:

     | ETA al objetivo | Intervalo de consulta |
     |---|---|
     | > 5 min | no se consulta (se interpola) |
     | 2–5 min | 30 s |
     | < 2 min | 10–15 s (para no perder el `0 → desaparece`) |
     | tren sin confirmar | consulta de rescate de la parada siguiente (salto de 2 paradas) |

4. **Barrido de descubrimiento** (para encontrar trenes nuevos o perdidos): un barrido lento de paradas espaciadas de 2 en 2, repartido en el tiempo (p. ej. una parada cada 10–15 s), no todas a la vez.
5. **Jitter** aleatorio ±20 % en los intervalos.
6. **Backoff exponencial** ante cualquier respuesta que no sea 200 (403, 429, 5xx, timeout, captcha): se duplica la espera hasta un máximo y se registra.
7. **Techo duro global** de ~1 petición cada 3 s aunque la lógica pida más.
8. Respuestas cacheadas en memoria 10 s para no repetir la misma parada.

Presupuesto orientativo para una línea con 3-4 trenes activos: unas **4-8 peticiones por minuto**.

---

## 7. Flujo completo (un ciclo)

```
poller (servidor)
  1. elige qué paradas consultar según la sección 6
  2. POST info-estacion -> parsea [(destino, minutos)]
  3. traduce destino -> (línea, sentido)
  4. empareja cada ETA con un tren existente (sección 5) o crea uno nuevo
  5. detecta llegadas (0 min) y salidas (desaparece) -> fija anclajes
  6. actualiza legSeconds si hay tramo completo medido
  7. recalcula posición/ETA de todos los trenes por interpolación (sección 4)
  8. guarda el estado en el almacén compartido

cliente (navegador)
  - GET /api/trains cada 2-5 s
  - anima el avance entre lecturas con la misma interpolación
```

---

## 8. Arquitectura en Next.js

```
app/
  api/trains/route.ts      GET: devuelve el estado actual de trenes (lee del almacén)
  page.tsx                 UI: línea con paradas y trenes animados
lib/
  fgv.ts                   fetch + parseo del endpoint info-estacion
  network.ts               líneas, paradas, tramos, mapa destino->línea/sentido
  tracker.ts               trenes, emparejamiento, interpolación, corrección
  poller.ts                planificador de consultas (sección 6)
data/
  stations.json            paradas por línea (extraído de consulta-estaciones)
```

El **poller no puede vivir en una función serverless** normal (no mantiene un bucle). Opciones:

- Desarrollo local: `setInterval` en un proceso Node aparte (`npm run poller`).
- Producción: tarea programada (Vercel Schedules / cron) que ejecuta un ciclo corto y escribe en un almacén compartido (Redis/Upstash o similar), o un worker de larga duración.

Mientras se desarrolla, el estado puede ir en memoria/fichero JSON.

---

## 9. Fiabilidad y límites conocidos

- **Es una estimación, no tracking real.** Error esperado de una o dos paradas en momentos de poca información.
- Endpoint **no oficial**: puede cambiar de formato o dejar de funcionar sin aviso. El parseo debe fallar de forma controlada y avisar.
- Posibles condiciones de uso restrictivas sobre acceso automatizado: revisar antes de publicar.
- Si no hay señal nueva durante un tiempo, la UI debe mostrar el tren como "estimado" o ocultarlo, nunca como dato fresco.
- Casos difíciles: dos trenes seguidos muy próximos, trenes que acortan recorrido o cambian de línea, interrupciones del servicio, tramos de vía única.

---

## 10. Orden de construcción propuesto

1. `fgv.ts`: consultar una parada y parsear `(destino, minutos)` (ya validado manualmente).
2. `network.ts` + `stations.json`: una línea (la 1) con sus tramos y tiempos nominales.
3. `tracker.ts`: un solo tren, interpolación pura, con tests.
4. Emparejamiento por cadena de ETA y corrección (sección 5).
5. `poller.ts` con cadencia adaptativa, jitter y backoff.
6. `/api/trains` y la UI de una línea.
7. Resto de líneas y tramos compartidos.
