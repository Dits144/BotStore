'use strict';
/**
 * adminAiService.js — Sesi WhatsApp Admin khusus CS AI (Personal Chat)
 * Membaca stok live & menjawab pesan customer di PC secara otomatis dengan Gemini AI.
 * Fitur Revisi Tambahan:
 * - Reply Owner "d@[detail]" -> Otomatis kirim Akun + SnK Pemakaian Aplikasi ke customer & update status TRX DONE.
 * - Reply Owner "otw" -> Otomatis reply ke customer & pause AI CS selama 5 menit.
 * - Verifikasi SS Login Aktif & Rating Penilaian Layanan Bintang 1 - 5.
 */
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const logger = require('../config/logger');
const settingsRepository = require('../repositories/settingsRepository');
const transactionRepository = require('../repositories/transactionRepository');
const ratingRepository = require('../repositories/ratingRepository');
const { connectDatabase } = require('../database/connection');
const { normalizeUserJid } = require('../utils/jid');
const { extractAmount } = require('./ocrService');
const crypto = require('crypto');
const { nowJakarta } = require('../utils/time');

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

// Sesi & Penataan State
const pausedAiJids = new Set(); // JID customer yang AI CS-nya sedang di-pause sementara (idle timeout)
const permanentOffJids = new Set(); // JID customer yang AI CS-nya dimatikan permanen (!offai)
const pauseTimers = new Map(); // Map untuk menyimpan timer idle per chat

async function loadPermanentOffList() {
  try {
    const raw = await settingsRepository.get('ai_permanent_off_jids', '[]');
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      list.forEach(j => permanentOffJids.add(j));
    }
  } catch (_) {}
}

async function savePermanentOffList() {
  try {
    await settingsRepository.set('ai_permanent_off_jids', JSON.stringify(Array.from(permanentOffJids)));
  } catch (_) {}
}

function setAiIdleTimeout(chatJid) {
  if (pauseTimers.has(chatJid)) clearTimeout(pauseTimers.get(chatJid));
  const timer = setTimeout(() => {
    pausedAiJids.delete(chatJid);
    pauseTimers.delete(chatJid);
    logger.info({ chatJid }, '[adminAiService] Idle 5 menit selesai, AI CS aktif kembali');
  }, 5 * 60 * 1000);
  pauseTimers.set(chatJid, timer);
}

function manualPauseAi(target) {
  const norm = normalizeUserJid(target);
  const phone = target.replace(/[^0-9]/g, '');
  if (norm) permanentOffJids.add(norm);
  if (target) permanentOffJids.add(target);
  if (phone) {
    permanentOffJids.add(`${phone}@s.whatsapp.net`);
    permanentOffJids.add(phone);
  }
  pausedAiJids.add(target);
  if (norm) pausedAiJids.add(norm);
  if (pauseTimers.has(target)) {
    clearTimeout(pauseTimers.get(target));
    pauseTimers.delete(target);
  }
  if (norm && pauseTimers.has(norm)) {
    clearTimeout(pauseTimers.get(norm));
    pauseTimers.delete(norm);
  }
  savePermanentOffList();
}

function manualUnpauseAi(target) {
  const norm = normalizeUserJid(target);
  const phone = target.replace(/[^0-9]/g, '');
  permanentOffJids.delete(target);
  if (norm) permanentOffJids.delete(norm);
  if (phone) {
    permanentOffJids.delete(`${phone}@s.whatsapp.net`);
    permanentOffJids.delete(phone);
  }
  pausedAiJids.delete(target);
  if (norm) pausedAiJids.delete(norm);
  if (pauseTimers.has(target)) {
    clearTimeout(pauseTimers.get(target));
    pauseTimers.delete(target);
  }
  if (norm && pauseTimers.has(norm)) {
    clearTimeout(pauseTimers.get(norm));
    pauseTimers.delete(norm);
  }
  savePermanentOffList();
}

const pendingRatingJids = new Set(); // JID customer yang sedang menunggu rating survey

// Nomor & JID Owner yang akan menerima notifikasi
const HARDCODED_OWNERS = ['6285882846665']; // Fallback owner number

function toJid(phone) {
  let num = String(phone).trim().replace(/[^0-9]/g, '');
  if (num.startsWith('0')) num = '62' + num.slice(1);
  if (!num.startsWith('62')) num = '62' + num;
  return `${num}@s.whatsapp.net`;
}

async function getOwnerJids() {
  const jids = new Set();
  HARDCODED_OWNERS.forEach(n => jids.add(toJid(n)));
  try {
    const ownerRepo = require('../repositories/ownerRepository');
    const dbOwners = await ownerRepo.listOwners();
    for (const o of (dbOwners || [])) {
      if (o.jid) {
        jids.add(normalizeUserJid(o.jid));
        const clean = o.jid.split('@')[0];
        if (/^\d+$/.test(clean)) {
          jids.add(toJid(clean));
        }
      }
    }
  } catch (e) {
    logger.warn({ err: e.message }, '[adminAiService] Gagal load owners dari database');
  }
  return Array.from(jids);
}

// Helper cek apakah JID adalah Owner (termasuk matching LID maupun s.whatsapp.net)
async function isSenderOwner(chatJid) {
  const owners = await getOwnerJids();
  const normalized = normalizeUserJid(chatJid);
  if (owners.includes(normalized) || owners.includes(chatJid)) return true;
  const phone = chatJid.split('@')[0];
  if (owners.some(o => o.startsWith(phone))) return true;
  return false;
}

