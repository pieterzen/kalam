// Kalam popup: settings, mic permission state, model manager, progress.

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  model: 'auto',
  language: 'auto',
  cleanup: 'off',
  hotkey: 'ctrl+space',
};

const HOTKEY_LABELS = {
  'ctrl+space': ['Ctrl', 'Space'],
  'ctrl+shift+space': ['Ctrl', 'Shift', 'Space'],
  rctrl: ['Right Ctrl'],
  f8: ['F8'],
  f9: ['F9'],
};

function updateHintKeys(hotkey) {
  const span = $('hint-keys');
  span.textContent = '';
  (HOTKEY_LABELS[hotkey] || HOTKEY_LABELS['ctrl+space']).forEach((key, i) => {
    if (i > 0) span.append(Object.assign(document.createElement('span'), { className: 'plus', textContent: '+' }));
    span.append(Object.assign(document.createElement('kbd'), { textContent: key }));
  });
}

const MODEL_META = [
  {
    key: 'parakeet',
    id: 'onnx-community/parakeet-ctc-0.6b-ONNX',
    name: 'Parakeet 0.6B',
    desc: 'Fastest · English only · cannot hallucinate',
    size: '0.6–1.2 GB',
  },
  {
    key: 'turbo',
    id: 'onnx-community/whisper-large-v3-turbo',
    name: 'Whisper Turbo',
    desc: 'High accuracy · ~100 languages',
    size: '~600 MB',
  },
  {
    key: 'base',
    id: 'onnx-community/whisper-base',
    name: 'Whisper Base',
    desc: 'Light · multilingual',
    size: '~80 MB',
  },
  {
    key: 'cohere',
    id: 'onnx-community/cohere-transcribe-2.0-nano-ONNX',
    name: 'Cohere Transcribe 2 Nano (q4)',
    desc: 'Top accuracy · 14 languages · GPU',
    size: '~545 MB',
    files: /_q4\.onnx/,
  },
  {
    key: 'cohere-f16',
    id: 'onnx-community/cohere-transcribe-2.0-nano-ONNX',
    name: 'Cohere Transcribe 2 Nano (q4f16)',
    desc: 'Smaller, fp16 activations · needs shader-f16 GPU',
    size: '~375 MB',
    files: /_q4f16\.onnx/,
  },
  {
    key: 'gemma',
    id: 'onnx-community/gemma-4-E2B-it-ONNX',
    name: 'Gemma 4 E2B',
    desc: 'Speech-to-text (experimental) + transcript polish · GPU',
    size: '~1.6 GB',
  },
];

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document
      .querySelectorAll('.tab')
      .forEach((b) => b.classList.toggle('active', b === btn));
    $('tab-dictation').hidden = btn.dataset.tab !== 'dictation';
    $('tab-models').hidden = btn.dataset.tab !== 'models';
    if (btn.dataset.tab === 'models') renderModels();
  });
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// Compose the status line ("Ready — GPU · last: 3s audio → 1.1s") from
// storage, so it survives progress/info messages overwriting it.
function renderStatus() {
  chrome.storage.local.get({ lastDevice: null, lastModel: null, lastDtype: null, lastPerf: null }, (items) => {
    let line = 'Ready';
    if (items.lastDevice) {
      line = `Ready — ${items.lastDevice === 'webgpu' ? 'GPU accelerated' : 'CPU (WASM)'}${items.lastModel ? ` · ${items.lastModel} (${items.lastDtype || '?'})` : ''}`;
    }
    if (items.lastPerf) {
      line += ` · last: ${items.lastPerf.audioSec}s audio → ${(items.lastPerf.ms / 1000).toFixed(1)}s (${items.lastPerf.device === 'webgpu' ? 'GPU' : 'CPU'})`;
    }
    $('status').textContent = line;
  });
}

chrome.storage.local.get({ ...DEFAULTS }, (items) => {
  $('model').value = items.model;
  $('language').value = items.language;
  $('cleanup').checked = items.cleanup === 'on';
  $('hotkey').value = items.hotkey;
  updateLangNote();
  updateHintKeys(items.hotkey);
});
renderStatus();

// Refresh stats live if a dictation completes while the popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.lastPerf) renderStatus();
});

const COHERE_LANGS = new Set([
  'en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'pl', 'el', 'ar', 'ja', 'zh', 'vi', 'ko',
]);

