require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec, execSync } = require('child_process');
const express = require('express');
const { processMessage } = require('./orchestrator');
const { sendText, deleteMessageForEveryone, sendMediaBase64, sendWhatsAppAudio, sendTyping, sendLocation, isBotSentMessage, fetchProfilePictureUrl, getConnectionStatus, connectInstance, restartInstance, logoutInstance } = require('./adapters/evolution');
const { getCalendarData, checkAvailability } = require('./adapters/hospedinn');
const { getCatalog, updateCatalogItem, getCatalogImagePath } = require('./utils/catalog');
const { recommendRooms } = require('./orchestrator/journey');
const calendarStore = require('./utils/calendarStore');
const resourcesStore = require('./utils/resourcesStore');
const { calculateQuote, formatQuote, formatBRL, formatDateBR, getPricingConfig, savePricingConfig, buildPricingKnowledgeBlock } = require('./utils/pricing');
const { buildPixBrCode, normalizePixKey } = require('./utils/pix');
const { info: logInfo, warn: logWarn, error: logError } = require('./utils/logger');
const iaSwitch = require('./utils/switch');
const { getSettings, updateSettings } = require('./utils/settings');
const { listHandoffs, resumeAI, triggerHandoff, clearHandoff, clearAllHandoffs, shouldSilence } = require('./utils/handoff');
const {
  clearHistory,
  clearAllConversations,
  listConversations,
  setPushName,
  getConversationMessages,
  getState,
  updateState,
  appendMessage,
  getMessageById,
  markMessageDeleted,
  markQuotePresented,
  KANBAN_STAGES,
  VALID_STAY_STATUSES,
  setKanbanStage,
  setStayStatus,
  setConversationNotes,
  getKanbanAndKpis,
  listAiIncidents,
  recordLeadNoteIncident,
  resolveAiIncident,
  getAiMetrics,
  getAiSpentSince,
  listPendingQuoteFollowups,
  getMonthlyReport,
  markFollowupSent,
  TAG_CATEGORIES,
  listTags,
  createTag,
  updateTag,
  deleteTag,
  getConversationTags,
  addConversationTag,
  removeConversationTag,
  setConversationTags,
  applyDeterministicAutoTags,
  detectNoInterestMessage,
  ensureTagByName,
  moveToContactAttempt,
  restoreFromContactAttempt,
  recordReactivationEvent,
  getReactivationCandidates,
  getReactivationHistory,
  listContactAttemptLeads,
} = require('./utils/context');
const { refreshConversationSummaryAndTags } = require('./utils/aiSummary');
const { runBackupNow, listBackups, startBackupScheduler } = require('./utils/backup');
const {
  runFollowupCycle,
  runReactivationCycle,
  startFollowupScheduler,
  isWithinReactivationHours,
  computeNextScheduledInfo,
  getCurrentHourBRT,
  getCurrentWeekdayBRT,
} = require('./utils/followup');
const promptHistory = require('./utils/promptHistory');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { parseLines: parseLogLines, summarize: summarizeLogs, CATEGORIES: LOG_CATEGORIES } = require('./utils/logParser');
const { shouldIgnoreWebhookMessage, isRealFallbackMediaMessage } = require('./utils/webhookFilter');

// ── Descriptografia local via Baileys (fallback quando Evolution falha) ──
async function decryptAudioLocally(audioMsg) {
  try {
    if (!audioMsg.mediaKey || !audioMsg.directPath) {
      logWarn('[stt] Local decrypt skipped: missing mediaKey or directPath');
      return null;
    }
    let mediaKeyBuf = audioMsg.mediaKey;
    if (typeof mediaKeyBuf === 'string') {
      mediaKeyBuf = Buffer.from(mediaKeyBuf, 'base64');
    } else if (!Buffer.isBuffer(mediaKeyBuf) && mediaKeyBuf && typeof mediaKeyBuf === 'object') {
      mediaKeyBuf = Buffer.from(Array.isArray(mediaKeyBuf) ? mediaKeyBuf : Object.values(mediaKeyBuf));
    }
    logInfo('[stt] Attempting local decryption via Baileys', {
      hasMediaKey: !!mediaKeyBuf,
      mediaKeyLen: Buffer.isBuffer(mediaKeyBuf) ? mediaKeyBuf.length : 0,
      hasDirectPath: !!audioMsg.directPath,
      mimetype: audioMsg.mimetype
    });
    const stream = await downloadContentFromMessage(
      { mediaKey: mediaKeyBuf, directPath: audioMsg.directPath, url: audioMsg.url },
      'audio'
    );
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.length === 0) {
      logWarn('[stt] Local decrypt returned empty buffer');
      return null;
    }
    logInfo('[stt] Local decryption succeeded', { bytes: buffer.length });
    return buffer.toString('base64');
  } catch (err) {
    logError('[stt] Local decryption failed', { error: err.message });
    return null;
  }
}

// ── Evolution API: obter mídia descriptografada ─────────────────────
async function getMediaFromEvolution(messageKey, instanceName) {
  const apiKey = process.env.EVOLUTION_API_KEY;
  // Força URL externa da FluxiXY; fallback interno só se variável estiver explicitamente vazia
  const baseUrl = (process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_URL.trim()) || 'https://api.fluxixy.com';
  if (!apiKey) {
    logWarn('[stt] EVOLUTION_API_KEY not configured, cannot fetch decrypted media');
    return null;
  }
  try {
    const url = `${baseUrl}/chat/getBase64FromMediaMessage/${instanceName}`;
    logInfo('[stt] Fetching decrypted media from Evolution', { instanceName, hasKey: !!messageKey });
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': apiKey
      },
      body: JSON.stringify({ message: { key: messageKey }, convertToMp4: false })
    });
    if (!resp.ok) {
      logWarn('[stt] Evolution getMedia failed', { status: resp.status, url });
      return null;
    }
    const result = await resp.json();
    const b64 = result.base64 || result.message?.audioMessage?.base64 || result.message?.pttMessage?.base64;
    if (b64) {
      logInfo('[stt] Got decrypted media from Evolution', { base64Len: b64.length });
      return b64;
    }
    logWarn('[stt] Evolution response has no base64 field', { keys: Object.keys(result).join(',') });
    return null;
  } catch (err) {
    logError('[stt] Error fetching media from Evolution', { error: err.message });
    return null;
  }
}

// ── Transcrição via URL (fallback quando Evolution falha) ───────────
async function transcribeAudioByUrl(audioUrl, mimetype = 'audio/ogg') {
  // Usa Groq Whisper via URL (aceita OGG/Opus nativamente; OpenAI rejeita .enc do WhatsApp)
  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) {
    logWarn('[stt] GROQ_API_KEY não configurada para transcrição via URL');
    return null;
  }
  try {
    logInfo('[stt] Downloading audio from WhatsApp URL', { urlLen: audioUrl.length, mimetype });
    const audioResp = await fetch(audioUrl);
    if (!audioResp.ok) {
      logError('[stt] Failed to download audio from WhatsApp', { status: audioResp.status });
      return null;
    }
    const arrayBuffer = await audioResp.arrayBuffer();
    const base64Data = Buffer.from(arrayBuffer).toString('base64');
    logInfo('[stt] Audio downloaded, sending to Groq Whisper', { bytes: arrayBuffer.byteLength });
    // Usa Groq explicitamente via parâmetro provider (sem manipular env global)
    const result = await transcribeAudioBase64(base64Data, mimetype, 'groq');
    return result;
  } catch (err) {
    logError('[stt] Error in URL-based transcription', { error: err.message });
    return null;
  }
}

// ── OpenAI Whisper STT ──────────────────────────────────────────────
async function transcribeAudioBase64(base64Data, mimetype = 'audio/ogg', provider = null) {
  const apiKey = (provider === 'groq' ? process.env.GROQ_API_KEY : null) || (provider === 'openai' ? process.env.OPENAI_API_KEY : null) || process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY;
  const useOpenAI = provider === 'openai' || (!provider && !!process.env.OPENAI_API_KEY);
  if (!apiKey) {
    logWarn('[stt] Nenhuma chave de STT configurada (OPENAI_API_KEY ou GROQ_API_KEY), pulando transcrição');
    return null;
  }
  try {
    const boundary = '----STTFormBoundary' + Date.now();
    const mimeMap = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a' };
    const baseMime = mimetype.split(';')[0].trim().toLowerCase();
    const ext = mimeMap[baseMime] || 'ogg';
    const filename = `audio.${ext}`;
    const model = useOpenAI ? 'whisper-1' : 'whisper-large-v3-turbo';
    const header = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimetype}\r\n\r\n`
    );
    const footer = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n--${boundary}--\r\n`);
    const audioBuffer = Buffer.from(base64Data, 'base64');
    const body = Buffer.concat([header, audioBuffer, footer]);
    const sttUrl = useOpenAI
      ? 'https://api.openai.com/v1/audio/transcriptions'
      : (process.env.GROQ_BASE_URL || 'https://api.groq.com') + '/openai/v1/audio/transcriptions';
    logInfo('[stt] Sending to STT provider', { provider: useOpenAI ? 'openai' : 'groq', filename, mimetype, audioBytes: audioBuffer.length });
    const resp = await fetch(sttUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      body
    });
    if (!resp.ok) {
      const errText = await resp.text();
      logError('[stt] STT API error', { provider: useOpenAI ? 'openai' : 'groq', status: resp.status, body: errText.substring(0, 200) });
      return null;
    }
    const result = await resp.json();
    const transcript = (result.text || '').trim();
    logInfo('[stt] Transcrição concluída', { chars: transcript.length, model: result.model, preview: transcript.substring(0, 80) });
    return transcript || null;
  } catch (err) {
    logError('[stt] Falha na transcrição', { error: err.message });
    return null;
  }
}

const app = express();
app.set('trust proxy', 1);

