const groupSettingsRepository = require('../../repositories/groupSettingsRepository');
const contactRepository = require('../../repositories/contactRepository');
const { formatDateTime } = require('../../utils/time');
const { toMentionJid } = require('../../utils/jid');
const { renderMentionText } = require('../../utils/messageFormatter');
const logger = require('../../config/logger');
const { sans } = require('../../utils/styledText');

/**
 * Ambil URL foto profil user — selalu kembalikan gambar.
 * Urutan: (1) foto user via LID  (2) foto user via nomor  (3) gradient wallpaper
 * Sengaja TIDAK pakai foto grup — supaya wallpaper selalu impersonal & konsisten.
 *
 * @param {object} sock       - Baileys socket
 * @param {string} resolvedRaw - JID asli dari event (bisa @lid atau @s.whatsapp.net)
 * @param {string} userJid    - JID format nomor: 628xxx@s.whatsapp.net
 */
async function getProfilePictureUrl(sock, resolvedRaw, userJid) {
  // Daftar kandidat — coba satu per satu
  const candidates = [];

  // LID format dulu (Baileys 7)
  if (resolvedRaw && resolvedRaw !== userJid) {
    candidates.push(() => sock.profilePictureUrl(resolvedRaw, 'image'));
    candidates.push(() => sock.profilePictureUrl(resolvedRaw, 'preview'));
  }

  // Format nomor telepon
  if (userJid) {
    candidates.push(() => sock.profilePictureUrl(userJid, 'image'));
    candidates.push(() => sock.profilePictureUrl(userJid, 'preview'));
  }

  for (const attempt of candidates) {
    try {
      const url = await attempt();
      if (url) return url;
    } catch (_) {
      // Lanjut ke kandidat berikutnya
    }
  }

  // Fallback: gradient wallpaper cantik (BUKAN foto grup)
  return 'https://images.unsplash.com/photo-1557683316-973673baf926?q=80&w=1000&auto=format&fit=crop';
}

async function info(ctx) {
  if (!ctx.isGroup) {
    await ctx.send(
      `┏━━〔 ℹ️ INFO BOT 〕━━┓\n` +
      `┗━━━━━━━━━━━━━━━━━━┛\n` +
      `📌 Command info grup hanya tersedia saat dipakai di grup.\n` +
      `💡 Gunakan command ini di grup untuk melihat detail metadata grup.`
    );
    return;
  }

  try {
    const meta = await ctx.sock.groupMetadata(ctx.from);
    const owner = meta.owner || 'tidak diketahui';
    const created = meta.creation
      ? formatDateTime(new Date(Number(meta.creation) * 1000).toISOString())
      : 'tidak diketahui';
    const adminCount = (meta.participants || []).filter(
      (p) => p.admin === 'admin' || p.admin === 'superadmin'
    ).length;

    let invite = 'tidak tersedia';
    try {
      const code = await ctx.sock.groupInviteCode(ctx.from);
      if (code) invite = `https://chat.whatsapp.com/${code}`;
    } catch {
      invite = 'tidak tersedia';
    }

    await ctx.send(
      `┏━━〔 📌 INFO GRUP 〕━━┓\n` +
      `┃ ✦ Detail Grup WhatsApp\n` +
      `┗━━━━━━━━━━━━━━━━━━┛\n\n` +
      `📛 Nama Group : ${meta.subject || 'tidak diketahui'}\n` +
      `🔗 Link Group : ${invite}\n` +
      `🆔 ID Group : ${ctx.from}\n` +
      `👑 Owner Group : ${owner}\n` +
      `📅 Tanggal Dibuat : ${created}\n` +
      `👥 Total Member : ${(meta.participants || []).length}\n` +
      `🛡️ Jumlah Admin : ${adminCount}\n\n` +
      `✅ Gunakan info ini dengan bijak.`
    );
  } catch {
    await ctx.send(`❌ ${sans('Gagal mengambil info grup. Coba lagi beberapa saat.')}`);
  }
}

