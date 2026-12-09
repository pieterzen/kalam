// Kalam ASR worker: local speech recognition via Transformers.js.
//
// Engines (all 100% on-device):
//   - whisper turbo / base  — multilingual (~100 languages)
//   - parakeet (CTC 0.6B)   — English only, fastest, hallucination-free
//   - cohere transcribe     — 14 languages, top accuracy, heavy
//   - gemma 4 E2B           — experimental multimodal STT + transcript polish
//
// Every load walks a fallback chain, and failed/empty inferences retry
// through a shared rebuild-and-retry path — a dictation always produces a
// transcript or a visible error, never a silent hang.

import {
  pipeline,
  env,
  AutoProcessor,
  Gemma4ForConditionalGeneration,
} from '@huggingface/transformers';

env.allowLocalModels = false;
// Serve the ONNX Runtime WASM binaries bundled with the extension instead of a CDN.
env.backends.onnx.wasm.wasmPaths = new URL('./ort/', self.location.href).href;
// Multi-threaded WASM when the extension pages are cross-origin isolated
// (COOP/COEP set in the manifest); single-threaded otherwise.
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(4, self.navigator?.hardwareConcurrency || 1)
  : 1;

// A WASM heap overrun or lost GPU device corrupts the runtime beyond repair
// inside this worker — tell the offscreen document so it can respawn us.
// Signatures of a lost/reclaimed WebGPU device or corrupted WASM heap —
// the session (or whole worker) is a zombie and must be rebuilt.
function isDeviceLossError(err) {
  return /memory access out of bounds|device.*lost|getBindGroupLayout|no longer exists|Instance reference|Failed to create a WebGPU/i.test(
    String(err?.message || err || '')
  );
}

self.addEventListener('unhandledrejection', (ev) => {
  const reason = String(ev.reason?.message || ev.reason || 'unknown error');
  if (isDeviceLossError(reason)) {
    self.postMessage({ type: 'fatal', error: reason });
  } else {
    self.postMessage({ type: 'error', error: reason });
  }
});

const MODELS = {
  turbo: 'onnx-community/whisper-large-v3-turbo',
  base: 'onnx-community/whisper-base',
  parakeet: 'onnx-community/parakeet-ctc-0.6b-ONNX',
  cohere: 'onnx-community/cohere-transcribe-2.0-nano-ONNX',
};
const CLEANER_MODEL = 'onnx-community/gemma-4-E2B-it-ONNX';

// Only Whisper-family pipelines accept language/task generation options.
const ACCEPTS_LANGUAGE = new Set([MODELS.turbo, MODELS.base]);

// Cohere Transcribe takes `language` too, but supports exactly these 14 and
// cannot auto-detect — unspecified language silently means English.
const COHERE_LANGS = new Set([
  'en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'pl', 'el', 'ar', 'ja', 'zh', 'vi', 'ko',
]);
let warnedCohereLang = false;

const LANG_NAMES = {
  en: 'English', ar: 'Arabic', ur: 'Urdu', hi: 'Hindi', es: 'Spanish',
  fr: 'French', de: 'German', pt: 'Portuguese', zh: 'Chinese', ja: 'Japanese',
  tr: 'Turkish', ru: 'Russian',
};

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------

let asr = null; // active ASR pipeline
let asrMeta = null; // { modelId, device } for the active pipeline
let currentKey = null; // config key ('auto' | 'turbo' | ...) asr was built for
let loading = null; // in-flight load promise
let loadingKey = null; // config key the in-flight load is for

let gemma = null; // { processor, model } — serves both STT and cleanup
let gemmaLoading = null;
let gemmaBroken = false;

// Serialize inferences (warm-up and real requests share ORT sessions).
let inferenceQueue = Promise.resolve();
function enqueue(fn) {
  const run = inferenceQueue.then(fn, fn);
  inferenceQueue = run.catch(() => {});
  return run;
}

const warmed = new Set(); // `${modelId}:${device}` that already ran once
const succeeded = new Set(); // `${modelId}|${device}` that produced real text

