// Kalam service worker: routes messages between content scripts, the
// offscreen document (mic capture + inference), and the popup.
//
// Callers are tracked per dictation id in chrome.storage.session (the
// service worker can be killed and restarted between start and transcript,
// and multiple tabs can have dictations in flight).

const OFFSCREEN_URL = 'offscreen.html';

let creating = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  if (contexts.length > 0) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['USER_MEDIA'],
        justification:
          'Records microphone audio while the dictation key is held and transcribes it locally on this device.',
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}

// --- Per-dictation caller registry -----------------------------------------

async function rememberCaller(sender, id) {
  if (!id) return;
  const { callers = {} } = await chrome.storage.session.get('callers');
  callers[id] = { tabId: sender.tab?.id ?? null, frameId: sender.frameId ?? null };
  const keys = Object.keys(callers);
  while (keys.length > 8) delete callers[keys.shift()];
  await chrome.storage.session.set({ callers });
}

async function takeCaller(id) {
  const { callers = {} } = await chrome.storage.session.get('callers');
  if (id && callers[id]) {
    const c = callers[id];
    delete callers[id];
    await chrome.storage.session.set({ callers });
    return c;
  }
  return null;
}

async function latestCaller() {
  const { callers = {} } = await chrome.storage.session.get('callers');
  const keys = Object.keys(callers);
  return keys.length ? callers[keys[keys.length - 1]] : null;
}

async function hasCallers() {
  const { callers = {} } = await chrome.storage.session.get('callers');
  return Object.keys(callers).length > 0;
}

async function forwardTo(caller, msg) {
  if (!caller || caller.tabId == null) return;
  const opts = caller.frameId != null ? { frameId: caller.frameId } : {};
  try {
    await chrome.tabs.sendMessage(caller.tabId, msg, opts);
  } catch {
    // Tab or frame is gone; nothing to do.
  }
}

// --- Offscreen delivery with real ACK ---------------------------------------
// The offscreen listener responds {ok:true} to kalam:offscreen-* messages.
// A resolved sendMessage WITHOUT that ack means some other extension page
// (e.g. the popup) received it but the offscreen listener isn't up yet.

async function toOffscreen(msg, attempt = 0) {
  try {
    const resp = await chrome.runtime.sendMessage(msg);
    if (resp && resp.ok) {
      if (attempt > 0) dbg(`${msg.type} acked after ${attempt} retries`);
      return;
    }
    if (attempt === 0) dbg(`${msg.type} no ack (resp=${JSON.stringify(resp)})`);
  } catch (err) {
    if (attempt === 0) dbg(`${msg.type} send error: ${err?.message || err}`);
  }
  if (attempt < 10) {
    await new Promise((r) => setTimeout(r, 150));
    return toOffscreen(msg, attempt + 1);
  }
  dbg(`${msg.type} NEVER ACKED`);
  console.warn('[Kalam] offscreen never acked', msg.type);
}

// Dictation control messages MUST reach the offscreen document in order —
// the start path is slower (storage reads, offscreen boot, ack retries), so
// without a FIFO a quick release lets stop overtake start and the dictation
// is silently lost.
let dictationChain = Promise.resolve();
function chainDictationOp(fn) {
  dictationChain = dictationChain.then(fn, (err) => {
    dbg(`chain op failed: ${err?.message || err}`);
  });
  return dictationChain;
}

// Lightweight persistent trace for diagnosing message-flow issues; read it
// via chrome.storage.session.get('debugLog').
async function dbg(note) {
  try {
    // storage.local (not session): the trace must survive browser restarts
    // so failed sessions can be post-mortemed.
    const { debugLog = [] } = await chrome.storage.local.get('debugLog');
    debugLog.push(`${new Date().toISOString().slice(11, 23)} ${note}`);
    await chrome.storage.local.set({ debugLog: debugLog.slice(-50) });
  } catch {}
}

