// RF-2.2 Direcciones frecuentes · test integrado contra el STACK DE LA RAÍZ (módulos reales).
// Cada paso provoca a propósito lo que mide un panel del tablero "M2 · RF-2.2 Direcciones frecuentes"
// (Grafana http://localhost:3002), y el último paso verifica en Prometheus que cada métrica tenga datos.
//
//   Paso                                         → Panel del tablero
//   (*) = solo con RF22_CAIDAS=1 (bash m2/rf22.sh test-caidas): apaga un servicio y lo vuelve a prender.
//   1  Token de M1                               → Módulo: tráfico (401 / 200)
//   2  Favoritas: alta, repetición, clave reusada, duplicada, edición, versión vieja, ediciones simultáneas
//                                                → 1 Requerimiento (acumulado) y 3 Logs (outbox_published)
//   3  Caché en Redis (miss → hit)
//   4  (*) Redis caído: M2 sigue respondiendo    → Módulo: dependencias
//   5  M4: geocodificación (y (*) M4 caído)      → Módulo: tráfico
//   6  3 viajes en M6 → RabbitMQ → worker; importar un viaje repetido
//                                                → 2 Direcciones frecuentes y 3 Logs (message_processed)
//   7  Dirección frecuente y regreso             → (se ve en el front)
//   8  (*) Se apaga una réplica de M2            → Módulo: pedidos por réplica
//   9  (*) RabbitMQ caído: el outbox acumula y después publica
//   10 30 s de tráfico                           → Módulo: tráfico, latencia y réplicas
//   11 Limpieza (baja de la favorita de prueba)  → 1 Requerimiento y 3 Logs
//   12 Tabla en Prometheus y cantidad de logs en Loki
//   (El panel 4, k6, se mueve con  bash m2/rf22.sh carga.)
//
// Requisitos: stack levantado con  bash m2/rf22.sh levantar  (incluye el Prometheus del RF-2.2).
// Uso:  bash m2/rf22.sh test                       (cliente de prueba nuevo)
//       bash m2/rf22.sh test tu@email.com TuClave  (tu cuenta: después ves la frecuente en el front)
//   o, desde m2/:  [RF22_EMAIL=… RF22_PASSWORD=…] node --test tests/rf22-integrado.test.cjs
// Los viajes se completan en el M6 real con un conductor de prueba registrado en M1 (asignado por el
// test, sin pasar por la oferta de M5 ni la habilitación de M3).
// Por defecto NO apaga nada. Con RF22_CAIDAS=1 apaga y vuelve a prender redis, m4-api, m2-api-1 y rabbitmq
// de a uno (pruebas de resiliencia). Solo usa módulos de Node.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const M1 = process.env.M1_URL || 'http://localhost:10000';
const M2 = process.env.M2_URL || 'http://localhost:11000';
const M6 = process.env.M6_URL || 'http://localhost:15000';
const PROM = process.env.PROM_URL || 'http://localhost:59092';
const LOKI = process.env.LOKI_URL || 'http://localhost:3103';
const RAIZ = path.resolve(__dirname, '../..');
const DEST_A = process.env.DEST_A || 'Terminal de Ómnibus, Resistencia';
const DEST_B = process.env.DEST_B || 'Hospital Perrando, Resistencia';
const ORIGEN = process.env.ORIGEN || 'Av. Sarmiento 1200, Resistencia';
const RUN = Date.now();
const CAIDAS = process.env.RF22_CAIDAS === '1';
const soloCaidas = CAIDAS ? {} : { skip: 'solo con RF22_CAIDAS=1 (bash m2/rf22.sh test-caidas)' };
const INICIO = Date.now();

