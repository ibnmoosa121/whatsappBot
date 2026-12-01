require('dotenv').config();

const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const express = require('express');
const pino = require('pino');
const { MemoryStore } = require('./memoryStore');
const { AIAssistant } = require('./assistant');
const { calculateInput, formatNumber } = require('./calculator');

// Allow overriding the data directory via environment variable for Railway persistent volume
const DATA_DIR = process.env.DATA_DIR || __dirname;
const AUTH_DIR = path.join(DATA_DIR, 'baileys_auth');

const store = new MemoryStore(DATA_DIR);
const assistant = new AIAssistant(store);

let sock = null;
let baileys = null;
let currentQR = '';
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;

// Loop prevention & per-chat state
const sentBotMessageIds = new Set();
const recentBotBodies = new Map(); // `${chatId}::${body}` -> expiresAtMs
const chatQueues = new Map(); // Serialize replies per chatId
const lastCalcResults = new Map(); // chatId -> last numeric /calc result for chaining

// Chat directory cache (groups + known DM names)
const knownChats = new Map(); // chatId -> { chatId, name, isGroup }
let groupSyncTs = 0;

function rememberOutgoingBody(chatId, text) {
    const now = Date.now();
    for (const [key, exp] of recentBotBodies.entries()) {
        if (exp < now) recentBotBodies.delete(key);
    }
    recentBotBodies.set(`${chatId}::${text.trim()}`, now + 20000);
}

function isBotSelfMessage(msg, chatId, body) {
    if (!msg.key?.fromMe) return false;
    const msgId = msg.key.id;
    if (msgId && sentBotMessageIds.has(msgId)) {
        sentBotMessageIds.delete(msgId);
        return true;
    }
    const bodyKey = `${chatId}::${body.trim()}`;
    const exp = recentBotBodies.get(bodyKey);
    if (exp && exp >= Date.now()) {
        return true;
    }
    return false;
}

function extractMessageText(msg) {
    if (!msg || !msg.message) return '';
    const content = baileys?.normalizeMessageContent
        ? baileys.normalizeMessageContent(msg.message)
        : msg.message;
    if (!content) return '';

    return (
        content.conversation ||
        content.extendedTextMessage?.text ||
        content.imageMessage?.caption ||
        content.videoMessage?.caption ||
        content.documentMessage?.caption ||
        ''
    ).trim();
}

function splitMessage(text, maxLen = 4000) {
    const str = String(text || '').trim();
    if (str.length <= maxLen) return [str];

    const chunks = [];
    let remaining = str;
    while (remaining.length > maxLen) {
        let cut = remaining.lastIndexOf('\n', maxLen);
        if (cut < maxLen * 0.5) {
            cut = remaining.lastIndexOf(' ', maxLen);
        }
        if (cut < maxLen * 0.5) {
            cut = maxLen;
        }
        chunks.push(remaining.slice(0, cut).trim());
        remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

async function sendBotMessage(chatId, text) {
    if (!sock) throw new Error('WhatsApp socket not connected yet.');
    const chunks = splitMessage(text);
    for (const chunk of chunks) {
        rememberOutgoingBody(chatId, chunk);
        const sent = await sock.sendMessage(chatId, { text: chunk });
        const sentId = sent?.key?.id;
        if (sentId) {
            sentBotMessageIds.add(sentId);
            if (sentBotMessageIds.size > 500) {
                const first = sentBotMessageIds.values().next().value;
                sentBotMessageIds.delete(first);
            }
        }
    }
}

function upsertKnownChat(chatId, name, isGroup) {
    if (!chatId || chatId === 'status@broadcast') return;
    const existing = knownChats.get(chatId);
    const cleanedName = String(name || '').trim();
    knownChats.set(chatId, {
        chatId,
        name: cleanedName || existing?.name || chatId.split('@')[0],
        isGroup: typeof isGroup === 'boolean' ? isGroup : chatId.endsWith('@g.us')
    });
}

async function syncGroupDirectory(forceRefresh = false) {
    const now = Date.now();
    if (!sock || !isConnected) return Array.from(knownChats.values());
    if (!forceRefresh && now - groupSyncTs < 60000 && groupSyncTs > 0) {
        return Array.from(knownChats.values());
    }
    try {
        const groups = await Promise.race([
            sock.groupFetchAllParticipating(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('groupFetch timeout')), 15000))
        ]);
        for (const [jid, meta] of Object.entries(groups || {})) {
            upsertKnownChat(jid, meta?.subject || jid, true);
        }
        groupSyncTs = now;
    } catch (err) {
        console.warn('⚠️ Failed to sync group directory:', err.message);
    }
    return Array.from(knownChats.values());
}

