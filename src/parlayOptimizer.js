// ============================================================
// parlayOptimizer.js — Optimización de parlays / combinadas
// ============================================================
// Mejoras de acierto para parlays:
//
//   1. analyzeParlay(picks) → { totalOdds, impliedProb, kellyCombined,
//      correlatedRisk, recommendation }
//      Calcula la cuota combinada, probabilidad implícita y Kelly
//      conjunto. Detecta si los picks están correlacionados (riesgo
//      de "todo o nada").
//
//   2. findBestParlay(allRows, maxLegs=4, minConfidence=60)
//      Busca la mejor combinación de N picks de mayor confianza que
//      no estén correlacionados entre sí.
//
//   3. detectCorrelation(pick1, pick2)
//      Heurística: si dos picks son del mismo evento, mismo mercado
//      pero selecciones opuestas → correlación alta (no combinar).
//      Si son del mismo evento y misma selección → redundancia.
//      Si son de la misma liga/jornada → correlación media.
//
//   4. kellyCombined(picks)
//      Kelly para parlays: calcula la fracción óptima del bankroll
//      considerando la cuota combinada y la probabilidad conjunta.

// Probabilidad implícita de una cuota decimal (sin vig)
function impliedProb(decimalOdds) {
  return decimalOdds > 1 ? 1 / decimalOdds : 0;
}

// Cuota combinada de un parlay (multiplicativa)
function combinedOdds(picks) {
  return picks.reduce((acc, p) => acc * (p.publicOdds || p.odds || 1), 1);
}

// Detecta correlación entre dos picks (0 = independientes, 1 = idénticos, -1 = opuestos)
export function detectCorrelation(pick1, pick2) {
  // Mismo evento
  if (pick1.eventId === pick2.eventId) {
    if (pick1.market === pick2.market && pick1.selection === pick2.selection) {
      return 1.0; // idéntico (redundante)
    }
    if (pick1.market === pick2.market && pick1.selection !== pick2.selection) {
      // Mismo mercado, selección opuesta: Over vs Under, Home vs Away, etc.
      return -1.0; // opuestos (se anulan)
    }
    // Mismo evento, distinto mercado: ej. ML + Over del mismo partido
    return 0.5; // correlación media (el resultado del partido afecta a ambos)
  }
  // Misma liga, misma jornada (proximidad temporal y de liga)
  if (pick1.sportKey === pick2.sportKey) {
    const t1 = new Date(pick1.commenceTime || 0).getTime();
    const t2 = new Date(pick2.commenceTime || 0).getTime();
    if (Math.abs(t1 - t2) < 24 * 3600 * 1000) {
      return 0.2; // misma jornada → leve correlación
    }
  }
  return 0; // independientes
}

// Kelly para un parlay completo
export function kellyCombined(picks) {
  if (!picks.length) return 0;
  const odds = combinedOdds(picks);
  // Probabilidad conjunta: producto de p_sharp de cada pick (asumiendo independencia)
  // Si hay correlación, esto es optimista; lo penalizamos después.
  const jointProb = picks.reduce((acc, p) => acc * (p.sharpPct / 100), 1);
  if (jointProb <= 0 || odds <= 1) return 0;
  const b = odds - 1;
  const q = 1 - jointProb;
  const kellyFull = (b * jointProb - q) / b;
  // Quarter Kelly para reducir varianza en parlays
  return Math.max(0, kellyFull * 0.25);
}