// Cohere can't auto-detect and covers only 14 languages — warn inline so a
// wrong output language is never a surprise.
function updateLangNote() {
  const note = $('lang-note');
  const model = $('model').value;
  const lang = $('language').value;
  if (model.startsWith('cohere') && lang === 'auto') {
    note.textContent =
      'Cohere can’t auto-detect language and will use English. Pick your language above.';
    note.hidden = false;
  } else if (model.startsWith('cohere') && !COHERE_LANGS.has(lang)) {
    note.textContent =
      'Cohere doesn’t support this language — choose Whisper Turbo or Base for it.';
    note.hidden = false;
  } else {
    note.hidden = true;
  }
}

$('model').addEventListener('change', () => {
  chrome.storage.local.set({ model: $('model').value });
  updateLangNote();
});

$('language').addEventListener('change', () => {
  chrome.storage.local.set({ language: $('language').value });
  updateLangNote();
});

$('cleanup').addEventListener('change', () => {
  chrome.storage.local.set({ cleanup: $('cleanup').checked ? 'on' : 'off' });
});

$('hotkey').addEventListener('change', () => {
  chrome.storage.local.set({ hotkey: $('hotkey').value });
  updateHintKeys($('hotkey').value);
});

// ---------------------------------------------------------------------------
// Is the content script alive on the current page?
// ---------------------------------------------------------------------------

async function checkPageState() {
  const el = $('page-state');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.id || !/^https?:/.test(tab.url || '')) {
    el.textContent =
      'Kalam can’t run on this page (Chrome pages, Web Store, new tab). Try a regular website.';
    el.className = 'page-state bad';
    return;
  }
  const { protocol, hostname } = new URL(tab.url);
  const pattern = `${protocol}//${hostname}/*`; // match patterns ignore ports
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  el.textContent = '';
  const btn = document.createElement('button');
  const label = document.createElement('span');
  el.append(label, ' ', btn);
  if (!granted) {
    label.textContent = 'Kalam is off on this site.';
    el.className = 'page-state bad';
    btn.textContent = 'Enable on this site';
    btn.onclick = async () => {
      // request() must run straight from the click (user gesture).
      if (!(await chrome.permissions.request({ origins: [pattern] }))) return;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['content.js'],
      });
      checkPageState();
    };
    return;
  }
  label.textContent = '✓ Enabled on this site';
  el.className = 'page-state ok';
  btn.textContent = 'Disable';
  btn.onclick = async () => {
    await chrome.permissions.remove({ origins: [pattern] });
    checkPageState();
  };
}
checkPageState();

// ---------------------------------------------------------------------------
// Microphone permission state
// ---------------------------------------------------------------------------

async function refreshMicState() {
  const { micGranted } = await chrome.storage.local.get({ micGranted: false });
  let granted = micGranted;
  if (!granted) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      granted = devices.some((d) => d.kind === 'audioinput' && d.label);
    } catch {}
  }
  if (!granted) {
    try {
      const status = await navigator.permissions.query({ name: 'microphone' });
      granted = status.state === 'granted';
    } catch {}
  }
  $('mic-row').hidden = granted;
}
refreshMicState();

$('mic-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
  window.close();
});

// ---------------------------------------------------------------------------
// Global progress (state card on the Dictation tab)
// ---------------------------------------------------------------------------

const MB = (bytes) => Math.round(bytes / 1048576);

function showProgress(pct, loaded, total) {
  $('progress-row').hidden = false;
  $('progress-text').textContent = 'Loading speech model…';
  $('progress-pct').textContent =
    total > 0
      ? `${Math.round(pct)}% · ${MB(loaded)}/${MB(total)} MB`
      : `${Math.round(pct)}%`;
  $('progress-fill').style.width = `${pct}%`;
  $('status').textContent = 'Loading model (one time per model)';
}

chrome.storage.session.get(['download', 'lastError'], (items) => {
  if (items.download && items.download.progress != null) {
    showProgress(items.download.progress, items.download.loaded, items.download.total);
  }
  if (items.lastError) {
    $('status').textContent = `Last dictation failed: ${items.lastError}`;
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'kalam:status') return;
  if (msg.status === 'download' && msg.progress != null) {
    showProgress(msg.progress, msg.loaded, msg.total);
    if (msg.model) updateRowProgress(msg.model, msg.progress, msg.loaded, msg.total);
  } else if (msg.status === 'info') {
    $('status').textContent = msg.text;
  } else if (msg.status === 'ready' || msg.status === 'cleaner-ready') {
    $('progress-row').hidden = true;
    renderStatus();
    if (!$('tab-models').hidden) renderModels();
  }
});

