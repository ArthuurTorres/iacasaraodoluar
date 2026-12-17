const axios = require('axios');
const fs = require('fs');
const path = require('path');

const LOGS_DIR = path.join(__dirname, '..', '..', 'logs');
const LOG_FILE = path.join(LOGS_DIR, 'evolution.log');

// Rastreia mensagens enviadas pelo próprio bot (ID e texto recente) por 2 minutos
// para distinguir envios da IA de respostas manuais feitas pelo celular/WhatsApp Web (fromMe=true).
const BOT_SENT_TTL_MS = 120 * 1000;
const botSentIds = new Map();
const botSentTexts = new Map();

function pruneBotSent() {
  const cutoff = Date.now() - BOT_SENT_TTL_MS;
  for (const [id, ts] of botSentIds.entries()) {
    if (ts < cutoff) botSentIds.delete(id);
  }
  for (const [phone, entries] of botSentTexts.entries()) {
    const fresh = entries.filter(e => e.ts >= cutoff);
    if (fresh.length) botSentTexts.set(phone, fresh);
    else botSentTexts.delete(phone);
  }
}

function normalizePhoneKey(phoneNumber) {
  return String(phoneNumber || '').replace(/[^0-9]/g, '');
}

function recordBotSent(phoneNumber, messageId, text) {
  pruneBotSent();
  const now = Date.now();
  if (messageId) botSentIds.set(String(messageId), now);
  const phoneKey = normalizePhoneKey(phoneNumber);
  if (phoneKey) {
    const list = botSentTexts.get(phoneKey) || [];
    list.push({ text: String(text || '').trim().slice(0, 200), ts: now });
    botSentTexts.set(phoneKey, list.slice(-15));
  }
}

function isBotSentMessage(phoneNumber, messageId, text) {
  pruneBotSent();
  if (messageId && botSentIds.has(String(messageId))) return true;
  const phoneKey = normalizePhoneKey(phoneNumber);
  const normText = String(text || '').trim().slice(0, 200);
  if (!phoneKey || !normText) return false;
  const list = botSentTexts.get(phoneKey) || [];
  return list.some(e => e.text === normText);
}

function ensureLogsDir() {
  if (!fs.existsSync(LOGS_DIR)) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
  }
}