// Analiza un parlay concreto
export function analyzeParlay(picks) {
  if (!picks.length) {
    return { totalOdds: 1, impliedProb: 1, kelly: 0, correlatedRisk: 0, recommendation: 'EMPTY' };
  }

  const totalOdds = combinedOdds(picks);
  const jointProb = picks.reduce((acc, p) => acc * (p.sharpPct / 100), 1);
  const kelly = kellyCombined(picks);

  // Detección de correlaciones: matriz pairwise
  let maxCorr = 0;
  let negativeCorr = 0;
  const correlations = [];
  for (let i = 0; i < picks.length; i++) {
    for (let j = i + 1; j < picks.length; j++) {
      const c = detectCorrelation(picks[i], picks[j]);
      correlations.push({ i, j, correlation: c });
      if (c > maxCorr) maxCorr = c;
      if (c < negativeCorr) negativeCorr = c;
    }
  }

  // EV del parlay
  const ev = jointProb * (totalOdds - 1) - (1 - jointProb);
  const evPct = +(ev * 100).toFixed(2);

  // Riesgo correlacionado: si hay correlación negativa (opuestos) el parlay se anula
  let correlatedRisk = 0;
  if (negativeCorr < -0.5) correlatedRisk = 100; // anulación casi segura
  else if (maxCorr > 0.7) correlatedRisk = 70; // redundancia alta
  else if (maxCorr > 0.3) correlatedRisk = 40; // correlación media

  // Penalización a la probabilidad conjunta si hay correlación media
  let adjustedJointProb = jointProb;
  if (maxCorr > 0.3 && maxCorr < 0.9) {
    // Si dos picks están correlacionados positivamente (mismo evento, mismo lado),
    // la varianza real es mayor que la independencia sugiere. Ajustamos hacia abajo.
    adjustedJointProb = jointProb * (1 - maxCorr * 0.3);
  }

  // Recomendación
  let recommendation;
  if (negativeCorr < -0.5) {
    recommendation = 'REJECT'; // picks contradictorios
  } else if (correlatedRisk > 60) {
    recommendation = 'AVOID'; // redundancia alta
  } else if (evPct >= 5 && kelly >= 0.005 && picks.length <= 4) {
    recommendation = 'STRONG_BUY';
  } else if (evPct >= 2 && kelly >= 0.002) {
    recommendation = 'BUY';
  } else if (evPct >= 0) {
    recommendation = 'HOLD';
  } else {
    recommendation = 'AVOID';
  }

  return {
    legs: picks.length,
    totalOdds: +totalOdds.toFixed(2),
    jointProb: +adjustedJointProb.toFixed(4),
    evPct,
    kelly: +kelly.toFixed(4),
    kellyPct: +(kelly * 100).toFixed(2),
    correlatedRisk,
    maxCorrelation: +maxCorr.toFixed(2),
    correlations,
    recommendation,
    picks: picks.map(p => ({
      eventId: p.eventId,
      homeTeam: p.homeTeam,
      awayTeam: p.awayTeam,
      market: p.market,
      selection: p.selection,
      odds: p.publicOdds,
      sharpPct: p.sharpPct,
      confidence: p.confidence,
      verdict: p.verdict,
    })),
  };
}

// Busca la mejor combinación de N picks para un parlay
export function findBestParlay(allRows, { maxLegs = 4, minConfidence = 60, minEv = 1 } = {}) {
  // Filtrar picks que merecen estar en un parlay
  const candidates = allRows.filter(r =>
    r.confidence >= minConfidence &&
    r.evPct >= minEv &&
    r.verdict !== 'AVOID' &&
    r.publicOdds > 1
  );

  if (candidates.length < 2) {
    return { found: false, reason: 'No hay suficientes picks con confianza mínima', candidates: candidates.length };
  }

  // Ordenar por confianza descendente
  candidates.sort((a, b) => b.confidence - a.confidence);

  // Tomar top 8 candidatos y buscar la mejor combinación de hasta maxLegs
  const top = candidates.slice(0, 8);
  const best = { parlay: null, score: -Infinity };

  // Búsqueda greedy: añadir picks mientras mejore el score
  // Score = evPct + kellyPct - correlatedRisk*0.5
  function tryCombinations(current, startIdx, legsLeft) {
    if (legsLeft === 0 || startIdx >= top.length) {
      if (current.length >= 2) {
        const analysis = analyzeParlay(current);
        const score = analysis.evPct + analysis.kellyPct - analysis.correlatedRisk * 0.5;
        if (score > best.score && analysis.recommendation !== 'REJECT') {
          best.score = score;
          best.parlay = analysis;
        }
      }
      return;
    }
    for (let i = startIdx; i < top.length; i++) {
      // Saltar picks correlacionados negativamente con los ya en current
      const conflict = current.some(p => detectCorrelation(p, top[i]) < -0.5);
      if (conflict) continue;
      current.push(top[i]);
      tryCombinations(current, i + 1, legsLeft - 1);
      current.pop();
    }
    // Probar también sin añadir más
    if (current.length >= 2) {
      tryCombinations(current, top.length, 0);
    }
  }

  tryCombinations([], 0, maxLegs);

  if (!best.parlay) {
    return { found: false, reason: 'No se encontró combinación sin conflictos', candidates: candidates.length };
  }

  return { found: true, parlay: best.parlay, candidates: candidates.length };
}