// Helper kirim notifikasi ke nomor owner (prioritaskan nomor HP Owner utama 6285882846665)
async function sendToOwners(sock, payload) {
  const targetNumbers = new Set();
  // Selalu kirim ke nomor owner utama
  targetNumbers.add('6285882846665@s.whatsapp.net');

  try {
    const ownerRepo = require('../repositories/ownerRepository');
    const dbOwners = await ownerRepo.listOwners();
    for (const o of (dbOwners || [])) {
      if (o.jid) {
        const phone = o.jid.split('@')[0];
        // Jangan kirim ke nomor 8885 yang salah
        if (phone.includes('8885')) continue;
        if (/^\d{10,16}$/.test(phone)) {
          targetNumbers.add(toJid(phone));
        } else if (o.jid.endsWith('@lid')) {
          targetNumbers.add(o.jid);
        }
      }
    }
  } catch (e) {
    logger.warn({ err: e.message }, '[adminAiService] Gagal load owners untuk sendToOwners');
  }

  for (const oJid of targetNumbers) {
    try {
      await sock.sendMessage(oJid, payload);
      logger.info({ oJid }, '[adminAiService] Notif terkirim ke owner');
    } catch (e) {
      logger.warn({ err: e.message, oJid }, '[adminAiService] Gagal kirim notif ke owner');
    }
  }
}

// Context Tracking per Customer
let lastLiveCustomerJid = null; // Customer JID yang terakhir panggil Admin Live
let lastPaymentCustomerJid = null; // Customer JID yang terakhir kirim SS bukti bayar
let lastTrxMap = new Map(); // Map customerJid -> trxId terakhir
let transactionCounter = 0; // Counter transaksi urut (1, 2, 3...)
let indexedTrxMap = new Map(); // Map index -> { customerJid, trxId }

const SESSION_DIR = path.join(__dirname, '../../data/session_admin_ai');

async function getAdminAiStatus() {
  await loadPermanentOffList();
  const enabled = await settingsRepository.get('admin_ai_enabled', '1');
  const geminiApiKey = await settingsRepository.get('gemini_api_key', '');
  statusState.aiEnabled = enabled === '1';
  return {
    ...statusState,
    geminiApiKey,
    pausedChatsCount: pausedAiJids.size + permanentOffJids.size
  };
}

