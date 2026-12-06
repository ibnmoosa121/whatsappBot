const fs = require('fs');
const path = require('path');
const { roundClean } = require('./calculator');

class MemoryStore {
    constructor(dataDir) {
        this.dataDir = dataDir;
        this.configFile = path.join(dataDir, 'assistant_config.json');
        this.historyFile = path.join(dataDir, 'chat_history.json');
        this.memoriesFile = path.join(dataDir, 'memories.json');
        this.ledgersFile = path.join(dataDir, 'ledgers.json');
        this.recentMessagesFile = path.join(dataDir, 'recent_messages.json');
        this.awayConfigFile = path.join(dataDir, 'away_config.json');
        this.awayLogsFile = path.join(dataDir, 'away_logs.json');
        this.knownChatsFile = path.join(dataDir, 'known_chats.json');
        this.ownerStylesFile = path.join(dataDir, 'owner_styles.json');

        fs.mkdirSync(dataDir, { recursive: true });

        this.config = this._loadJson(this.configFile, { assistantChats: [] });
        if (!Array.isArray(this.config.assistantChats)) {
            this.config.assistantChats = [];
        }

        this.history = this._loadJson(this.historyFile, {});
        if (!this.history || typeof this.history !== 'object' || Array.isArray(this.history)) {
            this.history = {};
        }

        this.memories = this._loadJson(this.memoriesFile, []);
        if (!Array.isArray(this.memories)) {
            this.memories = [];
        }

        this.ledgers = this._loadJson(this.ledgersFile, {});
        if (!this.ledgers || typeof this.ledgers !== 'object' || Array.isArray(this.ledgers)) {
            this.ledgers = {};
        }

        this.recentMessages = this._loadJson(this.recentMessagesFile, {});
        if (!this.recentMessages || typeof this.recentMessages !== 'object' || Array.isArray(this.recentMessages)) {
            this.recentMessages = {};
        }
        this._recentSaveTimer = null;

        this.awayConfig = this._loadJson(this.awayConfigFile, null);
        if (!this.awayConfig || typeof this.awayConfig !== 'object' || Array.isArray(this.awayConfig)) {
            this.awayConfig = {
                enabled: true,
                defaultDelaySeconds: 120,
                maxConsecutiveReplies: 3,
                globalNote: '',
                chats: {},
                pendingNames: []
            };
        }
        if (typeof this.awayConfig.enabled !== 'boolean') this.awayConfig.enabled = true;
        if (!Number.isFinite(Number(this.awayConfig.defaultDelaySeconds))) this.awayConfig.defaultDelaySeconds = 120;
        if (!Number.isFinite(Number(this.awayConfig.maxConsecutiveReplies))) this.awayConfig.maxConsecutiveReplies = 3;
        if (typeof this.awayConfig.globalNote !== 'string') this.awayConfig.globalNote = '';
        if (!this.awayConfig.chats || typeof this.awayConfig.chats !== 'object' || Array.isArray(this.awayConfig.chats)) {
            this.awayConfig.chats = {};
        }
        if (!Array.isArray(this.awayConfig.pendingNames)) {
            this.awayConfig.pendingNames = [];
        }

        this.knownChats = this._loadJson(this.knownChatsFile, {});
        if (!this.knownChats || typeof this.knownChats !== 'object' || Array.isArray(this.knownChats)) {
            this.knownChats = {};
        }
        this._knownChatsSaveTimer = null;
        this._seedKnownChatsFromRecent();

        this.awayLogs = this._loadJson(this.awayLogsFile, []);
        if (!Array.isArray(this.awayLogs)) {
            this.awayLogs = [];
        }

        this.ownerStyles = this._loadJson(this.ownerStylesFile, {});
        if (!this.ownerStyles || typeof this.ownerStyles !== 'object' || Array.isArray(this.ownerStyles)) {
            this.ownerStyles = {};
        }
        this._ownerStylesSaveTimer = null;
        this._seedOwnerStylesFromRecent();

        // Optional env-configured dedicated assistant chats (comma-separated chat IDs)
        this.envAssistantChats = new Set(
            (process.env.ASSISTANT_CHATS || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
        );
    }

    _loadJson(filePath, fallback) {
        if (!fs.existsSync(filePath)) return fallback;
        try {
            const raw = fs.readFileSync(filePath, 'utf8');
            return JSON.parse(raw);
        } catch (err) {
            console.error(`Error loading ${path.basename(filePath)}:`, err.message);
            return fallback;
        }
    }

    _saveJson(filePath, data) {
        try {
            const tmpPath = `${filePath}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
            fs.renameSync(tmpPath, filePath);
        } catch (err) {
            // Fallback direct write if atomic rename fails on a mounted volume
            try {
                fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
            } catch (writeErr) {
                console.error(`Error saving ${path.basename(filePath)}:`, writeErr.message);
            }
        }
    }

    // --- Dedicated Assistant Chat Management ---

    isAssistantChat(chatId) {
        return this.envAssistantChats.has(chatId) || this.config.assistantChats.includes(chatId);
    }

    addAssistantChat(chatId) {
        if (!this.config.assistantChats.includes(chatId)) {
            this.config.assistantChats.push(chatId);
            this._saveJson(this.configFile, this.config);
            return true;
        }
        return false;
    }

    removeAssistantChat(chatId) {
        const before = this.config.assistantChats.length;
        this.config.assistantChats = this.config.assistantChats.filter((id) => id !== chatId);
        if (this.config.assistantChats.length !== before) {
            this._saveJson(this.configFile, this.config);
            return true;
        }
        return false;
    }

    getAssistantChats() {
        return Array.from(new Set([...this.envAssistantChats, ...this.config.assistantChats]));
    }

    // --- Short-Term Conversation History (Per Chat) ---

    getHistory(chatId, maxMessages = 20, maxChars = 10000) {
        const entries = this.history[chatId] || [];
        const recent = entries.slice(-maxMessages);

        // Trim from oldest if total character count exceeds safe prompt budget
        const selected = [];
        let totalChars = 0;
        for (let i = recent.length - 1; i >= 0; i--) {
            const msg = recent[i];
            const len = (msg.content || '').length;
            if (selected.length > 0 && totalChars + len > maxChars) {
                break;
            }
            selected.unshift({ role: msg.role, content: msg.content });
            totalChars += len;
        }
        return selected;
    }

    getHistoryEntries(chatId, limit = 40) {
        const entries = this.history[chatId] || [];
        return entries.slice(-limit).map((m) => ({
            role: m.role,
            content: m.content,
            ts: m.ts || 0
        }));
    }

    appendHistory(chatId, role, content) {
        if (!this.history[chatId]) {
            this.history[chatId] = [];
        }
        this.history[chatId].push({
            role,
            content,
            ts: Date.now()
        });

        // Cap stored history per chat on disk to keep file size lean
        const maxStored = parseInt(process.env.MAX_STORED_HISTORY || '40', 10);
        if (this.history[chatId].length > maxStored) {
            this.history[chatId] = this.history[chatId].slice(-maxStored);
        }

        this._saveJson(this.historyFile, this.history);
    }

    clearHistory(chatId) {
        if (this.history[chatId]) {
            delete this.history[chatId];
            this._saveJson(this.historyFile, this.history);
            return true;
        }
        return false;
    }

    // --- Long-Term Personal Memory (Global Across Chats) ---

    getMemories() {
        return this.memories;
    }

    addMemory(fact, category = 'general') {
        const cleaned = String(fact || '').trim();
        if (!cleaned) return { saved: false, reason: 'Empty memory' };

        const normalized = cleaned.toLowerCase().replace(/\s+/g, ' ');
        const existing = this.memories.find(
            (m) => m.fact.toLowerCase().replace(/\s+/g, ' ') === normalized
        );
        if (existing) {
            return { saved: false, duplicate: true, memory: existing };
        }

        const memory = {
            id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            fact: cleaned,
            category: String(category || 'general').trim().toLowerCase(),
            createdAt: new Date().toISOString()
        };

        this.memories.push(memory);

        // Cap at 100 memories to keep prompts fast and within free-tier TPM limits
        const maxMemories = parseInt(process.env.MAX_MEMORIES || '100', 10);
        if (this.memories.length > maxMemories) {
            this.memories = this.memories.slice(-maxMemories);
        }

        this._saveJson(this.memoriesFile, this.memories);
        return { saved: true, memory };
    }

    deleteMemoryByIndex(oneBasedIndex) {
        const idx = oneBasedIndex - 1;
        if (idx < 0 || idx >= this.memories.length) {
            return null;
        }
        const [removed] = this.memories.splice(idx, 1);
        this._saveJson(this.memoriesFile, this.memories);
        return removed;
    }

    deleteMemoryByQuery(query) {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return [];

        const words = q.split(/\s+/).filter((w) => w.length >= 2);
        const removed = [];
        const kept = [];

        for (const m of this.memories) {
            const text = m.fact.toLowerCase();
            const directMatch = text.includes(q);
            const wordMatch =
                words.length > 0 && words.every((w) => text.includes(w));

            if (directMatch || wordMatch) {
                removed.push(m);
            } else {
                kept.push(m);
            }
        }

        if (removed.length > 0) {
            this.memories = kept;
            this._saveJson(this.memoriesFile, this.memories);
        }
        return removed;
    }

    clearAllMemories() {
        const count = this.memories.length;
        this.memories = [];
        this._saveJson(this.memoriesFile, this.memories);
        return count;
    }

    // --- Per-Chat Accountant Ledgers ---

    _ensureLedger(chatId) {
        if (!this.ledgers[chatId]) {
            this.ledgers[chatId] = {
                chatName: '',
                enabled: false,
                autoReply: true,
                reactEmoji: '',
                currency: '',
                rules: [],
                balance: 0,
                entries: []
            };
        }
        return this.ledgers[chatId];
    }

    getLedger(chatId) {
        return (
            this.ledgers[chatId] || {
                chatName: '',
                enabled: false,
                autoReply: true,
                reactEmoji: '',
                currency: '',
                rules: [],
                balance: 0,
                entries: []
            }
        );
    }

    isLedgerEnabled(chatId) {
        return Boolean(this.ledgers[chatId] && this.ledgers[chatId].enabled);
    }

    getEnabledLedgerChats() {
        return Object.keys(this.ledgers).filter((id) => this.ledgers[id]?.enabled);
    }

    getAllLedgersOverview() {
        return Object.entries(this.ledgers).map(([chatId, ledger]) => ({
            chatId,
            chatName: ledger.chatName || chatId,
            enabled: Boolean(ledger.enabled),
            autoReply: Boolean(ledger.autoReply),
            currency: ledger.currency || '',
            balance: roundClean(ledger.balance || 0, 2),
            entryCount: Array.isArray(ledger.entries) ? ledger.entries.length : 0,
            rulesCount: Array.isArray(ledger.rules) ? ledger.rules.length : 0
        }));
    }

    setLedgerChatName(chatId, chatName) {
        if (!chatName || !this.ledgers[chatId]) return;
        const cleaned = String(chatName).trim();
        if (cleaned && this.ledgers[chatId].chatName !== cleaned) {
            this.ledgers[chatId].chatName = cleaned;
            this._saveJson(this.ledgersFile, this.ledgers);
        }
    }

    configureLedger(chatId, options = {}) {
        const ledger = this._ensureLedger(chatId);

        if (typeof options.chatName === 'string' && options.chatName.trim()) {
            ledger.chatName = options.chatName.trim();
        }
        if (typeof options.enabled === 'boolean') {
            ledger.enabled = options.enabled;
        }
        if (typeof options.autoReply === 'boolean') {
            ledger.autoReply = options.autoReply;
        }
        if (typeof options.reactEmoji === 'string') {
            ledger.reactEmoji = options.reactEmoji.trim();
        }
        if (typeof options.currency === 'string') {
            ledger.currency = options.currency.trim().toUpperCase();
        }
        if (options.clearRules === true) {
            ledger.rules = [];
        }
        if (typeof options.addRule === 'string' && options.addRule.trim()) {
            const cleaned = options.addRule.trim();
            const exists = ledger.rules.some(
                (r) => r.toLowerCase() === cleaned.toLowerCase()
            );
            if (!exists) {
                ledger.rules.push(cleaned);
            }
        }
        if (typeof options.removeRule === 'string' && options.removeRule.trim()) {
            const q = options.removeRule.trim().toLowerCase();
            ledger.rules = ledger.rules.filter((r) => !r.toLowerCase().includes(q));
        }

        this._saveJson(this.ledgersFile, this.ledgers);
        return ledger;
    }

    recordLedgerEntry(chatId, { type, amount, expression = '', note = '', sender = '' }) {
        const num = Number(amount);
        if (!Number.isFinite(num)) {
            throw new Error(`Invalid ledger amount: ${amount}`);
        }

        const ledger = this._ensureLedger(chatId);
        const prevBalance = roundClean(ledger.balance || 0, 2);
        const absAmount = roundClean(Math.abs(num), 2);
        let newBalance = prevBalance;
        let normalizedType = String(type || 'add').toLowerCase();

        if (normalizedType === 'add' || normalizedType === 'credit' || normalizedType === '+') {
            normalizedType = 'add';
            newBalance = roundClean(prevBalance + absAmount, 2);
        } else if (
            normalizedType === 'deduct' ||
            normalizedType === 'subtract' ||
            normalizedType === 'debit' ||
            normalizedType === '-'
        ) {
            normalizedType = 'deduct';
            newBalance = roundClean(prevBalance - absAmount, 2);
        } else if (normalizedType === 'set' || normalizedType === 'override') {
            normalizedType = 'set';
            newBalance = roundClean(num, 2);
        } else {
            throw new Error(`Invalid ledger entry type: ${type}`);
        }

        const now = new Date();
        const entry = {
            id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            ts: now.getTime(),
            date: now.toISOString(),
            type: normalizedType,
            amount: normalizedType === 'set' ? newBalance : absAmount,
            expression: String(expression || '').trim(),
            note: String(note || '').trim(),
            sender: String(sender || '').trim(),
            balanceBefore: prevBalance,
            balanceAfter: newBalance
        };

        ledger.balance = newBalance;
        ledger.entries.push(entry);

        const maxEntries = parseInt(process.env.MAX_LEDGER_ENTRIES || '500', 10);
        if (ledger.entries.length > maxEntries) {
            ledger.entries = ledger.entries.slice(-maxEntries);
        }

        this._saveJson(this.ledgersFile, this.ledgers);
        return { entry, balance: newBalance, currency: ledger.currency };
    }

    undoLedgerEntries(chatId, count = 1) {
        const ledger = this.ledgers[chatId];
        if (!ledger || ledger.entries.length === 0) {
            return { undone: [], balance: ledger ? ledger.balance : 0 };
        }

        const n = Math.max(1, Math.min(parseInt(count, 10) || 1, ledger.entries.length));
        const removed = ledger.entries.splice(-n, n);
        // Restore exact balance prior to the earliest undone entry
        ledger.balance = roundClean(removed[0].balanceBefore ?? 0, 2);
        this._saveJson(this.ledgersFile, this.ledgers);
        return { undone: removed, balance: ledger.balance, currency: ledger.currency };
    }

    getLedgerSummary(chatId, limit = 15) {
        const ledger = this.getLedger(chatId);
        let totalAdded = 0;
        let totalDeducted = 0;
        for (const e of ledger.entries) {
            if (e.type === 'add') totalAdded = roundClean(totalAdded + e.amount, 2);
            if (e.type === 'deduct') totalDeducted = roundClean(totalDeducted + e.amount, 2);
        }
        return {
            chatName: ledger.chatName || '',
            enabled: ledger.enabled,
            autoReply: ledger.autoReply,
            currency: ledger.currency,
            rules: ledger.rules,
            balance: roundClean(ledger.balance || 0, 2),
            totalAdded,
            totalDeducted,
            entryCount: ledger.entries.length,
            recentEntries: ledger.entries.slice(-limit)
        };
    }

    resetLedger(chatId) {
        const ledger = this._ensureLedger(chatId);
        const clearedCount = ledger.entries.length;
        ledger.balance = 0;
        ledger.entries = [];
        this._saveJson(this.ledgersFile, this.ledgers);
        return { clearedCount, balance: 0, currency: ledger.currency };
    }

    // --- Rolling Raw Message Buffer (for Baileys read_chat_messages & per-chat Away style) ---

    recordRecentMessage(
        chatId,
        { id = '', sender = 'Unknown', body = '', time = '', fromMe = false, isBot = false, participant = '' }
    ) {
        const text = String(body || '').trim();
        if (!chatId || !text) return;

        if (!this.recentMessages[chatId]) {
            this.recentMessages[chatId] = [];
        }
        const list = this.recentMessages[chatId];

        // Deduplicate by message ID if already stored (e.g. during history sync)
        if (id && list.some((m) => m.id && m.id === id)) {
            return;
        }

        list.push({
            id: id || undefined,
            remoteJid: chatId,
            participant: participant || undefined,
            sender: sender || 'Unknown',
            body: text.slice(0, 1000),
            time: time || new Date().toISOString(),
            fromMe: Boolean(fromMe),
            isBot: Boolean(isBot)
        });

        const maxPerChat = parseInt(process.env.MAX_RECENT_RAW_MESSAGES || '40', 10);
        if (list.length > maxPerChat) {
            this.recentMessages[chatId] = list.slice(-maxPerChat);
        }

        // Permanently capture genuine human owner messages for per-chat Away style profiling
        // so bot auto-replies can never evict the owner's real voice from the rolling buffer.
        if (fromMe && !isBot && !/^\/(ai|calc|bot)\b/i.test(text)) {
            this._recordOwnerStyleSample(chatId, text);
        }

        // Debounce disk writes to avoid heavy I/O during initial history sync
        if (!this._recentSaveTimer) {
            this._recentSaveTimer = setTimeout(() => {
                this._recentSaveTimer = null;
                this._saveJson(this.recentMessagesFile, this.recentMessages);
            }, 2000);
            if (typeof this._recentSaveTimer.unref === 'function') {
                this._recentSaveTimer.unref();
            }
        }
    }

    getRecentMessages(chatId, limit = 25, altChatId = '') {
        const primary = this.recentMessages[chatId] || [];
        let combined = primary;

        if (altChatId && altChatId !== chatId && Array.isArray(this.recentMessages[altChatId])) {
            const seen = new Set(primary.map((m) => m.id || `${m.time}::${m.body}`));
            const merged = [...primary];
            for (const m of this.recentMessages[altChatId]) {
                const key = m.id || `${m.time}::${m.body}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    merged.push(m);
                }
            }
            merged.sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
            combined = merged;
        }