async function getChatName(chatId, isGroup) {
    const cached = knownChats.get(chatId);
    if (cached && cached.name && cached.name !== chatId.split('@')[0]) {
        return cached.name;
    }
    if (isGroup && sock && isConnected) {
        try {
            const meta = await sock.groupMetadata(chatId);
            if (meta?.subject) {
                upsertKnownChat(chatId, meta.subject, true);
                return meta.subject;
            }
        } catch {
            // Fall through to cached/fallback name
        }
    }
    return cached?.name || chatId;
}

function getSenderName(msg) {
    if (msg.key?.fromMe) return 'Owner';
    if (msg.pushName && msg.pushName.trim()) return msg.pushName.trim();
    const jid = msg.key?.participant || msg.key?.remoteJid || '';
    return jid.split('@')[0] || 'Member';
}

function createChatController({ currentChatId, currentChatName, canManageOtherChats }) {
    return {
        async listChats({ query = '', groupsOnly = true } = {}) {
            if (!canManageOtherChats) {
                return { error: 'Listing other chats is only allowed from your private Boss Chat.' };
            }
            const dir = await syncGroupDirectory();
            const q = String(query || '').trim().toLowerCase();
            const filtered = dir
                .filter((c) => !groupsOnly || c.isGroup)
                .filter((c) => !q || c.name.toLowerCase().includes(q))
                .slice(0, 30)
                .map((c) => {
                    const l = store.getLedger(c.chatId);
                    return {
                        name: c.name,
                        chatId: c.chatId,
                        isGroup: c.isGroup,
                        ledgerEnabled: Boolean(l.enabled),
                        autoReply: Boolean(l.autoReply),
                        balance: l.balance || 0,
                        currency: l.currency || ''
                    };
                });
            return { count: filtered.length, chats: filtered };
        },

        async resolveChat(target) {
            const raw = String(target || '').trim();
            if (!raw || raw === currentChatId || raw.toLowerCase() === 'this' || raw.toLowerCase() === 'here') {
                return { chatId: currentChatId, name: currentChatName || currentChatId };
            }

            if (!canManageOtherChats) {
                return { error: 'Managing other chats/groups is only allowed from your private Boss Chat.' };
            }

            // Direct WhatsApp JID
            if (/@(g\.us|s\.whatsapp\.net|lid|c\.us)$/i.test(raw)) {
                const dir = await syncGroupDirectory();
                const hit = dir.find((c) => c.chatId === raw);
                return { chatId: raw, name: hit ? hit.name : raw };
            }

            const needle = raw.toLowerCase();
            const dir = await syncGroupDirectory();
            const knownById = new Map(dir.map((c) => [c.chatId, c]));
            for (const l of store.getAllLedgersOverview()) {
                if (!knownById.has(l.chatId)) {
                    knownById.set(l.chatId, {
                        chatId: l.chatId,
                        name: l.chatName || l.chatId,
                        isGroup: l.chatId.endsWith('@g.us')
                    });
                }
            }
            const allChats = Array.from(knownById.values());

            // 1. Exact case-insensitive match (prefer group)
            const exact = allChats.filter((c) => c.name.toLowerCase() === needle);
            if (exact.length === 1) return exact[0];
            if (exact.length > 1) {
                const exactGroups = exact.filter((c) => c.isGroup);
                if (exactGroups.length === 1) return exactGroups[0];
                return {
                    ambiguous: true,
                    message: `Multiple chats named "${raw}" found. Ask the user to clarify.`,
                    matches: exact.map((c) => ({ name: c.name, chatId: c.chatId, isGroup: c.isGroup }))
                };
            }

            // 2. Substring match (prefer unique group match)
            const partial = allChats.filter((c) => c.name.toLowerCase().includes(needle));
            if (partial.length === 1) return partial[0];
            if (partial.length > 1) {
                const partialGroups = partial.filter((c) => c.isGroup);
                if (partialGroups.length === 1) return partialGroups[0];
                return {
                    ambiguous: true,
                    message: `Multiple chats matched "${raw}". Ask the user which one they mean.`,
                    matches: (partialGroups.length > 0 ? partialGroups : partial)
                        .slice(0, 10)
                        .map((c) => ({ name: c.name, chatId: c.chatId, isGroup: c.isGroup }))
                };
            }

            const availableGroups = allChats
                .filter((c) => c.isGroup)
                .slice(0, 15)
                .map((c) => c.name);
            return {
                error: `No chat or group found matching "${raw}".`,
                availableGroups
            };
        },

        async fetchRecentMessages(targetChatId, limit = 25) {
            return store.getRecentMessages(targetChatId, limit);
        }
    };
}