async function startAdminAiWhatsApp(forceNewSession = false) {
  if (statusState.connected && adminSock) {
    return getAdminAiStatus();
  }

  if (isStarting) {
    for (let i = 0; i < 15; i++) {
      if (statusState.qrCodeUrl || statusState.connected) break;
      await new Promise(r => setTimeout(r, 200));
    }
    return getAdminAiStatus();
  }

  isStarting = true;

  try {
    // Jika dimintai sesi baru (misal klik ulang Muat QR saat tidak terhubung), hapus folder sesi lama yang hang/corrupt
    if (forceNewSession && !statusState.connected) {
      if (adminSock) {
        try { adminSock.end(undefined); } catch (_) {}
        adminSock = null;
      }
      try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); } catch (_) {}
    }

    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    statusState.connectionState = 'CONNECTING';
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.makeWASocket || baileys.default?.makeWASocket || (typeof baileys.default === 'function' ? baileys.default : baileys.default?.default);
    const useMultiFileAuthState = baileys.useMultiFileAuthState || baileys.default?.useMultiFileAuthState;
    const fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion || baileys.default?.fetchLatestBaileysVersion;
    const Browsers = baileys.Browsers || baileys.default?.Browsers;
    const DisconnectReason = baileys.DisconnectReason || baileys.default?.DisconnectReason;
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const recentAiMessagesCache = new Map();
    function storeAiMessage(msg) {
      if (!msg || !msg.key || !msg.key.id) return;
      const keyId = msg.key.id;
      const content = msg.message || msg;
      recentAiMessagesCache.set(keyId, content);
      if (recentAiMessagesCache.size > 2000) {
        const oldestKey = recentAiMessagesCache.keys().next().value;
        recentAiMessagesCache.delete(oldestKey);
      }
    }

    const sock = makeWASocket({
      auth: state,
      version,
      browser: Browsers.ubuntu('DitsStore Admin CS'),
      markOnlineOnConnect: true,
      syncFullHistory: false,
      printQRInTerminal: false,
      connectTimeoutMs: 60_000,
      keepAliveIntervalMs: 20_000,
      retryRequestDelayMs: 250,
      defaultQueryTimeoutMs: 60_000,
      maxMsgRetryCount: 15,
      getMessage: async (key) => {
        if (key && key.id) {
          const msg = recentAiMessagesCache.get(key.id);
          if (msg) return msg;
        }
        return undefined;
      },
      logger
    });

    adminSock = sock;

    const _origAiSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...args) => {
      const res = await _origAiSend(...args);
      if (res && res.key && res.key.id) storeAiMessage(res);
      return res;
    };

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr);
          statusState.qrCodeUrl = qrDataUrl;
          statusState.connectionState = 'QR_READY';
          isStarting = false;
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
        const loggedOutCode = DisconnectReason?.loggedOut || 401;
        const isLoggedOut = statusCode === loggedOutCode || statusCode === 401;

        logger.warn({ statusCode, isLoggedOut }, '[adminAiService] WA Admin CS terputus');

        statusState.connected = false;
        statusState.connectionState = 'DISCONNECTED';
        statusState.qrCodeUrl = null;
        adminSock = null;
        isStarting = false;

        if (isLoggedOut) {
          try {
            fs.rmSync(SESSION_DIR, { recursive: true, force: true });
          } catch (_) {}
        } else {
          // Status code 515 (Stream Errored / Restart Required) atau temporary disconnect: MUST RECONNECT OTOMATIS!
          logger.info({ statusCode }, '[adminAiService] Reconnecting WA Admin CS socket...');
          setTimeout(() => {
            startAdminAiWhatsApp().catch(err => logger.error({ err }, '[adminAiService] Reconnect failed'));
          }, 2000);
        }
      }
    });

    // Handle Incoming Messages in Personal Chat
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        storeAiMessage(msg);
        if (!msg.message) continue;
        const chatJid = msg.key.remoteJid || '';

        // Abaikan pesan grup atau status broadcast
        if (chatJid.endsWith('@g.us') || chatJid === 'status@broadcast') continue;

        const text = (
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          ''
        ).trim();

        // REFRESH TIMER JIKA ADA AKTIVITAS DI CHAT (Hanya jika timer aktif)
        if (pauseTimers.has(chatJid)) {
          setAiIdleTimeout(chatJid);
        }

        // ── 0. PERINTAH "pausecs" DI ROOM CHAT (ADMIN / CUSTOMER) ────────────
        if (/^pausecs$/i.test(text)) {
          pausedAiJids.add(chatJid);
          setAiIdleTimeout(chatJid);

          await sock.sendMessage(chatJid, {
            text: `Baik kak! Sesi AI CS di room chat ini telah dipause. Jika tidak ada percakapan selama 5 menit, AI CS akan aktif kembali secara otomatis. 🙏`
          });

          logger.info({ chatJid }, '[adminAiService] AI CS dipause via perintah pausecs (dengan idle timeout 5m)');
          continue;
        }

        const senderPhone = chatJid.split('@')[0];
        const isOwnerMsg = await isSenderOwner(chatJid);

        // ── 0b. PERINTAH "!offai" / "!onai" (Dapat diketik dari chat Owner maupun langsung di room Customer) ──
        if (text.startsWith('!')) {
          const matchOff = text.match(/^!offai(?:\s+(\d+))?/i);
          const matchOn = text.match(/^!onai(?:\s+(\d+))?/i);

          if (matchOff || matchOn) {
            const senderIsOwner = isOwnerMsg || msg.key.fromMe;
            if (senderIsOwner) {
              if (matchOff) {
                const rawTarget = matchOff[1];
                // Jika tidak ada nomor target, gunakan chatJid jika di room customer, atau fallback ke customer terakhir
                const target = rawTarget ? toJid(rawTarget) : (isOwnerMsg ? lastLiveCustomerJid : chatJid);
                if (target) {
                  manualPauseAi(target);
                  const displayTarget = target.split('@')[0];
                  await sock.sendMessage(chatJid, {
                    text: `🛑 *AI CS PERMANEN DIMATIKAN*\n\n` +
                      `👤 *Target*: *@${displayTarget}*\n` +
                      `📌 *Status*: AI CS telah dinonaktifkan secara permanen dan *TIDAK AKAN MEMBALAS* chat dari customer ini lagi.\n` +
                      `💡 *Untuk mengaktifkan kembali*: Ketik \`!onai ${displayTarget}\``,
                    mentions: [target]
                  });
                } else {
                  await sock.sendMessage(chatJid, { text: `⚠️ Masukkan nomor yang ingin dimatikan AI-nya. Contoh: \`!offai 628123456789\`` });
                }
                continue;
              }

              if (matchOn) {
                const rawTarget = matchOn[1];
                const target = rawTarget ? toJid(rawTarget) : (isOwnerMsg ? lastLiveCustomerJid : chatJid);
                if (target) {
                  manualUnpauseAi(target);
                  const displayTarget = target.split('@')[0];
                  await sock.sendMessage(chatJid, {
                    text: `✅ *AI CS AKTIF KEMBALI*\n\n` +
                      `👤 *Target*: *@${displayTarget}*\n` +
                      `📌 *Status*: AI CS sekarang sudah aktif kembali dan siap melayani pertanyaan customer ini.`,
                    mentions: [target]
                  });
                } else {
                  await sock.sendMessage(chatJid, { text: `⚠️ Masukkan nomor yang ingin diaktifkan AI-nya. Contoh: \`!onai 628123456789\`` });
                }
                continue;
              }
            }
          }
        }

        if (msg.key.fromMe) continue;

        // ── 1. OWNER INTERACTIONS (d@[detail] & otwcs 5 menit) ──────────────
        if (isOwnerMsg) {
          const isDoneCommand = /^(?:d|done)(\d+)?@/i.test(text);
          const isOtwCommand = /^(?:otwcs|otw)$/i.test(text);

          // A. OWNER REPLIES "otwcs" -> PAUSE AI & INFORM CUSTOMER (Idle Timeout 5m)
          if (isOtwCommand) {
            const targetCustomerJid = lastLiveCustomerJid || lastPaymentCustomerJid;
            if (targetCustomerJid) {
              const targetNum = targetCustomerJid.split('@')[0];
              pausedAiJids.add(targetCustomerJid);
              setAiIdleTimeout(targetCustomerJid);

              // Beri tahu customer
              await sock.sendMessage(targetCustomerJid, {
                text: `Baik kak! Admin/Owner sudah OTW dan siap membalas chat kamu secara langsung! Sesi AI CS dipause dan akan kembali aktif jika tidak ada obrolan selama 5 menit yaa. 🙏`
              });

              // Konfirmasi ke Owner
              await sock.sendMessage(chatJid, {
                text: `✅ Balasan 'OTWCS' terkirim! AI CS dipause untuk customer *@${targetNum}*. Jika tidak ada chat baru selama 5 menit di room tersebut, AI CS akan otomatis menyala kembali.`,
                mentions: [targetCustomerJid]
              });
            } else {
              await sock.sendMessage(chatJid, { text: `⚠️ Belum ada customer yang terdeteksi memanggil Admin Live.` });
            }
            continue;
          }

          // B. OWNER REPLIES "d[nomor]@..." atau "d@..." -> KIRIM AKUN + SnK PEMAKAIAN
          const doneMatch = text.match(/^(?:d|done)(\d+)?@([\s\S]+)$/i);
          if (doneMatch) {
            const indexNum = doneMatch[1] ? parseInt(doneMatch[1], 10) : null;
            const accountDetail = doneMatch[2].trim();

            let targetCustomerJid = null;
            let trxId = null;

            if (indexNum && indexedTrxMap.has(indexNum)) {
              const item = indexedTrxMap.get(indexNum);
              targetCustomerJid = item.customerJid;
              trxId = item.trxId;
            } else {
              targetCustomerJid = lastPaymentCustomerJid || lastLiveCustomerJid;
              if (targetCustomerJid) {
                trxId = lastTrxMap.get(targetCustomerJid);
              }
            }

            if (targetCustomerJid && accountDetail) {
              const targetNum = targetCustomerJid.split('@')[0];

              // Update TRX Status jika ada
              if (trxId) {
                try {
                  await transactionRepository.updateStatus(trxId, 'done');
                } catch (_) {}
              }

              // Kirim Akun + SnK Pemakaian ke Customer
              const accountMessage =
                `✅ *PESANAN BERHASIL DIPROSES!*\n\n` +
                `🔑 *Detail Akun Pesanan Kamu*:\n` +
                `${accountDetail}\n\n` +
                `📜 *Syarat & Ketentuan (SnK) Pemakaian*:\n` +
                `• Dilarang keras mengubah email, password, atau profile milik pengguna lain.\n` +
                `• Wajib login sesuai aturan device & paket yang telah ditentukan.\n` +
                `• *WAJIB* kirim foto/screenshot bukti sudah berhasil login aktif ke chat ini agar garansi resmi berjalan.\n` +
                `• Jika ada kendala, langsung tanyakan di chat ini ya kak!\n\n` +
                `⚠️ *PENTING (KLAIM GARANSI)*:\n` +
                `Wajib mengirimkan SS bukti login aplikasi jika bergaransi untuk claim garansi sampai batas 24 jam.\n\n` +
                `Terima kasih banyak telah berbelanja di DitsStore! 🙏🚀`;

              await sock.sendMessage(targetCustomerJid, { text: accountMessage });

              // Tandai customer agar SS berikutnya pemicu Rating Survey (1 - 5)
              pendingRatingJids.add(targetCustomerJid);

              // Pause AI CS untuk customer ini agar tidak menyela pengiriman akun / chat owner
              pausedAiJids.add(targetCustomerJid);
              setAiIdleTimeout(targetCustomerJid);

              const trxLabel = indexNum ? ` (Transaksi #${indexNum})` : '';

              // Konfirmasi ke Owner
              await sock.sendMessage(chatJid, {
                text: `✅ Akun & SnK pemakaian berhasil dikirim ke customer *@${targetNum}*${trxLabel}! Status transaksi diubah ke DONE.`,
                mentions: [targetCustomerJid]
              });
            } else {
              await sock.sendMessage(chatJid, {
                text: `⚠️ Transaksi #${indexNum || ''} tidak ditemukan atau belum ada data pembayaran yang tersimpan di sesi bot.\nPastikan customer telah mengirim bukti transfer dan terdata nomor transaksinya.`
              });
            }
            continue;
          }
        }

        // Cek apakah AI CS di-off permanen untuk customer ini (!offai)
        const normChatJid = normalizeUserJid(chatJid);
        const isPermOff = permanentOffJids.has(chatJid) ||
          (normChatJid && permanentOffJids.has(normChatJid)) ||
          permanentOffJids.has(toJid(senderPhone)) ||
          permanentOffJids.has(senderPhone);

        if (isPermOff) {
          logger.info({ chatJid }, '[adminAiService] AI CS mati permanen (!offai) untuk customer ini');
          continue;
        }

        if (pausedAiJids.has(chatJid) || (normChatJid && pausedAiJids.has(normChatJid))) {
          logger.info({ chatJid }, '[adminAiService] AI CS dipause untuk customer ini (Admin Live aktif)');
          continue;
        }

        // Cek apakah AI CS global diaktifkan
        const enabled = await settingsRepository.get('admin_ai_enabled', '1');
        if (enabled !== '1') continue;

        // ── 2. HANDLE GAMBAR / SS BUKTI TRANSFER & LOGIN ─────────────────────
        if (msg.message.imageMessage) {
          await handleImageMessage(sock, chatJid, msg, text);
          continue;
        }

        if (!text) continue;

        // ── 3. HANDLE RATING SURVEY (1 - 5) ──────────────────────────────────
        if (pendingRatingJids.has(chatJid) && /^[1-5]$/.test(text)) {
          pendingRatingJids.delete(chatJid);
          const rating = parseInt(text, 10);
          const pushName = msg.pushName || '';

          // Simpan penilaian ke database untuk riwayat & dashboard
          try {
            await ratingRepository.create({
              customerJid: chatJid,
              customerName: pushName,
              rating,
              comment: ''
            });
            logger.info({ chatJid, rating, pushName }, '[adminAiService] Rating pelanggan berhasil disimpan ke database');
          } catch (dbErr) {
            logger.warn({ err: dbErr.message }, '[adminAiService] Gagal simpan rating ke database');
          }
          
          await sock.sendMessage(chatJid, {
            text: `Terima kasih banyak atas penilaian *${rating} ⭐* nya kak! Semoga berlangganan di DitsStore ya kak. Selamat menggunakan produknya! 🚀✨`
          });

          // Notifikasi Penilaian ke Owner
          await sendToOwners(sock, {
            text: `⭐ *NOTIFIKASI PENILAIAN PELANGGAN*\n\n` +
              `👤 *Customer*: *@${senderPhone}* (${pushName || 'Tanpa Nama'})\n` +
              `⭐ *Penilaian*: *${rating} / 5 Bintang*!`,
            mentions: [chatJid]
          });
          continue;
        }

        // ── 4. DETEKSI PERMINTAAN "BICARA DENGAN ADMIN / OWNER LIVE" ─────────
        const isHumanCsRequested = /(bicara|omong|hubungi|minta|panggil|connect).*(admin|owner|orang|operator|manusia)/i.test(text) ||
          /admin\s*live/i.test(text) || /bicara\s*dengan\s*saya/i.test(text);

        if (isHumanCsRequested) {
          pausedAiJids.add(chatJid);
          setAiIdleTimeout(chatJid); // Idle timeout: AI kembali aktif jika 5 menit tidak ada chat
          lastLiveCustomerJid = chatJid;
          
          // Balas customer
          await sock.sendMessage(chatJid, {
            text: `Baik kak! Sesi AI CS telah dipause dan notifikasi panggil sudah dikirimkan langsung ke Admin/Owner. Silakan tunggu sebentar yaa, Admin/Owner akan segera membalas chat kamu secara langsung. 🙏`
          });

          // Kirim Notifikasi ke Owner (085882846665)
          await sendToOwners(sock, {
            text: `🔔 *PANGGILAN ADMIN LIVE / OWNER!*\n\n` +
              `👤 Customer *@${senderPhone}* meminta berbicara langsung dengan Admin/Owner.\n` +
              `💬 *Pesan Customer*: "${text}"\n\n` +
              `💡 *Petunjuk Owner*: Balas chat ini cukup dengan mengetik:\n` +
              `\`otw\`\n` +
              `(Sistem akan me-reply customer & me-pause AI CS otomatis selama 5 menit)`,
            mentions: [chatJid]
          });
          continue;
        }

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
 * Handle pesan berupa Gambar dari Customer — Smart Classification:
 * 1. SS Login Aktif (fase pendingRating) → ucapan selamat + minta rating
 * 2. Bukti Transfer (OCR deteksi nominal ≥ 1000) → notifikasi Owner + buat TRX pending
 * 3. SS Garansi (keyword "garansi" / "refund" / "error" di caption) → balas ramah
 * 4. Gambar tidak dikenal → balas default
 */
