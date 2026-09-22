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
const pausedAiJids = new Set(); // JID customer yang AI CS-nya sedang di-pause
const pendingRatingJids = new Set(); // JID customer yang sedang menunggu rating survey

// Nomor Owner yang akan menerima notifikasi
const OWNER_NUMBERS = ['6285882846665']; // Nomor utama owner (format 62xxx)

// Konversi nomor ke format JID WhatsApp yang benar
function toJid(phone) {
  let num = String(phone).trim().replace(/[^0-9]/g, '');
  if (num.startsWith('0')) num = '62' + num.slice(1);
  if (!num.startsWith('62')) num = '62' + num;
  return `${num}@s.whatsapp.net`;
}

const OWNER_NOTIF_JIDS = OWNER_NUMBERS.map(n => toJid(n));
logger.info({ OWNER_NOTIF_JIDS }, '[adminAiService] Owner notification JIDs configured');

// Helper kirim notifikasi ke nomor owner
async function sendToOwners(sock, payload) {
  for (const oJid of OWNER_NOTIF_JIDS) {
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
  const enabled = await settingsRepository.get('admin_ai_enabled', '1');
  const geminiApiKey = await settingsRepository.get('gemini_api_key', '');
  statusState.aiEnabled = enabled === '1';
  return {
    ...statusState,
    geminiApiKey,
    pausedChatsCount: pausedAiJids.size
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

        // ── 0. PERINTAH "pausecs" DI ROOM CHAT (ADMIN / CUSTOMER) ────────────
        if (/^pausecs$/i.test(text)) {
          pausedAiJids.add(chatJid);

          await sock.sendMessage(chatJid, {
            text: `Baik kak! Sesi AI CS di room chat ini telah dipause selama 5 menit. Admin/Owner akan membalas chat secara langsung. 🙏`
          });

          // Timer 5 Menit Unpause Otomatis
          setTimeout(() => {
            pausedAiJids.delete(chatJid);
            logger.info({ chatJid }, '[adminAiService] Pause 5 menit pausecs selesai, AI CS aktif kembali');
          }, 5 * 60 * 1000);

          logger.info({ chatJid }, '[adminAiService] AI CS dipause 5 menit via perintah pausecs');
          continue;
        }

        if (msg.key.fromMe) continue;

        const senderPhone = chatJid.split('@')[0];
        const isOwnerMsg = OWNER_NOTIF_JIDS.includes(chatJid);

        // ── 1. OWNER INTERACTIONS (d@[detail] & otwcs 5 menit) ──────────────
        if (isOwnerMsg) {
          const isDoneCommand = /^(?:d|done)@/i.test(text) || /^(?:d|done)\s+(TRX-[^\s]+)?@/i.test(text);
          const isOtwCommand = /^(?:otwcs|otw)$/i.test(text);

          // A. OWNER REPLIES "otwcs" -> PAUSE AI 5 MENIT & INFORM CUSTOMER
          if (isOtwCommand) {
            const targetCustomerJid = lastLiveCustomerJid || lastPaymentCustomerJid;
            if (targetCustomerJid) {
              const targetNum = targetCustomerJid.split('@')[0];
              pausedAiJids.add(targetCustomerJid);

              // Beri tahu customer
              await sock.sendMessage(targetCustomerJid, {
                text: `Baik kak! Admin/Owner sudah OTW dan siap membalas chat kamu secara langsung! Sesi AI CS dipause selama 5 menit yaa. 🙏`
              });

              // Timer 5 Menit Unpause Otomatis
              setTimeout(() => {
                pausedAiJids.delete(targetCustomerJid);
                logger.info({ targetCustomerJid }, '[adminAiService] Pause 5 menit OTWCS selesai, AI CS aktif kembali');
              }, 5 * 60 * 1000);

              // Konfirmasi ke Owner
              await sock.sendMessage(chatJid, {
                text: `✅ Balasan 'OTWCS' terkirim! AI CS dipause selama 5 menit untuk customer *@${targetNum}*. Setelah 5 menit AI CS akan aktif kembali secara otomatis.`,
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
                `Terima kasih banyak telah berbelanja di DitsStore! 🙏🚀`;

              await sock.sendMessage(targetCustomerJid, { text: accountMessage });

              // Tandai customer agar SS berikutnya pemicu Rating Survey (1 - 5)
              pendingRatingJids.add(targetCustomerJid);

              const trxLabel = indexNum ? ` (Transaksi #${indexNum})` : '';

              // Konfirmasi ke Owner
              await sock.sendMessage(chatJid, {
                text: `✅ Akun & SnK pemakaian berhasil dikirim ke customer *@${targetNum}*${trxLabel}! Status transaksi diubah ke DONE.`,
                mentions: [targetCustomerJid]
              });
            } else {
              await sock.sendMessage(chatJid, {
                text: `⚠️ Format salah atau transaksi #${indexNum || ''} tidak ditemukan.\nGunakan format: \`d1@Detail Email & Password\``
              });
            }
            continue;
          }

          // Owner manual commands (!offai / !onai)
          if (text.startsWith('!')) {
            const matchOff = text.match(/^!offai(?:\s+(\d+))?/i);
            const matchOn = text.match(/^!onai(?:\s+(\d+))?/i);

            if (matchOff) {
              const target = matchOff[1] ? normalizeUserJid(matchOff[1]) : lastLiveCustomerJid;
              if (target) {
                pausedAiJids.add(target);
                await sock.sendMessage(chatJid, { text: `✅ AI CS di-pause untuk customer @${target.split('@')[0]}`, mentions: [target] });
              }
              continue;
            }

            if (matchOn) {
              const target = matchOn[1] ? normalizeUserJid(matchOn[1]) : lastLiveCustomerJid;
              if (target) {
                pausedAiJids.delete(target);
                await sock.sendMessage(chatJid, { text: `✅ AI CS di-aktifkan kembali untuk customer @${target.split('@')[0]}`, mentions: [target] });
              }
              continue;
            }
          }
        }

        // Cek apakah AI CS di-pause untuk customer ini
        if (pausedAiJids.has(chatJid)) {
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
          
          await sock.sendMessage(chatJid, {
            text: `Terima kasih banyak atas penilaian *${rating} ⭐* nya kak! Semoga berlangganan di DitsStore ya kak. Selamat menggunakan produknya! 🚀✨`
          });

          // Notifikasi Penilaian ke Owner (085882846665)
          await sendToOwners(sock, {
            text: `⭐ *NOTIFIKASI PENILAIAN PELANGGAN*\n\n` +
              `👤 *Customer*: *@${senderPhone}*\n` +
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
 * Handle pesan berupa Gambar (SS Bukti Transfer / SS Bukti Login)
 */
async function handleImageMessage(sock, customerJid, msg, captionText) {
  try {
    const senderPhone = customerJid.split('@')[0];
    const now = nowJakarta();
    const trxId = `TRX-${now.format('YYYYMMDD')}-${crypto.randomInt(1000, 9999)}`;

    transactionCounter += 1;
    const trxIndex = transactionCounter;

    lastPaymentCustomerJid = customerJid;
    lastTrxMap.set(customerJid, trxId);
    indexedTrxMap.set(trxIndex, { customerJid, trxId });

    // Cek apakah ini SS Login Aktif (jika customer sedang dalam fase rating/setelah delivery)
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

    // Jika Bukti Transfer Pembayaran Baru
    // Notifikasi Balasan ke Customer
    await sock.sendMessage(customerJid, {
      text: `Terima kasih foto bukti transfernya sudah kami terima kak! 🙏 Mohon tunggu sebentar yaa, Admin sedang memverifikasi pembayaran & menyiapkan pesanan kamu. 🚀`
    });

    // Notifikasi Langsung ke Owner (085882846665)
    const notifText =
      `📸 *NOTIFIKASI BUKTI TRANSFER BARU!*\n\n` +
      `👤 *Customer*: *@${senderPhone}*\n` +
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

    logger.info({ customerJid, trxId }, '[adminAiService] Notifikasi bukti transfer terkirim ke Owner');
  } catch (err) {
    logger.error({ err, customerJid }, '[adminAiService] Gagal memproses gambar bukti transfer');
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

async function initAdminAiOnBoot() {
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
