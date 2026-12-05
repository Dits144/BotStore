const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const logger = require('../config/logger');
const { parseCommand, normalizeText } = require('../utils/parser');
const { canRunGroupCommand } = require('../middlewares/rentalGuard');
const { isBotOwner, getUserRole } = require('../services/roleService');
const { getSenderJid, getChatJid } = require('../utils/jid');
const { sendText, replyText, sendMentionText, deleteForEveryone } = require('../utils/messageActions');
const ownerCommands = require('../commands/owner');
const rentalCommands = require('../commands/rental');
const groupCommands = require('../commands/group');
const catalogueCommands = require('../commands/catalogue');
const adminCommands = require('../commands/admin');
const groupAdminCommands = require('../commands/admin/groupAdmin');
const menuCommands = require('../commands/menu');
const customerCommands = require('../commands/customer');
const webCommands = require('../commands/web');
const giveawayCommands = require('../commands/giveaway');
const config = require('../config/env');
const { sans } = require('../utils/styledText');

const commandRegistry = {
  // Menu & Help
  menu: menuCommands.allmenu,
  allmenu: menuCommands.allmenu,

  // Owner Commands
  owner: ownerCommands.handle,
  delowner: ownerCommands.handle,
  listowner: ownerCommands.handle,
  myrole: ownerCommands.handle,
  cekrole: ownerCommands.handle,
  role: ownerCommands.handle,

  // Rental Commands
  addsewa: rentalCommands.handle,
  renewsewa: rentalCommands.handle,
  delsewa: rentalCommands.handle,
  listsewa: rentalCommands.handle,
  ceksewa: rentalCommands.handle,
  sewa: rentalCommands.handle,
  cekaktif: rentalCommands.handle,
  info: groupCommands.info,
  infogrup: groupCommands.info,
  infogroup: groupCommands.info,

  // Admin / Broadcast / Tagall
  welcome: adminCommands.handle,
  setwelcome: adminCommands.handle,
  h: adminCommands.handle,
  hall: adminCommands.handle,
  hidetag: adminCommands.handle,
  tagall: adminCommands.handle,
  everyone: adminCommands.handle,
  wptagall: adminCommands.handle,

  // Transaction Notes
  p: adminCommands.handle,
  pending: adminCommands.handle,
  d: adminCommands.handle,
  done: adminCommands.handle,
  r: adminCommands.handle,
  refund: adminCommands.handle,
  b: adminCommands.handle,
  batal: adminCommands.handle,

  // Catalogue / Product Commands
  list: catalogueCommands.handle,
  katalog: catalogueCommands.handle,
  catalog: catalogueCommands.handle,
  addlist: catalogueCommands.handle,
  updatelist: catalogueCommands.handle,
  dellist: catalogueCommands.handle,
  payment: catalogueCommands.handle,
  clone: adminCommands.handle,
  clearall: adminCommands.handle,

  // Customer Loyalty & Rank & Testimoni
  level: customerCommands.handle,
  levelboard: customerCommands.handle,
  topuser: customerCommands.handle,
  testimoni: require('../commands/customer/testimoni').handle,
  review: require('../commands/customer/testimoni').handle,
  ulasan: require('../commands/customer/testimoni').handle,

  // Group Settings & Member Management
  group: groupAdminCommands.handle,
  open: groupAdminCommands.handle,
  close: groupAdminCommands.handle,
  kick: groupAdminCommands.handle,
  add: groupAdminCommands.handle,

  // Web & Stock
  dashboard: webCommands.handle,
  dasbor: webCommands.handle,
  stok: webCommands.handle,
  stock: webCommands.handle
};

// Command yang boleh jalan meski sewa tidak aktif / di luar grup
const BYPASS_RENTAL_COMMANDS = new Set([
  'addsewa', 'renewsewa', 'delsewa', 'listsewa', 'ceksewa', 'sewa', 'cekaktif',
  'owner', 'delowner', 'listowner', 'myrole', 'cekrole', 'role',
  'info', 'infogrup', 'infogroup', 'allmenu', 'menu', 'help', 'dashboard', 'dasbor', 'stok', 'stock',
  'testimoni', 'review', 'ulasan'
]);

// Cek apakah ada sewa aktif di Bot Uang untuk grup ini
async function isBotUangActive(groupId) {
  const dbPath = 'c:/xampp/htdocs/BotUang/db/finance.sqlite';
  if (!fs.existsSync(dbPath)) return false;

  let db;
  try {
    db = await open({
      filename: dbPath,
      driver: sqlite3.Database
    });

    const row = await db.get(
      'SELECT is_active, expire_at FROM group_rentals WHERE group_id = ?',
      [groupId]
    );

    if (!row) return false;
    if (Number(row.is_active) !== 1 || !row.expire_at) return false;

    const expireTime = new Date(row.expire_at).getTime();
    const nowTime = Date.now();
    return expireTime > nowTime;
  } catch (error) {
    logger.error({ err: error, groupId }, '[BotStore] Error checking BotUang active rental');
    return false;
  } finally {
    if (db) {
      try {
        await db.close();
      } catch (e) {}
    }
  }
}

