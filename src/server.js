// ============================================================
// server.js — Servidor Express para Smart Money Tracker en vivo
// ============================================================
// Endpoints:
//   GET  /health                    → estado del servidor + cuota restante
//   GET  /api/sports                → deportes soportados
//   GET  /api/leagues               → mapeo liga_frontend → sport_key
//   GET  /api/odds/:sportKey        → cuotas en vivo (raw) de una liga
//   GET  /api/odds/:sportKey/sm     → cuotas + análisis smart money
//   GET  /api/fixtures/:league      → próximos eventos 7 días (formato Linemate)
//   GET  /api/smart-money           → análisis agregado de TODAS las ligas
//   GET  /api/smart-money/:league   → análisis de una liga concreta
//   GET  /api/historical/:sportKey  → último snapshot histórico
//   POST /api/cache/clear           → vacía cache (admin)
//   GET  /api/quota                 → cuota restante de The Odds API
//
// Job periódico (cada SNAPSHOT_INTERVAL):
//   - Para cada liga soportada, descarga cuotas y guarda snapshot en disco
//   - Esto permite que RLM/STEAM funcionen con datos reales de movimiento

import express from 'express';
import cors from 'cors';
import { config, validateConfig } from './config.js';
import { listSports, getOdds, clearCache, cacheStats, quota, listActiveProviders } from './oddsApiClient.js';
import { LEAGUE_TO_SPORT_KEY, SUPPORTED_SPORTS, labelFor, sportKeyFor } from './leagues.js';
import { generateDemoEvents } from './demoData.js';
import { analyzeEvents } from './smartMoneyAnalyzer.js';
import { analyzeParlay, findBestParlay, generateOptimalParlay } from './parlayOptimizer.js';
import { saveSnapshot, getPreviousSnapshot, diffSnapshots, purgeOld } from './historicalStore.js';

const app = express();
const PORT = config.port;

// --- Middleware ---
const corsOptions = {
  origin: (origin, cb) => {
    if (config.corsOrigins.includes('*') || !origin) return cb(null, true);
    if (config.corsOrigins.includes(origin)) return cb(null, true);
    return cb(new Error('CORS no permitido para ' + origin));
  },
};
app.use(cors(corsOptions));
app.use(express.json());

// Logger simple
app.use((req, _res, next) => {
  if (!req.url.startsWith('/health')) {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  }
  next();
});

// --- Helpers ---
// The Odds API exige formato ISO sin milisegundos: YYYY-MM-DDTHH:MM:SSZ
function toOddsApiDate(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function fetchOddsForSport(sportKey) {
  if (config.demoMode) {
    return generateDemoEvents(sportKey, 6);
  }
  // Ventana de 7 días hacia adelante
  const now = new Date();
  const inSevenDays = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
  return getOdds(sportKey, {
    commenceTimeFrom: toOddsApiDate(now),
    commenceTimeTo: toOddsApiDate(inSevenDays),
  });
}

// --- Endpoints ---

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    demoMode: config.demoMode,
    uptime: process.uptime(),
    cache: cacheStats(),
    quota,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/sports', async (_req, res) => {
  try {
    if (config.demoMode) {
      return res.json(SUPPORTED_SPORTS.map(key => ({ key, group: key.split('_')[0], title: labelFor(key), active: true })));
    }
    const sports = await listSports();
    res.json(sports);
  } catch (err) {
    console.error('[/api/sports]', err.message);
    res.status(502).json({ error: 'No se pudo obtener lista de deportes', detail: err.message });
  }
});

app.get('/api/leagues', (_req, res) => {
  res.json({
    mapping: LEAGUE_TO_SPORT_KEY,
    bookmakers: {
      sharp: config.BOOKIES_SHARP,
      public: config.BOOKIES_PUBLIC,
      configured: config.bookmakers,
    },
    region: config.oddsApiRegion,
  });
});

app.get('/api/odds/:sportKey', async (req, res) => {
  const { sportKey } = req.params;
  try {
    const events = await fetchOddsForSport(sportKey);
    res.json({ sportKey, count: events.length, events });
  } catch (err) {
    console.error('[/api/odds]', err.message);
    res.status(502).json({ error: 'No se pudo obtener cuotas', detail: err.message });
  }
});

