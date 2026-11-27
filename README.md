# web-scraper-icao
Bien, no espero que alguien necesite este codigo.

Es un bot simple para automatizar el calculo de huella de carbono de los vuelos sacado de la calculadora de ICAO:
https://icec.icao.int/calculator

## Uso

```
yarn install
yarn start        # o "yarn dev" con nodemon
```

Puerto por defecto `3030` (variable `PORT`). Requiere Node 18 o superior (usa `fetch` nativo).

### `GET /calcular`

| Parámetro | Descripción |
|---|---|
| `from` | código IATA de origen (ej. `BOG`) |
| `to` | código IATA de destino (ej. `MDE`) |
| `type` | `1` si es un vuelo de solo ida; si no se envía, ida y vuelta |

Devuelve un json con `result`, `fuel` y `status`:

- `result`: kg de CO₂ por pasajero (ida y vuelta, o solo el tramo si `type=1`)
- `fuel`: kg de combustible del avión (ida y vuelta, o solo el tramo si `type=1`)
- `status`: `ok`, `ruta_invalida` o `error`

**`ok`**: la ruta existe y se obtuvo el valor. `route` es `valida` (ida y vuelta) o `solo_ida`; `cached` indica si salió de la caché.

```json
{ "result": 70, "fuel": 3802, "status": "ok", "route": "valida", "cached": false }
```

**`ruta_invalida`**: se envió una ruta/escala que no existe. `reason` dice por qué:

| `reason` | Significado |
|---|---|
| `ruta_no_existe` | ICAO no tiene vuelos entre esos aeropuertos |
| `sin_vuelta` | la ruta solo existe de ida; usar `type=1` |
| `aeropuerto_desconocido` | el código no está en `country.json` |
| `aeropuerto_no_existe` | ICAO no tiene ese aeropuerto |
| `mismo_aeropuerto` | origen y destino iguales |
| `parametros_faltantes` | falta `from` o `to` (responde HTTP 404) |

```json
{ "result": null, "fuel": null, "status": "ruta_invalida", "reason": "ruta_no_existe", "message": "ICAO no tiene vuelos entre BOG y SYD", "cached": false }
```

**`error`**: no se pudo obtener el valor (red, ICAO caído, cambió la página). `route` es `valida`/`solo_ida` si la ruta alcanzó a validarse, o `null` si el error fue antes.

```json
{ "result": null, "fuel": null, "status": "error", "route": "valida", "message": "POST /Home/PassengerResult -> HTTP 500: ..." }
```

## Cómo funciona

- `icao.js` replica las peticiones que hace la página de ICAO (sin navegador): carga `/calculator` para obtener la cookie y el token de verificación, luego `IsPassengerRoundTrip`, `PassengerCompute` y `PassengerResult` (Economy / Metric).
- Las consultas a ICAO se hacen de una en una (nunca en paralelo) y con una pausa aleatoria de 2 a 5 segundos entre cada petición (`MIN_DELAY_MS` / `MAX_DELAY_MS` en `icao.js`).
- Si llegan varias peticiones de la misma ruta al mismo tiempo, se consulta ICAO una sola vez.

## Caché

Los resultados se guardan en `flights.json`:

- `routes` guarda la validez de cada ruta: `valida`, `solo_ida` o `invalida` (con `reason`) y la fecha de la validación.
- Resultados válidos por 180 días. Al calcular una ruta de ida y vuelta se guardan los dos sentidos (`BOG/MDE` y `MDE/BOG`).
- Rutas inválidas: no se vuelven a consultar en ICAO hasta 30 días después.
- Si no se logra traer un valor correcto (error de red, HTTP o valores que no son números), no se guarda nada de la ruta, ni siquiera que es válida: la siguiente petición vuelve a consultar ICAO.
- El archivo se escribe 10 segundos después del último cambio y al apagar el servidor.
