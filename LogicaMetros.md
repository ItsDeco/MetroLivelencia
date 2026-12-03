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

### 2.1 Grafo de paradas: un diccionario construido una sola vez

Para que los cálculos entre paradas sean triviales, la red se representa como un **grafo**: cada parada es un **nodo** y cada conexión entre paradas consecutivas es una **arista**. Se guarda como un diccionario indexado por id de parada, de forma que saber "qué hay antes/después de X" sea un acceso directo, sin recorrer listas ni recalcular nada.

```ts
type Node = {
  id: number;                 // id de FGV (el mismo que usa info-estacion)
  name: string;
  lines: number[];            // líneas que pasan por la parada (>1 = intercambiador)
  edges: Edge[];              // conexiones con paradas vecinas
};

type Edge = {
  to: number;                 // id de la parada vecina
  line: number;
  direction: "ida" | "vuelta";
  legSeconds: number;         // tiempo de recorrido de este tramo
};

type Graph = Record<number, Node>;   // diccionario: id de parada -> nodo
```

Ejemplo (Línea 1):

```
graph[2]  = { name: "Alberic", lines: [1], edges: [
  { to: 3, line: 1, direction: "ida",    legSeconds: 190 },   // -> Massalavés
  { to: 1, line: 1, direction: "vuelta", legSeconds: 190 },   // -> Castelló
]}
```

Qué se gana con esto:

- **Vecinos en O(1)**: `graph[id].edges` da las paradas siguientes sin buscar.
- **Intercambiadores gratis**: una parada con varias líneas es un único nodo con aristas de varias líneas, sin duplicados.
- **Distancia entre dos paradas**: sumar `legSeconds` siguiendo las aristas (recorrido, o Dijkstra si hay bifurcaciones). Es lo que permite el salto de "2 paradas" de la sección 6 sin recalcular el camino cada vez.
- **Interpolación directa**: la posición de un tren entre `i` e `i+1` se saca de la arista, sin tocar nada más.

**Se carga una sola vez.** El grafo se construye al arrancar (al cargar el módulo o al iniciar la página/servidor) a partir de `stations.json`, y a partir de ahí es una estructura en memoria que solo se **lee**:

- Todos los cálculos (interpolación, emparejamiento de trenes, distancias) trabajan sobre ese mapa ya generado; ninguno lo reconstruye.
- Lo único que cambia con el tiempo es `legSeconds` (el aprendizaje de la sección 5), que se actualiza **en su sitio** dentro de la arista, sin regenerar el grafo.
- En Next.js se hace con un módulo que construye el diccionario una vez y lo exporta (`export const graph = buildGraph(stations)`): al importarlo desde cualquier parte, todos comparten la misma instancia ya creada.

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
  network.ts               construye el grafo de paradas una sola vez (sección 2.1) + mapa destino->línea/sentido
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
2. `network.ts` + `stations.json`: grafo de paradas (diccionario nodo -> aristas) de una línea (la 1), con tiempos nominales, construido una sola vez al cargar.
3. `tracker.ts`: un solo tren, interpolación pura, con tests.
4. Emparejamiento por cadena de ETA y corrección (sección 5).
5. `poller.ts` con cadencia adaptativa, jitter y backoff.
6. `/api/trains` y la UI de una línea.
7. Resto de líneas y tramos compartidos.

---

## 11. Datos de la red (fuente única de verdad)

