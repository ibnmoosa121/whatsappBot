require('dotenv').config();

const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const { MemoryStore } = require('./memoryStore');
const { AIAssistant } = require('./assistant');
const { calculateInput, formatNumber } = require('./calculator');
const { createWebApp } = require('./webServer');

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
const pendingAwayTimers = new Map(); // canonicalRuleKey -> { timer, chatId, altChatId, chatName, senderName, messages: [] }
const awayPauseNotified = new Set(); // canonicalRuleKey -> already notified Boss Chat about cap pause

// Group sync throttle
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
    const sentIds = [];
    for (const chunk of chunks) {
        rememberOutgoingBody(chatId, chunk);
        const sent = await sock.sendMessage(chatId, { text: chunk });
        const sentId = sent?.key?.id;
        if (sentId) {
            sentIds.push(sentId);
            sentBotMessageIds.add(sentId);
            if (sentBotMessageIds.size > 500) {
                const first = sentBotMessageIds.values().next().value;
                sentBotMessageIds.delete(first);
            }
        }
    }
    return sentIds;
}

async function sendReaction(chatId, key, emoji) {
    if (!sock || !isConnected) throw new Error('WhatsApp socket not connected yet.');
    if (!chatId || !key || !key.id) throw new Error('Missing WhatsApp message key for reaction.');
    const targetJid = key.remoteJid || chatId;
    await sock.sendMessage(targetJid, {
        react: {
            text: String(emoji || ''),
            key
        }
    });
}

function upsertKnownChat(chatId, name, isGroup, extra = {}) {
    if (!chatId || chatId === 'status@broadcast') return;
    store.upsertKnownChat(chatId, {
        name: name || '',
        notify: extra.notify || '',
        altChatId: extra.altChatId || '',
        isGroup: typeof isGroup === 'boolean' ? isGroup : chatId.endsWith('@g.us')
    });
}

function getAllKnownChatsDeduped() {
    const raw = store.getKnownChats();
    const seen = new Set();
    const deduped = [];

    for (const c of raw) {
        if (!c || !c.chatId) continue;
        if (seen.has(c.chatId)) continue;
        seen.add(c.chatId);
        if (c.altChatId) seen.add(c.altChatId);
        deduped.push(c);
    }
    return deduped;
}

