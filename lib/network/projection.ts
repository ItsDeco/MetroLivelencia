// Proyección equirrectangular en metros alrededor de un origen. x solo depende de la longitud
// e y solo de la latitud, así que un tile del mapa base es siempre un rectángulo alineado.
const M_PER_DEG_LAT = 110540;
const M_PER_DEG_LNG_EQ = 111320;

export function makeProjection(lat0: number, lng0: number) {
  const mLng = M_PER_DEG_LNG_EQ * Math.cos((lat0 * Math.PI) / 180);
  return {
    x: (lng: number) => (lng - lng0) * mLng,
    y: (lat: number) => -(lat - lat0) * M_PER_DEG_LAT,
  };
}