const s = { token: '', userId: 0, condToken: '', condId: 0, favId: '', version: 0, ultimoViaje: '', nuevo: false };
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (t) => String(t).trim().toLowerCase();
const auth = (extra = {}) => ({ Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json', ...extra });
const json = (r) => r.json().catch(() => ({}));
const log = (texto) => console.log(`   ${texto}`);
async function hasta(fn, segundos, mensaje) {
  for (let i = 0; i < segundos * 2; i++) { if (await fn()) return; await esperar(500); }
  assert.fail(mensaje);
}
async function prom(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(query)}`);
    const res = (await r.json()).data.result;
    return res.reduce((total, x) => total + Number(x.value[1]), 0);
  } catch { return 0; }
}
function docker(...args) {
  execFileSync('docker', ['compose', '--env-file', '.env', '-f', 'docker-compose.yml', '-f', 'm2/compose.rf22.yml', ...args],
    { cwd: RAIZ, stdio: 'ignore' });
}
async function apagado(servicio, fn) {
  docker('stop', servicio);
  try { await fn(); } finally { docker('start', servicio); }
}
async function m2Sano() {
  await hasta(async () => (await fetch(`${M2}/api/v1/direcciones`, { headers: auth() }).catch(() => null))?.status === 200, 60,
    'M2 no volvió a responder');
}
async function destinos() {
  const r = await fetch(`${M2}/api/v1/direcciones?tipo=DESTINO&limit=100`, { headers: auth() });
  return (await json(r)).data ?? [];
}
const usosDe = async (dir) => ((await destinos()).find((d) => norm(d.direccion) === norm(dir))?.usos ?? 0);
const crearFavorita = (direccion, key) => fetch(`${M2}/api/v1/direcciones`, { method: 'POST', headers: auth({ 'Idempotency-Key': key }),
  body: JSON.stringify({ tipo: 'DESTINO', etiqueta: 'Test RF-2.2', direccion, latitud: -27.452, longitud: -58.975 }) });
async function borrar(id) {
  const actual = (await json(await fetch(`${M2}/api/v1/direcciones/${id}`, { headers: auth() }))).data;
  if (!actual) return 404;
  return (await fetch(`${M2}/api/v1/direcciones/${id}`, { method: 'DELETE', headers: auth({ 'Idempotency-Key': `rf22-baja-${randomUUID()}`, 'If-Match': `"${actual.version}"` }) })).status;
}

// Conductor de prueba en M1 (M6 valida con M1 que quien inicia el viaje sea el conductor asignado).
// Con RF22_CONDUCTOR_EMAIL / RF22_CONDUCTOR_PASSWORD se usa uno existente.
async function conductor() {
  if (s.condToken) return;
  let email = process.env.RF22_CONDUCTOR_EMAIL, password = process.env.RF22_CONDUCTOR_PASSWORD;
  if (!email || !password) {
    email = `rf22-conductor-${RUN}@prueba.com`; password = 'Prueba123';
    const alta = await fetch(`${M1}/auth/registrar-usuario`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nombre: 'Conductor', apellido: 'RF22', dni: String((RUN + 1) % 100000000).padStart(8, '0'), telefono: '3624000001', email, password, rol: 'CONDUCTOR' }) });
    assert.equal(alta.status, 201, `No se pudo registrar el conductor de prueba en M1 (${alta.status})`);
  }
  const login = await json(await fetch(`${M1}/auth/iniciar-sesion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) }));
  assert.ok(login.token && login.usuario?.id, `Login del conductor en M1 falló: ${JSON.stringify(login)}`);
  s.condToken = login.token; s.condId = Number(login.usuario.id);
  log(`conductor de prueba #${s.condId} (${email})`);
}