// CORS middleware — restringe origem via CORS_ORIGIN quando configurado; sem CORS_ORIGIN, opera same-origin
const CORS_ORIGIN = (process.env.CORS_ORIGIN || '').trim();
app.use((req, res, next) => {
  if (CORS_ORIGIN) {
    res.header('Access-Control-Allow-Origin', CORS_ORIGIN);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-admin-token');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '15mb' }));

const PORT = parseInt(process.env.PORT || '4000', 10);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET || '').trim();

function safeCompare(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const ADMIN_COOKIE_NAME = 'casarao_admin';
function computeAdminCookieValue(secret) {
  if (!secret) return '';
  return crypto.createHmac('sha256', secret).update('casarao_admin_session_v1').digest('hex');
}
const VALID_ADMIN_COOKIES = [
  computeAdminCookieValue(ADMIN_TOKEN),
  computeAdminCookieValue(ADMIN_PASSWORD),
].filter(Boolean);

function parseCookies(req) {
  const raw = req.headers['cookie'];
  if (!raw || typeof raw !== 'string') return {};
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isValidAdminCookie(cookieVal) {
  if (!cookieVal || typeof cookieVal !== 'string') return false;
  return VALID_ADMIN_COOKIES.some((valid) => safeCompare(cookieVal, valid));
}

function isValidAdminToken(token) {
  if (!token || typeof token !== 'string' || !token.trim()) return false;
  return (Boolean(ADMIN_TOKEN) && safeCompare(token, ADMIN_TOKEN))
    || (Boolean(ADMIN_PASSWORD) && safeCompare(token, ADMIN_PASSWORD));
}

function extractAdminToken(req) {
  const authHeader = req.headers['authorization'];
  const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  return req.headers['x-admin-token'] || bearer || (req.query && typeof req.query.token === 'string' ? req.query.token.trim() : '') || '';
}

const adminAuthFailures = new Map();
const ADMIN_AUTH_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_AUTH_MAX_FAILURES = 20;

function requireAdmin(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const record = adminAuthFailures.get(ip);
  if (record && now < record.resetAt && record.count >= ADMIN_AUTH_MAX_FAILURES) {
    return res.status(429).json({ error: 'Muitas tentativas de autenticação. Tente novamente em alguns minutos.' });
  }
  const token = extractAdminToken(req);
  const cookies = parseCookies(req);
  const cookieVal = cookies[ADMIN_COOKIE_NAME] || '';
  const tokenOk = isValidAdminToken(token);
  const cookieOk = !tokenOk && isValidAdminCookie(cookieVal);

  if (!tokenOk && !cookieOk) {
    if (!record || now >= record.resetAt) {
      adminAuthFailures.set(ip, { count: 1, resetAt: now + ADMIN_AUTH_WINDOW_MS });
    } else {
      record.count += 1;
    }
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (record) adminAuthFailures.delete(ip);

  // Sincroniza cookie HttpOnly automaticamente quando autenticado via header (permite <img>, <audio> e SSE autenticados)
  if (tokenOk && !isValidAdminCookie(cookieVal)) {
    const nextCookie = computeAdminCookieValue(token);
    if (nextCookie) {
      const secureFlag = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `${ADMIN_COOKIE_NAME}=${nextCookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secureFlag}`);
    }
  }
  return next();
}

// ── SSE (Server-Sent Events) para atualizações em tempo real no painel ──
const sseClients = new Set();
function broadcastAdminEvent(event, payload = {}) {
  if (sseClients.size === 0) return;
  const line = `event: ${event}\ndata: ${JSON.stringify({ ...payload, ts: Date.now() })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(line);
    } catch {
      sseClients.delete(client);
    }
  }
}
const sseHeartbeat = setInterval(() => {
  if (sseClients.size === 0) return;
  for (const client of sseClients) {
    try { client.write(': ping\n\n'); } catch { sseClients.delete(client); }
  }
}, 25000);
if (sseHeartbeat.unref) sseHeartbeat.unref();

if (!ADMIN_TOKEN && !ADMIN_PASSWORD) {
  logWarn('[server] ADMIN_TOKEN não configurado! Endpoints de admin (/admin/*) ficarão inacessíveis. Defina a variável de ambiente ADMIN_TOKEN.');
}
if (!WEBHOOK_SECRET) {
  logWarn('[server] WEBHOOK_SECRET não configurado! Defina WEBHOOK_SECRET no .env e envie no header x-webhook-secret (ou apikey) para autenticar webhooks.');
}

const IS_IN_CONTAINER = (process.platform !== 'win32' && require('fs').existsSync('/.dockerenv')) || process.env.DOCKER_CONTAINER === 'true';

// Debounce timers per phone number
const debounceTimers = new Map();

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Protege todos os endpoints /admin/* (exceto GET /admin que serve o HTML de login)
app.use('/admin', (req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '')) return next();
  return requireAdmin(req, res, next);
});

// Admin: enable IA explicitly
app.post('/admin/enable', (_req, res) => {
  iaSwitch.enable();
  broadcastAdminEvent('status_update', { enabled: true });
  res.json({ enabled: true, message: 'IA ativada' });
});

// Admin: disable IA explicitly
app.post('/admin/disable', (req, res) => {
  iaSwitch.disable();
  broadcastAdminEvent('status_update', { enabled: false });
  res.json({ enabled: false, message: 'IA desativada' });
});

// Admin: toggle IA on/off (legacy)
app.post('/admin/toggle', (req, res) => {
  const enabled = iaSwitch.toggle();
  broadcastAdminEvent('status_update', { enabled });
  res.json({
    enabled,
    message: enabled ? 'IA ativada' : 'IA desativada',
  });
});

// Admin: logout (limpa cookie HttpOnly)
app.post('/admin/logout', (_req, res) => {
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

// Admin: SSE stream de eventos em tempo real
app.get('/admin/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
  sseClients.add(res);
  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Admin: get current IA status
app.get('/admin/status', (req, res) => {
  const state = iaSwitch.getState ? iaSwitch.getState() : { enabled: iaSwitch.isEnabled(), toggledAt: null };
  res.json({ enabled: !!state.enabled, toggledAt: state.toggledAt || null });
});

// Evolution API webhook receiver
const evolutionWebhookHandler = async (req, res) => {
  if (WEBHOOK_SECRET) {
    const provided = String(req.headers['x-webhook-secret'] || req.headers['apikey'] || '').trim();
    if (!safeCompare(provided, WEBHOOK_SECRET)) {
      logWarn('[webhook] Rejected unauthorized webhook request', { ip: req.ip || req.socket?.remoteAddress });
      return res.status(401).json({ error: 'unauthorized' });
    }
  }

  // Always ack quickly so Evolution API doesn't retry
  res.status(200).json({ received: true, ia_enabled: iaSwitch.isEnabled() });

  try {
    const body = req.body;
    const expectedInstance = (process.env.EVOLUTION_INSTANCE_NAME || '').trim();
    const incomingInstance = String(body?.instance || body?.data?.metadata?.instance || '').trim();
    if (expectedInstance && incomingInstance && incomingInstance.toLowerCase() !== expectedInstance.toLowerCase()) {
      logInfo('[webhook] Ignoring event from non-matching Evolution instance', { incomingInstance, expectedInstance });
      return;
    }
    logInfo('[webhook] Received POST', JSON.stringify(body).substring(0, 500));

    // Extract message data from Evolution API payload format
    const data = body?.data;
    if (!data) {
      logWarn('[webhook] No data field in payload', JSON.stringify(body).substring(0, 200));
      return;
    }

    const key = data.key;
    const message = data.message;
    if (!key || !message) {
      logWarn('[webhook] Missing key or message', JSON.stringify(data).substring(0, 200));
      return;
    }

    // Extract phone number from remoteJid (format: 5511999999999@s.whatsapp.net)
    const remoteJid = key.remoteJid || '';
    if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') {
      return;
    }
    const phoneNumber = remoteJid.split('@')[0];
    if (!phoneNumber) {
      logWarn('[webhook] No phoneNumber extracted', { remoteJid });
      return;
    }

    // Ignora reações com emoji (reactionMessage), mensagens de protocolo (apagar/editar/sync)
    // e eventos de sistema do WhatsApp (tanto recebidos quanto fromMe), evitando contabilizar
    // como "[mídia]", acordar a IA indevidamente ou pausar a IA em reação da equipe.
    const ignoreCheck = shouldIgnoreWebhookMessage(data);
    if (ignoreCheck.ignored) {
      logInfo('[webhook] Ignoring non-conversational WhatsApp event', {
        phoneNumber,
        fromMe: !!key.fromMe,
        reason: ignoreCheck.reason,
        messageType: data.messageType || Object.keys(message).join(','),
      });
      return;
    }

    // Detecta se a mensagem fromMe=true foi enviada pelo próprio bot ou por um atendente humano no celular/WhatsApp Web
    if (key.fromMe) {
      const outgoingText =
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        '';
      if (isBotSentMessage(phoneNumber, key.id, outgoingText)) {
        logInfo('[webhook] Skipping own bot message (fromMe=true)', { phoneNumber });
        return;
      }
      // Ignora mensagem de ausência automática do WhatsApp Business para NÃO pausar a IA nem mover o lead para Fechamento!
      if (/nossa\s+equipe\s+est[aá]\s+descansando|nosso\s+atendimento\s+funciona\s+de/i.test(outgoingText)) {
        logInfo('[webhook] Ignoring WhatsApp Business auto-away message (keeping AI active)', { phoneNumber });
        return;
      }
      const outAudioMsg =
        message.audioMessage ||
        message.pttMessage ||
        message.ephemeralMessage?.message?.audioMessage ||
        message.ephemeralMessage?.message?.pttMessage ||
        null;
      let persistedOutgoing = outgoingText;
      if (outAudioMsg) {
        const mimeOut = outAudioMsg.mimetype || 'audio/ogg';
        let b64Out = outAudioMsg.base64 || message.base64 || data.base64 || null;
        if (!b64Out && data.key) {
          const instanceName = body?.instance || data?.metadata?.instance || process.env.EVOLUTION_INSTANCE_NAME || 'casaraodoluar';
          b64Out = await getMediaFromEvolution(data.key, instanceName);
        }
        if (!b64Out) {
          b64Out = await decryptAudioLocally(outAudioMsg);
        }
        let savedOutAudio = null;
        if (b64Out) {
          try {
            savedOutAudio = saveChatMediaFile(b64Out, mimeOut, 'team-audio.ogg');
          } catch (saveErr) {
            logWarn('[webhook] Failed to save outgoing manual audio', { phoneNumber, error: saveErr.message });
          }
        }
        const durSec = outAudioMsg.seconds ? ` (${Math.round(Number(outAudioMsg.seconds))}s)` : '';
        persistedOutgoing = savedOutAudio
          ? `[AUDIO:/chat-media/${savedOutAudio}]${durSec ? `\n🎤 Áudio enviado${durSec}` : ''}`
          : `[🎤 Áudio enviado pela equipe${durSec}]`;
      } else if (!persistedOutgoing) {
        if (message.imageMessage || message.ephemeralMessage?.message?.imageMessage) {
          persistedOutgoing = '[📷 Imagem enviada pela equipe]';
        } else if (message.videoMessage || message.ephemeralMessage?.message?.videoMessage) {
          persistedOutgoing = '[🎬 Vídeo enviado pela equipe]';
        } else if (message.documentMessage || message.ephemeralMessage?.message?.documentMessage) {
          const fname = (message.documentMessage || message.ephemeralMessage?.message?.documentMessage)?.fileName || '';
          persistedOutgoing = fname ? `[📄 Documento enviado: ${fname}]` : '[📄 Documento enviado pela equipe]';
        } else if (message.stickerMessage) {
          persistedOutgoing = '[Figurinha enviada pela equipe]';
        }
      }
      logInfo('[webhook] Manual human WhatsApp reply detected (fromMe=true) — auto-pausing AI', {
        phoneNumber,
        hasAudio: !!outAudioMsg,
        preview: String(persistedOutgoing || '').substring(0, 80),
      });
      if (persistedOutgoing) {
        appendMessage(phoneNumber, 'assistant', persistedOutgoing);
      }
      triggerHandoff(phoneNumber, 'human_whatsapp_reply');
      broadcastAdminEvent('conversation_update', { phone: phoneNumber, source: 'human_whatsapp' });
      return;
    }

    // Extract text content (for AI) + persisted media content (for Admin Panel player/viewer)
    let text = '';
    let persistedText = '';
    if (message.conversation) {
      text = message.conversation;
    } else if (message.extendedTextMessage?.text) {
      text = message.extendedTextMessage.text;
    } else if (message.audioMessage || message.pttMessage || message.ephemeralMessage?.message?.audioMessage || message.ephemeralMessage?.message?.pttMessage) {
      // Audio message — transcribe via STT (supports ephemeral messages) + save playable audio for Admin Panel
      const audioMsg = message.audioMessage || message.pttMessage || message.ephemeralMessage?.message?.audioMessage || message.ephemeralMessage?.message?.pttMessage;
      const msgType = message.audioMessage ? 'audioMessage' : (message.pttMessage ? 'pttMessage' : 'ephemeralAudio');
      logInfo('[stt] Audio detected in webhook', { phoneNumber, msgType, hasBase64: !!audioMsg.base64, hasUrl: !!audioMsg.url, mimetype: audioMsg.mimetype });
      let base64Data = audioMsg.base64 || message.base64 || data.base64 || null;
      const mimetype = audioMsg.mimetype || 'audio/ogg';
      // Se base64 não veio diretamente, tenta obter via endpoint da Evolution API (descriptografa o áudio)
      if (!base64Data) {
        const instanceName = body?.instance || data?.metadata?.instance || process.env.EVOLUTION_INSTANCE_NAME || 'casaraodoluar';
        const messageKey = data.key;
        if (messageKey) {
          logInfo('[stt] No inline base64, fetching from Evolution API', { phoneNumber, instanceName });
          base64Data = await getMediaFromEvolution(messageKey, instanceName);
        } else {
          logWarn('[stt] No messageKey available to fetch media', { phoneNumber });
        }
      }
      if (!base64Data) {
        // Fallback 1: descriptografia local via Baileys (usa mediaKey + directPath do webhook)
        logInfo('[stt] Evolution failed, trying local Baileys decryption', { phoneNumber });
        base64Data = await decryptAudioLocally(audioMsg);
      }
      let savedAudioFile = null;
      if (base64Data) {
        try {
          savedAudioFile = saveChatMediaFile(base64Data, mimetype, 'guest-audio.ogg');
        } catch (saveErr) {
          logWarn('[stt] Failed to save incoming audio for panel playback', { error: saveErr.message });
        }
        logInfo('[stt] Media obtained, starting transcription', { phoneNumber, mimetype, base64Len: base64Data.length, savedAudioFile });
        const transcript = await transcribeAudioBase64(base64Data, mimetype);
        if (transcript) {
          text = transcript;
          logInfo('[stt] Transcript ready for orchestrator', { phoneNumber, chars: transcript.length, preview: transcript.substring(0, 80) });
        } else {
          logWarn('[stt] Transcription returned empty, using fallback', { phoneNumber });
          text = '[audio não transcrito]';
        }
      } else if (audioMsg.url) {
        // Fallback 2: URL direta (último recurso, geralmente falha por .enc)
        logInfo('[stt] Local decrypt failed, trying direct URL transcription', { phoneNumber, urlPresent: true });
        const transcript = await transcribeAudioByUrl(audioMsg.url, mimetype);
        if (transcript) {
          text = transcript;
          logInfo('[stt] URL transcription succeeded', { phoneNumber, chars: transcript.length, preview: transcript.substring(0, 80) });
        } else {
          logWarn('[stt] URL transcription also failed', { phoneNumber });
          text = '[audio não transcrito]';
        }
      } else {
        logWarn('[stt] Audio detected but no base64 obtained', { phoneNumber, msgType });
        text = '[audio sem base64]';
      }
      if (savedAudioFile) {
        persistedText = `[AUDIO:/chat-media/${savedAudioFile}]\n🎤 ${text}`;
      }
    } else if (message.imageMessage || message.ephemeralMessage?.message?.imageMessage) {
      const imgMsg = message.imageMessage || message.ephemeralMessage?.message?.imageMessage;
      const caption = (imgMsg.caption || '').trim();
      const mime = imgMsg.mimetype || 'image/jpeg';
      const RECEIPT_RE = /comprovante|pix|transfer[eê]ncia|recibo|pagamento|sinal|boleto|dep[oó]sito/i;
      let visionSummary = '';
      let savedImgFile = null;
      try {
        let imgB64 = imgMsg.base64 || message.base64 || data.base64 || null;
        if (!imgB64 && data.key) {
          const instanceName = body?.instance || data?.metadata?.instance || process.env.EVOLUTION_INSTANCE_NAME || 'casaraodoluar';
          const apiKey = process.env.EVOLUTION_API_KEY;
          const baseUrl = (process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_URL.trim()) || 'https://api.fluxixy.com';
          if (apiKey) {
            const resp = await fetch(`${baseUrl}/chat/getBase64FromMediaMessage/${instanceName}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', apikey: apiKey },
              body: JSON.stringify({ message: { key: data.key }, convertToMp4: false }),
            });
            if (resp.ok) {
              const rj = await resp.json();
              imgB64 = rj.base64 || rj.message?.imageMessage?.base64 || null;
            }
          }
        }
        if (imgB64) {
          try {
            savedImgFile = saveChatMediaFile(imgB64, mime, 'guest-image.jpg');
          } catch (saveErr) {
            logWarn('[vision] Falha ao salvar imagem recebida para o painel', { error: saveErr.message });
          }
        }
        const visionKey = process.env.OPENAI_API_KEY;
        if (visionKey && imgB64) {
          const vResp = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${visionKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: 'gpt-4o-mini',
              max_tokens: 140,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: 'Descreva em 1 frase curta em português o que há nesta imagem enviada por um hóspede de pousada. Se for comprovante de pagamento/PIX, comece com "COMPROVANTE:" e informe o valor, data e favorecido se visíveis.' },
                  { type: 'image_url', image_url: { url: `data:${mime};base64,${imgB64}` } },
                ],
              }],
            }),
          });
          if (vResp.ok) {
            const vj = await vResp.json();
            visionSummary = (vj.choices?.[0]?.message?.content || '').trim();
          }
        }
      } catch (vErr) {
        logWarn('[vision] Falha opcional ao analisar imagem', { error: vErr.message });
      }
      const isReceipt = RECEIPT_RE.test(caption) || /^COMPROVANTE:/i.test(visionSummary);
      const detail = [caption && `legenda: "${caption}"`, visionSummary && `conteúdo: ${visionSummary}`].filter(Boolean).join(' | ');
      text = isReceipt
        ? `[Comprovante de pagamento enviado pelo cliente${detail ? ` — ${detail}` : ''}]`
        : `[Imagem enviada pelo cliente${detail ? ` — ${detail}` : ''}]`;
      if (savedImgFile) {
        persistedText = `[IMG:/chat-media/${savedImgFile}]${detail ? `\n${detail}` : (isReceipt ? '\nComprovante de pagamento' : '')}`;
      }
    } else if (message.documentMessage || message.documentWithCaptionMessage?.message?.documentMessage) {
      const docMsg = message.documentMessage || message.documentWithCaptionMessage?.message?.documentMessage;
      const fileName = (docMsg.fileName || '').trim() || 'documento';
      const caption = (docMsg.caption || '').trim();
      const mime = docMsg.mimetype || 'application/pdf';
      let savedDocFile = null;
      try {
        let docB64 = docMsg.base64 || message.base64 || data.base64 || null;
        if (!docB64 && data.key) {
          const instanceName = body?.instance || data?.metadata?.instance || process.env.EVOLUTION_INSTANCE_NAME || 'casaraodoluar';
          const apiKey = process.env.EVOLUTION_API_KEY;
          const baseUrl = (process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_URL.trim()) || 'https://api.fluxixy.com';
          if (apiKey) {
            const resp = await fetch(`${baseUrl}/chat/getBase64FromMediaMessage/${instanceName}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', apikey: apiKey },
              body: JSON.stringify({ message: { key: data.key }, convertToMp4: false }),
            });
            if (resp.ok) {
              const rj = await resp.json();
              docB64 = rj.base64 || rj.message?.documentMessage?.base64 || null;
            }
          }
        }
        if (docB64) {
          savedDocFile = saveChatMediaFile(docB64, mime, fileName);
        }
      } catch (docErr) {
        logWarn('[doc] Falha opcional ao salvar documento recebido', { error: docErr.message });
      }
      const RECEIPT_RE = /comprovante|pix|transfer[eê]ncia|recibo|pagamento|sinal|boleto|dep[oó]sito|pdf/i;
      const isReceipt = RECEIPT_RE.test(`${fileName} ${caption}`);
      const detail = [fileName && `arquivo: ${fileName}`, caption && `legenda: "${caption}"`].filter(Boolean).join(' | ');
      text = isReceipt
        ? `[Comprovante/Documento enviado pelo cliente${detail ? ` — ${detail}` : ''}]`
        : `[Documento enviado pelo cliente${detail ? ` — ${detail}` : ''}]`;
      if (savedDocFile) {
        persistedText = `[DOC:/chat-media/${savedDocFile}|${fileName}]${caption ? `\n${caption}` : ''}`;
      }
    } else if (message.stickerMessage || message.ephemeralMessage?.message?.stickerMessage) {
      const stkMsg = message.stickerMessage || message.ephemeralMessage?.message?.stickerMessage;
      const mime = stkMsg.mimetype || 'image/webp';
      let savedStkFile = null;
      try {
        let stkB64 = stkMsg.base64 || message.base64 || data.base64 || null;
        if (!stkB64 && data.key) {
          const instanceName = body?.instance || data?.metadata?.instance || process.env.EVOLUTION_INSTANCE_NAME || 'casaraodoluar';
          const apiKey = process.env.EVOLUTION_API_KEY;
          const baseUrl = (process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_URL.trim()) || 'https://api.fluxixy.com';
          if (apiKey) {
            const resp = await fetch(`${baseUrl}/chat/getBase64FromMediaMessage/${instanceName}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', apikey: apiKey },
              body: JSON.stringify({ message: { key: data.key }, convertToMp4: false }),
            });
            if (resp.ok) {
              const rj = await resp.json();
              stkB64 = rj.base64 || rj.message?.stickerMessage?.base64 || null;
            }
          }
        }
        if (!stkB64 && stkMsg.mediaKey && stkMsg.directPath) {
          try {
            const stream = await downloadContentFromMessage(
              { mediaKey: stkMsg.mediaKey, directPath: stkMsg.directPath, url: stkMsg.url },
              'sticker'
            );
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            if (chunks.length) stkB64 = Buffer.concat(chunks).toString('base64');
          } catch (_) {}
        }
        if (stkB64) {
          savedStkFile = saveChatMediaFile(stkB64, mime, 'sticker.webp');
        }
      } catch (stkErr) {
        logWarn('[sticker] Falha opcional ao salvar figurinha recebida', { error: stkErr.message });
      }
      const stkContent = savedStkFile ? `[STICKER:/chat-media/${savedStkFile}]` : '[Figurinha]';
      appendMessage(phoneNumber, 'user', stkContent, key && key.id ? key.id : null);
      broadcastAdminEvent('new_message', { phone: phoneNumber, pushName: data.pushName || '', preview: 'Figurinha' });
      logInfo('[webhook] Sticker received — saved for panel display, skipping AI reply', { phoneNumber, savedStkFile });
      return;
    } else if (isRealFallbackMediaMessage(message)) {
      // Mídia real sem handler dedicado (vídeo, localização, contato, visualização única)
      const videoCaption = message.videoMessage?.caption || message.ephemeralMessage?.message?.videoMessage?.caption || '';
      text = videoCaption ? `[Vídeo enviado pelo cliente — legenda: "${videoCaption}"]` : '[mídia]';
    } else {
      // Qualquer outro evento interno/desconhecido sem texto nem mídia real: ignora sem acordar a IA
      logInfo('[webhook] Ignoring unsupported non-media payload (skipping AI)', {
        phoneNumber,
        messageType: data.messageType || Object.keys(message).join(','),
      });
      return;
    }

    if (!text) {
      logWarn('[webhook] Empty text after extraction', { phoneNumber, messageType: Object.keys(message).join(',') });
      return;
    }

    logInfo('[webhook] Extracted text', { phoneNumber, text: text.substring(0, 100) });

    // Extract pushName (contact display name from Evolution API)
    const pushName = data.pushName || '';
    logInfo('[webhook] Extracted pushName', { phoneNumber, pushName });
    if (pushName) {
      setPushName(phoneNumber, pushName);
    }

    // Persiste a mensagem do cliente IMEDIATAMENTE antes do debounce e do broadcast SSE,
    // para que o painel receba a notificação e a mídia (foto/áudio/PDF) em tempo real.
    appendMessage(phoneNumber, 'user', persistedText || text, key && key.id ? key.id : null);

    // Detecta desistência / sem interesse imediata ou retorna da Tentativa de Contato para a jornada
    try {
      const rxCfg = getSettings();
      if (rxCfg.reactivationLostEnabled !== false && detectNoInterestMessage(text)) {
        const lostStage = KANBAN_STAGES.includes(rxCfg.reactivationLostStage) ? rxCfg.reactivationLostStage : 'perdida';
        setKanbanStage(phoneNumber, lostStage);
        if (rxCfg.reactivationLostTag) {
          const lostTag = ensureTagByName(rxCfg.reactivationLostTag, '#dc2626', 'perda');
          if (lostTag) addConversationTag(phoneNumber, lostTag.id);
        }
        logInfo('[reactivation] Desinteresse detectado — movido automaticamente', {
          phoneNumber,
          lostStage,
          lostTag: rxCfg.reactivationLostTag || null,
        });
      } else {
        const restored = restoreFromContactAttempt(phoneNumber);
        if (restored && restored.restored) {
          logInfo('[reactivation] Hóspede respondeu — retornando da Tentativa de Contato para a jornada', {
            phoneNumber,
            previousStage: restored.previousStage,
          });
        }
      }
    } catch (restoreErr) {
      logWarn('[reactivation] Erro ao avaliar retorno/desinteresse', { phoneNumber, error: restoreErr.message });
    }

    // Auto-tagging determinístico imediato (ex.: "Olá, gostaria de verificar disponibilidade" -> Meta Ads)
    try {
      const autoAdded = applyDeterministicAutoTags(phoneNumber, text);
      if (autoAdded.length) {
        logInfo('[tags] Etiquetas automáticas aplicadas', { phoneNumber, tags: autoAdded });
        broadcastAdminEvent('tags_update', { action: 'auto_assign', phone: phoneNumber, tags: autoAdded });
      }
    } catch (tagErr) {
      logWarn('[tags] Erro ao aplicar etiquetas automáticas', { phoneNumber, error: tagErr.message });
    }

    broadcastAdminEvent('new_message', { phone: phoneNumber, pushName, preview: text.slice(0, 120) });

    // Se a IA global estiver desligada, para por aqui (mensagem já salva e notificada ao vivo!)
    if (!iaSwitch.isEnabled()) {
      logInfo('[webhook] IA global desligada — mensagem salva para atendimento humano', { phoneNumber });
      // Ainda atualiza o mini resumo da conversa em segundo plano para o consultor
      refreshConversationSummaryAndTags(phoneNumber, () => {
        broadcastAdminEvent('conversation_update', { phone: phoneNumber, source: 'ai_summary' });
      }).catch(() => {});
      return;
    }

    // Debounce: acumula as mensagens rápidas do mesmo número e processa uma única vez,
    // depois que o cliente parar de digitar (evita a IA responder no meio da digitação).
    if (debounceTimers.has(phoneNumber)) {
      clearTimeout(debounceTimers.get(phoneNumber).timer);
      debounceTimers.get(phoneNumber).parts.push(text);
    } else {
      debounceTimers.set(phoneNumber, { parts: [text] });
    }

    const pending = debounceTimers.get(phoneNumber);
    logInfo('[webhook] Scheduling handleMessage', { phoneNumber, pendingParts: pending.parts.length });
    pending.timer = setTimeout(async () => {
      try {
        const batched = debounceTimers.get(phoneNumber);
        debounceTimers.delete(phoneNumber);
        if (!batched) return;
        await enqueueMessage(phoneNumber, batched.parts.join('\n'), pushName, { skipUserAppend: true });
      } catch (err) {
        logError('[webhook] Error in debounced handleMessage', err.message);
      }
    }, getSettings().debounceMs);
  } catch (error) {
    logError('[webhook] Error processing payload', error.message);
  }
};