async function syncGroupDirectory(forceRefresh = false) {
    const now = Date.now();
    if (!sock || !isConnected) return getAllKnownChatsDeduped();
    if (!forceRefresh && now - groupSyncTs < 60000 && groupSyncTs > 0) {
        return getAllKnownChatsDeduped();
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
    return getAllKnownChatsDeduped();
}

async function getChatName(chatId, isGroup) {
    const cached = store.getKnownChat(chatId);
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
                .filter((c) => {
                    if (!q) return true;
                    return (
                        (c.name && c.name.toLowerCase().includes(q)) ||
                        (c.notify && c.notify.toLowerCase().includes(q)) ||
                        c.chatId.toLowerCase().includes(q)
                    );
                })
                .slice(0, 30)
                .map((c) => {
                    const l = store.getLedger(c.chatId);
                    return {
                        name: c.name,
                        notify: c.notify || '',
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

        async resolveChat(target, options = {}) {
            const raw = String(target || '').trim();
            const preferDM = Boolean(options.preferDM);
            const allowPhone = Boolean(options.allowPhone);

            if (!raw || raw === currentChatId || raw.toLowerCase() === 'this' || raw.toLowerCase() === 'here') {
                return { chatId: currentChatId, name: currentChatName || currentChatId };
            }

            if (!canManageOtherChats) {
                return { error: 'Managing other chats/groups is only allowed from your private Boss Chat.' };
            }

            // Direct WhatsApp JID
            if (/@(g\.us|s\.whatsapp\.net|lid|c\.us)$/i.test(raw)) {
                const dir = await syncGroupDirectory();
                const hit = dir.find((c) => c.chatId === raw || c.altChatId === raw);
                return {
                    chatId: raw,
                    altChatId: hit?.altChatId || '',
                    name: hit ? hit.name : raw,
                    isGroup: raw.endsWith('@g.us')
                };
            }

            // Optional direct phone number resolution (e.g. "+91 98765 43210")
            if (allowPhone && /^\+?[\d\s\-()]{8,20}$/.test(raw)) {
                const digits = raw.replace(/\D/g, '');
                if (digits.length >= 8 && digits.length <= 15) {
                    const jid = `${digits}@s.whatsapp.net`;
                    const existing = store.getKnownChat(jid);
                    return {
                        chatId: jid,
                        altChatId: existing?.altChatId || '',
                        name: existing?.name || `+${digits}`,
                        isGroup: false
                    };
                }
            }

            const needle = raw.toLowerCase();
            const dir = await syncGroupDirectory();
            const knownById = new Map(dir.map((c) => [c.chatId, c]));
            for (const l of store.getAllLedgersOverview()) {
                if (!knownById.has(l.chatId)) {
                    knownById.set(l.chatId, {
                        chatId: l.chatId,
                        altChatId: '',
                        name: l.chatName || l.chatId,
                        notify: '',
                        isGroup: l.chatId.endsWith('@g.us')
                    });
                }
            }
            const allChats = Array.from(knownById.values());

            const pickPreferred = (matches) => {
                if (matches.length <= 1) return matches[0] || null;
                const preferred = preferDM
                    ? matches.filter((c) => !c.isGroup)
                    : matches.filter((c) => c.isGroup);
                if (preferred.length === 1) return preferred[0];
                return null;
            };

            const isExactMatch = (c) =>
                (c.name && c.name.toLowerCase() === needle) ||
                (c.notify && c.notify.toLowerCase() === needle);

            const isPartialMatch = (c) =>
                (c.name && c.name.toLowerCase().includes(needle)) ||
                (c.notify && c.notify.toLowerCase().includes(needle));

            // 1. Exact case-insensitive match
            const exact = allChats.filter(isExactMatch);
            if (exact.length === 1) return exact[0];
            if (exact.length > 1) {
                const single = pickPreferred(exact);
                if (single) return single;
                return {
                    ambiguous: true,
                    message: `Multiple chats named "${raw}" found. Ask the user to clarify.`,
                    matches: exact.map((c) => ({ name: c.name, chatId: c.chatId, isGroup: c.isGroup }))
                };
            }

            // 2. Substring match
            const partial = allChats.filter(isPartialMatch);
            if (partial.length === 1) return partial[0];
            if (partial.length > 1) {
                const single = pickPreferred(partial);
                if (single) return single;
                const preferredList = preferDM
                    ? partial.filter((c) => !c.isGroup)
                    : partial.filter((c) => c.isGroup);
                return {
                    ambiguous: true,
                    message: `Multiple chats matched "${raw}". Ask the user which one they mean.`,
                    matches: (preferredList.length > 0 ? preferredList : partial)
                        .slice(0, 10)
                        .map((c) => ({ name: c.name, chatId: c.chatId, isGroup: c.isGroup }))
                };
            }

            const availableChats = allChats
                .filter((c) => (preferDM ? !c.isGroup : c.isGroup))
                .slice(0, 15)
                .map((c) => c.name);
            return {
                error: `No chat or contact found matching "${raw}".`,
                availableChats
            };
        },

        async fetchRecentMessages(targetChatId, limit = 25) {
            const known = store.getKnownChat(targetChatId);
            return store.getRecentMessages(targetChatId, limit, known?.altChatId || '');
        },

        async reactToMessage({ targetChatId, altChatId = '', emoji = '', matchText = '', includeOwn = false }) {
            if (!targetChatId || targetChatId === 'web_boss_chat') {
                return { ok: false, error: 'Please specify which WhatsApp contact or group chat to react in.' };
            }
            if (!canManageOtherChats && targetChatId !== currentChatId) {
                return { ok: false, error: 'Reacting in other chats is only allowed from your Boss Chat or Web Chat.' };
            }
            const known = store.getKnownChat(targetChatId);
            const found = store.findRecentMessageKey(
                targetChatId,
                { matchText, includeOwn },
                altChatId || known?.altChatId || ''
            );
            if (!found) {
                return { ok: false, error: 'No recent WhatsApp message with an ID was found in that chat to react to.' };
            }
            await sendReaction(found.key.remoteJid || targetChatId, found.key, emoji);
            return {
                ok: true,
                emoji: emoji || '(removed)',
                reactedTo: found.message.body.slice(0, 120),
                sender: found.message.sender
            };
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
    const awayCfg = store.getAwayConfig();
    const awayAllowedCount =
        awayCfg.chats.filter((c) => c.enabled).length + awayCfg.pendingNames.length;
    const ramMB = Math.round(process.memoryUsage().rss / (1024 * 1024));

    return (
        `🤖 *WhatsApp AI Assistant & Accountant* _(Owner-Only)_\n\n` +
        `*Only 3 Commands to Remember:*\n` +
        `• */ai <anything>* — Talk to your AI anywhere _(not needed inside your Boss Chat)_\n` +
        `• */calc <math>* — Instant exact calculator (e.g. \`/calc 100000 / 3.82 + 100\`, chain with \`/calc + 100\`)\n` +
        `• */bot on* / */bot off* — Set or unset this chat as your private *Boss Chat*\n\n` +
        `*Plain English in Boss Chat:*\n` +
        `• _"Allow auto-reply for Ali when I'm away"_ / _"Stop auto-reply for Ali"_\n` +
        `• _"Pause away mode"_ / _"Set away wait time to 1 minute"_\n` +
        `• _"Be the accountant for SBT group in SAR, track quietly"_\n` +
        `• _"Remember that..." / "Reset this chat"_\n\n` +
        `_This chat:_ Boss Chat *${isBossChat ? 'ON' : 'OFF'}* | Auto-Ledger *${ledger.enabled ? (ledger.autoReply ? 'ON' : 'SILENT') : 'OFF'}*\n` +
        `_Away Mode:_ *${awayCfg.enabled ? 'ON' : 'PAUSED'}* (${awayAllowedCount} allowed, wait ${awayCfg.defaultDelaySeconds}s)\n` +
        `_Ledgers:_ *${activeLedgers}* | _Memories:_ *${store.getMemories().length}* | _RAM:_ *${ramMB} MB*`
    );
}

// Local 0-token filter so simple acknowledgments / pure emojis never trigger Away AI calls
function isTrivialNoReplyMessage(body) {
    const cleaned = String(body || '')
        .trim()
        .toLowerCase()
        .replace(/[!.,?~…]+/g, '')
        .trim();
    if (!cleaned) return true;
    // Pure emoji / symbols (no letters or digits)
    if (!/[\p{L}\p{N}]/u.test(cleaned)) return true;
    // Common pure conversation-enders that do not need a reply (keeps yes/no/questions answerable)
    if (
        /^(ok+|okay+|kk+|k|hmm+|hm+|thanks+|thank you|thx|ty|tq|shukriya|jazakallah|bye+|goodbye|goodnight|gn|noted|got it|np|no problem|welcome|you're welcome|yw)$/i.test(
            cleaned
        )
    ) {
        return true;
    }
    return false;
}

async function notifyBossChats(text, excludeChatId = '') {
    const bossChats = store.getAssistantChats().filter((id) => id && id !== excludeChatId);
    for (const bossId of bossChats) {
        try {
            await sendBotMessage(bossId, text);
        } catch (err) {
            console.warn(`⚠️ Failed to notify Boss Chat ${bossId}:`, err.message);
        }
    }
}

function cancelPendingAwayReply(chatId, altChatId = '') {
    const keysToCheck = new Set([chatId, altChatId].filter(Boolean));
    for (const [key, pending] of pendingAwayTimers.entries()) {
        if (
            keysToCheck.has(key) ||
            keysToCheck.has(pending.chatId) ||
            (pending.altChatId && keysToCheck.has(pending.altChatId))
        ) {
            clearTimeout(pending.timer);
            pendingAwayTimers.delete(key);
            console.log(`✋ Cancelled pending Away reply for ${pending.chatName || key} (owner replied).`);
        }
    }
    for (const k of keysToCheck) {
        awayPauseNotified.delete(k);
    }
}

async function maybeScheduleAwayReply(msg, chatId, altChatId, isGroup, body) {
    if (!assistant.isConfigured()) return;
    if (store.isAssistantChat(chatId)) return;

    const senderName = getSenderName(msg);
    const chatName = await getChatName(chatId, isGroup);
    const rule = store.findAwayRuleForIncoming({
        chatId,
        altChatId,
        chatName,
        senderName
    });
    if (!rule) return;

    const awayCfg = store.getAwayConfig();
    const ruleKey = rule.chatId;

    // Enforce consecutive auto-reply safety cap so it can never loop
    if ((rule.consecutiveReplies || 0) >= awayCfg.maxConsecutiveReplies) {
        if (!awayPauseNotified.has(ruleKey)) {
            awayPauseNotified.add(ruleKey);
            await notifyBossChats(
                `⏸️ *Away Auto-Reply paused for ${rule.chatName || chatName}*\n` +
                    `Reached ${awayCfg.maxConsecutiveReplies} replies without you stepping in. Reply to them manually to reset.`,
                chatId
            );
        }
        return;
    }

    const existing = pendingAwayTimers.get(ruleKey);
    const hasReactionRule = /\breact|emoji\b/i.test(`${rule.instructions || ''} ${awayCfg.globalNote || ''}`);

    // 0-token skip for trivial messages if there isn't already a real pending message waiting
    // (unless the owner explicitly configured reaction instructions for this chat)
    if (!existing && !hasReactionRule && isTrivialNoReplyMessage(body)) {
        console.log(`🌙 Away skipped trivial message in ${rule.chatName || chatName} (0 tokens).`);
        return;
    }

    const delaySec = rule.delaySeconds || awayCfg.defaultDelaySeconds || 120;
    const entry = existing || {
        timer: null,
        chatId,
        altChatId: altChatId || rule.altChatId || '',
        chatName: rule.chatName || chatName,
        senderName,
        lastMsgKey: null,
        messages: []
    };

    if (entry.timer) clearTimeout(entry.timer);
    entry.chatId = chatId; // Reply on the exact JID the contact just messaged from
    if (altChatId) entry.altChatId = altChatId;
    entry.senderName = senderName;
    if (msg?.key?.id) {
        entry.lastMsgKey = {
            remoteJid: msg.key.remoteJid || chatId,
            id: msg.key.id,
            fromMe: Boolean(msg.key.fromMe),
            ...(msg.key.participant ? { participant: msg.key.participant } : {})
        };
    }
    entry.messages.push(body);
    if (entry.messages.length > 8) {
        entry.messages = entry.messages.slice(-8);
    }

    entry.timer = setTimeout(() => {
        const snapshot = pendingAwayTimers.get(ruleKey);
        if (!snapshot) return;
        pendingAwayTimers.delete(ruleKey);

        enqueueForChat(snapshot.chatId, async () => {
            // Re-verify Away Mode & rule are still active right before calling Groq
            const liveCfg = store.getAwayConfig();
            if (!liveCfg.enabled) return;
            const liveRule = store.findAwayRuleForIncoming({
                chatId: snapshot.chatId,
                altChatId: snapshot.altChatId,
                chatName: snapshot.chatName,
                senderName: snapshot.senderName
            });
            if (!liveRule) return;
            if ((liveRule.consecutiveReplies || 0) >= liveCfg.maxConsecutiveReplies) return;

            try {
                const res = await assistant.generateAwayReply({
                    chatId: snapshot.chatId,
                    altChatId: snapshot.altChatId || liveRule.altChatId || '',
                    chatName: liveRule.chatName || snapshot.chatName,
                    senderName: snapshot.senderName,
                    pendingMessages: snapshot.messages,
                    rule: liveRule,
                    globalNote: liveCfg.globalNote || ''
                });

                if (!res.shouldReply || (!res.reply && !res.reaction)) {
                    console.log(`🌙 Away decided NO_REPLY for ${liveRule.chatName || snapshot.chatName}`);
                    return;
                }

                if (res.reaction && snapshot.lastMsgKey) {
                    await sendReaction(snapshot.chatId, snapshot.lastMsgKey, res.reaction);
                }

                if (res.reply) {
                    // Brief typing presence for a natural human cadence
                    await setTyping(snapshot.chatId, true);
                    await new Promise((r) => setTimeout(r, 1200));
                    const sentIds = await sendBotMessage(snapshot.chatId, res.reply);
                    await setTyping(snapshot.chatId, false);

                    // Record in recent thread (marked isBot: true so style profiling ignores it,
                    // while deduplicated by ID if Baileys also echoes it in messages.upsert)
                    store.recordRecentMessage(snapshot.chatId, {
                        id: sentIds[0] || '',
                        sender: 'Owner',
                        body: res.reply,
                        time: new Date().toISOString(),
                        fromMe: true,
                        isBot: true
                    });
                }

                store.recordAwayAutoReply(snapshot.chatId, snapshot.altChatId);
                const theirText = snapshot.messages.join(' | ').slice(0, 220);
                const actionSummary = [
                    res.reaction ? `[Reacted ${res.reaction}]` : '',
                    res.reply || ''
                ]
                    .filter(Boolean)
                    .join(' ');
                store.addAwayLog({
                    chatId: snapshot.chatId,
                    chatName: liveRule.chatName || snapshot.chatName,
                    incoming: theirText,
                    reply: actionSummary,
                    urgent: res.urgent,
                    model: res.model
                });
                console.log(
                    `🌙 Away responded to ${liveRule.chatName || snapshot.chatName} using ${res.model} (${actionSummary.length} chars${res.reaction ? `, react=${res.reaction}` : ''}${res.urgent ? ', URGENT' : ''})`
                );

                const header = res.urgent
                    ? `🚨 *Urgent Away Reply → ${liveRule.chatName || snapshot.chatName}*`
                    : `🌙 *Away Reply → ${liveRule.chatName || snapshot.chatName}*`;
                await notifyBossChats(
                    `${header}\n_They said:_ ${theirText}\n_I replied:_ ${actionSummary}`,
                    snapshot.chatId
                );
            } catch (err) {
                console.error(`❌ Away auto-reply error (${snapshot.chatName}):`, err.message);
                await setTyping(snapshot.chatId, false);
            }
        });
    }, delaySec * 1000);

    pendingAwayTimers.set(ruleKey, entry);
    console.log(
        `⏳ Scheduled Away reply for ${entry.chatName} in ${delaySec}s (${entry.messages.length} batched msg(s)).`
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
        const { shouldReply, reply, reactEmoji, model } = await assistant.processAccountantMessage({
            chatId,
            chatName,
            userText: body,
            isGroup,
            senderName
        });

        if (reactEmoji && msg?.key?.id) {
            try {
                await sendReaction(chatId, msg.key, reactEmoji);
            } catch (reactErr) {
                console.warn(`⚠️ Accountant reaction failed in ${chatName}:`, reactErr.message);
            }
        }

        if (shouldReply && reply) {
            console.log(`📒 Accountant replied in ${chatName} using ${model}`);
            await sendBotMessage(chatId, reply);
        }
    } catch (err) {
        console.error('❌ Passive accountant error:', err.message);
    }
}

async function handleIncomingMessage(msg, chatId, isGroup, body) {
    const isOwner = Boolean(msg.key?.fromMe);
    const altChatId = msg?.key?.remoteJidAlt || '';

    // If YOU manually sent a message in this chat, you're clearly around:
    // cancel any pending Away auto-reply and reset consecutive reply cap.
    if (isOwner) {
        cancelPendingAwayReply(chatId, altChatId);
        store.resetAwayConsecutive(chatId, altChatId);
    }

    // /calc is open to everyone (runs locally in JS — 0 AI tokens, zero access to private data)
    const calcMatch = body.match(/^\/calc(?:\s+([\s\S]+))?$/i);
    if (calcMatch) {
        const arg = (calcMatch[1] || '').trim();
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

    // Strict Owner-Only Lock: ONLY you can invoke /ai, /bot, or Boss Chat
    if (isOwner) {
        const cmdMatch = body.match(/^\/(ai|bot)(?:\s+([\s\S]+))?$/i);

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
                            ? '✅ *Boss Chat mode ON!*\nJust talk to me naturally here (no `/ai` needed) — you can chat, do math, manage memories, configure Away Auto-Reply for specific contacts, and control group ledgers.\nSend `/bot off` anytime to disable.'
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

            if (cmd === 'ai') {
                if (!arg) {
                    await sendBotMessage(chatId, 'Usage: `/ai <anything you want me to do or answer>`');
                    return;
                }
                await handleAIRequest(msg, chatId, isGroup, arg);
                return;
            }
        }

        // Inside your private Boss Chat, every regular message from YOU goes directly to the AI
        if (store.isAssistantChat(chatId)) {
            await handleAIRequest(msg, chatId, isGroup, body);
            return;
        }
    }

    // In groups with Auto-Accountant enabled, watch +/- transactions from all members
    if (store.isLedgerEnabled(chatId)) {
        await handlePassiveAccountant(msg, chatId, isGroup, body);
    }

    // For incoming messages from others in explicitly allowed Away chats, schedule auto-reply
    if (!isOwner) {
        await maybeScheduleAwayReply(msg, chatId, altChatId, isGroup, body);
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

    // Keep chat, contact, and group directory updated passively & persisted on disk
    const ingestContacts = (contacts) => {
        for (const c of contacts || []) {
            if (!c?.id || c.id === 'status@broadcast') continue;
            const isGrp = c.id.endsWith('@g.us');
            const alt =
                c.lid && c.lid !== c.id
                    ? c.lid
                    : c.phoneNumber && c.phoneNumber !== c.id
                      ? c.phoneNumber
                      : '';
            upsertKnownChat(c.id, c.name || '', isGrp, {
                notify: c.notify || c.verifiedName || '',
                altChatId: alt
            });
        }
    };

    sock.ev.on('contacts.upsert', ingestContacts);
    sock.ev.on('contacts.update', ingestContacts);

    sock.ev.on('chats.upsert', (chats) => {
        for (const c of chats || []) {
            if (c?.id) upsertKnownChat(c.id, c.name || c.subject || '', c.id.endsWith('@g.us'));
        }
    });

    sock.ev.on('chats.update', (chats) => {
        for (const c of chats || []) {
            if (c?.id && (c.name || c.subject)) {
                upsertKnownChat(c.id, c.name || c.subject || '', c.id.endsWith('@g.us'));
            }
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

    // Capture initial history sync messages & contact/chat names without triggering replies
    sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
        ingestContacts(contacts);
        for (const c of chats || []) {
            if (c?.id) upsertKnownChat(c.id, c.name || c.subject || '', c.id.endsWith('@g.us'));
        }
        for (const m of messages || []) {
            const jid = m?.key?.remoteJid;
            if (!jid || isJidStatusBroadcast(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)) continue;
            const altJid = m?.key?.remoteJidAlt || '';
            const isGrp = jid.endsWith('@g.us');
            if (!isGrp && (m.pushName || altJid) && !m.key?.fromMe) {
                upsertKnownChat(jid, '', false, { notify: m.pushName || '', altChatId: altJid });
            } else if (!isGrp && altJid) {
                upsertKnownChat(jid, '', false, { altChatId: altJid });
            }
            const text = extractMessageText(m);
            if (!text) continue;
            const ts = m.messageTimestamp ? new Date(Number(m.messageTimestamp) * 1000).toISOString() : '';
            store.recordRecentMessage(jid, {
                id: m.key.id,
                participant: m.key?.participant || '',
                sender: getSenderName(m),
                body: text,
                time: ts,
                fromMe: Boolean(m.key?.fromMe),
                isBot: false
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

            const isGroup = isJidGroup(chatId);
            const altChatId = msg?.key?.remoteJidAlt || '';
            const isBotMsg = isLiveNotify ? isBotSelfMessage(msg, chatId, body) : false;

            if (!isGroup && (msg.pushName || altChatId)) {
                upsertKnownChat(chatId, '', false, {
                    notify: !msg.key?.fromMe && msg.pushName ? msg.pushName : '',
                    altChatId
                });
            }

            // Record every non-empty message with fromMe & isBot flags
            // (so Away style profiling ONLY learns from genuine human owner messages in that chat)
            const ts = msg.messageTimestamp ? new Date(Number(msg.messageTimestamp) * 1000).toISOString() : '';
            store.recordRecentMessage(chatId, {
                id: msg.key.id,
                participant: msg.key?.participant || '',
                sender: getSenderName(msg),
                body,
                time: ts,
                fromMe: Boolean(msg.key?.fromMe),
                isBot: isBotMsg
            });

            // Only respond to live incoming/outgoing notifications (never history replay)
            if (!isLiveNotify) continue;

            // Never respond to our own bot replies
            if (isBotMsg) continue;

            console.log(`📨 [${isGroup ? 'Group' : 'DM'}] Chat ID: ${chatId}`);
            enqueueForChat(chatId, () => handleIncomingMessage(msg, chatId, isGroup, body));
        }
    });
}

// Authenticated Private Web Chat App + Control Center + /health endpoint
const app = createWebApp({
    store,
    assistant,
    createChatController,
    getWhatsAppState: () => ({ isConnected, currentQR }),
    onAwayChatRemoved: (target) => cancelPendingAwayReply(target)
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Express server listening on port ${PORT}`);
});

startWhatsApp().catch((err) => {
    console.error('❌ Fatal startup error:', err);
    scheduleReconnect(5000);
});