// Viaje completo en el M6 real, cada paso con la sesión de quien lo hace (M6 lo valida contra M1):
//   solicitar → asignar conductor → cliente genera el QR (arribo) → conductor lo ingresa (iniciar)
//   → conductor confirma la llegada al destino → el cliente paga en efectivo (como el front).
async function viajeCompleto(destino) {
  await conductor();
  const comoCliente = { Authorization: `Bearer ${s.token}` }, comoConductor = { Authorization: `Bearer ${s.condToken}` };
  const pedir = (metodo, url, body, headers = {}) => fetch(url, { method: metodo, headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const v = await json(await pedir('POST', `${M6}/api/viajes`, { clienteId: String(s.userId), clientUserId: s.userId, origen: ORIGEN, destino },
    { 'Idempotency-Key': `rf22-test-${RUN}-${randomUUID()}` }));
  assert.ok(v.id, `M6 no creó el viaje: ${JSON.stringify(v)}`);
  const asignado = await pedir('POST', `${M6}/api/viajes/${v.id}/asignar`, { conductorId: String(s.condId), driverUserId: s.condId });
  assert.equal(asignado.status, 200, `M6 no asignó el conductor: ${await asignado.text()}`);
  const arribo = await json(await pedir('PUT', `${M6}/api/viajes/${v.id}/arribo`, undefined, comoCliente));
  assert.ok(arribo.qr?.token, `M6 no devolvió el QR al cliente: ${JSON.stringify(arribo)}`);
  const inicio = await pedir('POST', `${M6}/api/viajes/${v.id}/iniciar`, { codigoVerificacion: arribo.qr.token }, comoConductor);
  assert.equal(inicio.status, 200, `M6 no inició el viaje con el código del QR: ${await inicio.text()}`);
  await esperar(2000);
  const llegada = await pedir('POST', `${M6}/api/viajes/${v.id}/destino`, {}, comoConductor);
  assert.equal(llegada.status, 200, `El conductor no pudo confirmar la llegada: ${await llegada.text()}`);
  const fin = await pedir('POST', `${M6}/api/viajes/${v.id}/finalizacion`, {
    origen: { latitude: -27.4513, longitude: -58.9866, address: 'Origen' },
    destino: { latitude: -27.4767, longitude: -59.0112, address: 'Destino' },
    tipoVehiculo: 'auto', metodoPago: 'efectivo', horaFin: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    gestionarPago: true, // igual que el front: el cliente paga desde la app y M6 registra el pago en M7
  }, comoCliente);
  assert.equal(fin.status, 200, `M6 no finalizó el viaje (${fin.status}): ${await fin.text()} — docker compose logs m6-viajes-app m7-api`);
  s.ultimoViaje = v.id;
}

// Métricas del tablero: [panel, nombre, consulta]. Se toma el valor al empezar y se compara al final
// con el máximo dentro de la ventana del test (así un reinicio de réplica no "baja" los contadores).
const METRICAS = [
  ['1 Requer.', 'altas de favoritas', 'm2_direcciones_operaciones_total{operacion="alta",resultado="ok"}'],
  ['1 Requer.', 'ediciones', 'm2_direcciones_operaciones_total{operacion="edicion",resultado="ok"}'],
  ['1 Requer.', 'bajas', 'm2_direcciones_operaciones_total{operacion="baja",resultado="ok"}'],
  ['1 Requer.', 'repeticiones absorbidas (replay)', 'm2_direcciones_operaciones_total{resultado="replay"}'],
  ['1 Requer.', 'duplicadas (409)', 'm2_direcciones_operaciones_total{resultado="duplicada"}'],
  ['1 Requer.', 'conflictos de versión (412)', 'm2_direcciones_operaciones_total{resultado="conflicto_version"}'],
  ['2 Frecuen.', 'viajes nuevos (suman usos)', 'm2_direcciones_viajes_recientes_total{resultado="nuevo"}'],
  ['2 Frecuen.', 'viajes repetidos ignorados', 'm2_direcciones_viajes_recientes_total{resultado="duplicado"}'],
  ['Módulo', 'pedidos HTTP del RF-2.2 (tráfico, latencia)', 'm2_http_requests_total'],
  ['Módulo', 'pedidos atendidos por m2-api-1', 'm2_http_requests_total{instance="m2-api-1"}'],
  ['Módulo', 'pedidos atendidos por m2-api-2', 'm2_http_requests_total{instance="m2-api-2"}'],
];
const antes = {};

before(async () => {
  const salud = await fetch(`${M2}/health`).catch(() => null);
  assert.equal(salud?.status, 200, 'M2 no responde por el gateway: levantá el stack con  bash m2/rf22.sh levantar');
  for (const [, nombre, q] of METRICAS) antes[nombre] = await prom(`sum(${q})`);
});

test('1. M1: el cliente inicia sesión y M2 acepta su token', async () => {
  let email = process.env.RF22_EMAIL, password = process.env.RF22_PASSWORD;
  if (!email || !password) {
    s.nuevo = true; email = `rf22-test-${RUN}@prueba.com`; password = 'Prueba123';
    const alta = await fetch(`${M1}/auth/registrar-usuario`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nombre: 'Prueba', apellido: 'RF22', dni: String(RUN % 100000000).padStart(8, '0'), telefono: '3624000000', email, password, rol: 'CLIENTE' }) });
    assert.equal(alta.status, 201, 'No se pudo registrar el cliente de prueba en M1');
  }
  const login = await json(await fetch(`${M1}/auth/iniciar-sesion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) }));
  assert.ok(login.token && login.usuario?.id, `Login en M1 falló: ${JSON.stringify(login)}`);
  s.token = login.token; s.userId = Number(login.usuario.id);
  assert.equal((await fetch(`${M2}/api/v1/direcciones`)).status, 401, 'Sin token M2 debería rechazar (401)');
  assert.equal((await fetch(`${M2}/api/v1/direcciones`, { headers: auth() })).status, 200, 'Con el token de M1, M2 debería responder 200');
  if (s.nuevo) await fetch(`${M2}/api/v1/direcciones/sugerencias`, { headers: auth() }); // cliente sin direcciones: sugerencia vacía (panel 7)
  log(`cliente #${s.userId} (${email})`);
});

test('2. Favoritas: alta, repetición, clave reusada, duplicada, edición, versión vieja y ediciones simultáneas', async () => {
  const key = `rf22-test-alta-${RUN}`, dir = `Av. Alberdi ${RUN % 3000}, Resistencia`;
  const alta = await crearFavorita(dir, key);
  assert.equal(alta.status, 201, 'Alta de favorita');
  const creada = (await json(alta)).data; s.favId = creada.id; s.version = creada.version;
  assert.equal((await crearFavorita(dir, key)).headers.get('idempotency-replayed'), 'true', 'El mismo pedido repetido no debe duplicar');
  assert.equal((await crearFavorita(`${dir} B`, key)).status, 409, 'La misma clave con otros datos debe rechazarse');
  assert.equal((await crearFavorita(dir, `${key}-otra`)).status, 409, 'La misma dirección con otro pedido debe rechazarse como duplicada');
  const patch = (etiqueta, version) => fetch(`${M2}/api/v1/direcciones/${s.favId}`, { method: 'PATCH',
    headers: auth({ 'Idempotency-Key': `rf22-ed-${randomUUID()}`, 'If-Match': `"${version}"` }), body: JSON.stringify({ etiqueta }) });
  const editada = await patch('Test editada', s.version);
  assert.equal(editada.status, 200, 'Edición con la versión correcta');
  s.version = (await json(editada)).data.version;
  assert.equal((await patch('Pisada', s.version - 1)).status, 412, 'Edición con una versión vieja no debe pisar cambios');
  const [a, b] = await Promise.all([patch('Casa', s.version), patch('Trabajo', s.version)]);
  const codigos = [a.status, b.status].sort();
  assert.equal(codigos.filter((c) => c === 200).length, 1, `En dos ediciones simultáneas gana una sola (${codigos.join(', ')})`);
  log(`ediciones simultáneas: ${codigos.join(' y ')} (una gana, la otra se rechaza)`);
});

test('3. Caché en Redis: primera lectura de la base, segunda de la caché', async () => {
  const primera = await fetch(`${M2}/api/v1/direcciones`, { headers: auth() });
  const segunda = await fetch(`${M2}/api/v1/direcciones`, { headers: auth() });
  log(`X-Cache: ${primera.headers.get('x-cache')} → ${segunda.headers.get('x-cache')}`);
  assert.equal(segunda.headers.get('x-cache'), 'HIT');
});

test('4. Redis caído: M2 sigue respondiendo desde la base (bypass)', { timeout: 120_000, ...soloCaidas }, async () => {
  await apagado('redis', async () => {
    const codigos = [], cache = new Set();
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${M2}/api/v1/direcciones`, { headers: auth() });
      codigos.push(r.status); cache.add(r.headers.get('x-cache')); await esperar(500);
    }
    assert.deepEqual(codigos, Array(5).fill(200), `Sin Redis respondieron: ${codigos.join(' ')}`);
    log(`sin Redis: ${codigos.length} de ${codigos.length} respondieron 200 · X-Cache: ${[...cache].join(', ')}`);
  });
  await m2Sano();
});

test('5. M4: geocodificación de una dirección (y, con RF22_CAIDAS=1, con M4 caído)', { timeout: 120_000 }, async () => {
  const geo = (q) => fetch(`${M2}/api/v1/geocodificacion?q=${encodeURIComponent(q)}`, { headers: auth() });
  const bien = await geo('Plaza 25 de Mayo, Resistencia');
  assert.equal(bien.status, 200, 'M2 no pudo consultar a M4 (M4 usa OpenStreetMap: necesita internet)');
  log(`M4 respondió: ${JSON.stringify((await json(bien)).data?.[0] ?? 'sin resultados')}`);
  if (!CAIDAS) return;
  await apagado('m4-api', async () => {
    const t0 = Date.now(); const caido = await geo('Plaza 25 de Mayo, Resistencia');
    assert.equal(caido.status, 503, 'Con M4 caído M2 debe responder 503');
    log(`con M4 caído: 503 en ${Date.now() - t0} ms (límite de espera de 2 s)`);
  });
  // Se espera a que M4 vuelva (cada 3 s, para no cargar a OpenStreetMap): M6 lo necesita para cerrar viajes.
  for (let i = 0; i < 30; i++) { await esperar(3000); if ((await geo('Plaza 25 de Mayo, Resistencia')).status === 200) return; }
  assert.fail('M4 no volvió en 90 s');
});

test('6. M6 → RabbitMQ → worker de M2: 3 viajes completos; un viaje repetido no se cuenta dos veces', { timeout: 240_000 }, async () => {
  const a0 = await usosDe(DEST_A), b0 = await usosDe(DEST_B);
  for (const destino of [DEST_A, DEST_A, DEST_B]) await viajeCompleto(destino);
  await hasta(async () => (await usosDe(DEST_A)) >= a0 + 2 && (await usosDe(DEST_B)) >= b0 + 1, 60,
    'El worker de M2 no registró los viajes en 60 s (docker compose logs m2-worker)');
  log(`usos: ${DEST_A} ${a0} → ${await usosDe(DEST_A)} · ${DEST_B} ${b0} → ${await usosDe(DEST_B)}`);
  const repetido = await fetch(`${M2}/api/v1/direcciones/desde-viaje`, { method: 'POST', headers: auth(), body: JSON.stringify({ viajeId: s.ultimoViaje }) });
  assert.equal(repetido.status, 200, 'Importar un viaje ya registrado');
  assert.equal(await usosDe(DEST_B), b0 + 1, 'El viaje repetido no debe sumar otro uso');
});

test('7. Dirección frecuente: la más usada, y la siguiente si esa ya está elegida; regreso sugerido', async () => {
  const usadas = (await destinos()).filter((d) => d.usos > 0).sort((a, b) => b.usos - a.usos);
  assert.ok(usadas.length, 'No hay direcciones con viajes');
  // Con un cliente nuevo la más usada tiene que ser DEST_A (2 viajes contra 1). Con tu cuenta puede ser
  // otra si ya tenías más viajes a otro lado: se informa cuál es.
  if (s.nuevo) assert.equal(norm(usadas[0].direccion), norm(DEST_A), `La frecuente debería ser ${DEST_A}`);
  const siguiente = usadas.find((d) => norm(d.direccion) !== norm(usadas[0].direccion));
  assert.ok(siguiente, 'Debería haber otra dirección usada para ofrecer en el otro campo');
  log(`Dirección frecuente: ${usadas[0].direccion} (${usadas[0].usos} viajes) · siguiente: ${siguiente.direccion}`);
  const sug = (await json(await fetch(`${M2}/api/v1/direcciones/sugerencias`, { headers: auth() }))).data;
  assert.ok(sug?.regreso?.destino?.direccion, 'Las sugerencias deberían ofrecer el regreso del último viaje');
  log(`Regreso sugerido: Volver a ${sug.regreso.destino.direccion}`);
});

test('8. Alta disponibilidad: con una réplica de M2 apagada sigue respondiendo', { timeout: 120_000, ...soloCaidas }, async () => {
  await apagado('m2-api-1', async () => {
    const codigos = [];
    for (let i = 0; i < 10; i++) { codigos.push((await fetch(`${M2}/api/v1/direcciones`, { headers: auth() })).status); await esperar(500); }
    assert.deepEqual(codigos, Array(10).fill(200), `Con m2-api-1 apagada respondieron: ${codigos.join(' ')}`);
    log('con m2-api-1 apagada: 10 de 10 respondieron 200 (los atendió m2-api-2)');
  });
  await m2Sano();
});

test('9. RabbitMQ caído: la favorita se guarda igual, el evento espera en el outbox y sale al volver', { timeout: 240_000, ...soloCaidas }, async () => {
  let id = '';
  await apagado('rabbitmq', async () => {
    const r = await crearFavorita(`Av. Las Heras ${RUN % 3000}, Resistencia`, `rf22-rabbit-${RUN}`);
    assert.equal(r.status, 201, 'Sin RabbitMQ la favorita se tiene que guardar igual');
    id = (await json(r)).data.id;
    await hasta(async () => (await prom('max(m2_outbox_pendientes)')) > 0, 45, 'El outbox no mostró eventos pendientes en Prometheus');
    log(`sin RabbitMQ: favorita guardada (201) · pendientes en el outbox: ${await prom('max(m2_outbox_pendientes)')}`);
  });
  await hasta(async () => (await prom('max(m2_outbox_pendientes)')) === 0, 120, 'El outbox no se vació al volver RabbitMQ');
  log('RabbitMQ volvió: el worker publicó lo pendiente (pendientes = 0)');
  assert.equal(await borrar(id), 200, 'Baja de la favorita de este paso');
});

test('10. 30 s de tráfico para que se vean las curvas de pedidos/s y latencia', { timeout: 60_000 }, async () => {
  const hastaMs = Date.now() + 30_000; let n = 0;
  while (Date.now() < hastaMs) {
    await Promise.all([fetch(`${M2}/api/v1/direcciones`, { headers: auth() }), fetch(`${M2}/api/v1/direcciones/sugerencias`, { headers: auth() })]);
    n += 2; await esperar(200);
  }
  log(`${n} pedidos de lista y sugerencias`);
});

test('11. Limpieza: baja de la favorita de prueba', async () => {
  assert.ok(s.favId, 'No se creó la favorita de prueba');
  assert.equal(await borrar(s.favId), 200);
});

test('12. Grafana: qué métricas del tablero se movieron con este test (Prometheus del RF-2.2)', { timeout: 120_000 }, async () => {
  const despues = {};
  const ventana = () => `${Math.ceil((Date.now() - INICIO) / 1000) + 60}s`;
  const medir = async () => { for (const [, nombre, q] of METRICAS) despues[nombre] = await prom(`sum(max_over_time(${q}[${ventana()}]))`); };
  const movidas = () => METRICAS.filter(([, nombre]) => despues[nombre] > antes[nombre]).length;
  // Se espera a que Alloy lea las réplicas (cada 15 s) y deje de aparecer algo nuevo.
  let previo = -1;
  for (let i = 0; i < 8; i++) { await medir(); const m = movidas(); if (m === previo && m > 0) break; previo = m; await esperar(8000); }
  console.log('   panel        métrica                                       antes → durante el test');
  for (const [panel, nombre] of METRICAS) {
    const marca = despues[nombre] > antes[nombre] ? '✔' : '·';
    console.log(`   ${marca} ${panel.padEnd(11)} ${nombre.padEnd(44)} ${antes[nombre]} → ${despues[nombre]}`);
  }
  log(`${movidas()} de ${METRICAS.length} métricas se movieron (· = este test no pasó por ese caso)`);
  // Panel 3: logs del RF-2.2 que el worker escribió durante el test (Loki del RF-2.2).
  let lineas = 0, eventos = {};
  try {
    const desde = `${INICIO - 60_000}000000`;
    const r = await (await fetch(`${LOKI}/loki/api/v1/query_range?query=${encodeURIComponent('{job="m2-rf22"}')}&start=${desde}&limit=5000`)).json();
    for (const st of r.data?.result ?? []) { lineas += st.values.length; eventos[st.stream.event] = (eventos[st.stream.event] ?? 0) + st.values.length; }
  } catch { /* Loki no disponible: se informa abajo */ }
  log(`${lineas > 0 ? '✔' : '·'} 3 Logs      líneas del RF-2.2 en Loki durante el test: ${lineas} ${JSON.stringify(eventos)}`);
  assert.ok(movidas() > 0, 'Prometheus no recibió ninguna métrica nueva: revisá  bash m2/rf22.sh estado');
});