app.get('/api/odds/:sportKey/sm', async (req, res) => {
  const { sportKey } = req.params;
  try {
    const events = await fetchOddsForSport(sportKey);
    const rows = analyzeEvents(events);
    res.json({ sportKey, count: rows.length, rows });
  } catch (err) {
    console.error('[/api/odds/sm]', err.message);
    res.status(502).json({ error: 'No se pudo analizar smart money', detail: err.message });
  }
});

// ============================================================
// GET /api/fixtures/:league → próximos eventos (próximos 7 días)
// con cuotas reales en vivo. Formato compatible con Linemate:
//   { league, count, generatedAt, fixtures: [[home, hs, away, as, status, date], ...] }
//   - hs/as = 0 si Scheduled (no empezado), 0 si Live, o marcador si Final
//   - status: 'Scheduled' | 'Live' | 'Final'
//   - date: ISO YYYY-MM-DD
// Este endpoint lo consume Parley_Linemate para datos en vivo.
// ============================================================
app.get('/api/fixtures/:league', async (req, res) => {
  const { league } = req.params;
  const sportKey = sportKeyFor(league);
  if (!sportKey) {
    return res.status(404).json({
      error: `Liga no soportada: ${league}`,
      supported: Object.keys(LEAGUE_TO_SPORT_KEY),
    });
  }
  try {
    const events = await fetchOddsForSport(sportKey);
    const now = Date.now();
    const fixtures = events.map(ev => {
      const start = ev.commence_time ? Date.parse(ev.commence_time) : 0;
      const dateOnly = (ev.commence_time || '').slice(0, 10);
      let status = 'Scheduled';
      let hs = 0, as = 0;
      if (ev.completed === true || ev.completed === 'true') {
        status = 'Final';
        hs = ev.scores?.find(s => s.name === ev.home_team)?.score ?? 0;
        as = ev.scores?.find(s => s.name === ev.away_team)?.score ?? 0;
      } else if (start > 0 && start <= now && start > now - 4 * 3600 * 1000) {
        // Empezado hace menos de 4h → en juego
        status = 'Live';
      }
      return [ev.home_team, hs, ev.away_team, as, status, dateOnly];
    });
    res.json({
      league,
      sportKey,
      count: fixtures.length,
      generatedAt: new Date().toISOString(),
      fixtures,
    });
  } catch (err) {
    console.error('[/api/fixtures]', err.message);
    res.status(502).json({ error: 'No se pudieron obtener fixtures', detail: err.message });
  }
});

// Liga concreta (por leagueCode del frontend: LaLiga, Premier, etc.)
app.get('/api/smart-money/:league', async (req, res) => {
  const { league } = req.params;
  const sportKey = sportKeyFor(league);
  if (!sportKey) {
    return res.status(404).json({ error: `Liga no soportada: ${league}`, supported: Object.keys(LEAGUE_TO_SPORT_KEY) });
  }
  try {
    const events = await fetchOddsForSport(sportKey);
    const rows = analyzeEvents(events);

    // Comparar con snapshot histórico para detectar RLM/STEAM basados en movimiento
    const prevSnapshot = getPreviousSnapshot(sportKey);
    if (prevSnapshot) {
      const diff = diffSnapshots(prevSnapshot, { events, timestamp: new Date().toISOString() });
      // Marcar filas con movimiento detectado
      rows.forEach(r => {
        const evDiff = diff[r.eventId];
        if (!evDiff) return;
        const mktDiff = evDiff[r.market];
        if (!mktDiff) return;
        const selDiff = mktDiff[r.selection];
        if (!selDiff) return;
        // Movimiento en cualquier bookie
        const deltas = Object.values(selDiff).map(x => x.delta);
        const totalDelta = deltas.reduce((a, b) => a + b, 0);
        if (totalDelta !== 0) {
          r.lineMovement = { totalDelta, books: selDiff };
          // STEAM: la cuota baja (price < oldPrice) en varios sharps → dinero sharp cargando
          // Sharp = BOOKIES_SHARP + BOOKIES_EXCHANGE (referencias más eficientes)
          const sharpBookSet = new Set([...config.BOOKIES_SHARP, ...(config.BOOKIES_EXCHANGE || [])]);
          const sharpMoves = Object.entries(selDiff)
            .filter(([bk]) => sharpBookSet.has(bk));
          if (sharpMoves.length >= 2 && sharpMoves.every(([, m]) => m.delta < 0)) {
            r.steam = true;
          }
          // RLM: si la cuota del lado público sube (price > oldPrice) en bookies públicos
          // mientras los sharps la bajan → movimiento contrario
          const publicMoves = Object.entries(selDiff)
            .filter(([bk]) => config.BOOKIES_PUBLIC.includes(bk));
          if (sharpMoves.some(([, m]) => m.delta < 0) &&
              publicMoves.some(([, m]) => m.delta > 0) &&
              r.ticketPct > 55) {
            r.rlm = true;
          }
        }
      });
    }

    res.json({ league, sportKey, count: rows.length, rows });
  } catch (err) {
    console.error('[/api/smart-money/:league]', err.message);
    res.status(502).json({ error: 'No se pudo analizar', detail: err.message });
  }
});