El parser de la app (`lib/network/`) lee **solo** el bloque ` ```json network ` de esta sección, lo valida y construye el grafo una única vez al arrancar. Ningún dato topológico se escribe en componentes de interfaz.

Origen: GTFS estático de Metrovalencia (Mobility Database `mdb-1054`), volcado una vez. El `id` de cada estación es el mismo que usa `metrovalencia.es` (`info-estacion&id=`), de modo que el motor en tiempo real podrá cruzar datos sin tabla de equivalencias. Si la red cambia, se edita este bloque.

Formato del bloque:

| Campo | Contenido |
|---|---|
| `metadata` | `version`, `validFrom`, `timezone` (`Europe/Madrid`), `defaultDwellTimeSec` (parada en andén, 25 s) |
| `lines` | `id`, `name`, `from`, `to` (cabeceras), `color`, `textColor` (paleta oficial) |
| `stations` | `id`, `name`, `lat`, `lng`. El parser proyecta `lat/lng` a coordenadas `x/y` del mapa |
| `segments` | Tramo entre dos estaciones consecutivas: `a`, `b` (orden en que se leen los puntos `w`), `lines` que lo recorren (más de una = **tramo compartido**), `t` (segundos nominales de recorrido, mediana del GTFS, igual en ambos sentidos) y `w` (puntos intermedios `[lat, lng]` para las curvas) |

Lo que **no** se escribe a mano porque se deriva de los tramos, evitando inconsistencias: las líneas de cada estación (`lines`), si es correspondencia (`isTransfer`: más de una línea) y si es cabecera de línea o ramal (`isTerminus`: un solo vecino dentro de una línea).

Cada `segment` se expande en dos aristas dirigidas por línea, con id `L{línea}_{origen}_{destino}` (p. ej. `L1_20_19` y `L1_19_20`), que son las que forman el grafo ponderado de la sección 2.1.

Validaciones del parser (si alguna falla, la app no arranca el mapa y muestra un diagnóstico): estación referenciada que no existe, tiempos no positivos, líneas inexistentes, ids duplicados, estaciones huérfanas (sin ningún tramo) y coordenadas fuera de rango.

Pendiente (Fase 2, motor en tiempo real): `schedules` (frecuencias y calendario de servicio) y bifurcaciones con destinos por ramal. De momento este bloque solo describe la topología.

```json network
{
  "metadata": {"version":"1.0.0","validFrom":"2026-12-03","timezone":"Europe/Madrid","defaultDwellTimeSec":25,"source":"GTFS estático FGV Metrovalencia (Mobility Database mdb-1054)"},
  "lines": [
    {"id":1,"name":"Línea 1","from":"Bétera","to":"Castelló","color":"#FBB03B","textColor":"#18201D"},
    {"id":2,"name":"Línea 2","from":"Llíria","to":"Torrent Avinguda","color":"#D4007A","textColor":"#FFFFFF"},
    {"id":3,"name":"Línea 3","from":"Rafelbunyol","to":"Aeroport","color":"#E30613","textColor":"#FFFFFF"},
    {"id":4,"name":"Línea 4","from":"Mas del Rosari","to":"Doctor Lluch","color":"#0072CE","textColor":"#FFFFFF"},
    {"id":5,"name":"Línea 5","from":"Marítim","to":"Aeroport","color":"#009640","textColor":"#FFFFFF"},
    {"id":6,"name":"Línea 6","from":"Tossal del Rei","to":"Marítim","color":"#82368C","textColor":"#FFFFFF"},
    {"id":7,"name":"Línea 7","from":"Marítim","to":"Torrent Avinguda","color":"#F39200","textColor":"#18201D"},
    {"id":8,"name":"Línea 8","from":"Marítim","to":"Neptú","color":"#00A9E0","textColor":"#18201D"},
    {"id":9,"name":"Línea 9","from":"Alboraia Peris Aragó","to":"Riba-roja de Túria","color":"#9E6B43","textColor":"#FFFFFF"},
    {"id":10,"name":"Línea 10","from":"Alacant","to":"Natzaret","color":"#84BD00","textColor":"#18201D"}
  ],
  "stations": [
    {"id":"1","name":"Castelló","lat":39.08401,"lng":-0.51601},
    {"id":"2","name":"Alberic","lat":39.11705,"lng":-0.52353},
    {"id":"3","name":"Massalavés","lat":39.14381,"lng":-0.51876},
    {"id":"4","name":"Montortal","lat":39.1738,"lng":-0.51589},
    {"id":"5","name":"L'Alcúdia","lat":39.19381,"lng":-0.51026},
    {"id":"6","name":"Benimodo","lat":39.21629,"lng":-0.51962},
    {"id":"7","name":"Carlet","lat":39.2268,"lng":-0.52494},
    {"id":"8","name":"Ausiàs March","lat":39.24956,"lng":-0.49198},
    {"id":"9","name":"Alginet","lat":39.26294,"lng":-0.47489},
    {"id":"10","name":"Font Almaguer","lat":39.28941,"lng":-0.46409},
    {"id":"11","name":"Espioca","lat":39.32188,"lng":-0.46675},
    {"id":"12","name":"Omet","lat":39.35324,"lng":-0.47369},
    {"id":"13","name":"Picassent","lat":39.36304,"lng":-0.46486},
    {"id":"14","name":"Sant Ramon","lat":39.38486,"lng":-0.46726},
    {"id":"15","name":"Realón","lat":39.39391,"lng":-0.46401},
    {"id":"16","name":"Col·legi El Vedat","lat":39.42313,"lng":-0.46065},
    {"id":"17","name":"Torrent","lat":39.43465,"lng":-0.46099},
    {"id":"18","name":"Picanya","lat":39.43312,"lng":-0.43716},
    {"id":"19","name":"Paiporta","lat":39.43226,"lng":-0.41806},
    {"id":"20","name":"València Sud","lat":39.44081,"lng":-0.41065},
    {"id":"21","name":"Safranar","lat":39.45457,"lng":-0.39838},
    {"id":"22","name":"Patraix","lat":39.45645,"lng":-0.39051},
    {"id":"23","name":"Jesús","lat":39.4592,"lng":-0.38454},
    {"id":"24","name":"Pl. Espanya","lat":39.4662,"lng":-0.38163},
    {"id":"25","name":"Àngel Guimerà","lat":39.4703,"lng":-0.38504},
    {"id":"26","name":"Túria","lat":39.47887,"lng":-0.39121},
    {"id":"27","name":"Campanar","lat":39.48463,"lng":-0.39504},
    {"id":"28","name":"Beniferri","lat":39.49103,"lng":-0.39934},
    {"id":"29","name":"Empalme","lat":39.49958,"lng":-0.40211},
    {"id":"30","name":"Burjassot","lat":39.50842,"lng":-0.40674},
    {"id":"31","name":"Burjassot - Godella","lat":39.51353,"lng":-0.412},
    {"id":"32","name":"Godella","lat":39.5195,"lng":-0.41446},
    {"id":"33","name":"Rocafort","lat":39.52871,"lng":-0.40758},
    {"id":"34","name":"Massarrojos","lat":39.53661,"lng":-0.40288},
    {"id":"35","name":"Moncada - Alfara","lat":39.54353,"lng":-0.38846},
    {"id":"36","name":"Seminari - CEU","lat":39.54999,"lng":-0.38974},
    {"id":"37","name":"Masies","lat":39.56658,"lng":-0.40538},
    {"id":"38","name":"Horta Vella","lat":39.58193,"lng":-0.44314},
    {"id":"39","name":"Bétera","lat":39.59061,"lng":-0.45753},
    {"id":"40","name":"Cantereria","lat":39.50238,"lng":-0.41207},
    {"id":"41","name":"Benimàmet","lat":39.50188,"lng":-0.41941},
    {"id":"42","name":"Les Carolines - Fira","lat":39.49874,"lng":-0.42542},
    {"id":"43","name":"Campament","lat":39.49585,"lng":-0.43532},
    {"id":"44","name":"Paterna","lat":39.49881,"lng":-0.44197},
    {"id":"45","name":"Fuente del Jarro","lat":39.51117,"lng":-0.46452},
    {"id":"46","name":"La Canyada","lat":39.52681,"lng":-0.48712},
    {"id":"47","name":"La Vallesa","lat":39.53784,"lng":-0.49798},
    {"id":"48","name":"El Clot","lat":39.54987,"lng":-0.52799},
    {"id":"49","name":"Montesol","lat":39.55557,"lng":-0.5317},
    {"id":"50","name":"L'Eliana","lat":39.56183,"lng":-0.53592},
    {"id":"51","name":"La Pobla de Vallbona","lat":39.58276,"lng":-0.56228},
    {"id":"52","name":"Fondo de Benaguasil","lat":39.59272,"lng":-0.57808},
    {"id":"53","name":"Benaguasil","lat":39.59888,"lng":-0.58393},
    {"id":"54","name":"Llíria","lat":39.62284,"lng":-0.59028},
    {"id":"55","name":"Palau de Congressos","lat":39.49718,"lng":-0.40014},
    {"id":"56","name":"Alboraia Peris Aragó","lat":39.50076,"lng":-0.35233},
    {"id":"57","name":"Almàssera","lat":39.51226,"lng":-0.35427},
    {"id":"58","name":"Meliana","lat":39.52803,"lng":-0.35182},
    {"id":"59","name":"Foios","lat":39.53722,"lng":-0.35387},
    {"id":"60","name":"Albalat dels Sorells","lat":39.54527,"lng":-0.34829},
    {"id":"61","name":"Museros","lat":39.56158,"lng":-0.34086},
    {"id":"62","name":"Massamagrell","lat":39.57056,"lng":-0.33303},
    {"id":"63","name":"La Pobla de Farnals","lat":39.57942,"lng":-0.33044},
    {"id":"64","name":"Rafelbunyol","lat":39.58852,"lng":-0.33106},
    {"id":"65","name":"Entrepins","lat":39.54333,"lng":-0.51395},
    {"id":"66","name":"Machado","lat":39.49243,"lng":-0.35879},
    {"id":"67","name":"Benimaclet","lat":39.48485,"lng":-0.36233},
    {"id":"68","name":"Facultats - Manuel Broseta","lat":39.478,"lng":-0.36191},
    {"id":"69","name":"Alameda","lat":39.47316,"lng":-0.36532},
    {"id":"70","name":"Colón","lat":39.47015,"lng":-0.37093},
    {"id":"71","name":"Xàtiva","lat":39.46719,"lng":-0.37738},
    {"id":"73","name":"Av. del Cid","lat":39.46822,"lng":-0.39757},
    {"id":"74","name":"Nou d'Octubre","lat":39.47066,"lng":-0.40763},
    {"id":"75","name":"Mislata","lat":39.47382,"lng":-0.41831},
    {"id":"76","name":"Mislata Almassil","lat":39.47601,"lng":-0.42437},
    {"id":"77","name":"Santa Rita","lat":39.50566,"lng":-0.45511},
    {"id":"78","name":"Sant Isidre","lat":39.45103,"lng":-0.4028},
    {"id":"79","name":"Alboraia Palmaret","lat":39.49566,"lng":-0.35522},
    {"id":"80","name":"Florista","lat":39.49443,"lng":-0.39682},
    {"id":"81","name":"Garbí","lat":39.49229,"lng":-0.39451},
    {"id":"82","name":"Benicalap","lat":39.49003,"lng":-0.39093},
    {"id":"83","name":"Trànsits","lat":39.48956,"lng":-0.38726},
    {"id":"84","name":"Marxalenes","lat":39.48797,"lng":-0.38384},
    {"id":"85","name":"Reus","lat":39.48597,"lng":-0.38171},
    {"id":"86","name":"Sagunt","lat":39.4865,"lng":-0.37497},
    {"id":"87","name":"Pont de Fusta","lat":39.48178,"lng":-0.37318},
    {"id":"88","name":"Trinitat","lat":39.48627,"lng":-0.36776},
    {"id":"90","name":"Vicente Zaragozá","lat":39.48337,"lng":-0.35795},
    {"id":"91","name":"Universitat Politècnica","lat":39.48132,"lng":-0.3505},
    {"id":"92","name":"La Carrasca","lat":39.47966,"lng":-0.34482},
    {"id":"93","name":"Tarongers - Ernest Lluch","lat":39.47814,"lng":-0.33962},
    {"id":"94","name":"Beteró","lat":39.47659,"lng":-0.3342},
    {"id":"95","name":"La Cadena","lat":39.4752,"lng":-0.32937},
    {"id":"96","name":"Platja Malva-rosa","lat":39.47369,"lng":-0.32573},
    {"id":"97","name":"Platja les Arenes","lat":39.46893,"lng":-0.32573},
    {"id":"98","name":"Dr. Lluch","lat":39.46931,"lng":-0.32815},
    {"id":"99","name":"Cabanyal","lat":39.47285,"lng":-0.32758},
    {"id":"100","name":"Fira València","lat":39.50414,"lng":-0.42549},
    {"id":"102","name":"Vicent Andrés Estellés","lat":39.50856,"lng":-0.41988},
    {"id":"103","name":"Campus","lat":39.50722,"lng":-0.41746},
    {"id":"104","name":"Sant Joan","lat":39.50529,"lng":-0.41632},
    {"id":"105","name":"La Granja","lat":39.50403,"lng":-0.41248},
    {"id":"107","name":"Torrent Avinguda","lat":39.43181,"lng":-0.47283},
    {"id":"108","name":"Bailén","lat":39.46398,"lng":-0.37942},
    {"id":"110","name":"À Punt","lat":39.5122,"lng":-0.42475},
    {"id":"111","name":"Parc Científic","lat":39.51514,"lng":-0.42262},
    {"id":"112","name":"Tomás y Valiente","lat":39.51977,"lng":-0.42564},
    {"id":"113","name":"La Coma","lat":39.52157,"lng":-0.43171},
    {"id":"114","name":"Mas del Rosari","lat":39.52496,"lng":-0.43582},
    {"id":"115","name":"Ll. Llarga - Terramelar","lat":39.5099,"lng":-0.43045},
    {"id":"119","name":"Gallipont - Torre del Virrei","lat":39.56866,"lng":-0.54192},
    {"id":"120","name":"Aragó","lat":39.47263,"lng":-0.35812},
    {"id":"121","name":"Amistat","lat":39.47033,"lng":-0.35039},
    {"id":"122","name":"Ayora","lat":39.46643,"lng":-0.34297},
    {"id":"123","name":"Marítim","lat":39.46494,"lng":-0.33824},
    {"id":"124","name":"Francesc Cubells","lat":39.46325,"lng":-0.33397},
    {"id":"125","name":"Grau - La Marina","lat":39.4631,"lng":-0.32947},
    {"id":"126","name":"Neptú","lat":39.46325,"lng":-0.32585},
    {"id":"127","name":"Canyamelar","lat":39.46652,"lng":-0.32793},
    {"id":"128","name":"Alfauir","lat":39.4893,"lng":-0.36603},
    {"id":"129","name":"Orriols","lat":39.49315,"lng":-0.36766},
    {"id":"130","name":"Estadi Ciutat de València","lat":39.49492,"lng":-0.36554},
    {"id":"131","name":"Sant Miquel dels Reis","lat":39.49722,"lng":-0.36849},
    {"id":"132","name":"Tossal del Rei","lat":39.49595,"lng":-0.37254},
    {"id":"177","name":"Faitanar","lat":39.47762,"lng":-0.43318},
    {"id":"178","name":"Quart de Poblet","lat":39.48109,"lng":-0.44188},
    {"id":"179","name":"Salt de l'Aigua","lat":39.48483,"lng":-0.45057},
    {"id":"180","name":"Manises","lat":39.48959,"lng":-0.45907},
    {"id":"181","name":"Roses","lat":39.49265,"lng":-0.46724},
    {"id":"182","name":"Aeroport","lat":39.49237,"lng":-0.47492},
    {"id":"183","name":"La Cova","lat":39.49889,"lng":-0.48444},
    {"id":"184","name":"La Presa","lat":39.51722,"lng":-0.51583},
    {"id":"185","name":"Masia de Traver","lat":39.53806,"lng":-0.54667},
    {"id":"186","name":"Riba-roja de Túria","lat":39.54333,"lng":-0.55944},
    {"id":"188","name":"València la Vella","lat":39.53048,"lng":-0.53421},
    {"id":"190","name":"Alacant","lat":39.46358,"lng":-0.37739},
    {"id":"191","name":"Russafa","lat":39.46391,"lng":-0.36953},
    {"id":"192","name":"Amado Granell - Montolivet","lat":39.45937,"lng":-0.36511},
    {"id":"193","name":"Quatre Carreres","lat":39.45245,"lng":-0.36012},
    {"id":"194","name":"Ciutat Arts i Ciències - Justícia","lat":39.45259,"lng":-0.35322},
    {"id":"195","name":"Oceanogràfic","lat":39.45204,"lng":-0.34734},
    {"id":"196","name":"Moreres","lat":39.45015,"lng":-0.33841},
    {"id":"197","name":"Natzaret","lat":39.44989,"lng":-0.33467},
    {"id":"198","name":"Font del Barranc","lat":39.5169,"lng":-0.47166}
  ],
  "segments": [
    {"a":"2","b":"1","lines":[1],"t":300,"w":[[39.10802,-0.52554],[39.10202,-0.52288],[39.09503,-0.51507]]},
    {"a":"3","b":"2","lines":[1],"t":240,"w":[]},
    {"a":"4","b":"3","lines":[1],"t":180,"w":[]},
    {"a":"5","b":"4","lines":[1],"t":180,"w":[]},
    {"a":"6","b":"5","lines":[1],"t":180,"w":[[39.20047,-0.50975]]},
    {"a":"7","b":"6","lines":[1],"t":180,"w":[]},
    {"a":"8","b":"7","lines":[1],"t":240,"w":[[39.23501,-0.50941],[39.23282,-0.52288]]},
    {"a":"9","b":"8","lines":[1],"t":180,"w":[]},
    {"a":"10","b":"9","lines":[1],"t":240,"w":[[39.27752,-0.46537]]},
    {"a":"11","b":"10","lines":[1],"t":240,"w":[[39.31757,-0.46404]]},
    {"a":"12","b":"11","lines":[1],"t":180,"w":[[39.33958,-0.47675]]},
    {"a":"13","b":"12","lines":[1],"t":120,"w":[[39.35882,-0.46726]]},
    {"a":"14","b":"13","lines":[1],"t":180,"w":[[39.37382,-0.47203]]},
    {"a":"15","b":"14","lines":[1],"t":120,"w":[]},
    {"a":"16","b":"15","lines":[1],"t":120,"w":[]},
    {"a":"17","b":"16","lines":[1],"t":180,"w":[]},
    {"a":"17","b":"107","lines":[1,2,7],"t":240,"w":[[39.43303,-0.46089],[39.42954,-0.46096],[39.42716,-0.4612],[39.42665,-0.46155],[39.42614,-0.46233],[39.42579,-0.46326],[39.42579,-0.46427],[39.42601,-0.46564],[39.42685,-0.46692]]},
    {"a":"18","b":"17","lines":[1,2,7],"t":180,"w":[[39.43699,-0.45662],[39.43722,-0.45937],[39.43646,-0.46048]]},
    {"a":"19","b":"18","lines":[1,2,7],"t":120,"w":[]},
    {"a":"20","b":"19","lines":[1,2,7],"t":120,"w":[]},
    {"a":"21","b":"78","lines":[1,2,7],"t":60,"w":[]},
    {"a":"22","b":"21","lines":[1,2,7],"t":120,"w":[]},
    {"a":"23","b":"22","lines":[1,2,7],"t":120,"w":[]},
    {"a":"24","b":"23","lines":[1,2],"t":120,"w":[]},
    {"a":"25","b":"24","lines":[1,2],"t":60,"w":[]},
    {"a":"26","b":"25","lines":[1,2],"t":120,"w":[]},
    {"a":"27","b":"26","lines":[1,2],"t":120,"w":[]},
    {"a":"28","b":"27","lines":[1,2],"t":120,"w":[]},
    {"a":"29","b":"28","lines":[1,2],"t":120,"w":[]},
    {"a":"30","b":"29","lines":[1],"t":120,"w":[]},
    {"a":"31","b":"30","lines":[1],"t":60,"w":[]},
    {"a":"32","b":"31","lines":[1],"t":120,"w":[]},
    {"a":"33","b":"32","lines":[1],"t":120,"w":[]},
    {"a":"34","b":"33","lines":[1],"t":120,"w":[]},
    {"a":"35","b":"34","lines":[1],"t":120,"w":[[39.54045,-0.38881]]},
    {"a":"36","b":"35","lines":[1],"t":60,"w":[]},
    {"a":"37","b":"36","lines":[1],"t":180,"w":[[39.56696,-0.4022],[39.56504,-0.39855]]},
    {"a":"38","b":"37","lines":[1],"t":240,"w":[[39.57639,-0.42855],[39.56587,-0.411]]},
    {"a":"39","b":"38","lines":[1],"t":120,"w":[[39.58689,-0.44945]]},
    {"a":"78","b":"20","lines":[1,2,7],"t":120,"w":[]},
    {"a":"40","b":"29","lines":[2],"t":120,"w":[[39.50273,-0.40747],[39.50272,-0.40633],[39.50251,-0.40561],[39.50218,-0.40498],[39.50068,-0.40359]]},
    {"a":"41","b":"40","lines":[2],"t":120,"w":[[39.50192,-0.41748],[39.50175,-0.41657],[39.50146,-0.4157],[39.50141,-0.41476],[39.50156,-0.41411]]},
    {"a":"42","b":"41","lines":[2],"t":60,"w":[[39.49994,-0.42421],[39.50159,-0.42151],[39.50175,-0.42089]]},
    {"a":"43","b":"42","lines":[2],"t":180,"w":[[39.49507,-0.43207],[39.49523,-0.431],[39.49743,-0.42666]]},
    {"a":"44","b":"43","lines":[2],"t":120,"w":[]},
    {"a":"45","b":"77","lines":[2],"t":120,"w":[]},
    {"a":"46","b":"45","lines":[2],"t":240,"w":[[39.51954,-0.47143]]},
    {"a":"46","b":"198","lines":[2],"t":120,"w":[[39.52349,-0.48162],[39.52305,-0.48028]]},
    {"a":"47","b":"46","lines":[2],"t":180,"w":[[39.53466,-0.49349],[39.53286,-0.49164]]},
    {"a":"48","b":"65","lines":[2],"t":180,"w":[[39.54436,-0.52348],[39.5429,-0.52151],[39.54251,-0.5179]]},
    {"a":"49","b":"48","lines":[2],"t":60,"w":[]},
    {"a":"50","b":"49","lines":[2],"t":60,"w":[[39.55885,-0.53477]]},
    {"a":"51","b":"119","lines":[2],"t":180,"w":[[39.57228,-0.54605]]},
    {"a":"52","b":"51","lines":[2],"t":180,"w":[]},
    {"a":"53","b":"52","lines":[2],"t":120,"w":[]},
    {"a":"54","b":"53","lines":[2],"t":240,"w":[[39.61521,-0.59524],[39.60913,-0.59541],[39.60205,-0.5882]]},
    {"a":"65","b":"47","lines":[2],"t":120,"w":[[39.54416,-0.51009],[39.54403,-0.50846]]},
    {"a":"77","b":"44","lines":[2],"t":120,"w":[[39.50203,-0.4493]]},
    {"a":"119","b":"50","lines":[2],"t":60,"w":[[39.56297,-0.5367]]},
    {"a":"198","b":"45","lines":[2],"t":60,"w":[[39.51273,-0.4661]]},
    {"a":"25","b":"73","lines":[3,5,9],"t":120,"w":[[39.46811,-0.39529]]},
    {"a":"56","b":"79","lines":[3,9],"t":120,"w":[[39.49897,-0.35212],[39.49795,-0.35246],[39.49682,-0.35336],[39.49618,-0.3542]]},
    {"a":"57","b":"56","lines":[3],"t":180,"w":[[39.50978,-0.35395],[39.5052,-0.35362]]},
    {"a":"58","b":"57","lines":[3],"t":180,"w":[[39.5247,-0.34993],[39.52374,-0.3498],[39.52281,-0.34993],[39.51662,-0.35315],[39.51457,-0.35409]]},
    {"a":"59","b":"58","lines":[3],"t":180,"w":[[39.53566,-0.35465],[39.53427,-0.35482],[39.53325,-0.35472]]},
    {"a":"60","b":"59","lines":[3],"t":120,"w":[[39.54363,-0.34925]]},
    {"a":"61","b":"60","lines":[3],"t":180,"w":[[39.56047,-0.34211],[39.55925,-0.34323],[39.54691,-0.34723]]},
    {"a":"62","b":"61","lines":[3],"t":120,"w":[[39.5657,-0.33598]]},
    {"a":"63","b":"62","lines":[3],"t":120,"w":[[39.57526,-0.3301]]},
    {"a":"64","b":"63","lines":[3],"t":60,"w":[]},
    {"a":"66","b":"67","lines":[3,5,7,9],"t":120,"w":[]},
    {"a":"67","b":"68","lines":[3,5,7,9],"t":120,"w":[[39.48384,-0.36306],[39.48109,-0.35972],[39.48039,-0.36066]]},
    {"a":"68","b":"69","lines":[3,5,7,9],"t":120,"w":[[39.4739,-0.36392]]},
    {"a":"69","b":"70","lines":[3,5,7,9],"t":60,"w":[[39.47181,-0.36873]]},
    {"a":"70","b":"71","lines":[3,5,9],"t":120,"w":[[39.46698,-0.37495]]},
    {"a":"71","b":"25","lines":[3,5,9],"t":120,"w":[[39.46807,-0.38014],[39.46893,-0.3819],[39.47016,-0.38353]]},
    {"a":"73","b":"74","lines":[3,5,9],"t":120,"w":[]},
    {"a":"74","b":"75","lines":[3,5,9],"t":120,"w":[]},
    {"a":"75","b":"76","lines":[3,5,9],"t":60,"w":[]},
    {"a":"76","b":"177","lines":[3,5,9],"t":120,"w":[]},
    {"a":"79","b":"66","lines":[3,9],"t":120,"w":[[39.49477,-0.35691],[39.49374,-0.35817]]},
    {"a":"177","b":"178","lines":[3,5,9],"t":120,"w":[]},
    {"a":"178","b":"179","lines":[3,5,9],"t":120,"w":[]},
    {"a":"179","b":"180","lines":[3,5,9],"t":120,"w":[]},
    {"a":"180","b":"181","lines":[3,5,9],"t":120,"w":[]},
    {"a":"181","b":"182","lines":[3,5],"t":120,"w":[]},
    {"a":"29","b":"105","lines":[4],"t":180,"w":[]},
    {"a":"55","b":"29","lines":[4],"t":60,"w":[]},
    {"a":"67","b":"88","lines":[4,6],"t":120,"w":[]},
    {"a":"80","b":"55","lines":[4],"t":60,"w":[]},
    {"a":"81","b":"80","lines":[4],"t":60,"w":[]},
    {"a":"82","b":"81","lines":[4],"t":120,"w":[]},
    {"a":"83","b":"82","lines":[4],"t":60,"w":[]},
    {"a":"84","b":"83","lines":[4],"t":60,"w":[]},
    {"a":"85","b":"84","lines":[4],"t":60,"w":[]},
    {"a":"86","b":"85","lines":[4],"t":120,"w":[]},
    {"a":"87","b":"86","lines":[4],"t":180,"w":[]},
    {"a":"88","b":"87","lines":[4],"t":240,"w":[]},
    {"a":"90","b":"67","lines":[4,6],"t":120,"w":[]},
    {"a":"91","b":"90","lines":[4,6],"t":120,"w":[]},
    {"a":"92","b":"91","lines":[4,6],"t":60,"w":[]},
    {"a":"93","b":"92","lines":[4,6],"t":60,"w":[]},
    {"a":"94","b":"93","lines":[4,6],"t":60,"w":[]},
    {"a":"95","b":"94","lines":[4,6],"t":120,"w":[]},
    {"a":"95","b":"96","lines":[4,6,8],"t":120,"w":[[39.47466,-0.32735],[39.47454,-0.32587],[39.47427,-0.32561]]},
    {"a":"96","b":"97","lines":[4,6,8],"t":60,"w":[]},
    {"a":"97","b":"98","lines":[4,6],"t":120,"w":[]},
    {"a":"98","b":"99","lines":[4,6],"t":60,"w":[]},
    {"a":"99","b":"95","lines":[4,6],"t":120,"w":[]},
    {"a":"102","b":"100","lines":[4],"t":180,"w":[]},
    {"a":"102","b":"110","lines":[4],"t":120,"w":[]},
    {"a":"103","b":"102","lines":[4],"t":60,"w":[]},
    {"a":"104","b":"103","lines":[4],"t":60,"w":[]},
    {"a":"105","b":"104","lines":[4],"t":120,"w":[]},
    {"a":"110","b":"111","lines":[4],"t":60,"w":[]},
    {"a":"110","b":"115","lines":[4],"t":90,"w":[]},
    {"a":"111","b":"112","lines":[4],"t":120,"w":[]},
    {"a":"112","b":"113","lines":[4],"t":120,"w":[]},
    {"a":"113","b":"114","lines":[4],"t":60,"w":[]},
    {"a":"120","b":"69","lines":[5,7],"t":120,"w":[]},
    {"a":"121","b":"120","lines":[5,7],"t":120,"w":[]},
    {"a":"122","b":"121","lines":[5,7],"t":120,"w":[]},
    {"a":"123","b":"122","lines":[5,7],"t":120,"w":[]},
    {"a":"88","b":"128","lines":[6],"t":120,"w":[[39.48682,-0.36943],[39.48713,-0.36952],[39.48786,-0.36864],[39.48836,-0.36785]]},
    {"a":"97","b":"127","lines":[6,8],"t":120,"w":[[39.46762,-0.32559],[39.46745,-0.32579]]},
    {"a":"123","b":"124","lines":[6,8],"t":180,"w":[]},
    {"a":"124","b":"125","lines":[6,8],"t":60,"w":[]},
    {"a":"125","b":"127","lines":[6,8],"t":120,"w":[[39.46352,-0.32932],[39.46359,-0.32809],[39.46462,-0.32793],[39.46602,-0.32806],[39.46707,-0.32748]]},
    {"a":"127","b":"98","lines":[6,8],"t":60,"w":[[39.46765,-0.32799],[39.4679,-0.32821]]},
    {"a":"128","b":"129","lines":[6],"t":120,"w":[[39.49017,-0.36489],[39.49055,-0.36524],[39.49254,-0.36791],[39.49282,-0.36795]]},
    {"a":"129","b":"130","lines":[6],"t":60,"w":[[39.49451,-0.36586]]},
    {"a":"130","b":"131","lines":[6],"t":120,"w":[[39.49584,-0.36422],[39.49611,-0.3643]]},
    {"a":"131","b":"132","lines":[6],"t":120,"w":[[39.49771,-0.37001],[39.49803,-0.37145],[39.49786,-0.37165],[39.49642,-0.37223]]},
    {"a":"70","b":"108","lines":[7],"t":180,"w":[[39.46709,-0.37483],[39.46703,-0.37514],[39.46709,-0.37585],[39.46697,-0.37673],[39.46683,-0.37726],[39.46655,-0.37781],[39.46611,-0.37823]]},
    {"a":"108","b":"23","lines":[7],"t":120,"w":[[39.4618,-0.38007],[39.46106,-0.38074],[39.46052,-0.38164]]},
    {"a":"125","b":"126","lines":[8],"t":120,"w":[]},
    {"a":"181","b":"183","lines":[9],"t":180,"w":[]},
    {"a":"183","b":"184","lines":[9],"t":240,"w":[]},
    {"a":"184","b":"188","lines":[9],"t":120,"w":[]},
    {"a":"185","b":"186","lines":[9],"t":120,"w":[]},
    {"a":"188","b":"185","lines":[9],"t":120,"w":[]},
    {"a":"190","b":"191","lines":[10],"t":240,"w":[]},
    {"a":"191","b":"192","lines":[10],"t":120,"w":[]},
    {"a":"192","b":"193","lines":[10],"t":120,"w":[]},
    {"a":"193","b":"194","lines":[10],"t":180,"w":[]},
    {"a":"194","b":"195","lines":[10],"t":120,"w":[]},
    {"a":"195","b":"196","lines":[10],"t":120,"w":[]},
    {"a":"196","b":"197","lines":[10],"t":60,"w":[]}
  ]
}
```
