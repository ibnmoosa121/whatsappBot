(() => {
  const loginView = document.getElementById('login-view');
  const appView = document.getElementById('app-view');
  const loginForm = document.getElementById('login-form');
  const passwordInput = document.getElementById('password-input');
  const loginError = document.getElementById('login-error');
  const loginBtn = document.getElementById('login-btn');

  const waDot = document.getElementById('wa-dot');
  const waStatusText = document.getElementById('wa-status-text');
  const modelCaption = document.getElementById('model-caption');
  const refreshBtn = document.getElementById('refresh-btn');
  const logoutBtn = document.getElementById('logout-btn');

  const messagesList = document.getElementById('messages-list');
  const emptyHints = document.getElementById('empty-chat-hints');
  const chatForm = document.getElementById('chat-form');
  const chatInput = document.getElementById('chat-input');
  const sendBtn = document.getElementById('send-btn');
  const clearChatBtn = document.getElementById('clear-chat-btn');

  const qrCard = document.getElementById('qr-card');
  const qrImg = document.getElementById('qr-img');
  const awayToggle = document.getElementById('away-toggle');
  const awayDelay = document.getElementById('away-delay');
  const awayNote = document.getElementById('away-note');
  const saveAwayBtn = document.getElementById('save-away-btn');
  const allowForm = document.getElementById('allow-contact-form');
  const allowTargetInput = document.getElementById('allow-target-input');
  const allowInstructionsInput = document.getElementById('allow-instructions-input');
  const contactsDatalist = document.getElementById('known-contacts-datalist');
  const ambiguousBox = document.getElementById('ambiguous-box');
  const allowedList = document.getElementById('allowed-list');

  const awayLogCount = document.getElementById('away-log-count');
  const awayLogsList = document.getElementById('away-logs-list');
  const ledgerCount = document.getElementById('ledger-count');
  const ledgersList = document.getElementById('ledgers-list');
  const memoryCount = document.getElementById('memory-count');
  const memoriesList = document.getElementById('memories-list');
  const serverMeta = document.getElementById('server-meta');
  const toastEl = document.getElementById('toast');

  const paneChat = document.getElementById('pane-chat');
  const paneControls = document.getElementById('pane-controls');
  const navTabs = document.querySelectorAll('.nav-tab');

  let pollTimer = null;
  let isSending = false;
  let toastTimer = null;
  let primaryModel = '';

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Safe WhatsApp-style formatter (escapes raw HTML first)
  function formatMessageHtml(text) {
    let html = escapeHtml(text);
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    html = html.replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
    html = html.replace(/_([^_\n]+)_/g, '<em>$1</em>');
    html = html.replace(/\n/g, '<br>');
    return html;
  }

  function formatTime(tsOrIso) {
    if (!tsOrIso) return '';
    const d = new Date(tsOrIso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatUptime(sec) {
    const s = Number(sec || 0);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${remM}m`;
  }

  async function api(url, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    };
    const res = await fetch(url, opts);
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (res.status === 401 && url !== '/api/auth/login') {
      enterLockedState();
      throw new Error('Session expired. Please sign in again.');
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function enterLockedState() {
    clearInterval(pollTimer);
    pollTimer = null;
    appView.classList.add('hidden');
    loginView.classList.remove('hidden');
    passwordInput.value = '';
    setTimeout(() => passwordInput.focus(), 50);
  }

  async function enterAppState() {
    loginView.classList.add('hidden');
    appView.classList.remove('hidden');
    await Promise.all([loadChatHistory(), loadDashboard()]);
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!document.hidden) loadDashboard().catch(() => {});
    }, 15000);
  }

  function appendMessageBubble({ role, content, ts, id, model }) {
    emptyHints.classList.add('hidden');
    const row = document.createElement('div');
    row.className = `msg-row ${role === 'user' ? 'user' : 'assistant'}`;
    if (id) row.id = id;

    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (content === '__TYPING__') {
      bubble.innerHTML = '<div class="typing-dots"><span></span><span></span><span></span></div>';
    } else {
      bubble.innerHTML = formatMessageHtml(content);
    }
    row.appendChild(bubble);

    if (ts || model) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      const parts = [];
      if (ts) parts.push(formatTime(ts));
      if (role !== 'user' && model) {
        const shortModel = String(model).split('/').pop();
        const isFallback = primaryModel && model !== primaryModel && model !== 'calculator';
        parts.push(isFallback ? `${shortModel} (fallback)` : shortModel);
      }
      meta.textContent = parts.join(' · ');
      row.appendChild(meta);
    }

    messagesList.appendChild(row);
    messagesList.scrollTop = messagesList.scrollHeight;
    return row;
  }

  async function loadChatHistory() {
    const data = await api('/api/chat/history');
    messagesList.innerHTML = '';
    const msgs = data.messages || [];
    if (msgs.length === 0) {
      emptyHints.classList.remove('hidden');
    } else {
      emptyHints.classList.add('hidden');
      for (const m of msgs) {
        appendMessageBubble(m);
      }
    }
  }

  function renderDashboard(data) {
    const wa = data.whatsapp || {};
    if (wa.model) primaryModel = wa.model;
    waDot.className = `status-dot ${wa.connected ? 'online' : 'warn'}`;
    waStatusText.textContent = wa.connected
      ? `WhatsApp online · ${wa.ramMB} MB`
      : wa.status === 'awaiting_qr'
        ? 'WhatsApp awaiting QR scan'
        : 'WhatsApp connecting...';
    modelCaption.textContent = `Model: ${wa.model || 'Groq AI'}`;
    serverMeta.textContent = `RAM ${wa.ramMB || 0} MB · Uptime ${formatUptime(wa.uptimeSeconds)}`;

    if (!wa.connected && wa.qr) {
      qrCard.classList.remove('hidden');
      qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(wa.qr)}`;
    } else {
      qrCard.classList.add('hidden');
    }

    // Contacts datalist (DMs first, then groups)
    const contacts = data.contacts || [];
    contactsDatalist.innerHTML = '';
    const sortedContacts = [...contacts].sort((a, b) => Number(a.isGroup) - Number(b.isGroup));
    for (const c of sortedContacts) {
      if (!c.name) continue;
      const opt = document.createElement('option');
      opt.value = c.name;
      opt.label = c.isGroup ? `${c.name} (Group)` : c.name;
      contactsDatalist.appendChild(opt);
    }

    // Away Mode settings (don't overwrite note input while user is actively typing in it)
    const away = data.away || { enabled: false, defaultDelaySeconds: 120, globalNote: '', chats: [], pendingNames: [] };
    awayToggle.checked = Boolean(away.enabled);
    if (document.activeElement !== awayDelay) {
      const delayVal = String(away.defaultDelaySeconds || 120);
      if ([...awayDelay.options].some((o) => o.value === delayVal)) {
        awayDelay.value = delayVal;
      } else {
        const customOpt = document.createElement('option');
        customOpt.value = delayVal;
        customOpt.textContent = `${delayVal}s`;
        awayDelay.appendChild(customOpt);
        awayDelay.value = delayVal;
      }
    }
    if (document.activeElement !== awayNote) {
      awayNote.value = away.globalNote || '';
    }

    // Allowed contacts list
    allowedList.innerHTML = '';
    const activeChats = (away.chats || []).filter((c) => c.enabled);
    const pending = away.pendingNames || [];
    if (activeChats.length === 0 && pending.length === 0) {
      allowedList.innerHTML = '<p class="muted small">No contacts allowed yet — completely silent.</p>';
    } else {
      for (const c of activeChats) {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(c.chatName || c.chatId)}</span>
              <span class="badge badge-ok">Active</span>
            </div>
            <div class="item-sub">
              Wait ${c.delaySeconds || away.defaultDelaySeconds}s · ${c.totalAutoReplies || 0} auto-replies
              ${c.instructions ? `<br>Note: ${escapeHtml(c.instructions)}` : ''}
            </div>
          </div>
          <button type="button" class="btn btn-danger-ghost" data-remove-away="${escapeHtml(c.chatId)}">Remove</button>
        `;
        allowedList.appendChild(row);
      }
      for (const p of pending) {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(p.name)}</span>
              <span class="badge badge-warn">Pending first msg</span>
            </div>
            <div class="item-sub">${p.instructions ? escapeHtml(p.instructions) : 'Auto-links on their next message'}</div>
          </div>
          <button type="button" class="btn btn-danger-ghost" data-remove-away="${escapeHtml(p.name)}">Remove</button>
        `;
        allowedList.appendChild(row);
      }
    }

    // Away logs
    const logs = data.awayLogs || [];
    awayLogCount.textContent = String(logs.length);
    awayLogsList.innerHTML = '';
    if (logs.length === 0) {
      awayLogsList.innerHTML = '<p class="muted small">No away auto-replies sent yet.</p>';
    } else {
      for (const l of logs.slice(0, 12)) {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(l.chatName)}</span>
              ${l.urgent ? '<span class="badge badge-urgent">Urgent</span>' : ''}
              <span class="muted small">${formatTime(l.time)}</span>
            </div>
            <div class="item-sub"><strong>They:</strong> ${escapeHtml(l.incoming)}</div>
            <div class="item-sub"><strong>Replied:</strong> ${escapeHtml(l.reply)}</div>
          </div>
        `;
        awayLogsList.appendChild(row);
      }
    }

    // Ledgers
    const ledgers = data.ledgers || [];
    ledgerCount.textContent = String(ledgers.length);
    ledgersList.innerHTML = '';
    if (ledgers.length === 0) {
      ledgersList.innerHTML = '<p class="muted small">No tracked group ledgers yet.</p>';
    } else {
      for (const g of ledgers) {
        const mode = g.enabled ? (g.autoReply ? 'Auto-reply' : 'Silent') : 'Off';
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <div class="item-main">
            <div class="item-title">
              <span>${escapeHtml(g.chatName)}</span>
              <span class="badge ${g.enabled ? 'badge-ok' : ''}">${mode}</span>
            </div>
            <div class="item-sub mono">${Number(g.balance || 0).toLocaleString()} ${escapeHtml(g.currency || '')} · ${g.entryCount} entries</div>
          </div>
        `;
        ledgersList.appendChild(row);
      }
    }

    // Memories
    const mems = data.memories || [];
    memoryCount.textContent = String(mems.length);
    memoriesList.innerHTML = '';
    if (mems.length === 0) {
      memoriesList.innerHTML = '<p class="muted small">No saved memories yet.</p>';
    } else {
      for (const m of mems) {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <div class="item-main">
            <div class="item-sub" style="color: var(--text); margin-top: 0;">${escapeHtml(m.fact)}</div>
          </div>
          <button type="button" class="btn btn-danger-ghost" data-del-mem="${m.index}">Delete</button>
        `;
        memoriesList.appendChild(row);
      }
    }
  }

  async function loadDashboard() {
    const data = await api('/api/dashboard');
    renderDashboard(data);
  }

  async function sendMessage(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed || isSending) return;
    isSending = true;
    sendBtn.disabled = true;

    appendMessageBubble({ role: 'user', content: trimmed, ts: Date.now() });
    chatInput.value = '';
    autoResizeTextarea();

    const typingRow = appendMessageBubble({ role: 'assistant', content: '__TYPING__', id: 'typing-row' });

    try {
      const data = await api('/api/chat/send', {
        method: 'POST',
        body: JSON.stringify({ message: trimmed })
      });
      typingRow.remove();
      appendMessageBubble({
        role: 'assistant',
        content: data.reply,
        ts: data.ts || Date.now(),
        model: data.model || ''
      });
      loadDashboard().catch(() => {});
    } catch (err) {
      typingRow.remove();
      appendMessageBubble({ role: 'assistant', content: `⚠️ ${err.message}`, ts: Date.now() });
    } finally {
      isSending = false;
      sendBtn.disabled = false;
      chatInput.focus();
    }
  }

  function autoResizeTextarea() {
    chatInput.style.height = 'auto';
    chatInput.style.height = `${Math.min(chatInput.scrollHeight, 130)}px`;
  }

  // --- Event Listeners ---

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.classList.add('hidden');
    loginBtn.disabled = true;
    loginBtn.textContent = 'Unlocking...';
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password: passwordInput.value })
      });
      await enterAppState();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.classList.remove('hidden');
      passwordInput.select();
    } finally {
      loginBtn.disabled = false;
      loginBtn.textContent = 'Unlock';
    }
  });

  logoutBtn.addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    enterLockedState();
  });

  refreshBtn.addEventListener('click', async () => {
    try {
      await loadDashboard();
      showToast('Refreshed');
    } catch (err) {
      showToast(err.message);
    }
  });

  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage(chatInput.value);
  });

  chatInput.addEventListener('input', autoResizeTextarea);

  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage(chatInput.value);
    }
  });

  clearChatBtn.addEventListener('click', async () => {
    if (!confirm('Clear this web chat conversation? (Your saved memories, ledgers, and Away settings stay untouched.)')) {
      return;
    }
    try {
      await api('/api/chat/clear', { method: 'POST' });
      messagesList.innerHTML = '';
      emptyHints.classList.remove('hidden');
      showToast('Chat cleared');
    } catch (err) {
      showToast(err.message);
    }
  });

  emptyHints.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip && chip.dataset.prompt) {
      sendMessage(chip.dataset.prompt);
    }
  });

  awayToggle.addEventListener('change', async () => {
    try {
      await api('/api/away/global', {
        method: 'POST',
        body: JSON.stringify({ enabled: awayToggle.checked })
      });
      showToast(awayToggle.checked ? 'Away Mode ON' : 'Away Mode paused');
    } catch (err) {
      awayToggle.checked = !awayToggle.checked;
      showToast(err.message);
    }
  });

  saveAwayBtn.addEventListener('click', async () => {
    try {
      await api('/api/away/global', {
        method: 'POST',
        body: JSON.stringify({
          defaultDelaySeconds: parseInt(awayDelay.value, 10),
          globalNote: awayNote.value.trim()
        })
      });
      showToast('Away settings saved');
      await loadDashboard();
    } catch (err) {
      showToast(err.message);
    }
  });

  async function submitAllowTarget(targetChat, instructions) {
    const res = await api('/api/away/allow', {
      method: 'POST',
      body: JSON.stringify({ targetChat, instructions })
    });
    if (res.ambiguous && Array.isArray(res.matches)) {
      ambiguousBox.classList.remove('hidden');
      ambiguousBox.innerHTML = `
        <p>Multiple matches found — tap the exact one:</p>
        <div class="ambiguous-btns">
          ${res.matches
            .map(
              (m) =>
                `<button type="button" class="btn btn-secondary btn-sm" data-pick-jid="${escapeHtml(m.chatId)}">${escapeHtml(m.name)}${m.isGroup ? ' (Group)' : ''}</button>`
            )
            .join('')}
        </div>
      `;
      return;
    }
    ambiguousBox.classList.add('hidden');
    allowTargetInput.value = '';
    allowInstructionsInput.value = '';
    showToast(res.pending ? 'Added (will link on their next message)' : 'Contact allowed for Away Mode');
    await loadDashboard();
  }

  allowForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await submitAllowTarget(allowTargetInput.value.trim(), allowInstructionsInput.value.trim());
    } catch (err) {
      showToast(err.message);
    }
  });

  ambiguousBox.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-pick-jid]');
    if (!btn) return;
    try {
      await submitAllowTarget(btn.dataset.pickJid, allowInstructionsInput.value.trim());
    } catch (err) {
      showToast(err.message);
    }
  });

  allowedList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-remove-away]');
    if (!btn) return;
    try {
      await api('/api/away/remove', {
        method: 'POST',
        body: JSON.stringify({ target: btn.dataset.removeAway })
      });
      showToast('Contact removed');
      await loadDashboard();
    } catch (err) {
      showToast(err.message);
    }
  });

  memoriesList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-del-mem]');
    if (!btn) return;
    try {
      await api(`/api/memories/${btn.dataset.delMem}`, { method: 'DELETE' });
      showToast('Memory deleted');
      await loadDashboard();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Mobile Tab Switcher
  navTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab;
      navTabs.forEach((t) => t.classList.toggle('active', t === tab));
      paneChat.classList.toggle('active', target === 'chat');
      paneControls.classList.toggle('active', target === 'controls');
      if (target === 'controls') loadDashboard().catch(() => {});
    });
  });

  // Boot
  (async () => {
    try {
      const status = await api('/api/auth/status');
      if (status.authenticated) {
        await enterAppState();
      } else {
        enterLockedState();
      }
    } catch {
      enterLockedState();
    }
  })();
})();