app.post('/webhook/evolution', evolutionWebhookHandler);
app.post('/webhook/whatsapp', evolutionWebhookHandler);

const LOCATION_PIN = { latitude: -22.878400, longitude: -42.012198, name: 'Casarão do Luar', address: 'Praça Bandeira, 10 - Passagem, Cabo Frio - RJ' };

// Envia o pin somente depois que a mensagem textual com endereço/diferenciais foi entregue.
async function sendLocationPin(phoneNumber) {
  try {
    logInfo('[handler] Sending location pin after contextual text', { phoneNumber });
    const result = await sendLocation(phoneNumber, LOCATION_PIN.latitude, LOCATION_PIN.longitude, LOCATION_PIN.name, LOCATION_PIN.address);
    if (!result || result.success !== true) {
      logWarn('[handler] sendLocation failed', { phoneNumber, error: result && result.error ? result.error : 'Unknown Evolution API failure' });
      return;
    }
    // Marcador explícito só após confirmação real da Evolution API.
    appendMessage(phoneNumber, 'assistant', '[LOCATION_SENT]');
  } catch (error) {
    logWarn('[handler] sendLocation failed', { phoneNumber, error: error.message });
  }
}

// Fila por telefone: garante que o mesmo cliente seja atendido em série (uma mensagem por vez),
// evitando respostas cruzadas quando a IA demora e o cliente manda outra mensagem.
const conversationQueues = new Map();

function enqueueMessage(phoneNumber, text, pushName, options = {}) {
  const previous = conversationQueues.get(phoneNumber) || Promise.resolve();
  const next = previous
    .then(() => handleMessage(phoneNumber, text, pushName, options))
    .catch((error) => logError(`[handler] Queue error for ${phoneNumber}`, error.message))
    .finally(() => {
      if (conversationQueues.get(phoneNumber) === next) conversationQueues.delete(phoneNumber);
    });
  conversationQueues.set(phoneNumber, next);
  return next;
}

async function handleMessage(phoneNumber, text, pushName, options = {}) {
  try {
    logInfo('[handler] Starting processMessage', { phoneNumber, text: text.substring(0, 100), pushName });
    const result = await processMessage(phoneNumber, text, pushName, options);
    logInfo('[handler] processMessage returned', { phoneNumber, resultType: result.type, content: result.content?.substring(0, 100) });

    switch (result.type) {
      case 'reply':
        if (result.content) {
          // Envia status "escrevendo" e aguarda delay antes de enviar a resposta
          await sendTyping(phoneNumber);
          await new Promise((resolve) => setTimeout(resolve, getSettings().typingDelayMs));
          logInfo('[handler] Sending reply via Evolution', { phoneNumber, content: result.content.substring(0, 100) });
          const sent = await sendText(phoneNumber, result.content);
          if (!sent || sent.success !== true) {
            logWarn('[handler] sendText failed, skipping location pin', { phoneNumber, error: sent && sent.error ? sent.error : 'Unknown Evolution API failure' });
            break;
          }
          logInfo('[handler] Reply sent successfully', { phoneNumber });
          broadcastAdminEvent('conversation_update', { phone: phoneNumber, source: 'ai_reply' });
          // Só agora o cliente viu a cotação: a flag nasce do envio confirmado,
          // nunca da geração. Falha de entrega mantém quotePresented = false.
          if (result.quoteGenerated) {
            markQuotePresented(phoneNumber);
          }
          if (result.sendLocationAfterReply) {
            await sendLocationPin(phoneNumber);
          }
        }
        break;

      case 'multi_reply':
        if (Array.isArray(result.contents)) {
          let allPartsSent = true;
          for (let i = 0; i < result.contents.length; i++) {
            const msg = result.contents[i];
            if (!msg) continue;
            await sendTyping(phoneNumber);
            // Delay maior entre mensagens divididas para parecer digitação humana
            const settings = getSettings();
            const interMessageDelay = i === 0 ? settings.typingDelayMs : settings.interMessageDelayMs;
            if (interMessageDelay > 0) {
              await new Promise((resolve) => setTimeout(resolve, interMessageDelay));
            }
            logInfo('[handler] Sending multi_reply part via Evolution', { phoneNumber, part: i + 1, total: result.contents.length, content: msg.substring(0, 100) });
            const sentPart = await sendText(phoneNumber, msg);
            if (!sentPart || sentPart.success !== true) {
              logWarn('[handler] multi_reply part failed, aborting remaining parts', { phoneNumber, part: i + 1 });
              allPartsSent = false;
              break;
            }
            // O pin sai logo após o bloco que trouxe o contexto/endereço, nunca no meio dos blocos
            if (result.sendLocationAfterReply && i === 0) {
              await sendLocationPin(phoneNumber);
            }
          }
          if (!allPartsSent) break;
          logInfo('[handler] Multi-reply sent successfully', { phoneNumber, parts: result.contents.length });
          broadcastAdminEvent('conversation_update', { phone: phoneNumber, source: 'ai_multi_reply' });
          // A cotação pode ter saído como um dos blocos: só marca apresentada depois
          // que todos foram entregues. Falha no meio aborta e mantém a flag falsa.
          if (result.quoteGenerated) {
            markQuotePresented(phoneNumber);
          }
        }
        break;

      case 'handoff':
        // Handoff triggered — specialist takes over manually
        logInfo(`[handoff] Triggered for ${phoneNumber.replace(/(\d{2})\d+(\d{4})/, '$1*****$2')}`);
        broadcastAdminEvent('handoff_update', { phone: phoneNumber, humanTakeover: true });
        break;

      case 'silence':
        // Number is silenced — do nothing
        logInfo('[handler] Message silenced', { phoneNumber });
        break;

      default:
        logWarn(`[orchestrator] Unknown action type: ${result.type}`);
    }

    // Atualiza mini resumo da conversa e etiquetas automáticas em segundo plano para o consultor
    refreshConversationSummaryAndTags(phoneNumber, (info) => {
      if (info && info.addedTags && info.addedTags.length) {
        broadcastAdminEvent('tags_update', { action: 'auto_assign', phone: phoneNumber, tags: info.addedTags });
      }
      broadcastAdminEvent('conversation_update', { phone: phoneNumber, source: 'ai_summary' });
    }).catch(() => {});
  } catch (error) {
    logError(`[handler] Error handling message for ${phoneNumber}`, error.message);
  }
}

// Admin: force rebuild container (remote via SSH to VPS)
let rebuildInProgress = false;
const VPS_HOST = process.env.VPS_HOST || '85.31.60.226';
const VPS_USER = process.env.VPS_USER || 'root';
const VPS_DIR = process.env.VPS_DIR || '~/ia-sdr-pousada';

// Estado do último rebuild para polling assíncrono
let lastRebuildResult = null;

app.post('/admin/rebuild', (req, res) => {
  if (rebuildInProgress) {
    return res.status(409).json({ error: 'Rebuild já em andamento' });
  }
  // Se estiver dentro do container, não tem acesso ao SSH/docker do host
  if (IS_IN_CONTAINER) {
    return res.status(500).json({ error: 'Rebuild indisponível dentro do container. Use o deploy.bat na sua máquina local.' });
  }
  // Verifica se o ssh está disponível
  try {
    execSync('ssh -V', { stdio: 'ignore' });
  } catch (_e) {
    return res.status(500).json({
      error: 'SSH não encontrado nesta máquina.',
      detail: 'O rebuild remoto precisa do SSH instalado e configurado com chave para a VPS.'
    });
  }
  rebuildInProgress = true;
  lastRebuildResult = null;
  logInfo('[admin] Rebuild remoto iniciado via painel (SSH → VPS)');
  const startTime = Date.now();
  // Responde IMEDIATAMENTE com 202 Accepted — o frontend faz polling via /admin/rebuild/status
  res.status(202).json({ message: 'Rebuild iniciado', status: 'in_progress' });

  // Rebuild remoto na VPS via SSH (assíncrono, sem segurar a conexão HTTP)
  const fullCmd = `ssh ${VPS_USER}@${VPS_HOST} "cd ${VPS_DIR} && docker compose up -d --build"`;
  exec(fullCmd, { cwd: process.cwd(), timeout: 600000 }, (err, stdout, stderr) => {
    rebuildInProgress = false;
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    if (err) {
      logError('[admin] Rebuild remoto falhou', err.message);
      lastRebuildResult = { success: false, error: stderr || err.message, duration };
      return;
    }
    logInfo(`[admin] Rebuild remoto concluído em ${duration}s`);
    lastRebuildResult = { success: true, message: 'Rebuild concluído na VPS', duration, output: stdout.trim() };
  });
});

