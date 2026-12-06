const { calculateInput, formatNumber } = require('./calculator');

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_FALLBACK_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];

const PASSIVE_LEDGER_RECORD_TOOL = {
    type: 'function',
    function: {
        name: 'ledger_record',
        description:
            'Record one or more transactions in the current chat ledger with exact JS math. Pass `entries` array for multiple items, or single `type` + `amount`/`expression`.',
        parameters: {
            type: 'object',
            properties: {
                type: { type: 'string', enum: ['add', 'deduct', 'set'] },
                amount: { type: 'number' },
                expression: { type: 'string', description: 'Math expression, e.g. "100000 / 3.82".' },
                note: { type: 'string' },
                sender: { type: 'string' },
                entries: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            type: { type: 'string', enum: ['add', 'deduct', 'set'] },
                            amount: { type: 'number' },
                            expression: { type: 'string' },
                            note: { type: 'string' },
                            sender: { type: 'string' }
                        },
                        required: ['type']
                    }
                }
            }
        }
    }
};

const ASSISTANT_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'memory',
            description:
                'Manage permanent personal long-term memories about the user (save a fact/preference, list all memories, delete by keyword or 1-based index, or clear_all). NEVER store contact-specific Away Auto-Reply or reaction rules here — use away_mode(action="allow_chat", instructions=...) for those.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['save', 'list', 'delete', 'clear_all'] },
                    fact: { type: 'string', description: 'Concise fact to save (for action=save).' },
                    category: { type: 'string', description: 'preference, personal, work, contact, accounting, general.' },
                    query: { type: 'string', description: 'Keyword to delete (for action=delete).' },
                    index: { type: 'integer', description: '1-based memory number to delete (for action=delete).' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'clear_chat_history',
            description: 'Clear short-term conversation history for the current chat when the user asks to reset/start fresh (keeps long-term memories and ledgers).',
            parameters: { type: 'object', properties: {} }
        }
    },
    {
        type: 'function',
        function: {
            name: 'calculate',
            description: 'Evaluate any math expression accurately (+, -, *, /, ^, %, commas, multi-step). ALWAYS use this tool for calculations.',
            parameters: {
                type: 'object',
                properties: {
                    expression: { type: 'string', description: 'Math expression, e.g. "100000 / 3.82 + 100".' }
                },
                required: ['expression']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'list_chats',
            description: 'List known WhatsApp groups and/or DM contacts (pass groupsOnly=false to include DM contacts). Only available in the private Boss Chat.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Optional partial contact/group name filter.' },
                    groupsOnly: { type: 'boolean', description: 'If true, only list groups; set false to include DM contacts (default true).' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'away_mode',
            description:
                'Manage Away Auto-Reply mode (Boss Chat only). Strictly opt-in per named chat: the AI ONLY reads and auto-replies in chats explicitly added via allow_chat when the owner does not reply in time. Actions: status, list_allowed, set_global, allow_chat, remove_chat.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['status', 'list_allowed', 'set_global', 'allow_chat', 'remove_chat']
                    },
                    targetChat: {
                        type: 'string',
                        description: 'Contact/chat name, phone number with country code (e.g. "+9198..."), or JID (for allow_chat / remove_chat).'
                    },
                    enabled: {
                        type: 'boolean',
                        description: 'For set_global: turn Away Mode ON (true) or pause/OFF (false).'
                    },
                    delaySeconds: {
                        type: 'integer',
                        description: 'Wait seconds before auto-replying if owner does not respond (default 120, range 5-1800).'
                    },
                    maxConsecutiveReplies: {
                        type: 'integer',
                        description: 'For set_global: max consecutive auto-replies per chat without owner replying (default 3).'
                    },
                    instructions: {
                        type: 'string',
                        description: 'For allow_chat: optional tone/context instructions just for this chat.'
                    },
                    globalNote: {
                        type: 'string',
                        description: 'For set_global: optional temporary status note (e.g. "in a meeting until 5pm", or "" to clear).'
                    }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'ledger',
            description:
                'Manage a chat/group accounting ledger (current chat by default, or pass `targetChat` group name/ID from the private Boss Chat). Actions: summary, configure (teach rules/currency/on/off/silent), record (exact JS math; batch via `entries`), undo, reset, list_all.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['summary', 'configure', 'record', 'undo', 'reset', 'list_all']
                    },
                    targetChat: {
                        type: 'string',
                        description: 'Optional target group/chat name or ID (e.g. "SBT"). Omit for current chat.'
                    },
                    enabled: { type: 'boolean', description: 'For configure: auto-watch +/- messages in target chat.' },
                    autoReply: { type: 'boolean', description: 'For configure: reply in that chat on each entry (true) or track silently (false).' },
                    reactEmoji: { type: 'string', description: 'For configure: optional emoji to react with on recorded entries (e.g. "✅"), or "" to disable.' },
                    currency: { type: 'string', description: 'For configure: currency code (SAR, USD, INR, etc.).' },
                    addRule: { type: 'string', description: 'For configure: ALWAYS pass any accounting rule taught by the user here.' },
                    removeRule: { type: 'string', description: 'For configure: keyword of rule to remove.' },
                    clearRules: { type: 'boolean', description: 'For configure: clear all rules for target chat.' },
                    type: { type: 'string', enum: ['add', 'deduct', 'set'], description: 'For single record.' },
                    amount: { type: 'number', description: 'For single record (if no expression).' },
                    expression: { type: 'string', description: 'For single record: math expression evaluated in JS.' },
                    note: { type: 'string', description: 'For single record: short description.' },
                    sender: { type: 'string', description: 'For single record: person name.' },
                    entries: {
                        type: 'array',
                        description: 'For record: batch multiple transactions in ONE call.',
                        items: {
                            type: 'object',
                            properties: {
                                type: { type: 'string', enum: ['add', 'deduct', 'set'] },
                                amount: { type: 'number' },
                                expression: { type: 'string' },
                                note: { type: 'string' },
                                sender: { type: 'string' }
                            },
                            required: ['type']
                        }
                    },
                    count: { type: 'integer', description: 'For undo: number of entries to undo (default 1).' },
                    limit: { type: 'integer', description: 'For summary: recent entries to show (default 15).' }
                },
                required: ['action']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_chat_messages',
            description:
                'Read recent raw messages from the current chat OR another group (`targetChat` name/ID from Boss Chat) to tally, audit, or catch up a ledger.',
            parameters: {
                type: 'object',
                properties: {
                    targetChat: { type: 'string', description: 'Optional group/chat name or ID (e.g. "SBT"). Omit for current chat.' },
                    limit: { type: 'integer', description: 'Number of messages to read (default 25, max 50).' }
                }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'react_message',
            description:
                'Send (or remove) a WhatsApp emoji reaction on a recent message in the current chat or another named WhatsApp chat/contact (from Boss/Web Chat). Pass empty string "" as emoji to remove a reaction.',
            parameters: {
                type: 'object',
                properties: {
                    targetChat: { type: 'string', description: 'Contact/group name, phone number, or JID (required from Web Chat; omit for current WhatsApp chat).' },
                    emoji: { type: 'string', description: 'Single emoji to react with (e.g. "👍", "❤️", "✅", "😂"), or "" to remove reaction.' },
                    matchText: { type: 'string', description: 'Optional text snippet to pick a specific recent message instead of the latest one.' },
                    includeOwn: { type: 'boolean', description: 'If true, allow reacting to the owner own message instead of preferring the contact latest message (default false).' }
                },
                required: ['emoji']
            }
        }
    }
];

