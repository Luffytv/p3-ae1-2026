// RF-2.2: direcciones del cliente (favoritas, recientes y regreso) para el planificador de viaje.
// Las sugerencias se guardan en un único lugar y cada campo las lee con un hook, así el planificador
// solo suma líneas y no cambia cómo recibe sus datos. El token es el de la sesión (App lo guarda en localStorage).
// Si M2 no responde, no se muestra nada y el pedido sigue con la búsqueda de direcciones de siempre.
import { useEffect, useSyncExternalStore } from 'react'
import { aLugar, guardarFavorita, listarDirecciones, mensajeDeError, obtenerSugerencias } from './direccionesApi'
import type { Sugerencias, TipoDireccion } from './direccionesApi'
import { searchPlaces } from './places'
import type { Place, Suggestion } from './places'

let actual: Sugerencias | null = null
// Cuántas veces usó cada dirección en viajes terminados (por id y por texto), para ordenar por las más usadas.
let usos = new Map<string, number>()
const oyentes = new Set<() => void>()
const sesion = () => localStorage.getItem('token') ?? ''

const avisarTodos = () => oyentes.forEach((avisar) => avisar())

// Coordenadas ya buscadas en esta sesión, por dirección.
const ubicadas = new Map<string, { latitud: number; longitud: number } | null>()

// Una dirección guardada solo con texto (viajes de M6, o una favorita que M4 no encontró) no se puede poner en el mapa: se busca en
// OpenStreetMap, el mismo servicio que usa el planificador, de a una por segundo como pide Nominatim.
async function completarCoordenadas(sugerencias: Sugerencias) {
  // M6 manda el origen y el destino de los viajes solo como texto: las recientes y el regreso llegan sin coordenadas.
  const todos: Array<{ direccion: string; latitud?: number | null; longitud?: number | null }> = [
    ...sugerencias.origenes, ...sugerencias.destinos,
    ...(sugerencias.regreso?.origen ? [sugerencias.regreso.origen] : []),
    ...(sugerencias.regreso?.destino ? [sugerencias.regreso.destino] : []),
  ]
  const puntos = todos.filter((p) => p.latitud == null || p.longitud == null)
  let cambio = false
  for (const direccion of new Set(puntos.map((p) => p.direccion))) {
    if (!ubicadas.has(direccion)) {
      try {
        const [encontrada] = await searchPlaces(direccion)
        ubicadas.set(direccion, encontrada ? { latitud: encontrada.latitude, longitud: encontrada.longitude } : null)
      } catch {
        ubicadas.set(direccion, null)
      }
      await new Promise((listo) => setTimeout(listo, 1100))
    }
    const lugar = ubicadas.get(direccion)
    if (!lugar) continue
    for (const p of puntos) if (p.direccion === direccion) { p.latitud = lugar.latitud; p.longitud = lugar.longitud; cambio = true }
  }
  if (cambio && actual === sugerencias) {
    actual = { ...sugerencias }
    avisarTodos()
  }
}

export async function recargarMisLugares() {
  const token = sesion()
  if (!token) return
  try {
    const [sugerencias, direcciones] = await Promise.all([obtenerSugerencias(token), listarDirecciones(token).catch(() => [])])
    usos = new Map()
    for (const d of direcciones) {
      usos.set(d.id, Math.max(usos.get(d.id) ?? 0, d.usos))
      usos.set(d.direccion, Math.max(usos.get(d.direccion) ?? 0, d.usos))
    }
    actual = sugerencias
  } catch {
    actual = null
  }
  avisarTodos()
  if (actual) void completarCoordenadas(actual)
}

function useSugerencias() {
  return useSyncExternalStore((avisar) => {
    oyentes.add(avisar)
    return () => { oyentes.delete(avisar) }
  }, () => actual)
}

// Dirección elegida en cada campo del planificador. Sirve para no sugerir en el destino el mismo lugar
// que ya está en el origen (y al revés): si salís de tu casa, la frecuente del destino es la siguiente.
let elegidos: Record<string, Place | undefined> = {}
const oyentesElegidos = new Set<() => void>()