// ============================================================
// BOT PARLEY ÓPTIMO — selección automática con 3 modos
// ============================================================
// Igual que el bot del frontend (Tata Iraka / Linemate), pero en backend:
//   1. Recolecta todos los picks aptos de allRows (filtrados por umbrales)
//   2. Conserva el mejor pick por evento (evita 2 legs del mismo partido)
//   3. Top M candidatos (M = max(numLegs+3, 8), capado a 15)
//   4. Prueba todas las combinaciones de numLegs (capado a 5000) y elige
//      la óptima según el criterio del modo:
//        - 'seguro'     → maximiza prob. ajustada por correlación
//        - 'balanceado' → maximiza fracción Kelly (¼ Kelly, default)
//        - 'value'      → maximiza EV combinado
//   5. Ajusta la probabilidad conjunta por correlación ρ=0.15
//
// REGLA ANTI-DOBLES-OPORTUNIDADES (2026-12-02):
//   Las dobles oportunidades (double_chance, 1X/12/X2) tienen P=0.80-0.95
//   por definición (cubren 2 de 3 resultados). Sin limitación, dominan
//   el parley y lo llenan de cuotas ~1.10-1.20 (poco valor).
//   Solución: máximo 1 doble oportunidad por parley. Si ya hay una en la
//   combinación, las siguientes se saltan. Así el parley mantiene 1 leg
//   de "anclaje" de alta probabilidad + 2-5 legs de valor real.

const BOT_RHO = 0.15; // correlación típica entre legs de un parlay
const MAX_DOUBLE_CHANCE_PER_PARLAY = 1;

// Score compuesto para ordenar picks según el modo
function botScorePick(sharpPct, evPct, modo) {
  const p = sharpPct / 100;
  const ev = evPct / 100;
  if (modo === 'seguro') return p;                       // maximizar prob
  if (modo === 'value') return ev;                       // maximizar EV
  // balanceado: 70% prob + 30% EV normalizado
  return 0.7 * p + 0.3 * Math.max(-0.3, Math.min(0.3, ev));
}

// Evalúa una combinación: cuota, prob indep, prob ajustada, EV, Kelly
function botEvalCombination(picks) {
  if (!picks.length) return null;
  const cuota = picks.reduce((acc, p) => acc * (p.publicOdds || p.odds || 1), 1);
  const pIndep = picks.reduce((acc, p) => acc * (p.sharpPct / 100), 1);
  // Ajuste por correlación: P_adj = P_indep - rho * P_indep * (1 - P_indep)
  const pAdj = Math.max(0, pIndep - BOT_RHO * pIndep * (1 - pIndep));
  const ev = pAdj * cuota - 1;
  // Kelly fraccional (¼ Kelly, cap 5%)
  const b = cuota - 1;
  const kellyFull = b > 0 ? (pAdj * b - (1 - pAdj)) / b : -1;
  let kelly = Math.max(0, kellyFull) * 0.25;
  if (kelly > 0.05) kelly = 0.05;
  return { picks, cuota, pIndep, pAdj, ev, kelly };
}

