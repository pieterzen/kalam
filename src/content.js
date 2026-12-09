// Kalam content script: hold-to-talk hotkey, status overlay, and transcript
// insertion into the focused editable element.

(() => {
  if (window.__kalamLoaded) return;
  window.__kalamLoaded = true;

  const MIN_HOLD_MS = 250; // releases shorter than this are treated as accidental

  let state = 'idle'; // idle | listening | transcribing
  let target = null;
  let targetDesc = null; // {tag, id, name} — to re-find the field if the page re-renders it
  let lastEditable = null;
  let holdStartedAt = 0;
  let dictationId = null; // ties start/stop/transcript together end to end
  let activeTrigger = null; // 'hotkey' | 'f9' — which key combo started the hold
  let transcribeTimer = null;
  let overlayToken = null; // authenticates cross-frame overlay messages

  function newDictationId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  try {
    chrome.runtime.sendMessage({ type: 'kalam:get-token' }).then(
      (r) => {
        overlayToken = r?.token || null;
      },
      () => {}
    );
  } catch {}

  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email']);

  function isEditable(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(el.type)) return true;
    return !!el.isContentEditable;
  }

  // Slow transcriptions (Gemma polish) give the page time to re-render and
  // replace the focused node — keep tracking the latest editable element.
  window.addEventListener(
    'focusin',
    (e) => {
      if (isEditable(e.target)) lastEditable = e.target;
    },
    true
  );

  console.debug('[Kalam] content script ready');

  // ---------------------------------------------------------------------------
  // Hotkey: configurable hold-to-talk key; F9 always works as a fallback for
  // keyboard setups where the OS/IME intercepts the chosen combo.
  // ---------------------------------------------------------------------------

  let hotkey = 'ctrl+space';
  try {
    chrome.storage.local.get({ hotkey: 'ctrl+space' }, (items) => {
      hotkey = items.hotkey;
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.hotkey) hotkey = changes.hotkey.newValue;
    });
  } catch {}

  function noMods(e) {
    return !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
  }

  function isHotkeyDown(e) {
    if (e.code === 'F9' && noMods(e)) return true; // universal fallback
    switch (hotkey) {
      case 'f8':
        return e.code === 'F8' && noMods(e);
      case 'rctrl':
        return e.code === 'ControlRight' && !e.altKey && !e.metaKey && !e.shiftKey;
      case 'ctrl+shift+space':
        return e.code === 'Space' && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
      case 'f9':
        return false; // already handled by the fallback above
      default: // 'ctrl+space'
        return e.code === 'Space' && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    }
  }

  function onKeyDown(e) {
      if (!isHotkeyDown(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || state !== 'idle') return;

      target = document.activeElement;
      targetDesc = target
        ? { tag: target.tagName, id: target.id || null, name: target.name || null }
        : null;
      state = 'listening';
      holdStartedAt = Date.now();
      dictationId = newDictationId();
      activeTrigger = e.code === 'F9' && hotkey !== 'f9' ? 'f9' : 'hotkey';
      showOverlay('listening');
      if (!send({ type: 'kalam:start', id: dictationId })) {
        state = 'idle';
        showOverlay('error', 'Kalam was updated — refresh this page to dictate here.');
        setTimeout(hideOverlay, 4000);
      }
  }
  window.addEventListener('keydown', onKeyDown, true);

  // Which keyup codes end the hold — depends on what started it, so
  // releasing unrelated keys never truncates a dictation.
  function releaseCodesForActiveHold() {
    if (activeTrigger === 'f9') return ['F9'];
    switch (hotkey) {
      case 'f8':
        return ['F8'];
      case 'f9':
        return ['F9'];
      case 'rctrl':
        return ['ControlRight'];
      case 'ctrl+shift+space':
        return ['Space', 'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight'];
      default: // ctrl+space
        return ['Space', 'ControlLeft', 'ControlRight'];
    }
  }

  function armTranscribeWatchdog() {
    clearTimeout(transcribeTimer);
    transcribeTimer = setTimeout(() => {
      if (state === 'transcribing') {
        state = 'idle';
        showOverlay('error', 'Transcription timed out — try again.');
        setTimeout(hideOverlay, 4000);
      }
    }, 60000);
  }

  function onKeyUp(e) {
      if (state !== 'listening') return;
      if (!releaseCodesForActiveHold().includes(e.code)) return;

      if (Date.now() - holdStartedAt < MIN_HOLD_MS) {
        cancel();
        return;
      }
      state = 'transcribing';
      send({ type: 'kalam:stop', id: dictationId });
      showOverlay('transcribing');
      armTranscribeWatchdog();
  }
  window.addEventListener('keyup', onKeyUp, true);

  window.addEventListener('blur', () => {
    if (state === 'listening') cancel();
  });

  function cancel() {
    state = 'idle';
    send({ type: 'kalam:cancel', id: dictationId });
    hideOverlay();
  }

  // Returns false when the extension context is gone (extension was reloaded
  // after this page loaded) — the page needs a refresh to reconnect.
  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
      return true;
    } catch {
      teardown();
      return false;
    }
  }

  // This script instance is a zombie (extension reloaded). Remove all its
  // listeners and UI so the freshly injected instance owns the page.
  function teardown() {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    setTimeout(() => {
      if (host) host.remove();
      host = null;
    }, 4000);
  }

  // ---------------------------------------------------------------------------
  // Messages from the background router
  // ---------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'kalam:disabled') {
      state = 'idle';
      hideOverlay();
      teardown();
      return;
    }
    if (msg.type === 'kalam:ping') {
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'kalam:transcript') {
      clearTimeout(transcribeTimer);
      if (msg.error) {
        showOverlay('error', errorText(msg.error));
        setTimeout(hideOverlay, 4000);
      } else if (msg.text) {
        insert(msg.text);
      } else {
        showOverlay('error', 'Heard nothing — try again.');
        setTimeout(hideOverlay, 2500);
      }
      state = 'idle';
      target = null;
    } else if (msg.type === 'kalam:status') {
      if (state === 'transcribing') armTranscribeWatchdog(); // progress = still alive
      if (msg.status === 'download') {
        const pct = msg.progress != null ? `${Math.round(msg.progress)}%` : '…';
        const mb =
          msg.total > 0
            ? ` (${Math.round(msg.loaded / 1048576)}/${Math.round(msg.total / 1048576)} MB)`
            : '';
        const which = msg.model ? msg.model.split('/').pop() : 'speech model';
        showOverlay('download', `Loading ${which} ${pct}${mb}`);
      } else if (msg.status === 'info') {
        showOverlay('download', msg.text);
      } else if (msg.status === 'ready' || msg.status === 'cleaner-ready') {
        // Model finished preparing; if no dictation is pending here, the
        // pill has nothing more to say.
        if (state === 'idle') hideOverlay();
      }
    }
  });

  function errorText(err) {
    if (err === 'mic-denied') return 'Microphone access needed — see the tab that just opened.';
    return `Transcription failed: ${err}`;
  }

  // ---------------------------------------------------------------------------
  // Transcript insertion
  // ---------------------------------------------------------------------------

  // The page may have re-rendered and replaced the node since keydown; try
  // to locate its successor by id or name.
  function refindTarget() {
    if (!targetDesc) return null;
    let el = null;
    if (targetDesc.id) el = document.getElementById(targetDesc.id);
    if (!el && targetDesc.name) {
      try {
        el = document.querySelector(
          `${targetDesc.tag.toLowerCase()}[name="${CSS.escape(targetDesc.name)}"]`
        );
      } catch {}
    }
    return isEditable(el) ? el : null;
  }

  function insert(text) {
    const el =
      [
        target && target.isConnected ? target : null,
        refindTarget(),
        lastEditable && lastEditable.isConnected ? lastEditable : null,
        document.activeElement,
      ].find(isEditable) || null;
    const finalText = withSmartSpacing(el, text);

    if (
      el &&
      (el.tagName === 'TEXTAREA' ||
        (el.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(el.type)))
    ) {
      insertIntoField(el, finalText);
      hideOverlay();
    } else if (el && el.isContentEditable) {
      el.focus();
      // insertText ignores newlines in many editors — insert line by line.
      const lines = finalText.split('\n');
      lines.forEach((line, i) => {
        if (i > 0) document.execCommand('insertParagraph');
        if (line) document.execCommand('insertText', false, line);
      });
      hideOverlay();
    } else {
      navigator.clipboard
        .writeText(text)
        .then(() => {
          showOverlay('done', 'Copied to clipboard — press Ctrl+V to paste.');
          setTimeout(hideOverlay, 3500);
        })
        .catch(() => {
          showOverlay('error', 'No text field focused.');
          setTimeout(hideOverlay, 3000);
        });
    }
  }

  // Uses the native value setter so frameworks (React, Vue) see the change.
  function insertIntoField(el, text) {
    if (el.tagName === 'INPUT') {
      text = text.replace(/\n+/g, ' '); // single-line fields can't hold newlines
    }
    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;

    let start = el.value.length;
    let end = start;
    try {
      if (el.selectionStart != null) {
        start = el.selectionStart;
        end = el.selectionEnd;
      }
    } catch {
      // Some input types (email) don't support selection — append instead.
    }

    setter.call(el, el.value.slice(0, start) + text + el.value.slice(end));
    try {
      el.setSelectionRange(start + text.length, start + text.length);
    } catch {}
    el.focus();
    el.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
    );
  }

  function withSmartSpacing(el, text) {
    let before = '';
    try {
      if (el && el.selectionStart != null && typeof el.value === 'string') {
        before = el.value.slice(0, el.selectionStart);
      } else if (el && el.isContentEditable) {
        const sel = el.ownerDocument.getSelection();
        if (sel && sel.rangeCount && sel.anchorNode?.textContent) {
          before = sel.anchorNode.textContent.slice(0, sel.anchorOffset);
        }
      }
    } catch {}
    if (before && !/\s$/.test(before) && !/^[.,!?;:)\]}]/.test(text)) {
      return ' ' + text;
    }
    return text;
  }

  // ---------------------------------------------------------------------------
  // Overlay (shadow DOM so page styles can't interfere)
  // ---------------------------------------------------------------------------

  let host = null;
  let pill = null;

  function ensureOverlay() {
    if (host && host.isConnected) return;
    host = document.createElement('kalam-overlay');
    host.style.cssText =
      'all:initial; position:fixed; z-index:2147483647; bottom:24px; left:50%; transform:translateX(-50%);';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        .pill {
          display: flex; align-items: center; gap: 8px;
          font: 13px/1.4 system-ui, sans-serif;
          background: #1c1c1e; color: #fff;
          padding: 8px 14px; border-radius: 999px;
          box-shadow: 0 4px 16px rgba(0,0,0,.35);
          white-space: nowrap;
        }
        .dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
        .listening .dot { background: #ff453a; animation: pulse 1.2s ease-in-out infinite; }
        .transcribing .dot, .download .dot { background: #0a84ff; animation: pulse 1.2s ease-in-out infinite; }
        .error .dot { background: #ff9f0a; }
        .done .dot { background: #30d158; }
        @keyframes pulse { 50% { opacity: .3; } }
      </style>
      <div class="pill" id="pill"><span class="dot"></span><span id="label"></span></div>`;
    pill = root.getElementById('pill');
    (document.documentElement || document.body).appendChild(host);
  }

  const LABELS = {
    listening: 'Listening… release to insert',
    transcribing: 'Transcribing…',
  };

  // A pill rendered inside a small iframe gets clipped invisible, so frames
  // forward overlay state to the top frame's content script.
  const isTop = window === window.top;

  if (isTop) {
    window.addEventListener('message', (e) => {
      const d = e.data && e.data.__kalamOverlay;
      if (!d) return;
      // Authenticate: only Kalam's own content scripts know the session
      // token (fetched from extension storage, unreadable by pages). This
      // blocks page/iframe scripts from spoofing the trusted pill.
      if (!overlayToken || d.token !== overlayToken) return;
      if (d.action === 'show') showOverlayLocal(String(d.kind || ''), d.message ? String(d.message) : undefined);
      else if (d.action === 'hide') hideOverlayLocal();
    });
  }

  function showOverlay(kind, message) {
    if (!isTop) {
      try {
        window.top.postMessage(
          { __kalamOverlay: { action: 'show', kind, message: message ?? null, token: overlayToken } },
          '*'
        );
        return;
      } catch {}
    }
    showOverlayLocal(kind, message);
  }

  function hideOverlay() {
    if (!isTop) {
      try {
        window.top.postMessage({ __kalamOverlay: { action: 'hide', token: overlayToken } }, '*');
        return;
      } catch {}
    }
    hideOverlayLocal();
  }

  function showOverlayLocal(kind, message) {
    ensureOverlay();
    pill.className = `pill ${kind}`;
    pill.querySelector('#label').textContent = message || LABELS[kind] || '';
    host.style.display = '';
  }

  function hideOverlayLocal() {
    if (host) host.style.display = 'none';
  }
})();
