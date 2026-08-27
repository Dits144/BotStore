'use strict';
/**
 * adminAiService.js — Sesi WhatsApp Admin khusus CS AI (Personal Chat)
 * Membaca stok live & menjawab pesan customer di PC secara otomatis dengan Gemini AI
 */
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const baileys = require('@whiskeysockets/baileys');
const makeWASocket = baileys.default;
const { useMultiFileAuthState, fetchLatestBaileysVersion, Browsers, DisconnectReason } = baileys;
const logger = require('../config/logger');
const settingsRepository = require('../repositories/settingsRepository');
const { connectDatabase } = require('../database/connection');
const { normalizeUserJid } = require('../utils/jid');

let adminSock = null;
let statusState = {
  connected: false,
  phoneNumber: null,
  qrCodeUrl: null,
  connectionState: 'DISCONNECTED', // DISCONNECTED | CONNECTING | CONNECTED | QR_READY
  aiEnabled: true,
  lastSeen: null
};
let isStarting = false;

const SESSION_DIR = path.join(__dirname, '../../data/session_admin_ai');

async function getAdminAiStatus() {
  const enabled = await settingsRepository.get('admin_ai_enabled', '1');
  statusState.aiEnabled = enabled === '1';
  return statusState;
}

async function startAdminAiWhatsApp() {
  if (isStarting) return statusState;
  isStarting = true;

  try {
    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    statusState.connectionState = 'CONNECTING';
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      auth: state,
      version,
      browser: Browsers.ubuntu('DitsStore Admin CS'),
      markOnlineOnConnect: true,
      syncFullHistory: false,
      printQRInTerminal: false,
      connectTimeoutMs: 60_000,
      keepAliveIntervalMs: 20_000,
      retryRequestDelayMs: 2_000,
      logger
    });

    adminSock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr);
          statusState.qrCodeUrl = qrDataUrl;
          statusState.connectionState = 'QR_READY';
          logger.info('[adminAiService] QR Code Admin CS terbuat');
        } catch (e) {
          logger.error({ err: e.message }, '[adminAiService] gagal generate QR Code DataURL');
        }
      }

      if (connection === 'open') {
        statusState.connected = true;
        statusState.connectionState = 'CONNECTED';
        statusState.qrCodeUrl = null;
        statusState.phoneNumber = sock.user?.id ? sock.user.id.split(':')[0] : 'Admin CS';
        statusState.lastSeen = new Date().toISOString();
        isStarting = false;
        logger.info({ phone: statusState.phoneNumber }, '[adminAiService] WA Admin CS terhubung');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        statusState.connected = false;
        statusState.connectionState = 'DISCONNECTED';
        statusState.qrCodeUrl = null;
        isStarting = false;
        logger.warn({ statusCode, isLoggedOut }, '[adminAiService] WA Admin CS terputus');

        if (isLoggedOut) {
          try {
            fs.rmSync(SESSION_DIR, { recursive: true, force: true });
          } catch (_) {}
        } else {
          setTimeout(() => startAdminAiWhatsApp(), 5000);
        }
      }
    });

    // Handle Incoming Customer Messages in Personal Chat
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const chatJid = msg.key.remoteJid || '';

        // Abaikan pesan grup atau status broadcast
        if (chatJid.endsWith('@g.us') || chatJid === 'status@broadcast') continue;

        // Cek apakah AI CS diaktifkan
        const enabled = await settingsRepository.get('admin_ai_enabled', '1');
        if (enabled !== '1') continue;

        const text = (
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          ''
        ).trim();

        if (!text) continue;

        logger.info({ chatJid, textPreview: text.slice(0, 40) }, '[adminAiService] Customer message received');

        // Balas pesan customer via Gemini AI / Fallback CS
        await handleCustomerCsAi(sock, chatJid, text);
      }
    });

    return statusState;
  } catch (err) {
    logger.error({ err }, '[adminAiService] Gagal start WA Admin CS');
    statusState.connectionState = 'DISCONNECTED';
    isStarting = false;
    return statusState;
  }
}