// Admin: get rebuild status (polling assíncrono)
app.get('/admin/rebuild/status', (req, res) => {
  if (rebuildInProgress) {
    return res.json({ rebuilding: true });
  }
  if (lastRebuildResult) {
    const result = lastRebuildResult;
    lastRebuildResult = null; // limpa após leitura para não repetir
    return res.json({ rebuilding: false, ...result });
  }
  res.json({ rebuilding: false });
});

// Admin: clear conversation memory for a specific phone number
app.post('/admin/clear-memory', (req, res) => {
  const { phoneNumber } = req.body || {};
  try {
    if (!phoneNumber) {
      // Limpar TODAS as conversas, estado e handoffs (incluindo overrides)
      clearAllConversations();
      clearAllHandoffs();
      logInfo('[admin] Todas as conversas e handoffs foram apagados via painel');
      return res.json({ ok: true, message: 'Todas as conversas foram apagadas.' });
    }
    if (typeof phoneNumber !== 'string' || !/^\d{10,15}$/.test(phoneNumber.replace(/\D/g, ''))) {
      return res.status(400).json({ error: 'phoneNumber inválido. Use apenas dígitos (ex.: 5522997822626).' });
    }
    const cleaned = phoneNumber.replace(/\D/g, '');
    clearHistory(cleaned);
    clearHandoff(cleaned);
    logInfo(`[admin] Lead e memória apagados para ${cleaned.replace(/(\d{2})\d+(\d{4})/, '$1*****$2')}`);
    res.json({ ok: true, phoneNumber: cleaned, message: 'Lead e memória da conversa apagados com sucesso.' });
  } catch (err) {
    logError('[admin] Falha ao limpar memória', err.message);
    res.status(500).json({ error: 'Falha ao limpar memória.', detail: err.message });
  }
});

// Admin: temporizadores de conversa (debounce, digitação, delay humano)
// Admin: Reativação / Tentativa de Contato
app.get('/admin/reactivation', (_req, res) => {
  try {
    const settings = getSettings();
    const now = new Date();
    const inAttemptLeads = listContactAttemptLeads()
      .filter((l) => !shouldSilence(l.phone_number))
      .map((l) => {
        const sched = computeNextScheduledInfo(l, settings, now);
        return {
          ...l,
          nextScheduledLabel: sched.label,
          nextScheduledIso: sched.scheduledIso,
          history: getReactivationHistory(l.phone_number, 6),
        };
      });
    const rawCandidates = getReactivationCandidates({
      inactivityHours: settings.reactivationInactivityHours,
      retryIntervalHours: settings.reactivationRetryHours,
      exhaustedDelayHours: settings.reactivationExhaustedDelayHours ?? 4,
      maxAttempts: settings.reactivationMaxAttempts,
      sourceStages: settings.reactivationSourceStages || ['novo', 'qualificacao', 'cotacao'],
      excludedTagNames: settings.reactivationExcludedTags || [],
      now,
    }).filter((c) => !shouldSilence(c.phone_number));
    const eligibleToEnter = rawCandidates
      .filter((c) => c.action === 'enter_and_attempt')
      .map((c) => {
        const sched = computeNextScheduledInfo({ attempts: 0 }, settings, now);
        return {
          ...c,
          nextScheduledLabel: sched.label,
          nextScheduledIso: sched.scheduledIso,
        };
      });
    res.json({
      ok: true,
      config: {
        reactivationEnabled: !!settings.reactivationEnabled,
        reactivationSendMessages: !!settings.reactivationSendMessages,
        reactivationUseAi: settings.reactivationUseAi !== false,
        reactivationInactivityHours: settings.reactivationInactivityHours,
        reactivationRetryHours: settings.reactivationRetryHours,
        reactivationExhaustedDelayHours: settings.reactivationExhaustedDelayHours ?? 4,
        reactivationMaxAttempts: settings.reactivationMaxAttempts,
        reactivationStartHour: settings.reactivationStartHour,
        reactivationEndHour: settings.reactivationEndHour,
        reactivationDays: settings.reactivationDays,
        reactivationSourceStages: settings.reactivationSourceStages || ['novo', 'qualificacao', 'cotacao'],
        reactivationExcludedTags: settings.reactivationExcludedTags || [],
        reactivationMoveAfterMax: !!settings.reactivationMoveAfterMax,
        reactivationExhaustedStage: settings.reactivationExhaustedStage !== undefined ? settings.reactivationExhaustedStage : 'sem_contato',
        reactivationQuoteExhaustedStage: settings.reactivationQuoteExhaustedStage !== undefined ? settings.reactivationQuoteExhaustedStage : 'sem_retorno_cotacao',
        reactivationExhaustedTag: settings.reactivationExhaustedTag || '',
        reactivationLostEnabled: settings.reactivationLostEnabled !== false,
        reactivationLostStage: settings.reactivationLostStage || 'perdida',
        reactivationLostTag: settings.reactivationLostTag !== undefined ? settings.reactivationLostTag : 'Sem interesse',
        reactivationMessage1: settings.reactivationMessage1,
        reactivationMessage2: settings.reactivationMessage2,
        reactivationMessage3: settings.reactivationMessage3,
        reactivationQuoteMessage1: settings.reactivationQuoteMessage1,
        reactivationQuoteMessage2: settings.reactivationQuoteMessage2,
        reactivationQuoteMessage3: settings.reactivationQuoteMessage3,
      },
      allTags: listTags(),
      withinBusinessHours: isWithinReactivationHours(settings, now),
      currentHourBRT: getCurrentHourBRT(now),
      currentDayBRT: getCurrentWeekdayBRT(now),
      eligibleToEnter,
      inAttemptLeads,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/reactivation/config', (req, res) => {
  try {
    const allowed = [
      'reactivationEnabled',
      'reactivationSendMessages',
      'reactivationUseAi',
      'reactivationInactivityHours',
      'reactivationRetryHours',
      'reactivationExhaustedDelayHours',
      'reactivationMaxAttempts',
      'reactivationStartHour',
      'reactivationEndHour',
      'reactivationDays',
      'reactivationSourceStages',
      'reactivationExcludedTags',
      'reactivationMoveAfterMax',
      'reactivationExhaustedStage',
      'reactivationQuoteExhaustedStage',
      'reactivationExhaustedTag',
      'reactivationLostEnabled',
      'reactivationLostStage',
      'reactivationLostTag',
      'reactivationMessage1',
      'reactivationMessage2',
      'reactivationMessage3',
      'reactivationQuoteMessage1',
      'reactivationQuoteMessage2',
      'reactivationQuoteMessage3',
    ];
    const patch = {};
    for (const k of allowed) {
      if (req.body && req.body[k] !== undefined) patch[k] = req.body[k];
    }
    const updated = updateSettings(patch);
    res.json({ ok: true, config: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/reactivation/run', async (req, res) => {
  try {
    const dryRun = Boolean(req.body && req.body.dryRun);
    const result = await runReactivationCycle({ dryRun });
    if (!dryRun) {
      broadcastAdminEvent('conversation_update', { source: 'reactivation_cycle' });
    }
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/reactivation/move-eligible', (req, res) => {
  try {
    const settings = getSettings();
    const targetPhone = req.body && req.body.phone ? String(req.body.phone) : null;
    const rawCandidates = getReactivationCandidates({
      inactivityHours: settings.reactivationInactivityHours,
      retryIntervalHours: settings.reactivationRetryHours,
      exhaustedDelayHours: settings.reactivationExhaustedDelayHours ?? 4,
      maxAttempts: settings.reactivationMaxAttempts,
      sourceStages: settings.reactivationSourceStages || ['novo', 'qualificacao', 'cotacao'],
      excludedTagNames: settings.reactivationExcludedTags || [],
    }).filter((c) => c.action === 'enter_and_attempt' && !shouldSilence(c.phone_number));
    const list = targetPhone ? rawCandidates.filter((c) => c.phone_number === targetPhone) : rawCandidates;
    let moved = 0;
    for (const c of list) {
      moveToContactAttempt(c.phone_number, c.previousStage);
      moved++;
    }
    if (moved > 0) {
      broadcastAdminEvent('conversation_update', { source: 'reactivation_move_eligible', moved });
    }
    res.json({ ok: true, moved });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/reactivation/restore/:phone', (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone || '');
    const restored = restoreFromContactAttempt(phone);
    broadcastAdminEvent('conversation_update', { phone, source: 'reactivation_restore' });
    res.json({ ok: true, restored });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/admin/settings', (req, res) => {
  res.json({ settings: getSettings() });
});

app.post('/admin/settings', (req, res) => {
  try {
    const settings = updateSettings(req.body || {});
    res.json({ ok: true, settings });
  } catch (err) {
    logError('[admin] Falha ao salvar temporizadores', err.message);
    res.status(500).json({ error: 'Falha ao salvar temporizadores.' });
  }
});

// Admin: contatos em atendimento humano (IA silenciosa)
app.get('/admin/handoffs', (req, res) => {
  res.json({ handoffs: listHandoffs() });
});

// Admin: passar ou devolver a conversa entre humano e IA
app.post('/admin/handoffs', (req, res) => {
  const { phoneNumber, action } = req.body || {};
  const cleaned = String(phoneNumber || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(cleaned)) {
    return res.status(400).json({ error: 'phoneNumber inválido. Use apenas dígitos (ex.: 5522997822626).' });
  }
  if (action === 'resume') {
    resumeAI(cleaned);
    broadcastAdminEvent('handoff_update', { phone: cleaned, humanTakeover: false });
    return res.json({ ok: true, phoneNumber: cleaned, humanTakeover: false });
  }
  if (action === 'handoff') {
    triggerHandoff(cleaned, 'manual_painel');
    broadcastAdminEvent('handoff_update', { phone: cleaned, humanTakeover: true });
    return res.json({ ok: true, phoneNumber: cleaned, humanTakeover: true });
  }
  return res.status(400).json({ error: 'action deve ser "handoff" ou "resume"' });
});

// Admin: enviar mensagem humana direta para um hóspede
app.post('/admin/reply/:phone', async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phoneNumber inválido.' });
  }
  const { text, quoteMeta, quotedMessageId, quotedFromMe } = req.body || {};
  const msg = String(text || '').trim();
  if (!msg) {
    return res.status(400).json({ error: 'text é obrigatório.' });
  }
  try {
    // Garante que a conversa está em modo humano enquanto o atendente responde
    triggerHandoff(phone, 'manual_painel');
    const sent = await sendText(phone, msg, quotedMessageId ? { quotedMessageId, quotedFromMe: !!quotedFromMe } : {});
    if (!sent || sent.success !== true) {
      const detail = sent && sent.error ? sent.error : 'Evolution API recusou o envio.';
      logError('[admin-reply] Evolution API falhou ao enviar mensagem', { phone, error: detail });
      return res.status(502).json({ ok: false, phone, sent: false, error: 'Falha ao enviar mensagem pelo WhatsApp.', detail });
    }
    const sentWaId = sent.data?.key?.id || null;
    // Persiste a mensagem do humano com timestamp ISO via singleton WAL
    try {
      appendMessage(phone, 'assistant', msg, sentWaId);
      if (quoteMeta && typeof quoteMeta === 'object' && quoteMeta.total != null) {
        const ages = Array.isArray(quoteMeta.childrenAges) ? quoteMeta.childrenAges : [];
        updateState(phone, {
          checkIn: quoteMeta.checkIn || undefined,
          checkOut: quoteMeta.checkOut || undefined,
          adults: quoteMeta.adults != null ? Number(quoteMeta.adults) : undefined,
          children: ages.length,
          childrenAges: ages,
          selectedRoom: quoteMeta.roomName || undefined,
          lastQuote: {
            source: 'humano',
            createdAt: new Date().toISOString(),
            params: {
              checkIn: quoteMeta.checkIn,
              checkOut: quoteMeta.checkOut,
              adults: quoteMeta.adults,
              childrenAges: ages,
              room: quoteMeta.roomName,
            },
            result: {
              ok: true,
              total: Number(quoteMeta.total),
              nights: Number(quoteMeta.nights || 1),
              room: quoteMeta.roomName,
            },
          },
        });
        markQuotePresented(phone);
      }
    } catch (dbErr) {
      logWarn('[admin-reply] Falha ao persistir mensagem humana', dbErr.message);
    }
    logInfo('[admin-reply] Mensagem enviada', { phone, chars: msg.length });
    broadcastAdminEvent('conversation_update', { phone, source: 'admin_reply' });
    res.json({ ok: true, phone, sent: true });
  } catch (err) {
    logError('[admin-reply] Falha ao enviar mensagem', err.message);
    res.status(500).json({ error: 'Falha ao enviar mensagem.', detail: err.message });
  }
});

// Admin: list all conversations (grouped by phone, with last message preview)
app.get('/admin/conversations', (req, res) => {
  try {
    const rows = listConversations();
    // Marca quais contatos estão em atendimento humano para o painel exibir o selo e o botão de devolver
    const handoffPhones = new Set(listHandoffs().map(h => h.phone));
    res.json({ conversations: rows.map(r => ({ ...r, humanTakeover: handoffPhones.has(String(r.phone_number).replace(/\D/g, '')) })) });
  } catch (err) {
    logError('[admin] Failed to list conversations', err.message);
    res.status(500).json({ error: 'Falha ao listar conversas.', detail: err.message });
  }
});

// Admin: get full conversation history for a specific phone
app.get('/admin/conversations/:phone', (req, res) => {
  const phone = req.params.phone.replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  try {
    const messages = getConversationMessages(phone);
    let state = null;
    try {
      state = getState(phone);
    } catch (_) { /* estado opcional */ }
    const tags = getConversationTags(phone);
    const reactivationHistory = getReactivationHistory(phone, 15);
    res.json({ phone, messages, state, tags, reactivationHistory });
  } catch (err) {
    logError('[admin] Failed to get conversation', err.message);
    res.status(500).json({ error: 'Falha ao carregar conversa.', detail: err.message });
  }
});

// Admin: Kanban pipeline + commercial & operational KPIs
app.get('/admin/kanban', (req, res) => {
  try {
    const handoffPhones = new Set(listHandoffs().map(h => String(h.phone).replace(/\D/g, '')));
    const data = getKanbanAndKpis(handoffPhones);
    const settings = getSettings();
    res.json({
      ...data,
      reactivationMaxAttempts: Number(settings.reactivationMaxAttempts || 3),
    });
  } catch (err) {
    logError('[admin] Failed to build kanban/kpis', err.message);
    res.status(500).json({ error: 'Falha ao carregar Kanban e KPIs.', detail: err.message });
  }
});

// Etapas do Kanban que pausam a IA automaticamente para o hóspede
const KANBAN_PAUSE_STAGES = new Set(['fechamento', 'duvidas', 'revisao_ia', 'sem_contato', 'sem_retorno_cotacao', 'confirmada', 'hospedes', 'perdida', 'colaboradores']);

// Admin: apagar mensagem para todos no WhatsApp via Evolution API
app.post('/admin/messages/:id/delete-for-everyone', async (req, res) => {
  const msg = getMessageById(req.params.id);
  if (!msg) return res.status(404).json({ error: 'Mensagem não encontrada.' });
  if (!msg.wa_message_id) {
    return res.status(400).json({ error: 'Esta mensagem é antiga e não possui ID do WhatsApp para apagar para todos.' });
  }
  try {
    const del = await deleteMessageForEveryone(msg.phone_number, msg.wa_message_id, msg.role !== 'user');
    if (!del || !del.success) {
      return res.status(502).json({ error: (del && del.error) || 'Evolution API não conseguiu apagar a mensagem no WhatsApp.' });
    }
    markMessageDeleted(msg.id);
    broadcastAdminEvent('conversation_update', { phone: msg.phone_number, source: 'delete_message' });
    res.json({ ok: true, id: msg.id, phone: msg.phone_number });
  } catch (err) {
    logError('[admin] Falha ao apagar mensagem para todos', err.message);
    res.status(500).json({ error: 'Erro ao apagar mensagem para todos.' });
  }
});

// Admin: move guest card on Kanban (stage = null returns to automatic AI tracking)
app.post('/admin/conversations/:phone/stay-status', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  const raw = req.body ? req.body.stayStatus : null;
  const stayStatus = (raw === '' || raw === 'auto' || raw == null) ? null : String(raw);
  if (stayStatus !== null && !VALID_STAY_STATUSES.includes(stayStatus)) {
    return res.status(400).json({ error: `stayStatus inválido. Use null ou: ${VALID_STAY_STATUSES.join(', ')}` });
  }
  try {
    const updated = setStayStatus(phone, stayStatus);
    broadcastAdminEvent('conversation_update', { phone, source: 'stay_status', stayStatus });
    res.json({ ok: true, phone, stayStatus, state: updated });
  } catch (err) {
    logError('[admin] Falha ao atualizar stayStatus', err.message);
    res.status(500).json({ error: 'Erro ao atualizar status de estadia' });
  }
});

app.post('/admin/conversations/:phone/stage', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  const { stage } = req.body || {};
  if (stage !== null && !KANBAN_STAGES.includes(stage)) {
    return res.status(400).json({ error: `stage inválido. Use null ou: ${KANBAN_STAGES.join(', ')}` });
  }
  try {
    const updated = setKanbanStage(phone, stage);
    let aiPaused = false;
    if (stage && KANBAN_PAUSE_STAGES.has(stage)) {
      triggerHandoff(phone, `kanban_${stage}`);
      aiPaused = true;
    } else {
      resumeAI(phone);
      aiPaused = false;
    }
    logInfo('[admin] Estágio Kanban atualizado', { phone, stage: stage || 'auto', aiPaused });
    res.json({ ok: true, phone, stage: updated.kanbanStage, aiPaused });
  } catch (err) {
    logError('[admin] Falha ao atualizar estágio Kanban', err.message);
    res.status(500).json({ error: 'Falha ao atualizar estágio.' });
  }
});

// Admin: save internal team notes on a guest reservation card (and sync human notes to Relatórios IA)
app.post('/admin/conversations/:phone/notes', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  try {
    const prevState = getState(phone) || {};
    const prevNotes = prevState.notes || '';
    const updated = setConversationNotes(phone, (req.body && req.body.notes) || '');
    let incident = null;
    try {
      incident = recordLeadNoteIncident(phone, updated.notes, { prevNotes });
      if (incident) {
        broadcastAdminEvent('incidents_update', { phone, incidentId: incident.id, type: 'anotacao_equipe' });
      }
    } catch (incErr) {
      logWarn('[admin] Falha opcional ao enviar anotação para Relatório IA', { phone, error: incErr.message });
    }
    res.json({
      ok: true,
      phone,
      notes: updated.notes,
      incidentRecorded: !!incident,
      incidentId: incident ? incident.id : null,
      incidentAction: incident ? incident.action : null,
    });
  } catch (err) {
    logError('[admin] Falha ao salvar notas', err.message);
    res.status(500).json({ error: 'Falha ao salvar anotações.' });
  }
});

// Admin: atualizar/editar dados da reserva e valor da cotação (gerada por IA ou Humano)
app.post('/admin/conversations/:phone/reservation', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  try {
    const body = req.body || {};
    const cur = getState(phone) || {};
    const checkIn = body.checkIn !== undefined ? (String(body.checkIn || '').trim() || null) : cur.checkIn;
    const checkOut = body.checkOut !== undefined ? (String(body.checkOut || '').trim() || null) : cur.checkOut;
    const adults = body.adults !== undefined && body.adults !== '' && body.adults !== null
      ? Math.max(0, parseInt(body.adults, 10) || 0)
      : cur.adults;
    let childrenAges = cur.childrenAges || [];
    if (Array.isArray(body.childrenAges)) {
      childrenAges = body.childrenAges.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n >= 0 && n <= 17);
    } else if (typeof body.childrenAges === 'string') {
      childrenAges = body.childrenAges.split(/[,\s;]+/).map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n >= 0 && n <= 17);
    }
    const children = body.children !== undefined && body.children !== '' && body.children !== null
      ? Math.max(childrenAges.length, parseInt(body.children, 10) || 0)
      : childrenAges.length;
    const rawRoom = body.room !== undefined ? String(body.room || '').replace(/^Suíte\s+/i, '').trim() : (cur.selectedRoom || '');
    const selectedRoom = rawRoom || null;

    let nights = body.nights != null && Number.isFinite(Number(body.nights)) ? Number(body.nights) : null;
    if (!nights && checkIn && checkOut) {
      const d1 = new Date(`${checkIn}T12:00:00`);
      const d2 = new Date(`${checkOut}T12:00:00`);
      if (!isNaN(d1) && !isNaN(d2) && d2 > d1) {
        nights = Math.round((d2 - d1) / 86400000);
      }
    }

    const patch = {
      checkIn,
      checkOut,
      adults,
      children,
      childrenAges,
      selectedRoom,
    };

    const rawTotal = body.total;
    if (rawTotal !== undefined && rawTotal !== '' && rawTotal !== null) {
      const numTotal = Number(rawTotal);
      if (!Number.isFinite(numTotal) || numTotal < 0) {
        return res.status(400).json({ error: 'Valor total inválido.' });
      }
      const prevQuote = cur.lastQuote && (cur.lastQuote.result || cur.lastQuote);
      const source = body.source || (cur.lastQuote && cur.lastQuote.source) || 'humano';
      patch.lastQuote = {
        source,
        createdAt: new Date().toISOString(),
        params: {
          checkIn,
          checkOut,
          adults,
          childrenAges,
          room: selectedRoom,
        },
        result: {
          ok: true,
          total: Math.round(numTotal * 100) / 100,
          nights: nights || (prevQuote && prevQuote.nights) || 1,
          room: selectedRoom,
        },
      };
    }

    updateState(phone, patch);
    if (body.markPresented) {
      markQuotePresented(phone);
    }
    const updatedState = getState(phone);
    broadcastAdminEvent('conversation_update', { phone, source: 'reservation_edit' });
    res.json({ ok: true, phone, state: updatedState });
  } catch (err) {
    logError('[admin] Falha ao atualizar reserva', err.message);
    res.status(500).json({ error: 'Falha ao salvar dados da reserva.' });
  }
});

