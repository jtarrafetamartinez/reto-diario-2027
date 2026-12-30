import { RepCounterEngine } from './domain.js';

const POSE_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
];
const JOINTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
const TARGET_PHOTO_REP = 5;
const MEDIAPIPE_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21';

let landmarkerInstance = null;

async function ensureLandmarker() {
  if (landmarkerInstance) return landmarkerInstance;
  const vision = await import(`${MEDIAPIPE_CDN}/vision_bundle.mjs`);
  const fileset = await vision.FilesetResolver.forVisionTasks(`${MEDIAPIPE_CDN}/wasm`);
  landmarkerInstance = await vision.PoseLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: './models/pose_landmarker_lite.task',
      delegate: 'GPU',
    },
    runningMode: 'VIDEO',
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  }).catch(() => vision.PoseLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: './models/pose_landmarker_lite.task',
      delegate: 'CPU',
    },
    runningMode: 'VIDEO',
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  }));
  return landmarkerInstance;
}

function pickVideoMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

export class CameraSession {
  constructor({ videoEl, canvasEl, exerciseCode, onUpdate }) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.exerciseCode = exerciseCode;
    this.onUpdate = onUpdate;
    this.engine = new RepCounterEngine(exerciseCode);
    this.facingMode = 'user';
    this.stream = null;
    this.clipStream = null;
    this.fullRecorder = null;
    this.clipRecorder = null;
    this.fullChunks = [];
    this.clipChunks = [];
    this.fullBlob = null;
    this.clipBlob = null;
    this.clipStarted = false;
    this.clipTimer = null;
    this.rafId = null;
    this.running = false;
    this.lastVideoTime = -1;
    this.lastTs = 0;
    this.recordingStartedAt = 0;
    this.elapsedTimer = null;
    this.audioCtx = null;
    this.wakeLock = null;
    this.proofDataUrl = null;
    this.fallbackDataUrl = null;
    this.capturedPhotoRep = null;
    this.isPhotoLocked = false;
  }

  _unlockAudio() {
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (AudioCtor) {
        this.audioCtx = new AudioCtor();
        if (this.audioCtx.state === 'suspended') this.audioCtx.resume();
      }
    } catch {
      this.audioCtx = null;
    }
  }

  _beep() {
    if (!this.audioCtx) return;
    try {
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.frequency.value = 880;
      gain.gain.value = 0.16;
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start();
      osc.stop(this.audioCtx.currentTime + 0.11);
    } catch {
      // Ignore audio errors on silent mode.
    }
  }

  async _acquireWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        this.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      this.wakeLock = null;
    }
  }

  async start() {
    this._unlockAudio();
    await this._acquireWakeLock();
    await ensureLandmarker();
    await this._openStream();
    this.running = true;
    this._loop();
  }

  async toggleFacing() {
    if (this.fullRecorder && this.fullRecorder.state === 'recording' && this.engine.repCount >= 1) {
      return;
    }
    this._stopRecordersQuietly();
    this._stopStream();
    this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
    await this._openStream();
  }

  async _openStream() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: this.facingMode },
        width: { ideal: 640 },
        height: { ideal: 480 },
      },
      audio: false,
    });
    this.videoEl.srcObject = this.stream;
    this.videoEl.style.transform = this.facingMode === 'user' ? 'scaleX(-1)' : 'none';
    await this.videoEl.play();
    this._startFullRecorder();
  }

  _startFullRecorder() {
    if (!this.stream || typeof MediaRecorder === 'undefined') return;
    this.fullChunks = [];
    this.fullBlob = null;
    const mime = pickVideoMime();
    try {
      this.fullRecorder = new MediaRecorder(this.stream, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 650000,
      });
      this.fullRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) this.fullChunks.push(ev.data);
      };
      this.recordingStartedAt = performance.now();
      this.fullRecorder.start(1000);
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = setInterval(() => {
        if (!this.running) return;
        const sec = Math.floor((performance.now() - this.recordingStartedAt) / 1000);
        this.onUpdate({ type: 'timer', elapsedSec: sec });
      }, 500);
    } catch {
      this.fullRecorder = null;
    }
  }

  _start5sClipRecorder() {
    if (this.clipStarted || !this.stream || typeof MediaRecorder === 'undefined') return;
    this.clipStarted = true;
    this.clipChunks = [];
    this.clipBlob = null;
    try {
      this.clipStream = this.stream.clone();
      const mime = pickVideoMime();
      this.clipRecorder = new MediaRecorder(this.clipStream, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 650000,
      });
      this.clipRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) this.clipChunks.push(ev.data);
      };
      this.clipRecorder.start(500);
      this.clipTimer = setTimeout(() => {
        if (this.clipRecorder && this.clipRecorder.state === 'recording') {
          try { this.clipRecorder.stop(); } catch {}
        }
      }, 5000);
    } catch {
      // Older iOS Safari versions allow only one concurrent MediaRecorder.
      if (this.clipStream) {
        this.clipStream.getTracks().forEach((t) => t.stop());
        this.clipStream = null;
      }
      this.clipRecorder = null;
    }
  }

  _captureFrameDataUrl() {
    const vw = this.videoEl.videoWidth;
    const vh = this.videoEl.videoHeight;
    if (!vw || !vh) return null;
    const maxDim = 960;
    const ratio = Math.max(vw, vh) > maxDim ? maxDim / Math.max(vw, vh) : 1;
    const w = Math.round(vw * ratio);
    const h = Math.round(vh * ratio);
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const octx = off.getContext('2d');
    if (this.facingMode === 'user') {
      octx.translate(w, 0);
      octx.scale(-1, 1);
    }
    octx.drawImage(this.videoEl, 0, 0, w, h);
    return off.toDataURL('image/jpeg', 0.75);
  }

  _drawOverlay(landmarks) {
    const rect = this.videoEl.getBoundingClientRect();
    const cw = Math.round(rect.width);
    const ch = Math.round(rect.height);
    if (!cw || !ch) return;
    if (this.canvasEl.width !== cw || this.canvasEl.height !== ch) {
      this.canvasEl.width = cw;
      this.canvasEl.height = ch;
    }
    const ctx = this.ctx;
    ctx.clearRect(0, 0, cw, ch);
    if (!landmarks || !landmarks.length) return;

    const vw = this.videoEl.videoWidth || cw;
    const vh = this.videoEl.videoHeight || ch;
    const scale = Math.max(cw / vw, ch / vh);
    const ox = (cw - vw * scale) / 2;
    const oy = (ch - vh * scale) / 2;
    const mirror = this.facingMode === 'user';

    const mapPt = (idx) => {
      const p = landmarks[idx];
      const px = mirror ? (1 - p.x) : p.x;
      return [ox + px * vw * scale, oy + p.y * vh * scale];
    };

    ctx.strokeStyle = '#22C55E';
    ctx.lineWidth = 3;
    for (const [a, b] of POSE_CONNECTIONS) {
      const pa = landmarks[a];
      const pb = landmarks[b];
      if (!pa || !pb || (pa.visibility ?? 1) < 0.45 || (pb.visibility ?? 1) < 0.45) continue;
      const [x1, y1] = mapPt(a);
      const [x2, y2] = mapPt(b);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    ctx.fillStyle = '#FFFFFF';
    for (const idx of JOINTS) {
      const p = landmarks[idx];
      if (!p || (p.visibility ?? 1) < 0.45) continue;
      const [x, y] = mapPt(idx);
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  _loop() {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(() => this._loop());

    if (this.videoEl.readyState < 2 || !landmarkerInstance) return;
    if (this.videoEl.currentTime === this.lastVideoTime) return;
    this.lastVideoTime = this.videoEl.currentTime;

    const now = performance.now();
    const ts = now <= this.lastTs ? this.lastTs + 1 : now;
    this.lastTs = ts;

    let result;
    try {
      result = landmarkerInstance.detectForVideo(this.videoEl, ts);
    } catch {
      return;
    }
    const landmarks = result?.landmarks?.[0] || [];
    this._drawOverlay(landmarks);

    const fb = this.engine.process(landmarks, ts);
    if (!this.isPhotoLocked && fb.capturePeakNow) {
      const snap = this._captureFrameDataUrl();
      if (snap) {
        this.proofDataUrl = snap;
        this.capturedPhotoRep = fb.activeRepNumber;
        if (fb.activeRepNumber >= TARGET_PHOTO_REP) {
          this.isPhotoLocked = true;
        }
      }
    } else if (!this.proofDataUrl && fb.isBodyVisible && !this.fallbackDataUrl) {
      this.fallbackDataUrl = this._captureFrameDataUrl();
    }

    if (fb.justCountedRep) {
      this._beep();
      if (navigator.vibrate) navigator.vibrate(60);
    }
    if (fb.repCount >= 1 && !this.clipStarted) {
      this._start5sClipRecorder();
    }

    this.onUpdate({
      type: 'pose',
      feedback: fb,
      capturedPhotoRep: this.capturedPhotoRep,
      isPhotoLocked: this.isPhotoLocked,
    });
  }

  _stopRecorderPromise(recorder, chunks) {
    return new Promise((resolve) => {
      if (!recorder || recorder.state === 'inactive') {
        resolve(chunks.length ? new Blob(chunks, { type: recorder?.mimeType || 'video/mp4' }) : null);
        return;
      }
      recorder.onstop = () => {
        const mime = recorder.mimeType || 'video/mp4';
        resolve(chunks.length ? new Blob(chunks, { type: mime }) : null);
      };
      try {
        recorder.stop();
      } catch {
        resolve(null);
      }
    });
  }

  _stopRecordersQuietly() {
    clearTimeout(this.clipTimer);
    clearInterval(this.elapsedTimer);
    try { if (this.fullRecorder?.state === 'recording') this.fullRecorder.stop(); } catch {}
    try { if (this.clipRecorder?.state === 'recording') this.clipRecorder.stop(); } catch {}
    if (this.clipStream) {
      this.clipStream.getTracks().forEach((t) => t.stop());
      this.clipStream = null;
    }
  }

  _stopStream() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.videoEl.srcObject = null;
  }

  async finish() {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    clearTimeout(this.clipTimer);
    clearInterval(this.elapsedTimer);

    const [fullBlob, clipBlob] = await Promise.all([
      this._stopRecorderPromise(this.fullRecorder, this.fullChunks),
      this._stopRecorderPromise(this.clipRecorder, this.clipChunks),
    ]);

    this.fullBlob = fullBlob;
    this.clipBlob = clipBlob;
    if (this.clipStream) {
      this.clipStream.getTracks().forEach((t) => t.stop());
      this.clipStream = null;
    }
    this._stopStream();
    try { await this.wakeLock?.release(); } catch {}
    try { await this.audioCtx?.close(); } catch {}

    const elapsedSec = this.recordingStartedAt > 0
      ? Math.round((performance.now() - this.recordingStartedAt) / 1000)
      : 0;

    return {
      reps: this.engine.repCount,
      capturedPhotoRep: this.capturedPhotoRep,
      isPhotoLocked: this.isPhotoLocked,
      proofDataUrl: this.proofDataUrl || this.fallbackDataUrl,
      fullVideoBlob: fullBlob,
      // If parallel clip recording wasn't supported on older iOS, keep the full video when short (<= 15 s).
      clip5sBlob: clipBlob || (fullBlob && elapsedSec <= 15 ? fullBlob : null),
    };
  }

  abort() {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    this._stopRecordersQuietly();
    this._stopStream();
    try { this.wakeLock?.release(); } catch {}
    try { this.audioCtx?.close(); } catch {}
  }
}
