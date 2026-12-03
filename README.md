# Smart Money Backend

Backend Node.js + Express que sirve **cuotas reales en vivo** desde casas de apuestas (Pinnacle, Bet365, DraftKings, William Hill, …) vía **The Odds API**, y las agrega en indicadores Smart Money (% sharp, % ticket, edge, RLM, STEAM, veredicto) consumibles por los frontends `Parley_Tata_Iraka_2026-27.html` y `Parley_Linemate_2026-27.html`.

## 🎯 Qué hace

1. **Consulta cuotas reales** desde The Odds API (la única API legal y con plan gratuito que agrega casas de apuestas).
2. **Agrega bookmakers sharp vs público**: usa Pinnacle/Circa como referencia sharp y DraftKings/FanDuel/Bet365 como público.
3. **Calcula indicadores Smart Money** en el mismo formato que Pinnacle / Circa / Sports Insights:
   - `sharpPct` — % del dinero en cada lado desde bookies sharp
   - `ticketPct` — % de boletas (cantidad) en cada lado
   - `edgePct` — diferencia entre prob. implícita sharp y pública
   - `rlm` — Reverse Line Movement (bandera)
   - `steam` — movimiento coordinado sharp (bandera)
   - `verdict` — BUY / WATCH / HOLD / AVOID
4. **Guarda snapshots históricos** cada 10 min (configurable) para detectar RLM/STEAM basados en movimiento real de cuotas.
5. **Cache TTL** (default 60s) para no agotar la cuota gratuita de The Odds API.

## 🚀 Arranque rápido (DEMO_MODE, sin API key)

```bash
cd backend
npm install
cp .env.example .env
# Edita .env y pon DEMO_MODE=true (ya viene así)
node src/seed.js 5   # opcional: genera 5 snapshots históricos de prueba
node src/test.js     # smoke-test (29/29 debe pasar)
npm start            # arranca en http://localhost:8787
```

En DEMO_MODE el servidor devuelve datos sintéticos pero coherentes (mismas estructuras que la API real), para que puedas desarrollar el frontend sin consumir cuota.

## 🔑 Arranque con API real (LIVE)

1. **Regístrate** en https://the-odds-api.com/ (plan free: 500 req/mes).
2. Copia tu API key.
3. Edita `backend/.env`:

```env
DEMO_MODE=false
ODDS_API_KEY=tu_api_key_real
ODDS_API_REGION=eu            # us | eu | uk | au
ODDS_API_MARKETS=h2h,spreads,totals
BOOKMAKERS=pinnacle,bet365,williamhill,unibet   # opcional, vacío = todos
CACHE_TTL=60                  # segundos
SNAPSHOT_INTERVAL=600         # 10 min
```

4. Arranca: `npm start`
5. Verifica cuota restante: `curl http://localhost:8787/api/quota`