// ── Admin: Sistema de Tags (CRUD + Associação em Conversas/Leads) ──
app.get('/admin/tags', (_req, res) => {
  try {
    res.json({ ok: true, tags: listTags(), categories: TAG_CATEGORIES });
  } catch (err) {
    logError('[admin] Falha ao listar tags', err.message);
    res.status(500).json({ error: 'Falha ao listar tags.' });
  }
});

app.post('/admin/tags', (req, res) => {
  try {
    const { name, color, category } = req.body || {};
    const tag = createTag({ name, color, category });
    broadcastAdminEvent('tags_update', { action: 'create', tag });
    res.status(201).json({ ok: true, tag, tags: listTags() });
  } catch (err) {
    const status = err.code === 'TAG_DUPLICATE' ? 409 : 400;
    res.status(status).json({ error: err.message || 'Falha ao criar tag.' });
  }
});

app.put('/admin/tags/:id', (req, res) => {
  try {
    const { name, color, category } = req.body || {};
    const tag = updateTag(req.params.id, { name, color, category });
    broadcastAdminEvent('tags_update', { action: 'update', tag });
    res.json({ ok: true, tag, tags: listTags() });
  } catch (err) {
    const status = err.code === 'TAG_DUPLICATE' ? 409 : 400;
    res.status(status).json({ error: err.message || 'Falha ao atualizar tag.' });
  }
});

app.delete('/admin/tags/:id', (req, res) => {
  try {
    const deleted = deleteTag(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Tag não encontrada.' });
    broadcastAdminEvent('tags_update', { action: 'delete', id: Number(req.params.id) });
    res.json({ ok: true, tags: listTags() });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Falha ao excluir tag.' });
  }
});

app.post('/admin/conversations/:phone/tags', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  try {
    const { tagId, tagIds } = req.body || {};
    let tags;
    if (Array.isArray(tagIds)) {
      tags = setConversationTags(phone, tagIds);
    } else if (tagId != null) {
      tags = addConversationTag(phone, tagId);
    } else {
      return res.status(400).json({ error: 'Envie tagId ou tagIds.' });
    }
    broadcastAdminEvent('conversation_update', { phone, source: 'tags' });
    broadcastAdminEvent('tags_update', { action: 'assign', phone });
    res.json({ ok: true, phone, tags });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Falha ao atualizar tags do lead.' });
  }
});

app.delete('/admin/conversations/:phone/tags/:tagId', (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({ error: 'phone inválido' });
  }
  try {
    const tags = removeConversationTag(phone, req.params.tagId);
    broadcastAdminEvent('conversation_update', { phone, source: 'tags' });
    broadcastAdminEvent('tags_update', { action: 'unassign', phone });
    res.json({ ok: true, phone, tags });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Falha ao remover tag do lead.' });
  }
});

// Admin: list AI incident reports (automatic + human team notes on leads)
app.get('/admin/incidents', (req, res) => {
  try {
    const status = req.query.status === 'open' || req.query.status === 'resolved' ? req.query.status : null;
    const type = req.query.type === 'anotacao_equipe' || req.query.type === 'auto' ? req.query.type : null;
    const rawIncidents = listAiIncidents(status, 200, type);
    const allOpen = listAiIncidents('open', 500);
    const allResolved = listAiIncidents('resolved', 500);
    const openNotesCount = allOpen.filter((i) => i.incidentType === 'anotacao_equipe').length;
    const openAutoCount = allOpen.length - openNotesCount;

    // Enriquece cada relatório com o perfil/resumo que a IA identificou do hóspede (sem poluir com log de chat)
    const handoffPhones = new Set(listHandoffs().map((h) => String(h.phone).replace(/\D/g, '')));
    let leadMap = new Map();
    try {
      const kb = getKanbanAndKpis(handoffPhones);
      if (kb && Array.isArray(kb.items)) {
        leadMap = new Map(kb.items.map((it) => [it.phone_number, it]));
      }
    } catch (_) {}

    const incidents = rawIncidents.map((inc) => {
      const lead = leadMap.get(inc.phoneNumber) || null;
      return {
        ...inc,
        pushName: inc.pushName || (lead && lead.push_name) || null,
        guestProfile: lead ? {
          kanbanStage: lead.kanbanStage || null,
          summary: lead.summary || '',
          checkIn: lead.checkIn || null,
          checkOut: lead.checkOut || null,
          nights: lead.nights || null,
          adults: lead.adults != null ? lead.adults : null,
          children: lead.children != null ? lead.children : null,
          room: lead.room || null,
          quoteTotal: lead.quoteTotal != null ? lead.quoteTotal : null,
          available: lead.available,
          humanTakeover: !!lead.humanTakeover,
          tags: Array.isArray(lead.tags) ? lead.tags : [],
        } : null,
      };
    });

    res.json({
      incidents,
      openCount: allOpen.length,
      resolvedCount: allResolved.length,
      openNotesCount,
      openAutoCount,
    });
  } catch (err) {
    logError('[admin] Falha ao listar incidentes da IA', err.message);
    res.status(500).json({ error: 'Falha ao carregar relatórios da IA.' });
  }
});

// Admin: mark an AI incident report as resolved or reopen it
app.post('/admin/incidents/:id/resolve', (req, res) => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: 'id inválido' });
  }
  const resolved = req.body && req.body.resolved === false ? false : true;
  try {
    const ok = resolveAiIncident(id, resolved);
    if (!ok) return res.status(404).json({ error: 'Relatório não encontrado.' });
    res.json({ ok: true, id, status: resolved ? 'resolved' : 'open' });
  } catch (err) {
    logError('[admin] Falha ao atualizar incidente da IA', err.message);
    res.status(500).json({ error: 'Falha ao atualizar relatório.' });
  }
});

// Editor de System Prompt em tempo real (via painel admin)
const SYSTEM_PROMPT_FILE = promptHistory.PROMPT_FILE;

// Editor de Funções em tempo real (via painel admin)
const FUNCTIONS_CONFIG_FILE = path.join(__dirname, '..', 'data', 'functions-config.json');

app.get('/admin/functions', (req, res) => {
  try {
    if (fs.existsSync(FUNCTIONS_CONFIG_FILE)) {
      const content = fs.readFileSync(FUNCTIONS_CONFIG_FILE, 'utf-8');
      return res.json({ functions: JSON.parse(content), source: 'file' });
    }
    return res.json({ functions: [], source: 'empty' });
  } catch (err) {
    logError('[admin] Falha ao ler functions config:', err);
    return res.status(500).json({ error: 'Falha ao ler funções' });
  }
});

app.post('/admin/functions', (req, res) => {
  const { functions } = req.body || {};
  if (!Array.isArray(functions)) {
    return res.status(400).json({ error: 'Campo "functions" deve ser array' });
  }
  try {
    fs.mkdirSync(path.dirname(FUNCTIONS_CONFIG_FILE), { recursive: true });
    fs.writeFileSync(FUNCTIONS_CONFIG_FILE, JSON.stringify(functions, null, 2), 'utf-8');
    logInfo('[admin] Functions config atualizada via painel (' + functions.length + ' itens)');
    return res.json({ ok: true, count: functions.length });
  } catch (err) {
    logError('[admin] Falha ao salvar functions config:', err);
    return res.status(500).json({ error: 'Falha ao salvar funções' });
  }
});

// Admin: get recent logs (suporta ?since=1h|today|24h|all)
app.get('/admin/logs', (req, res) => {
  try {
    const logPath = path.join(__dirname, '..', 'logs', 'app.log');
    if (!fs.existsSync(logPath)) {
      return res.json({ logs: [], entries: [], summary: summarizeLogs([]), categories: LOG_CATEGORIES });
    }
    const content = fs.readFileSync(logPath, 'utf-8');
    const lines = content.trim().split('\n').filter(l => l.trim());
    // Return last 500 lines, sanitized
    const recent = lines.slice(-500).map(line => {
      return line.replace(/(\d{2})\d+(\d{4})/g, '$1*****$2')
                 .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer ***REDACTED***');
    });
    let entries = parseLogLines(recent);
    const since = String(req.query.since || 'all').toLowerCase();
    if (since !== 'all') {
      const now = new Date();
      let cutoffMs = 0;
      if (since === '1h') cutoffMs = now.getTime() - 3600 * 1000;
      else if (since === '24h') cutoffMs = now.getTime() - 24 * 3600 * 1000;
      else if (since === 'today') {
        // Meia-noite no fuso de Brasília (UTC-3), independente do relógio UTC do container
        const brtStr = now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
        cutoffMs = new Date(`${brtStr}T00:00:00-03:00`).getTime();
      }
      if (cutoffMs > 0) {
        entries = entries.filter(e => {
          const ts = e.timestamp ? new Date(e.timestamp).getTime() : 0;
          return ts >= cutoffMs;
        });
      }
    }
    entries = entries.slice(-300);
    res.json({ logs: recent, entries, summary: summarizeLogs(entries), categories: LOG_CATEGORIES, since });
  } catch (err) {
    logError('[admin] Failed to read logs', err.message);
    res.status(500).json({ error: 'Falha ao ler logs' });
  }
});