// Parakeet fp16 can load on WebGPU yet fail at inference on some GPUs.
// First hard failure: one-off CPU retry, GPU gets another chance next time.
// Second: sticky CPU for the session.
let parakeetForceWasm = false;
let parakeetGpuFailures = 0;

async function detectHardware() {
  try {
    // requestAdapter can HANG (not reject) in some environments — a frozen
    // probe must degrade to WASM, never block the whole pipeline.
    const adapter = self.navigator?.gpu
      ? await Promise.race([
          self.navigator.gpu.requestAdapter(),
          new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
        ])
      : null;
    if (adapter) {
      return { device: 'webgpu', f16: adapter.features.has('shader-f16') };
    }
  } catch {}
  return { device: 'wasm', f16: false };
}

// Ordered list of (model, device, dtype) attempts. The first that loads wins.
function buildAttempts(config, hw) {
  const gpu = hw.device === 'webgpu';
  const turboGpu = {
    id: MODELS.turbo,
    device: 'webgpu',
    dtype: { encoder_model: hw.f16 ? 'fp16' : 'fp32', decoder_model_merged: 'q4' },
  };
  const turboWasm = { id: MODELS.turbo, device: 'wasm', dtype: 'q8' };
  const baseGpu = { id: MODELS.base, device: 'webgpu', dtype: 'fp32' };
  const baseWasm = { id: MODELS.base, device: 'wasm', dtype: 'q8' };
  // CTC acoustic encoders break silently under 4-bit quantization on WebGPU
  // (empty transcripts, no error) — GPU requires fp16; quantized is CPU-only.
  const parakeetGpu = { id: MODELS.parakeet, device: 'webgpu', dtype: 'fp16' };
  const parakeetWasm = { id: MODELS.parakeet, device: 'wasm', dtype: 'q8' };
  const cohereGpu = { id: MODELS.cohere, device: 'webgpu', dtype: 'q4' };
  const cohereGpuF16 = { id: MODELS.cohere, device: 'webgpu', dtype: 'q4f16' };

  switch (config.model) {
    case 'turbo':
      return gpu ? [turboGpu, turboWasm, baseWasm] : [turboWasm, baseWasm];
    case 'parakeet':
      if (parakeetForceWasm) return [parakeetWasm];
      return gpu && hw.f16 ? [parakeetGpu, parakeetWasm] : [parakeetWasm];
    case 'cohere':
      // 2B params — only viable on GPU; fall back to whisper rather than
      // an unusably slow CPU run.
      return gpu ? [cohereGpu, baseWasm] : [baseWasm];
    case 'cohere-f16':
      return gpu && hw.f16 ? [cohereGpuF16, baseWasm] : [baseWasm];
    case 'base':
      return gpu ? [baseGpu, baseWasm] : [baseWasm];
    default:
      // auto: turbo only on GPUs with f16 (without it the fp32 encoder is
      // huge and slow); otherwise base, GPU first. The background may have
      // already rewritten auto -> base based on measured performance.
      if (gpu) {
        return hw.f16 ? [turboGpu, baseGpu, baseWasm] : [baseGpu, baseWasm];
      }
      return [baseWasm];
  }
}

// Aggregate per-file progress into one overall percentage.
function makeProgressReporter(modelId) {
  const files = new Map();
  const pending = new Set();
  let lastSent = -1;
  let announcedCompiling = false;
  return (p) => {
    if (!p.file) return;
    if (p.status === 'initiate') {
      files.set(p.file, { loaded: 0, total: 0 });
      pending.add(p.file);
    } else if (p.status === 'progress') {
      files.set(p.file, { loaded: p.loaded || 0, total: p.total || 0 });
    } else if (p.status === 'done') {
      const f = files.get(p.file);
      if (f && f.total) f.loaded = f.total;
      pending.delete(p.file);
      // All files fetched: the silent phase that follows is session
      // creation / GPU compilation — tell the user so it doesn't look hung.
      if (!pending.size && files.size && !announcedCompiling) {
        announcedCompiling = true;
        self.postMessage({
          type: 'info',
          text: 'Download complete — preparing model (can take a minute)…',
        });
      }
    } else {
      return;
    }
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    if (!total) return;
    const pct = Math.min(99, Math.round((loaded / total) * 100));
    if (pct !== lastSent) {
      lastSent = pct;
      self.postMessage({ type: 'progress', progress: pct, loaded, total, model: modelId });
    }
  };
}