async function handleImageMessage(sock, customerJid, msg, captionText) {
  try {
    const senderPhone = customerJid.split('@')[0];

    // ── 1. FASE PENDING RATING: Customer sedang diminta submit SS login aktif ──
    if (pendingRatingJids.has(customerJid)) {
      await sock.sendMessage(customerJid, {
        text: `Terima kasih banyak kak sudah mengirimkan bukti foto/screenshot login aktifnya! Garansi akun kakak resmi aktif ya. 🎉\n\n` +
          `Bagaimana pengalaman pelayanan DitsStore hari ini kak? Mohon berikan penilaian kakak dengan mengetik angka 1 - 5 yaa:\n` +
          `1 ⭐ - Sangat Kurang\n` +
          `2 ⭐ - Kurang\n` +
          `3 ⭐ - Cukup\n` +
          `4 ⭐ - Bagus\n` +
          `5 ⭐ - Sangat Puas!\n\n` +
          `Penilaian kakak sangat berharga bagi kami. Terima kasih! 🙏❤️`
      });
      return;
    }

    // ── 2. DOWNLOAD GAMBAR UNTUK OCR ─────────────────────────────────────────
    let imageBuffer = null;
    try {
      const baileys = await import('@whiskeysockets/baileys');
      const downloadMediaMessage = baileys.downloadMediaMessage || baileys.default?.downloadMediaMessage;
      if (downloadMediaMessage) {
        imageBuffer = await downloadMediaMessage(msg, 'buffer', {}, { logger });
      }
    } catch (dlErr) {
      logger.warn({ err: dlErr.message }, '[adminAiService] Gagal download gambar untuk OCR, coba tanpa buffer');
    }

    // ── 3. OCR: Cek apakah gambar mengandung nominal Rupiah (Bukti Transfer) ──
    const { amount: ocrAmount, raw: ocrRaw } = await extractAmount(imageBuffer, captionText);
    logger.info({ customerJid, ocrAmount, captionPreview: (captionText || '').slice(0, 80) },
      '[adminAiService] OCR selesai untuk gambar dari customer');

    const isBuktiTransfer = ocrAmount >= 1000;

    // ── 4a. BUKTI TRANSFER TERDETEKSI ─────────────────────────────────────────
    if (isBuktiTransfer) {
      const now = nowJakarta();
      const trxId = `TRX-${now.format('YYYYMMDD')}-${crypto.randomInt(1000, 9999)}`;

      transactionCounter += 1;
      const trxIndex = transactionCounter;

      lastPaymentCustomerJid = customerJid;
      lastTrxMap.set(customerJid, trxId);
      indexedTrxMap.set(trxIndex, { customerJid, trxId });

      // Simpan ke database
      try {
        await transactionRepository.create({
          trxId,
          groupId: 'personal_chat',
          groupName: 'Personal Chat',
          customerJid,
          adminJid: '',
          product: '',
          amount: ocrAmount,
          status: 'pending',
          ocrRaw: ocrRaw.slice(0, 500),
        });
      } catch (dbErr) {
        logger.warn({ err: dbErr.message }, '[adminAiService] Gagal simpan TRX ke database');
      }

      // Balas customer
      await sock.sendMessage(customerJid, {
        text: `Terima kasih bukti transfernya kak! 🙏\nNominal yang terdeteksi: *Rp${ocrAmount.toLocaleString('id-ID')}*\nMohon tunggu sebentar yaa, Admin sedang memverifikasi pembayaran & menyiapkan pesanan kamu. 🚀`
      });

      // Notifikasi ke Owner
      const notifText =
        `📸 *NOTIFIKASI BUKTI TRANSFER BARU!*\n\n` +
        `👤 *Customer*: *@${senderPhone}*\n` +
        `💰 *Nominal Terdeteksi*: *Rp${ocrAmount.toLocaleString('id-ID')}*\n` +
        `📝 *Caption*: ${captionText || '-'}\n` +
        `🔢 *Transaksi*: *#${trxIndex}*\n` +
        `🆔 *TRX ID*: *${trxId}*\n\n` +
        `💡 *Petunjuk Owner*: Cek mutasi, lalu balas chat ini cukup dengan mengetik:\n` +
        `\`d${trxIndex}@Detail Email & Password Akun\`\n` +
        `(Sistem akan otomatis mengirimkan akun & SnK pemakaian ke customer)`;

      await sendToOwners(sock, {
        text: notifText,
        mentions: [customerJid]
      });

      logger.info({ customerJid, trxId, ocrAmount }, '[adminAiService] Bukti TF diproses & notif terkirim ke Owner');
      return;
    }

    // ── 4b. JIKA BUKAN BUKTI TRANSFER: LANGSUNG TERIMA KASIH & MINTA RATING ──
    // Daftarkan customer ke pendingRatingJids agar balasan 1 - 5 berikutnya tersimpan
    pendingRatingJids.add(customerJid);

    await sock.sendMessage(customerJid, {
      text: `Terima kasih banyak atas foto/screenshotnya kak! 🙏✨\n\n` +
        `Bagaimana pengalaman pelayanan DitsStore hari ini kak? Mohon bantu kami dengan memberikan penilaian (ketik angka 1 - 5 yaa):\n` +
        `1 ⭐ - Sangat Kurang\n` +
        `2 ⭐ - Kurang\n` +
        `3 ⭐ - Cukup\n` +
        `4 ⭐ - Bagus\n` +
        `5 ⭐ - Sangat Puas!\n\n` +
        `Penilaian kakak sangat berharga bagi kami. Terima kasih! ❤️🚀`
    });
    logger.info({ customerJid }, '[adminAiService] Gambar non-transfer diterima: balas terima kasih & minta rating');
    return;

  } catch (err) {
    logger.error({ err, customerJid }, '[adminAiService] Gagal memproses gambar dari customer');
    try {
      await sock.sendMessage(customerJid, {
        text: `Terima kasih gambarnya kak! 📸 Admin akan segera meninjau. 🙏`
      });
    } catch (_) {}
  }
}