// TODAS las ligas agregadas
app.get('/api/smart-money', async (_req, res) => {
  try {
    const allRows = [];
    const perLeague = {};
    for (const sportKey of SUPPORTED_SPORTS) {
      try {
        const events = await fetchOddsForSport(sportKey);
        const rows = analyzeEvents(events);
        perLeague[labelFor(sportKey)] = rows.length;
        allRows.push(...rows);
      } catch (err) {
        console.warn(`[smart-money] ${sportKey}: ${err.message}`);
        perLeague[labelFor(sportKey)] = 0;
      }
    }
    allRows.sort((a, b) => b.edgePct - a.edgePct);
    res.json({
      count: allRows.length,
      perLeague,
      rows: allRows,
      demoMode: config.demoMode,
      quota,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[/api/smart-money]', err.message);
    res.status(500).json({ error: 'Error interno', detail: err.message });
  }
});

app.get('/api/historical/:sportKey', (req, res) => {
  const prev = getPreviousSnapshot(req.params.sportKey);
  if (!prev) return res.status(404).json({ error: 'Sin snapshot histórico disponible' });
  res.json(prev);
});

// ============================================================
// Endpoints de parlay optimizer (2026-11-17)
// ============================================================

// POST /api/parlay/analyze
// Body: { picks: [{ eventId, homeTeam, awayTeam, market, selection, publicOdds, sharpPct, confidence, verdict, commenceTime, sportKey }] }
// Devuelve análisis del parlay: cuota total, EV, Kelly, correlación, recomendación
app.post('/api/parlay/analyze', (req, res) => {
  try {
    const { picks } = req.body || {};
    if (!Array.isArray(picks) || picks.length < 2) {
      return res.status(400).json({ error: 'Se requieren al menos 2 picks en el parlay' });
    }
    const analysis = analyzeParlay(picks);
    res.json({ analysis });
  } catch (err) {
    console.error('[/api/parlay/analyze]', err.message);
    res.status(500).json({ error: 'No se pudo analizar el parlay', detail: err.message });
  }
});

// GET /api/parlay/optimize?league=LaLiga&maxLegs=4&minConfidence=60&minEv=1
// Busca el mejor parlay posible entre todos los picks actuales de una liga (o todas si no se especifica)
app.get('/api/parlay/optimize', async (req, res) => {
  try {
    const { league, maxLegs = 4, minConfidence = 60, minEv = 1 } = req.query;
    // v14: defaults tightened (the caller can still override via query string)
    const opts = {
      maxLegs: parseInt(maxLegs, 10),
      minConfidence: parseInt(minConfidence, 10),
      minEv: parseFloat(minEv),
    };

    let allRows = [];
    if (league) {
      const sportKey = sportKeyFor(league);
      if (!sportKey) {
        return res.status(404).json({ error: `Liga no soportada: ${league}` });
      }
      const events = await fetchOddsForSport(sportKey);
      allRows = analyzeEvents(events);
    } else {
      // Agregar todas las ligas
      for (const sportKey of SUPPORTED_SPORTS) {
        try {
          const events = await fetchOddsForSport(sportKey);
          allRows.push(...analyzeEvents(events));
        } catch (err) {
          console.warn(`[parlay/optimize] ${sportKey}: ${err.message}`);
        }
      }
    }

    const result = findBestParlay(allRows, opts);
    res.json({
      league: league || 'ALL',
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[/api/parlay/optimize]', err.message);
    res.status(500).json({ error: 'No se pudo optimizar parlay', detail: err.message });
  }
});

// ============================================================
// BOT PARLEY ÓPTIMO — selección automática con 3 modos
// ============================================================
// GET /api/parlay/optimo?league=LaLiga&modo=balanceado&numLegs=3&minProb=50&minEv=-8
//   - modo: 'seguro' | 'balanceado' (default) | 'value'
//   - numLegs: 2..6 (default 3)
//   - minProb: % mínimo de probabilidad sharp (default 50)
//   - minEv: % mínimo de EV (default -8)
//   - minOdds: cuota mínima por leg (default 1.20)
//   - maxProb: % máximo de probabilidad (default 97)
//   - league: si se omite, agrega todas las ligas soportadas
//
// El bot recolecta todos los picks aptos, conserva el mejor por evento,
// prueba todas las combinaciones de numLegs (hasta 5000) y elige la
// óptima según el criterio del modo, ajustando la probabilidad por
// correlación ρ=0.15.
app.get('/api/parlay/optimo', async (req, res) => {
  try {
    const {
      league,
      modo = 'balanceado',
      numLegs = 3,
      minProb = 55,   // v14: subido para menos picks mediocres
      minEv = -5,     // v14: menos tolerancia a EV negativo
      minOdds = 1.30, // v14: filtra DC de cuota 1.10-1.20
      maxProb = 92,   // v14: DC con prob > 0.92 no aportan valor
    } = req.query;

    const opts = {
      modo,
      numLegs: parseInt(numLegs, 10),
      minProb: parseFloat(minProb),
      minEv: parseFloat(minEv),
      minOdds: parseFloat(minOdds),
      maxProb: parseFloat(maxProb),
    };

    let allRows = [];
    if (league) {
      const sportKey = sportKeyFor(league);
      if (!sportKey) {
        return res.status(404).json({ error: `Liga no soportada: ${league}` });
      }
      const events = await fetchOddsForSport(sportKey);
      allRows = analyzeEvents(events);
    } else {
      // Agregar todas las ligas
      for (const sportKey of SUPPORTED_SPORTS) {
        try {
          const events = await fetchOddsForSport(sportKey);
          allRows.push(...analyzeEvents(events));
        } catch (err) {
          console.warn(`[parlay/optimo] ${sportKey}: ${err.message}`);
        }
      }
    }

    const result = generateOptimalParlay(allRows, opts);
    res.json({
      league: league || 'ALL',
      ...result,
    });
  } catch (err) {
    console.error('[/api/parlay/optimo]', err.message);
    res.status(500).json({ error: 'No se pudo generar parley óptimo', detail: err.message });
  }
});

// ============================================================
// BOT PARLEY AUTOMÁTICO — los 3 modos en una sola llamada
// ============================================================
// GET /api/parlay/parleys-automaticos?numLegs=3&minProb=50&minEv=-8&league=LaLiga
// Devuelve los 3 parleys óptimos (seguro/balanceado/value) en paralelo,
// más el "top picks" del día (mejor pick por evento de todas las ligas).
// Pensado para alimentar Parley_Bot_Automatico_2026-27.html en una sola petición.
app.get('/api/parlay/parleys-automaticos', async (req, res) => {
  try {
    const {
      league,
      numLegs = 3,
      minProb = 55,   // v14: subido — menos picks mediocres
      minEv = -5,     // v14: menos EV negativo tolerado
      minOdds = 1.30, // v14: filtra DC de cuota 1.10-1.20
      maxProb = 92,   // v14: DC > 0.92 no aportan valor
    } = req.query;

    const baseOpts = {
      numLegs: parseInt(numLegs, 10),
      minProb: parseFloat(minProb),
      minEv: parseFloat(minEv),
      minOdds: parseFloat(minOdds),
      maxProb: parseFloat(maxProb),
    };

    // 1) Recolectar todos los rows (de una liga o de todas)
    let allRows = [];
    if (league) {
      const sportKey = sportKeyFor(league);
      if (!sportKey) {
        return res.status(404).json({ error: `Liga no soportada: ${league}` });
      }
      const events = await fetchOddsForSport(sportKey);
      allRows = analyzeEvents(events);
    } else {
      for (const sportKey of SUPPORTED_SPORTS) {
        try {
          const events = await fetchOddsForSport(sportKey);
          allRows.push(...analyzeEvents(events));
        } catch (err) {
          console.warn(`[parleys-automaticos] ${sportKey}: ${err.message}`);
        }
      }
    }

    // 2) Generar los 3 parleys óptimos (seguro/balanceado/value)
    const modos = ['seguro', 'balanceado', 'value'];
    const parleys = modos.map(modo => generateOptimalParlay(allRows, { ...baseOpts, modo }));

    // 3) Top picks del día: mejor pick por evento (el de mayor sharpPct),
    //    filtrando los aptos para parley. Ordenados por confianza.
    const porEvento = new Map();
    for (const r of allRows) {
      if (r.verdict === 'AVOID') continue;
      if (r.sharpPct < minProb) continue;
      if (r.evPct < minEv) continue;
      if ((r.publicOdds || 0) < minOdds) continue;
      const evKey = r.eventId || `${r.homeTeam}|${r.awayTeam}`;
      const existente = porEvento.get(evKey);
      if (!existente || r.sharpPct > existente.sharpPct) {
        porEvento.set(evKey, r);
      }
    }
    // v14: limitar dobles oportunidades en el top picks — max 1 DC en top 5,
    // max 3 en top 20. Sin este tope, las DCs (con prob 0.80-0.95 por estructura)
    // dominan el top picks y muestran solo cuotas 1.10-1.20 sin valor.
    const rankedPicks = [...porEvento.values()]
      .sort((a, b) => b.confidence - a.confidence || b.sharpPct - a.sharpPct);
    const MAX_DC_TOP_5 = 1;
    const MAX_DC_TOP_20 = 3;
    const topPicksRaw = [];
    let dcInTop5 = 0, dcInTop20 = 0;
    for (const r of rankedPicks) {
      const isDc = !!r.isDoubleChance;
      const inTop5 = topPicksRaw.length < 5;
      const inTop20 = topPicksRaw.length < 20;
      if (isDc && inTop5 && dcInTop5 >= MAX_DC_TOP_5) continue;
      if (isDc && inTop20 && dcInTop20 >= MAX_DC_TOP_20) continue;
      if (isDc && inTop5) dcInTop5++;
      if (isDc && inTop20) dcInTop20++;
      topPicksRaw.push(r);
      if (topPicksRaw.length >= 20) break;
    }
    const topPicks = topPicksRaw.map(r => ({
        homeTeam: r.homeTeam,
        awayTeam: r.awayTeam,
        liga: r.sportKey ? labelFor(r.sportKey) : (r.league || ''),
        market: r.market,
        selection: r.selection,
        prob: +r.sharpPct.toFixed(2),
        cuota: +(r.publicOdds || 0).toFixed(2),
        ev: +r.evPct.toFixed(2),
        confidence: r.confidence,
        verdict: r.verdict,
        isDoubleChance: !!r.isDoubleChance,
        etiqueta: r.isDoubleChance ? 'anclaje (doble oportunidad)'
                : (r.sharpPct >= 65 ? 'favorito claro'
                : r.sharpPct >= 50 ? 'favorito moderado'
                : 'underdog/value'),
      }));

    // 4) Resumen agregado
    const ligasActivas = [...new Set(allRows.map(r => r.sportKey).filter(Boolean))].length;
    const eventosUnicos = porEvento.size;

    res.json({
      league: league || 'ALL',
      generadoEn: new Date().toISOString(),
      totalPicksAnalizados: allRows.length,
      ligasActivas,
      eventosAptos: eventosUnicos,
      filtros: baseOpts,
      parleys,   // array de 3: [{modo:'seguro',...}, {modo:'balanceado',...}, {modo:'value',...}]
      topPicks,  // mejores picks individuales del día
    });
  } catch (err) {
    console.error('[/api/parlay/parleys-automaticos]', err.message);
    res.status(500).json({ error: 'No se pudieron generar los parleys automáticos', detail: err.message });
  }
});

// GET /api/providers → estado de todos los providers activos
app.get('/api/providers', (_req, res) => {
  res.json({
    active: listActiveProviders ? listActiveProviders() : [],
    preference: config.providerPreference,
    therundownConfigured: !!config.therundownApiKey,
  });
});

app.post('/api/cache/clear', (_req, res) => {
  clearCache();
  res.json({ ok: true, message: 'Cache vaciada' });
});

app.get('/api/quota', (_req, res) => {
  res.json({ quota, demoMode: config.demoMode });
});

// --- Job periódico de snapshot ---
async function snapshotJob() {
  console.log(`[snapshotJob] Iniciando para ${SUPPORTED_SPORTS.length} ligas...`);
  for (const sportKey of SUPPORTED_SPORTS) {
    try {
      const events = await fetchOddsForSport(sportKey);
      if (events.length) {
        saveSnapshot(sportKey, events);
        console.log(`  ${sportKey}: ${events.length} eventos → snapshot guardado`);
      }
    } catch (err) {
      console.warn(`  ${sportKey}: ERROR ${err.message}`);
    }
  }
  const purged = purgeOld(7);
  if (purged) console.log(`[snapshotJob] Purgados ${purged} directorios antiguos.`);
}

// --- Arranque ---
const errors = validateConfig();
if (errors.length) {
  console.error('❌ Errores de configuración:');
  errors.forEach(e => console.error('   - ' + e));
  console.error('\nConsulta backend/.env.example para más información.');
  if (!config.demoMode) {
    console.error('Para desarrollo sin API key, usa DEMO_MODE=true');
    process.exit(1);
  }
}

app.listen(PORT, () => {
  console.log('═'.repeat(60));
  console.log(`  Smart Money Backend escuchando en http://localhost:${PORT}`);
  console.log(`  Modo: ${config.demoMode ? 'DEMO (datos sintéticos)' : 'LIVE (The Odds API)'}`);
  console.log(`  Región: ${config.oddsApiRegion} · Cuota restante: ${quota.remaining}`);
  console.log(`  Cache TTL: ${config.cacheTtl}s · Snapshot interval: ${config.snapshotInterval}s`);
  console.log(`  Bookmakers sharp: ${config.BOOKIES_SHARP.join(', ')}`);
  console.log(`  Bookmakers público: ${config.BOOKIES_PUBLIC.join(', ')}`);
  console.log('═'.repeat(60));
  console.log('Endpoints principales:');
  console.log(`  GET  /health`);
  console.log(`  GET  /api/sports`);
  console.log(`  GET  /api/leagues`);
  console.log(`  GET  /api/smart-money               (todas las ligas)`);
  console.log(`  GET  /api/smart-money/:league        (liga concreta)`);
  console.log(`  GET  /api/odds/:sportKey             (cuotas raw)`);
  console.log(`  GET  /api/odds/:sportKey/sm          (cuotas + smart money)`);
  console.log(`  GET  /api/historical/:sportKey       (snapshot previo)`);
  console.log(`  POST /api/cache/clear                (admin)`);
  console.log(`  GET  /api/quota                      (cuota The Odds API)`);
  console.log('═'.repeat(60));

  // Disparar snapshot inicial (si no demo)
  if (!config.demoMode) {
    console.log('[startup] Disparando snapshot inicial...');
    snapshotJob().catch(err => console.error('Snapshot inicial fallido:', err.message));
    // Programar siguientes
    setInterval(() => {
      snapshotJob().catch(err => console.error('Snapshot periódico fallido:', err.message));
    }, config.snapshotInterval * 1000);
  } else {
    console.log('[startup] DEMO_MODE: no se disparan snapshots periódicos.');
    console.log('         En producción con API key real, se guardaría un snapshot');
    console.log('         cada ' + config.snapshotInterval + 's para detectar RLM/STEAM reales.');
  }
});

export { app };
