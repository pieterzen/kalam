// Kalam offscreen document: owns the microphone and the ASR worker.
// Audio is captured, decoded, and transcribed entirely inside this document —
// only the finished transcript ever crosses the extension messaging boundary.

// The engine worker can be killed and respawned after a fatal runtime
// corruption (WASM heap overrun, lost GPU device) — models reload from
// cache on the next dictation.
let worker = null;
let workerBooted = false;

function spawnWorker(mode = 'module') {
  try {
    worker?.terminate();
  } catch {}
  workerBooted = false;
  worker =
    mode === 'module'
      ? new Worker('asr-worker.js', { type: 'module' })
      : new Worker('asr-worker.js');
  worker.onmessage = handleWorkerMessage;
  worker.onerror = (e) => workerCrashed(e.message || 'Worker error');
  // Some environments never finish evaluating MODULE workers (observed in
  // automated Chrome/Edge). The bundle is classic-compatible — fall back.
  setTimeout(() => {
    if (!workerBooted) {
      if (mode === 'module') {
        dbg('module worker never booted — falling back to classic worker');
        spawnWorker('classic');
      } else {
        dbg('classic worker never booted either');
        send({ type: 'kalam:transcript', error: 'Speech engine failed to start.', id: currentId });
      }
    }
  }, 4000);
}

function workerCrashed(reason) {
  console.warn('[Kalam] engine worker crashed, respawning:', reason);
  send({
    type: 'kalam:transcript',
    error: 'Engine crashed — recovered, please dictate again.',
    id: currentId,
  });
  spawnWorker();
}

let stream = null;
let recorder = null;
let cancelled = false;
let micLabel = 'unknown microphone';
// Generation counter: every start supersedes all previous recordings, so a
// stale recorder (lost stop message, boot race) can never leak minutes of
// old audio into the next dictation.
let recSeq = 0;
const MAX_RECORDING_MS = 120000;
// Dictation-id bookkeeping: a stop/cancel that arrives BEFORE its start
// (message races) is remembered so the late start never begins recording.
let currentId = null;
const finishedIds = new Set();

// chrome.storage is unavailable in offscreen documents — the background
// worker reads settings and sends them with each start message.
let config = { model: 'auto', language: 'auto' };

function send(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function dbg(note) {
  send({ type: 'kalam:debug', note });
}

// ---------------------------------------------------------------------------
// Worker -> extension
// ---------------------------------------------------------------------------

function handleWorkerMessage(e) {
  const m = e.data;
  if (m.type === 'boot') workerBooted = true;
  if (m.type !== 'progress') {
    dbg(`worker:${m.type}${m.error ? ' ' + String(m.error).slice(0, 100) : ''}`);
  }
  switch (m.type) {
    case 'fatal':
      workerCrashed(m.error);
      return;
    case 'progress':
      send({
        type: 'kalam:status',
        status: 'download',
        progress: m.progress,
        loaded: m.loaded,
        total: m.total,
        model: m.model,
      });
      break;
    case 'cleaner-ready':
      send({ type: 'kalam:status', status: 'cleaner-ready' });
      break;
    case 'fallback':
    case 'info':
      send({ type: 'kalam:status', status: 'info', text: m.text });
      break;
    case 'ready':
      send({ type: 'kalam:status', status: 'ready', device: m.device, model: m.model, dtype: m.dtype });
      break;
    case 'result':
      send({
        type: 'kalam:transcript',
        text: m.text,
        ms: m.ms,
        audioSec: m.audioSec,
        device: m.device,
        model: m.model,
        id: m.id,
      });
      break;
    case 'error':
      send({ type: 'kalam:transcript', error: m.error, id: m.id });
      break;
  }
}

spawnWorker();

// ---------------------------------------------------------------------------
// Extension -> offscreen
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('kalam:offscreen')) {
    return;
  }
  // ACK so the background can distinguish "offscreen received it" from
  // "some other extension page (popup) happened to be listening".
  sendResponse({ ok: true });
  if (msg.type === 'kalam:offscreen-start') start(msg.config, msg.id);
  else if (msg.type === 'kalam:offscreen-stop') stop(false, msg.id);
  else if (msg.type === 'kalam:offscreen-cancel') stop(true, msg.id);
  else if (msg.type === 'kalam:offscreen-preload') {
    if (msg.config) config = msg.config;
    worker.postMessage({ type: 'preload', config });
  } else if (msg.type === 'kalam:offscreen-preload-cleaner') {
    worker.postMessage({ type: 'preload-cleaner' });
  }
});

