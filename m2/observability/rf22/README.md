# RF-2.2 Direcciones frecuentes · métricas en Grafana

Tablero propio del RF-2.2 sobre el **stack integrado** (compose de la raíz, con los módulos reales).
Las métricas ya las calcula M2 (`m2/src/observability/metrics.ts`); acá se agrega lo que hace falta
para verlas: un Alloy que se queda solo con las del RF-2.2, un Prometheus y un Grafana locales,
y una prueba de k6 para generar tráfico. No se cambia ningún servicio que ya existía.

| Archivo | Para qué |
|---|---|
| `m2/compose.rf22.yml` | Agrega `m2-alloy-rf22`, `m2-prometheus-rf22`, `m2-loki-rf22`, `m2-grafana-rf22` y `k6-rf22` al stack de la raíz |
| `m2/observability/rf22/config.alloy` | Lee las métricas y los logs de `m2-api-1`, `m2-api-2` y `m2-worker`, filtra el RF-2.2 y manda a Grafana Cloud y a Prometheus/Loki locales |
| `m2/observability/rf22/loki.yaml` | Configuración del Loki local |
| `m2/observability/rf22/grafana/rf22-dashboard.json` | Tablero "M2 · RF-2.2 Direcciones frecuentes" (también se puede importar en Grafana Cloud) |
| `m2/load/k6/rf22-integrado.js` | Prueba de carga con usuarios reales de M1 |
| `m2/tests/rf22-integrado.test.cjs` | Test integrado del RF-2.2 (ver abajo) |
| `m2/rf22.sh` | Atajos: `levantar`, `estado`, `test`, `carga`, `metricas`, `bajar` |

## Cómo levantarlo

Desde la raíz del repo, con el `.env` de la raíz completo:

```bash
bash m2/rf22.sh levantar      # la primera vez tarda (compila los módulos)
bash m2/rf22.sh estado        # los 3 objetivos (m2-api-1, m2-api-2, m2-worker) tienen que dar 1
```

- Front: http://localhost:5173
- **Grafana del RF-2.2: http://localhost:3002** (abre directo el tablero; anda sin internet)
- Estado de Alloy: http://localhost:12347

Para mandar también a tu Grafana Cloud, agregá al `.env` de la raíz (no subirlo a git):

```env
GRAFANA_CLOUD_RF22_PROM_URL=https://prometheus-prod-XX-prod-XX.grafana.net/api/prom/push
GRAFANA_CLOUD_RF22_PROM_USER=123456
GRAFANA_CLOUD_RF22_API_KEY=glc_...
```

y en Grafana Cloud: *Dashboards → New → Import* → subir `rf22-dashboard.json`.

Tráfico: usar "Mis direcciones" en el front, o `bash m2/rf22.sh carga` (≈1 min 40 s).

## Test integrado

`m2/tests/rf22-integrado.test.cjs` (node:test, sin dependencias) usa todo el RF-2.2 contra el stack levantado,
y al final muestra en una tabla qué métricas del tablero se movieron (no fuerza ninguna):
token de M1, favoritas (alta, repetición idempotente, clave reusada, duplicada, edición, versión vieja,
ediciones simultáneas), caché en Redis, geocodificación con M4, 3 viajes completos en M6 → RabbitMQ →
worker de M2 (y un viaje repetido que no se cuenta dos veces), **dirección frecuente** y regreso,
30 s de tráfico y limpieza. Los viajes usan un conductor simulado.

```bash
bash m2/rf22.sh test                          # cliente de prueba nuevo
bash m2/rf22.sh test tu@email.com TuClave     # tu cuenta: después ves la frecuente en el front
bash m2/rf22.sh test-caidas [email clave]     # además apaga y prende Redis, M4, una réplica y RabbitMQ
```