function enqueueForChat(chatId, task) {
    const prev = chatQueues.get(chatId) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(task)
        .catch((err) => {
            console.error(`❌ Error handling message in ${chatId}:`, err.message);
        })
        .finally(() => {
            if (chatQueues.get(chatId) === next) {
                chatQueues.delete(chatId);
            }
        });
    chatQueues.set(chatId, next);
}

// Fast local pre-filter so casual group messages never trigger unnecessary AI API calls
function looksLikeTransactionOrCalc(body) {
    if (!/\d/.test(body)) return false;
    if (/^\s*[\+\-]\s*\d/.test(body)) return true;
    if (/\d\s*[\+\-\*\/×÷=]\s*\d/.test(body)) return true;
    if (
        /\b(paid|pay|payment|rec|recv|received|sent|send|transfer|transferred|cash|credit|debit|add|added|deduct|deducted|minus|plus|sar|usd|inr|aed|usdt|eur|gbp|rs|total|deposit|withdraw|bill|expense|invoice|advance|settled|settlement|balance|rate|commission|profit|loss|gave|got|owe|owed|due)\b/i.test(
            body
        )
    ) {
        return true;
    }
    return false;
}

function formatCalcReply(result) {
    if (result.mode === 'multiline') {
        const lines = result.breakdown
            .map((item) => `• ${item.expr} = *${item.formatted}*`)
            .join('\n');
        return `🧮 *Calculation:*\n${lines}\n\n*Total:* *${result.formatted}*`;
    }

    if (result.mode === 'steps') {
        const lines = result.steps
            .map((step, idx) => {
                let check = '';
                if (step.claimed !== undefined) {
                    const diff = Math.abs(step.claimed - step.value);
                    check = diff <= 0.5 ? ' ✅' : ` _(wrote ${formatNumber(step.claimed, 2)})_`;
                }
                return `${idx + 1}. ${step.expr} = *${step.formatted}*${check}`;
            })
            .join('\n');
        return `🧮 *Step-by-Step:*\n${lines}\n\n*Result:* *${result.formatted}*`;
    }

    return `🧮 ${result.expression} = *${result.formatted}*`;
}

function formatBotStatusMessage(chatId) {
    const isBossChat = store.isAssistantChat(chatId);
    const ledger = store.getLedger(chatId);
    const activeLedgers = store.getEnabledLedgerChats().length;
    const ramMB = Math.round(process.memoryUsage().rss / (1024 * 1024));

    return (
        `🤖 *WhatsApp AI Assistant & Accountant*\n\n` +
        `*Only 3 Commands to Remember:*\n` +
        `• */ai <anything>* — Talk to your AI anywhere _(not even needed inside your Boss Chat!)_\n` +
        `• */calc <math>* — Instant exact calculator (e.g. \`/calc 55648 + 55645\`, \`/calc 100000 / 3.82 + 100\`, chain with \`/calc + 100\`)\n` +
        `• */bot on* / */bot off* — Set or unset this chat as your private always-on *Boss Chat*\n\n` +
        `*Everything Else Works in Plain English:*\n` +
        `• _"Remember that..." / "What do you remember about me?" / "Forget..."_\n` +
        `• _"Be the accountant for SBT group in SAR, track quietly without replying"_\n` +
        `• _"Check recent messages in SBT and give me the balance"_\n` +
        `• _"Undo the last entry in SBT" / "Reset this chat"_\n\n` +
        `_This chat:_ Boss Chat *${isBossChat ? 'ON' : 'OFF'}* | Auto-Ledger *${ledger.enabled ? (ledger.autoReply ? 'ON' : 'SILENT') : 'OFF'}*\n` +
        `_Tracked groups:_ *${activeLedgers}* | _Memories:_ *${store.getMemories().length}* | _RAM:_ *${ramMB} MB*`
    );
}

async function setTyping(chatId, typing) {
    if (!sock || !isConnected) return;
    try {
        await sock.sendPresenceUpdate(typing ? 'composing' : 'paused', chatId);
    } catch {
        // Non-fatal
    }
}