/**
 * Tanya Gemini AI / Fallback AI CS dengan kontekstual data stok & petunjuk 4 langkah membeli
 */
async function handleCustomerCsAi(sock, customerJid, userMessage) {
  try {
    // Tampilkan indikator "mengetik..." di WA customer saat AI sedang memproses
    try {
      await sock.sendPresenceUpdate('composing', customerJid);
    } catch (_) {}

    const db = await connectDatabase();
    
    // Ambil SEMUA katalog produk & harga live dari database dengan memprioritaskan:
    // 1. Grup toko utama 'DitsStore' (120363406698441310@g.us) yang aktif dikelola di web dashboard
    // 2. Waktu update terbaru (updated_at DESC)
    const rawCatalogues = await db.all(`
      SELECT id, group_id, item_name, description, in_stock, updated_at
      FROM catalogues
      WHERE in_stock = 1
      ORDER BY 
        CASE WHEN group_id = '120363406698441310@g.us' THEN 0 ELSE 1 END ASC,
        updated_at DESC
    `);
    
    // Deduplikasi per item_name agar produk dari toko utama (atau yang paling baru diupdate di web) yang dipakai
    const uniqueMap = new Map();
    for (const c of rawCatalogues) {
      const key = c.item_name.trim().toLowerCase();
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, c);
      }
    }
    const catalogues = Array.from(uniqueMap.values());
    
    let catalogueContext = '=== DAFTAR HARGA & PAKET RESMI DITSSTORE (SUMBER UTAMA DARI WEB DASHBOARD) ===\n\n';
    if (catalogues.length > 0) {
      catalogues.forEach((c) => {
        if (c.item_name.toLowerCase() === 'payment') return;
        catalogueContext += `[PRODUK: ${c.item_name.toUpperCase()}]\n${c.description.trim()}\n\n`;
      });
    } else {
      catalogueContext += '(Produk digital utama: CapCut Pro, Canva Pro, Netflix, Spotify Premium, ChatGPT Plus, YouTube Premium, Disney+, Vidio).\n';
    }

    const systemPrompt =
      `Kamu adalah Customer Service AI resmi DitsStore (toko akun digital premium) yang ramah, sopan, komunikatif, dan sangat responsif di Personal Chat WhatsApp.\n\n` +
      `Berikut adalah DAFTAR HARGA & PAKET RESMI DitsStore yang tersimpan secara real-time di sistem web dashboard:\n` +
      `${catalogueContext}\n` +
      `Informasi Pembayaran: QRIS (Semua e-Wallet & Bank) & Rekening SeaBank: 901476154832 (a.n Muhammad Raditya Anwar).\n\n` +
      `ATURAN WAJIB MENJAWAB PERTANYAAN PEMBELI:\n` +
      `1. ACUAN HARGA MUTLAK DARI DATABASE: Selalu berikan daftar harga dan paket PERSIS seperti yang tercantum pada data produk di atas! JANGAN PERNAH mengarang harga sendiri atau memberikan paket lama yang tidak ada di daftar. (Contoh: Untuk Netflix, di DitsStore HANYA ada paket FAST ACCESS 30 Hari Rp 35.000 dan 3 Hari Rp 8.000 serta S&K-nya persis seperti data di atas!). Jika data harga di web dashboard berubah, kamu WAJIB selalu mengikuti data terbaru di atas!\n` +
      `2. FOKUS PRODUK: Jika pembeli menanyakan produk tertentu (misalnya: "mau beli Netflix" atau "CapCut pro berapa?"), jelaskan paket dan harga DitsStore untuk produk tersebut saja secara rapi, ramah, dan tawarkan paket mana yang ingin diambil. Jangan sebutkan produk lain yang tidak ditanyakan.\n` +
      `3. CARA ORDER / PEMBAYARAN: Jika pembeli ingin membayar atau bertanya cara bayar/rekening/QRIS, jelaskan bahwa pembayaran bisa via scan QRIS atau transfer SeaBank (901476154832 a.n Muhammad Raditya Anwar) lalu infokan bahwa kode QRIS telah dilampirkan.\n` +
      `4. GAYA BICARA: Gunakan bahasa Indonesia santai, ramah, sopan, dan manusiawi (jangan seperti robot/template kaku).`;

    const rawKey = process.env.GEMINI_API_KEY || await settingsRepository.get('gemini_api_key', '');
    const apiKey = String(rawKey || '').trim();

    let aiReply = '';

    if (apiKey) {
      try {
        const models = ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'];
        for (const model of models) {
          try {
            const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                system_instruction: {
                  parts: [{ text: systemPrompt }]
                },
                contents: [
                  {
                    role: 'user',
                    parts: [{ text: userMessage }]
                  }
                ]
              })
            });

            if (response.ok) {
              const data = await response.json();
              const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
              if (text && text.trim()) {
                aiReply = text.trim();
                logger.info({ model, responseLength: aiReply.length }, '[adminAiService] Gemini API sukses merespon secara alami');
                break;
              }
            } else {
              const errBody = await response.text();
              logger.warn({ model, status: response.status, errBody }, '[adminAiService] Gemini API response error');
            }
          } catch (mErr) {
            logger.warn({ model, err: mErr.message }, '[adminAiService] Gemini fetch model error');
          }
        }
      } catch (err) {
        logger.error({ err: err.message }, '[adminAiService] Gemini API fetch error');
      }
    } else {
      logger.warn('[adminAiService] GEMINI_API_KEY belum dikonfigurasi!');
    }

    // Fallback CS response: Cek produk secara cerdas dari database jika AI offline
    if (!aiReply) {
      const lower = userMessage.toLowerCase();
      const matched = catalogues.find((c) => lower.includes(c.item_name.toLowerCase()));
      if (matched) {
        aiReply = `Halo kak! 😊 Untuk produk *${matched.item_name.toUpperCase()}* di DitsStore ready yaa:\n\n${matched.description}\n\nKakak mau ambil paket yang mana nih?`;
      } else if (lower.includes('bayar') || lower.includes('qris') || lower.includes('bca') || lower.includes('rekening') || lower.includes('seabank')) {
        aiReply = `Untuk pembayaran DitsStore bisa via scan QRIS (Semua e-Wallet & Bank) atau transfer Rekening SeaBank:\n• *SeaBank*: 901476154832 (a.n Muhammad Raditya Anwar)\n\nSetelah transfer, silakan kirim foto/screenshot bukti transfernya ke chat ini yaa kak! 🙏`;
      } else {
        const dynamicGreetings = [
          `Halo kak! CS DitsStore siap bantu. Mau tanya paket produk digital yang mana nih? 😊`,
          `Hai kak! Selamat datang di DitsStore. Mau order atau tanya-tanya seputar akun premium?`,
          `Halo kak! Ada yang bisa kami bantu terkait order CapCut Pro, Canva, Netflix, atau produk premium lainnya?`
        ];
        aiReply = dynamicGreetings[Math.floor(Math.random() * dynamicGreetings.length)];
      }
    }

    try {
      await sock.sendPresenceUpdate('paused', customerJid);
    } catch (_) {}

    // Kirim balasan teks AI ke customer
    await sock.sendMessage(customerJid, { text: aiReply });
    logger.info({ customerJid }, '[adminAiService] Replied to customer via AI CS');

    // ── FITUR TAMPILKAN QRIS OTOMATIS SAAT PEMBAYARAN ───────────────────────
    const isPaymentTopic = /(bayar|payment|qris|transfer|rekening|seabank|bca|cara bayar|mau bayar|mau tf)/i.test(userMessage);
    if (isPaymentTopic) {
      const qrisPath = path.join(__dirname, '../../data/qris.png');
      if (fs.existsSync(qrisPath)) {
        try {
          await sock.sendMessage(customerJid, {
            image: fs.readFileSync(qrisPath),
            caption: `💳 *QRIS Pembayaran DitsStore*\n\nSilakan scan kode QRIS di atas untuk menyelesaikan pembayaran Anda.\n(Bisa scan dari BCA, Mandiri, BRI, BNI, GoPay, OVO, Dana, ShopeePay, dll)\n\nAtau transfer ke rekening:\n• *SeaBank*: 901476154832 (a.n Muhammad Raditya Anwar)\n\nSetelah transfer, jangan lupa kirim bukti transfernya ke chat ini yaa kak! 🚀`
          });
          logger.info({ customerJid }, '[adminAiService] QRIS image sent to customer');
        } catch (qErr) {
          logger.warn({ err: qErr.message }, '[adminAiService] Gagal mengirim QRIS');
        }
      }
    }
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