// Admin: arquiva e limpa o histórico de logs de atividade ao vivo
app.post('/admin/logs/clear', (req, res) => {
  try {
    const logsDir = path.join(__dirname, '..', 'logs');
    const logPath = path.join(logsDir, 'app.log');
    let archived = null;
    if (fs.existsSync(logPath)) {
      const stat = fs.statSync(logPath);
      if (stat.size > 0) {
        const archiveDir = path.join(logsDir, 'archive');
        fs.mkdirSync(archiveDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        archived = `app-${stamp}.log`;
        fs.copyFileSync(logPath, path.join(archiveDir, archived));
      }
      fs.writeFileSync(logPath, '', 'utf-8');
    }
    res.json({ ok: true, archived });
  } catch (err) {
    logError('[admin] Failed to clear logs', err.message);
    res.status(500).json({ error: 'Falha ao limpar logs' });
  }
});

app.get('/admin/prompt', (req, res) => {
  try {
    if (fs.existsSync(SYSTEM_PROMPT_FILE)) {
      const content = fs.readFileSync(SYSTEM_PROMPT_FILE, 'utf-8');
      return res.json({ prompt: content, source: 'file' });
    }
    // Fallback: retorna vazio se arquivo não existir (o orchestrator usa o default interno)
    return res.json({ prompt: '', source: 'default' });
  } catch (err) {
    logError('[admin] Falha ao ler prompt:', err);
    return res.status(500).json({ error: 'Falha ao ler prompt' });
  }
});

app.post('/admin/prompt', express.json({ limit: '1mb' }), (req, res) => {
  const { prompt, note } = req.body || {};
  if (typeof prompt !== 'string') {
    return res.status(400).json({ error: 'Campo "prompt" deve ser string' });
  }
  try {
    const { version } = promptHistory.savePrompt(prompt, {
      source: 'admin',
      note: typeof note === 'string' ? note : '',
    });
    logInfo('[admin] System prompt atualizado via painel (' + prompt.length + ' chars, versão ' + version.id + ')');
    return res.json({ ok: true, length: prompt.length, version });
  } catch (err) {
    logError('[admin] Falha ao salvar prompt:', err);
    return res.status(500).json({ error: 'Falha ao salvar prompt' });
  }
});

// Histórico de versões do system prompt (para reversão)
app.get('/admin/prompt/history', (req, res) => {
  try {
    const current = promptHistory.readPrompt();
    const versions = promptHistory.listVersions();
    return res.json({
      versions,
      currentSha256: current === null ? null : promptHistory.sha256(current),
      currentLength: current === null ? 0 : current.length,
    });
  } catch (err) {
    logError('[admin] Falha ao listar histórico do prompt:', err);
    return res.status(500).json({ error: 'Falha ao listar histórico do prompt' });
  }
});

app.get('/admin/prompt/history/:id', (req, res) => {
  try {
    const version = promptHistory.getVersion(req.params.id);
    if (!version) {
      return res.status(404).json({ error: 'Versão não encontrada' });
    }
    return res.json({ version });
  } catch (err) {
    logError('[admin] Falha ao ler versão do prompt:', err);
    return res.status(500).json({ error: 'Falha ao ler versão do prompt' });
  }
});

app.post('/admin/prompt/restore', express.json({ limit: '1mb' }), (req, res) => {
  const { id } = req.body || {};
  if (typeof id !== 'string' || !id.trim()) {
    return res.status(400).json({ error: 'Campo "id" é obrigatório' });
  }
  try {
    const result = promptHistory.restoreVersion(id.trim());
    logInfo('[admin] Prompt restaurado para versão ' + result.restoredFrom + ' (nova versão ' + result.version.id + ')');
    return res.json({
      ok: true,
      restoredFrom: result.restoredFrom,
      restoredSeq: result.restoredSeq,
      restoredAt: result.restoredAt,
      version: result.version,
      length: result.version.length,
    });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return res.status(404).json({ error: 'Versão não encontrada' });
    }
    logError('[admin] Falha ao restaurar prompt:', err);
    return res.status(500).json({ error: 'Falha ao restaurar prompt' });
  }
});

// === LLM Configuration Endpoints ===
const llmConfig = require('./utils/llmConfig');

// GET /admin/llm/config — retorna config atual (sem chave API) + provedores suportados
app.get('/admin/llm/config', (req, res) => {
  try {
    const config = llmConfig.getLlmConfig();
    res.json({
      config,
      hasApiKey: llmConfig.hasApiKey(),
      providers: llmConfig.SUPPORTED_PROVIDERS,
      limits: llmConfig.LIMITS
    });
  } catch (err) {
    logError('[admin] Falha ao ler config LLM', err.message);
    res.status(500).json({ error: 'Falha ao ler configuração do LLM' });
  }
});

// POST /admin/llm/config — salva nova configuração com validação
app.post('/admin/llm/config', (req, res) => {
  try {
    const body = req.body || {};
    const hasParam = ['provider', 'model', 'baseUrl', 'temperature', 'maxTokens']
      .some(k => body[k] !== undefined && body[k] !== null && body[k] !== '');
    if (!hasParam) {
      return res.status(400).json({ error: 'Nenhum parâmetro recebido. Envie Content-Type: application/json com os campos da configuração.' });
    }
    const saved = llmConfig.saveLlmConfig(body);
    logInfo('[admin] Configuração LLM atualizada via painel', { provider: saved.provider, model: saved.model });
    res.json({ ok: true, config: saved });
  } catch (err) {
    logError('[admin] Falha ao salvar config LLM', err.message);
    res.status(400).json({ error: err.message });
  }
});

// POST /admin/llm/test — testa configuração candidata sem salvar
app.post('/admin/llm/test', async (req, res) => {
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'LLM_API_KEY não configurada no servidor' });
  }
  const validated = llmConfig.validateConfig(req.body || {});
  if (!validated) {
    return res.status(400).json({ error: 'Configuração inválida' });
  }
  try {
    const axios = require('axios');
    const probe = [{ role: 'user', content: 'Responda apenas: OK' }];
    let reply = '';
    if (llmConfig.getApiStyle(validated.provider) === 'anthropic') {
      const response = await axios.post(
        `${validated.baseUrl}/messages`,
        { model: validated.model, messages: probe, max_tokens: 10, temperature: 0 },
        {
          headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
          timeout: 15000
        }
      );
      reply = response.data.content?.[0]?.text || '';
    } else {
      const response = await axios.post(
        `${validated.baseUrl}/chat/completions`,
        { model: validated.model, messages: probe, max_tokens: 10, temperature: 0 },
        { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 }
      );
      reply = response.data.choices?.[0]?.message?.content || '';
    }
    res.json({ ok: true, model: validated.model, reply: reply.substring(0, 100) });
  } catch (err) {
    const detail = err.response ? `HTTP ${err.response.status}: ${JSON.stringify(err.response.data).substring(0, 200)}` : err.message;
    logError('[admin] Teste LLM falhou', detail);
    res.status(400).json({ error: `Falha na conexão: ${detail}` });
  }
});

// GET /admin/llm/history — histórico de alterações (últimas 20)
app.get('/admin/llm/history', (req, res) => {
  try {
    res.json({ history: llmConfig.getHistory() });
  } catch (err) {
    logError('[admin] Falha ao ler histórico LLM', err.message);
    res.status(500).json({ error: 'Falha ao ler histórico' });
  }
});

// POST /admin/llm/restore — restaura versão anterior pelo id
app.post('/admin/llm/restore', (req, res) => {
  const { id } = req.body || {};
  if (typeof id !== 'string' || !id.trim()) {
    return res.status(400).json({ error: 'Campo "id" é obrigatório' });
  }
  try {
    const restored = llmConfig.restoreFromHistory(id.trim());
    if (!restored) {
      return res.status(404).json({ error: 'Versão não encontrada no histórico' });
    }
    logInfo('[admin] Configuração LLM restaurada via painel', { id, provider: restored.provider, model: restored.model });
    res.json({ ok: true, config: restored });
  } catch (err) {
    logError('[admin] Falha ao restaurar config LLM', err.message);
    res.status(500).json({ error: 'Falha ao restaurar configuração' });
  }
});

// ── Controle de Saldo / Créditos da IA (desconto automático pelo uso real) ──
const AI_CREDITS_FILE = path.join(__dirname, '..', 'data', 'ai-credits.json');

function readAiCreditsFile() {
  try {
    if (!fs.existsSync(AI_CREDITS_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(AI_CREDITS_FILE, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function getAiCreditsSummary(aiMetrics) {
  const raw = readAiCreditsFile();
  const m7 = aiMetrics?.last7d || { costUsd: 0 };
  const m30 = aiMetrics?.last30d || { costUsd: 0 };
  const avgDailyUsd = m7.costUsd > 0 ? (m7.costUsd / 7) : (m30.costUsd / 30);

  if (!raw || typeof raw.initialBalanceUsd !== 'number') {
    return {
      configured: false,
      initialBalanceUsd: null,
      spentSinceUsd: 0,
      remainingUsd: null,
      remainingPct: null,
      avgDailyUsd,
      estimatedDaysLeft: null,
      alertThresholdUsd: 1,
      lowBalance: false,
      setAt: null,
    };
  }

  const setAt = raw.setAt || new Date().toISOString();
  const spent = getAiSpentSince(setAt);
  const initialBalanceUsd = Math.max(0, Number(raw.initialBalanceUsd || 0));
  const spentSinceUsd = Math.max(0, Number(spent.costUsd || 0));
  const remainingUsd = Math.max(0, initialBalanceUsd - spentSinceUsd);
  const remainingPct = initialBalanceUsd > 0 ? Math.max(0, Math.min(100, Math.round((remainingUsd / initialBalanceUsd) * 100))) : 0;
  const alertThresholdUsd = Math.max(0, Number(raw.alertThresholdUsd ?? 1));
  const estimatedDaysLeft = avgDailyUsd > 0.00001 ? Math.floor(remainingUsd / avgDailyUsd) : null;

  return {
    configured: true,
    initialBalanceUsd,
    spentSinceUsd,
    callsSince: spent.calls,
    remainingUsd,
    remainingPct,
    avgDailyUsd,
    estimatedDaysLeft,
    alertThresholdUsd,
    lowBalance: remainingUsd <= alertThresholdUsd,
    setAt,
  };
}

app.get('/admin/ai-credits', requireAdmin, (_req, res) => {
  try {
    const ai = getAiMetrics();
    res.json({ ok: true, credits: getAiCreditsSummary(ai) });
  } catch (err) {
    res.status(500).json({ error: 'Falha ao ler saldo da IA' });
  }
});

app.put('/admin/ai-credits', requireAdmin, (req, res) => {
  try {
    const { mode = 'set', amountUsd, alertThresholdUsd } = req.body || {};
    const val = Number(String(amountUsd ?? '').replace(',', '.'));
    if (!Number.isFinite(val) || val < 0) {
      return res.status(400).json({ error: 'Informe um valor em US$ válido (>= 0).' });
    }
    const ai = getAiMetrics();
    const cur = getAiCreditsSummary(ai);
    const nextBalance = mode === 'add'
      ? Math.max(0, (cur.configured ? cur.remainingUsd : 0) + val)
      : val;
    const nextAlert = alertThresholdUsd != null && Number.isFinite(Number(alertThresholdUsd))
      ? Math.max(0, Number(alertThresholdUsd))
      : (cur.alertThresholdUsd ?? 1);

    const payload = {
      initialBalanceUsd: Math.round(nextBalance * 10000) / 10000,
      alertThresholdUsd: Math.round(nextAlert * 100) / 100,
      setAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(AI_CREDITS_FILE), { recursive: true });
    fs.writeFileSync(AI_CREDITS_FILE, JSON.stringify(payload, null, 2), 'utf-8');
    logInfo('[admin] Saldo de créditos IA atualizado', { mode, nextBalance: payload.initialBalanceUsd });
    res.json({ ok: true, credits: getAiCreditsSummary(ai) });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Falha ao salvar saldo' });
  }
});

// GET /admin/metrics — métricas de funil, tokens/custo IA, latência e backups
app.get('/admin/metrics', requireAdmin, (req, res) => {
  try {
    const ai = getAiMetrics();
    const credits = getAiCreditsSummary(ai);
    const { kpis } = getKanbanAndKpis(new Set(listHandoffs().map(h => String(h.phone).replace(/\D/g, ''))));
    const counts = (kpis && kpis.stageCounts) || {};
    const total = Number(kpis?.totalLeads || 0);
    const quotedOrBeyond = (counts.cotacao || 0) + (counts.fechamento || 0) + (counts.confirmada || 0);
    const closedOrConfirmed = (counts.fechamento || 0) + (counts.confirmada || 0);
    const confirmed = counts.confirmada || 0;
    const pct = (num, den) => den > 0 ? Math.round((num / den) * 100) : 0;

    res.json({
      ok: true,
      ai,
      credits,
      funnel: {
        totalLeads: total,
        stageCounts: counts,
        quoteRatePct: pct(quotedOrBeyond, total),
        handoffRatePct: pct(closedOrConfirmed, quotedOrBeyond),
        confirmRatePct: pct(confirmed, total),
      },
      backups: listBackups(),
    });
  } catch (err) {
    logError('[admin] Falha ao calcular métricas', err.message);
    res.status(500).json({ error: 'Falha ao calcular métricas' });
  }
});

// POST /admin/backup — dispara backup manual imediato do SQLite
app.post('/admin/backup', requireAdmin, async (req, res) => {
  try {
    const result = await runBackupNow(true);
    res.json({ ok: true, result, backups: listBackups() });
  } catch (err) {
    logError('[admin] Falha ao gerar backup SQLite', err.message);
    res.status(500).json({ error: 'Falha ao gerar backup' });
  }
});

// POST /admin/followup/run — executa (ou simula via dryRun) um ciclo de follow-up
app.post('/admin/followup/run', requireAdmin, async (req, res) => {
  try {
    const dryRun = Boolean(req.body?.dryRun);
    const result = await runFollowupCycle({ dryRun });
    res.json({ ok: true, ...result });
  } catch (err) {
    logError('[admin] Falha ao executar follow-up', err.message);
    res.status(500).json({ error: 'Falha ao executar follow-up' });
  }
});

// GET /admin/catalog — catálogo oficial de suítes do WhatsApp (com fotos opcionais)
app.get('/admin/catalog', requireAdmin, (_req, res) => {
  try {
    const items = getCatalog().map(it => ({
      ...it,
      imageUrl: it.imageFile ? `/catalog-image/${it.imageFile}` : null,
    }));
    res.json({ ok: true, items });
  } catch (err) {
    logError('[admin] Falha ao carregar catálogo', err.message);
    res.status(500).json({ error: 'Falha ao carregar catálogo' });
  }
});

// PUT /admin/catalog/:id — atualiza descrição, link, capacidade ou faz upload da foto da suíte
app.put('/admin/catalog/:id', requireAdmin, (req, res) => {
  try {
    const updated = updateCatalogItem(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Suíte não encontrada no catálogo' });
    res.json({
      ok: true,
      item: { ...updated, imageUrl: updated.imageFile ? `/catalog-image/${updated.imageFile}?t=${Date.now()}` : null },
    });
  } catch (err) {
    logError('[admin] Falha ao atualizar catálogo', err.message);
    res.status(500).json({ error: 'Falha ao atualizar catálogo' });
  }
});

const CHAT_MEDIA_DIR = path.join(__dirname, '..', 'data', 'chat-media');

function saveChatMediaFile(base64, mimetype, origName) {
  const cleanB64 = String(base64 || '').replace(/^data:[^,]+,/, '').trim();
  if (!cleanB64) return null;
  const mime = String(mimetype || '').toLowerCase();
  let ext = path.extname(String(origName || '')).replace(/[^a-z0-9.]/gi, '').toLowerCase();
  if (!ext || ext.length > 6) {
    if (mime.includes('png')) ext = '.png';
    else if (mime.includes('webp')) ext = '.webp';
    else if (mime.includes('jpeg') || mime.includes('jpg')) ext = '.jpg';
    else if (mime.includes('pdf')) ext = '.pdf';
    else if (mime.includes('ogg')) ext = '.ogg';
    else if (mime.includes('mpeg') || mime.includes('mp3')) ext = '.mp3';
    else if (mime.includes('mp4') || mime.includes('m4a')) ext = '.m4a';
    else if (mime.includes('webm')) ext = '.webm';
    else ext = '.bin';
  }
  const safeName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  fs.mkdirSync(CHAT_MEDIA_DIR, { recursive: true });
  fs.writeFileSync(path.join(CHAT_MEDIA_DIR, safeName), Buffer.from(cleanB64, 'base64'));
  return safeName;
}

// POST /admin/conversations/:phone/media — envia imagem ou documento anexado pelo painel
app.post('/admin/conversations/:phone/media', requireAdmin, async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'phone inválido' });
  const { base64, mimetype, fileName, caption } = req.body || {};
  if (!base64) return res.status(400).json({ error: 'Arquivo base64 é obrigatório' });
  try {
    const result = await sendMediaBase64(phone, { base64, mimetype, fileName, caption });
    if (!result.success) return res.status(502).json({ error: result.error || 'Falha ao enviar mídia via WhatsApp' });
    const savedFile = saveChatMediaFile(base64, mimetype, fileName);
    const isImg = String(mimetype || '').startsWith('image/');
    let marker;
    if (savedFile && isImg) marker = `[IMG:/chat-media/${savedFile}]`;
    else if (savedFile) marker = `[DOC:/chat-media/${savedFile}|${fileName || savedFile}]`;
    else marker = isImg ? `[Imagem enviada: ${fileName || 'imagem'}]` : `[Documento enviado: ${fileName || 'arquivo'}]`;
    const histContent = caption ? `${marker}\n${caption}` : marker;
    appendMessage(phone, 'assistant', histContent);
    triggerHandoff(phone, 'admin_media_reply');
    logInfo('[admin] Mídia enviada pelo painel', { phone, fileName, mimetype, savedFile });
    res.json({ ok: true, mediaUrl: savedFile ? `/chat-media/${savedFile}` : null });
  } catch (err) {
    logError('[admin] Erro ao enviar mídia', err.message);
    res.status(500).json({ error: 'Erro ao enviar mídia' });
  }
});

// POST /admin/conversations/:phone/audio — envia áudio gravado (PTT) ou arquivo de áudio pelo painel
app.post('/admin/conversations/:phone/audio', requireAdmin, async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'phone inválido' });
  const { base64, mimetype, durationSec } = req.body || {};
  if (!base64) return res.status(400).json({ error: 'Áudio base64 é obrigatório' });
  try {
    const result = await sendWhatsAppAudio(phone, base64);
    if (!result.success) return res.status(502).json({ error: result.error || 'Falha ao enviar áudio via WhatsApp' });
    const savedFile = saveChatMediaFile(base64, mimetype || 'audio/ogg', 'audio.ogg');
    const dur = durationSec ? ` (${Math.round(Number(durationSec))}s)` : '';
    const histContent = savedFile ? `[AUDIO:/chat-media/${savedFile}]${dur ? `\n🎤 Áudio enviado${dur}` : ''}` : `[🎤 Áudio enviado pela equipe${dur}]`;
    appendMessage(phone, 'assistant', histContent);
    triggerHandoff(phone, 'admin_audio_reply');
    broadcastAdminEvent('conversation_update', { phone, source: 'admin_audio' });
    logInfo('[admin] Áudio enviado pelo painel', { phone, durationSec, savedFile });
    res.json({ ok: true, mediaUrl: savedFile ? `/chat-media/${savedFile}` : null });
  } catch (err) {
    logError('[admin] Erro ao enviar áudio', err.message);
    res.status(500).json({ error: 'Erro ao enviar áudio' });
  }
});