        return combined.slice(-limit).map((m) => ({
            id: m.id || '',
            remoteJid: m.remoteJid || chatId,
            participant: m.participant || '',
            sender: m.sender,
            body: m.body,
            time: m.time,
            fromMe: typeof m.fromMe === 'boolean' ? m.fromMe : m.sender === 'Owner',
            isBot: Boolean(m.isBot)
        }));
    }

    /**
     * Locates the Baileys message key for a recent message in a chat so the bot can react to it.
     */
    findRecentMessageKey(chatId, { messageId = '', matchText = '', includeOwn = false } = {}, altChatId = '') {
        const msgs = this.getRecentMessages(chatId, 40, altChatId);
        const withId = msgs.filter((m) => m.id);
        if (withId.length === 0) return null;

        let chosen = null;
        if (messageId) {
            chosen = withId.find((m) => m.id === messageId) || null;
        } else if (matchText) {
            const q = String(matchText).trim().toLowerCase();
            for (let i = withId.length - 1; i >= 0; i--) {
                const m = withId[i];
                if (!includeOwn && m.fromMe) continue;
                if (m.body.toLowerCase().includes(q)) {
                    chosen = m;
                    break;
                }
            }
            // Fallback: search all messages including own if no match found
            if (!chosen) {
                for (let i = withId.length - 1; i >= 0; i--) {
                    if (withId[i].body.toLowerCase().includes(q)) {
                        chosen = withId[i];
                        break;
                    }
                }
            }
        } else {
            for (let i = withId.length - 1; i >= 0; i--) {
                const m = withId[i];
                if (!includeOwn && m.fromMe) continue;
                chosen = m;
                break;
            }
            if (!chosen) chosen = withId[withId.length - 1];
        }

        if (!chosen) return null;
        const key = {
            remoteJid: chosen.remoteJid || chatId,
            id: chosen.id,
            fromMe: Boolean(chosen.fromMe)
        };
        if (chosen.participant) {
            key.participant = chosen.participant;
        }
        return { key, message: chosen };
    }

    _scheduleOwnerStylesSave() {
        if (this._ownerStylesSaveTimer) return;
        this._ownerStylesSaveTimer = setTimeout(() => {
            this._ownerStylesSaveTimer = null;
            this._saveJson(this.ownerStylesFile, this.ownerStyles);
        }, 2000);
        if (typeof this._ownerStylesSaveTimer.unref === 'function') {
            this._ownerStylesSaveTimer.unref();
        }
    }

    _recordOwnerStyleSample(chatId, text, immediate = false) {
        const cleaned = String(text || '').trim().slice(0, 220);
        if (!chatId || cleaned.length < 2) return false;
        if (/^\/(ai|calc|bot)\b/i.test(cleaned)) return false;

        if (!Array.isArray(this.ownerStyles[chatId])) {
            this.ownerStyles[chatId] = [];
        }
        const samples = this.ownerStyles[chatId];
        if (samples[samples.length - 1] === cleaned) return false;
        // Avoid storing exact duplicate samples
        const existingIdx = samples.indexOf(cleaned);
        if (existingIdx >= 0) {
            samples.splice(existingIdx, 1);
        }
        samples.push(cleaned);
        if (samples.length > 25) {
            this.ownerStyles[chatId] = samples.slice(-25);
        }
        if (!immediate) {
            this._scheduleOwnerStylesSave();
        }
        return true;
    }

    _seedOwnerStylesFromRecent() {
        let changed = false;
        for (const [chatId, msgs] of Object.entries(this.recentMessages)) {
            if (!chatId || !Array.isArray(msgs)) continue;
            for (const m of msgs) {
                const isOwner = typeof m.fromMe === 'boolean' ? m.fromMe : m.sender === 'Owner';
                if (!isOwner || m.isBot) continue;
                if (this._recordOwnerStyleSample(chatId, m.body, true)) {
                    changed = true;
                }
            }
        }
        if (changed) {
            this._saveJson(this.ownerStylesFile, this.ownerStyles);
        }
    }

    /**
     * Extracts genuine human messages sent by the owner ONLY from the specified chat
     * (never from other chats, and never AI/bot-generated replies or slash commands).
     * Uses persistent `ownerStyles` first so heavy auto-reply testing never evicts real voice samples.
     */
    getOwnerStyleSamples(chatId, limit = 15, altChatId = '') {
        const collected = [];
        const seen = new Set();
        const addUnique = (text) => {
            const clean = String(text || '').trim();
            if (!clean || /^\/(ai|calc|bot)\b/i.test(clean) || seen.has(clean)) return;
            seen.add(clean);
            collected.push(clean);
        };

        for (const id of [altChatId, chatId].filter(Boolean)) {
            const saved = this.ownerStyles[id];
            if (Array.isArray(saved)) {
                for (const s of saved) addUnique(s);
            }
        }

        const recent = this.getRecentMessages(chatId, 60, altChatId);
        for (const m of recent) {
            if (!m.fromMe || m.isBot) continue;
            addUnique(m.body);
        }

        return collected.slice(-limit);
    }

    // --- Persisted Contact & Chat Directory (survives restarts, links LID <-> Phone JIDs) ---

    _scheduleKnownChatsSave() {
        if (this._knownChatsSaveTimer) return;
        this._knownChatsSaveTimer = setTimeout(() => {
            this._knownChatsSaveTimer = null;
            this._saveJson(this.knownChatsFile, this.knownChats);
        }, 2000);
        if (typeof this._knownChatsSaveTimer.unref === 'function') {
            this._knownChatsSaveTimer.unref();
        }
    }

    _seedKnownChatsFromRecent() {
        let changed = false;
        for (const [chatId, msgs] of Object.entries(this.recentMessages)) {
            if (!chatId || chatId === 'status@broadcast') continue;
            const isGroup = chatId.endsWith('@g.us');
            const existing = this.knownChats[chatId];
            if (isGroup) continue;
            // Find the latest non-Owner sender name in this DM
            let foundName = '';
            for (let i = (msgs || []).length - 1; i >= 0; i--) {
                const m = msgs[i];
                const isOwner = typeof m.fromMe === 'boolean' ? m.fromMe : m.sender === 'Owner';
                if (!isOwner && m.sender && m.sender !== 'Unknown' && m.sender !== 'Member' && m.sender !== chatId.split('@')[0]) {
                    foundName = m.sender;
                    break;
                }
            }
            if (foundName && (!existing || !existing.name || existing.name === chatId.split('@')[0])) {
                this.knownChats[chatId] = {
                    chatId,
                    name: existing?.name && existing.name !== chatId.split('@')[0] ? existing.name : foundName,
                    notify: existing?.notify || foundName,
                    altChatId: existing?.altChatId || '',
                    isGroup: false
                };
                changed = true;
            }
        }
        if (changed) {
            this._saveJson(this.knownChatsFile, this.knownChats);
        }
    }

    upsertKnownChat(chatId, { name = '', notify = '', altChatId = '', isGroup } = {}) {
        if (!chatId || chatId === 'status@broadcast') return null;
        const existing = this.knownChats[chatId] || {};
        const fallbackId = chatId.split('@')[0];
        const cleanName = String(name || '').trim();
        const cleanNotify = String(notify || '').trim();
        const cleanAlt = String(altChatId || '').trim();

        const resolvedGroup =
            typeof isGroup === 'boolean'
                ? isGroup
                : typeof existing.isGroup === 'boolean'
                  ? existing.isGroup
                  : chatId.endsWith('@g.us');

        // Prefer saved address-book/group `name` over `notify` pushName, and never overwrite a real name with a bare numeric JID
        let bestName = existing.name || '';
        if (cleanName && cleanName !== fallbackId) {
            bestName = cleanName;
        } else if ((!bestName || bestName === fallbackId) && cleanNotify && cleanNotify !== fallbackId) {
            bestName = cleanNotify;
        } else if (!bestName) {
            bestName = cleanName || cleanNotify || fallbackId;
        }

        const nextNotify = cleanNotify || existing.notify || '';
        const nextAlt = cleanAlt && cleanAlt !== chatId ? cleanAlt : existing.altChatId || '';

        const updated = {
            chatId,
            name: bestName,
            notify: nextNotify,
            altChatId: nextAlt,
            isGroup: resolvedGroup
        };

        const changed =
            existing.name !== updated.name ||
            existing.notify !== updated.notify ||
            existing.altChatId !== updated.altChatId ||
            existing.isGroup !== updated.isGroup;

        if (changed) {
            this.knownChats[chatId] = updated;
            // Also keep reciprocal link on altChatId if both exist
            if (nextAlt && !resolvedGroup) {
                const altExisting = this.knownChats[nextAlt] || {};
                this.knownChats[nextAlt] = {
                    chatId: nextAlt,
                    name: altExisting.name && altExisting.name !== nextAlt.split('@')[0] ? altExisting.name : bestName,
                    notify: altExisting.notify || nextNotify,
                    altChatId: chatId,
                    isGroup: false
                };
            }
            this._scheduleKnownChatsSave();
        }
        return this.knownChats[chatId] || updated;
    }

    getKnownChat(chatId) {
        return this.knownChats[chatId] || null;
    }

    getKnownChats() {
        return Object.values(this.knownChats);
    }

    // --- Away Mode Auto-Reply (Strictly Opt-In Per Named Chat) ---

    getAwayConfig() {
        return {
            enabled: Boolean(this.awayConfig.enabled),
            defaultDelaySeconds: this.awayConfig.defaultDelaySeconds,
            maxConsecutiveReplies: this.awayConfig.maxConsecutiveReplies,
            globalNote: this.awayConfig.globalNote || '',
            chats: Object.values(this.awayConfig.chats).map((c) => ({ ...c })),
            pendingNames: this.awayConfig.pendingNames.map((p) => ({ ...p }))
        };
    }

    setAwayGlobal({ enabled, defaultDelaySeconds, maxConsecutiveReplies, globalNote } = {}) {
        if (typeof enabled === 'boolean') {
            this.awayConfig.enabled = enabled;
        }
        if (defaultDelaySeconds !== undefined && defaultDelaySeconds !== null) {
            const sec = Math.max(5, Math.min(parseInt(defaultDelaySeconds, 10) || 120, 1800));
            this.awayConfig.defaultDelaySeconds = sec;
            // Clear stale per-chat delay overrides so changing Wait Before Reply applies to all allowed contacts
            for (const rule of Object.values(this.awayConfig.chats)) {
                rule.delaySeconds = null;
            }
            for (const p of this.awayConfig.pendingNames) {
                p.delaySeconds = null;
            }
        }
        if (maxConsecutiveReplies !== undefined && maxConsecutiveReplies !== null) {
            const cap = Math.max(1, Math.min(parseInt(maxConsecutiveReplies, 10) || 3, 10));
            this.awayConfig.maxConsecutiveReplies = cap;
        }
        if (typeof globalNote === 'string') {
            this.awayConfig.globalNote = globalNote.trim();
        }
        this._saveJson(this.awayConfigFile, this.awayConfig);
        return this.getAwayConfig();
    }

    allowAwayChat({ chatId = '', altChatId = '', chatName = '', delaySeconds, instructions } = {}) {
        const cleanId = String(chatId || '').trim();
        const cleanAlt = String(altChatId || '').trim();
        const cleanName = String(chatName || '').trim();

        // If chatId isn't known yet, store a pending name rule so it auto-binds when that contact texts
        if (!cleanId) {
            if (!cleanName) throw new Error('Must provide a chat name or chat ID.');
            const existingIdx = this.awayConfig.pendingNames.findIndex(
                (p) => p.name.toLowerCase() === cleanName.toLowerCase()
            );
            const entry = {
                name: cleanName,
                delaySeconds:
                    delaySeconds !== undefined && delaySeconds !== null
                        ? Math.max(5, Math.min(parseInt(delaySeconds, 10) || this.awayConfig.defaultDelaySeconds, 1800))
                        : null,
                instructions: typeof instructions === 'string' ? instructions.trim() : '',
                createdAt: new Date().toISOString()
            };
            if (existingIdx >= 0) {
                const prev = this.awayConfig.pendingNames[existingIdx];
                this.awayConfig.pendingNames[existingIdx] = {
                    ...prev,
                    delaySeconds: entry.delaySeconds !== null ? entry.delaySeconds : prev.delaySeconds,
                    instructions: instructions !== undefined ? entry.instructions : prev.instructions
                };
            } else {
                this.awayConfig.pendingNames.push(entry);
            }
            this._saveJson(this.awayConfigFile, this.awayConfig);
            return { pending: true, rule: existingIdx >= 0 ? this.awayConfig.pendingNames[existingIdx] : entry };
        }

        // Check if already stored under altChatId so we don't duplicate
        const existingKey =
            this.awayConfig.chats[cleanId]
                ? cleanId
                : cleanAlt && this.awayConfig.chats[cleanAlt]
                  ? cleanAlt
                  : cleanId;

        const prev = this.awayConfig.chats[existingKey] || {};
        const parsedDelay =
            delaySeconds !== undefined && delaySeconds !== null
                ? Math.max(5, Math.min(parseInt(delaySeconds, 10) || this.awayConfig.defaultDelaySeconds, 1800))
                : prev.delaySeconds ?? null;

        this.awayConfig.chats[existingKey] = {
            chatId: existingKey,
            altChatId: cleanAlt && cleanAlt !== existingKey ? cleanAlt : prev.altChatId || '',
            chatName: cleanName || prev.chatName || existingKey,
            enabled: true,
            delaySeconds: parsedDelay,
            instructions: typeof instructions === 'string' ? instructions.trim() : prev.instructions || '',
            consecutiveReplies: 0,
            lastAutoReplyAt: prev.lastAutoReplyAt || null,
            totalAutoReplies: prev.totalAutoReplies || 0,
            updatedAt: new Date().toISOString()
        };

        // Remove any matching pendingName now that it's resolved
        if (cleanName) {
            this.awayConfig.pendingNames = this.awayConfig.pendingNames.filter(
                (p) => p.name.toLowerCase() !== cleanName.toLowerCase()
            );
        }

        this._saveJson(this.awayConfigFile, this.awayConfig);
        return { pending: false, rule: { ...this.awayConfig.chats[existingKey] } };
    }

    removeAwayChat(chatIdOrName) {
        const raw = String(chatIdOrName || '').trim();
        if (!raw) return { removed: [] };
        const needle = raw.toLowerCase();
        const removed = [];

        for (const [key, rule] of Object.entries(this.awayConfig.chats)) {
            if (
                key.toLowerCase() === needle ||
                (rule.altChatId && rule.altChatId.toLowerCase() === needle) ||
                (rule.chatName && rule.chatName.toLowerCase() === needle) ||
                (rule.chatName && rule.chatName.toLowerCase().includes(needle))
            ) {
                removed.push(rule.chatName || key);
                delete this.awayConfig.chats[key];
            }
        }

        const beforePending = this.awayConfig.pendingNames.length;
        this.awayConfig.pendingNames = this.awayConfig.pendingNames.filter((p) => {
            const hit = p.name.toLowerCase() === needle || p.name.toLowerCase().includes(needle);
            if (hit) removed.push(`${p.name} (pending)`);
            return !hit;
        });

        if (removed.length > 0 || beforePending !== this.awayConfig.pendingNames.length) {
            this._saveJson(this.awayConfigFile, this.awayConfig);
        }
        return { removed };
    }

    findAwayRuleForIncoming({ chatId = '', altChatId = '', chatName = '', senderName = '' } = {}) {
        if (!this.awayConfig.enabled) return null;

        // 1. Direct match by chatId or altChatId
        if (chatId && this.awayConfig.chats[chatId]?.enabled) {
            const rule = this.awayConfig.chats[chatId];
            if (altChatId && altChatId !== chatId && !rule.altChatId) {
                rule.altChatId = altChatId;
                this._saveJson(this.awayConfigFile, this.awayConfig);
            }
            return rule;
        }
        if (altChatId && this.awayConfig.chats[altChatId]?.enabled) {
            return this.awayConfig.chats[altChatId];
        }
        for (const rule of Object.values(this.awayConfig.chats)) {
            if (!rule.enabled) continue;
            if (rule.altChatId && (rule.altChatId === chatId || (altChatId && rule.altChatId === altChatId))) {
                return rule;
            }
        }

        // 2. Check pendingNames (strict exact or full-word match) and bind automatically once matched
        const candidates = [chatName, senderName]
            .map((s) => String(s || '').trim().toLowerCase())
            .filter(Boolean);

        if (candidates.length > 0 && this.awayConfig.pendingNames.length > 0) {
            const matchIdx = this.awayConfig.pendingNames.findIndex((p) => {
                const target = p.name.toLowerCase();
                return candidates.some((c) => c === target || c.includes(target) || target.includes(c));
            });

            if (matchIdx >= 0) {
                const pending = this.awayConfig.pendingNames.splice(matchIdx, 1)[0];
                const bound = this.allowAwayChat({
                    chatId,
                    altChatId,
                    chatName: chatName || senderName || pending.name,
                    delaySeconds: pending.delaySeconds,
                    instructions: pending.instructions
                });
                return bound.rule;
            }
        }

        return null;
    }

    recordAwayAutoReply(chatId, altChatId = '') {
        const key = this._findAwayRuleKey(chatId, altChatId);
        if (!key) return null;
        const rule = this.awayConfig.chats[key];
        rule.consecutiveReplies = (rule.consecutiveReplies || 0) + 1;
        rule.totalAutoReplies = (rule.totalAutoReplies || 0) + 1;
        rule.lastAutoReplyAt = new Date().toISOString();
        this._saveJson(this.awayConfigFile, this.awayConfig);
        return rule;
    }

    resetAwayConsecutive(chatId, altChatId = '') {
        const key = this._findAwayRuleKey(chatId, altChatId);
        if (!key) return false;
        const rule = this.awayConfig.chats[key];
        if (rule.consecutiveReplies > 0) {
            rule.consecutiveReplies = 0;
            this._saveJson(this.awayConfigFile, this.awayConfig);
            return true;
        }
        return false;
    }

    _findAwayRuleKey(chatId, altChatId = '') {
        if (chatId && this.awayConfig.chats[chatId]) return chatId;
        if (altChatId && this.awayConfig.chats[altChatId]) return altChatId;
        for (const [k, rule] of Object.entries(this.awayConfig.chats)) {
            if (rule.altChatId && (rule.altChatId === chatId || (altChatId && rule.altChatId === altChatId))) {
                return k;
            }
        }
        return null;
    }

    // --- Away Auto-Reply Activity Log (for Web Dashboard) ---

    addAwayLog({ chatId = '', chatName = '', incoming = '', reply = '', urgent = false, model = '' }) {
        const entry = {
            id: `away_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            ts: Date.now(),
            time: new Date().toISOString(),
            chatId,
            chatName: chatName || chatId,
            incoming: String(incoming || '').slice(0, 400),
            reply: String(reply || '').slice(0, 500),
            urgent: Boolean(urgent),
            model: model || ''
        };
        this.awayLogs.push(entry);
        if (this.awayLogs.length > 50) {
            this.awayLogs = this.awayLogs.slice(-50);
        }
        this._saveJson(this.awayLogsFile, this.awayLogs);
        return entry;
    }

    getAwayLogs(limit = 25) {
        return this.awayLogs.slice(-limit).reverse();
    }
}

module.exports = { MemoryStore };