function keyFor(config) {
  return config.model || 'auto';
}

function shortName(id) {
  if (id.includes('turbo')) return 'Whisper Turbo';
  if (id.includes('whisper')) return 'Whisper Base';
  if (id.includes('parakeet')) return 'Parakeet';
  if (id.includes('cohere')) return 'Cohere Transcribe';
  if (id.includes('gemma')) return 'Gemma 4';
  return id;
}

function dropPipeline() {
  const old = asr;
  asr = null;
  asrMeta = null;
  currentKey = null;
  // Free the old session's GPU/WASM memory — models otherwise accumulate
  // across engine switches until the device is lost or the heap overruns.
  if (old) {
    enqueue(() => old.dispose?.()).catch?.(() => {});
  }
}

// Resolves to { p, modelId, device }. Never hands back an in-flight load for
// a DIFFERENT config — waits for it to settle and re-evaluates instead.
async function getPipeline(config) {
  const key = keyFor(config);
  if (asr && currentKey === key) return { p: asr, ...asrMeta };
  if (loading) {
    if (loadingKey === key) return loading;
    try {
      await loading;
    } catch {}
    return getPipeline(config);
  }

  loadingKey = key;
  loading = (async () => {
    const hw = await detectHardware();
    const attempts = buildAttempts(config, hw);
    let lastErr = null;

    for (let i = 0; i < attempts.length; i++) {
      const a = attempts[i];
      try {
        const p = await pipeline('automatic-speech-recognition', a.id, {
          device: a.device,
          dtype: a.dtype,
          progress_callback: makeProgressReporter(a.id),
        });
        const old = asr;
        asr = p;
        asrMeta = { modelId: a.id, device: a.device };
        currentKey = key;
        if (old && old !== p) {
          enqueue(() => old.dispose?.()).catch?.(() => {});
        }
        self.postMessage({ type: 'ready', device: a.device, model: a.id, dtype: typeof a.dtype === 'string' ? a.dtype : Object.values(a.dtype).join('/') });
        return { p, modelId: a.id, device: a.device };
      } catch (err) {
        lastErr = err;
        console.warn(`[Kalam] ${a.id} on ${a.device} failed:`, err);
        if (i < attempts.length - 1) {
          const next = attempts[i + 1];
          self.postMessage({
            type: 'fallback',
            text: `Model failed on ${a.device === 'webgpu' ? 'GPU' : 'CPU'} — trying ${shortName(next.id)} on ${next.device === 'webgpu' ? 'GPU' : 'CPU'}…`,
          });
        }
      }
    }
    throw lastErr || new Error('No usable model/device combination found.');
  })();

  try {
    return await loading;
  } finally {
    loading = null;
    loadingKey = null;
  }
}

// ---------------------------------------------------------------------------
// Inference helpers (shared by the normal path and every retry path)
// ---------------------------------------------------------------------------

// Engines without built-in long-form support (Cohere, Parakeet) get manual
// chunking: ~28s windows with 1s overlap, transcribed sequentially and joined.
async function transcribeChunked(p, audio, options) {
  const CHUNK = 16000 * 28;
  const STEP = CHUNK - 16000;
  const parts = [];
  const total = audio.length > CHUNK ? Math.ceil((audio.length - CHUNK) / STEP) + 1 : 1;
  let n = 0;
  for (let s = 0; s < audio.length; s += STEP) {
    n++;
    if (total > 1) {
      self.postMessage({ type: 'info', text: `Transcribing… part ${n}/${total}` });
    }
    const piece = audio.slice(s, s + CHUNK);
    const out = await enqueue(() => p(piece, options));
    const t = (out.text || '').trim();
    if (t) parts.push(t);
    if (s + CHUNK >= audio.length) break;
  }
  return parts.join(' ');
}

