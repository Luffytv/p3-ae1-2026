// RF-2.2 Direcciones frecuentes · prueba de carga en el STACK INTEGRADO (módulos reales).
// Es la misma prueba que direcciones.js, sin las dos partes que en el stack integrado no corresponden:
//   - no publica viajes por el simulador de M6 (no existe acá; los viajes reales los hace M6);
//   - no le pide geocodificación a M4, que consulta OpenStreetMap y no debe recibir carga.
// Los usuarios se registran en el M1 real (M1_URL) y a M2 se entra por el gateway (m2-gateway).
// Uso, desde la raíz del repo:
//   docker compose --env-file .env -f docker-compose.yml -f m2/compose.rf22.yml run --rm k6-rf22
// Cada iteración: alta + repetición idempotente, 3 lecturas (caché), sugerencias,
// dos ediciones simultáneas (una gana, la otra 409/412) y baja.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE, prepareUsers, withToken } from './lib.js';

const USERS = Number(__ENV.USERS || 10);

export const options = {
  scenarios: {
    direcciones: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '20s', target: 5 },
        { duration: '1m', target: USERS },
        { duration: '20s', target: 0 },
      ],
    },
  },
  thresholds: {
    // Los 409/412 provocados a propósito se declaran esperados en cada pedido.
    http_req_failed: ['rate<0.01'],
    'http_req_duration{name:direcciones-lista}': ['p(95)<300'],
    'http_req_duration{name:direcciones-sugerencias}': ['p(95)<500'],
    checks: ['rate>0.98'],
  },
  tags: { testid: 'm2-rf22-integrado' },
};

export function setup() {
  return { users: prepareUsers(USERS) };
}

function headers(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra };
}

function key(prefix) {
  return `${prefix}-${__VU}-${__ITER}-${Date.now()}`;
}

export default function ({ users }) {
  const { token } = users[(__VU - 1) % users.length];
  const lat = -27.45 - Math.random() / 10;
  const lng = -58.98 - Math.random() / 10;
  const body = JSON.stringify({
    tipo: Math.random() < 0.5 ? 'ORIGEN' : 'DESTINO',
    etiqueta: `Prueba ${__VU}-${__ITER}`,
    direccion: `Calle de prueba ${__VU}-${__ITER}, Resistencia`,
    latitud: Number(lat.toFixed(6)),
    longitud: Number(lng.toFixed(6)),
  });

  // 1. Alta + repetición idempotente (misma clave y mismo cuerpo).
  const idemKey = key('alta');
  const alta = http.post(`${BASE}/api/v1/direcciones`, body, {
    headers: headers(token, { 'Idempotency-Key': idemKey }),
    tags: { name: 'direcciones-alta' },
  });
  check(alta, { 'alta 201': (r) => r.status === 201 });
  const replay = http.post(`${BASE}/api/v1/direcciones`, body, {
    headers: headers(token, { 'Idempotency-Key': idemKey }),
    tags: { name: 'direcciones-alta-repetida' },
  });
  check(replay, { 'repetición idempotente': (r) => r.headers['Idempotency-Replayed'] === 'true' });
  if (alta.status !== 201) return;
  const id = alta.json('data.id');
  let version = alta.json('data.version');

  // 2. Lecturas: la primera puede ser MISS, las siguientes HIT hasta el próximo cambio.
  for (let i = 0; i < 3; i++) {
    check(http.get(`${BASE}/api/v1/direcciones`, withToken(token, 'direcciones-lista')), {
      'lista 200': (r) => r.status === 200,
    });
  }
  check(http.get(`${BASE}/api/v1/direcciones/sugerencias`, withToken(token, 'direcciones-sugerencias')), {
    'sugerencias 200': (r) => r.status === 200,
  });

  // 3. Dos ediciones simultáneas con la misma versión: sólo una puede ganar.
  const patch = (etiqueta) => ({
    method: 'PATCH',
    url: `${BASE}/api/v1/direcciones/${id}`,
    body: JSON.stringify({ etiqueta }),
    params: {
      headers: headers(token, { 'Idempotency-Key': key(etiqueta), 'If-Match': `"${version}"` }),
      tags: { name: 'direcciones-edicion-concurrente' },
      responseCallback: http.expectedStatuses(200, 409, 412),
    },
  });
  const [a, b] = http.batch([patch('Casa'), patch('Trabajo')]);
  check([a, b], { 'una sola edición gana': (rs) => rs.filter((r) => r.status === 200).length === 1 });
  const ganadora = a.status === 200 ? a : b;
  if (ganadora.status === 200) version = ganadora.json('data.version');

  // 4. Baja de la favorita para no acumular datos entre corridas.
  check(
    http.del(`${BASE}/api/v1/direcciones/${id}`, null, {
      headers: headers(token, { 'Idempotency-Key': key('baja'), 'If-Match': `"${version}"` }),
      tags: { name: 'direcciones-baja' },
    }),
    { 'baja 200': (r) => r.status === 200 }
  );
  sleep(1);
}
