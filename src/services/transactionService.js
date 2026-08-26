'use strict';
/**
 * transactionService.js — Orchestrator untuk proses transaksi OCR
 */
const crypto = require('crypto');
const { extractAmount } = require('./ocrService');
const transactionRepository = require('../repositories/transactionRepository');
const logger = require('../config/logger');
const { nowJakarta } = require('../utils/time');

/**
 * Proses transaksi: OCR gambar → simpan ke DB
 * @param {object} opts
 * @param {Buffer|null} opts.imageBuffer
 * @param {string} opts.captionText - teks caption/catatan
 * @param {string} opts.groupId
 * @param {string} opts.groupName
 * @param {string} opts.customerJid
 * @param {string} opts.adminJid
 * @param {string} opts.product - nama produk dari teks
 * @param {string} opts.status - 'pending'|'done'|'refund'|'batal'
 * @returns {Promise<{trxId: string, amount: number, ocrRaw: string}>}
 */
async function processTransaction(opts) {
  const {
    imageBuffer,
    captionText = '',
    groupId,
    groupName = '',
    customerJid,
    adminJid = '',
    product = '',
    status = 'pending',
  } = opts;

  // 1. OCR
  const { amount, raw: ocrRaw } = await extractAmount(imageBuffer, captionText);
  logger.info({ groupId, customerJid, amount, status }, '[transactionService] OCR done');

  // 2. Generate trxId
  const now = nowJakarta();
  const trxId = `TRX-${now.format('YYYYMMDD')}-${crypto.randomInt(1000, 9999)}`;

  // 3. Simpan ke DB
  await transactionRepository.create({
    trxId,
    groupId,
    groupName,
    customerJid,
    adminJid,
    product,
    amount,
    status,
    ocrRaw,
    createdAt: now.toISOString(),
  });

  // 4. Send notification to Admin Personal Chat if configured
  try {
    const config = require('../config/env');
    const { getSock } = require('./whatsappService');
    const { normalizeUserJid } = require('../utils/jid');
    const sock = getSock();
    
    if (sock && config.mainOwnerJid) {
      const ownerJid = normalizeUserJid(config.mainOwnerJid);
      if (ownerJid) {
        const notifText =
          `📢 *Notifikasi Transaksi Baru*\n\n` +
          `📍 Grup: *${groupName || groupId}*\n` +
          `🆔 TRX ID: *${trxId}*\n` +
          `📝 Produk: ${product || '-'}\n` +
          `💰 Nominal: Rp${amount.toLocaleString('id-ID')}\n` +
          `👤 Customer: @${customerJid.split('@')[0]}\n` +
          `📊 Status: *${status.toUpperCase()}*\n\n` +
          `💡 *Tips Admin*: Balas PC ini dengan \`done ${trxId}\` atau \`batal ${trxId}\` untuk memproses transaksi.`;
        await sock.sendMessage(ownerJid, { text: notifText, mentions: [customerJid] });
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, '[transactionService] gagal kirim notifikasi PC admin');
  }

  return { trxId, amount, ocrRaw };
}

module.exports = { processTransaction };