async function handleAIRequest(msg, chatId, isGroup, promptText) {
    if (!assistant.isConfigured()) {
        await sendBotMessage(
            chatId,
            '⚠️ AI is not configured yet. Please set `GROQ_API_KEY` in your environment variables.'
        );
        return;
    }

    await setTyping(chatId, true);

    try {
        const senderName = getSenderName(msg);
        const chatName = await getChatName(chatId, isGroup);
        // Cross-group management is allowed in your Boss Chat or when sent from your own WhatsApp account
        const canManageOtherChats = store.isAssistantChat(chatId) || Boolean(msg.key?.fromMe);
        const chatController = createChatController({
            currentChatId: chatId,
            currentChatName: chatName,
            canManageOtherChats
        });

        const { reply, model } = await assistant.chat({
            chatId,
            chatName,
            userText: promptText,
            isGroup,
            senderName,
            canManageOtherChats,
            chatController
        });

        console.log(`🤖 Replied in ${chatName} using ${model} (${reply.length} chars)`);
        await sendBotMessage(chatId, reply);
    } catch (err) {
        console.error('❌ AI request failed:', err.message);
        await sendBotMessage(
            chatId,
            `⚠️ Sorry, I couldn't reach the AI right now (${err.message}). Please try again in a moment.`
        );
    } finally {
        await setTyping(chatId, false);
    }
}

async function handlePassiveAccountant(msg, chatId, isGroup, body) {
    if (!assistant.isConfigured()) return;
    if (!looksLikeTransactionOrCalc(body)) return;

    try {
        const senderName = getSenderName(msg);
        const chatName = await getChatName(chatId, isGroup);
        const { shouldReply, reply, model } = await assistant.processAccountantMessage({
            chatId,
            chatName,
            userText: body,
            isGroup,
            senderName
        });

        if (shouldReply && reply) {
            console.log(`📒 Accountant replied in ${chatName} using ${model}`);
            await sendBotMessage(chatId, reply);
        }
    } catch (err) {
        console.error('❌ Passive accountant error:', err.message);
    }
}

async function handleIncomingMessage(msg, chatId, isGroup, body) {
    // Only 3 commands: /ai, /calc, /bot
    const cmdMatch = body.match(/^\/(ai|calc|bot)(?:\s+([\s\S]+))?$/i);

    if (cmdMatch) {
        const cmd = cmdMatch[1].toLowerCase();
        const arg = (cmdMatch[2] || '').trim();

        if (cmd === 'bot') {
            const sub = arg.toLowerCase();
            if (sub === 'on') {
                const added = store.addAssistantChat(chatId);
                await sendBotMessage(
                    chatId,
                    added
                        ? '✅ *Boss Chat mode ON!*\nJust talk to me naturally here (no `/ai` needed) — you can chat, do math, manage memories, and control ledgers for any of your other groups by name.\nSend `/bot off` anytime to disable.'
                        : 'ℹ️ This chat is already set as your always-on Boss Chat.'
                );
                return;
            }
            if (sub === 'off') {
                const removed = store.removeAssistantChat(chatId);
                const stillInEnv = store.isAssistantChat(chatId);
                await sendBotMessage(
                    chatId,
                    stillInEnv
                        ? 'ℹ️ This chat is still enabled via the `ASSISTANT_CHATS` environment variable.'
                        : removed
                          ? '✅ *Boss Chat mode OFF.* You can still reach me anywhere using `/ai <message>`.'
                          : 'ℹ️ Boss Chat mode was not active here.'
                );
                return;
            }
            await sendBotMessage(chatId, formatBotStatusMessage(chatId));
            return;
        }

        if (cmd === 'calc') {
            if (!arg) {
                await sendBotMessage(
                    chatId,
                    '🧮 *Examples:*\n• `/calc 55648 + 55645`\n• `/calc 100000 / 3.82 + 100`\n• `/calc + 100` _(chains onto previous result)_'
                );
                return;
            }
            try {
                const prev = lastCalcResults.has(chatId) ? lastCalcResults.get(chatId) : null;
                const result = calculateInput(arg, prev);
                lastCalcResults.set(chatId, result.rounded2);
                await sendBotMessage(chatId, formatCalcReply(result));
            } catch (err) {
                await sendBotMessage(chatId, `⚠️ Couldn't calculate that: ${err.message}`);
            }
            return;
        }

        if (cmd === 'ai') {
            if (!arg) {
                await sendBotMessage(chatId, 'Usage: `/ai <anything you want me to do or answer>`');
                return;
            }
            await handleAIRequest(msg, chatId, isGroup, arg);
            return;
        }
    }

    // Inside your private Boss Chat, every regular message goes directly to the AI
    if (store.isAssistantChat(chatId)) {
        await handleAIRequest(msg, chatId, isGroup, body);
        return;
    }

    // In groups with Auto-Accountant enabled, watch for +/- transactions & calculations
    if (store.isLedgerEnabled(chatId)) {
        await handlePassiveAccountant(msg, chatId, isGroup, body);
    }
}