// Generador de combinaciones (backtracking) con tope para evitar explosión
function botCombinar(arr, k, maxIter, onComb) {
  let iter = 0;
  function rec(start, cur) {
    if (cur.length === k) { onComb(cur.slice()); iter++; return iter >= maxIter; }
    for (let i = start; i < arr.length; i++) {
      cur.push(arr[i]);
      if (rec(i + 1, cur)) return true;
      cur.pop();
      if (iter >= maxIter) return true;
    }
    return false;
  }
  rec(0, []);
}

// Clasificación de confianza (combina prob de acierto Y EV)
function botConfianza(pAdj, evPct) {
  const evFactor = evPct >= -5 ? 1 : (evPct >= -15 ? 0.7 : 0.4);
  const score = pAdj * 100 * evFactor;
  if (score >= 35) return { nivel: 'ALTA', color: 'green', emoji: '🟢' };
  if (score >= 18) return { nivel: 'MEDIA', color: 'amber', emoji: '🟡' };
  return { nivel: 'BAJA', color: 'red', emoji: '🔴' };
}

// Función principal del bot
export function generateOptimalParlay(allRows, opts = {}) {
  const {
    modo = 'balanceado',           // 'seguro' | 'balanceado' | 'value'
    numLegs = 3,
    minProb = 55,                  // % mínimo (sharpPct) — subido v14: menos picks mediocres
    minEv = -5,                    // % mínimo (evPct) — subido v14: menos EV negativo
    minOdds = 1.30,                // cuota mínima por leg — subida v14: filtra DC de cuota 1.10-1.20
    maxProb = 92,                  // % máximo — bajado v14: DC con prob > 0.92 (cuota < 1.10) no aportan
  } = opts;

  // Validar modo
  const modosValidos = ['seguro', 'balanceado', 'value'];
  if (!modosValidos.includes(modo)) {
    return { found: false, reason: `Modo inválido: ${modo}. Válidos: ${modosValidos.join(', ')}` };
  }
  // Validar numLegs
  const nLegs = Math.max(2, Math.min(6, parseInt(numLegs, 10) || 3));

  // 1) Recolectar candidatos: un pick por evento, el de mayor score del modo
  const porEvento = new Map();
  for (const r of allRows) {
    if (r.verdict === 'AVOID') continue;
    if (r.sharpPct < minProb) continue;
    if (r.evPct < minEv) continue;
    if (r.publicOdds < minOdds) continue;
    if (r.sharpPct > maxProb) continue;

    const score = botScorePick(r.sharpPct, r.evPct, modo);
    const evKey = r.eventId || `${r.homeTeam}|${r.awayTeam}`;
    const existente = porEvento.get(evKey);
    if (!existente || score > existente._score) {
      porEvento.set(evKey, { ...r, _score: score });
    }
  }
  const candidatos = [...porEvento.values()].sort((a, b) => b._score - a._score);

  if (candidatos.length < 2) {
    return {
      found: false,
      reason: `No hay suficientes picks que cumplan los filtros (prob ≥ ${minProb}%, EV ≥ ${minEv}%, cuota ≥ ${minOdds}). Relaja los umbrales.`,
      candidatos: candidatos.length,
    };
  }

  // 2) Top M candidatos (M = max(nLegs+3, 8), capado a 15)
  const M = Math.min(Math.max(nLegs + 3, 8), 15, candidatos.length);
  const top = candidatos.slice(0, M);

  // 3) Generar combinaciones y evaluar
  let mejor = null;
  let totalComb = 0;
  const criterio = modo === 'seguro' ? 'pAdj' : (modo === 'value' ? 'ev' : 'kelly');
  botCombinar(top, Math.min(nLegs, top.length), 5000, (comb) => {
    totalComb++;
    const ev = botEvalCombination(comb);
    if (!ev) return;
    // Saltar combinaciones con correlación negativa (picks opuestos)
    for (let i = 0; i < comb.length; i++) {
      for (let j = i + 1; j < comb.length; j++) {
        if (detectCorrelation(comb[i], comb[j]) < -0.5) return;
      }
    }
    // Saltar combinaciones con más de MAX_DOUBLE_CHANCE_PER_PARLAY dobles
    // oportunidades. Permitimos 1 como anclaje de alta probabilidad, pero
    // no llenamos el parley de ellas (cuota ~1.10, poco valor).
    const dcCount = comb.filter(p => p.isDoubleChance).length;
    if (dcCount > MAX_DOUBLE_CHANCE_PER_PARLAY) return;
    if (!mejor || ev[criterio] > mejor[criterio]) mejor = ev;
  });

  if (!mejor || mejor.picks.length < 2) {
    return {
      found: false,
      reason: `No se pudo generar un parley con ${nLegs} legs. Prueba con menos legs o umbrales más relajados.`,
      candidatos: candidatos.length,
    };
  }

  // 4) Construir respuesta
  const pAcierto = mejor.pAdj * 100;
  const pIndep = mejor.pIndep * 100;
  const evPct = mejor.ev * 100;
  const kellyPct = mejor.kelly * 100;
  const cuota = mejor.cuota;
  const confianza = botConfianza(mejor.pAdj, evPct);

  // Stake sugerido (¼ Kelly sobre 100u hipotético)
  const stakeSug = mejor.kelly * 100;
  const pago = stakeSug * cuota;
  const gan = pago - stakeSug;

  const criterioLabel = {
    seguro: 'probabilidad de acierto',
    balanceado: 'fracción Kelly',
    value: 'EV combinado',
  }[modo];

  const picksDetalle = mejor.picks.map((p, i) => {
    const probPct = p.sharpPct;
    const evPick = p.evPct;
    let etiqueta;
    if (p.isDoubleChance) etiqueta = 'anclaje (doble oportunidad)';
    else if (probPct >= 65) etiqueta = 'favorito claro';
    else if (probPct >= 50) etiqueta = 'favorito moderado';
    else etiqueta = 'underdog/value';
    return {
      n: i + 1,
      eventId: p.eventId,
      homeTeam: p.homeTeam,
      awayTeam: p.awayTeam,
      liga: p.sportKey || p.league,
      fecha: p.commenceTime,
      market: p.market,
      selection: p.selection,
      prob: +probPct.toFixed(2),
      cuota: +(p.publicOdds || p.odds).toFixed(2),
      ev: +evPick.toFixed(2),
      isDoubleChance: !!p.isDoubleChance,
      etiqueta,
    };
  });

  return {
    found: true,
    modo,
    modoLabel: { seguro: '🛡️ Seguro', balanceado: '⚖️ Balanceado', value: '💎 Value' }[modo],
    criterio: criterioLabel,
    numLegs: mejor.picks.length,
    confianza: confianza.nivel,
    confianzaEmoji: confianza.emoji,
    metricas: {
      probAcierto: +pAcierto.toFixed(2),
      probIndependiente: +pIndep.toFixed(2),
      cuotaCombinada: +cuota.toFixed(2),
      evCombinado: +evPct.toFixed(2),
      kellyFraccion: +mejor.kelly.toFixed(4),
      kellyPct: +kellyPct.toFixed(2),
      stakeSugerido: +stakeSug.toFixed(2),
      pagoPotencial: +pago.toFixed(2),
      gananciaNeta: +gan.toFixed(2),
      roi: stakeSug > 0 ? +((gan / stakeSug) * 100).toFixed(1) : 0,
    },
    rho: BOT_RHO,
    picks: picksDetalle,
    meta: {
      candidatosAptos: candidatos.length,
      topEvaluados: M,
      combinacionesProbadas: totalComb,
      filtros: { minProb, minEv, minOdds, maxProb, numLegs: nLegs },
    },
    timestamp: new Date().toISOString(),
  };
}
