import {
  DEFAULT_CONFIG,
  EXERCISES,
  EXERCISE_LIST,
  calculateTarget,
  dayStatus,
  daysBetween,
  daysInMonth,
  formatEur,
  formatLongDateEs,
  monthLabelEs,
  nextMonth,
  parseDateStr,
  prevMonth,
  summarizeUser,
  todayLocalStr,
  yearMonthOf,
} from './domain.js';
import {
  base64ToBlob,
  blobToBase64,
  kvGet,
  kvSet,
  mediaDelete,
  mediaGet,
  mediaSet,
  prefs,
} from './storage.js';
import * as api from './api.js';
import { CameraSession } from './camera.js';

const state = {
  config: { ...DEFAULT_CONFIG },
  users: [],
  logs: [],
  excuses: [],
  protests: [],
  scriptUrl: prefs.get('scriptUrl', ''),
  groupKey: prefs.get('groupKey', 'RETO2027'),
  activeUserId: prefs.get('activeUserId', ''),
  lastSyncIso: prefs.get('lastSyncIso', ''),
  userPendingPush: prefs.get('userPendingPush', 'false') === 'true',
  adminPin: '',
  tab: 'hoy',
  selectedExercise: 'FLEXIONES',
  displayedMonth: yearMonthOf(todayLocalStr()),
  selectedDate: todayLocalStr(),
  isSyncing: false,
  onboardingStep: 1,
  thumbUrls: new Map(),
};

let activeCamera = null;
let toastTimer = null;

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function activeUser() {
  return state.users.find((u) => u.userId === state.activeUserId) || null;
}

function todayLogForUser() {
  const today = todayLocalStr();
  return state.logs.find((l) => l.userId === state.activeUserId && l.date === today) || null;
}

function statusPillHtml(status) {
  switch (status) {
    case 'COMPLETED': return '<span class="pill pill-green">Completado</span>';
    case 'IN_PROGRESS': return '<span class="pill pill-amber">En curso</span>';
    case 'MISSED': return '<span class="pill pill-red">Fallado</span>';
    case 'EXCUSED': return '<span class="pill pill-amber">Justificado</span>';
    case 'PRE_CHALLENGE': return '<span class="pill pill-neutral">Modo prueba</span>';
    default: return '<span class="pill pill-neutral">Pendiente</span>';
  }
}

async function persistState() {
  await Promise.all([
    kvSet('config', state.config),
    kvSet('users', state.users),
    kvSet('logs', state.logs),
    kvSet('excuses', state.excuses),
    kvSet('protests', state.protests),
  ]);
}

async function loadState() {
  const [cfg, users, logs, excuses, protests] = await Promise.all([
    kvGet('config', null),
    kvGet('users', []),
    kvGet('logs', []),
    kvGet('excuses', []),
    kvGet('protests', []),
  ]);
  if (cfg) state.config = { ...DEFAULT_CONFIG, ...cfg };
  state.users = Array.isArray(users) ? users : [];
  state.logs = Array.isArray(logs) ? logs : [];
  state.excuses = Array.isArray(excuses) ? excuses : [];
  state.protests = Array.isArray(protests) ? protests : [];

  // Pre-fill connection from invite query parameters (?url=...&key=...).
  const params = new URLSearchParams(window.location.search);
  const urlParam = params.get('url');
  const keyParam = params.get('key');
  if (urlParam) {
    state.scriptUrl = urlParam.trim();
    prefs.set('scriptUrl', state.scriptUrl);
  }
  if (keyParam) {
    state.groupKey = keyParam.trim();
    prefs.set('groupKey', state.groupKey);
  }
  if (urlParam || keyParam) {
    window.history.replaceState({}, '', window.location.pathname);
  }
  if (state.scriptUrl) state.onboardingStep = 2;
}

function getSummaries() {
  const today = todayLocalStr();
  return state.users
    .map((u) => summarizeUser(u, today, state.logs, state.excuses, state.config))
    .sort((a, b) => (b.completedDays - a.completedDays) || (a.totalFineEur - b.totalFineEur) || a.user.name.localeCompare(b.user.name, 'es'));
}

function pendingSyncCount() {
  return state.logs.filter((l) => l.pendingSync).length + state.protests.filter((p) => p.pendingSync).length;
}

async function applyRemotePayload(payload) {
  state.config = { ...DEFAULT_CONFIG, ...payload.config };
  if (payload.users.length) state.users = payload.users;

  const localLogs = new Map(state.logs.map((l) => [l.uniqueKey, l]));
  const mergedLogs = new Map();
  for (const l of state.logs) {
    if (l.pendingSync) mergedLogs.set(l.uniqueKey, l);
  }
  for (const r of payload.logs) {
    if (!mergedLogs.has(r.uniqueKey)) {
      const prev = localLogs.get(r.uniqueKey);
      mergedLogs.set(r.uniqueKey, { ...r, localPhotoKey: prev?.localPhotoKey, localVideoKey: prev?.localVideoKey });
    }
  }
  state.logs = Array.from(mergedLogs.values());
  state.excuses = payload.excuses;

  const localProtests = new Map(state.protests.map((p) => [p.protestId, p]));
  const mergedProtests = new Map();
  for (const p of state.protests) {
    if (p.pendingSync) mergedProtests.set(p.protestId, p);
  }
  for (const r of payload.protests) {
    if (!mergedProtests.has(r.protestId)) {
      const prev = localProtests.get(r.protestId);
      mergedProtests.set(r.protestId, { ...r, localVideoKey: prev?.localVideoKey });
    }
  }
  state.protests = Array.from(mergedProtests.values());
  state.lastSyncIso = payload.serverTime;
  prefs.set('lastSyncIso', state.lastSyncIso);
  await persistState();
}

async function syncAll({ silent = false } = {}) {
  if (state.isSyncing) return;
  const url = state.scriptUrl.trim();
  const key = state.groupKey.trim();
  if (!url) {
    if (!silent) showToast('Modo local: añade la URL de Apps Script en Ajustes.');
    return;
  }
  state.isSyncing = true;
  render();
  try {
    const user = activeUser();
    if (user && state.userPendingPush) {
      await api.upsertUser(url, key, user, state.adminPin);
      state.userPendingPush = false;
      prefs.set('userPendingPush', 'false');
    }

    let pushed = 0;
    for (const log of state.logs) {
      if (!log.pendingSync) continue;
      let photoB64 = '';
      if (log.localPhotoKey) {
        const stored = await mediaGet(log.localPhotoKey);
        if (typeof stored === 'string') photoB64 = stored.replace(/^data:image\/\w+;base64,/, '');
      }
      let videoB64 = '';
      if (log.localVideoKey) {
        const blob = await mediaGet(log.localVideoKey);
        if (blob instanceof Blob && blob.size <= 22 * 1024 * 1024) {
          videoB64 = await blobToBase64(blob);
        }
      }
      const res = await api.upsertLog(url, key, log, photoB64, videoB64);
      log.remotePhotoFileId = res.foto_file_id || log.remotePhotoFileId || null;
      log.remoteVideoFileId = res.video_file_id || log.remoteVideoFileId || null;
      log.updatedAtIso = res.actualizado_en || log.updatedAtIso;
      log.pendingSync = false;
      pushed += 1;
    }

    for (const protest of state.protests) {
      if (!protest.pendingSync) continue;
      let videoB64 = '';
      if (protest.localVideoKey) {
        const blob = await mediaGet(protest.localVideoKey);
        if (blob instanceof Blob && blob.size <= 22 * 1024 * 1024) {
          videoB64 = await blobToBase64(blob);
        }
      }
      const res = await api.createProtest(url, key, protest, videoB64);
      protest.remoteVideoFileId = res.video_file_id || protest.remoteVideoFileId || null;
      protest.createdAtIso = res.creado_en || protest.createdAtIso;
      protest.pendingSync = false;
      pushed += 1;
    }

    const payload = await api.fetchSync(url, key);
    await applyRemotePayload(payload);
    if (!silent) {
      showToast(pushed > 0 ? `Sincronizado: ${pushed} subido(s), ${payload.users.length} miembros.` : `Actualizado: ${payload.users.length} miembros.`);
    }
  } catch (err) {
    if (!silent) showToast(`Error al sincronizar: ${err.message}`);
  } finally {
    state.isSyncing = false;
    render();
  }
}