/**
 * Tanya Gemini AI / Fallback AI CS dengan kontekstual data stok & katalog live
 */
async function handleCustomerCsAi(sock, customerJid, userMessage) {
  try {
    // 1. Ambil data katalog & stok live dari database SQLite
    const db = await connectDatabase();
    const catalogues = await db.all('SELECT item_name, description FROM catalogues WHERE in_stock = 1 LIMIT 20');
    
    let catalogueContext = 'Katalog Produk Digital DitsStore saat ini:\n';
    if (catalogues.length > 0) {
      catalogues.forEach((c) => {
        catalogueContext += `- ${c.item_name}: ${c.description}\n`;
      });
    } else {
      catalogueContext += '(Semua produk digital utama ready: CapCut Pro, Canva Pro, Netflix, Spotify Premium, ChatGPT Plus).\n';
    }

    const systemPrompt =
      `Kamu adalah Customer Service AI resmi dari DitsStore yang ramah, sopan, dan cepat membantu.\n` +
      `Gunakan bahasa Indonesia yang santun dan komunikatif.\n\n` +
      `${catalogueContext}\n` +
      `Informasi Pembayaran: QRIS & Bank BCA.\n` +
      `Petunjuk: Jawab pertanyaan pelanggan dengan singkat, jelas, dan bantu memberikan info harga/fitur/garansi. Jika pelanggan ingin membeli, infokan untuk scan QRIS atau transfer BCA lalu kirim bukti transfer.`;

    const apiKey = process.env.GEMINI_API_KEY || await settingsRepository.get('gemini_api_key', '');

    let aiReply = '';

    if (apiKey) {
      // Panggil Gemini REST API via fetch
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [{ text: `${systemPrompt}\n\nPertanyaan Pelanggan: ${userMessage}` }]
              }
            ]
          })
        });

        const data = await response.json();
        aiReply = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      } catch (err) {
        logger.warn({ err: err.message }, '[adminAiService] Gemini API error, fallback to local CS rule');
      }
    }

    // Fallback CS response if no API Key or API error
    if (!aiReply) {
      const lower = userMessage.toLowerCase();
      if (lower.includes('harga') || lower.includes('berapa') || lower.includes('stok') || lower.includes('ready')) {
        aiReply = `Halo kak! 😊\nBerikut info katalog & stok DitsStore saat ini:\n\n${catalogueContext}\nAda paket produk yang sedang kakak cari?`;
      } else if (lower.includes('bayar') || lower.includes('qris') || lower.includes('bca') || lower.includes('rekening')) {
        aiReply = `Untuk pembayaran DitsStore mendukung:\n- 💳 **QRIS** (All e-Wallet & Bank)\n- 🏦 **Bank BCA**\n\nSetelah transfer, silakan kirimkan foto bukti transfer di sini ya kak 🙏`;
      } else {
        aiReply = `Halo kak! Terima kasih sudah menghubungi CS DitsStore. Ada yang bisa kami bantu terkait order akun premium digital? 😊`;
      }
    }

    // Send AI CS Reply to Customer Personal Chat
    await sock.sendMessage(customerJid, { text: aiReply });
    logger.info({ customerJid }, '[adminAiService] Replied to customer via AI CS');
  } catch (err) {
    logger.error({ err, customerJid }, '[adminAiService] Gagal membalas pesan CS AI');
  }
}

async function disconnectAdminAi() {
  if (adminSock) {
    try {
      adminSock.end(undefined);
    } catch (_) {}
    adminSock = null;
  }
  statusState = {
    connected: false,
    phoneNumber: null,
    qrCodeUrl: null,
    connectionState: 'DISCONNECTED',
    aiEnabled: true,
    lastSeen: null
  };
  try {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  } catch (_) {}
  return statusState;
}

module.exports = {
  getAdminAiStatus,
  startAdminAiWhatsApp,
  disconnectAdminAi
};