function scheduleReconnect(delayMs) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startWhatsApp().catch((err) => {
            console.error('❌ Failed to restart WhatsApp socket:', err.message);
            scheduleReconnect(10000);
        });
    }, delayMs);
}

async function startWhatsApp() {
    if (!baileys) {
        baileys = await import('@whiskeysockets/baileys');
    }

    const {
        default: makeWASocket,
        useMultiFileAuthState,
        makeCacheableSignalKeyStore,
        fetchLatestBaileysVersion,
        DisconnectReason,
        Browsers,
        isJidGroup,
        isJidBroadcast,
        isJidStatusBroadcast,
        isJidNewsletter
    } = baileys;

    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version;
    try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
    } catch (err) {
        console.warn('⚠️ Could not fetch latest WA version, using Baileys default:', err.message);
    }

    sock = makeWASocket({
        version,
        logger,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        keepAliveIntervalMs: 30000,
        generateHighQualityLinkPreview: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            currentQR = qr;
            isConnected = false;
            qrcode.generate(qr, { small: true });
            console.log('\n=============================================');
            console.log('🔗 CLICK THIS LINK TO SEE YOUR QR CODE IMG:');
            console.log(`https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(qr)}`);
            console.log('=============================================\n');
        }

        if (connection === 'open') {
            currentQR = '';
            isConnected = true;
            reconnectAttempts = 0;
            const ramMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
            console.log(`✅ WhatsApp AI Assistant (Baileys) is online! (Model: ${assistant.primaryModel}, RAM: ${ramMB} MB)`);
            console.log(`📂 Data directory: ${DATA_DIR}`);
            console.log(`💬 Boss chats: ${store.getAssistantChats().length}`);
            console.log(`📒 Auto-accountant groups: ${store.getEnabledLedgerChats().length}`);
            console.log(`🧠 Saved long-term memories: ${store.getMemories().length}`);

            if (!assistant.isConfigured()) {
                console.warn('⚠️ WARNING: GROQ_API_KEY (or AI_API_KEY) is not set!');
            }

            // Populate group directory in the background for cross-group Boss Chat commands
            syncGroupDirectory(true).catch(() => {});
        }

        if (connection === 'close') {
            isConnected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const reasonText = lastDisconnect?.error?.message || String(statusCode || 'unknown');
            console.log(`❌ WhatsApp connection closed (code=${statusCode}): ${reasonText}`);

            if (statusCode === DisconnectReason.loggedOut) {
                console.log('🔑 Session logged out. Clearing auth folder to generate a fresh QR code...');
                currentQR = '';
                try {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                } catch (err) {
                    console.error('Failed to clear auth dir:', err.message);
                }
                scheduleReconnect(2000);
                return;
            }

            if (statusCode === DisconnectReason.restartRequired) {
                console.log('🔄 WhatsApp requested stream restart (normal after QR scan). Reconnecting...');
                scheduleReconnect(1000);
                return;
            }

            if (statusCode === DisconnectReason.connectionReplaced) {
                console.log('⚠️ Connection replaced by another session. Waiting 15s before retry...');
                scheduleReconnect(15000);
                return;
            }

            reconnectAttempts++;
            const backoff = Math.min(3000 * Math.pow(1.5, reconnectAttempts - 1), 30000);
            console.log(`🔄 Reconnecting in ${Math.round(backoff / 1000)}s (attempt ${reconnectAttempts})...`);
            scheduleReconnect(backoff);
        }
    });

    // Keep chat/group directory updated passively
    sock.ev.on('chats.upsert', (chats) => {
        for (const c of chats || []) {
            if (c?.id) upsertKnownChat(c.id, c.name || c.subject || '', c.id.endsWith('@g.us'));
        }
    });

    sock.ev.on('groups.upsert', (groups) => {
        for (const g of groups || []) {
            if (g?.id) upsertKnownChat(g.id, g.subject || '', true);
        }
    });

    sock.ev.on('groups.update', (updates) => {
        for (const u of updates || []) {
            if (u?.id && u?.subject) upsertKnownChat(u.id, u.subject, true);
        }
    });

    // Capture initial history sync messages & chat names without triggering replies
    sock.ev.on('messaging-history.set', ({ chats, messages }) => {
        for (const c of chats || []) {
            if (c?.id) upsertKnownChat(c.id, c.name || c.subject || '', c.id.endsWith('@g.us'));
        }
        for (const m of messages || []) {
            const jid = m?.key?.remoteJid;
            if (!jid || isJidStatusBroadcast(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) continue;
            const text = extractMessageText(m);
            if (!text) continue;
            const ts = m.messageTimestamp ? new Date(Number(m.messageTimestamp) * 1000).toISOString() : '';
            store.recordRecentMessage(jid, {
                id: m.key.id,
                sender: getSenderName(m),
                body: text,
                time: ts
            });
        }
    });

    sock.ev.on('messages.upsert', (event) => {
        const msgs = event?.messages || [];
        const isLiveNotify = event?.type === 'notify';

        for (const msg of msgs) {
            const chatId = msg?.key?.remoteJid;
            if (!chatId) continue;
            if (isJidStatusBroadcast(chatId) || isJidBroadcast(chatId) || isJidNewsletter(chatId)) continue;

            const body = extractMessageText(msg);
            if (!body) continue;

            // Record every non-empty message (live or synced) into rolling buffer for read_chat_messages
            const ts = msg.messageTimestamp ? new Date(Number(msg.messageTimestamp) * 1000).toISOString() : '';
            store.recordRecentMessage(chatId, {
                id: msg.key.id,
                sender: getSenderName(msg),
                body,
                time: ts
            });

            // Only respond to live incoming/outgoing notifications (never history replay)
            if (!isLiveNotify) continue;

            // Never respond to our own bot replies
            if (isBotSelfMessage(msg, chatId, body)) continue;

            const isGroup = isJidGroup(chatId);
            if (!isGroup && msg.pushName && !msg.key?.fromMe) {
                upsertKnownChat(chatId, msg.pushName, false);
            }

            console.log(`📨 [${isGroup ? 'Group' : 'DM'}] Chat ID: ${chatId}`);
            enqueueForChat(chatId, () => handleIncomingMessage(msg, chatId, isGroup, body));
        }
    });
}

