'use strict';
const express = require('express');
const fs = require('fs');
const { Mutex } = require('async-mutex');
const { icao, ROUTE } = require('./icao');

const app = express();
const PORT = process.env.PORT || 3030;
const CACHE_FILE = 'flights.json';

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 180 * DAY_MS;      // resultados válidos 180 días
const INVALID_TTL_MS = 30 * DAY_MS;     // rutas inválidas: no volver a consultar ICAO hasta 30 días después
const SAVE_DELAY_MS = 10000;            // guardar 10 s después del último cambio

const countries = JSON.parse(fs.readFileSync('country.json', 'utf8'));

let cache = null;
let dirty = false;
let saveTimer = null;
const saveMutex = new Mutex();      // evita escrituras concurrentes del archivo
const inFlight = new Map();         // consultas en curso por ruta (evita consultar dos veces la misma)

// Asegura que cada sección sea un objeto: un array con claves "BOG/MDE" se pierde en JSON.stringify
function toObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function loadInitialData() {
    let data = {};
    try {
        data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        console.log(`Datos cargados desde ${CACHE_FILE}`);
    } catch (error) {
        console.error('Error cargando datos iniciales:', error.message);
    }
    cache = {
        time_stamp: toObject(data.time_stamp),  // fecha del valor calculado
        flights: toObject(data.flights),        // [CO2 ida y vuelta, CO2 tramo]
        fuel: toObject(data.fuel),              // [combustible ida y vuelta, combustible tramo]
        routes: toObject(data.routes),          // validez de cada ruta
    };
}

async function saveData() {
    if (!dirty) return;
    await saveMutex.runExclusive(async () => {
        dirty = false;
        try {
            await fs.promises.writeFile(`${CACHE_FILE}.tmp`, JSON.stringify(cache));
            await fs.promises.rename(`${CACHE_FILE}.tmp`, CACHE_FILE);
            console.log('flights save successfully');
        } catch (error) {
            dirty = true;
            console.error('Error guardando datos:', error);
        }
    });
}

function scheduleSave() {
    dirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveData, SAVE_DELAY_MS);
}

const now = () => new Date().toISOString();
const age = date => (date ? Date.now() - new Date(date).getTime() : Infinity);

function setValues(key, flights, fuel) {
    cache.time_stamp[key] = now();
    cache.flights[key] = flights;
    cache.fuel[key] = fuel;
}

function deleteValues(key) {
    delete cache.time_stamp[key];
    delete cache.flights[key];
    delete cache.fuel[key];
}

function setRoute(key, info) {
    cache.routes[key] = { status: info.status, checked_at: now() };
    if (info.reason) cache.routes[key].reason = info.reason;
    if (info.message) cache.routes[key].message = info.message;
}

// Validez de la ruta; para datos guardados antes de existir "routes" se deduce de "flights"
function routeInfo(key) {
    const stored = cache.routes[key] || {};
    const legacy = cache.flights[key];
    if (stored.status || !legacy) return stored;
    return legacy[0] == null
        ? { ...stored, status: ROUTE.INVALID, reason: 'sin_datos', message: 'ICAO no devolvió datos para la ruta', checked_at: cache.time_stamp[key] }
        : { ...stored, status: ROUTE.VALID, checked_at: cache.time_stamp[key] };
}

function isFresh(key) {
    const info = routeInfo(key);
    if (info.status === ROUTE.INVALID) {
        return age(info.checked_at) <= INVALID_TTL_MS;
    }
    if (info.status === ROUTE.VALID || info.status === ROUTE.ONE_WAY) {
        return cache.flights[key]?.[1] != null && age(cache.time_stamp[key]) <= CACHE_TTL_MS;
    }
    return false;
}

