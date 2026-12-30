import { normalizeSource } from './domain.js';

async function parseJsonResponse(res) {
  if (!res.ok) {
    throw new Error(`Error HTTP ${res.status} al conectar con Google Sheets.`);
  }
  const text = (await res.text()).trim();
  if (text.startsWith('<')) {
    throw new Error("Apps Script devolvió una página web. Revisa que el despliegue esté en 'Cualquier usuario'.");
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('Respuesta JSON no válida desde Apps Script.');
  }
  if (json && json.ok === false) {
    throw new Error(json.error || 'Error en el servidor.');
  }
  return json;
}

function buildUrl(baseUrl, params) {
  const url = new URL(baseUrl.trim());
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, String(v));
  }
  return url.toString();
}

async function postAction(scriptUrl, payload) {
  // text/plain avoids CORS preflight on Google Apps Script web apps in Safari iOS.
  const res = await fetch(scriptUrl.trim(), {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(res);
}

function safeParseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function fetchSync(scriptUrl, groupKey) {
  const url = buildUrl(scriptUrl, { action: 'sync', key: groupKey.trim() });
  const res = await fetch(url, { method: 'GET', redirect: 'follow' });
  const json = await parseJsonResponse(res);

  const cfg = json.config || {};
  const config = {
    startDate: String(cfg.fecha_inicio || '2027-01-01').trim(),
    endDate: String(cfg.fecha_fin || '2027-06-30').trim(),
    dailyFineEur: parseFloat(cfg.multa_diaria_eur ?? '1.0') || 1.0,
    incrementPctPerDay: parseFloat(cfg.incremento_pct_por_dia ?? '0.2') || 0.2,
    progressionMode: String(cfg.modo_progresion || 'POR_EJERCICIO').toUpperCase() === 'GLOBAL' ? 'GLOBAL' : 'POR_EJERCICIO',
    allowManualAdjustment: String(cfg.permitir_ajuste_manual ?? 'false').toLowerCase() === 'true',
    protestVotesRequired: Math.max(1, parseInt(cfg.votos_protesta_necesarios ?? '1', 10) || 1),
  };

  const users = (json.usuarios || [])
    .map((u) => ({
      userId: String(u.user_id || '').trim(),
      name: String(u.nombre || '').trim(),
      rmFlexiones: Math.max(1, parseInt(u.rm_flexiones, 10) || 1),
      rmAbdominales: Math.max(1, parseInt(u.rm_abdominales, 10) || 1),
      rmDominadas: Math.max(1, parseInt(u.rm_dominadas, 10) || 1),
      registeredDate: String(u.fecha_registro || '').trim(),
      active: u.activo !== false && String(u.activo).toLowerCase() !== 'false',
    }))
    .filter((u) => u.userId && u.active);

  const logs = (json.registros || [])
    .map((l) => ({
      uniqueKey: String(l.clave_unica || '').trim(),
      date: String(l.fecha || '').trim(),
      userId: String(l.user_id || '').trim(),
      userName: String(l.nombre || '').trim(),
      exercise: String(l.ejercicio || 'FLEXIONES').trim().toUpperCase(),
      dailyTarget: Math.max(1, parseInt(l.objetivo_dia, 10) || 1),
      totalReps: Math.max(0, parseInt(l.reps_totales, 10) || 0),
      sets: safeParseJsonArray(l.series_json),
      completed: l.completado === true || String(l.completado).toLowerCase() === 'true',
      source: normalizeSource(l.fuente),
      remotePhotoFileId: String(l.foto_file_id || '').trim() || null,
      remoteVideoFileId: String(l.video_file_id || '').trim() || null,
      updatedAtIso: String(l.actualizado_en || '').trim(),
      pendingSync: false,
    }))
    .filter((l) => l.uniqueKey && l.date);

  const excuses = (json.justificaciones || [])
    .map((e) => ({
      uniqueKey: String(e.clave_unica || '').trim(),
      date: String(e.fecha || '').trim(),
      userId: String(e.user_id || '').trim(),
      reason: String(e.motivo || '').trim(),
      approvedBy: String(e.aprobado_por || '').trim(),
      approvedDate: String(e.fecha_aprobacion || '').trim(),
    }))
    .filter((e) => e.uniqueKey && e.date);

  const protests = (json.protestas || [])
    .map((p) => ({
      protestId: String(p.protest_id || '').trim(),
      date: String(p.fecha || '').trim(),
      userId: String(p.user_id || '').trim(),
      userName: String(p.nombre || '').trim(),
      exercise: String(p.ejercicio || 'FLEXIONES').trim().toUpperCase(),
      cameraReps: Math.max(0, parseInt(p.reps_camara, 10) || 0),
      claimedReps: Math.max(1, parseInt(p.reps_reclamadas, 10) || 1),
      reason: String(p.motivo || '').trim(),
      remoteVideoFileId: String(p.video_file_id || '').trim() || null,
      status: String(p.estado || 'PENDIENTE').trim().toUpperCase(),
      votesFor: safeParseJsonArray(p.votos_favor_json),
      votesAgainst: safeParseJsonArray(p.votos_contra_json),
      createdAtIso: String(p.creado_en || '').trim(),
      resolvedAtIso: String(p.resuelto_en || '').trim(),
      pendingSync: false,
    }))
    .filter((p) => p.protestId && p.date);

  return {
    serverTime: String(json.server_time || new Date().toISOString()),
    config,
    users,
    logs,
    excuses,
    protests,
  };
}

export async function fetchPhotoBase64(scriptUrl, groupKey, fileId) {
  const url = buildUrl(scriptUrl, { action: 'photo', key: groupKey.trim(), fileId });
  const res = await fetch(url, { method: 'GET', redirect: 'follow' });
  const json = await parseJsonResponse(res);
  return { mime: json.mime || 'image/jpeg', data: json.data || '' };
}

export async function fetchVideoBase64(scriptUrl, groupKey, fileId) {
  const url = buildUrl(scriptUrl, { action: 'video', key: groupKey.trim(), fileId });
  const res = await fetch(url, { method: 'GET', redirect: 'follow' });
  const json = await parseJsonResponse(res);
  return { mime: json.mime || 'video/mp4', data: json.data || '' };
}

export async function upsertUser(scriptUrl, groupKey, user, pinAdmin = '') {
  return postAction(scriptUrl, {
    action: 'upsert_user',
    key: groupKey.trim(),
    user_id: user.userId,
    nombre: user.name,
    rm_flexiones: user.rmFlexiones,
    rm_abdominales: user.rmAbdominales,
    rm_dominadas: user.rmDominadas,
    fecha_registro: user.registeredDate,
    activo: true,
    ...(pinAdmin ? { pin_admin: pinAdmin } : {}),
  });
}

export async function upsertLog(scriptUrl, groupKey, log, photoBase64 = '', videoBase64 = '') {
  return postAction(scriptUrl, {
    action: 'upsert_log',
    key: groupKey.trim(),
    fecha: log.date,
    user_id: log.userId,
    nombre: log.userName,
    ejercicio: log.exercise,
    objetivo_dia: log.dailyTarget,
    reps_totales: log.totalReps,
    series_json: JSON.stringify(log.sets || []),
    completado: Boolean(log.completed),
    fuente: log.source === 'PROTEST_APPROVED' ? 'PROTESTA_APROBADA' : log.source,
    ...(photoBase64 ? { photo_base64: photoBase64 } : {}),
    ...(videoBase64 ? { video_base64: videoBase64 } : {}),
  });
}

export async function createProtest(scriptUrl, groupKey, protest, videoBase64 = '') {
  return postAction(scriptUrl, {
    action: 'create_protest',
    key: groupKey.trim(),
    protest_id: protest.protestId,
    fecha: protest.date,
    user_id: protest.userId,
    nombre: protest.userName,
    ejercicio: protest.exercise,
    reps_camara: protest.cameraReps,
    reps_reclamadas: protest.claimedReps,
    motivo: protest.reason,
    ...(videoBase64 ? { video_base64: videoBase64 } : {}),
  });
}

export async function voteProtest(scriptUrl, groupKey, protestId, voterId, voterName, approve) {
  return postAction(scriptUrl, {
    action: 'vote_protest',
    key: groupKey.trim(),
    protest_id: protestId,
    voter_id: voterId,
    voter_name: voterName,
    approve: Boolean(approve),
  });
}

export async function verifyAdminPin(scriptUrl, groupKey, pin) {
  const json = await postAction(scriptUrl, {
    action: 'verify_admin',
    key: groupKey.trim(),
    pin_admin: String(pin || '').trim(),
  });
  return Boolean(json.valid);
}

export async function addExcuse(scriptUrl, groupKey, pinAdmin, date, userId, reason, approvedBy) {
  return postAction(scriptUrl, {
    action: 'add_excuse',
    key: groupKey.trim(),
    pin_admin: String(pinAdmin || '').trim(),
    fecha: date,
    user_id: userId,
    motivo: reason,
    aprobado_por: approvedBy,
  });
}

export async function removeExcuse(scriptUrl, groupKey, pinAdmin, uniqueKey) {
  return postAction(scriptUrl, {
    action: 'remove_excuse',
    key: groupKey.trim(),
    pin_admin: String(pinAdmin || '').trim(),
    clave_unica: uniqueKey,
  });
}