## 📡 Endpoints

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/health` | Estado del servidor + cuota restante |
| GET | `/api/sports` | Deportes soportados por The Odds API |
| GET | `/api/leagues` | Mapeo `liga_frontend → sport_key` + bookmakers sharp/público |
| GET | `/api/odds/:sportKey` | Cuotas raw de una liga |
| GET | `/api/odds/:sportKey/sm` | Cuotas + análisis smart money de una liga |
| GET | `/api/smart-money` | Análisis agregado de TODAS las ligas soportadas |
| GET | `/api/smart-money/:league` | Análisis de una liga concreta (`LaLiga`, `Premier`, `NFL`, …) |
| GET | `/api/historical/:sportKey` | Último snapshot histórico |
| GET | `/api/quota` | Cuota restante de The Odds API |
| POST | `/api/cache/clear` | Vacía la cache (admin) |

### Ejemplo de respuesta de `/api/smart-money/LaLiga`

```json
{
  "league": "LaLiga",
  "sportKey": "soccer_spain_la_liga",
  "count": 24,
  "rows": [
    {
      "eventId": "...",
      "homeTeam": "Atlético Madrid",
      "awayTeam": "Sevilla",
      "commenceTime": "2026-11-15T...",
      "market": "h2h",
      "selection": "Atlético Madrid",
      "sharpOdds": 1.57,
      "publicOdds": 2.27,
      "sharpPct": 65,
      "ticketPct": 17,
      "edgePct": 18.4,
      "rlm": false,
      "steam": false,
      "verdict": "WATCH",
      "sharpSources": ["pinnacle"],
      "publicSources": ["pinnacle","bet365","williamhill","unibet","betclic","betway"]
    }
  ]
}
```

## 🗺️ Mapeo de ligas

| Frontend | The Odds API sport_key |
|---|---|
| `LaLiga` | `soccer_spain_la_liga` |
| `Premier` | `soccer_epl` |
| `SerieA` | `soccer_italy_serie_a` |
| `Bundesliga` | `soccer_germany_bundesliga` |
| `Ligue1` | `soccer_france_ligue_one` |
| `NFL` | `americanfootball_nfl` |
| `NBA` | `basketball_nba` |
| `MLB` | `baseball_mlb` |
| `UCL` | `soccer_uefa_champs_league` |
| `UEL` | `soccer_uefa_europa_league` |

## 🏷️ Bookmakers por categoría

- **Sharp** (referencia de valor real): `pinnacle`, `circa`, `westgate`, `betonline`
- **Público** (masivo, carga al favorito): `draftkings`, `fanduel`, `betmgm`, `williamhill`, `bet365`

Configurables en `config.js` (`BOOKIES_SHARP`, `BOOKIES_PUBLIC`).

## 📁 Estructura

```
backend/
├── package.json
├── .env.example
├── .env                     # (no commitear)
├── README.md
├── data/
│   └── historical/          # snapshots JSON (se autogenere cada SNAPSHOT_INTERVAL)
│       └── {sportKey}/{YYYY-MM-DD}/{HH-mm}.json
└── src/
    ├── server.js            # Express + endpoints + job de snapshot
    ├── config.js            # variables de entorno
    ├── leagues.js           # mapeo liga → sport_key
    ├── cache.js             # TtlCache en memoria
    ├── oddsApiClient.js     # cliente The Odds API v4
    ├── demoData.js          # datos sintéticos para DEMO_MODE
    ├── smartMoneyAnalyzer.js# núcleo: sharp %, ticket %, edge, RLM, STEAM
    ├── historicalStore.js   # snapshots en disco + diff para RLM/STEAM
    ├── test.js              # smoke-test (29 checks)
    └── seed.js              # genera N snapshots históricos en DEMO
```

## 🌐 Conectar el frontend

En los HTML (`Parley_Tata_Iraka_2026-27.html` y `Parley_Linemate_2026-27.html`) ya está integrado el toggle "📈 Live / 🧮 Modelo" en la sección Smart Money. Al activar "Live", el frontend consulta `GET http://localhost:8787/api/smart-money/:league` en vez del modelo determinista local.

**Configurable** en el HTML: busca `window.SM_BACKEND_URL` y apúntalo a tu servidor:

```js
window.SM_BACKEND_URL = 'http://localhost:8787';   // desarrollo local
// window.SM_BACKEND_URL = 'https://api.midominio.com';   // producción
```

## ⚙️ Producción

Para desplegar en un VPS / contenedor:

```bash
# 1. Clona el repo en el servidor
git clone <repo> /opt/parley-backend
cd /opt/parley-backend/backend

# 2. Instala y configura
npm install --omit=dev
cp .env.example .env
# Edita .env con tu ODDS_API_KEY real y CORS_ORIGINS=https://midominio.com

# 3. Arranca con PM2 (o systemd)
npm install -g pm2
pm2 start src/server.js --name smartmoney
pm2 save && pm2 startup

# 4. Proxy inverso con nginx + HTTPS
# Servir /api/* en https://midominio.com/api/*
```

Ejemplo de configuración **nginx**:

```nginx
server {
  listen 443 ssl http2;
  server_name api.midominio.com;

  ssl_certificate     /etc/letsencrypt/live/api.midominio.com/fullchain.pem;
  ssl_certificate_key  /etc/letsencrypt/live/api.midominio.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Y en el frontend:

```js
window.SM_BACKEND_URL = 'https://api.midominio.com';
```

## 🤖 Bot Parley Óptimo

El backend incluye un **bot** que selecciona automáticamente los mejores picks y genera el parley con mayor probabilidad de ganar. Es la versión server-side del bot de los frontends (`botGenerarParleyOptimo` en Tata Iraka / Linemate).

### Endpoint

```
GET /api/parlay/optimo
```

**Query params** (todos opcionales):

| Param      | Default     | Descripción                                             |
|------------|-------------|---------------------------------------------------------|
| `modo`     | `balanceado`| `seguro` \| `balanceado` \| `value`                     |
| `numLegs`  | `3`         | Nº de legs del parlay (2-6, se clampea)                 |
| `minProb`  | `50`        | Probabilidad sharp mínima (%) por leg                   |
| `minEv`    | `-8`        | EV mínimo (%) por leg                                   |
| `minOdds`  | `1.20`      | Cuota mínima por leg (parleyabilidad)                   |
| `maxProb`  | `97`        | Probabilidad máxima (%) (cuotas < 1.03 no aportan)      |
| `league`   | (todas)     | `LaLiga`, `Premier`, `NFL`, `NBA`, `MLB`... o vacío     |

### Modos

- 🛡️ **`seguro`** → maximiza la **probabilidad de acierto** del parley (ajustada por correlación ρ=0.15). Ideal para bankrolls conservadores.
- ⚖️ **`balanceado`** (default) → maximiza la **fracción Kelly** (¼ Kelly, cap 5%). Equilibra probabilidad y valor.
- 💎 **`value`** → maximiza el **EV combinado**. Más agresivo, busca edge puro.

### Ejemplo

```bash
curl "http://localhost:8787/api/parlay/optimo?league=LaLiga&modo=balanceado&numLegs=3"
```

```bash
curl "http://localhost:8787/api/parlay/optimo?modo=seguro&numLegs=4&minProb=55&minEv=-5"
```

### Respuesta

```json
{
  "league": "LaLiga",
  "found": true,
  "modo": "balanceado",
  "modoLabel": "⚖️ Balanceado",
  "criterio": "fracción Kelly",
  "numLegs": 3,
  "confianza": "MEDIA",
  "confianzaEmoji": "🟡",
  "metricas": {
    "probAcierto": 24.08,
    "probIndependiente": 25.50,
    "cuotaCombinada": 17.28,
    "evCombinado": 316.12,
    "kellyFraccion": 0.0485,
    "kellyPct": 4.85,
    "stakeSugerido": 4.85,
    "pagoPotencial": 83.88,
    "gananciaNeta": 79.03,
    "roi": 1631.5
  },
  "rho": 0.15,
  "picks": [
    {
      "n": 1, "homeTeam": "Villarreal", "awayTeam": "FC Barcelona",
      "market": "h2h", "selection": "Villarreal",
      "prob": 65.0, "cuota": 2.5, "ev": 61.63,
      "etiqueta": "favorito claro"
    }
  ],
  "meta": {
    "candidatosAptos": 75,
    "topEvaluados": 8,
    "combinacionesProbadas": 56,
    "filtros": { "minProb": 50, "minEv": -8, "minOdds": 1.2, "maxProb": 97, "numLegs": 3 }
  },
  "timestamp": "2026-12-01T..."
}
```

### Algoritmo

1. **Recolección**: para cada evento de la liga (o todas si se omite), calcula todos los mercados y filtra por los umbrales (`minProb`, `minEv`, `minOdds`, `maxProb`).
2. **Selección por evento**: conserva solo el mejor pick de cada evento (score compuesto según el modo) — evita 2 legs del mismo partido.
3. **Top M**: ordena por score y toma los `max(numLegs+3, 8)` mejores (capado a 15).
4. **Combinatoria**: prueba todas las combinaciones de `numLegs` legs (capado a 5000) y calcula cuota combinada, probabilidad independiente, probabilidad ajustada por correlación ρ=0.15, EV y fracción Kelly.
5. **Optimización**: elige la combinación óptima según el criterio del modo.
6. **Validación**: descarta combinaciones con picks correlacionados negativamente (picks opuestos del mismo evento).

La **confianza** (ALTA/MEDIA/BAJA) combina la probabilidad de acierto con un factor de EV para que un parley con EV muy negativo no se etiquete como "ALTA".

## ⚠️ Limitaciones

- **Cuota The Odds API**: 500 req/mes en plan free. Con `CACHE_TTL=60s` y 8 ligas, consumes ~8 req/min = ~480/h = cuota agotada en ~1h de uso continuo. Para uso serio, pasa a plan de pago (~$50/mes para 5000 req/mes).
- **RLM/STEAM reales**: solo se detectan tras tener al menos 2 snapshots separados por `SNAPSHOT_INTERVAL` (default 10 min). En arranque limpio, los primeros 10 min no hay histórico.
- **Bookmakers por región**: `eu` no incluye `draftkings`/`fanduel` (son US). Si quieres sharp US (`circa`, `westgate`), usa `ODDS_API_REGION=us`.
- **DEMO_MODE**: los datos son sintéticos. Sirven para validar la integración frontend↔backend, no para tomar decisiones reales de apuesta.

## 📊 Smoke-test

```bash
node src/test.js
```

Salida esperada: 8 secciones (incluye `[8] Bot Parley Óptimo` con los 3 modos).