/**
 * Inisialisasi otomatis Admin CS AI pada saat bot startup/boot PM2.
 * Jika file creds.json ada di folder session_admin_ai, langsung hubungkan kembali.
 * Juga mengaktifkan watchdog interval 30 detik agar selalu terhubung 24/7.
 */
let watchdogTimer = null;

/**
 * Load indexedTrxMap dari database (transaksi pending) agar d[n]@detail bisa berjalan setelah restart.
 */
async function loadIndexedTrxMapFromDb() {
  try {
    const db = await connectDatabase();
    const rows = await db.all(
      `SELECT id, trx_id, customer_jid FROM transactions WHERE status = 'pending' ORDER BY id ASC LIMIT 100`
    );
    if (rows && rows.length > 0) {
      let maxId = 0;
      for (const row of rows) {
        // Ekstrak index dari trx_id (TRX-YYYYMMDD-NNNN) atau pakai row.id
        const match = row.trx_id && row.trx_id.match(/TRX-\d{8}-(\d+)$/);
        const idx = match ? parseInt(match[1], 10) : row.id;
        indexedTrxMap.set(idx, { customerJid: row.customer_jid, trxId: row.trx_id });
        lastTrxMap.set(row.customer_jid, row.trx_id);
        if (row.id > maxId) maxId = row.id;
      }
      transactionCounter = maxId;
      logger.info({ count: rows.length, maxId }, '[adminAiService] Loaded pending TRX map dari database');
    }
  } catch (err) {
    logger.warn({ err: err.message }, '[adminAiService] Gagal load indexedTrxMap dari database');
  }
}