async function resolvePhotoDataUrl(log) {
  if (!log) return null;
  if (log.localPhotoKey) {
    const local = await mediaGet(log.localPhotoKey);
    if (typeof local === 'string') return local;
  }
  const fileId = log.remotePhotoFileId;
  if (!fileId) return null;
  const cached = await mediaGet(`cache_photo_${fileId}`);
  if (typeof cached === 'string') return cached;
  if (!state.scriptUrl) return null;
  try {
    const res = await api.fetchPhotoBase64(state.scriptUrl, state.groupKey, fileId);
    const dataUrl = `data:${res.mime || 'image/jpeg'};base64,${res.data}`;
    await mediaSet(`cache_photo_${fileId}`, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

async function resolveVideoUrl(localKey, remoteFileId) {
  if (localKey) {
    const blob = await mediaGet(localKey);
    if (blob instanceof Blob) return URL.createObjectURL(blob);
  }
  if (!remoteFileId) return null;
  const cached = await mediaGet(`cache_video_${remoteFileId}`);
  if (cached instanceof Blob) return URL.createObjectURL(cached);
  if (!state.scriptUrl) return null;
  try {
    const res = await api.fetchVideoBase64(state.scriptUrl, state.groupKey, remoteFileId);
    const blob = base64ToBlob(res.data, res.mime || 'video/mp4');
    await mediaSet(`cache_video_${remoteFileId}`, blob);
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

function showPhotoDialog(title, subtitle, log) {
  const dlg = document.getElementById('photo-dialog');
  dlg.innerHTML = `
    <h3>${esc(title)}</h3>
    <p class="muted-sm">${esc(subtitle)}</p>
    <div id="photo-dlg-body" style="min-height:180px;display:flex;align-items:center;justify-content:center;" class="muted">Cargando foto…</div>
    <div class="row" style="justify-content:flex-end;">
      <button type="button" class="btn btn-text" id="photo-dlg-close">Cerrar</button>
    </div>
  `;
  dlg.querySelector('#photo-dlg-close').onclick = () => dlg.close();
  dlg.showModal();
  resolvePhotoDataUrl(log).then((url) => {
    const body = dlg.querySelector('#photo-dlg-body');
    if (!body) return;
    if (url) {
      body.innerHTML = `<img class="dialog-photo" style="max-height:360px;object-fit:contain;" src="${url}" alt="Foto de prueba">`;
    } else {
      body.textContent = 'Sin foto disponible para este registro.';
    }
  });
}

function showVideoDialog(title, subtitle, localKey, remoteFileId) {
  const dlg = document.getElementById('video-dialog');
  let objectUrl = null;
  dlg.innerHTML = `
    <h3>${esc(title)}</h3>
    <p class="muted-sm">${esc(subtitle)}</p>
    <div id="video-dlg-body" style="min-height:220px;display:flex;align-items:center;justify-content:center;background:#000;border-radius:8px;margin:10px 0;color:#fff;font-size:13px;">Cargando vídeo…</div>
    <div class="row" style="justify-content:flex-end;">
      <button type="button" class="btn btn-text" id="video-dlg-close">Cerrar</button>
    </div>
  `;
  dlg.onclose = () => {
    const v = dlg.querySelector('video');
    if (v) v.pause();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
  dlg.querySelector('#video-dlg-close').onclick = () => dlg.close();
  dlg.showModal();
  resolveVideoUrl(localKey, remoteFileId).then((url) => {
    const body = dlg.querySelector('#video-dlg-body');
    if (!body) return;
    if (url) {
      objectUrl = url;
      body.innerHTML = `<video class="dialog-media" style="margin:0;" src="${url}" controls playsinline loop autoplay></video>`;
    } else {
      body.textContent = 'Sin vídeo disponible para este registro.';
    }
  });
}

async function saveCameraSet(exerciseCode, reps, proofDataUrl, clipBlob) {
  const user = activeUser();
  if (!user) return;
  const today = todayLocalStr();
  const uniqueKey = `${today}_${user.userId}`;
  const existing = state.logs.find((l) => l.uniqueKey === uniqueKey);
  if (existing && existing.exercise !== exerciseCode) {
    showToast(`Hoy ya registraste ${EXERCISES[existing.exercise]?.label}.`);
    return;
  }
  const target = calculateTarget(user, exerciseCode, yearMonthOf(today), state.logs, state.config);
  const sets = existing?.sets ? [...existing.sets] : [];
  if (reps > 0) {
    sets.push({ reps, source: 'CAMERA', timestampIso: new Date().toISOString() });
  }
  const totalReps = sets.reduce((sum, s) => sum + (Number(s.reps) || 0), 0);

  let localPhotoKey = existing?.localPhotoKey || null;
  if (proofDataUrl) {
    localPhotoKey = `photo_${today}`;
    await mediaSet(localPhotoKey, proofDataUrl);
  }
  let localVideoKey = existing?.localVideoKey || null;
  if (clipBlob && clipBlob.size > 0) {
    localVideoKey = `video_${today}`;
    await mediaSet(localVideoKey, clipBlob);
  }

  const nextLog = {
    uniqueKey,
    date: today,
    userId: user.userId,
    userName: user.name,
    exercise: exerciseCode,
    dailyTarget: target.targetReps,
    totalReps,
    sets,
    completed: totalReps >= target.targetReps,
    source: 'CAMERA',
    remotePhotoFileId: existing?.remotePhotoFileId || null,
    remoteVideoFileId: existing?.remoteVideoFileId || null,
    localPhotoKey,
    localVideoKey,
    updatedAtIso: new Date().toISOString(),
    pendingSync: true,
  };

  state.logs = [...state.logs.filter((l) => l.uniqueKey !== uniqueKey), nextLog];
  if (proofDataUrl) state.thumbUrls.set(`${uniqueKey}_${nextLog.updatedAtIso}`, proofDataUrl);
  await persistState();
  showToast(nextLog.completed ? `Objetivo diario completado (${totalReps}/${target.targetReps}).` : `Serie guardada (${totalReps}/${target.targetReps}).`);
  render();
  syncAll({ silent: true });
}

async function submitProtest(exerciseCode, cameraReps, claimedReps, reason, proofDataUrl, fullVideoBlob) {
  const user = activeUser();
  if (!user) return;
  const today = todayLocalStr();
  await saveCameraSet(exerciseCode, Math.max(0, cameraReps), proofDataUrl, null);

  const protestId = `${today}_${user.userId}_${Math.random().toString(36).slice(2, 8)}`;
  let localVideoKey = null;
  if (fullVideoBlob && fullVideoBlob.size > 0) {
    localVideoKey = `protest_video_${protestId}`;
    await mediaSet(localVideoKey, fullVideoBlob);
  }

  const protest = {
    protestId,
    date: today,
    userId: user.userId,
    userName: user.name,
    exercise: exerciseCode,
    cameraReps: Math.max(0, cameraReps),
    claimedReps: Math.max(1, claimedReps),
    reason: reason.trim() || 'Revisión de conteo automático',
    remoteVideoFileId: null,
    localVideoKey,
    status: 'PENDIENTE',
    votesFor: [],
    votesAgainst: [],
    createdAtIso: new Date().toISOString(),
    resolvedAtIso: '',
    pendingSync: true,
  };
  state.protests = [protest, ...state.protests];
  await persistState();
  showToast('Protesta enviada con el vídeo completo para revisión del grupo.');
  render();
  syncAll({ silent: true });
}

async function voteOnProtest(protestId, approve) {
  const voter = activeUser();
  if (!voter) return;
  const protest = state.protests.find((p) => p.protestId === protestId);
  if (!protest || protest.userId === voter.userId) return;

  try {
    if (state.scriptUrl.trim()) {
      const res = await api.voteProtest(state.scriptUrl, state.groupKey, protestId, voter.userId, voter.name, approve);
      await syncAll({ silent: true });
      const msg = res.estado === 'APROBADA'
        ? 'Protesta aprobada y repeticiones actualizadas.'
        : res.estado === 'RECHAZADA'
          ? 'Protesta rechazada. Se mantiene el conteo de cámara.'
          : 'Voto registrado.';
      showToast(msg);
    } else {
      const vote = { user_id: voter.userId, nombre: voter.name, ts: new Date().toISOString() };
      if (approve) protest.votesFor.push(vote);
      else protest.votesAgainst.push(vote);
      if (protest.votesFor.length >= state.config.protestVotesRequired) {
        protest.status = 'APROBADA';
        protest.resolvedAtIso = new Date().toISOString();
      } else if (protest.votesAgainst.length >= state.config.protestVotesRequired) {
        protest.status = 'RECHAZADA';
        protest.resolvedAtIso = new Date().toISOString();
      }
      await persistState();
      render();
      showToast('Voto guardado localmente.');
    }
  } catch (err) {
    showToast(`Error al votar: ${err.message}`);
  }
}

async function openCamera(exerciseCode) {
  const camView = document.getElementById('camera-view');
  const videoEl = document.getElementById('camera-video');
  const canvasEl = document.getElementById('camera-canvas');
  const repsEl = document.getElementById('cam-reps');
  const stageEl = document.getElementById('cam-stage');
  const angleEl = document.getElementById('cam-angle');
  const guidanceEl = document.getElementById('cam-guidance');
  const photoEl = document.getElementById('cam-photo-status');
  const recEl = document.getElementById('cam-rec-pill');
  const switchBtn = document.getElementById('cam-switch-btn');
  const headerChip = document.getElementById('cam-header-chip');

  const user = activeUser();
  const today = todayLocalStr();
  const log = todayLogForUser();
  const target = log?.dailyTarget || calculateTarget(user, exerciseCode, yearMonthOf(today), state.logs, state.config).targetReps;
  const remaining = Math.max(0, target - (log?.totalReps || 0));

  headerChip.textContent = `${EXERCISES[exerciseCode].label} · Faltan ${remaining}`;
  repsEl.textContent = '0';
  stageEl.textContent = 'Cargando…';
  angleEl.textContent = 'Ángulo: --';
  guidanceEl.textContent = 'Cargando modelo de postura…';
  photoEl.textContent = 'Foto automática en rep 5';
  recEl.classList.add('hidden');
  switchBtn.disabled = false;
  camView.classList.remove('hidden');

  activeCamera = new CameraSession({
    videoEl,
    canvasEl,
    exerciseCode,
    onUpdate: (ev) => {
      if (ev.type === 'timer') {
        const mm = String(Math.floor(ev.elapsedSec / 60)).padStart(2, '0');
        const ss = String(ev.elapsedSec % 60).padStart(2, '0');
        recEl.textContent = `REC ${mm}:${ss}`;
        recEl.classList.remove('hidden');
        return;
      }
      const fb = ev.feedback;
      repsEl.textContent = String(fb.repCount);
      stageEl.textContent = fb.stageLabel;
      angleEl.textContent = fb.primaryAngleDeg !== null ? `Ángulo: ${Math.round(fb.primaryAngleDeg)}°` : 'Ángulo: --';
      guidanceEl.textContent = fb.guidance;
      if (fb.repCount >= 1) switchBtn.disabled = true;
      if (ev.isPhotoLocked) {
        photoEl.textContent = 'Foto rep #5 lista';
        photoEl.style.color = '#4ade80';
      } else if (ev.capturedPhotoRep) {
        photoEl.textContent = `Foto provisional (rep #${ev.capturedPhotoRep})`;
        photoEl.style.color = '#fbbf24';
      } else {
        photoEl.textContent = 'Foto automática en rep 5';
        photoEl.style.color = '#d4d4d8';
      }
    },
  });

  document.getElementById('cam-close-btn').onclick = () => {
    activeCamera?.abort();
    activeCamera = null;
    camView.classList.add('hidden');
  };

  switchBtn.onclick = async () => {
    try {
      await activeCamera?.toggleFacing();
    } catch (err) {
      showToast(`No se pudo cambiar de cámara: ${err.message}`);
    }
  };

  document.getElementById('cam-finish-btn').onclick = async () => {
    const session = activeCamera;
    activeCamera = null;
    if (!session) return;
    stageEl.textContent = 'Procesando…';
    const result = await session.finish();
    camView.classList.add('hidden');
    openSummaryDialog(exerciseCode, result);
  };

  try {
    await activeCamera.start();
    stageEl.textContent = 'Preparado';
    guidanceEl.textContent = EXERCISES[exerciseCode].cameraTip;
  } catch (err) {
    activeCamera?.abort();
    activeCamera = null;
    camView.classList.add('hidden');
    showToast(`Error abriendo cámara: ${err.message}`);
  }
}

function openSummaryDialog(exerciseCode, result) {
  const dlg = document.getElementById('summary-dialog');
  let protestMode = false;

  function renderDialog() {
    const fullMb = result.fullVideoBlob ? `${(result.fullVideoBlob.size / (1024 * 1024)).toFixed(1)} MB` : '';
    const clipInfo = result.clip5sBlob
      ? 'Clip de 5 s listo.'
      : 'Sin clip corto (solo foto en este navegador).';

    dlg.innerHTML = `
      <h3>${protestMode ? 'Protestar repeticiones' : 'Resumen de la serie'}</h3>
      <p class="muted-sm">${protestMode
        ? 'Se subirá el vídeo completo para que un compañero lo revise y apruebe.'
        : 'Si aceptas, se conserva solo el clip de 5 s (desde rep #1) y se descarta el resto.'}</p>
      ${result.proofDataUrl
        ? `<img class="dialog-photo" src="${result.proofDataUrl}" alt="Foto de prueba">`
        : '<div class="dialog-photo" style="display:flex;align-items:center;justify-content:center;color:#52525b;font-size:13px;">Sin captura válida.</div>'}
      <p class="muted-sm">${protestMode
        ? (fullMb ? `Vídeo completo listo (${fullMb}).` : 'Sin vídeo grabado.')
        : esc(clipInfo)}</p>
      ${!protestMode ? `
        <div class="row-between" style="margin:12px 0;">
          <strong>Conteo automático</strong>
          <span style="font-size:24px;font-weight:700;color:var(--green);">${result.reps} reps</span>
        </div>
        <div class="stack" style="gap:8px;">
          <button type="button" id="sum-save" class="btn btn-primary" ${result.reps <= 0 ? 'disabled' : ''}>Guardar serie (${result.reps} reps)</button>
          <button type="button" id="sum-protest" class="btn btn-outline btn-full" style="color:var(--amber);">Protestar repeticiones</button>
          <button type="button" id="sum-discard" class="btn btn-text-muted">Descartar</button>
        </div>
      ` : `
        <div class="stack" style="margin-top:10px;gap:10px;">
          <p class="muted-sm">Cámara contó: ${result.reps} reps</p>
          <div class="field">
            <label for="protest-reps">Repeticiones reales</label>
            <input id="protest-reps" type="number" min="1" value="${result.reps + 1}">
          </div>
          <div class="field">
            <label for="protest-reason">Motivo (opcional)</label>
            <input id="protest-reason" type="text" placeholder="Ej: no contó las últimas 3">
          </div>
          <button type="button" id="sum-send-protest" class="btn btn-amber">Enviar protesta con vídeo completo</button>
          <button type="button" id="sum-back" class="btn btn-text-muted">Volver al resumen</button>
        </div>
      `}
    `;

    if (!protestMode) {
      dlg.querySelector('#sum-save').onclick = async () => {
        dlg.close();
        await saveCameraSet(exerciseCode, result.reps, result.proofDataUrl, result.clip5sBlob);
      };
      dlg.querySelector('#sum-protest').onclick = () => {
        protestMode = true;
        renderDialog();
      };
      dlg.querySelector('#sum-discard').onclick = () => dlg.close();
    } else {
      dlg.querySelector('#sum-send-protest').onclick = async () => {
        const claimed = parseInt(dlg.querySelector('#protest-reps').value, 10) || 0;
        const reason = dlg.querySelector('#protest-reason').value || '';
        if (claimed <= 0 || claimed === result.reps) {
          showToast('Indica un número distinto al conteo automático.');
          return;
        }
        dlg.close();
        await submitProtest(exerciseCode, result.reps, claimed, reason, result.proofDataUrl, result.fullVideoBlob);
      };
      dlg.querySelector('#sum-back').onclick = () => {
        protestMode = false;
        renderDialog();
      };
    }
  }

  renderDialog();
  if (!dlg.open) dlg.showModal();
}

function renderOnboarding() {
  const el = document.getElementById('onboarding-view');
  if (state.onboardingStep === 1) {
    el.innerHTML = `
      <div>
        <h1>Reto Diario 2027</h1>
        <p class="muted" style="margin-top:4px;">Flexiones, abdominales o dominadas cada día del 1 ene al 30 jun 2027.</p>
      </div>
      <div class="card stack">
        <h3>1. Conexión del grupo</h3>
        <p class="muted-sm">Pega la URL de Google Apps Script (/exec) o abre el enlace de invitación que te envíe el grupo.</p>
        <div class="field">
          <label for="ob-url">URL de Apps Script</label>
          <input id="ob-url" type="url" value="${esc(state.scriptUrl)}" placeholder="https://script.google.com/macros/s/.../exec">
        </div>
        <div class="field">
          <label for="ob-key">Clave del grupo</label>
          <input id="ob-key" type="text" value="${esc(state.groupKey)}">
        </div>
        <div id="ob-conn-msg" class="muted-sm"></div>
        <button type="button" id="ob-test-btn" class="btn btn-primary" ${state.isSyncing ? 'disabled' : ''}>Probar conexión y continuar</button>
        <button type="button" id="ob-local-btn" class="btn btn-outline btn-full">Continuar en modo local</button>
      </div>
      <p class="muted-sm">En iPhone: pulsa Compartir en Safari y luego <strong>Añadir a pantalla de inicio</strong> para usarla como app.</p>
    `;
    el.querySelector('#ob-test-btn').onclick = async () => {
      const url = el.querySelector('#ob-url').value.trim();
      const key = el.querySelector('#ob-key').value.trim();
      const msg = el.querySelector('#ob-conn-msg');
      if (!url) { msg.textContent = 'Introduce la URL de Apps Script.'; return; }
      msg.textContent = 'Comprobando conexión…';
      try {
        const payload = await api.fetchSync(url, key);
        state.scriptUrl = url;
        state.groupKey = key;
        prefs.set('scriptUrl', url);
        prefs.set('groupKey', key);
        await applyRemotePayload(payload);
        state.onboardingStep = 2;
        render();
      } catch (err) {
        msg.style.color = 'var(--red)';
        msg.textContent = err.message;
      }
    };
    el.querySelector('#ob-local-btn').onclick = () => {
      state.onboardingStep = 2;
      render();
    };
    return;
  }

  const existingHtml = state.users.length ? `
    <div class="card stack">
      <h3>Elegir perfil existente</h3>
      ${state.users.map((u) => `
        <button type="button" class="member-card" data-pick-user="${esc(u.userId)}">
          <div class="row-between">
            <strong>${esc(u.name)}</strong>
            <span class="muted-sm">F:${u.rmFlexiones} · A:${u.rmAbdominales} · D:${u.rmDominadas}</span>
          </div>
        </button>
      `).join('')}
    </div>
  ` : '';

  el.innerHTML = `
    <div>
      <h1>Reto Diario 2027</h1>
      <p class="muted" style="margin-top:4px;">Selecciona tu perfil o crea uno nuevo con tu RM inicial.</p>
    </div>
    ${existingHtml}
    <div class="card stack">
      <h3>2. Crear perfil y RM inicial</h3>
      <p class="muted-sm">Tu RM es el objetivo diario en enero. Cada mes sube +${state.config.incrementPctPerDay}% por día completado en cada ejercicio.</p>
      <div class="field">
        <label for="ob-name">Tu nombre</label>
        <input id="ob-name" type="text" placeholder="Ej: Lucía">
      </div>
      <div class="grid-3">
        <div class="field"><label for="ob-rm-f">Flexiones</label><input id="ob-rm-f" type="number" min="1" value="25"></div>
        <div class="field"><label for="ob-rm-a">Abdom.</label><input id="ob-rm-a" type="number" min="1" value="40"></div>
        <div class="field"><label for="ob-rm-d">Domin.</label><input id="ob-rm-d" type="number" min="1" value="8"></div>
      </div>
      <button type="button" id="ob-create-btn" class="btn btn-primary">Guardar perfil y empezar</button>
      <button type="button" id="ob-back-btn" class="btn btn-text-muted">Volver a conexión</button>
    </div>
  `;

  el.querySelectorAll('[data-pick-user]').forEach((btn) => {
    btn.onclick = () => {
      state.activeUserId = btn.dataset.pickUser;
      state.userPendingPush = false;
      prefs.set('activeUserId', state.activeUserId);
      prefs.set('userPendingPush', 'false');
      render();
      syncAll({ silent: true });
    };
  });
  el.querySelector('#ob-create-btn').onclick = async () => {
    const name = el.querySelector('#ob-name').value.trim();
    if (!name) { showToast('Introduce tu nombre.'); return; }
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 16) || 'user';
    const created = {
      userId: `${slug}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      rmFlexiones: Math.max(1, parseInt(el.querySelector('#ob-rm-f').value, 10) || 1),
      rmAbdominales: Math.max(1, parseInt(el.querySelector('#ob-rm-a').value, 10) || 1),
      rmDominadas: Math.max(1, parseInt(el.querySelector('#ob-rm-d').value, 10) || 1),
      registeredDate: todayLocalStr(),
      active: true,
    };
    state.users.push(created);
    state.activeUserId = created.userId;
    state.userPendingPush = true;
    prefs.set('activeUserId', created.userId);
    prefs.set('userPendingPush', 'true');
    await persistState();
    render();
    syncAll({ silent: true });
  };
  el.querySelector('#ob-back-btn').onclick = () => {
    state.onboardingStep = 1;
    render();
  };
}

function renderHoy() {
  const el = document.getElementById('tab-hoy');
  const user = activeUser();
  const today = todayLocalStr();
  const todayLog = todayLogForUser();
  const activeEx = todayLog ? todayLog.exercise : state.selectedExercise;
  state.selectedExercise = activeEx;
  const targetInfo = calculateTarget(user, activeEx, yearMonthOf(today), state.logs, state.config);
  const targetReps = todayLog?.dailyTarget || targetInfo.targetReps;
  const totalReps = todayLog?.totalReps || 0;
  const pct = Math.max(0, Math.min(100, (totalReps / targetReps) * 100));
  const mySummary = getSummaries().find((s) => s.user.userId === state.activeUserId);
  const pendingProtest = state.protests.find((p) => p.userId === state.activeUserId && p.date === today && p.status === 'PENDIENTE');
  const preChallenge = today < state.config.startDate;
  const dayNum = !preChallenge && today <= state.config.endDate ? daysBetween(state.config.startDate, today) + 1 : null;
  const totalDays = daysBetween(state.config.startDate, state.config.endDate) + 1;
  const pendingCount = pendingSyncCount();

  el.innerHTML = `
    <div class="page-header">
      <div>
        <h2>${esc(formatLongDateEs(today))}</h2>
        <p class="muted-sm">${preChallenge
          ? `Modo prueba · Empieza el ${state.config.startDate}`
          : dayNum
            ? `Día ${dayNum} de ${totalDays} · Racha: ${mySummary?.currentStreak || 0} días`
            : 'Reto finalizado'}</p>
      </div>
      <button type="button" id="hoy-sync-btn" class="btn btn-outline-sm" ${state.isSyncing ? 'disabled' : ''}>
        ${state.isSyncing ? '…' : (pendingCount > 0 ? `Subir (${pendingCount})` : 'Sync')}
      </button>
    </div>

    ${preChallenge ? '<div class="notice notice-amber">Antes del 1 de enero de 2027 puedes probar la cámara y calibrar tu RM en Ajustes. No se generan multas.</div>' : ''}
    ${pendingProtest ? `<div class="notice notice-amber"><strong>Protesta en revisión</strong><br>Cámara contó ${pendingProtest.cameraReps} → reclamas ${pendingProtest.claimedReps} reps. Pendiente de voto del grupo.</div>` : ''}

    <div class="card">
      <div class="row-between" style="margin-bottom:8px;">
        <h3>Ejercicio de hoy</h3>
        ${todayLog ? '<button type="button" id="hoy-reset-btn" class="btn btn-text-muted">Cambiar</button>' : ''}
      </div>
      <div class="grid-3">
        ${EXERCISE_LIST.map((ex) => {
          const selected = activeEx === ex.code;
          const locked = todayLog && todayLog.exercise !== ex.code;
          const exObj = calculateTarget(user, ex.code, yearMonthOf(today), state.logs, state.config).targetReps;
          return `
            <button type="button" class="exercise-tile ${selected ? 'selected' : ''}" data-ex="${ex.code}" ${locked ? 'disabled' : ''}>
              <span class="ex-name">${ex.label}</span>
              <span class="ex-obj">Obj: ${exObj}</span>
            </button>
          `;
        }).join('')}
      </div>
    </div>

    <div class="card">
      <div class="row-between">
        <h3>${EXERCISES[activeEx].label}</h3>
        ${statusPillHtml(mySummary?.todayStatus || (totalReps >= targetReps ? 'COMPLETED' : 'FUTURE'))}
      </div>
      <div class="big-reps">
        <strong class="${totalReps >= targetReps ? 'done' : ''}">${totalReps}</strong>
        <span>/ ${targetReps} reps</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      ${targetInfo.pctIncreaseFromRm > 0.01
        ? `<p class="muted-sm" style="margin-top:6px;">Objetivo exacto: ${targetInfo.exactValue.toFixed(2).replace('.', ',')} (+${targetInfo.pctIncreaseFromRm.toFixed(1).replace('.', ',')}% sobre RM inicial)</p>`
        : ''}
      <button type="button" id="hoy-cam-btn" class="btn btn-primary" style="margin-top:16px;">Iniciar serie con cámara</button>
    </div>

    ${todayLog ? `
      <div class="card">
        <h3>Series de hoy</h3>
        <div style="margin-top:6px;">
          ${(todayLog.sets || []).map((s, i) => `
            <div class="list-item">
              <span>Serie ${i + 1}</span>
              <span class="muted-sm">${s.reps} reps · ${esc(s.source || 'CAMERA')}</span>
            </div>
          `).join('')}
        </div>
        <div id="hoy-photo-slot"></div>
        ${(todayLog.localVideoKey || todayLog.remoteVideoFileId)
          ? '<button type="button" id="hoy-video-btn" class="btn btn-outline btn-full" style="margin-top:10px;">Ver vídeo de prueba (5 s)</button>'
          : ''}
      </div>
    ` : ''}
  `;

  el.querySelector('#hoy-sync-btn').onclick = () => syncAll({ silent: false });
  el.querySelector('#hoy-cam-btn').onclick = () => openCamera(activeEx);
  el.querySelectorAll('[data-ex]').forEach((btn) => {
    btn.onclick = () => { state.selectedExercise = btn.dataset.ex; renderHoy(); };
  });
  const resetBtn = el.querySelector('#hoy-reset-btn');
  if (resetBtn) {
    resetBtn.onclick = async () => {
      if (!confirm('Se borrarán las series, la foto y el vídeo de hoy para cambiar de ejercicio.')) return;
      state.logs = state.logs.filter((l) => l.uniqueKey !== todayLog.uniqueKey);
      await mediaDelete(`photo_${today}`);
      await mediaDelete(`video_${today}`);
      await persistState();
      render();
    };
  }
  const vidBtn = el.querySelector('#hoy-video-btn');
  if (vidBtn) {
    vidBtn.onclick = () => showVideoDialog(
      `${todayLog.userName} · ${EXERCISES[todayLog.exercise].label}`,
      `${todayLog.date} · Vídeo de prueba (5 s)`,
      todayLog.localVideoKey,
      todayLog.remoteVideoFileId
    );
  }
  if (todayLog) {
    resolvePhotoDataUrl(todayLog).then((url) => {
      const slot = el.querySelector('#hoy-photo-slot');
      if (!slot || !url) return;
      slot.innerHTML = `
        <div class="thumb-row" id="hoy-photo-open">
          <img src="${url}" alt="Foto de prueba">
          <div>
            <div style="font-size:13px;font-weight:600;">Foto de prueba guardada</div>
            <div class="muted-sm">Captura de la rep 5. Pulsa para ampliar.</div>
          </div>
        </div>
      `;
      slot.querySelector('#hoy-photo-open').onclick = () => showPhotoDialog(
        `${todayLog.userName} · ${EXERCISES[todayLog.exercise].label}`,
        `${todayLog.date} · ${todayLog.totalReps}/${todayLog.dailyTarget} reps`,
        todayLog
      );
    });
  }
}

function renderGrupo() {
  const el = document.getElementById('tab-grupo');
  const summaries = getSummaries();
  const doneToday = summaries.filter((s) => s.todayStatus === 'COMPLETED').length;
  const totalPot = summaries.reduce((s, x) => s + x.totalFineEur, 0);
  const pending = state.protests.filter((p) => p.status === 'PENDIENTE');
  const resolved = state.protests.filter((p) => p.status !== 'PENDIENTE').slice(0, 15);

  el.innerHTML = `
    <div class="page-header">
      <div>
        <h2>Grupo</h2>
        <p class="muted-sm">${doneToday} de ${summaries.length} completado hoy</p>
      </div>
      <button type="button" id="grp-sync-btn" class="btn btn-outline-sm" ${state.isSyncing ? 'disabled' : ''}>
        ${state.isSyncing ? '…' : 'Actualizar'}
      </button>
    </div>

    ${pending.length ? `
      <div class="card stack">
        <h3 style="color:var(--amber);">Protestas pendientes (${pending.length})</h3>
        ${pending.map((p) => {
          const isAuthor = p.userId === state.activeUserId;
          const voted = p.votesFor.some((v) => v.user_id === state.activeUserId)
            || p.votesAgainst.some((v) => v.user_id === state.activeUserId);
          const hasVid = Boolean(p.localVideoKey || p.remoteVideoFileId);
          return `
            <div class="protest-card">
              <div class="row-between">
                <strong>${esc(p.userName)} · ${EXERCISES[p.exercise]?.label || esc(p.exercise)}</strong>
                <span class="pill pill-amber">${p.votesFor.length}/${state.config.protestVotesRequired} votos</span>
              </div>
              <div style="font-size:13px;">${esc(p.date)} · Cámara: ${p.cameraReps} → Reclama: ${p.claimedReps} reps</div>
              ${p.reason ? `<div class="muted-sm">${esc(p.reason)}</div>` : ''}
              ${hasVid ? `<button type="button" class="btn btn-outline-sm btn-full" data-pvid="${esc(p.protestId)}">Ver vídeo completo</button>` : ''}
              ${isAuthor
                ? '<div class="muted-sm">Esperando revisión de un compañero.</div>'
                : voted
                  ? '<div class="muted-sm">Ya has votado en esta protesta.</div>'
                  : `<div class="row">
                      <button type="button" class="btn btn-primary" style="flex:1;min-height:40px;" data-approve="${esc(p.protestId)}">Aprobar</button>
                      <button type="button" class="btn btn-danger" style="flex:1;" data-reject="${esc(p.protestId)}">Rechazar</button>
                    </div>`}
            </div>
          `;
        }).join('')}
      </div>
    ` : ''}

    <div class="card row-between">
      <div>
        <p class="muted-sm">Bote acumulado</p>
        <div class="pot-amount ${totalPot > 0 ? 'owed' : ''}">${formatEur(totalPot)}</div>
      </div>
      <div style="text-align:right;">
        <p class="muted-sm">Multa por día</p>
        <strong>${formatEur(state.config.dailyFineEur)}</strong>
      </div>
    </div>

    ${summaries.length ? summaries.map((s, i) => `
      <button type="button" class="member-card ${s.user.userId === state.activeUserId ? 'self' : ''}" data-member="${esc(s.user.userId)}">
        <div class="row-between">
          <div class="row"><span class="muted">${i + 1}.</span><strong>${esc(s.user.name)}</strong></div>
          ${statusPillHtml(s.todayStatus)}
        </div>
        <div class="row-between">
          <span class="muted-sm">Hechos: ${s.completedDays} · Fallos: ${s.missedDays} · Racha: ${s.currentStreak}</span>
          <strong style="font-size:13px;color:${s.totalFineEur > 0 ? 'var(--red)' : 'var(--green)'};">${formatEur(s.totalFineEur)}</strong>
        </div>
        ${s.todayLog ? `<div class="muted-sm">Hoy: ${EXERCISES[s.todayLog.exercise].label} (${s.todayLog.totalReps}/${s.todayLog.dailyTarget})</div>` : ''}
      </button>
    `).join('') : '<div class="card muted">Aún no hay miembros sincronizados.</div>'}

    ${resolved.length ? `
      <div class="card">
        <h3 style="margin-bottom:6px;">Últimas protestas resueltas</h3>
        ${resolved.map((p) => `
          <div class="list-item">
            <div>
              <div style="font-size:13px;font-weight:500;">${esc(p.userName)} · ${esc(p.date)}</div>
              <div class="muted-sm">${EXERCISES[p.exercise]?.label || esc(p.exercise)}: ${p.cameraReps} → ${p.claimedReps} reps</div>
            </div>
            <div class="row">
              ${(p.localVideoKey || p.remoteVideoFileId) ? `<button type="button" class="btn btn-text" style="font-size:11.5px;" data-pvid="${esc(p.protestId)}">Vídeo</button>` : ''}
              <span class="pill ${p.status === 'APROBADA' ? 'pill-green' : 'pill-red'}">${p.status === 'APROBADA' ? 'Aprobada' : 'Rechazada'}</span>
            </div>
          </div>
        `).join('')}
      </div>
    ` : ''}
  `;

  el.querySelector('#grp-sync-btn').onclick = () => syncAll({ silent: false });
  el.querySelectorAll('[data-pvid]').forEach((btn) => {
    btn.onclick = () => {
      const p = state.protests.find((x) => x.protestId === btn.dataset.pvid);
      if (p) showVideoDialog(`${p.userName} · ${EXERCISES[p.exercise]?.label}`, `${p.date} · Vídeo completo (cámara ${p.cameraReps} → reclama ${p.claimedReps})`, p.localVideoKey, p.remoteVideoFileId);
    };
  });
  el.querySelectorAll('[data-approve]').forEach((btn) => {
    btn.onclick = () => voteOnProtest(btn.dataset.approve, true);
  });
  el.querySelectorAll('[data-reject]').forEach((btn) => {
    btn.onclick = () => voteOnProtest(btn.dataset.reject, false);
  });
  el.querySelectorAll('[data-member]').forEach((btn) => {
    btn.onclick = () => openMemberDialog(btn.dataset.member);
  });
}

function openMemberDialog(userId) {
  const user = state.users.find((u) => u.userId === userId);
  if (!user) return;
  const logs = state.logs.filter((l) => l.userId === userId).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14);
  const dlg = document.getElementById('member-dialog');
  dlg.innerHTML = `
    <h3>${esc(user.name)}</h3>
    <p class="muted-sm">RM inicial · Flex ${user.rmFlexiones} · Abd ${user.rmAbdominales} · Dom ${user.rmDominadas}</p>
    <div style="margin-top:10px;">
      ${logs.length ? logs.map((l) => `
        <div class="list-item">
          <div>
            <div style="font-size:13px;font-weight:500;">${esc(l.date)} · ${EXERCISES[l.exercise].label}</div>
            <div class="muted-sm">${l.totalReps}/${l.dailyTarget} reps · ${esc(l.source)}</div>
          </div>
          <div class="row">
            ${(l.localPhotoKey || l.remotePhotoFileId) ? `<button type="button" class="btn btn-text" style="font-size:12px;" data-mpic="${esc(l.uniqueKey)}">Foto</button>` : ''}
            ${(l.localVideoKey || l.remoteVideoFileId) ? `<button type="button" class="btn btn-text" style="font-size:12px;" data-mvid="${esc(l.uniqueKey)}">Vídeo</button>` : ''}
          </div>
        </div>
      `).join('') : '<p class="muted">Sin registros todavía.</p>'}
    </div>
    <div class="row" style="justify-content:flex-end;margin-top:8px;">
      <button type="button" class="btn btn-text" id="mem-close">Cerrar</button>
    </div>
  `;
  dlg.querySelector('#mem-close').onclick = () => dlg.close();
  dlg.querySelectorAll('[data-mpic]').forEach((b) => {
    b.onclick = () => {
      const l = state.logs.find((x) => x.uniqueKey === b.dataset.mpic);
      if (l) showPhotoDialog(`${l.userName} · ${EXERCISES[l.exercise].label}`, `${l.date} · ${l.totalReps}/${l.dailyTarget} reps`, l);
    };
  });
  dlg.querySelectorAll('[data-mvid]').forEach((b) => {
    b.onclick = () => {
      const l = state.logs.find((x) => x.uniqueKey === b.dataset.mvid);
      if (l) showVideoDialog(`${l.userName} · ${EXERCISES[l.exercise].label}`, `${l.date} · Vídeo de prueba`, l.localVideoKey, l.remoteVideoFileId);
    };
  });
  dlg.showModal();
}

function renderCalendario() {
  const el = document.getElementById('tab-calendario');
  const today = todayLocalStr();
  const ym = state.displayedMonth;
  const minYm = '2026-12';
  const maxYm = yearMonthOf(state.config.endDate);
  const user = activeUser();

  const myLogs = new Map(state.logs.filter((l) => l.userId === state.activeUserId).map((l) => [l.date, l]));
  const myExcuses = new Map(state.excuses.filter((e) => e.userId === state.activeUserId).map((e) => [e.date, e]));

  const firstDow = (parseDateStr(`${ym}-01`).getDay() + 6) % 7; // Mon=0
  const dim = daysInMonth(ym);
  const cells = [];
  for (let i = 0; i < firstDow; i += 1) cells.push('<div></div>');
  for (let d = 1; d <= dim; d += 1) {
    const dateStr = `${ym}-${String(d).padStart(2, '0')}`;
    const log = myLogs.get(dateStr);
    const excuse = myExcuses.get(dateStr);
    const st = dayStatus(dateStr, today, log, excuse, state.config).toLowerCase();
    const cacheKey = log ? `${log.uniqueKey}_${log.updatedAtIso}` : '';
    const thumb = cacheKey ? state.thumbUrls.get(cacheKey) : null;
    const hasVideo = log && (log.localVideoKey || log.remoteVideoFileId);
    const sel = state.selectedDate === dateStr ? 'selected' : '';
    cells.push(`
      <button type="button" class="cal-cell ${st} ${thumb ? 'has-photo' : ''} ${sel}" data-cdate="${dateStr}">
        ${thumb ? `<img src="${thumb}" alt="Foto ${dateStr}"><span class="cal-badge">${d}</span>${hasVideo ? '<span class="cal-play">▶</span>' : ''}` : d}
      </button>
    `);
  }

  const selLog = myLogs.get(state.selectedDate);
  const selEx = myExcuses.get(state.selectedDate);
  const selStatus = dayStatus(state.selectedDate, today, selLog, selEx, state.config);
  const selThumb = selLog ? state.thumbUrls.get(`${selLog.uniqueKey}_${selLog.updatedAtIso}`) : null;
  const nextYm = nextMonth(ym);

  el.innerHTML = `
    <h2>Calendario</h2>
    <div class="card">
      <div class="row-between">
        <button type="button" id="cal-prev" class="btn btn-text" ${ym <= minYm ? 'disabled' : ''}>‹</button>
        <h3>${esc(monthLabelEs(ym))}</h3>
        <button type="button" id="cal-next" class="btn btn-text" ${ym >= maxYm ? 'disabled' : ''}>›</button>
      </div>
      <div class="cal-weekdays"><span>L</span><span>M</span><span>X</span><span>J</span><span>V</span><span>S</span><span>D</span></div>
      <div class="cal-grid">${cells.join('')}</div>
      <div class="cal-legend">
        <span><i class="dot" style="background:var(--green)"></i>Hecho</span>
        <span><i class="dot" style="background:var(--red)"></i>Fallado</span>
        <span><i class="dot" style="background:var(--amber)"></i>Justificado</span>
        <span><i class="dot" style="background:var(--muted)"></i>Pendiente</span>
      </div>
    </div>

    <div class="card stack">
      <div class="row-between">
        <h3>${esc(state.selectedDate)}</h3>
        ${statusPillHtml(selStatus)}
      </div>
      ${selLog ? `
        <p>${EXERCISES[selLog.exercise].label}: ${selLog.totalReps}/${selLog.dailyTarget} reps (${esc(selLog.source)})</p>
        ${selThumb ? `<img src="${selThumb}" class="dialog-photo" style="cursor:pointer;margin:0;" id="cal-sel-photo" alt="Foto del día">` : ''}
        <div class="row">
          ${(selLog.localPhotoKey || selLog.remotePhotoFileId) ? '<button type="button" class="btn btn-text" id="cal-open-photo">Ampliar foto</button>' : ''}
          ${(selLog.localVideoKey || selLog.remoteVideoFileId) ? '<button type="button" class="btn btn-outline-sm" id="cal-open-video">Ver vídeo (5 s)</button>' : ''}
        </div>
      ` : selEx ? `
        <p>Motivo: ${esc(selEx.reason)}</p>
        <p class="muted-sm">Aprobado por: ${esc(selEx.approvedBy)}</p>
      ` : '<p class="muted">Sin registro para este día.</p>'}
    </div>

    <div class="card">
      <h3>Progresión mensual (+${state.config.incrementPctPerDay}% por día)</h3>
      <p class="muted-sm" style="margin-bottom:8px;">Modo: ${esc(state.config.progressionMode)}</p>
      ${EXERCISE_LIST.map((ex) => {
        const cur = calculateTarget(user, ex.code, ym, state.logs, state.config);
        const nxt = calculateTarget(user, ex.code, nextYm, state.logs, state.config);
        return `
          <div class="list-item">
            <strong>${ex.label}</strong>
            <span class="muted-sm">${cur.targetReps} (${cur.exactValue.toFixed(2).replace('.', ',')}) → sig. mes: ${nxt.targetReps} (${nxt.exactValue.toFixed(2).replace('.', ',')})</span>
          </div>
        `;
      }).join('')}
    </div>
  `;

  el.querySelector('#cal-prev').onclick = () => { state.displayedMonth = prevMonth(ym); renderCalendario(); };
  el.querySelector('#cal-next').onclick = () => { state.displayedMonth = nextMonth(ym); renderCalendario(); };
  el.querySelectorAll('[data-cdate]').forEach((b) => {
    b.onclick = () => { state.selectedDate = b.dataset.cdate; renderCalendario(); };
  });
  const openPhotoFn = () => selLog && showPhotoDialog(`${selLog.userName} · ${EXERCISES[selLog.exercise].label}`, `${selLog.date} · ${selLog.totalReps}/${selLog.dailyTarget} reps`, selLog);
  el.querySelector('#cal-open-photo')?.addEventListener('click', openPhotoFn);
  el.querySelector('#cal-sel-photo')?.addEventListener('click', openPhotoFn);
  el.querySelector('#cal-open-video')?.addEventListener('click', () => selLog && showVideoDialog(`${selLog.userName} · ${EXERCISES[selLog.exercise].label}`, `${selLog.date} · Vídeo de prueba (5 s)`, selLog.localVideoKey, selLog.remoteVideoFileId));

  // Lazy-load thumbnails for visible month logs.
  for (const log of myLogs.values()) {
    if (yearMonthOf(log.date) !== ym) continue;
    if (!log.localPhotoKey && !log.remotePhotoFileId) continue;
    const key = `${log.uniqueKey}_${log.updatedAtIso}`;
    if (state.thumbUrls.has(key)) continue;
    state.thumbUrls.set(key, '');
    resolvePhotoDataUrl(log).then((url) => {
      if (url) {
        state.thumbUrls.set(key, url);
        if (state.tab === 'calendario') renderCalendario();
      }
    });
  }
}

function renderAjustes() {
  const el = document.getElementById('tab-ajustes');
  const u = activeUser();
  const inviteLink = state.scriptUrl
    ? `${window.location.origin}${window.location.pathname}?url=${encodeURIComponent(state.scriptUrl)}&key=${encodeURIComponent(state.groupKey)}`
    : '';

  el.innerHTML = `
    <h2>Ajustes</h2>

    <div class="card stack">
      <h3>Mi perfil y RM inicial</h3>
      <div class="field"><label for="set-name">Nombre</label><input id="set-name" type="text" value="${esc(u?.name || '')}"></div>
      <div class="grid-3">
        <div class="field"><label for="set-rm-f">Flexiones</label><input id="set-rm-f" type="number" min="1" value="${u?.rmFlexiones || 1}"></div>
        <div class="field"><label for="set-rm-a">Abdom.</label><input id="set-rm-a" type="number" min="1" value="${u?.rmAbdominales || 1}"></div>
        <div class="field"><label for="set-rm-d">Domin.</label><input id="set-rm-d" type="number" min="1" value="${u?.rmDominadas || 1}"></div>
      </div>
      <p class="muted-sm">Una vez iniciado el reto (${esc(state.config.startDate)}), los RM iniciales solo pueden cambiarse con PIN admin o en la hoja.</p>
      <button type="button" id="set-save-user" class="btn btn-primary">Guardar perfil</button>
    </div>

    <div class="card stack">
      <h3>Sincronización Google Sheets</h3>
      <div class="field"><label for="set-url">URL de Apps Script (/exec)</label><input id="set-url" type="url" value="${esc(state.scriptUrl)}"></div>
      <div class="field"><label for="set-key">Clave del grupo</label><input id="set-key" type="text" value="${esc(state.groupKey)}"></div>
      ${state.lastSyncIso ? `<p class="muted-sm">Última sincronización: ${esc(state.lastSyncIso.slice(0, 19).replace('T', ' '))}</p>` : ''}
      <div class="row">
        <button type="button" id="set-save-conn" class="btn btn-outline" style="flex:1;">Guardar URL</button>
        <button type="button" id="set-sync-now" class="btn btn-primary" style="flex:1;" ${state.isSyncing ? 'disabled' : ''}>${state.isSyncing ? '…' : 'Sincronizar'}</button>
      </div>
      ${inviteLink ? '<button type="button" id="set-copy-invite" class="btn btn-outline btn-full">Copiar enlace de invitación (iPhone)</button>' : ''}
      <button type="button" id="set-export-json" class="btn btn-text-muted">Exportar copia JSON local</button>
    </div>

    <div class="card stack">
      <h3>Reglas activas (desde Google Sheet)</h3>
      <p class="muted-sm">Fechas: ${esc(state.config.startDate)} a ${esc(state.config.endDate)}</p>
      <p class="muted-sm">Multa diaria: ${formatEur(state.config.dailyFineEur)}</p>
      <p class="muted-sm">Subida mensual: +${state.config.incrementPctPerDay}% por día completado</p>
      <p class="muted-sm">Modo progresión: ${esc(state.config.progressionMode)}</p>
      <p class="muted-sm">Votos por protesta: ${state.config.protestVotesRequired}</p>
      <p class="muted-sm">Ajuste manual libre: ${state.config.allowManualAdjustment ? 'Activado' : 'Desactivado (solo por protesta)'}</p>
    </div>

    <div class="card stack">
      <div class="row-between">
        <h3>Administración (justificar días)</h3>
        ${state.adminPin ? '<button type="button" id="adm-lock" class="btn btn-text-muted">Bloquear</button>' : ''}
      </div>
      ${!state.adminPin ? `
        <div class="row">
          <div class="field" style="flex:1;"><input id="adm-pin" type="password" inputmode="numeric" placeholder="PIN admin"></div>
          <button type="button" id="adm-login" class="btn btn-outline">Entrar</button>
        </div>
      ` : `
        <div class="field">
          <label for="adm-user">Miembro</label>
          <select id="adm-user">${state.users.map((x) => `<option value="${esc(x.userId)}">${esc(x.name)}</option>`).join('')}</select>
        </div>
        <div class="field"><label for="adm-date">Fecha (YYYY-MM-DD)</label><input id="adm-date" type="date" value="${todayLocalStr()}"></div>
        <div class="field"><label for="adm-reason">Motivo</label><input id="adm-reason" type="text" value="Lesión / causa justificada"></div>
        <button type="button" id="adm-add-excuse" class="btn btn-primary">Justificar día (0 € multa)</button>
        ${state.excuses.slice(0, 15).map((ex) => {
          const uname = state.users.find((x) => x.userId === ex.userId)?.name || ex.userId;
          return `
            <div class="list-item">
              <div><div style="font-size:12.5px;font-weight:500;">${esc(ex.date)} · ${esc(uname)}</div><div class="muted-sm">${esc(ex.reason)}</div></div>
              <button type="button" class="btn btn-text-danger" data-delex="${esc(ex.uniqueKey)}">Quitar</button>
            </div>
          `;
        }).join('')}
      `}
    </div>
    <p class="muted-sm">Reto Diario 2027 · PWA v1.2</p>
  `;

  el.querySelector('#set-save-user').onclick = async () => {
    if (!u) return;
    u.name = el.querySelector('#set-name').value.trim() || u.name;
    u.rmFlexiones = Math.max(1, parseInt(el.querySelector('#set-rm-f').value, 10) || 1);
    u.rmAbdominales = Math.max(1, parseInt(el.querySelector('#set-rm-a').value, 10) || 1);
    u.rmDominadas = Math.max(1, parseInt(el.querySelector('#set-rm-d').value, 10) || 1);
    await persistState();
    if (state.scriptUrl) {
      try {
        await api.upsertUser(state.scriptUrl, state.groupKey, u, state.adminPin);
        state.userPendingPush = false;
      } catch {
        state.userPendingPush = true;
      }
    } else {
      state.userPendingPush = true;
    }
    prefs.set('userPendingPush', String(state.userPendingPush));
    showToast('Perfil actualizado.');
    render();
  };

  el.querySelector('#set-save-conn').onclick = () => {
    state.scriptUrl = el.querySelector('#set-url').value.trim();
    state.groupKey = el.querySelector('#set-key').value.trim();
    prefs.set('scriptUrl', state.scriptUrl);
    prefs.set('groupKey', state.groupKey);
    showToast('Configuración de conexión guardada.');
    renderAjustes();
  };
  el.querySelector('#set-sync-now').onclick = () => syncAll({ silent: false });
  el.querySelector('#set-copy-invite')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(inviteLink);
      showToast('Enlace copiado. Envíalo al grupo de iPhone.');
    } catch {
      prompt('Copia este enlace para iPhone:', inviteLink);
    }
  });
  el.querySelector('#set-export-json').onclick = () => {
    const dlg = document.getElementById('backup-dialog');
    const json = JSON.stringify({ exported_at: new Date().toISOString(), config: state.config, users: state.users, logs: state.logs, excuses: state.excuses, protests: state.protests }, null, 2);
    dlg.innerHTML = `<h3>Copia JSON local</h3><pre class="backup-pre">${esc(json)}</pre><div class="row" style="justify-content:flex-end;"><button type="button" class="btn btn-text" id="bk-close">Cerrar</button></div>`;
    dlg.querySelector('#bk-close').onclick = () => dlg.close();
    dlg.showModal();
  };

  el.querySelector('#adm-login')?.addEventListener('click', async () => {
    const pin = el.querySelector('#adm-pin').value.trim();
    if (!pin) return;
    try {
      const ok = state.scriptUrl ? await api.verifyAdminPin(state.scriptUrl, state.groupKey, pin) : pin === '2027';
      if (ok) { state.adminPin = pin; showToast('Modo administrador activado.'); renderAjustes(); }
      else showToast('PIN incorrecto.');
    } catch (err) {
      showToast(err.message);
    }
  });
  el.querySelector('#adm-lock')?.addEventListener('click', () => { state.adminPin = ''; renderAjustes(); });
  el.querySelector('#adm-add-excuse')?.addEventListener('click', async () => {
    const userId = el.querySelector('#adm-user').value;
    const date = el.querySelector('#adm-date').value;
    const reason = el.querySelector('#adm-reason').value.trim() || 'Justificado';
    try {
      if (state.scriptUrl) await api.addExcuse(state.scriptUrl, state.groupKey, state.adminPin, date, userId, reason, u?.name || 'Admin');
      state.excuses = [...state.excuses.filter((x) => x.uniqueKey !== `${date}_${userId}`), { uniqueKey: `${date}_${userId}`, date, userId, reason, approvedBy: u?.name || 'Admin', approvedDate: todayLocalStr() }];
      await persistState();
      showToast('Día justificado correctamente.');
      renderAjustes();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.querySelectorAll('[data-delex]').forEach((b) => {
    b.onclick = async () => {
      try {
        if (state.scriptUrl) await api.removeExcuse(state.scriptUrl, state.groupKey, state.adminPin, b.dataset.delex);
        state.excuses = state.excuses.filter((x) => x.uniqueKey !== b.dataset.delex);
        await persistState();
        showToast('Justificación eliminada.');
        renderAjustes();
      } catch (err) {
        showToast(err.message);
      }
    };
  });
}

function render() {
  const ob = document.getElementById('onboarding-view');
  const main = document.getElementById('main-view');
  const nav = document.getElementById('bottom-nav');

  if (!activeUser()) {
    ob.classList.remove('hidden');
    main.classList.add('hidden');
    nav.classList.add('hidden');
    renderOnboarding();
    return;
  }

  ob.classList.add('hidden');
  main.classList.remove('hidden');
  nav.classList.remove('hidden');

  for (const name of ['hoy', 'grupo', 'calendario', 'ajustes']) {
    document.getElementById(`tab-${name}`).classList.toggle('hidden', state.tab !== name);
  }
  nav.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
  });

  if (state.tab === 'hoy') renderHoy();
  else if (state.tab === 'grupo') renderGrupo();
  else if (state.tab === 'calendario') renderCalendario();
  else renderAjustes();
}

async function init() {
  await loadState();
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.onclick = () => {
      state.tab = btn.dataset.tab;
      render();
      window.scrollTo(0, 0);
    };
  });
  render();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if (state.scriptUrl && activeUser()) {
    syncAll({ silent: true });
  }
}

init();
