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

Devuelve un json:

```json
{ "result": 70, "fuel": 3802 }
```

- `result`: kg de CO₂ por pasajero (ida y vuelta, o solo el tramo si `type=1`)
- `fuel`: kg de combustible del avión (ida y vuelta, o solo el tramo si `type=1`)
- Si ICAO no tiene datos de la ruta, o falla la consulta, devuelve `null`.

## Cómo funciona

- `icao.js` replica las peticiones que hace la página de ICAO (sin navegador): carga `/calculator` para obtener la cookie y el token de verificación, luego `IsPassengerRoundTrip`, `PassengerCompute` y `PassengerResult` (Economy / Metric).
- Las consultas a ICAO se hacen de una en una (nunca en paralelo) y con una pausa aleatoria de 2 a 5 segundos entre cada petición (`MIN_DELAY_MS` / `MAX_DELAY_MS` en `icao.js`).
- Si llegan varias peticiones de la misma ruta al mismo tiempo, se consulta ICAO una sola vez.

## Caché

Los resultados se guardan en `flights.json`:

- Resultados válidos por 180 días. Al calcular una ruta se guardan los dos sentidos (`BOG/MDE` y `MDE/BOG`).
- Rutas sin datos en ICAO: no se vuelven a consultar hasta 1 día después.
- Errores temporales (red, HTTP): no se guardan, se reintenta en la siguiente petición.
- El archivo se escribe 10 segundos después del último cambio y al apagar el servidor.