Con Grafana abierto (http://localhost:3002, últimos 30 min) se ve cómo se mueve cada panel mientras corre.
Los paneles de k6 se mueven con `bash m2/rf22.sh carga`.

## Tablero

**Métricas del módulo M2** (las que ya tenía el tablero): tráfico y errores, latencia p95 por ruta,
estado de las dependencias y pedidos por réplica (alta disponibilidad).

**RF-2.2 Direcciones frecuentes** (las 4 nuevas):
1. **Requerimiento:** acumulado de operaciones sobre favoritas (`m2_direcciones_operaciones_total`).
2. **Direcciones frecuentes:** viajes terminados que suman usos a sus direcciones (`m2_direcciones_viajes_recientes_total`);
   la dirección con más usos es la "Dirección frecuente" del front.
3. **Logs:** eventos del RF-2.2 del worker de M2, en Loki: `message_processed` (viaje de M6 procesado),
   `message_retry` / `message_dead_letter` (un viaje falló), `outbox_published` (aviso `FavoriteAddressChanged.v1` a M8).
4. **k6:** latencia p95 de la prueba de carga (`k6_http_req_duration_p95`).

Los logs los junta el mismo Alloy del RF-2.2 leyendo Docker (`/var/run/docker.sock`, solo lectura) y los guarda en
`m2-loki-rf22` (http://localhost:3103). Para mandarlos también a Grafana Cloud, en el `.env` de la raíz:
`GRAFANA_CLOUD_RF22_LOKI_URL` (termina en `/loki/api/v1/push`) y `GRAFANA_CLOUD_RF22_LOKI_USER` (usa la misma API key).

## Dónde está cada métrica en el código

Todas siguen el mismo patrón:
1. se **definen** en `m2/src/observability/metrics.ts` con `prom-client`;
2. una función del mismo archivo las **aumenta** (`.inc()` en contadores, `.observe()` en histogramas);
3. el código del requerimiento **llama** a esa función;
4. `m2/src/app.ts:69` las publica en `GET /metrics` (el worker en el puerto 9464), Alloy las lee cada 15 s.

| Métrica (panel) | Definición | Aumenta | Quién la llama y cuándo |
|---|---|---|---|
| `m2_direcciones_operaciones_total` (panel 1, acumulado) | `metrics.ts:62` | `metrics.ts:143` | `direcciones/service.ts:68` alta/edición/baja bien (`ok`, o `replay` si se repitió la Idempotency-Key); `:71` rechazada (`duplicada`, `conflicto_version`…, según las líneas 12-16) |
| `m2_direcciones_reintentos_transaccion_total` (no está en el tablero) | `metrics.ts:69` | `metrics.ts:147` | `service.ts:25` dos escrituras chocaron y se reintenta; `:26` se agotaron los reintentos (409) |
| `m2_direcciones_cache_total` (panel 4) | `metrics.ts:76` | `metrics.ts:151` | `service.ts:55` cada lectura de la lista: `hit` (Redis), `miss` (Postgres), `bypass` (Redis caído) |
| `m2_direcciones_sugerencias_total` (no está en el tablero) | `metrics.ts:83` | `metrics.ts:155` | `service.ts:139` cada sugerencia: con o sin "Volver a…" |
| `m2_direcciones_viajes_recientes_total` (panel 5) | `metrics.ts:97` | `metrics.ts:160` | `service.ts:189` viaje terminado guardado (`nuevo`) o repetido (`duplicado`); `:188` error |
| `m2_mensajes_consumidos_total` (no está en el tablero) | `metrics.ts:113` | `metrics.ts:172` | `messaging/broker.ts:36` cada mensaje de RabbitMQ que procesa el worker |
| `m2_outbox_pendientes` / `m2_outbox_publicados_total` (no está en el tablero) | `metrics.ts:184` / `:128` | `worker.ts:13` (cuenta en la base) / `metrics.ts:177` | `worker.ts:41` después de publicar `FavoriteAddressChanged.v1` en RabbitMQ |
| `m2_geocodificacion_duracion_segundos` (no está en el tablero) | `metrics.ts:104` | `direcciones/routes.ts:21` arranca el cronómetro | `routes.ts:26` llama a M4 (timeout 2 s); termina en `:31`/`:34` (`ok`) o `:32` (`error`, M2 responde 503) |
| `m2_http_requests_total` / `..._duration_seconds` (paneles 2 y 3) | `metrics.ts:12` / `:19` | `metrics.ts:207-208` | `app.ts:26` el middleware cuenta todos los pedidos; el tablero filtra las rutas del RF-2.2 |

Las líneas son las de la `main` actual; si alguien cambia esos archivos pueden correrse unas líneas.

## Qué mostrar en vivo

- **Acumulador:** en "Mis direcciones" guardar una favorita → el panel "Acumulado de operaciones" sube 1 (`alta`).
  Guardar la misma otra vez → sube `alta · duplicada`. Cambiarle el nombre → `edicion`. Borrarla → `baja`.
  Para verlo sin esperar al tablero: `bash m2/rf22.sh metricas`.
- **Caché:** abrir "Mis direcciones" dos veces → `miss` y después `hit` (panel 6).
- **Resiliencia:**
  - `docker compose stop redis` → aparece `bypass` y la pantalla sigue andando;
  - `docker compose stop rabbitmq` + guardar favoritas → suben los pendientes del outbox (panel 10), y bajan a 0 con `docker compose start rabbitmq`;
  - `docker compose stop m2-api-1` → en "Pedidos por réplica" la otra toma todo.
- **Recientes:** al terminar un viaje completo, sube el panel 8 (`evento_m6 · nuevo`).
