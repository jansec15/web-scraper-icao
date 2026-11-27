const { Mutex } = require('async-mutex');

const BASE_URL = 'https://icec.icao.int';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Espera aleatoria entre CADA petición a ICAO (también entre consultas distintas)
const MIN_DELAY_MS = 2000;
const MAX_DELAY_MS = 5000;
// Tiempo máximo de espera por petición
const REQUEST_TIMEOUT_MS = 20000;

// Solo una consulta a la vez: si llegan varias, esperan su turno (nunca en paralelo)
const queue = new Mutex();
let lastRequestAt = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomDelay = () => MIN_DELAY_MS + Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS));

// Garantiza una pausa desde la última petición enviada
async function waitTurn() {
    const wait = lastRequestAt + randomDelay() - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
}

// Petición con manejo de cookies de sesión y token antiforgery
async function request(session, path, { method = 'GET', headers = {}, body } = {}) {
    await waitTurn();
    const response = await fetch(BASE_URL + path, {
        method,
        body,
        headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
            ...(session.cookies.size ? { 'Cookie': [...session.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
            ...(method === 'POST' ? {
                'Origin': BASE_URL,
                'Referer': `${BASE_URL}/calculator`,
                'X-Requested-With': 'XMLHttpRequest',
                'RequestVerificationToken': session.token,
            } : {}),
            ...headers,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const idx = pair.indexOf('=');
        session.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }

    const text = await response.text();
    if (!response.ok) {
        throw new Error(`${method} ${path} -> HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    return text;
}

function decodeHtml(text) {
    return text
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .trim();
}

// Nombre del aeropuerto según el select de origen de la página
function airportName(html, code) {
    const match = html.match(new RegExp(`<option value="${code}"[^>]*>([^<]+)</option>`));
    return match ? decodeHtml(match[1]) : null;
}

const toNumber = value => parseFloat(String(value).replace(/[^0-9.]+/g, ''));

// Extrae los pares etiqueta/valor del HTML de resultados (Economy - Metric)
function parseResult(html, legs) {
    const labels = [...html.matchAll(/<label class="small-label[^"]*">([^<]*)<\/label>/g)].map(m => decodeHtml(m[1]));
    const pairs = [];
    for (let i = 0; i + 1 < labels.length; i += 2) {
        pairs.push([labels[i], labels[i + 1]]);
    }

    const total = pairs.find(([key]) => key.startsWith('Total passengers') && key.endsWith('/journey'));
    const co2Legs = pairs.filter(([key]) => key.startsWith('Passenger CO') && key.endsWith('/leg'));
    const fuelLegs = pairs.filter(([key]) => key === 'Aircraft Fuel Burn/leg');

    if (!total || co2Legs.length < legs || fuelLegs.length < legs) {
        return undefined;
    }

    const result = {
        main: toNumber(total[1]),
        detail1: toNumber(co2Legs[0][1]),
        fuel1: toNumber(fuelLegs[0][1]),
    };
    if (legs === 2) {
        result.detail2 = toNumber(co2Legs[1][1]);
        result.fuel2 = toNumber(fuelLegs[1][1]);
    }
    // Todos los valores deben ser números válidos; si no, no se devuelve nada
    if (!Object.values(result).every(Number.isFinite)) {
        return undefined;
    }
    return result;
}

// Estados de una ruta
const ROUTE = {
    VALID: 'valida',        // existe ida y vuelta
    ONE_WAY: 'solo_ida',    // existe solo from -> to
    INVALID: 'invalida',    // ICAO no tiene la ruta
};

// Error de consulta; routeStatus indica si ya se sabía que la ruta era válida
class IcaoError extends Error {
    constructor(message, routeStatus = null) {
        super(message);
        this.routeStatus = routeStatus;
    }
}

async function runIcao(from, to) {
    const session = { cookies: new Map(), token: null };

    // 1. Cargar la calculadora: cookie de sesión + token antiforgery
    const page = await request(session, '/calculator');
    const tokenMatch = page.match(/name="__RequestVerificationToken" type="hidden" value="([^"]+)"/);
    if (!tokenMatch) {
        throw new IcaoError('No se encontró el token de verificación en la página de ICAO');
    }
    session.token = tokenMatch[1];

    const departure = airportName(page, from);
    const destination = airportName(page, to);
    if (!departure || !destination) {
        return {
            status: ROUTE.INVALID,
            reason: 'aeropuerto_no_existe',
            message: `ICAO no tiene el aeropuerto ${!departure ? from : to}`,
        };
    }

    // 2. Validar la ruta: -1 no existe, 0 solo ida, 1 ida y vuelta
    const tripText = await request(session, '/Home/IsPassengerRoundTrip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01' },
        body: JSON.stringify({ AirportCodeDeparture: from, AirportCodeDestination: to }),
    });
    const trip = parseInt(tripText, 10);
    if (Number.isNaN(trip)) {
        throw new IcaoError(`Respuesta inesperada de IsPassengerRoundTrip: ${tripText.slice(0, 100)}`);
    }
    if (trip < 0) {
        return {
            status: ROUTE.INVALID,
            reason: 'ruta_no_existe',
            message: `ICAO no tiene vuelos entre ${from} y ${to}`,
        };
    }
    const isRoundTrip = trip > 0;
    const status = isRoundTrip ? ROUTE.VALID : ROUTE.ONE_WAY;

    try {
        const result = await computeRoute(session, from, to, departure, destination, isRoundTrip);
        return { status, result };
    } catch (e) {
        // La ruta es válida pero no se pudo obtener el valor
        throw new IcaoError(e.message, status);
    }
}

async function computeRoute(session, from, to, departure, destination, isRoundTrip) {
    // 3. Calcular emisiones (igual que el botón "Calculate")
    const compute = await request(session, '/Home/PassengerCompute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Accept': 'application/json, text/javascript, */*; q=0.01' },
        body: JSON.stringify({
            IsRoundTrip: isRoundTrip,
            CabinClass: '',
            NumberOfPassenger: 1,
            AirportCodeDeparture: from,
            Departure: departure,
            AirportCodeDestination: [to],
            Destination: [destination],
        }),
    });
    const computed = JSON.parse(compute);
    if (!computed.resultSummary) {
        throw new Error(`Respuesta inesperada de PassengerCompute: ${compute.slice(0, 200)}`);
    }

    // 4. Resultado Economy / Metric (el que se parseaba antes)
    const resultHtml = await request(session, '/Home/PassengerResult', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Accept': 'text/html, */*; q=0.01' },
        body: new URLSearchParams({ cabinClass: 'Economy', indicator: 'Metric' }).toString(),
    });

    const result = parseResult(resultHtml, isRoundTrip ? 2 : 1);
    if (!result) {
        throw new Error('No se pudieron leer los resultados (¿cambió el HTML de ICAO?)');
    }
    return result;
}

// Devuelve { status: 'valida' | 'solo_ida', result } o { status: 'invalida', reason, message }.
// Lanza IcaoError si la consulta falla (red, HTTP, cambio en la página).
async function icao(from, to) {
    return queue.runExclusive(async () => {
        const start = Date.now();
        try {
            return await runIcao(from, to);
        } catch (e) {
            throw e instanceof IcaoError ? e : new IcaoError(e.message);
        } finally {
            console.log(`${from}/${to}: tiempo de ejecución ${Date.now() - start} ms`);
        }
    });
}

module.exports = {
    icao,
    ROUTE,
    IcaoError,
}