// One full transcription with correct long-form handling for the engine
// type. Returns { text, ms } where ms is pure inference time (excludes time
// queued behind a warm-up run).
async function runInference(p, audio, options, isWhisper) {
  const audioSec = audio.length / 16000;
  if (!isWhisper && audioSec > 30) {
    const t0 = performance.now();
    const text = await transcribeChunked(p, audio, options);
    return { text, ms: Math.round(performance.now() - t0) };
  }
  let t0 = 0;
  const out = await enqueue(() => {
    t0 = performance.now();
    return p(audio, options);
  });
  return { text: (out.text || '').trim(), ms: Math.round(performance.now() - t0) };
}

// Rebuild the pipeline for `config` (honoring current force flags) and run
// the same audio through the full inference path, chunking included.
async function rebuildAndRetry(config, audio, options, isWhisper) {
  dropPipeline();
  const got = await getPipeline(config);
  const r = await runInference(got.p, audio, options, isWhisper);
  warmed.add(`${got.modelId}:${got.device}`);
  return { text: r.text, ms: r.ms, modelId: got.modelId, device: got.device };
}

// Parakeet-on-WebGPU produced an error or empty text. Decide whether to
// retry on CPU, and whether the CPU preference should stick.
async function handleParakeetGpuMiss(m, options, s) {
  const gpuKey = `${MODELS.parakeet}|webgpu`;

  if (s.inferErr) {
    console.warn('[Kalam] Parakeet WebGPU inference failed:', s.inferErr);
    parakeetGpuFailures++;
    const sticky = parakeetGpuFailures >= 2;
    self.postMessage({
      type: 'info',
      text: sticky
        ? 'Parakeet failed on GPU again — using CPU for the rest of this session.'
        : 'Parakeet failed on GPU — retrying on CPU…',
    });
    parakeetForceWasm = true;
    try {
      const r = await rebuildAndRetry(m.config, m.audio, options, false);
      if (!sticky) {
        // Transient failure (e.g. device lost after suspend): give the GPU
        // another chance on the next dictation.
        parakeetForceWasm = false;
        dropPipeline();
      }
      return { ...r, inferErr: null };
    } catch (err) {
      parakeetForceWasm = sticky;
      return { ...s, inferErr: err };
    }
  }

  // Empty text without an error can simply be silence. Only suspect the GPU
  // if it has never produced text this session — and believe it only if the
  // CPU actually hears something in the same audio.
  if (!s.text && s.audioSec >= 1 && !succeeded.has(gpuKey)) {
    parakeetForceWasm = true;
    try {
      const r = await rebuildAndRetry(m.config, m.audio, options, false);
      if (r.text) {
        self.postMessage({
          type: 'info',
          text: 'Parakeet produced nothing on GPU — using CPU for this session.',
        });
        return { ...r, inferErr: null };
      }
    } catch (err) {
      // The CPU retry itself failed (e.g. model download offline) — surface
      // the real error instead of reporting "heard nothing".
      console.warn('[Kalam] Parakeet WASM verification retry failed:', err);
      parakeetForceWasm = false;
      dropPipeline();
      return { ...s, inferErr: err };
    }
    // CPU heard nothing either — genuine silence. Restore GPU preference.
    parakeetForceWasm = false;
    dropPipeline();
  }
  return s;
}

// ---------------------------------------------------------------------------
// Gemma 4 (shared STT + cleanup instance)
// ---------------------------------------------------------------------------

const CLEANUP_SYSTEM_PROMPT = `You clean up dictation transcripts. Apply these rules:
1. Fix punctuation, capitalization, and obvious transcription artifacts.
2. Apply spoken self-corrections: "meet on Tuesday no wait Thursday" → "meet on Thursday".
3. Convert spoken punctuation and formatting commands into the characters they name, in any language. English: "comma" → ",", "period" or "full stop" → ".", "question mark" → "?", "exclamation mark" → "!", "colon" → ":", "semicolon" → ";", "hyphen" → "-", "apostrophe" → "'", "open quote"/"close quote" → '"', "new line" → line break, "new paragraph" → blank line. Arabic: "فاصلة" → "،", "نقطة" → ".", "علامة استفهام" → "؟", "سطر جديد" → line break, "فقرة جديدة" → blank line.
4. When the speaker enumerates items — "item number one… number two…", "first… second…", "bullet point…" — format them as a real list: each item on its own line, numbered ("1. ", "2. ") or bulleted ("- ") to match how it was spoken, with the spoken scaffolding removed ("item number one Bilal" → "1. Bilal").
5. Only treat words as commands when the speaker clearly means them as commands; "the Oxford comma is useful" keeps the word "comma".
6. Never add, remove, or reorder content beyond these rules. Keep the language of the transcript.
7. Output ONLY the cleaned text — no quotes, no commentary.

Example: "dear team comma new paragraph the meeting moved to tuesday period see you there exclamation mark"
becomes:
"Dear team,

The meeting moved to Tuesday. See you there!"

Example: "let's create a list period item number one bilal period number two john period number three smith"
becomes:
"Let's create a list:
1. Bilal
2. John
3. Smith"`;

