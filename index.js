require('dotenv').config();

const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const { MemoryStore } = require('./memoryStore');
const { AIAssistant } = require('./assistant');
const { calculateInput, formatNumber } = require('./calculator');

// Allow overriding the data directory via environment variable for Railway persistent volume
const DATA_DIR = process.env.DATA_DIR || __dirname;

const store = new MemoryStore(DATA_DIR);
const assistant = new AIAssistant(store);

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: DATA_DIR }), // Saves login session to the persistent directory
    puppeteer: {
        protocolTimeout: 60000,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu'
        ]
    }
});

let currentQR = '';

// Loop prevention & per-chat state
const sentBotMessageIds = new Set();
const recentBotBodies = new Map(); // `${chatId}::${body}` -> expiresAtMs
const chatQueues = new Map(); // Serialize replies per chatId
const lastCalcResults = new Map(); // chatId -> last numeric /calc result for chaining
const recentRawMessages = new Map(); // chatId -> fallback ring buffer of recent messages

// Short-lived cache of WhatsApp chat directory (avoids hammering Puppeteer getChats)
let chatDirectoryCache = { ts: 0, chats: [] };

function rememberOutgoingBody(chatId, text) {
    const now = Date.now();
    for (const [key, exp] of recentBotBodies.entries()) {
        if (exp < now) recentBotBodies.delete(key);
    }
    recentBotBodies.set(`${chatId}::${text.trim()}`, now + 20000);
}

function isBotSelfMessage(msg, chatId) {
    if (!msg.fromMe) return false;
    const serializedId = msg.id && msg.id._serialized;
    if (serializedId && sentBotMessageIds.has(serializedId)) {
        sentBotMessageIds.delete(serializedId);
        return true;
    }
    const bodyKey = `${chatId}::${(msg.body || '').trim()}`;
    const exp = recentBotBodies.get(bodyKey);
    if (exp && exp >= Date.now()) {
        return true;
    }
    return false;
}

function recordRawMessage(chatId, sender, body) {
    if (!body) return;
    if (!recentRawMessages.has(chatId)) {
        recentRawMessages.set(chatId, []);
    }
    const list = recentRawMessages.get(chatId);
    list.push({
        sender: sender || 'Unknown',
        body,
        time: new Date().toISOString()
    });
    if (list.length > 40) {
        list.splice(0, list.length - 40);
    }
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
    const chunks = splitMessage(text);
    for (const chunk of chunks) {
        rememberOutgoingBody(chatId, chunk);
        const sent = await client.sendMessage(chatId, chunk);
        const serializedId = sent && sent.id && sent.id._serialized;
        if (serializedId) {
            sentBotMessageIds.add(serializedId);
            if (sentBotMessageIds.size > 500) {
                const first = sentBotMessageIds.values().next().value;
                sentBotMessageIds.delete(first);
            }
        }
    }
}

async function getSenderName(msg) {
    if (msg.fromMe) return 'Owner';
    if (msg._data && msg._data.notifyName) return msg._data.notifyName;
    try {
        const contact = await msg.getContact();
        return contact.pushname || contact.name || contact.number || '';
    } catch {
        return '';
    }
}

async function getChatNameSafe(msg, fallbackId) {
    try {
        const chat = await msg.getChat();
        return (chat && chat.name) || fallbackId;
    } catch {
        return fallbackId;
    }
}

async function getWhatsAppChatDirectory(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && chatDirectoryCache.chats.length > 0 && now - chatDirectoryCache.ts < 60000) {
        return chatDirectoryCache.chats;
    }
    try {
        const rawChats = await Promise.race([
            client.getChats(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('getChats timeout')), 20000))
        ]);
        const mapped = (rawChats || [])
            .filter((c) => c && c.id && c.id._serialized && c.id._serialized !== 'status@broadcast')
            .map((c) => ({
                chatId: c.id._serialized,
                name: (c.name || c.id.user || c.id._serialized).trim(),
                isGroup: Boolean(c.isGroup || c.id._serialized.includes('@g.us'))
            }));
        chatDirectoryCache = { ts: now, chats: mapped };
        return mapped;
    } catch (err) {
        console.warn('⚠️ Failed to refresh chat directory:', err.message);
        return chatDirectoryCache.chats;
    }
}

