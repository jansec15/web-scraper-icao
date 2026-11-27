'use strict';
const express = require('express');
const fs = require('fs');
const { Mutex } = require('async-mutex');
const api = require('./icao');

const app = express();
const PORT = process.env.PORT || 3030;
const CACHE_FILE = 'flights.json';

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 180 * DAY_MS;      // resultados válidos 180 días
const NULL_CACHE_TTL_MS = DAY_MS;       // rutas sin datos: no reintentar hasta 1 día después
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
        time_stamp: toObject(data.time_stamp),
        flights: toObject(data.flights),
        fuel: toObject(data.fuel),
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

function setRoute(key, flights, fuel) {
    cache.time_stamp[key] = new Date().toISOString();
    cache.flights[key] = flights;
    cache.fuel[key] = fuel;
}

// Consulta ICAO una sola vez por ruta aunque lleguen varias peticiones iguales al mismo tiempo
function fetchRoute(from, to) {
    const key = `${from}/${to}`;
    if (!inFlight.has(key)) {
        const promise = api.icao(from, to)
            .then(result => {
                if (result == null) {
                    setRoute(key, [null, null], [null, null]);
                    console.log(`${key} sin datos en ICAO`);
                } else {
                    const totalFuel = result.fuel1 + result.fuel2;
                    setRoute(key, [result.main, result.detail1], [totalFuel, result.fuel1]);
                    setRoute(`${to}/${from}`, [result.main, result.detail2], [totalFuel, result.fuel2]);
                }
                scheduleSave();
            })
            .finally(() => inFlight.delete(key));
        inFlight.set(key, promise);
    }
    return inFlight.get(key);
}

function cachedResponse(key, type) {
    const index = type == '1' ? 1 : 0;
    return {
        result: cache.flights[key]?.[index] ?? null,
        fuel: cache.fuel[key]?.[index] ?? null,
    };
}

app.get('/', (request, response) => {
    return response.status(200).end();
});

app.get('/calcular', async (request, response) => {
    const data = request.query;
    if (typeof data.from !== 'string' || typeof data.to !== 'string' || data.from === '' || data.to === '') {
        return response.status(404).end();
    }
    const from = data.from.toUpperCase();
    const to = data.to.toUpperCase();

    if (!countries[from] || !countries[to]) {
        return response.json({ result: null });
    }

    const key = `${from}/${to}`;
    const entry = cache.flights[key];
    const age = Date.now() - new Date(cache.time_stamp[key]).getTime();
    const isNull = Array.isArray(entry) && entry[0] == null;

    if (entry && ((!isNull && age <= CACHE_TTL_MS) || (isNull && age <= NULL_CACHE_TTL_MS))) {
        const cached = cachedResponse(key, data.type);
        console.log(`${key} cache ${cached.result}`);
        return response.json(cached);
    }

    try {
        await fetchRoute(from, to);
    } catch (error) {
        // Error temporal (red, HTTP...): no se guarda en caché para reintentar en la próxima petición
        console.log(`${key} error consultando ICAO: ${error.message}`);
        return response.json({ result: null, fuel: null });
    }

    const result = cachedResponse(key, data.type);
    console.log(`${key} ${result.result}`);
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
