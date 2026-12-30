export const EXERCISES = {
  FLEXIONES: {
    code: 'FLEXIONES',
    label: 'Flexiones',
    cameraTip: 'Coloca el móvil de perfil a ras de suelo viendo hombro, codo, muñeca y cadera.',
  },
  ABDOMINALES: {
    code: 'ABDOMINALES',
    label: 'Abdominales',
    cameraTip: 'Coloca el móvil de perfil viendo hombro, cadera y rodilla.',
  },
  DOMINADAS: {
    code: 'DOMINADAS',
    label: 'Dominadas',
    cameraTip: 'Coloca el móvil de frente o 3/4 viendo la barra, muñecas, cabeza y hombros.',
  },
};

export const EXERCISE_LIST = [EXERCISES.FLEXIONES, EXERCISES.ABDOMINALES, EXERCISES.DOMINADAS];

export const DEFAULT_CONFIG = {
  startDate: '2027-01-01',
  endDate: '2027-06-30',
  dailyFineEur: 1.0,
  incrementPctPerDay: 0.2,
  progressionMode: 'POR_EJERCICIO',
  allowManualAdjustment: false,
  protestVotesRequired: 1,
};

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function todayLocalStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseDateStr(str) {
  const [y, m, d] = String(str).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function formatDateLocal(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function addDays(dateStr, delta) {
  const d = parseDateStr(dateStr);
  d.setDate(d.getDate() + delta);
  return formatDateLocal(d);
}

export function daysBetween(startStr, endStr) {
  const a = parseDateStr(startStr);
  const b = parseDateStr(endStr);
  return Math.round((b - a) / 86400000);
}

export function yearMonthOf(dateStr) {
  return String(dateStr).slice(0, 7);
}

export function nextMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  if (m === 12) return `${y + 1}-01`;
  return `${y}-${pad2(m + 1)}`;
}

export function prevMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  if (m === 1) return `${y - 1}-12`;
  return `${y}-${pad2(m - 1)}`;
}

export function daysInMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