function createChatController({ currentChatId, currentChatName, currentMsg, canManageOtherChats }) {
    return {
        async listChats({ query = '', groupsOnly = true } = {}) {
            if (!canManageOtherChats) {
                return { error: 'Listing other chats is only allowed from your private Boss Chat.' };
            }
            const dir = await getWhatsAppChatDirectory();
            const q = String(query || '').trim().toLowerCase();
            const filtered = dir
                .filter((c) => (!groupsOnly || c.isGroup))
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

            // Direct WhatsApp chat ID
            if (/@(g|c)\.us$/i.test(raw)) {
                const dir = await getWhatsAppChatDirectory();
                const hit = dir.find((c) => c.chatId === raw);
                return { chatId: raw, name: hit ? hit.name : raw };
            }

            const needle = raw.toLowerCase();
            const dir = await getWhatsAppChatDirectory();
            // Merge known ledgers in case directory cache is empty
            const knownById = new Map(dir.map((c) => [c.chatId, c]));
            for (const l of store.getAllLedgersOverview()) {
                if (!knownById.has(l.chatId)) {
                    knownById.set(l.chatId, {
                        chatId: l.chatId,
                        name: l.chatName || l.chatId,
                        isGroup: l.chatId.includes('@g.us')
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
            try {
                const chat =
                    targetChatId === currentChatId
                        ? await currentMsg.getChat()
                        : await client.getChatById(targetChatId);
                const fetched = await chat.fetchMessages({ limit });
                if (Array.isArray(fetched) && fetched.length > 0) {
                    return fetched
                        .filter((m) => m.body && m.body.trim())
                        .map((m) => ({
                            sender: m.fromMe
                                ? 'Owner/Bot'
                                : (m._data && m._data.notifyName) || m.author || m.from || 'Member',
                            body: m.body.trim(),
                            time: m.timestamp ? new Date(m.timestamp * 1000).toISOString() : ''
                        }));
                }
            } catch (err) {
                console.warn(`⚠️ fetchMessages(${targetChatId}) failed, using buffer:`, err.message);
            }
            return (recentRawMessages.get(targetChatId) || []).slice(-limit);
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
        `_Tracked groups:_ *${activeLedgers}* | _Memories:_ *${store.getMemories().length}*`
    );
}

async function handleAIRequest(msg, chatId, isGroup, promptText) {
    if (!assistant.isConfigured()) {
        await sendBotMessage(
            chatId,
            '⚠️ AI is not configured yet. Please set `GROQ_API_KEY` in your environment variables.'
        );
        return;
    }

    let chat = null;
    try {
        chat = await msg.getChat();
        await chat.sendStateTyping();
    } catch {
        // Non-fatal if typing state fails
    }

    try {
        const senderName = await getSenderName(msg);
        const chatName = (chat && chat.name) || (await getChatNameSafe(msg, chatId));
        // Cross-group management is allowed in your Boss Chat or when sent from the bot owner's account
        const canManageOtherChats = store.isAssistantChat(chatId) || Boolean(msg.fromMe);
        const chatController = createChatController({
            currentChatId: chatId,
            currentChatName: chatName,
            currentMsg: msg,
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
        if (chat) {
            try {
                await chat.clearState();
            } catch {
                // Ignore clearState errors
            }
        }
    }
}

async function handlePassiveAccountant(msg, chatId, isGroup, body) {
    if (!assistant.isConfigured()) return;
    if (!looksLikeTransactionOrCalc(body)) return;

    try {
        const senderName = await getSenderName(msg);
        const chatName = await getChatNameSafe(msg, chatId);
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

async function handleIncomingMessage(msg, chatId, isGroup) {
    const body = (msg.body || '').trim();
    if (!body) return;

    const senderName = await getSenderName(msg);
    recordRawMessage(chatId, senderName, body);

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

client.on('qr', (qr) => {
    qrcode.generate(qr, { small: true });
    currentQR = qr;
    console.log('\n=============================================');
    console.log('🔗 CLICK THIS LINK TO SEE YOUR QR CODE IMG:');
    console.log(`https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(qr)}`);
    console.log('=============================================\n');
});

client.on('ready', () => {
    currentQR = '';
    console.log(`WhatsApp AI Assistant is online! (Model: ${assistant.primaryModel})`);
    console.log(`📂 Data directory: ${DATA_DIR}`);
    console.log(`💬 Boss chats: ${store.getAssistantChats().length}`);
    console.log(`📒 Auto-accountant groups: ${store.getEnabledLedgerChats().length}`);
    console.log(`🧠 Saved long-term memories: ${store.getMemories().length}`);

    if (!assistant.isConfigured()) {
        console.warn('⚠️ WARNING: GROQ_API_KEY (or AI_API_KEY) is not set!');
    }

    // 1. Aggressive Watchdog: Pings WhatsApp servers every 5 minutes
    setInterval(async () => {
        try {
            const state = await Promise.race([
                client.getState(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Watchdog timeout')), 60000))
            ]);

            if (state && state !== 'CONNECTED') {
                console.log('❌ Watchdog detected broken connection:', state);
                process.exit(0);
            }
        } catch (err) {
            console.error('❌ Watchdog detected freeze or crash. Rebooting...', err.message);
            process.exit(0);
        }
    }, 5 * 60 * 1000);

    // 2. Memory Wipe: Reboot gracefully every 6 hours exactly to prevent memory-related freezes
    setTimeout(() => {
        console.log('🔄 Performing 6-hour scheduled memory clear...');
        process.exit(0);
    }, 6 * 60 * 60 * 1000);

    // 3. Keep-Alive: Prevent inactivity sleep by fetching chats every 10 minutes
    setInterval(async () => {
        const time = new Date().toLocaleTimeString();
        try {
            console.log(`💓 [${time}] Sending keep-alive heartbeat...`);
            await Promise.race([
                client.getChats(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Heartbeat Timeout')), 30000))
            ]);
        } catch (err) {
            console.error(`❌ [${time}] Keep-alive failed:`, err.message);
        }
    }, 10 * 60 * 1000); // 10 minutes
});

// Auto-healing: If connection drops, crash the app so Railway auto-reboots and reconnects it fresh
client.on('disconnected', (reason) => {
    console.log('❌ WhatsApp Disconnected:', reason);
    console.log('Rebooting container to reconnect...');
    process.exit(0);
});

client.on('auth_failure', (msg) => {
    console.error('❌ Authentication failed:', msg);
    process.exit(0);
});

client.on('message_create', (msg) => {
    // When YOU send a message, the chat ID is in msg.to. Otherwise, it's msg.from.
    const chatId = msg.fromMe ? msg.to : msg.from;
    if (!chatId || chatId === 'status@broadcast') return;

    // Never respond to our own bot replies
    if (isBotSelfMessage(msg, chatId)) return;

    const isGroup = chatId.includes('@g.us');
    console.log(`📨 [${isGroup ? 'Group' : 'DM'}] Chat ID: ${chatId}`);

    enqueueForChat(chatId, () => handleIncomingMessage(msg, chatId, isGroup));
});

client.initialize();

// Setup a simple Express App to accept HTTP pings unconditionally.
const app = express();

app.get('/', (req, res) => {
    if (currentQR) {
        res.send(`
            <html>
            <body style="display:flex; justify-content:center; align-items:center; height:100vh; font-family: sans-serif; background-color: #f0f2f5; margin: 0;">
                <div style="text-align:center; padding: 40px; background: white; border-radius: 10px; box-shadow: 0 4px 12px rgba(0,0,0,0.1);">
                    <h2 style="margin-top: 0; color: #128c7e;">WhatsApp Login</h2>
                    <p style="color: #666; margin-bottom: 25px;">Scan this QR Code using the WhatsApp app<br/><b>(Settings > Linked Devices > Link a Device)</b></p>
                    <img src="https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(currentQR)}" alt="QR Code" style="border: 1px solid #ddd; padding: 10px; border-radius: 5px;" />
                    <p style="color: #888; margin-top: 25px; font-size: 14px;"><em>Code not scanning or expired? Just refresh this page!</em></p>
                </div>
            </body>
            </html>
        `);
    } else {
        res.send('WhatsApp AI Assistant is awake and running!');
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Express server is listening on port ${PORT} to keep the bot alive!`);
});