// --- Overlay bridge token ----------------------------------------------------
// Content scripts authenticate cross-frame overlay postMessages with a
// session token pages cannot read.

async function ensureOverlayToken() {
  const { overlayToken } = await chrome.storage.session.get('overlayToken');
  if (overlayToken) return overlayToken;
  const token = crypto.randomUUID();
  await chrome.storage.session.set({ overlayToken: token });
  return token;
}

// --- Settings ----------------------------------------------------------------

const SETTINGS_DEFAULTS = { model: 'auto', language: 'auto', cleanup: 'off' };

function isTooSlow(perf) {
  return perf.ms > Math.max(4000, 2500 * (perf.audioSec || 0));
}

async function getEffectiveConfig() {
  const items = await chrome.storage.local.get({
    ...SETTINGS_DEFAULTS,
    autoPrefersBase: false,
  });
  const config = { model: items.model, language: items.language, cleanup: items.cleanup };
  if (config.model === 'auto' && items.autoPrefersBase) {
    // Give turbo one fresh chance per browser session — a single slow run
    // (busy GPU, battery throttle) shouldn't demote Auto forever.
    const { turboRetried } = await chrome.storage.session.get({ turboRetried: false });
    if (turboRetried) {
      config.model = 'base';
    } else {
      await chrome.storage.session.set({ turboRetried: true });
    }
  }
  return config;
}

// Per-site opt-in: the content script is registered only for origins the user
// granted (optional_host_permissions), never for all sites.
async function syncContentScripts() {
  const { origins = [] } = await chrome.permissions.getAll();
  const matches = origins.filter((o) => /^(https?|\*):/.test(o));
  const exists = (await chrome.scripting.getRegisteredContentScripts({ ids: ['kalam'] })).length > 0;
  if (!matches.length) {
    if (exists) await chrome.scripting.unregisterContentScripts({ ids: ['kalam'] });
    return;
  }
  const script = {
    id: 'kalam',
    js: ['content.js'],
    matches,
    allFrames: true,
    matchOriginAsFallback: true,
    runAt: 'document_idle',
    persistAcrossSessions: true,
  };
  if (exists) await chrome.scripting.updateContentScripts([script]);
  else await chrome.scripting.registerContentScripts([script]);
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureOverlayToken();
  await syncContentScripts();
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'kalam-allow', title: 'Allow Kalam on this site', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'kalam-revoke', title: 'Remove Kalam access for this site', contexts: ['action'] });
  });
});

// Toolbar-icon right-click menu. The click is a user gesture, so permissions.request() is allowed.
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!/^https?:/.test(tab?.url || '')) return;
  const { protocol, hostname } = new URL(tab.url);
  const origins = [`${protocol}//${hostname}/*`];
  if (info.menuItemId === 'kalam-revoke') {
    await chrome.permissions.remove({ origins });
  } else if (await chrome.permissions.request({ origins })) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content.js'] });
  }
});