// ---------------------------------------------------------------------------
// Models tab: inspect the Transformers.js cache, download, delete
// ---------------------------------------------------------------------------

function fmtBytes(b) {
  return b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
}

async function scanCache() {
  const result = new Map();
  try {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        const meta = MODEL_META.find((m) => req.url.includes(m.id) && (!m.files || m.files.test(req.url)));
        if (!meta) continue;
        const resp = await cache.match(req);
        const len = Number(resp?.headers?.get('content-length')) || 0;
        const cur = result.get(meta.key) || { bytes: 0, files: 0 };
        cur.bytes += len;
        cur.files += 1;
        result.set(meta.key, cur);
      }
    }
  } catch (err) {
    console.warn('[Kalam] cache scan failed:', err);
  }
  return result;
}

async function deleteModel(meta) {
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const req of await cache.keys()) {
      if (req.url.includes(meta.id) && (!meta.files || meta.files.test(req.url))) await cache.delete(req);
    }
  }
}

async function renderModels() {
  const list = $('model-list');
  const cached = await scanCache();
  list.textContent = '';

  for (const m of MODEL_META) {
    const info = cached.get(m.key);
    // Parakeet row only appears while its (now useless) files are still
    // cached, so users can reclaim the space.
    if (m.hiddenUnlessCached && !info) continue;
    // Config/tokenizer files alone are a few MB — require real weights.
    const downloaded = !!info && info.bytes > 30e6;

    const row = document.createElement('div');
    row.className = 'model-row';
    row.dataset.key = m.key;
    row.dataset.id = m.id;

    const main = document.createElement('div');
    main.className = 'mr-main';
    main.innerHTML = `
      <div class="mr-name"></div>
      <div class="mr-desc"></div>
      <div class="mr-progress" hidden>
        <div class="bar"><div class="fill"></div></div>
        <span class="mr-pct"></span>
      </div>`;
    main.querySelector('.mr-name').textContent = m.name;
    main.querySelector('.mr-desc').textContent = `${m.desc} · ${m.size} · ${m.id}`;

    const side = document.createElement('div');
    side.className = 'mr-side';
    const chip = document.createElement('span');
    chip.className = downloaded ? 'chip ok' : 'chip';
    chip.textContent = downloaded ? `On device · ${fmtBytes(info.bytes)}` : 'Not downloaded';
    const btn = document.createElement('button');
    btn.className = 'mr-btn';
    if (m.unavailable && !downloaded) {
      btn.disabled = true;
      btn.textContent = 'Unavailable';
    } else if (m.unavailable && downloaded) {
      // Broken engine but cached files remain deletable to reclaim space.
      btn.dataset.action = 'delete';
      btn.textContent = 'Delete';
    } else {
      btn.dataset.action = downloaded ? 'delete' : 'download';
      btn.textContent = downloaded ? 'Delete' : 'Download';
    }
    side.append(chip, btn);

    row.append(main, side);
    list.appendChild(row);
  }
}

$('model-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button.mr-btn');
  if (!btn) return;
  const row = btn.closest('.model-row');
  const meta = MODEL_META.find((m) => m.key === row.dataset.key);
  if (!meta) return;

  if (btn.dataset.action === 'download') {
    btn.disabled = true;
    btn.textContent = 'Starting…';
    chrome.runtime.sendMessage({ type: 'kalam:preload', model: meta.key }).catch(() => {});
  } else {
    btn.disabled = true;
    await deleteModel(meta);
    renderModels();
  }
});

function updateRowProgress(modelId, pct, loaded, total) {
  // Cohere q4/q4f16 share one repo id: prefer the row whose button was just clicked.
  const rows = [...document.querySelectorAll(`.model-row[data-id="${CSS.escape(modelId)}"]`)];
  const row = rows.find((r) => r.querySelector('.mr-btn')?.disabled) || rows[0];
  if (!row) return;
  const prog = row.querySelector('.mr-progress');
  prog.hidden = false;
  row.querySelector('.fill').style.width = `${pct}%`;
  row.querySelector('.mr-pct').textContent =
    total > 0 ? `${Math.round(pct)}% · ${MB(loaded)}/${MB(total)} MB` : `${Math.round(pct)}%`;
  const btn = row.querySelector('.mr-btn');
  btn.disabled = true;
  btn.textContent = 'Downloading…';
}