function useElegidos() {
  return useSyncExternalStore((avisar) => {
    oyentesElegidos.add(avisar)
    return () => { oyentesElegidos.delete(avisar) }
  }, () => elegidos)
}

const normalizar = (texto: string) => texto.trim().toLowerCase().replace(/\s+/g, ' ')

// Mismo lugar: misma dirección escrita, o a menos de ~50 m.
function mismoLugar(a: Place, b: Place | undefined) {
  if (!b || !b.address.trim()) return false
  if (normalizar(a.address) === normalizar(b.address)) return true
  return Math.abs(a.latitude - b.latitude) < 0.0005 && Math.abs(a.longitude - b.longitude) < 0.0005
}

// Para un campo del planificador ("viaje-origen" o "viaje-destino"): sus direcciones y cómo guardar la elegida.
// "lugarActual" es lo que tiene elegido ese campo.
export function useMisLugares(campoId: string, lugarActual?: Place) {
  const sugerencias = useSugerencias()
  const elegidosAhora = useElegidos()
  const tipo: TipoDireccion = campoId.includes('origen') ? 'ORIGEN' : 'DESTINO'
  const otroCampo = tipo === 'ORIGEN' ? campoId.replace('origen', 'destino') : campoId.replace('destino', 'origen')
  const enElOtroCampo = elegidosAhora[otroCampo]

  useEffect(() => {
    if (elegidos[campoId]?.address === lugarActual?.address) return
    elegidos = { ...elegidos, [campoId]: lugarActual }
    oyentesElegidos.forEach((avisar) => avisar())
  }, [campoId, lugarActual])

  const puntos = (tipo === 'ORIGEN' ? sugerencias?.origenes : sugerencias?.destinos) ?? []
  // Solo las que tienen coordenadas: el mapa y la ruta las necesitan (las que faltan se completan en completarCoordenadas).
  // Se saca la dirección que ya está elegida en el otro campo.
  const todos = puntos.flatMap((punto) => {
    const lugar = aLugar(punto)
    if (!lugar || mismoLugar(lugar, enElOtroCampo)) return []
    const veces = Math.max(usos.get(punto.id) ?? 0, usos.get(punto.direccion) ?? 0)
    return [{ ...lugar, favorita: punto.favorita, usos: veces }]
  })
  // Como en Uber: arriba UNA dirección frecuente (la más usada en viajes terminados),
  // después las favoritas y al final el resto. Cada dirección aparece una sola vez.
  const frecuente = todos.filter((l) => l.usos > 0).sort((a, b) => b.usos - a.usos)[0]
  const resto = todos.filter((l) => l !== frecuente).sort((a, b) => Number(b.favorita) - Number(a.favorita))
  const lugares: Array<Suggestion & { favorita: boolean; usos: number }> = [
    ...(frecuente ? [{ ...frecuente, detail: 'Dirección frecuente' }] : []),
    ...resto.map((l) => ({ ...l, detail: l.favorita ? 'Favorita' : 'De un viaje anterior' })),
  ].slice(0, 5)

  async function guardar(lugar: Place) {
    try {
      await guardarFavorita(sesion(), { tipo, direccion: lugar.address, latitud: lugar.latitude, longitud: lugar.longitude })
      await recargarMisLugares()
      return 'Guardada en tus favoritas.'
    } catch (error) {
      return mensajeDeError(error, 'guardar la favorita')
    }
  }

  return { lugares, guardar, disponible: sugerencias !== null }
}

// Regreso B → A: salir de donde terminó el último viaje y volver a donde empezó. Carga las sugerencias al abrir el planificador.
export function useRegreso() {
  const sugerencias = useSugerencias()
  useEffect(() => { void recargarMisLugares() }, [])
  const desde = aLugar(sugerencias?.regreso?.origen)
  const hasta = aLugar(sugerencias?.regreso?.destino)
  return desde && hasta ? { desde, hasta } : null
}