async function initAdminAiOnBoot() {
  // Load persistent state sebelum start agar data tidak hilang setelah restart
  await loadPermanentOffList();
  await loadIndexedTrxMapFromDb();

  const credsPath = path.join(SESSION_DIR, 'creds.json');
  if (fs.existsSync(credsPath)) {
    logger.info('[adminAiService] Sesi Admin CS AI terdeteksi saat boot, mencoba menghubungkan...');
    try {
      await startAdminAiWhatsApp(false);
    } catch (err) {
      logger.warn({ err: err.message }, '[adminAiService] Gagal autostart Admin CS AI saat boot');
    }
  }

  // Watchdog Timer 30 detik: memastikan WA Admin CS selalu terhubung 24/7 di bawah PM2
  if (!watchdogTimer) {
    watchdogTimer = setInterval(async () => {
      const exists = fs.existsSync(path.join(SESSION_DIR, 'creds.json'));
      if (exists && !statusState.connected && !isStarting) {
        logger.info('[adminAiService] Watchdog: terputus, mencoba auto-reconnect WA Admin CS...');
        try {
          await startAdminAiWhatsApp(false);
        } catch (err) {
          logger.warn({ err: err.message }, '[adminAiService] Watchdog reconnect error');
        }
      }
    }, 30_000);
  }
}

module.exports = {
  getAdminAiStatus,
  startAdminAiWhatsApp,
  disconnectAdminAi,
  initAdminAiOnBoot
};