function logError(message, payload) {
  ensureLogsDir();
  const timestamp = new Date().toISOString();
  const sanitized = payload ? JSON.stringify(payload).replace(/(\d{2})\d+(\d{4})/g, '$1*****$2') : '';
  const line = `[${timestamp}] ERROR: ${message} ${sanitized}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line, 'utf-8');
  } catch {
    console.error('Failed to write evolution log:', line);
  }
}

function getBaseUrl() {
  const url = process.env.EVOLUTION_API_URL || 'http://localhost:8080';
  const instance = process.env.EVOLUTION_INSTANCE_NAME || 'pousada-instance';
  // Evolution API v2.3.7 endpoint format: /message/sendText/{instance}
  return `${url}/message`;
}

function getInstanceName() {
  return process.env.EVOLUTION_INSTANCE_NAME || 'pousada-instance';
}

function getHeaders() {
  return {
    'apikey': process.env.EVOLUTION_API_KEY || '',
    'Content-Type': 'application/json',
  };
}

function getTimeout() {
  return parseInt(process.env.EVOLUTION_TIMEOUT_MS || '10000', 10);
}

async function sendText(phoneNumber, text, options = {}) {
  console.log(`[evolution] sendText called`, JSON.stringify({ phoneNumber, text: text.substring(0, 100), hasQuote: !!options.quotedMessageId }));
  try {
    const payload = {
      number: phoneNumber,
      text: text,
    };
    if (options && options.quotedMessageId) {
      payload.quoted = {
        key: {
          id: String(options.quotedMessageId),
          remoteJid: `${String(phoneNumber).replace(/\D/g, '')}@s.whatsapp.net`,
          fromMe: Boolean(options.quotedFromMe),
        },
      };
    }
    const response = await axios.post(
      `${getBaseUrl()}/sendText/${getInstanceName()}`,
      payload,
      {
        headers: getHeaders(),
        timeout: getTimeout(),
      }
    );
    const msgId = response.data?.key?.id || null;
    recordBotSent(phoneNumber, msgId, text);
    console.log(`[evolution] sendText success`, JSON.stringify({ phoneNumber, status: response.status }));
    return { success: true, data: response.data };
  } catch (error) {
    const message = error.response
      ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
      : error.message;
    console.error(`[evolution] sendText failed`, JSON.stringify({ phoneNumber, error: message, response: error.response?.data }));
    logError(`sendText failed for ${phoneNumber}: ${message}`, { phoneNumber, text });
    return { success: false, error: message };
  }
}

async function deleteMessageForEveryone(phoneNumber, waMessageId, fromMe = true) {
  const cleanPhone = String(phoneNumber || '').replace(/\D/g, '');
  if (!cleanPhone || !waMessageId) {
    return { success: false, error: 'phoneNumber e waMessageId são obrigatórios.' };
  }
  const rawBase = (process.env.EVOLUTION_API_URL || 'http://localhost:8080').replace(/\/$/, '').replace(/\/message$/, '');
  const url = `${rawBase}/chat/deleteMessageForEveryone/${getInstanceName()}`;
  try {
    const response = await axios.delete(url, {
      headers: getHeaders(),
      timeout: getTimeout(),
      data: {
        id: String(waMessageId),
        remoteJid: `${cleanPhone}@s.whatsapp.net`,
        fromMe: Boolean(fromMe),
      },
    });
    return { success: true, data: response.data };
  } catch (error) {
    const message = error.response
      ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
      : error.message;
    logError(`deleteMessageForEveryone failed for ${cleanPhone}: ${message}`, { cleanPhone, waMessageId });
    return { success: false, error: message };
  }
}

async function sendMedia(phoneNumber, filePath, caption) {
  try {
    // Evolution API sendMedia expects a base64 or URL; for local files we read and encode
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.join(__dirname, '..', '..', filePath);

    if (!fs.existsSync(absolutePath)) {
      return { success: false, error: `File not found: ${absolutePath}` };
    }

    const fileBuffer = fs.readFileSync(absolutePath);
    const base64 = fileBuffer.toString('base64');
    const mimeType = filePath.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
    const fileName = path.basename(filePath);

    const response = await axios.post(
      `${getBaseUrl()}/sendMedia/${getInstanceName()}`,
      {
        number: phoneNumber,
        mediatype: 'document',
        mimetype: mimeType,
        caption: caption || '',
        file: base64,
        fileName: fileName,
      },
      {
        headers: getHeaders(),
        timeout: getTimeout(),
      }
    );
    return { success: true, data: response.data };
  } catch (error) {
    const message = error.response
      ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
      : error.message;
    logError(`sendMedia failed for ${phoneNumber}: ${message}`, { phoneNumber, filePath, caption });
    return { success: false, error: message };
  }
}

async function sendMediaBase64(phoneNumber, { base64, mimetype, mediatype, fileName, caption }) {
  try {
    const cleanBase64 = String(base64 || '').replace(/^data:[^,]+,/, '').trim();
    if (!cleanBase64) return { success: false, error: 'base64 vazio' };
    const safeMime = mimetype || 'application/octet-stream';
    const inferredType = mediatype || (safeMime.startsWith('image/') ? 'image' : (safeMime.startsWith('video/') ? 'video' : 'document'));
    const safeName = fileName || (inferredType === 'image' ? 'imagem.jpg' : 'documento.pdf');

    const response = await axios.post(
      `${getBaseUrl()}/sendMedia/${getInstanceName()}`,
      {
        number: phoneNumber,
        mediatype: inferredType,
        mimetype: safeMime,
        caption: caption || '',
        media: cleanBase64,
        fileName: safeName,
      },
      {
        headers: getHeaders(),
        timeout: Math.max(getTimeout(), 25000),
      }
    );
    const msgId = response.data?.key?.id || null;
    recordBotSent(phoneNumber, msgId, caption || `[${inferredType}] ${safeName}`);
    console.log(`[evolution] sendMediaBase64 success`, JSON.stringify({ phoneNumber, inferredType, safeName, status: response.status }));
    return { success: true, data: response.data };
  } catch (error) {
    const message = error.response
      ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
      : error.message;
    console.error(`[evolution] sendMediaBase64 failed`, JSON.stringify({ phoneNumber, error: message }));
    logError(`sendMediaBase64 failed for ${phoneNumber}: ${message}`, { phoneNumber, fileName });
    return { success: false, error: message };
  }
}

async function sendWhatsAppAudio(phoneNumber, base64Audio) {
  try {
    const cleanBase64 = String(base64Audio || '').replace(/^data:[^,]+,/, '').trim();
    if (!cleanBase64) return { success: false, error: 'audio base64 vazio' };

    const response = await axios.post(
      `${getBaseUrl()}/sendWhatsAppAudio/${getInstanceName()}`,
      {
        number: phoneNumber,
        audio: cleanBase64,
      },
      {
        headers: getHeaders(),
        timeout: Math.max(getTimeout(), 25000),
      }
    );
    const msgId = response.data?.key?.id || null;
    recordBotSent(phoneNumber, msgId, '[audio]');
    console.log(`[evolution] sendWhatsAppAudio success`, JSON.stringify({ phoneNumber, status: response.status }));
    return { success: true, data: response.data };
  } catch (error) {
    const message = error.response
      ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
      : error.message;
    console.error(`[evolution] sendWhatsAppAudio failed`, JSON.stringify({ phoneNumber, error: message }));
    logError(`sendWhatsAppAudio failed for ${phoneNumber}: ${message}`, { phoneNumber });
    return { success: false, error: message };
  }
}

async function sendTyping(phoneNumber) {
  try {
    const baseUrl = process.env.EVOLUTION_API_URL || 'http://localhost:8080';
    const instance = getInstanceName();
    const response = await axios.post(
      `${baseUrl}/chat/sendPresence/${instance}`,
      {
        number: phoneNumber,
        presence: 'composing',
        delay: 1500,
      },
      {
        headers: getHeaders(),
        timeout: getTimeout(),
      }
    );
    console.log(`[evolution] sendTyping success`, JSON.stringify({ phoneNumber }));
    return { success: true, data: response.data };
  } catch (error) {
    // Typing indicator é best-effort; não deve quebrar o fluxo se falhar
    const message = error.response
      ? `HTTP ${error.response.status}`
      : error.message;
    console.warn(`[evolution] sendTyping failed (non-blocking)`, JSON.stringify({ phoneNumber, error: message }));
    return { success: false, error: message };
  }
}

async function sendLocation(phoneNumber, latitude, longitude, name, address) {
  try {
    const response = await axios.post(
      `${getBaseUrl()}/sendLocation/${getInstanceName()}`,
      {
        number: phoneNumber,
        latitude: latitude,
        longitude: longitude,
        name: name || '',
        address: address || '',
      },
      {
        headers: getHeaders(),
        timeout: getTimeout(),
      }
    );
    const msgId = response.data?.key?.id || null;
    recordBotSent(phoneNumber, msgId, name || address || '[location]');
    console.log(`[evolution] sendLocation success`, JSON.stringify({ phoneNumber, name }));
    return { success: true, data: response.data };
  } catch (error) {
    const message = error.response
      ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
      : error.message;
    console.error(`[evolution] sendLocation failed`, JSON.stringify({ phoneNumber, error: message }));
    logError(`sendLocation failed for ${phoneNumber}: ${message}`, { phoneNumber, latitude, longitude, name });
    return { success: false, error: message };
  }
}

async function fetchProfilePictureUrl(phoneNumber) {
  const clean = normalizePhoneKey(phoneNumber);
  if (!clean) return null;
  const rootUrl = (process.env.EVOLUTION_API_URL || 'http://localhost:8080').replace(/\/+$/, '');
  const apiKey = process.env.EVOLUTION_API_KEY || '';
  if (!apiKey) return null;

  try {
    const response = await axios.post(
      `${rootUrl}/chat/fetchProfilePictureUrl/${getInstanceName()}`,
      { number: clean },
      {
        headers: getHeaders(),
        timeout: Math.min(8000, getTimeout()),
      }
    );
    const data = response.data || {};
    const url = data.profilePictureUrl || data.picture || data.wpiUrl || data.url || null;
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
  } catch {
    return null;
  }
}

function getRootUrl() {
  return (process.env.EVOLUTION_API_URL || 'http://localhost:8080').replace(/\/+$/, '');
}

async function getConnectionStatus() {
  const instance = getInstanceName();
  const rootUrl = getRootUrl();
  if (!process.env.EVOLUTION_API_KEY) {
    return { ok: false, instance, state: 'unconfigured', connected: false, error: 'EVOLUTION_API_KEY não configurada' };
  }
  try {
    const [stateRes, infoRes] = await Promise.all([
      axios.get(`${rootUrl}/instance/connectionState/${encodeURIComponent(instance)}`, {
        headers: getHeaders(),
        timeout: getTimeout(),
      }).catch((e) => ({ data: null, _err: e })),
      axios.get(`${rootUrl}/instance/fetchInstances?instanceName=${encodeURIComponent(instance)}`, {
        headers: getHeaders(),
        timeout: getTimeout(),
      }).catch(() => ({ data: null })),
    ]);

    const stateData = stateRes.data || {};
    const instObj = Array.isArray(infoRes.data) ? infoRes.data[0] : (infoRes.data || {});
    const state = String(
      stateData?.instance?.state ||
      stateData?.state ||
      instObj?.connectionStatus ||
      'unknown'
    ).toLowerCase();

    if (stateRes._err && state === 'unknown') {
      const status = stateRes._err.response?.status;
      return { ok: false, instance, state: 'error', connected: false, error: status ? `HTTP ${status}` : stateRes._err.message };
    }

    const ownerJid = instObj?.ownerJid || null;
    const ownerNumber = ownerJid ? String(ownerJid).split('@')[0].replace(/\D/g, '') : null;

    return {
      ok: true,
      instance,
      state,
      connected: state === 'open',
      ownerJid,
      ownerNumber,
      profileName: instObj?.profileName || null,
      updatedAt: instObj?.updatedAt || null,
    };
  } catch (error) {
    return {
      ok: false,
      instance,
      state: 'error',
      connected: false,
      error: error.response ? `HTTP ${error.response.status}` : error.message,
    };
  }
}

async function connectInstance() {
  const instance = getInstanceName();
  const rootUrl = getRootUrl();
  try {
    const res = await axios.get(`${rootUrl}/instance/connect/${encodeURIComponent(instance)}`, {
      headers: getHeaders(),
      timeout: Math.max(15000, getTimeout()),
    });
    const d = res.data || {};
    const state = String(d?.instance?.state || d?.state || (d.base64 || d.code ? 'connecting' : 'unknown')).toLowerCase();
    let qrBase64 = d.base64 || null;
    if (qrBase64 && typeof qrBase64 === 'string' && !qrBase64.startsWith('data:image/')) {
      qrBase64 = `data:image/png;base64,${qrBase64}`;
    }
    return {
      ok: true,
      instance,
      state,
      connected: state === 'open',
      qrBase64,
      code: d.code || null,
      pairingCode: d.pairingCode || null,
      count: d.count ?? null,
    };
  } catch (error) {
    const msg = error.response ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}` : error.message;
    logError(`connectInstance failed: ${msg}`);
    return { ok: false, instance, error: msg };
  }
}