const PASSIVE_ACCOUNTANT_TOOLS = [PASSIVE_LEDGER_RECORD_TOOL];

function formatWhatsAppText(text) {
    if (!text) return '';
    return text
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
        .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
        .trim();
}

function formatPassiveLedgerConfirmation(recordedItems, currency) {
    const curr = currency ? ` ${currency}` : '';
    const first = recordedItems[0];
    const last = recordedItems[recordedItems.length - 1];

    const lines = recordedItems.map((item) => {
        const icon = item.type === 'add' ? '➕ *Added:*' : item.type === 'deduct' ? '➖ *Deducted:*' : '✏️ *Set:*';
        const expr = item.expression ? ` (${item.expression})` : '';
        const note = item.note ? ` — ${item.note}` : '';
        return `${icon} ${formatNumber(item.amount, 2)}${curr}${expr}${note}`;
    });

    return (
        `*Prev:* ${formatNumber(first.balanceBefore, 2)}${curr}\n` +
        `${lines.join('\n')}\n` +
        `💰 *New Balance:* *${formatNumber(last.balanceAfter, 2)}${curr}*`
    );
}

class AIAssistant {
    constructor(memoryStore) {
        this.store = memoryStore;
        this.baseUrl = (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.apiKey = process.env.AI_API_KEY || process.env.GROQ_API_KEY || '';
        this.primaryModel = process.env.AI_MODEL || DEFAULT_MODEL;
        this.fallbackModels = process.env.AI_FALLBACK_MODELS
            ? process.env.AI_FALLBACK_MODELS.split(',').map((m) => m.trim()).filter(Boolean)
            : DEFAULT_FALLBACK_MODELS;
        this.maxHistoryMessages = parseInt(process.env.MAX_HISTORY_MESSAGES || '16', 10);
        this.maxHistoryChars = parseInt(process.env.MAX_HISTORY_CHARS || '8000', 10);
    }

    isConfigured() {
        return Boolean(this.apiKey);
    }

    _formatDate() {
        const now = new Date();
        const timeZone = process.env.BOT_TIMEZONE || undefined;
        try {
            return now.toLocaleString('en-US', {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone
            });
        } catch {
            return now.toUTCString();
        }
    }

    buildSystemPrompt({ chatId, chatName, isGroup, senderName, canManageOtherChats }) {
        const memories = this.store.getMemories();
        const memoryBlock =
            memories.length > 0
                ? memories.map((m, i) => `[${i + 1}] ${m.fact}`).join('\n')
                : 'None';

        const ledger = this.store.getLedgerSummary(chatId, 5);
        const curr = ledger.currency ? ` ${ledger.currency}` : '';
        const rulesBlock =
            ledger.rules.length > 0
                ? ledger.rules.map((r, i) => `${i + 1}. ${r}`).join('\n')
                : 'Default: + adds, - deducts.';

        const activeLedgers = this.store.getAllLedgersOverview();
        const otherLedgersBlock =
            canManageOtherChats && activeLedgers.length > 0
                ? `\nManaged Ledgers:\n` +
                  activeLedgers
                      .map(
                          (l) =>
                              `• ${l.chatName}: ${formatNumber(l.balance, 2)}${l.currency ? ` ${l.currency}` : ''} (auto=${l.enabled ? (l.autoReply ? 'reply' : 'silent') : 'OFF'}, ${l.entryCount} entries)`
                      )
                      .join('\n')
                : '';

        let awayBlock = '';
        if (canManageOtherChats) {
            const away = this.store.getAwayConfig();
            const allowedList = [
                ...away.chats.filter((c) => c.enabled).map((c) => c.chatName || c.chatId),
                ...away.pendingNames.map((p) => `${p.name} (pending)`)
            ];
            awayBlock =
                `\nAway Auto-Reply: ${away.enabled ? 'ON' : 'PAUSED'} (wait=${away.defaultDelaySeconds}s` +
                `${away.globalNote ? `, note="${away.globalNote}"` : ''}) | Allowed chats: ${allowedList.length > 0 ? allowedList.join(', ') : 'None'}`;
        }

        const customPersona = process.env.AI_SYSTEM_PROMPT
            ? `${process.env.AI_SYSTEM_PROMPT.trim()}\n`
            : '';

        const crossChatHint = canManageOtherChats
            ? `- This is the user's private Boss Chat: you can manage ledgers for other groups, list DMs/groups (\`list_chats\`), react to WhatsApp messages (\`react_message\`), and configure Away Auto-Reply (\`away_mode\`) for ONLY the specific contact/chat names the user explicitly allows.\n` +
              `- IMPORTANT: Away Mode runs in a privacy sandbox and CANNOT read \`memory\`. Whenever the user gives reply, tone, or emoji reaction instructions for a specific contact's Away Mode, ALWAYS save them via \`away_mode\`(action="allow_chat", targetChat="...", instructions="...") instead of \`memory\`.\n`
            : `- You may only manage the ledger or react inside THIS current chat.\n`;

        return (
            `${customPersona}` +
            `You are a sharp personal AI assistant and exact accountant on WhatsApp.\n` +
            `Now: ${this._formatDate()} | Chat: ${chatName || chatId} (${isGroup ? `Group, sender: ${senderName || 'Member'}` : `DM, ${senderName || 'User'}`})\n` +
            `Style: Concise, phone-friendly, WhatsApp formatting (*bold*, _italic_, bullets; NEVER use ** or # headings).\n` +
            `Rules:\n` +
            `- ALWAYS use \`calculate\` or \`ledger\` for math and balances (never mental math).\n` +
            `- When recording multiple ledger entries, batch them in ONE \`ledger\`(action="record", entries=[...]) call.\n` +
            `- When taught how to manage a ledger, call \`ledger\`(action="configure") and ALWAYS save the taught instruction in \`addRule\`.\n` +
            `${crossChatHint}` +
            `- Use \`memory\` to save/list/delete/clear personal facts & preferences; use \`clear_chat_history\` if asked to reset this chat.\n\n` +
            `This Chat's Ledger: auto=${ledger.enabled ? (ledger.autoReply ? 'ON(reply)' : 'ON(silent)') : 'OFF'}, currency=${ledger.currency || 'none'}, balance=${formatNumber(ledger.balance, 2)}${curr} (${ledger.entryCount} entries)\n` +
            `Rules:\n${rulesBlock}${otherLedgersBlock}${awayBlock}\n\n` +
            `Personal Memories:\n${memoryBlock}`
        );
    }

    buildPassiveAccountantPrompt({ chatId, senderName }) {
        const ledger = this.store.getLedgerSummary(chatId, 3);
        const curr = ledger.currency ? ` ${ledger.currency}` : '';
        const rulesBlock =
            ledger.rules.length > 0
                ? ledger.rules.map((r, i) => `${i + 1}. ${r}`).join('\n')
                : 'Record clear + (add) and - (deduct) transaction amounts or calculations.';

        return (
            `You are a strict group ledger accountant watching WhatsApp messages.\n` +
            `Sender: ${senderName || 'Member'} | Currency: ${ledger.currency || 'unspecified'} | Current Balance: ${formatNumber(ledger.balance, 2)}${curr}\n` +
            `Rules:\n${rulesBlock}\n\n` +
            `Instructions:\n` +
            `- If the message contains genuine ledger transaction(s) matching the rules, call \`ledger_record\` (put math like "100000 / 3.82" in \`expression\` so JS computes it exactly; batch multiple items in \`entries\`).\n` +
            `- If it is NOT a transaction (meeting times like "5-6 pm", phone numbers, casual talk), DO NOT call \`ledger_record\` and reply ONLY: NO_REPLY`
        );
    }

    async _callChatAPI(model, messages, tools = ASSISTANT_TOOLS, options = {}) {
        const body = {
            model,
            messages,
            temperature: options.temperature !== undefined ? options.temperature : 0.2,
            max_tokens: options.maxTokens !== undefined ? options.maxTokens : 1800
        };

        // Keep reasoning models fast and concise so thinking tokens never starve final output or blow TPM limits
        if (/gpt-oss/i.test(model)) {
            body.reasoning_effort = options.reasoningEffort || 'low';
        }

        if (Array.isArray(tools) && tools.length > 0) {
            body.tools = tools;
            body.tool_choice = 'auto';
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 45000);

        try {
            const response = await fetch(`${this.baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${this.apiKey}`
                },
                body: JSON.stringify(body),
                signal: controller.signal
            });

            const rawText = await response.text();
            let parsed;
            try {
                parsed = JSON.parse(rawText);
            } catch {
                parsed = { raw: rawText };
            }

            if (!response.ok) {
                const err = new Error(parsed?.error?.message || `HTTP ${response.status}`);
                err.status = response.status;
                err.details = parsed;
                const retryHeader = response.headers.get('retry-after');
                if (retryHeader && Number.isFinite(Number(retryHeader))) {
                    err.retryAfterSec = Number(retryHeader);
                }
                throw err;
            }

            return parsed;
        } finally {
            clearTimeout(timeout);
        }
    }

    _getShortRateLimitWaitMs(err) {
        if (!err || err.status !== 429) return 0;
        const msg = String(err.message || '');
        // Do not sleep on daily quota exhaustion (TPD / RPD) or multi-minute waits
        if (/tokens per day|requests per day|\bTPD\b|\bRPD\b/i.test(msg)) {
            return 0;
        }
        if (/try again in\s+\d+\s*(h|m)/i.test(msg)) {
            return 0;
        }
        let sec = 0;
        const secMatch = msg.match(/try again in\s+(\d+(?:\.\d+)?)\s*s/i);
        if (secMatch) {
            sec = parseFloat(secMatch[1]);
        } else if (Number.isFinite(err.retryAfterSec) && err.retryAfterSec > 0) {
            sec = err.retryAfterSec;
        } else if (/tokens per minute|requests per minute|\bTPM\b|\bRPM\b/i.test(msg)) {
            sec = 5;
        }
        if (sec > 0 && sec <= 15) {
            return Math.ceil(sec * 1000) + 400;
        }
        return 0;
    }

    async _callModelWithShortRetry(model, messages, tools, options = {}) {
        try {
            return await this._callChatAPI(model, messages, tools, options);
        } catch (err) {
            const waitMs = this._getShortRateLimitWaitMs(err);
            if (waitMs > 0) {
                console.log(
                    `⏳ Model ${model} hit short per-minute rate limit; waiting ${(waitMs / 1000).toFixed(1)}s to retry same model...`
                );
                await new Promise((resolve) => setTimeout(resolve, waitMs));
                return await this._callChatAPI(model, messages, tools, options);
            }
            throw err;
        }
    }

    async _callWithFallback(messages, tools = ASSISTANT_TOOLS, options = {}) {
        const modelsToTry = Array.from(new Set([this.primaryModel, ...this.fallbackModels]));
        let lastError = null;

        for (let i = 0; i < modelsToTry.length; i++) {
            const model = modelsToTry[i];
            try {
                const data = await this._callModelWithShortRetry(model, messages, tools, options);
                return { data, model };
            } catch (err) {
                lastError = err;
                const retryable =
                    err.status === 429 ||
                    err.status === 413 ||
                    err.status === 500 ||
                    err.status === 502 ||
                    err.status === 503 ||
                    err.name === 'AbortError' ||
                    (err.status === 400 && /tool_use_failed|tool/i.test(err.message));

                console.warn(`⚠️ Model ${model} failed (${err.status || err.name}): ${err.message}`);

                if (!retryable && i === modelsToTry.length - 1) {
                    throw err;
                }
            }
        }

        throw lastError || new Error('All AI models failed to respond.');
    }

    _recordSingleItem(chatId, item, defaultSender) {
        let amount = item.amount;
        const exprUsed = item.expression ? String(item.expression).trim() : '';
        if (exprUsed) {
            const evalRes = calculateInput(exprUsed);
            amount = evalRes.rounded2;
        }
        if (amount === undefined || amount === null || !Number.isFinite(Number(amount))) {
            throw new Error('Must provide a valid numeric amount or math expression.');
        }
        return this.store.recordLedgerEntry(chatId, {
            type: item.type,
            amount,
            expression: exprUsed,
            note: item.note || '',
            sender: item.sender || defaultSender || ''
        });
    }

    async _resolveTargetChat(targetChat, context, options = {}) {
        const { chatId, chatName, chatController } = context;
        if (!targetChat || !String(targetChat).trim()) {
            return { chatId, name: chatName || chatId };
        }
        if (!chatController || typeof chatController.resolveChat !== 'function') {
            return { chatId, name: chatName || chatId };
        }
        return await chatController.resolveChat(String(targetChat).trim(), options);
    }

    async _executeToolCall(toolCall, context) {
        const name = toolCall?.function?.name;
        let args = {};
        try {
            args = JSON.parse(toolCall?.function?.arguments || '{}');
        } catch {
            args = {};
        }

        const { chatId, senderName, chatController } = context;

        try {
            if (name === 'memory') {
                const action = args.action;
                if (action === 'save') {
                    const res = this.store.addMemory(args.fact, args.category);
                    console.log(`🧠 memory.save:`, res.saved ? `Saved "${args.fact}"` : res);
                    return res;
                }
                if (action === 'list') {
                    const list = this.store.getMemories();
                    return { count: list.length, memories: list.map((m, i) => ({ index: i + 1, fact: m.fact, category: m.category })) };
                }
                if (action === 'delete') {
                    if (args.index !== undefined && args.index !== null) {
                        const removed = this.store.deleteMemoryByIndex(parseInt(args.index, 10));
                        console.log(`🗑️ memory.delete(#${args.index}):`, removed ? removed.fact : 'not found');
                        return removed ? { deleted: removed.fact } : { error: `No memory at index ${args.index}` };
                    }
                    const removed = this.store.deleteMemoryByQuery(args.query);
                    console.log(`🗑️ memory.delete("${args.query}"): removed ${removed.length}`);
                    return { deletedCount: removed.length, removed: removed.map((m) => m.fact) };
                }
                if (action === 'clear_all') {
                    const count = this.store.clearAllMemories();
                    console.log(`🗑️ memory.clear_all: cleared ${count}`);
                    return { clearedCount: count };
                }
                return { error: `Unknown memory action: ${action}` };
            }

            if (name === 'clear_chat_history') {
                this.store.clearHistory(chatId);
                context.clearedHistory = true;
                console.log(`🧹 clear_chat_history(${chatId})`);
                return { cleared: true };
            }

            if (name === 'calculate') {
                const res = calculateInput(args.expression);
                console.log(`🧮 calculate("${args.expression}") = ${res.formatted}`);
                return {
                    expression: res.expression,
                    exactValue: res.value,
                    rounded2: res.rounded2,
                    formatted: res.formatted
                };
            }

            if (name === 'list_chats') {
                if (!chatController || typeof chatController.listChats !== 'function') {
                    return { error: 'Chat listing is not available here.' };
                }
                const chats = await chatController.listChats({
                    query: args.query || '',
                    groupsOnly: args.groupsOnly !== false
                });
                console.log(`📋 list_chats(query="${args.query || ''}"): ${Array.isArray(chats) ? chats.length : 'blocked'}`);
                return chats;
            }

            if (name === 'away_mode') {
                if (!context.canManageOtherChats) {
                    return { error: 'Away Auto-Reply can only be managed from your private Boss Chat.' };
                }
                const action = args.action;
                if (action === 'status' || action === 'list_allowed') {
                    return this.store.getAwayConfig();
                }
                if (action === 'set_global') {
                    const updated = this.store.setAwayGlobal({
                        enabled: args.enabled,
                        defaultDelaySeconds: args.delaySeconds,
                        maxConsecutiveReplies: args.maxConsecutiveReplies,
                        globalNote: args.globalNote
                    });
                    console.log(
                        `🌙 away_mode.set_global: enabled=${updated.enabled}, delay=${updated.defaultDelaySeconds}s`
                    );
                    return updated;
                }
                if (action === 'allow_chat') {
                    const rawTarget = String(args.targetChat || '').trim();
                    if (!rawTarget) {
                        return { error: 'Please specify the contact or chat name to allow.' };
                    }
                    if (args.enabled === true) {
                        this.store.setAwayGlobal({ enabled: true });
                    }
                    const resolved = await this._resolveTargetChat(rawTarget, context, {
                        preferDM: true,
                        allowPhone: true
                    });
                    if (resolved.ambiguous) return resolved;

                    if (resolved.chatId) {
                        // Never allow the Boss Chat itself to auto-reply as an away contact
                        if (this.store.isAssistantChat(resolved.chatId)) {
                            return { error: 'Cannot enable Away Auto-Reply on your own Boss Chat.' };
                        }
                        const res = this.store.allowAwayChat({
                            chatId: resolved.chatId,
                            altChatId: resolved.altChatId || '',
                            chatName: resolved.name || rawTarget,
                            delaySeconds: args.delaySeconds,
                            instructions: args.instructions
                        });
                        const sampleCount = this.store.getOwnerStyleSamples(
                            resolved.chatId,
                            15,
                            resolved.altChatId || ''
                        ).length;
                        const awayCfg = this.store.getAwayConfig();
                        console.log(
                            `🌙 away_mode.allow_chat(${res.rule.chatName}): id=${resolved.chatId}, samples=${sampleCount}`
                        );
                        return {
                            allowed: true,
                            pending: false,
                            awayEnabled: awayCfg.enabled,
                            defaultDelaySeconds: awayCfg.defaultDelaySeconds,
                            styleSampleCount: sampleCount,
                            rule: res.rule
                        };
                    }

                    // Contact not seen yet — save pending name rule so it auto-binds on first message
                    const pendingRes = this.store.allowAwayChat({
                        chatName: rawTarget,
                        delaySeconds: args.delaySeconds,
                        instructions: args.instructions
                    });
                    const awayCfg = this.store.getAwayConfig();
                    console.log(`🌙 away_mode.allow_chat(pending="${rawTarget}")`);
                    return {
                        allowed: true,
                        pending: true,
                        awayEnabled: awayCfg.enabled,
                        defaultDelaySeconds: awayCfg.defaultDelaySeconds,
                        rule: pendingRes.rule,
                        note: `Saved "${rawTarget}" as a pending away rule because that contact is not in the cache yet. It will auto-bind as soon as they send a message (or pass their phone number with country code, e.g. +91..., to link right now).`
                    };
                }
                if (action === 'remove_chat') {
                    const rawTarget = String(args.targetChat || '').trim();
                    if (!rawTarget) {
                        return { error: 'Please specify the contact or chat name to remove.' };
                    }
                    let res = this.store.removeAwayChat(rawTarget);
                    if (res.removed.length === 0) {
                        const resolved = await this._resolveTargetChat(rawTarget, context, {
                            preferDM: true,
                            allowPhone: true
                        });
                        if (resolved.chatId) {
                            res = this.store.removeAwayChat(resolved.chatId);
                        }
                    }
                    console.log(`🌙 away_mode.remove_chat("${rawTarget}"): removed=${res.removed.length}`);
                    return { removed: res.removed, remaining: this.store.getAwayConfig().chats.map((c) => c.chatName) };
                }
                return { error: `Unknown away_mode action: ${action}` };
            }

            if (name === 'react_message') {
                if (!chatController || typeof chatController.reactToMessage !== 'function') {
                    return { error: 'WhatsApp reactions are not available in this context.' };
                }
                const resolved = await this._resolveTargetChat(args.targetChat, context, {
                    preferDM: true,
                    allowPhone: true
                });
                if (resolved.error || resolved.ambiguous) return resolved;

                const emoji = typeof args.emoji === 'string' ? args.emoji.trim() : '';
                const res = await chatController.reactToMessage({
                    targetChatId: resolved.chatId,
                    altChatId: resolved.altChatId || '',
                    emoji,
                    matchText: args.matchText || '',
                    includeOwn: Boolean(args.includeOwn)
                });
                console.log(
                    `😀 react_message(${resolved.name || resolved.chatId}): ${emoji || '(remove)'} -> ${res.ok ? 'ok' : res.error}`
                );
                return { chatName: resolved.name || resolved.chatId, ...res };
            }

            if (name === 'read_chat_messages') {
                const resolved = await this._resolveTargetChat(args.targetChat, context);
                if (resolved.error || resolved.ambiguous) return resolved;

                if (!chatController || typeof chatController.fetchRecentMessages !== 'function') {
                    return { messages: [], note: 'Message fetcher not available.' };
                }
                const limit = Math.max(1, Math.min(parseInt(args.limit, 10) || 25, 50));
                const recentMsgs = await chatController.fetchRecentMessages(resolved.chatId, limit);
                console.log(`📜 read_chat_messages(${resolved.name || resolved.chatId}): ${recentMsgs.length} msgs`);
                return { chatName: resolved.name, chatId: resolved.chatId, count: recentMsgs.length, messages: recentMsgs };
            }

            if (name === 'ledger' || name === 'ledger_record') {
                const action = name === 'ledger_record' ? 'record' : args.action;

                if (action === 'list_all') {
                    if (!context.canManageOtherChats) {
                        const summary = this.store.getLedgerSummary(chatId, 5);
                        return { ledgers: [{ chatId, ...summary }] };
                    }
                    return { ledgers: this.store.getAllLedgersOverview() };
                }

                const resolved = await this._resolveTargetChat(args.targetChat, context);
                if (resolved.error || resolved.ambiguous) return resolved;

                const targetId = resolved.chatId;
                const targetName = resolved.name || '';

                if (action === 'summary') {
                    const limit = Math.max(1, Math.min(parseInt(args.limit, 10) || 15, 50));
                    if (targetName) this.store.setLedgerChatName(targetId, targetName);
                    const summary = this.store.getLedgerSummary(targetId, limit);
                    const curr = summary.currency ? ` ${summary.currency}` : '';
                    return {
                        chatId: targetId,
                        chatName: targetName || summary.chatName || targetId,
                        ...summary,
                        formattedBalance: `${formatNumber(summary.balance, 2)}${curr}`,
                        formattedTotalAdded: `${formatNumber(summary.totalAdded, 2)}${curr}`,
                        formattedTotalDeducted: `${formatNumber(summary.totalDeducted, 2)}${curr}`
                    };
                }

                if (action === 'configure') {
                    const updated = this.store.configureLedger(targetId, {
                        ...args,
                        chatName: targetName || undefined
                    });
                    console.log(
                        `📒 ledger.configure(${targetName || targetId}): enabled=${updated.enabled}, autoReply=${updated.autoReply}, currency=${updated.currency}, rules=${updated.rules.length}`
                    );
                    return {
                        chatId: targetId,
                        chatName: updated.chatName || targetId,
                        enabled: updated.enabled,
                        autoReply: updated.autoReply,
                        reactEmoji: updated.reactEmoji || '',
                        currency: updated.currency,
                        rules: updated.rules,
                        balance: updated.balance
                    };
                }

                if (action === 'record') {
                    const itemsToRecord =
                        Array.isArray(args.entries) && args.entries.length > 0
                            ? args.entries
                            : [args];

                    const recordedEntries = [];
                    let lastRes = null;
                    for (const item of itemsToRecord) {
                        const res = this._recordSingleItem(targetId, item, senderName);
                        recordedEntries.push(res.entry);
                        lastRes = res;
                        console.log(
                            `📒 ledger.record(${targetName || targetId}): ${res.entry.type} ${res.entry.amount} -> balance ${res.balance}`
                        );
                    }
                    if (targetName) this.store.setLedgerChatName(targetId, targetName);
                    const curr = lastRes.currency ? ` ${lastRes.currency}` : '';
                    return {
                        recorded: true,
                        chatId: targetId,
                        chatName: targetName || this.store.getLedger(targetId).chatName || targetId,
                        count: recordedEntries.length,
                        entries: recordedEntries,
                        previousBalance: recordedEntries[0].balanceBefore,
                        newBalance: lastRes.balance,
                        currency: lastRes.currency,
                        formattedNewBalance: `${formatNumber(lastRes.balance, 2)}${curr}`
                    };
                }

                if (action === 'undo') {
                    const res = this.store.undoLedgerEntries(targetId, args.count || 1);
                    const curr = res.currency ? ` ${res.currency}` : '';
                    console.log(`↩️ ledger.undo(${targetName || targetId}): undone ${res.undone.length}, balance=${res.balance}`);
                    return {
                        chatName: targetName || targetId,
                        undoneCount: res.undone.length,
                        undone: res.undone,
                        newBalance: res.balance,
                        formattedNewBalance: `${formatNumber(res.balance, 2)}${curr}`
                    };
                }

                if (action === 'reset') {
                    const res = this.store.resetLedger(targetId);
                    console.log(`🧹 ledger.reset(${targetName || targetId}): cleared ${res.clearedCount}`);
                    return { chatName: targetName || targetId, ...res };
                }

                return { error: `Unknown ledger action: ${action}` };
            }

            return { error: `Unknown tool: ${name}` };
        } catch (err) {
            console.error(`❌ Tool ${name} error:`, err.message);
            return { error: err.message };
        }
    }

    async chat({
        chatId,
        chatName = '',
        userText,
        isGroup = false,
        senderName = '',
        canManageOtherChats = false,
        chatController = null
    }) {
        if (!this.isConfigured()) {
            throw new Error('Missing GROQ_API_KEY (or AI_API_KEY) environment variable.');
        }

        const formattedUserText =
            isGroup && senderName ? `[${senderName}]: ${userText}` : userText;

        const systemPrompt = this.buildSystemPrompt({
            chatId,
            chatName,
            isGroup,
            senderName,
            canManageOtherChats
        });
        const recentHistory = this.store.getHistory(
            chatId,
            this.maxHistoryMessages,
            this.maxHistoryChars
        );

        const messages = [
            { role: 'system', content: systemPrompt },
            ...recentHistory,
            { role: 'user', content: formattedUserText }
        ];

        const toolEvents = [];
        const context = {
            chatId,
            chatName,
            senderName,
            canManageOtherChats,
            chatController,
            clearedHistory: false
        };
        let finalReply = '';
        let usedModel = this.primaryModel;

        for (let round = 0; round < 5; round++) {
            let result;
            try {
                result = await this._callWithFallback(messages, ASSISTANT_TOOLS);
            } catch (err) {
                if ((err.status === 413 || err.status === 429) && recentHistory.length > 4) {
                    console.warn('⚠️ Prompt hit token/rate limit; retrying with shorter history...');
                    const compactMessages = [
                        { role: 'system', content: systemPrompt },
                        ...recentHistory.slice(-4),
                        { role: 'user', content: formattedUserText }
                    ];
                    result = await this._callWithFallback(compactMessages, ASSISTANT_TOOLS);
                } else {
                    throw err;
                }
            }

            const { data, model } = result;
            usedModel = model;

            const assistantMsg = data?.choices?.[0]?.message;
            if (!assistantMsg) {
                throw new Error('Empty response from AI provider.');
            }

            const toolCalls = assistantMsg.tool_calls;
            if (Array.isArray(toolCalls) && toolCalls.length > 0) {
                messages.push({
                    role: 'assistant',
                    content: assistantMsg.content || '',
                    tool_calls: toolCalls
                });

                for (const tc of toolCalls) {
                    const toolResult = await this._executeToolCall(tc, context);
                    toolEvents.push({ tool: tc.function?.name, result: toolResult });
                    messages.push({
                        role: 'tool',
                        tool_call_id: tc.id,
                        content: JSON.stringify(toolResult)
                    });
                }
                continue;
            }

            finalReply = formatWhatsAppText(assistantMsg.content || '');
            break;
        }

        if (!finalReply) {
            const recorded = toolEvents.filter((e) => e.tool === 'ledger' && e.result?.recorded);
            if (recorded.length > 0) {
                const allEntries = recorded.flatMap((e) => e.result.entries || []);
                finalReply = formatPassiveLedgerConfirmation(
                    allEntries,
                    recorded[recorded.length - 1].result.currency
                );
            } else {
                finalReply = 'Done!';
            }
        }

        // Only append to history if the user didn't just clear this chat's history
        if (!context.clearedHistory) {
            this.store.appendHistory(chatId, 'user', formattedUserText);
            this.store.appendHistory(chatId, 'assistant', finalReply);
        }

        return {
            reply: finalReply,
            model: usedModel,
            toolEvents
        };
    }

    /**
     * Lean single-round passive group accountant watcher.
     * - Only passes `ledger_record` tool (~450 tokens).
     * - Never hallucinates balance replies: ONLY replies when `ledger_record` actually saved entries.
     */
    async processAccountantMessage({ chatId, chatName = '', userText, isGroup = false, senderName = '' }) {
        if (!this.isConfigured()) {
            return { shouldReply: false, reply: '', model: this.primaryModel, toolEvents: [] };
        }

        const formattedUserText =
            isGroup && senderName ? `[${senderName}]: ${userText}` : userText;

        const systemPrompt = this.buildPassiveAccountantPrompt({ chatId, senderName });
        const messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: formattedUserText }
        ];

        const { data, model } = await this._callWithFallback(messages, PASSIVE_ACCOUNTANT_TOOLS);
        const assistantMsg = data?.choices?.[0]?.message;
        const toolCalls = assistantMsg?.tool_calls;

        if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
            return { shouldReply: false, reply: '', model, toolEvents: [] };
        }

        const recordedItems = [];
        const toolEvents = [];
        let currency = this.store.getLedger(chatId).currency;

        for (const tc of toolCalls) {
            if (tc?.function?.name !== 'ledger_record') continue;
            const res = await this._executeToolCall(tc, {
                chatId,
                chatName,
                senderName,
                canManageOtherChats: false,
                chatController: null
            });
            toolEvents.push({ tool: 'ledger_record', result: res });
            if (res && res.recorded && Array.isArray(res.entries)) {
                recordedItems.push(...res.entries);
                currency = res.currency || currency;
            }
        }

        if (recordedItems.length === 0) {
            return { shouldReply: false, reply: '', model, toolEvents };
        }

        const confirmation = formatPassiveLedgerConfirmation(recordedItems, currency);
        const ledger = this.store.getLedger(chatId);
        const shouldReply = Boolean(ledger.autoReply);

        this.store.appendHistory(chatId, 'user', formattedUserText);
        this.store.appendHistory(chatId, 'assistant', confirmation);

        return {
            shouldReply,
            reply: shouldReply ? confirmation : '',
            reactEmoji: ledger.reactEmoji || '',
            model,
            toolEvents
        };
    }

    /**
     * Sandboxed, low-token Away Auto-Reply generator.
     * STRICT PRIVACY FIREWALL:
     * - Zero tools (cannot touch memories, ledgers, other chats, or settings).
     * - ONLY reads style samples and recent conversation from THIS explicitly allowed chat.
     */
    async generateAwayReply({
        chatId,
        altChatId = '',
        chatName = '',
        senderName = '',
        pendingMessages = [],
        rule = {},
        globalNote = ''
    }) {
        if (!this.isConfigured()) {
            return { shouldReply: false, reply: '', reaction: '', urgent: false, model: this.primaryModel };
        }

        const styleSamples = this.store.getOwnerStyleSamples(chatId, 10, altChatId);
        const recentChat = this.store.getRecentMessages(chatId, 10, altChatId);

        const styleBlock =
            styleSamples.length > 0
                ? styleSamples.map((s) => `- ${s.slice(0, 180)}`).join('\n')
                : '(No prior owner messages in this chat yet — use a brief, natural, warm everyday texting tone.)';

        const threadBlock =
            recentChat.length > 0
                ? recentChat
                      .map((m) => `${m.fromMe ? 'Me' : m.sender || senderName || 'Contact'}: ${m.body.slice(0, 220)}`)
                      .join('\n')
                : '(No earlier messages)';

        const newMsgsBlock = pendingMessages.map((m) => `- ${m}`).join('\n');
        const extraNotes = [
            globalNote ? `Current away note: ${globalNote}` : '',
            rule.instructions ? `Special rule for this chat: ${rule.instructions}` : ''
        ]
            .filter(Boolean)
            .join('\n');

        const systemPrompt =
            `You are replying on WhatsApp for the account owner while they are temporarily away from their phone.\n` +
            `Now: ${this._formatDate()} | Chat: ${chatName || senderName || 'Contact'}\n` +
            `${extraNotes ? `${extraNotes}\n` : ''}\n` +
            `Owner's real texting style in THIS chat (match ONLY the language, slang, length, punctuation, and tone — NEVER reuse old facts, ETAs, or details from these samples):\n${styleBlock}\n\n` +
            `Strict Rules:\n` +
            `1. Reply ONLY as the owner would naturally text — keep it brief (1-2 short lines), natural, never robotic or overly formal.\n` +
            `2. Do NOT claim to be an AI or assistant unless the owner's special rule asks you to.\n` +
            `3. NEVER invent facts, prices, schedules, addresses, OTPs, passwords, or make binding promises/money commitments.\n` +
            `4. If the message requires the owner's real decision, commitment, money, urgent help, or info you don't know, deflect naturally in the owner's tone (e.g. busy right now, will check and reply soon) AND prefix your output with [URGENT] (we will strip that tag before sending).\n` +
            `5. Emoji reactions: ONLY if the owner's special rule or away note explicitly asks you to react with an emoji, prefix your output with [REACT:<emoji>] (either alone for reaction-only, or followed by your short text reply). NEVER add [REACT:...] unless explicitly instructed.\n` +
            `6. If no reply is needed (e.g. simple "ok", "thanks", "bye", emoji reaction), output ONLY: NO_REPLY`;

        const userPrompt =
            `Recent conversation in this chat:\n${threadBlock}\n\n` +
            `Latest unanswered message(s) from ${senderName || chatName || 'Contact'}:\n${newMsgsBlock}\n\n` +
            `Write the single best WhatsApp reply (or NO_REPLY):`;

        const messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
        ];

        // Give reasoning models (e.g. gpt-oss-120b) generous completion headroom + low reasoning_effort
        // so thinking tokens never truncate final text into an empty string.
        const modelsToTry = Array.from(new Set([this.primaryModel, ...this.fallbackModels]));
        let raw = '';
        let usedModel = this.primaryModel;

        for (const candidateModel of modelsToTry) {
            let data;
            try {
                data = await this._callModelWithShortRetry(candidateModel, messages, [], {
                    temperature: 0.45,
                    maxTokens: 1000,
                    reasoningEffort: 'low'
                });
            } catch (err) {
                console.warn(`⚠️ Away model ${candidateModel} failed (${err.status || err.name}): ${err.message}`);
                continue;
            }

            usedModel = candidateModel;
            const choice = data?.choices?.[0];
            const content = formatWhatsAppText(choice?.message?.content || '');
            if (!content) {
                console.warn(
                    `⚠️ Away model ${candidateModel} returned empty content (finish_reason=${choice?.finish_reason || 'unknown'}); trying fallback...`
                );
                continue;
            }
            raw = content;
            break;
        }

        if (!raw || /^NO_REPLY\b/i.test(raw)) {
            return { shouldReply: false, reply: '', reaction: '', urgent: false, model: usedModel };
        }

        let urgent = false;
        let reaction = '';

        // Parse optional [URGENT] and [REACT:<emoji>] tags in either order
        for (let pass = 0; pass < 2; pass++) {
            if (/^\[URGENT\]\s*/i.test(raw)) {
                urgent = true;
                raw = raw.replace(/^\[URGENT\]\s*/i, '').trim();
            }
            const reactMatch = raw.match(/^\[REACT:([^\]]+)\]\s*/i);
            if (reactMatch) {
                reaction = reactMatch[1].trim();
                raw = raw.slice(reactMatch[0].length).trim();
            }
        }

        // Strip accidental surrounding quotes models sometimes add
        if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
            raw = raw.slice(1, -1).trim();
        }

        if (/^NO_REPLY\b/i.test(raw)) {
            raw = '';
        }

        if (!raw && !reaction) {
            return { shouldReply: false, reply: '', reaction: '', urgent: false, model: usedModel };
        }

        return { shouldReply: true, reply: raw, reaction, urgent, model: usedModel };
    }
}

module.exports = { AIAssistant };