export function monthLabelEs(ym) {
  const [y, m] = ym.split('-').map(Number);
  const name = new Intl.DateTimeFormat('es-ES', { month: 'long' }).format(new Date(y, m - 1, 1));
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${y}`;
}

export function formatLongDateEs(dateStr) {
  const d = parseDateStr(dateStr);
  const str = new Intl.DateTimeFormat('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }).format(d);
  return str.charAt(0).toUpperCase() + str.slice(1);
}

export function formatEur(amount) {
  return `${Number(amount || 0).toFixed(2).replace('.', ',')} €`;
}

export function baseRmFor(user, exerciseCode) {
  if (!user) return 1;
  if (exerciseCode === 'FLEXIONES') return Math.max(1, Number(user.rmFlexiones) || 1);
  if (exerciseCode === 'ABDOMINALES') return Math.max(1, Number(user.rmAbdominales) || 1);
  if (exerciseCode === 'DOMINADAS') return Math.max(1, Number(user.rmDominadas) || 1);
  return 1;
}

export function isChallengeDate(dateStr, config) {
  return dateStr >= config.startDate && dateStr <= config.endDate;
}

export function normalizeSource(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  if (clean === 'PROTESTA_APROBADA' || clean === 'PROTEST_APPROVED') return 'PROTEST_APPROVED';
  if (clean === 'MANUAL') return 'MANUAL';
  if (clean === 'MIXED') return 'MIXED';
  return 'CAMERA';
}

export function calculateTarget(user, exerciseCode, targetYm, allLogs, config) {
  const baseRm = baseRmFor(user, exerciseCode);
  const startYm = yearMonthOf(config.startDate);
  if (targetYm <= startYm) {
    return {
      exercise: exerciseCode,
      yearMonth: targetYm,
      targetReps: Math.max(1, Math.round(baseRm)),
      exactValue: baseRm,
      pctIncreaseFromRm: 0,
      priorMonthCompletedDays: 0,
    };
  }

  const endYm = yearMonthOf(config.endDate);
  const effectiveYm = targetYm > endYm ? endYm : targetYm;

  const datesByMonth = new Map();
  for (const log of allLogs) {
    if (log.userId !== user.userId || !log.completed) continue;
    if (!isChallengeDate(log.date, config)) continue;
    if (config.progressionMode !== 'GLOBAL' && log.exercise !== exerciseCode) continue;
    const ym = yearMonthOf(log.date);
    if (!datesByMonth.has(ym)) datesByMonth.set(ym, new Set());
    datesByMonth.get(ym).add(log.date);
  }

  let exact = baseRm;
  let cursor = startYm;
  let priorDays = 0;

  while (cursor < effectiveYm) {
    const count = datesByMonth.get(cursor)?.size || 0;
    exact *= 1 + count * (config.incrementPctPerDay / 100);
    priorDays = count;
    cursor = nextMonth(cursor);
  }

  return {
    exercise: exerciseCode,
    yearMonth: targetYm,
    targetReps: Math.max(1, Math.round(exact)),
    exactValue: exact,
    pctIncreaseFromRm: ((exact / baseRm) - 1) * 100,
    priorMonthCompletedDays: priorDays,
  };
}

export function dayStatus(dateStr, todayStr, log, excuse, config) {
  if (dateStr < config.startDate) {
    if (log?.completed) return 'COMPLETED';
    if (log && log.totalReps > 0) return 'IN_PROGRESS';
    return 'PRE_CHALLENGE';
  }
  if (dateStr > config.endDate) return 'FUTURE';
  if (log?.completed) return 'COMPLETED';
  if (excuse) return 'EXCUSED';
  if (dateStr > todayStr) return 'FUTURE';
  if (dateStr === todayStr) return log && log.totalReps > 0 ? 'IN_PROGRESS' : 'FUTURE';
  return 'MISSED';
}

export function summarizeUser(user, todayStr, allLogs, allExcuses, config) {
  const logsByDate = new Map();
  for (const log of allLogs) {
    if (log.userId === user.userId) logsByDate.set(log.date, log);
  }
  const excusesByDate = new Map();
  for (const ex of allExcuses) {
    if (ex.userId === user.userId) excusesByDate.set(ex.date, ex);
  }

  let completedDays = 0;
  let missedDays = 0;
  let excusedDays = 0;

  const yesterday = addDays(todayStr, -1);
  const lastPast = yesterday < config.endDate ? yesterday : config.endDate;
  if (lastPast >= config.startDate) {
    let cursor = config.startDate;
    while (cursor <= lastPast) {
      const st = dayStatus(cursor, todayStr, logsByDate.get(cursor), excusesByDate.get(cursor), config);
      if (st === 'COMPLETED') completedDays += 1;
      else if (st === 'EXCUSED') excusedDays += 1;
      else if (st === 'MISSED') missedDays += 1;
      cursor = addDays(cursor, 1);
    }
  }

  const todayLog = logsByDate.get(todayStr) || null;
  const todaySt = dayStatus(todayStr, todayStr, todayLog, excusesByDate.get(todayStr), config);
  if (isChallengeDate(todayStr, config)) {
    if (todaySt === 'COMPLETED') completedDays += 1;
    else if (todaySt === 'EXCUSED') excusedDays += 1;
  }

  let currentStreak = 0;
  if (todayStr >= config.startDate) {
    let cursor = todayStr < config.endDate ? todayStr : config.endDate;
    if (cursor === todayStr && !logsByDate.get(cursor)?.completed) {
      cursor = addDays(cursor, -1);
    }
    while (cursor >= config.startDate) {
      const st = dayStatus(cursor, todayStr, logsByDate.get(cursor), excusesByDate.get(cursor), config);
      if (st === 'COMPLETED') {
        currentStreak += 1;
        cursor = addDays(cursor, -1);
      } else {
        break;
      }
    }
  }

  return {
    user,
    todayStatus: todaySt,
    todayLog,
    completedDays,
    missedDays,
    excusedDays,
    currentStreak,
    totalFineEur: missedDays * config.dailyFineEur,
  };
}

export function angleDeg(a, b, c) {
  const bax = a.x - b.x;
  const bay = a.y - b.y;
  const bcx = c.x - b.x;
  const bcy = c.y - b.y;
  const m1 = Math.hypot(bax, bay);
  const m2 = Math.hypot(bcx, bcy);
  if (m1 < 1e-6 || m2 < 1e-6) return 180;
  const cos = Math.max(-1, Math.min(1, (bax * bcx + bay * bcy) / (m1 * m2)));
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Direct JS port of Android RepCounterEngine.kt tuned for fast reps.
 */
export class RepCounterEngine {
  constructor(exerciseCode) {
    this.exercise = exerciseCode;
    this.minVisibility = 0.5;
    this.emaAlpha = 0.72;
    this.dwellFramesRequired = 1;
    this.minRepIntervalMs = 220;
    this.reset();
  }

  reset() {
    this.repCount = 0;
    this.phase = 'WAIT_START';
    this.smoothedMetric = null;
    this.smoothedAux = null;
    this.candidateDwell = 0;
    this.lastRepTimestampMs = -10000;
  }

  _ema(val, isPrimary) {
    const cur = isPrimary ? this.smoothedMetric : this.smoothedAux;
    const next = cur === null ? val : cur + this.emaAlpha * (val - cur);
    if (isPrimary) this.smoothedMetric = next;
    else this.smoothedAux = next;
    return next;
  }

  _avgVis(...pts) {
    return pts.reduce((sum, p) => sum + (p?.visibility ?? 1), 0) / pts.length;
  }

  _notVisible(guidance) {
    this.candidateDwell = 0;
    return {
      repCount: this.repCount,
      stageLabel: 'Encuadra cuerpo',
      primaryAngleDeg: null,
      guidance,
      isBodyVisible: false,
      capturePeakNow: false,
      justCountedRep: false,
      activeRepNumber: this.repCount + 1,
    };
  }

  process(landmarks, timestampMs) {
    if (!landmarks || landmarks.length < 29) {
      return this._notVisible(EXERCISES[this.exercise]?.cameraTip || 'Coloca el cuerpo en cuadro.');
    }
    if (this.exercise === 'FLEXIONES') return this._pushUp(landmarks, timestampMs);
    if (this.exercise === 'ABDOMINALES') return this._sitUp(landmarks, timestampMs);
    return this._pullUp(landmarks, timestampMs);
  }

  _pushUp(lm, ts) {
    const leftScore = this._avgVis(lm[11], lm[13], lm[15], lm[23]);
    const rightScore = this._avgVis(lm[12], lm[14], lm[16], lm[24]);
    const useLeft = leftScore >= rightScore;
    const shoulder = useLeft ? lm[11] : lm[12];
    const elbow = useLeft ? lm[13] : lm[14];
    const wrist = useLeft ? lm[15] : lm[16];
    const hip = useLeft ? lm[23] : lm[24];
    const knee = useLeft ? lm[25] : lm[26];
    const ankle = useLeft ? lm[27] : lm[28];

    if (Math.min(shoulder.visibility ?? 1, elbow.visibility ?? 1, wrist.visibility ?? 1) < this.minVisibility) {
      return this._notVisible('No se ven bien hombro, codo y muñeca. Aléjate un poco.');
    }

    const elbowAngle = this._ema(angleDeg(shoulder, elbow, wrist), true);
    const torsoRef = (ankle.visibility ?? 1) >= this.minVisibility ? ankle : knee;
    const torsoOk = ((hip.visibility ?? 1) >= this.minVisibility && (torsoRef.visibility ?? 1) >= this.minVisibility)
      ? angleDeg(shoulder, hip, torsoRef) >= 105
      : true;

    if (!torsoOk) {
      this.candidateDwell = 0;
      return {
        repCount: this.repCount,
        stageLabel: 'Ajusta cuerpo',
        primaryAngleDeg: elbowAngle,
        guidance: 'Mantén el cuerpo recto en plancha.',
        isBodyVisible: true,
        capturePeakNow: false,
        justCountedRep: false,
        activeRepNumber: this.repCount + 1,
      };
    }

    let capturePeak = false;
    let counted = false;
    let guidance = 'Baja el pecho hasta flexionar los codos.';

    if (this.phase === 'WAIT_START') {
      guidance = 'Colócate con los brazos estirados o empieza a bajar.';
      if (elbowAngle > 138) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'UP';
          this.candidateDwell = 0;
          guidance = 'Listo. Baja para empezar.';
        }
      } else if (elbowAngle < 105) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'DOWN';
          this.candidateDwell = 0;
          capturePeak = true;
          guidance = 'Sube extendiendo los brazos.';
        }
      } else {
        this.candidateDwell = 0;
      }
    } else if (this.phase === 'UP') {
      guidance = 'Baja controlado.';
      if (elbowAngle < 105) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'DOWN';
          this.candidateDwell = 0;
          capturePeak = true;
          guidance = 'Sube extendiendo los brazos.';
        }
      } else {
        this.candidateDwell = 0;
      }
    } else if (this.phase === 'DOWN') {
      guidance = 'Empuja hacia arriba.';
      if (elbowAngle > 138 && (ts - this.lastRepTimestampMs) >= this.minRepIntervalMs) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.repCount += 1;
          this.lastRepTimestampMs = ts;
          this.phase = 'UP';
          this.candidateDwell = 0;
          counted = true;
          guidance = 'Repetición contada.';
        }
      } else {
        this.candidateDwell = 0;
      }
    }

    const stageLabel = this.phase === 'WAIT_START' ? 'Preparado' : (this.phase === 'UP' ? 'Arriba' : 'Abajo');
    return {
      repCount: this.repCount,
      stageLabel,
      primaryAngleDeg: elbowAngle,
      guidance,
      isBodyVisible: true,
      capturePeakNow: capturePeak,
      justCountedRep: counted,
      activeRepNumber: counted ? this.repCount : this.repCount + 1,
    };
  }

  _sitUp(lm, ts) {
    const leftScore = this._avgVis(lm[11], lm[23], lm[25]);
    const rightScore = this._avgVis(lm[12], lm[24], lm[26]);
    const useLeft = leftScore >= rightScore;
    const shoulder = useLeft ? lm[11] : lm[12];
    const hip = useLeft ? lm[23] : lm[24];
    const knee = useLeft ? lm[25] : lm[26];

    if (Math.min(shoulder.visibility ?? 1, hip.visibility ?? 1, knee.visibility ?? 1) < this.minVisibility) {
      return this._notVisible('Encuadra hombro, cadera y rodilla de perfil.');
    }

    const hipAngle = this._ema(angleDeg(shoulder, hip, knee), true);
    let capturePeak = false;
    let counted = false;
    let guidance = 'Baja la espalda hasta abrir la cadera.';

    if (this.phase === 'WAIT_START') {
      guidance = 'Túmbate para iniciar el conteo.';
      if (hipAngle > 110) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'DOWN';
          this.candidateDwell = 0;
          guidance = 'Listo. Sube el tronco.';
        }
      } else if (hipAngle < 85) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'UP';
          this.candidateDwell = 0;
          capturePeak = true;
          guidance = 'Baja controlado.';
        }
      } else {
        this.candidateDwell = 0;
      }
    } else if (this.phase === 'DOWN') {
      guidance = 'Sube hacia las rodillas.';
      if (hipAngle < 85) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'UP';
          this.candidateDwell = 0;
          capturePeak = true;
          guidance = 'Baja controlado.';
        }
      } else {
        this.candidateDwell = 0;
      }
    } else if (this.phase === 'UP') {
      guidance = 'Baja la espalda.';
      if (hipAngle > 110 && (ts - this.lastRepTimestampMs) >= this.minRepIntervalMs) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.repCount += 1;
          this.lastRepTimestampMs = ts;
          this.phase = 'DOWN';
          this.candidateDwell = 0;
          counted = true;
          guidance = 'Repetición contada.';
        }
      } else {
        this.candidateDwell = 0;
      }
    }

    const stageLabel = this.phase === 'WAIT_START' ? 'Preparado' : (this.phase === 'DOWN' ? 'Abajo' : 'Arriba');
    return {
      repCount: this.repCount,
      stageLabel,
      primaryAngleDeg: hipAngle,
      guidance,
      isBodyVisible: true,
      capturePeakNow: capturePeak,
      justCountedRep: counted,
      activeRepNumber: counted ? this.repCount : this.repCount + 1,
    };
  }

  _pullUp(lm, ts) {
    const nose = lm[0];
    const lS = lm[11]; const rS = lm[12];
    const lE = lm[13]; const rE = lm[14];
    const lW = lm[15]; const rW = lm[16];

    const wristsOk = (lW.visibility ?? 1) >= this.minVisibility || (rW.visibility ?? 1) >= this.minVisibility;
    const upperOk = Math.min(lS.visibility ?? 1, lE.visibility ?? 1) >= this.minVisibility
      || Math.min(rS.visibility ?? 1, rE.visibility ?? 1) >= this.minVisibility;

    if ((nose.visibility ?? 1) < this.minVisibility || !wristsOk || !upperOk) {
      return this._notVisible('Encuadra la barra, tus muñecas, hombros y cabeza.');
    }

    const avgWristY = ((lW.visibility ?? 1) >= this.minVisibility && (rW.visibility ?? 1) >= this.minVisibility)
      ? (lW.y + rW.y) / 2
      : ((lW.visibility ?? 1) >= this.minVisibility ? lW.y : rW.y);

    const leftOk = Math.min(lS.visibility ?? 1, lE.visibility ?? 1, lW.visibility ?? 1) >= this.minVisibility;
    const rightOk = Math.min(rS.visibility ?? 1, rE.visibility ?? 1, rW.visibility ?? 1) >= this.minVisibility;
    const rawElbow = leftOk && rightOk
      ? (angleDeg(lS, lE, lW) + angleDeg(rS, rE, rW)) / 2
      : (leftOk ? angleDeg(lS, lE, lW) : angleDeg(rS, rE, rW));

    const elbowAngle = this._ema(rawElbow, true);
    const noseAboveWrist = this._ema(nose.y - avgWristY, false);

    const isHanging = elbowAngle > 135 && noseAboveWrist > 0.03;
    const isTop = noseAboveWrist <= 0.04 || elbowAngle < 85;

    let capturePeak = false;
    let counted = false;
    let guidance = 'Cuélgate con brazos estirados.';

    if (this.phase === 'WAIT_START') {
      if (isHanging) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'DOWN';
          this.candidateDwell = 0;
          guidance = 'Listo. Sube la barbilla.';
        }
      } else if (isTop) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'UP';
          this.candidateDwell = 0;
          capturePeak = true;
          guidance = 'Baja hasta estirar los brazos.';
        }
      } else {
        this.candidateDwell = 0;
      }
    } else if (this.phase === 'DOWN') {
      guidance = 'Sube hasta superar la barra.';
      if (isTop) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.phase = 'UP';
          this.candidateDwell = 0;
          capturePeak = true;
          guidance = 'Baja hasta estirar los brazos.';
        }
      } else {
        this.candidateDwell = 0;
      }
    } else if (this.phase === 'UP') {
      guidance = 'Baja controlado.';
      if (isHanging && (ts - this.lastRepTimestampMs) >= this.minRepIntervalMs) {
        if (++this.candidateDwell >= this.dwellFramesRequired) {
          this.repCount += 1;
          this.lastRepTimestampMs = ts;
          this.phase = 'DOWN';
          this.candidateDwell = 0;
          counted = true;
          guidance = 'Repetición contada.';
        }
      } else {
        this.candidateDwell = 0;
      }
    }

    const stageLabel = this.phase === 'WAIT_START' ? 'Preparado' : (this.phase === 'DOWN' ? 'Colgado' : 'Arriba');
    return {
      repCount: this.repCount,
      stageLabel,
      primaryAngleDeg: elbowAngle,
      guidance,
      isBodyVisible: true,
      capturePeakNow: capturePeak,
      justCountedRep: counted,
      activeRepNumber: counted ? this.repCount : this.repCount + 1,
    };
  }
}