async function restartInstance() {
  const instance = getInstanceName();
  const rootUrl = getRootUrl();
  try {
    const res = await axios.post(`${rootUrl}/instance/restart/${encodeURIComponent(instance)}`, {}, {
      headers: getHeaders(),
      timeout: Math.max(15000, getTimeout()),
    });
    const d = res.data || {};
    const state = String(d?.instance?.state || d?.state || 'connecting').toLowerCase();
    return { ok: true, instance, state, connected: state === 'open' };
  } catch (error) {
    const msg = error.response ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}` : error.message;
    logError(`restartInstance failed: ${msg}`);
    return { ok: false, instance, error: msg };
  }
}

async function logoutInstance() {
  const instance = getInstanceName();
  const rootUrl = getRootUrl();
  try {
    await axios.delete(`${rootUrl}/instance/logout/${encodeURIComponent(instance)}`, {
      headers: getHeaders(),
      timeout: Math.max(15000, getTimeout()),
    });
    return { ok: true, instance };
  } catch (error) {
    const status = error.response?.status;
    if (status === 400 || status === 404) {
      return { ok: true, instance, alreadyDisconnected: true };
    }
    const msg = error.response ? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}` : error.message;
    logError(`logoutInstance failed: ${msg}`);
    return { ok: false, instance, error: msg };
  }
}

module.exports = {
  sendText,
  deleteMessageForEveryone,
  sendMedia,
  sendMediaBase64,
  sendWhatsAppAudio,
  sendTyping,
  sendLocation,
  recordBotSent,
  isBotSentMessage,
  fetchProfilePictureUrl,
  getConnectionStatus,
  connectInstance,
  restartInstance,
  logoutInstance,
};