// ---------------------------------------------------------------
// welcomeNewMembers
//
// Dipanggil dari bindMessageEvents saat event group-participants.update
// dengan action === 'add'.
//
// Participant JID dari update bisa berupa:
//   - string JID langsung: "628xxx@s.whatsapp.net"
//   - object: { id: "628xxx@s.whatsapp.net", ... }
//
// toMentionJid() akan normalize keduanya ke format yang benar.
// renderMentionText() ganti @user → @628xxx dan isi mentions array.
// ---------------------------------------------------------------
async function welcomeNewMembers(sock, update) {
  const { id, participants = [], action } = update;

  logger.info({ id, action, count: participants.length }, '[welcome] group-participants.update event triggered');

  if (action !== 'add') return;
  if (!id || !id.endsWith('@g.us')) return;

  const setting = await groupSettingsRepository.get(id);
  logger.info({ id, setting }, '[welcome] checked group settings');

  if (!setting || Number(setting.welcome_enabled) !== 1) {
    logger.info({ id, welcome_enabled: setting?.welcome_enabled }, '[welcome] welcome is OFF for this group, skipping');
    return;
  }

  let meta;
  try {
    meta = await sock.groupMetadata(id);
  } catch (err) {
    logger.warn({ err, groupId: id }, '[welcome] gagal ambil groupMetadata');
    return;
  }
  const groupName = meta.subject || 'Group';

  for (const rawJid of participants) {
    const resolvedRaw = typeof rawJid === 'string' ? rawJid : (rawJid?.id || rawJid?.jid || '');

    // ── DEBUG: lihat format JID dan struktur metaParticipants ──
    logger.info({
      rawJid: JSON.stringify(rawJid),
      resolvedRaw,
      metaParticipantsSample: (meta.participants || []).slice(0, 3).map(p => ({
        id: p?.id, jid: p?.jid, lid: p?.lid, name: p?.name, pushName: p?.pushName
      }))
    }, '[welcome][DEBUG] participant raw data');
    // ─────────────────────────────────────────────────────────────

    let userJid = toMentionJid(resolvedRaw);
    if (!userJid) {
      logger.warn({ rawJid, resolvedRaw }, '[welcome] tidak bisa resolve JID participant, skip');
      continue;
    }

    const cleanNum = userJid.split('@')[0].replace(/[^0-9]/g, '');
    if (!cleanNum) continue;
    userJid = `${cleanNum}@s.whatsapp.net`;

    // ── Cari nama tampilan ──────────────────────────────────────────
    // Prioritas: 1) pushName dari groupMetadata  2) DB contacts (pakai LID asli)
    let displayName = null;

    // 1) Cari di participants groupMetadata
    const metaParticipant = (meta.participants || []).find(p => {
      const pId = typeof p === 'string' ? p : (p?.id || p?.jid || p?.lid || '');
      return pId === resolvedRaw || pId === userJid;
    });
    if (metaParticipant) {
      displayName = metaParticipant.pushName || metaParticipant.name || null;
    }

    // 2) Fallback ke DB contacts — coba dengan JID LID asli
    if (!displayName) {
      displayName = await contactRepository.getName(resolvedRaw);
    }

    // 3) Fallback ke DB contacts — coba dengan JID telepon
    if (!displayName) {
      displayName = await contactRepository.getName(userJid);
    }

    if (displayName) {
      displayName = displayName.trim();
    }

    const textTemplate =
      setting.welcome_message ||
      'Halo @user\nSelamat datang di grup *{group}* ✨\n\nSemoga betah di sini, jangan lupa baca deskripsi grup dan ikuti aturan yang berlaku yaa.';

    const bodyRaw = textTemplate.replaceAll('{group}', groupName);

    // ── Build mention ───────────────────────────────────────────────
    // Untuk mendapatkan format tag/mention biru/hijau WhatsApp yang bisa diklik:
    // Teks di WhatsApp HARUS berupa @nomor (contoh: @6285882846665).
    // WhatsApp client di HP penerima akan otomatis mengubah @nomor tersebut
    // menjadi @NamaKontak (misal @Karlina Wulan atau @Dits) yang berwarna hijau/biru.
    const renderedText = bodyRaw.replaceAll('@user', `@${cleanNum}`);

    // Mention JID: masukkan baik phone JID dan LID JID (Baileys 7) ke array mentions
    const mentionJids = [...new Set([userJid, resolvedRaw].filter(Boolean))];
    // ───────────────────────────────────────────────────────────────

    logger.info(
      {
        groupId: id,
        groupName,
        resolvedRaw,
        userJid,
        displayName,
        renderedText,
        mentionJids
      },
      '[welcome] sending welcome message'
    );

    const caption =
      `┏━━〔 👋 SELAMAT DATANG 〕━━┓\n` +
      `┗━━━━━━━━━━━━━━━━━━━━┛\n\n` +
      `${renderedText}\n\n` +
      `🛍️ *Ketik "list" untuk melihat daftar produk & price list kami!*`;

    // Foto profil user (LID dulu, lalu nomor) → fallback gradient wallpaper (bukan foto grup)
    const ppUrl = await getProfilePictureUrl(sock, resolvedRaw, userJid);
    const imageObj = { url: ppUrl };

    try {
      await sock.sendMessage(id, {
        image: imageObj,
        caption,
        mentions: mentionJids
      });
      logger.info({ groupId: id, resolvedRaw, userJid, displayName, image: ppUrl }, '[welcome] sent OK');
    } catch (sendErr) {
      logger.error({ err: sendErr.message, groupId: id, resolvedRaw, userJid }, '[welcome] gagal mengirim pesan welcome');
    }
  }
}

module.exports = { info, welcomeNewMembers };

