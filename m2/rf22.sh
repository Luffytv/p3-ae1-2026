#!/usr/bin/env bash
# RF-2.2 Direcciones frecuentes · stack integrado + Grafana del RF-2.2.
# Se corre desde cualquier carpeta:  bash m2/rf22.sh <opción>
#   levantar   levanta todo el stack de la raíz + Alloy/Prometheus/Grafana de RF-2.2 (con --build)
#   estado     muestra los contenedores de RF-2.2 y si Alloy ve a las réplicas y al worker
#   test       corre el test integrado del RF-2.2 (m2/tests/rf22-integrado.test.cjs)
#              con tu cuenta:  bash m2/rf22.sh test tu@email.com TuClave
#   test-caidas  igual, y además apaga y prende Redis, M4, una réplica de M2 y RabbitMQ (resiliencia)
#   carga      corre la prueba k6 de RF-2.2 (≈1 min 40 s) — mirá el tablero mientras tanto
#   metricas   muestra los contadores crudos de RF-2.2 tal como salen de /metrics
#   bajar      apaga todo (sin borrar datos)
cd "$(dirname "$0")/.." || exit 1
[ -f .env ] || { echo "Falta el .env de la raíz (al lado de docker-compose.yml)."; exit 1; }
DC=(docker compose --env-file .env -f docker-compose.yml -f m2/compose.rf22.yml)

case "$1" in
  levantar)
    if ! "${DC[@]}" up -d --build; then
      echo; echo "❌ Algo falló al levantar (mirá el error de arriba). No se levantó todo."; exit 1
    fi
    "${DC[@]}" ps --format "table {{.Name}}\t{{.Status}}"
    echo
    echo "Front:              http://localhost:5173"
    echo "Grafana RF-2.2:     http://localhost:3002   (tablero 'M2 · RF-2.2 Direcciones frecuentes')"
    echo "Alloy RF-2.2:       http://localhost:12347"
    echo "Loki RF-2.2 (logs): http://localhost:3103"
    ;;
  estado)
    "${DC[@]}" ps --format "table {{.Name}}\t{{.Status}}" | grep -E "NAME|m2-"
    echo
    echo "Objetivos que lee Alloy (1 = responde):"
    curl -s 'http://localhost:59092/api/v1/query' --data-urlencode 'query=up' \
      | grep -oE '"instance":"[^"]+"|"value":\[[^]]+\]' | paste - - | sed 's/"instance"://;s/"value":\[[^,]*,//;s/\]//'
    echo
    printf "Loki (logs del RF-2.2): "; curl -s http://localhost:3103/ready || echo "no responde"
    ;;
  test)
    ( cd m2 && RF22_EMAIL="$2" RF22_PASSWORD="$3" node --test --test-reporter=spec tests/rf22-integrado.test.cjs ) ;;
  test-caidas)
    ( cd m2 && RF22_CAIDAS=1 RF22_EMAIL="$2" RF22_PASSWORD="$3" node --test --test-reporter=spec tests/rf22-integrado.test.cjs ) ;;
  carga)    "${DC[@]}" run --rm k6-rf22 ;;
  metricas)
    "${DC[@]}" exec -T m2-api-1 node -e "fetch('http://localhost:3000/metrics').then(r=>r.text()).then(t=>console.log(t.split('\n').filter(l=>/^m2_direcciones_(operaciones|cache)_total/.test(l)).join('\n')))"
    ;;
  bajar)    "${DC[@]}" down ;;
  *) sed -n '2,11p' "$0" ;;
esac
