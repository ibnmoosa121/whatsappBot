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

    // --- Rolling Raw Message Buffer (for Baileys read_chat_messages across restarts) ---

    recordRecentMessage(chatId, { id = '', sender = 'Unknown', body = '', time = '' }) {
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
            sender: sender || 'Unknown',
            body: text.slice(0, 1000),
            time: time || new Date().toISOString()
        });

        const maxPerChat = parseInt(process.env.MAX_RECENT_RAW_MESSAGES || '35', 10);
        if (list.length > maxPerChat) {
            this.recentMessages[chatId] = list.slice(-maxPerChat);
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

    getRecentMessages(chatId, limit = 25) {
        const list = this.recentMessages[chatId] || [];
        return list.slice(-limit).map(({ sender, body, time }) => ({ sender, body, time }));
    }
}

module.exports = { MemoryStore };