// Consulta ICAO una sola vez por ruta aunque lleguen varias peticiones iguales al mismo tiempo
function fetchRoute(from, to) {
    const key = `${from}/${to}`;
    const reverse = `${to}/${from}`;
    if (!inFlight.has(key)) {
        const promise = icao(from, to)
            .then(response => {
                const { status, result } = response;
                if (status === ROUTE.VALID) {
                    const totalFuel = result.fuel1 + result.fuel2;
                    setValues(key, [result.main, result.detail1], [totalFuel, result.fuel1]);
                    setValues(reverse, [result.main, result.detail2], [totalFuel, result.fuel2]);
                    setRoute(key, response);
                    setRoute(reverse, response);
                } else if (status === ROUTE.ONE_WAY) {
                    // Solo existe el tramo from -> to: no hay valor de ida y vuelta
                    setValues(key, [null, result.detail1], [null, result.fuel1]);
                    setRoute(key, response);
                } else {
                    deleteValues(key);
                    setRoute(key, response);
                    console.log(`${key} inválida: ${response.message}`);
                }
            })
            .then(() => scheduleSave())
            // Si falla no se guarda nada de la ruta: la próxima petición vuelve a consultar ICAO
            .finally(() => inFlight.delete(key));
        inFlight.set(key, promise);
    }
    return inFlight.get(key);
}

function invalidResponse(reason, message) {
    return { result: null, fuel: null, status: 'ruta_invalida', reason, message };
}

function buildResponse(key, type, cached) {
    const info = routeInfo(key);
    if (info.status === ROUTE.INVALID) {
        return { ...invalidResponse(info.reason, info.message), cached };
    }
    if (info.status === ROUTE.ONE_WAY && type != '1') {
        return {
            ...invalidResponse('sin_vuelta', `La ruta ${key} solo existe de ida; use type=1`),
            cached,
        };
    }
    const index = type == '1' ? 1 : 0;
    return {
        result: cache.flights[key]?.[index] ?? null,
        fuel: cache.fuel[key]?.[index] ?? null,
        status: 'ok',
        route: info.status,
        cached,
    };
}

app.get('/', (request, response) => {
    return response.status(200).end();
});

app.get('/calcular', async (request, response) => {
    const data = request.query;
    if (typeof data.from !== 'string' || typeof data.to !== 'string' || data.from === '' || data.to === '') {
        return response.status(404).json(invalidResponse('parametros_faltantes', 'Debe enviar from y to'));
    }
    const from = data.from.toUpperCase();
    const to = data.to.toUpperCase();
    const key = `${from}/${to}`;

    if (!countries[from] || !countries[to]) {
        return response.json(invalidResponse('aeropuerto_desconocido', `Aeropuerto desconocido: ${!countries[from] ? from : to}`));
    }
    if (from === to) {
        return response.json(invalidResponse('mismo_aeropuerto', 'El origen y el destino son iguales'));
    }

    if (isFresh(key)) {
        const cached = buildResponse(key, data.type, true);
        console.log(`${key} cache ${cached.status} ${cached.result}`);
        return response.json(cached);
    }

    try {
        await fetchRoute(from, to);
    } catch (error) {
        console.log(`${key} error consultando ICAO: ${error.message}`);
        return response.json({
            result: null,
            fuel: null,
            status: 'error',
            route: error.routeStatus ?? null,   // 'valida' / 'solo_ida' si la ruta existe, null si no se alcanzó a validar
            message: error.message,
        });
    }

    const result = buildResponse(key, data.type, false);
    console.log(`${key} ${result.status} ${result.result}`);
    return response.json(result);
});

loadInitialData();

const server = app.listen(PORT, () => {
    console.log(`server started on port ${PORT}`);
});

// Cierre seguro: guarda la caché pendiente antes de salir
const gracefulShutdown = () => {
    console.log('Apagando servidor...');
    setTimeout(() => {
        console.error('Forzando cierre por timeout');
        process.exit(1);
    }, 10000).unref();

    server.close(async () => {
        if (saveTimer) clearTimeout(saveTimer);
        await saveData();
        console.log('Servidor cerrado correctamente');
        process.exit(0);
    });
};

process.once('SIGINT', gracefulShutdown);
process.once('SIGTERM', gracefulShutdown);