chrome.runtime.onStartup.addListener(() => syncContentScripts());
chrome.permissions.onAdded.addListener(() => syncContentScripts());
chrome.permissions.onRemoved.addListener(() => syncContentScripts());

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'kalam:get-token') {
    ensureOverlayToken().then((token) => sendResponse({ token }));
    return true; // async response
  }

  (async () => {
    switch (msg.type) {
      // --- from content script ---
      case 'kalam:debug':
        dbg(`[off] ${msg.note}`);
        break;
      case 'kalam:start': {
        // A script left over in a tab after the site was disabled must stay inert.
        const { protocol, hostname } = new URL(sender.url);
        if (!(await chrome.permissions.contains({ origins: [`${protocol}//${hostname}/*`] }))) {
          chrome.tabs.sendMessage(sender.tab.id, { type: 'kalam:disabled' }, { frameId: sender.frameId }).catch(() => {});
          break;
        }
        dbg(`start ${msg.id}`);
        await rememberCaller(sender, msg.id);
        chainDictationOp(async () => {
          await ensureOffscreen();
          dbg('offscreen ensured');
          await toOffscreen({
            type: 'kalam:offscreen-start',
            config: await getEffectiveConfig(),
            id: msg.id,
          });
        });
        break;
      }
      case 'kalam:stop':
        chainDictationOp(() => toOffscreen({ type: 'kalam:offscreen-stop', id: msg.id }));
        break;
      case 'kalam:cancel':
        chainDictationOp(() => toOffscreen({ type: 'kalam:offscreen-cancel', id: msg.id }));
        break;

      // From the popup: download/prepare a model now (msg.model overrides the
      // configured one; 'gemma' targets the cleanup model).
      case 'kalam:preload': {
        await ensureOffscreen();
        if (msg.model === 'gemma') {
          toOffscreen({ type: 'kalam:offscreen-preload-cleaner' });
          break;
        }
        const config = await getEffectiveConfig();
        if (msg.model) config.model = msg.model;
        toOffscreen({ type: 'kalam:offscreen-preload', config });
        break;
      }

      // --- from offscreen document ---
      case 'kalam:status':
        if (msg.status === 'ready' || msg.status === 'cleaner-ready') {
          if (msg.status === 'ready') {
            chrome.storage.local.set({ lastDevice: msg.device, lastModel: msg.model, lastDtype: msg.dtype });
          }
          chrome.storage.session.remove(['download', 'lastError']);
        } else if (msg.status === 'download') {
          // Persist so the popup can show progress even if opened mid-download.
          chrome.storage.session.set({
            download: {
              progress: msg.progress,
              loaded: msg.loaded,
              total: msg.total,
              model: msg.model,
            },
          });
        }
        // Only paint page overlays while a dictation is actually pending —
        // popup-initiated downloads shouldn't spam the last-dictated tab.
        if (await hasCallers()) {
          await forwardTo(await latestCaller(), msg);
        }
        break;

      case 'kalam:transcript': {
        if (msg.error) {
          chrome.storage.session.set({ lastError: msg.error });
        } else if (msg.ms != null) {
          const perf = {
            ms: msg.ms,
            audioSec: msg.audioSec,
            device: msg.device,
            model: msg.model,
          };
          chrome.storage.local.set({
            lastPerf: perf,
            // A successful recording proves mic permission is granted.
            micGranted: true,
          });
          if (/turbo/.test(perf.model || '')) {
            const { autoPrefersBase } = await chrome.storage.local.get({
              autoPrefersBase: false,
            });
            if (isTooSlow(perf) && !autoPrefersBase) {
              chrome.storage.local.set({ autoPrefersBase: true });
              chrome.runtime
                .sendMessage({
                  type: 'kalam:status',
                  status: 'info',
                  text: 'Turbo is slow on this device — Auto will use Whisper Base from now on.',
                })
                .catch(() => {});
            } else if (!isTooSlow(perf) && autoPrefersBase) {
              // Turbo ran fine (e.g. new GPU/driver) — let Auto use it again.
              chrome.storage.local.set({ autoPrefersBase: false });
            }
          }
          chrome.storage.session.remove('lastError');
        }
        const caller = (await takeCaller(msg.id)) || (await latestCaller());
        await forwardTo(caller, msg);
        break;
      }

      case 'kalam:mic-denied': {
        chrome.storage.local.set({ micGranted: false });
        const caller = (await takeCaller(msg.id)) || (await latestCaller());
        await forwardTo(caller, { type: 'kalam:transcript', error: 'mic-denied', id: msg.id });
        // Focus an existing permission tab instead of stacking duplicates.
        const url = chrome.runtime.getURL('permission.html');
        const existing = await chrome.tabs.query({ url });
        if (existing.length && existing[0].id != null) {
          chrome.tabs.update(existing[0].id, { active: true });
        } else {
          chrome.tabs.create({ url });
        }
        break;
      }
    }
  })();
  return false;
});
