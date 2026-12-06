const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { calculateInput, formatNumber } = require('./calculator');

const WEB_CHAT_ID = 'web_boss_chat';
const SESSION_COOKIE = 'wb_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days

function sha256Buf(str) {
    return crypto.createHash('sha256').update(String(str)).digest();
}

function safeEqual(a, b) {
    return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader) return out;
    for (const part of String(cookieHeader).split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const key = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        try {
            out[key] = decodeURIComponent(val);
        } catch {
            out[key] = val;
        }
    }
    return out;
}

function getClientIp(req) {
    const flyIp = req.headers['fly-client-ip'];
    if (flyIp) return String(flyIp).trim();
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
}

function formatCalcReply(result) {
    if (result.mode === 'multiline') {
        const lines = result.breakdown.map((item) => `• ${item.expr} = *${item.formatted}*`).join('\n');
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

function createWebApp({
    store,
    assistant,
    createChatController,
    getWhatsAppState,
    onAwayChatRemoved
}) {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json({ limit: '128kb' }));

    // Basic security headers
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.path.startsWith('/api/')) {
            res.setHeader('Cache-Control', 'no-store');
        }
        next();
    });

    const getWebPassword = () => String(process.env.WEB_PASSWORD || '').trim();

    const getSessionSecret = () => {
        const explicit = String(process.env.WEB_SESSION_SECRET || '').trim();
        if (explicit) return explicit;
        const pw = getWebPassword();
        if (!pw) return '';
        return crypto.createHash('sha256').update(`wb-session-key::${pw}`).digest('hex');
    };

    const signSessionToken = () => {
        const secret = getSessionSecret();
        const payload = JSON.stringify({
            sub: 'owner',
            exp: Date.now() + SESSION_MAX_AGE_SEC * 1000,
            nonce: crypto.randomBytes(8).toString('hex')
        });
        const b64 = Buffer.from(payload, 'utf8').toString('base64url');
        const sig = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
        return `${b64}.${sig}`;
    };

    const verifySessionToken = (token) => {
        const secret = getSessionSecret();
        if (!secret || !token || typeof token !== 'string') return false;
        const parts = token.split('.');
        if (parts.length !== 2) return false;
        const [b64, sig] = parts;
        const expected = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
        if (!safeEqual(sig, expected)) return false;
        try {
            const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
            return parsed?.sub === 'owner' && Number(parsed?.exp) > Date.now();
        } catch {
            return false;
        }
    };

    const isAuthenticated = (req) => {
        const cookies = parseCookies(req.headers.cookie);
        return verifySessionToken(cookies[SESSION_COOKIE]);
    };

    const setSessionCookie = (req, res, token) => {
        const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
        const parts = [
            `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
            'Path=/',
            'HttpOnly',
            'SameSite=Lax',
            `Max-Age=${SESSION_MAX_AGE_SEC}`
        ];
        if (isHttps) parts.push('Secure');
        res.setHeader('Set-Cookie', parts.join('; '));
    };

    const clearSessionCookie = (req, res) => {
        const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
        const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
        if (isHttps) parts.push('Secure');
        res.setHeader('Set-Cookie', parts.join('; '));
    };

    // Simple brute-force rate limiter for /api/auth/login (max 8 fails per 15 min per IP)
    const loginFailures = new Map(); // ip -> { count, resetAt }
    const checkRateLimit = (ip) => {
        const now = Date.now();
        const entry = loginFailures.get(ip);
        if (!entry || entry.resetAt <= now) return { blocked: false };
        if (entry.count >= 8) {
            return { blocked: true, retryMinutes: Math.ceil((entry.resetAt - now) / 60000) };
        }
        return { blocked: false };
    };
    const recordLoginFailure = (ip) => {
        const now = Date.now();
        const entry = loginFailures.get(ip);
        if (!entry || entry.resetAt <= now) {
            loginFailures.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
        } else {
            entry.count += 1;
        }
    };
    const clearLoginFailures = (ip) => loginFailures.delete(ip);

    const requireAuth = (req, res, next) => {
        if (!getWebPassword()) {
            return res.status(503).json({ error: 'Web app password is not configured on the server.' });
        }
        if (!isAuthenticated(req)) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        next();
    };

    const buildWebChatController = () =>
        createChatController({
            currentChatId: WEB_CHAT_ID,
            currentChatName: 'Private Web Assistant',
            canManageOtherChats: true
        });

    let lastWebCalcResult = null;
    let chatQueue = Promise.resolve();

    // --- Public minimal health endpoint ---
    app.get('/health', (req, res) => {
        const wa = getWhatsAppState();
        res.json({
            status: wa.isConnected ? 'connected' : wa.currentQR ? 'awaiting_qr' : 'connecting',
            engine: 'baileys',
            model: assistant.primaryModel,
            memoryMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
            uptimeSeconds: Math.round(process.uptime())
        });
    });

    // --- Auth endpoints ---
    app.get('/api/auth/status', (req, res) => {
        const configured = Boolean(getWebPassword());
        res.json({
            configured,
            authenticated: configured && isAuthenticated(req)
        });
    });

    app.post('/api/auth/login', (req, res) => {
        const configuredPw = getWebPassword();
        if (!configuredPw) {
            return res.status(503).json({ error: 'WEB_PASSWORD is not configured on the server.' });
        }

        const ip = getClientIp(req);
        const limit = checkRateLimit(ip);
        if (limit.blocked) {
            return res.status(429).json({
                error: `Too many failed attempts. Try again in ${limit.retryMinutes} minute(s).`
            });
        }

        const password = String(req.body?.password || '').trim();
        if (!password || !safeEqual(password, configuredPw)) {
            recordLoginFailure(ip);
            return res.status(401).json({ error: 'Incorrect passcode.' });
        }

        clearLoginFailures(ip);
        const token = signSessionToken();
        setSessionCookie(req, res, token);
        return res.json({ ok: true });
    });

    app.post('/api/auth/logout', (req, res) => {
        clearSessionCookie(req, res);
        res.json({ ok: true });
    });

    // --- Protected Private Assistant & Dashboard APIs ---

    app.get('/api/dashboard', requireAuth, async (req, res) => {
        try {
            const wa = getWhatsAppState();
            const controller = buildWebChatController();
            const allChatsRes = await controller.listChats({ query: '', groupsOnly: false });
            const contacts = Array.isArray(allChatsRes?.chats)
                ? allChatsRes.chats.map((c) => ({
                      chatId: c.chatId,
                      name: c.name,
                      notify: c.notify || '',
                      isGroup: Boolean(c.isGroup)
                  }))
                : [];

            res.json({
                whatsapp: {
                    connected: Boolean(wa.isConnected),
                    status: wa.isConnected ? 'connected' : wa.currentQR ? 'awaiting_qr' : 'connecting',
                    qr: wa.currentQR || '',
                    ramMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
                    uptimeSeconds: Math.round(process.uptime()),
                    model: assistant.primaryModel
                },
                away: store.getAwayConfig(),
                awayLogs: store.getAwayLogs(30),
                ledgers: store.getAllLedgersOverview(),
                memories: store.getMemories().map((m, i) => ({
                    index: i + 1,
                    id: m.id,
                    fact: m.fact,
                    category: m.category,
                    createdAt: m.createdAt
                })),
                contacts
            });
        } catch (err) {
            console.error('❌ Web dashboard error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/chat/history', requireAuth, (req, res) => {
        res.json({
            messages: store.getHistoryEntries(WEB_CHAT_ID, 60)
        });
    });

    app.post('/api/chat/clear', requireAuth, (req, res) => {
        store.clearHistory(WEB_CHAT_ID);
        lastWebCalcResult = null;
        res.json({ ok: true });
    });

    app.post('/api/chat/send', requireAuth, async (req, res) => {
        const text = String(req.body?.message || '').trim();
        if (!text) {
            return res.status(400).json({ error: 'Message cannot be empty.' });
        }
        if (text.length > 4000) {
            return res.status(400).json({ error: 'Message is too long (max 4000 chars).' });
        }

        // Serialize web chat turns so conversation history stays ordered
        const runTurn = async () => {
            // Support /calc directly from the web chat box
            const calcMatch = text.match(/^\/calc(?:\s+([\s\S]+))?$/i);
            if (calcMatch) {
                const expr = (calcMatch[1] || '').trim();
                let reply;
                if (!expr) {
                    reply = '🧮 *Examples:* `/calc 55648 + 55645`, `/calc 100000 / 3.82 + 100`, or chain with `/calc + 100`';
                } else {
                    try {
                        const result = calculateInput(expr, lastWebCalcResult);
                        lastWebCalcResult = result.rounded2;
                        reply = formatCalcReply(result);
                    } catch (err) {
                        reply = `⚠️ Couldn't calculate that: ${err.message}`;
                    }
                }
                store.appendHistory(WEB_CHAT_ID, 'user', text);
                store.appendHistory(WEB_CHAT_ID, 'assistant', reply);
                return { reply, model: 'calculator', toolEvents: [] };
            }

            const chatController = buildWebChatController();
            const result = await assistant.chat({
                chatId: WEB_CHAT_ID,
                chatName: 'Private Web Assistant',
                userText: text,
                isGroup: false,
                senderName: 'Owner',
                canManageOtherChats: true,
                chatController
            });
            console.log(`🌐 Web chat replied using ${result.model} (${result.reply.length} chars)`);
            return result;
        };

        try {
            const turnPromise = chatQueue.catch(() => {}).then(runTurn);
            chatQueue = turnPromise;
            const result = await turnPromise;
            res.json({
                reply: result.reply,
                model: result.model,
                ts: Date.now()
            });
        } catch (err) {
            console.error('❌ Web chat error:', err.message);
            res.status(500).json({ error: err.message || 'AI request failed.' });
        }
    });

    app.post('/api/away/global', requireAuth, (req, res) => {
        try {
            const updated = store.setAwayGlobal({
                enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
                defaultDelaySeconds: req.body?.defaultDelaySeconds,
                maxConsecutiveReplies: req.body?.maxConsecutiveReplies,
                globalNote: typeof req.body?.globalNote === 'string' ? req.body.globalNote : undefined
            });
            res.json({ ok: true, away: updated });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    app.post('/api/away/allow', requireAuth, async (req, res) => {
        try {
            const rawTarget = String(req.body?.targetChat || '').trim();
            if (!rawTarget) {
                return res.status(400).json({ error: 'Enter a contact name or phone number.' });
            }
            const delaySeconds = req.body?.delaySeconds;
            const instructions = typeof req.body?.instructions === 'string' ? req.body.instructions : undefined;

            const controller = buildWebChatController();
            const resolved = await controller.resolveChat(rawTarget, { preferDM: true, allowPhone: true });
            if (resolved.ambiguous) {
                return res.json({ ok: false, ambiguous: true, matches: resolved.matches });
            }

            if (resolved.chatId) {
                if (store.isAssistantChat(resolved.chatId)) {
                    return res.status(400).json({ error: 'Cannot enable Away Auto-Reply on your WhatsApp Boss Chat.' });
                }
                const saved = store.allowAwayChat({
                    chatId: resolved.chatId,
                    altChatId: resolved.altChatId || '',
                    chatName: resolved.name || rawTarget,
                    delaySeconds,
                    instructions
                });
                return res.json({
                    ok: true,
                    pending: false,
                    rule: saved.rule,
                    away: store.getAwayConfig()
                });
            }

            // Not in cache yet — store pending name rule
            const pendingSaved = store.allowAwayChat({
                chatName: rawTarget,
                delaySeconds,
                instructions
            });
            return res.json({
                ok: true,
                pending: true,
                rule: pendingSaved.rule,
                away: store.getAwayConfig()
            });
        } catch (err) {
            res.status(400).json({ error: err.message });
        }
    });

    app.post('/api/away/remove', requireAuth, (req, res) => {
        const target = String(req.body?.target || '').trim();
        if (!target) return res.status(400).json({ error: 'Missing target.' });
        const resRemove = store.removeAwayChat(target);
        if (typeof onAwayChatRemoved === 'function') {
            onAwayChatRemoved(target);
        }
        res.json({ ok: true, removed: resRemove.removed, away: store.getAwayConfig() });
    });

    app.delete('/api/memories/:index', requireAuth, (req, res) => {
        const idx = parseInt(req.params.index, 10);
        const removed = store.deleteMemoryByIndex(idx);
        if (!removed) {
            return res.status(404).json({ error: 'Memory not found.' });
        }
        res.json({
            ok: true,
            removed,
            memories: store.getMemories().map((m, i) => ({
                index: i + 1,
                id: m.id,
                fact: m.fact,
                category: m.category,
                createdAt: m.createdAt
            }))
        });
    });

    // Serve static frontend files (public HTML shell contains no private user data)
    const publicDir = path.join(__dirname, 'public');
    app.use(express.static(publicDir, { maxAge: '1h' }));

    app.get('/', (req, res) => {
        res.sendFile(path.join(publicDir, 'index.html'));
    });

    return app;
}

module.exports = { createWebApp, WEB_CHAT_ID };