// POST /admin/conversations/:phone/catalog — envia uma suíte do catálogo (foto + link ou texto + link)
app.post('/admin/conversations/:phone/catalog', requireAdmin, async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'phone inválido' });
  const { roomId } = req.body || {};
  const item = getCatalog().find(i => i.id === roomId || i.name.toLowerCase() === String(roomId || '').toLowerCase());
  if (!item) return res.status(404).json({ error: 'Suíte não encontrada no catálogo' });
  const caption = `🏡 *Suíte ${item.name}* (até ${item.capacity} pessoas)\n${item.description}\n\n🔗 Ver fotos e detalhes no catálogo: ${item.link}`;
  try {
    const imgPath = item.imageFile ? getCatalogImagePath(item.imageFile) : null;
    let result;
    if (imgPath) {
      const b64 = fs.readFileSync(imgPath).toString('base64');
      const ext = path.extname(imgPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
      result = await sendMediaBase64(phone, { base64: b64, mimetype: mime, mediatype: 'image', fileName: item.imageFile, caption });
    } else {
      result = await sendText(phone, caption);
    }
    if (!result.success) return res.status(502).json({ error: result.error || 'Falha ao enviar suíte do catálogo' });
    const histContent = imgPath ? `[IMG:/catalog-image/${item.imageFile}]\n${caption}` : caption;
    appendMessage(phone, 'assistant', histContent);
    logInfo('[admin] Suíte do catálogo enviada pelo painel', { phone, room: item.name, withPhoto: !!imgPath });
    res.json({ ok: true, withPhoto: !!imgPath });
  } catch (err) {
    logError('[admin] Erro ao enviar catálogo', err.message);
    res.status(500).json({ error: 'Erro ao enviar catálogo' });
  }
});

// Serve fotos salvas do catálogo de suítes e mídias enviadas no chat
app.get('/catalog-image/:file', (req, res) => {
  const imgPath = getCatalogImagePath(req.params.file);
  if (!imgPath) return res.status(404).end();
  res.sendFile(imgPath);
});

// Proxy + cache em disco (24h) da foto de perfil do WhatsApp via Evolution API
const AVATARS_DIR = path.join(__dirname, '..', 'data', 'avatars');
const AVATAR_TTL_MS = 24 * 60 * 60 * 1000;
const AVATAR_MISS_TTL_MS = 60 * 60 * 1000;
const avatarMissCache = new Map();
const avatarInFlight = new Map();

const avatarRateMap = new Map();
function allowAvatarRequest(ip) {
  const now = Date.now();
  const rec = avatarRateMap.get(ip);
  if (!rec || now >= rec.resetAt) {
    avatarRateMap.set(ip, { count: 1, resetAt: now + 60000 });
    return true;
  }
  if (rec.count >= 120) return false;
  rec.count += 1;
  return true;
}

app.get('/avatar/:phone', requireAdmin, async (req, res) => {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (!allowAvatarRequest(ip)) return res.status(429).end();
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) return res.status(400).end();

  const filePath = path.join(AVATARS_DIR, `${phone}.jpg`);
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (Date.now() - stat.mtimeMs < AVATAR_TTL_MS && stat.size > 100) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
        return res.sendFile(filePath);
      }
    }
  } catch {}

  const missUntil = avatarMissCache.get(phone);
  if (missUntil && Date.now() < missUntil) {
    return res.status(404).end();
  }

  let promise = avatarInFlight.get(phone);
  if (!promise) {
    promise = (async () => {
      const picUrl = await fetchProfilePictureUrl(phone);
      if (!picUrl) {
        avatarMissCache.set(phone, Date.now() + AVATAR_MISS_TTL_MS);
        return false;
      }
      const resp = await fetch(picUrl);
      if (!resp.ok) {
        avatarMissCache.set(phone, Date.now() + AVATAR_MISS_TTL_MS);
        return false;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 100) {
        avatarMissCache.set(phone, Date.now() + AVATAR_MISS_TTL_MS);
        return false;
      }
      fs.mkdirSync(AVATARS_DIR, { recursive: true });
      fs.writeFileSync(filePath, buf);
      avatarMissCache.delete(phone);
      return true;
    })().catch(() => {
      avatarMissCache.set(phone, Date.now() + AVATAR_MISS_TTL_MS);
      return false;
    }).finally(() => {
      avatarInFlight.delete(phone);
    });
    avatarInFlight.set(phone, promise);
  }

  const ok = await promise;
  if (!ok || !fs.existsSync(filePath)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.sendFile(filePath);
});

app.get('/chat-media/:file', requireAdmin, (req, res) => {
  const name = String(req.params.file || '');
  if (!/^[a-z0-9._-]+$/i.test(name)) return res.status(400).end();
  const full = path.join(CHAT_MEDIA_DIR, name);
  if (!fs.existsSync(full)) return res.status(404).end();
  res.sendFile(full);
});

// ── Calendário HospedInn (Mapa de Reservas + Pré-reservas & Remanejamento) ──
function defaultCalendarWindow() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - 2));
  const end = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 19));
  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10),
  };
}

function fallbackCatalogRooms() {
  return getCatalog().map((c, idx) => ({
    id: `cat_${c.id}`,
    placeTypeId: `cat_${c.id}`,
    title: `Suite ${String(idx + 1).padStart(2, '0')} - ${c.name}`,
    typeTitle: c.name,
    code: idx + 1,
    sortable: String(idx + 1).padStart(3, '0'),
    capacity: c.capacity,
    status: true,
    note: '',
    catalogId: c.id,
    imageUrl: c.imageFile ? `/catalog-image/${c.imageFile}` : null,
  }));
}

// GET /admin/calendar — sincroniza mapa de reservas do Hospedin (modo consulta / somente leitura)
app.get('/admin/calendar', requireAdmin, async (req, res) => {
  try {
    const def = defaultCalendarWindow();
    const startDate = calendarStore.isValidIsoDate(req.query.start) ? String(req.query.start) : def.startDate;
    const endDate = calendarStore.isValidIsoDate(req.query.end) && String(req.query.end) > startDate
      ? String(req.query.end)
      : def.endDate;
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const includeCanceled = req.query.includeCanceled === '1' || req.query.includeCanceled === 'true';

    const pms = await getCalendarData({ startDate, endDate, includeCanceled, forceRefresh });

    const rooms = (pms.ok && pms.rooms.length > 0) ? pms.rooms : fallbackCatalogRooms();
    res.json({
      ok: true,
      readOnly: true,
      hospedinConnected: Boolean(pms.ok),
      warning: pms.ok ? null : (pms.error || 'Hospedin indisponível — exibindo suítes do catálogo.'),
      scope: pms.scope || 'read',
      canWriteHospedin: false,
      startDate,
      endDate,
      syncedAt: pms.syncedAt || new Date().toISOString(),
      fromCache: Boolean(pms.fromCache),
      rooms,
      bookings: pms.bookings || [],
      availabilities: pms.availabilities || {},
    });
  } catch (err) {
    logError('[admin] Falha ao carregar calendário Hospedin', err.message);
    res.status(500).json({ error: 'Falha ao carregar calendário' });
  }
});