// Express web dashboard (QR login page + health/RAM endpoint)
const app = express();

app.get('/', (req, res) => {
    if (currentQR) {
        res.send(`
            <html>
            <body style="display:flex; justify-content:center; align-items:center; height:100vh; font-family: sans-serif; background-color: #f0f2f5; margin: 0;">
                <div style="text-align:center; padding: 40px; background: white; border-radius: 10px; box-shadow: 0 4px 12px rgba(0,0,0,0.1);">
                    <h2 style="margin-top: 0; color: #128c7e;">WhatsApp Login (Baileys)</h2>
                    <p style="color: #666; margin-bottom: 25px;">Scan this QR Code using the WhatsApp app<br/><b>(Settings > Linked Devices > Link a Device)</b></p>
                    <img src="https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(currentQR)}" alt="QR Code" style="border: 1px solid #ddd; padding: 10px; border-radius: 5px;" />
                    <p style="color: #888; margin-top: 25px; font-size: 14px;"><em>Code not scanning or expired? Just refresh this page!</em></p>
                </div>
            </body>
            </html>
        `);
    } else if (isConnected) {
        const ramMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
        res.send(`WhatsApp AI Assistant (Baileys) is connected and running! (RAM: ${ramMB} MB)`);
    } else {
        res.send('WhatsApp AI Assistant is connecting... Refresh in a few seconds for QR code if needed.');
    }
});

app.get('/health', (req, res) => {
    res.json({
        status: isConnected ? 'connected' : currentQR ? 'awaiting_qr' : 'connecting',
        engine: 'baileys',
        model: assistant.primaryModel,
        memoryMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        uptimeSeconds: Math.round(process.uptime())
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Express server listening on port ${PORT}`);
});

startWhatsApp().catch((err) => {
    console.error('❌ Fatal startup error:', err);
    scheduleReconnect(5000);
});