async function start(newConfig, dictId) {
  if (newConfig) config = newConfig;
  dbg(`off:start ${dictId} model=${config.model}`);

  // The stop/cancel for this dictation already arrived (message race) —
  // never start a recording nobody will stop, but DO answer so the page
  // isn't left waiting for a transcript that will never come.
  if (dictId && finishedIds.has(dictId)) {
    finishedIds.delete(dictId);
    send({ type: 'kalam:transcript', text: '', id: dictId });
    return;
  }
  currentId = dictId || null;

  // A previous recording still live means a stop got lost — discard it and
  // start fresh rather than silently accumulating audio.
  if (recorder && recorder.state === 'recording') {
    cancelled = true;
    try {
      recorder.stop();
    } catch {}
  }
  releaseMic();

  const myId = ++recSeq;
  let s;
  try {
    s = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
      send({ type: 'kalam:mic-denied', id: dictId });
    } else {
      send({ type: 'kalam:transcript', error: `Microphone error: ${err.message}`, id: dictId });
    }
    return;
  }
  if (myId !== recSeq) {
    // Superseded while waiting for the mic.
    s.getTracks().forEach((t) => t.stop());
    return;
  }

  stream = s;
  micLabel = stream.getAudioTracks()[0]?.label || 'unknown microphone';
  dbg(`off:mic ok (${micLabel})`);
  cancelled = false;
  const parts = [];
  const rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) parts.push(e.data);
  };
  rec.onstop = () => handleStop(myId, rec, parts, dictId);
  recorder = rec;
  rec.start();

  // Hard cap: nobody holds the key for two minutes; a recorder alive that
  // long is a leak.
  setTimeout(() => {
    if (myId === recSeq && rec.state === 'recording') {
      try {
        rec.stop();
      } catch {}
    }
  }, MAX_RECORDING_MS);

  // Warm up the model while the user is speaking. On first run this kicks off
  // the (one-time) download, and the progress overlay keeps the user informed.
  worker.postMessage({ type: 'preload', config });
}

function stop(asCancel, dictId) {
  dbg(`off:stop ${dictId} cur=${currentId} rec=${recorder ? recorder.state : 'none'}`);
  // Stop for a dictation whose start hasn't been processed yet: remember it
  // so the late start is discarded instead of recording unattended.
  if (dictId && dictId !== currentId) {
    finishedIds.add(dictId);
    if (finishedIds.size > 64) finishedIds.clear();
    return;
  }
  cancelled = asCancel;
  if (recorder && recorder.state === 'recording') {
    recorder.stop();
  } else {
    // Start may still be awaiting getUserMedia — invalidate it so the
    // recording never begins, and drop any half-acquired stream.
    recSeq++;
    releaseMic();
  }
}

function releaseMic() {
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
}

async function handleStop(myId, rec, parts, dictId) {
  dbg(`off:handleStop parts=${parts.length} stale=${myId !== recSeq} cancelled=${cancelled}`);
  if (myId !== recSeq) return; // stale recorder — a newer dictation owns the mic
  // Release the mic immediately so Chrome's recording indicator disappears
  // the moment the user lets go of the key.
  releaseMic();
  if (cancelled) {
    cancelled = false;
    return;
  }

  try {
    const blob = new Blob(parts, { type: rec.mimeType || 'audio/webm' });
    // A recording of only a few ms produces a header-less blob that
    // decodeAudioData rejects — treat it as "heard nothing", not an error.
    if (blob.size < 2048) {
      send({ type: 'kalam:transcript', text: '', id: dictId });
      return;
    }
    const audio = await decodeTo16kMono(blob);

    if (audio.length < 16000 * 0.35) {
      send({ type: 'kalam:transcript', text: '', id: dictId });
      return;
    }

    // Silence guard: Whisper hallucinates phrases like "Thank you." on
    // silent input. If the capture never rose above the noise floor, report
    // the device instead of transcribing.
    let peak = 0;
    for (let i = 0; i < audio.length; i++) {
      const a = Math.abs(audio[i]);
      if (a > peak) peak = a;
    }
    if (peak < 0.01) {
      send({
        type: 'kalam:transcript',
        error: `Only silence was captured from "${micLabel}". Check your Windows input device and microphone volume.`,
        id: dictId,
      });
      return;
    }

    dbg(`off:transcribe posted samples=${audio.length} peak=${peak.toFixed(3)}`);
    worker.postMessage({ type: 'transcribe', audio, config, id: dictId }, [audio.buffer]);
  } catch (err) {
    send({ type: 'kalam:transcript', error: `Audio decode failed: ${err.message}`, id: dictId });
  }
}

async function decodeTo16kMono(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = new AudioContext({ sampleRate: 16000 });
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    if (decoded.numberOfChannels === 1) {
      return decoded.getChannelData(0).slice();
    }
    const out = new Float32Array(decoded.length);
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < data.length; i++) out[i] += data[i] / decoded.numberOfChannels;
    }
    return out;
  } finally {
    ctx.close();
  }
}