// POST /admin/calendar/quote — calcula cotação rápida para um período selecionado no calendário
app.post('/admin/calendar/quote', requireAdmin, (req, res) => {
  try {
    const { checkIn, checkOut, adults = 2, childrenAges = [], capacity } = req.body || {};
    const ages = Array.isArray(childrenAges)
      ? childrenAges.map((a) => parseInt(a, 10)).filter((n) => Number.isFinite(n) && n >= 0 && n <= 17)
      : [];
    const result = calculateQuote(
      String(checkIn || ''),
      String(checkOut || ''),
      Math.max(1, parseInt(adults, 10) || 2),
      ages,
      capacity ? { capacity: parseInt(capacity, 10) } : {}
    );
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /admin/calendar/recommend — consulta Hospedin ao vivo, recomenda a melhor suíte e monta mensagem de cotação pronta
app.post('/admin/calendar/recommend', requireAdmin, async (req, res) => {
  try {
    const { checkIn, checkOut, adults = 2, childrenAges = [], guestName = '' } = req.body || {};
    if (!calendarStore.isValidIsoDate(checkIn) || !calendarStore.isValidIsoDate(checkOut) || checkOut <= checkIn) {
      return res.status(400).json({ ok: false, error: 'Datas inválidas: informe check-in e check-out válidos.' });
    }
    const numAdults = Math.max(1, Math.min(12, parseInt(adults, 10) || 2));
    const ages = Array.isArray(childrenAges)
      ? childrenAges.map((a) => parseInt(a, 10)).filter((n) => Number.isFinite(n) && n >= 0 && n <= 17)
      : [];
    const totalGuests = numAdults + ages.length;

    const avail = await checkAvailability(checkIn, checkOut, totalGuests);
    if (avail.available === null) {
      return res.status(502).json({ ok: false, error: avail.error || 'Não foi possível consultar o Hospedin agora.' });
    }

    const availableRoomNames = avail.availableRooms || [];
    const catalog = getCatalog();
    const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const enrichRoom = (r, isOversized) => {
      const cat = catalog.find((c) => norm(c.name) === norm(r.name));
      const diff = r.capacity - totalGuests;
      let fitReason = '';
      if (isOversized) fitReason = `Suíte maior (até ${r.capacity} pessoas)`;
      else if (diff === 0) fitReason = `Encaixe exato para ${totalGuests} ${totalGuests === 1 ? 'pessoa' : 'pessoas'}`;
      else if (diff === 1) fitReason = `Conforto ideal para ${totalGuests} ${totalGuests === 1 ? 'pessoa' : 'pessoas'}`;
      else fitReason = `Espaçosa para ${totalGuests} ${totalGuests === 1 ? 'pessoa' : 'pessoas'} (até ${r.capacity})`;

      const q = calculateQuote(checkIn, checkOut, numAdults, ages, { capacity: r.capacity });
      const baseQuoteText = q.ok
        ? formatQuote(q, { roomName: r.name, roomCapacity: r.capacity, checkIn, checkOut, adults: numAdults, childrenAges: ages })
        : '';

      return {
        name: r.name,
        capacity: r.capacity,
        link: (cat && cat.link) || r.link,
        description: (cat && cat.description) || `Suíte ${r.name} (até ${r.capacity} pessoas)`,
        imageUrl: cat && cat.imageFile ? `/catalog-image/${cat.imageFile}` : null,
        fitReason,
        isOversized: Boolean(isOversized),
        quote: q,
        baseQuoteText,
      };
    };

    const idealRaw = avail.available ? recommendRooms(totalGuests, availableRoomNames, { allowOversized: false }) : [];
    const allFittingRaw = avail.available ? recommendRooms(totalGuests, availableRoomNames, { allowOversized: true }) : [];
    const idealNames = new Set(idealRaw.map((r) => norm(r.name)));
    const oversizedRaw = allFittingRaw.filter((r) => !idealNames.has(norm(r.name)));

    const recommended = idealRaw.map((r) => enrichRoom(r, false));
    const oversized = oversizedRaw.map((r) => enrichRoom(r, true));
    const bestSuite = recommended[0] || oversized[0] || null;

    const baseQuote = calculateQuote(checkIn, checkOut, numAdults, ages);
    const nights = Math.max(1, Math.round((new Date(`${checkOut}T00:00:00Z`) - new Date(`${checkIn}T00:00:00Z`)) / 86400000));

    res.json({
      ok: true,
      checkIn,
      checkOut,
      checkInBR: formatDateBR(checkIn),
      checkOutBR: formatDateBR(checkOut),
      nights,
      adults: numAdults,
      childrenAges: ages,
      totalGuests,
      guestName: String(guestName || '').trim().slice(0, 80),
      available: Boolean(bestSuite),
      availableCount: recommended.length + oversized.length,
      bestSuite,
      recommended,
      oversized,
      quote: baseQuote,
      totalFormatted: baseQuote.ok ? formatBRL(baseQuote.total) : null,
    });
  } catch (err) {
    logError('[admin] Falha no recomendador de cotação', err.message);
    res.status(500).json({ ok: false, error: 'Erro ao calcular recomendação e cotação.' });
  }
});

// Rotas de registro/movimentação bloqueadas intencionalmente (mapa em modo consulta)
const CALENDAR_LOCKED_MSG = 'Registro e movimentação pelo mapa de reservas estão bloqueados (modo consulta).';
app.all('/admin/calendar/holds', requireAdmin, (_req, res) => res.status(403).json({ ok: false, error: CALENDAR_LOCKED_MSG }));
app.all('/admin/calendar/holds/:id', requireAdmin, (_req, res) => res.status(403).json({ ok: false, error: CALENDAR_LOCKED_MSG }));
app.all('/admin/calendar/moves', requireAdmin, (_req, res) => res.status(403).json({ ok: false, error: CALENDAR_LOCKED_MSG }));
app.all('/admin/calendar/moves/:bookingId', requireAdmin, (_req, res) => res.status(403).json({ ok: false, error: CALENDAR_LOCKED_MSG }));

// ── Tarifário & Valores (Base Única do Projeto + Base de Conhecimento da IA) ──
app.get('/admin/pricing', requireAdmin, (_req, res) => {
  try {
    const config = getPricingConfig();
    res.json({ ok: true, config, knowledgePreview: buildPricingKnowledgeBlock() });
  } catch (err) {
    logError('[admin] Falha ao ler tarifário', err.message);
    res.status(500).json({ error: 'Falha ao carregar tarifário' });
  }
});

app.put('/admin/pricing', requireAdmin, (req, res) => {
  try {
    const config = savePricingConfig(req.body || {});
    logInfo('[admin] Tarifário e regras atualizados via painel', { seasons: config.seasons.length, extraRates: config.extraRates });
    res.json({ ok: true, config, knowledgePreview: buildPricingKnowledgeBlock() });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Dados inválidos no tarifário' });
  }
});

app.post('/admin/pix/build', requireAdmin, (req, res) => {
  try {
    const cfg = getPricingConfig();
    const pix = (cfg && cfg.pix) || {};
    if (!pix.key || !pix.key.trim()) {
      return res.status(400).json({ error: 'Configure sua chave Pix em Tarifário & Valores primeiro.' });
    }
    const { amount, txid, city } = req.body || {};
    const numAmount = amount != null && amount !== '' ? Number(amount) : null;
    if (numAmount != null && (!Number.isFinite(numAmount) || numAmount < 0)) {
      return res.status(400).json({ error: 'Valor do Pix inválido.' });
    }
    const brCode = buildPixBrCode({
      key: pix.key,
      keyType: pix.keyType || 'random',
      holder: pix.holder || 'Casarao do Luar',
      city: city || 'Cabo Frio',
      amount: numAmount && numAmount > 0 ? numAmount : null,
      txid: txid || 'CASARAO',
    });
    res.json({
      ok: true,
      brCode,
      amount: numAmount && numAmount > 0 ? Number(numAmount.toFixed(2)) : null,
      key: pix.key,
      normalizedKey: normalizePixKey(pix.key, pix.keyType || 'random'),
      keyType: pix.keyType || 'random',
      holder: pix.holder || 'Casarão do Luar',
      bank: pix.bank || '',
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Falha ao gerar código Pix.' });
  }
});

app.get('/pricing.js', (_req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, '..', 'public', 'pricing.js'));
});

// ── Recursos & Respostas Pré-definidas (Pastas, Mensagens e Áudios) ──
app.get('/admin/resources', requireAdmin, (_req, res) => {
  try {
    res.json({ ok: true, ...resourcesStore.getAll() });
  } catch (err) {
    res.status(500).json({ error: 'Falha ao carregar recursos' });
  }
});

app.post('/admin/resources/folders', requireAdmin, (req, res) => {
  try {
    const folder = resourcesStore.createFolder(req.body || {});
    res.status(201).json({ ok: true, folder });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/admin/resources/folders/:id', requireAdmin, (req, res) => {
  try {
    const folder = resourcesStore.updateFolder(req.params.id, req.body || {});
    if (!folder) return res.status(404).json({ error: 'Pasta não encontrada' });
    res.json({ ok: true, folder });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/admin/resources/folders/:id', requireAdmin, (req, res) => {
  try {
    const ok = resourcesStore.deleteFolder(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Pasta não encontrada' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/resources/items', requireAdmin, (req, res) => {
  try {
    const item = resourcesStore.createItem(req.body || {});
    res.status(201).json({ ok: true, item });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/admin/resources/items/:id', requireAdmin, (req, res) => {
  try {
    const item = resourcesStore.updateItem(req.params.id, req.body || {});
    if (!item) return res.status(404).json({ error: 'Recurso não encontrado' });
    res.json({ ok: true, item });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/admin/resources/items/:id', requireAdmin, (req, res) => {
  try {
    const ok = resourcesStore.deleteItem(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Recurso não encontrado' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Envia recurso pré-definido (texto ou áudio) diretamente para um hóspede no WhatsApp
app.post('/admin/conversations/:phone/resource', requireAdmin, async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'phone inválido' });
  const { resourceId } = req.body || {};
  const item = resourcesStore.getItemById(resourceId);
  if (!item) return res.status(404).json({ error: 'Recurso não encontrado' });

  try {
    if (item.kind === 'audio') {
      const audioPath = resourcesStore.getAudioFilePath(item.audioFile);
      if (!audioPath) return res.status(404).json({ error: 'Arquivo de áudio não encontrado' });
      const b64 = fs.readFileSync(audioPath).toString('base64');
      const result = await sendWhatsAppAudio(phone, b64);
      if (!result.success) return res.status(502).json({ error: result.error || 'Falha ao enviar áudio' });
      const hist = `[AUDIO:/resource-audio/${item.audioFile}]\n🎤 ${item.title}`;
      appendMessage(phone, 'assistant', hist);
      triggerHandoff(phone, 'admin_resource_audio');
      return res.json({ ok: true, kind: 'audio' });
    }
    const result = await sendText(phone, item.content);
    if (!result.success) return res.status(502).json({ error: result.error || 'Falha ao enviar mensagem' });
    appendMessage(phone, 'assistant', item.content);
    triggerHandoff(phone, 'admin_resource_text');
    return res.json({ ok: true, kind: 'text' });
  } catch (err) {
    logError('[admin] Falha ao enviar recurso', err.message);
    return res.status(500).json({ error: 'Falha ao enviar recurso' });
  }
});

app.get('/resource-audio/:file', requireAdmin, (req, res) => {
  const full = resourcesStore.getAudioFilePath(req.params.file);
  if (!full) return res.status(404).end();
  res.sendFile(full);
});

// ── Relatório Mensal de Receita, Conversão & Previsão de Ocupação ──
app.get('/admin/reports/monthly', requireAdmin, async (req, res) => {
  try {
    const month = typeof req.query.month === 'string' ? req.query.month.trim() : null;
    const handoffPhones = new Set(listHandoffs().map((h) => String(h.phone).replace(/\D/g, '')));
    const report = getMonthlyReport(handoffPhones, month);

    // Previsão de ocupação dos próximos 30 dias via Hospedin (cacheada)
    let occupancy = { available: false, ratePct: 0, occupiedRoomNights: 0, totalRoomNights: 0, activeBookings: 0, days: 30 };
    try {
      const now = new Date();
      const startDate = now.toISOString().slice(0, 10);
      const endObj = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 30));
      const endDate = endObj.toISOString().slice(0, 10);
      const pms = await getCalendarData({ startDate, endDate, includeCanceled: false, forceRefresh: false });
      if (pms && pms.ok && Array.isArray(pms.rooms) && pms.rooms.length > 0) {
        const totalRoomNights = pms.rooms.length * 30;
        let occupiedRoomNights = 0;
        const bookings = Array.isArray(pms.bookings) ? pms.bookings : [];
        const startMs = new Date(`${startDate}T00:00:00Z`).getTime();
        const endMs = new Date(`${endDate}T00:00:00Z`).getTime();
        for (const b of bookings) {
          const bStart = Math.max(startMs, new Date(`${String(b.checkIn || '').slice(0, 10)}T00:00:00Z`).getTime());
          const bEnd = Math.min(endMs, new Date(`${String(b.checkOut || '').slice(0, 10)}T00:00:00Z`).getTime());
          if (Number.isFinite(bStart) && Number.isFinite(bEnd) && bEnd > bStart) {
            occupiedRoomNights += Math.round((bEnd - bStart) / 86400000);
          }
        }
        occupancy = {
          available: true,
          days: 30,
          roomsCount: pms.rooms.length,
          activeBookings: bookings.length,
          occupiedRoomNights,
          totalRoomNights,
          ratePct: totalRoomNights > 0 ? Math.min(100, Math.round((occupiedRoomNights / totalRoomNights) * 1000) / 10) : 0,
        };
      }
    } catch { /* Hospedin opcional no relatório */ }

    res.json({ ok: true, ...report, occupancy });
  } catch (err) {
    logError('[admin] Falha ao gerar relatório mensal', err.message);
    res.status(500).json({ error: 'Falha ao gerar relatório mensal' });
  }
});

// ── Follow-up de Orçamentos Esquecidos ──
app.get('/admin/followups/pending', requireAdmin, (req, res) => {
  try {
    const minHours = Math.max(0.5, Math.min(168, parseFloat(req.query.minHours) || 4));
    const handoffPhones = new Set(listHandoffs().map((h) => String(h.phone).replace(/\D/g, '')));
    const items = listPendingQuoteFollowups(handoffPhones, minHours);
    res.json({ ok: true, minHours, items });
  } catch (err) {
    logError('[admin] Falha ao listar follow-ups pendentes', err.message);
    res.status(500).json({ error: 'Falha ao listar follow-ups pendentes' });
  }
});

app.post('/admin/followups/:phone/send', requireAdmin, async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'phone inválido' });
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Mensagem de follow-up obrigatória' });
  try {
    const sent = await sendText(phone, text);
    if (!sent || sent.success !== true) {
      return res.status(502).json({ error: sent?.error || 'Falha ao enviar follow-up pelo WhatsApp' });
    }
    appendMessage(phone, 'assistant', text);
    const curState = getState(phone) || {};
    const prevAttempts = Number(curState.followupAttempts != null ? curState.followupAttempts : (req.body?.attempts || 0));
    const nextAttempt = prevAttempts + 1;
    markFollowupSent(phone, nextAttempt);
    recordReactivationEvent(phone, {
      eventType: 'attempt_sent',
      attemptNumber: nextAttempt,
      fromStage: curState.kanbanStage || 'cotacao',
      toStage: curState.kanbanStage || 'cotacao',
      message: text,
      source: 'manual_followup',
    });
    broadcastAdminEvent('conversation_update', { phone, source: 'followup' });
    res.json({ ok: true, phone, attempts: nextAttempt });
  } catch (err) {
    logError('[admin] Falha ao enviar follow-up', err.message);
    res.status(500).json({ error: 'Falha ao enviar follow-up' });
  }
});

// Conexão WhatsApp (Evolution API) — status, QR Code, restart e logout direto pelo painel admin
app.get('/admin/whatsapp/status', requireAdmin, async (_req, res) => {
  try {
    const info = await getConnectionStatus();
    res.json(info);
  } catch (err) {
    logError('[admin] Falha ao consultar status WhatsApp', err.message);
    res.status(500).json({ ok: false, error: 'Falha ao consultar status do WhatsApp' });
  }
});

app.post('/admin/whatsapp/connect', requireAdmin, async (_req, res) => {
  try {
    const result = await connectInstance();
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    logError('[admin] Falha ao gerar QR Code WhatsApp', err.message);
    res.status(500).json({ ok: false, error: 'Falha ao gerar QR Code' });
  }
});

app.post('/admin/whatsapp/restart', requireAdmin, async (_req, res) => {
  try {
    const result = await restartInstance();
    logInfo('[admin] Instância WhatsApp reiniciada via painel', { instance: result.instance, state: result.state });
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    logError('[admin] Falha ao reiniciar instância WhatsApp', err.message);
    res.status(500).json({ ok: false, error: 'Falha ao reiniciar conexão' });
  }
});

app.post('/admin/whatsapp/logout', requireAdmin, async (_req, res) => {
  try {
    const out = await logoutInstance();
    if (!out.ok) {
      return res.status(502).json(out);
    }
    logInfo('[admin] Logout da instância WhatsApp realizado via painel', { instance: out.instance });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const qr = await connectInstance();
    res.json({ ok: true, loggedOut: true, ...qr });
  } catch (err) {
    logError('[admin] Falha ao desconectar WhatsApp', err.message);
    res.status(500).json({ ok: false, error: 'Falha ao desconectar WhatsApp' });
  }
});

// PWA manifest & service worker
app.get('/manifest.json', (_req, res) => {
  res.type('application/manifest+json').sendFile(path.join(__dirname, '..', 'public', 'manifest.json'));
});
app.get('/sw.js', (_req, res) => {
  res.type('application/javascript').setHeader('Cache-Control', 'no-cache').sendFile(path.join(__dirname, '..', 'public', 'sw.js'));
});

app.get('/resources.js', (_req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, '..', 'public', 'resources.js'));
});
app.get('/tags.js', (_req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, '..', 'public', 'tags.js'));
});
app.get('/datepicker.js', (_req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, '..', 'public', 'datepicker.js'));
});
app.get('/whatsapp-qr.js', (_req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, '..', 'public', 'whatsapp-qr.js'));
});

// Admin panel (public page; endpoints still require token)
app.get('/admin.css', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin.css'));
});

app.get('/calendar.js', (_req, res) => {
  res.type('application/javascript').sendFile(path.join(__dirname, '..', 'public', 'calendar.js'));
});

app.get('/logo-casarao.png', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'logo-casarao.png'));
});

app.get('/logo-casarao-white.png', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'logo-casarao-white.png'));
});

app.get('/logo-casarao-black.png', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'logo-casarao-black.png'));
});

app.get('/favicon.svg', (_req, res) => {
  res.type('image/svg+xml').sendFile(path.join(__dirname, '..', 'public', 'favicon.svg'));
});

app.get('/apple-touch-icon.png', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'apple-touch-icon.png'));
});

// Navegador pede /favicon.ico por padrão mesmo com <link rel="icon">: evita 404 no log
app.get('/favicon.ico', (_req, res) => res.redirect(301, '/favicon.svg'));

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
});

// Global error handlers to prevent silent crashes
process.on('uncaughtException', (err) => {
  logError('[server] UNCAUGHT EXCEPTION - server kept alive', err?.stack || err);
  console.error('[FATAL] uncaughtException:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  logError('[server] UNHANDLED REJECTION - server kept alive', reason?.stack || reason);
  console.error('[FATAL] unhandledRejection:', reason);
});

const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = HOST === '0.0.0.0' ? 'localhost' : HOST;

// Garante que o prompt em vigor tenha ao menos uma versão no histórico.
try {
  const { created, version } = promptHistory.snapshotCurrent({ source: 'boot', note: 'Prompt em vigor no start do servidor' });
  if (created) logInfo(`[prompt-history] Versão inicial registrada: ${version.id}`);
} catch (err) {
  logWarn(`[prompt-history] Falha ao registrar prompt inicial: ${err.message}`);
}

// Inicia rotinas automáticas em segundo plano (backup diário SQLite + follow-up de recuperação)
startBackupScheduler();
startFollowupScheduler();

app.listen(PORT, HOST, () => {
  logInfo(`[server] IA SDR Pousada running on port ${PORT}`);
  console.log(`[server] IA SDR Pousada running on port ${PORT}`);
  console.log(`[server] Health check: http://${DISPLAY_HOST}:${PORT}/health`);
  console.log(`[server] Admin panel: http://${DISPLAY_HOST}:${PORT}/admin`);
});