// Deterministic spoken-punctuation conversion — used ONLY as a degraded
// substitute when the user enabled Gemma polish but Gemma cannot run on
// this hardware (no WebGPU / failed to load). LLM handling is preferred.
const VOICE_COMMANDS = [
  [/\bnew paragraph\b/gi, '\n\n'],
  [/\bnew ?line\b/gi, '\n'],
  [/\bfull stop\b/gi, '.'],
  [/\bperiod\b/gi, '.'],
  [/\bcomma\b/gi, ','],
  [/\bquestion mark\b/gi, '?'],
  [/\bexclamation (?:mark|point)\b/gi, '!'],
  [/\bsemicolon\b/gi, ';'],
  [/\bcolon\b/gi, ':'],
  [/\bapostrophe\b/gi, "'"],
  [/\bhyphen\b/gi, '-'],
  [/فاصلة منقوطة/g, '؛'],
  [/فاصلة/g, '،'],
  [/نقطة/g, '.'],
  [/سطر جديد/g, '\n'],
  [/فقرة جديدة/g, '\n\n'],
  [/علامة استفهام/g, '؟'],
];

function applyVoiceCommands(text) {
  let out = text;
  for (const [re, sym] of VOICE_COMMANDS) out = out.replace(re, sym);
  out = out.replace(/([.,!?;:،؟'-])\s*[.,]+/g, '$1');
  out = out.replace(/\s+([.,!?;:،؟])/g, '$1');
  out = out.replace(/[ \t]*\n[ \t]*/g, '\n');
  return out.trim();
}

async function getGemma() {
  if (gemma) return gemma;
  if (gemmaBroken) return null;
  if (gemmaLoading) return gemmaLoading;

  gemmaLoading = (async () => {
    const hw = await detectHardware();
    if (hw.device !== 'webgpu') {
      // 2B-parameter LLM on single/quad-thread WASM is not usable.
      gemmaBroken = true;
      self.postMessage({ type: 'info', text: 'Gemma 4 needs a GPU.' });
      return null;
    }
    try {
      const reporter = makeProgressReporter(CLEANER_MODEL);
      const processor = await AutoProcessor.from_pretrained(CLEANER_MODEL, {
        progress_callback: reporter,
      });
      const model = await Gemma4ForConditionalGeneration.from_pretrained(CLEANER_MODEL, {
        dtype: hw.f16 ? 'q4f16' : 'q4',
        device: 'webgpu',
        progress_callback: reporter,
      });
      gemma = { processor, model };
      self.postMessage({ type: 'cleaner-ready' });
      self.postMessage({ type: 'info', text: 'Gemma 4 ready.' });
      return gemma;
    } catch (err) {
      gemmaBroken = true;
      console.warn('[Kalam] Gemma 4 failed to load:', err);
      self.postMessage({ type: 'info', text: 'Gemma 4 failed to load.' });
      return null;
    }
  })();

  try {
    return await gemmaLoading;
  } finally {
    gemmaLoading = null;
  }
}

// One chat-style generation, optionally with an audio segment attached.
// Audio (when present) must come first in the content array per the model card.
async function gemmaGenerate(g, messages, audio) {
  const prompt = g.processor.apply_chat_template(messages, {
    enable_thinking: false,
    add_generation_prompt: true,
  });
  // Signature is (text, images, audio, options) — audio is the THIRD arg.
  const inputs = await g.processor(prompt, null, audio ?? null, {
    add_special_tokens: false,
  });
  const outputs = await g.model.generate({
    ...inputs,
    max_new_tokens: 512,
    do_sample: false,
  });
  const decoded = g.processor.batch_decode(
    outputs.slice(null, [inputs.input_ids.dims.at(-1), null]),
    { skip_special_tokens: true }
  );
  return (decoded[0] || '').trim();
}

async function gemmaTranscribeChunk(g, audioChunk, language) {
  const name = LANG_NAMES[language];
  const instruction = name
    ? `Transcribe the following speech segment in ${name} into ${name} text. Output only the transcription.`
    : 'Transcribe the following speech segment in its original language. Output only the transcription.';
  const messages = [
    {
      role: 'user',
      content: [{ type: 'audio' }, { type: 'text', text: instruction }],
    },
  ];
  return gemmaGenerate(g, messages, audioChunk);
}

async function cleanupText(rawText) {
  const g = await getGemma();
  if (!g) return rawText;
  try {
    // Text-only messages must use plain-string content — the chat template
    // runs string filters (trim) on it and chokes on the array form.
    const messages = [
      { role: 'system', content: CLEANUP_SYSTEM_PROMPT },
      { role: 'user', content: rawText },
    ];
    const cleaned = await enqueue(() => gemmaGenerate(g, messages, null));
    // Guard against a misbehaving generation: keep the raw transcript if the
    // "cleaned" text is empty or wildly different in length.
    if (!cleaned || cleaned.length < rawText.length / 3 || cleaned.length > rawText.length * 3) {
      return rawText;
    }
    return cleaned;
  } catch (err) {
    console.warn('[Kalam] Gemma cleanup failed:', err);
    return rawText;
  }
}

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

self.postMessage({ type: 'boot' }); // proves module evaluation completed

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'preload') {
      if (m.config.model === 'gemma') {
        await getGemma();
        return;
      }
      const got = await getPipeline(m.config);
      // Warm up once per model while the user is still speaking: the first
      // inference pays shader compilation / session warm-up costs.
      const key = `${got.modelId}:${got.device}`;
      if (!warmed.has(key)) {
        warmed.add(key);
        self.postMessage({
          type: 'info',
          text: 'Optimizing model for this device (first run only)…',
        });
        enqueue(() =>
          got.p(new Float32Array(16000)).catch(() => {
            warmed.delete(key);
          })
        );
      }
      if (m.config.cleanup === 'on') {
        getGemma(); // kick off the (large, one-time) load in parallel
      }
    } else if (m.type === 'preload-cleaner') {
      await getGemma();
    } else if (m.type === 'transcribe' && m.config.model === 'gemma') {
      // Gemma 4 as the STT engine: multimodal chat with audio attached,
      // 28s windows (the model caps audio at 30s per call).
      const g = await getGemma();
      if (!g) {
        self.postMessage({ type: 'error', error: 'Gemma 4 needs a GPU and failed to load.', id: m.id });
        return;
      }
      const audioSec = m.audio.length / 16000;
      const t0 = performance.now();
      const CHUNK = 16000 * 28;
      const STEP = CHUNK - 16000;
      const parts = [];
      const total = m.audio.length > CHUNK ? Math.ceil((m.audio.length - CHUNK) / STEP) + 1 : 1;
      let n = 0;
      for (let s = 0; s < m.audio.length; s += STEP) {
        n++;
        if (total > 1) {
          self.postMessage({ type: 'info', text: `Transcribing… part ${n}/${total}` });
        }
        const piece = m.audio.slice(s, s + CHUNK);
        const t = await enqueue(() => gemmaTranscribeChunk(g, piece, m.config.language));
        if (t) parts.push(t);
        if (s + CHUNK >= m.audio.length) break;
      }
      self.postMessage({
        type: 'result',
        text: parts.join(' '),
        ms: Math.round(performance.now() - t0),
        audioSec: Math.round(audioSec * 10) / 10,
        device: 'webgpu',
        model: CLEANER_MODEL,
        id: m.id,
      });
    } else if (m.type === 'transcribe') {
      const got = await getPipeline(m.config);
      let { modelId, device } = got;
      const isWhisper = ACCEPTS_LANGUAGE.has(modelId);
      const audioSec = m.audio.length / 16000;

      const options = {};
      if (isWhisper) {
        options.task = 'transcribe';
        if (m.config.language && m.config.language !== 'auto') {
          options.language = m.config.language;
        }
        // Whisper reads only the first 30s unless chunking is enabled.
        if (audioSec > 28) {
          options.chunk_length_s = 30;
          options.stride_length_s = 5;
        }
      } else if (modelId === MODELS.cohere) {
        // Seq2seq generation otherwise defaults to a ~20-token budget,
        // which truncates dictation to a single sentence. (Parakeet is CTC —
        // no generation options apply.)
        options.max_new_tokens = 1024;
        const lang = m.config.language;
        if (lang && lang !== 'auto' && COHERE_LANGS.has(lang)) {
          options.language = lang;
        } else if (!warnedCohereLang) {
          warnedCohereLang = true;
          self.postMessage({
            type: 'info',
            text:
              lang && lang !== 'auto'
                ? 'Cohere doesn’t support this language — transcribing as English. Use Whisper for it.'
                : 'Cohere can’t auto-detect language — defaulting to English. Pick a language in the popup.',
          });
        }
      }

      let text = '';
      let ms = 0;
      let inferErr = null;
      try {
        ({ text, ms } = await runInference(got.p, m.audio, options, isWhisper));
      } catch (err) {
        inferErr = err;
      }

      // A reclaimed GPU device (sleep/resume, driver reset, memory pressure)
      // leaves a zombie session that fails every call. Rebuild once from the
      // model cache and retry the same audio; if even that fails, the worker
      // itself is corrupt — escalate to a respawn.
      if (inferErr && device === 'webgpu' && isDeviceLossError(inferErr)) {
        self.postMessage({ type: 'info', text: 'GPU session was lost — rebuilding…' });
        try {
          const r = await rebuildAndRetry(m.config, m.audio, options, isWhisper);
          ({ text, ms, modelId, device } = r);
          inferErr = null;
        } catch (err2) {
          self.postMessage({ type: 'fatal', error: String(err2?.message || err2) });
          return;
        }
      }

      if (inferErr || !text) {
        if (modelId === MODELS.parakeet && device === 'webgpu') {
          const s = await handleParakeetGpuMiss(m, options, {
            text,
            ms,
            modelId,
            device,
            inferErr,
            audioSec,
          });
          if (s.inferErr) throw s.inferErr;
          ({ text, ms, modelId, device } = s);
        } else if (
          !inferErr &&
          modelId === MODELS.cohere &&
          audioSec >= 1 &&
          succeeded.has(`${modelId}|${device}`)
        ) {
          // Cohere's decoder can go stale after a generation: real audio
          // starts returning empty from the second call on. Rebuild once.
          self.postMessage({ type: 'info', text: 'Engine stalled — reloading model…' });
          const r = await rebuildAndRetry(m.config, m.audio, options, isWhisper);
          ({ text, ms, modelId, device } = r);
        } else if (inferErr) {
          throw inferErr;
        }
      }

      if (text) succeeded.add(`${modelId}|${device}`);

      if (text && m.config.cleanup === 'on') {
        if (!gemmaBroken && gemma) {
          // Only polish when Gemma is actually ready — never hold the
          // user's words hostage behind a multi-GB load.
          self.postMessage({ type: 'info', text: 'Polishing with Gemma 4…' });
          text = await cleanupText(text);
        } else if (!gemmaBroken) {
          getGemma(); // keep the load going for next time
          self.postMessage({
            type: 'info',
            text: 'Gemma is still preparing — inserting unpolished this time.',
          });
          text = applyVoiceCommands(text);
        }
        if (gemmaBroken) {
          // Polish was requested but Gemma can't run on this hardware —
          // degrade gracefully to deterministic spoken-punctuation.
          text = applyVoiceCommands(text);
        }
      }

      self.postMessage({
        type: 'result',
        text,
        ms,
        audioSec: Math.round(audioSec * 10) / 10,
        device,
        model: modelId,
        id: m.id,
      });
    }
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err?.message || err), id: m?.id });
  }
};