async function routeMessage(sock, msg) {
  const body = extractMessageText(msg);
  if (!body) return;

  const chatJid = getChatJid(msg);
  const senderJid = getSenderJid(msg);

  // Cache user pushName in our contacts database
  if (msg.pushName && senderJid) {
    const contactRepository = require('../repositories/contactRepository');
    contactRepository.upsert(senderJid, msg.pushName).catch(err => {
      logger.warn({ err, senderJid, pushName: msg.pushName }, 'failed to upsert contact');
    });
  }

  const isGroup = chatJid.endsWith('@g.us');

  // Anniversary Giveaway command hook: runs early before rentalGuard/catalogue trigger,
  // enforces strict silent ignore for non-eligible/non-active/wrong-chat messages.
  try {
    const giveawayResult = await giveawayCommands.handleIncoming({
      sock,
      msg,
      body,
      chatJid,
      isGroup,
    });
    if (giveawayResult && giveawayResult.handled) return;
  } catch (err) {
    logger.error({ err: err?.message, chatJid }, '[Giveaway] Failed processing giveaway command');
    return;
  }

  // DIFERENSIASI BOT: Jika grup ini aktif disewa di Bot Uang, Bot Store mengabaikan semua perintah
  // kecuali perintah general seperti info dan infogrup.
  if (isGroup) {
    const botUangActive = await isBotUangActive(chatJid);
    if (botUangActive) {
      const parsed = parseCommand(body);
      const isGeneral = parsed && (parsed.command === 'info' || parsed.command === 'infogrup');
      if (!isGeneral) {
        logger.debug({ chatJid }, '[BotStore] Mengabaikan pesan karena sewa aktif di Bot Uang');
        return;
      }
    }
  }

  const role = await getUserRole({ sock, chatJid, senderJid, isGroup });
  const isOwner = role === 'bot_owner';

  logger.debug({ chatJid, senderJid, role, bodyPreview: body.slice(0, 30) }, 'message context');

  const ctx = {
    sock,
    msg,
    body,
    chatJid,
    senderJid,
    isGroup,
    role,
    isOwner,
    // backward compatible aliases
    from: chatJid,
    sender: senderJid,
    sendText: (text, options = {}) => sendText(sock, chatJid, text, options),
    replyText: (text, options = {}) => replyText(sock, chatJid, msg, text, options),
    sendMentionText: (text, mentionJids = [], options = {}) => sendMentionText(sock, chatJid, text, mentionJids, options),
    deleteForEveryone: () => deleteForEveryone(sock, msg),
    send: (text, options = {}, sendOptions = {}) => sock.sendMessage(chatJid, { text, ...options }, sendOptions),
    reply: (text, options = {}) => replyText(sock, chatJid, msg, text, options)
  };

  const isClaimOwnerText = normalizeText(body) === normalizeText(config.ownerClaimCode);
  if (isClaimOwnerText) {
    if (isGroup) {
      await ctx.sendText(`❌ ${sans('Claim Owner hanya bisa dilakukan di chat pribadi bot.')}`);
      return;
    }
    await ownerCommands.claimOwner(ctx);
    return;
  }

  // Handle remote Admin commands via Personal Chat (e.g. "done TRX-20260827-1234")
  if (!isGroup && isOwner) {
    const handled = await handlePcAdminCommand(ctx, body);
    if (handled) return;
  }

  const parsed = parseCommand(body);
  if (!parsed.command) {
    if (isGroup) {
      const rentalOk = await canRunGroupCommand({ isGroup, isOwner, groupId: chatJid });
      if (rentalOk) await catalogueCommands.productTrigger(ctx, body);
    }
    return;
  }

  const handler = commandRegistry[parsed.command];
  if (!handler) {
    if (isGroup) {
      const rentalOk = await canRunGroupCommand({ isGroup, isOwner, groupId: chatJid });
      if (rentalOk) await catalogueCommands.productTrigger(ctx, body);
    }
    return;
  }

  if (isGroup && !BYPASS_RENTAL_COMMANDS.has(parsed.command)) {
    const allowed = await canRunGroupCommand({ isGroup, isOwner, groupId: chatJid });
    if (!allowed) return;
  }

  await handler(ctx, parsed);
}

function extractMessageText(msg) {
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

async function handlePcAdminCommand(ctx, body) {
  const text = (body || '').trim();
  const match = text.match(/^(p|d|r|b|pending|done|refund|batal)\s+(TRX-\d+-\d+)/i);
  if (!match) return false;

  const action = match[1].toLowerCase();
  const trxId = match[2].toUpperCase();

  const statusMap = {
    p: 'pending', pending: 'pending',
    d: 'done', done: 'done',
    r: 'refund', refund: 'refund',
    b: 'batal', batal: 'batal'
  };
  const newStatus = statusMap[action];

  try {
    const transactionRepository = require('../repositories/transactionRepository');
    const { connectDatabase } = require('../database/connection');
    const db = await connectDatabase();
    
    const trx = await db.get('SELECT * FROM transactions WHERE trx_id = ? LIMIT 1', [trxId]);
    if (!trx) {
      await ctx.replyText(`❌ Transaksi dengan ID *${trxId}* tidak ditemukan.`);
      return true;
    }

    await transactionRepository.updateStatus(trxId, newStatus);
    
    // Notification back to Admin PC
    await ctx.replyText(`✅ Status transaksi *${trxId}* di grup *${trx.group_name || trx.group_id}* berhasil diubah ke *${newStatus.toUpperCase()}*`);

    // Broadcast updated status to the Target WhatsApp Group!
    if (ctx.sock && trx.group_id) {
      const statusLabel = { pending: '⏳ Pending', done: '✅ Done (Selesai)', refund: '🔄 Refund', batal: '❌ Batal' }[newStatus];
      await ctx.sock.sendMessage(trx.group_id, {
        text: `📌 *Update Status Transaksi (via Admin)*\n\nNo: *${trx.trx_id}*\nProduk: ${trx.product || '-'}\nCustomer: @${trx.customer_jid.split('@')[0]}\nStatus: *${statusLabel}*`,
        mentions: [trx.customer_jid]
      });
    }
    return true;
  } catch (err) {
    logger.error({ err, trxId }, '[messageRouter] gagal proses instruksi admin PC');
    await ctx.replyText(`❌ Gagal memperbarui status transaksi: ${err.message}`);
    return true;
  }
}

module.exports = { routeMessage };
