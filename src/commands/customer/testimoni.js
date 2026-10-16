'use strict';
/**
 * src/commands/customer/testimoni.js
 * Handler untuk perintah testimoni / review / ulasan bot
 */
const ratingRepository = require('../../repositories/ratingRepository');
const { sans, bold } = require('../../utils/styledText');

async function handle(ctx) {
  try {
    const summary = await ratingRepository.getSummary();
    const reviews = await ratingRepository.getAll(5);

    const total = summary.total_reviews;
    const avg = summary.average_rating;

    // Render bar bintang
    const starsFull = Math.round(avg);
    const starString = '⭐'.repeat(starsFull);

    let text =
      `┏━━〔 ⭐ 𝗧𝗘𝗦𝗧𝗜𝗠𝗢𝗡𝗜 𝗣𝗘𝗟𝗔𝗡𝗚𝗚𝗔𝗡 〕━━┓\n` +
      `┃  𝓓𝓲𝓽𝓼𝓢𝓽𝓸𝓻𝓮 𝓒𝓾𝓼𝓽𝓸𝓶𝓮𝓻 𝓡𝓮𝓿𝓲𝓮𝔀𝓼\n` +
      `┗━━━━━━━━━━━━━━━━━━━━━━━━┛\n\n` +
      `📊 *RATING TOKO*: ${avg} / 5.0 ${starString}\n` +
      `👥 *Total Penilaian*: ${total} ulasan pelanggan\n\n` +
      `📈 *Rincian Bintang*:\n` +
      `• 5 ⭐ : ${summary.star_5} ulasan\n` +
      `• 4 ⭐ : ${summary.star_4} ulasan\n` +
      `• 3 ⭐ : ${summary.star_3} ulasan\n` +
      `• 2 ⭐ : ${summary.star_2} ulasan\n` +
      `• 1 ⭐ : ${summary.star_1} ulasan\n\n`;

    if (reviews && reviews.length > 0) {
      text += `💬 *Ulasan Terbaru*:\n`;
      for (const r of reviews) {
        const phone = r.customer_jid ? r.customer_jid.split('@')[0] : '';
        const maskedPhone = phone.length > 5 ? `${phone.slice(0, 4)}***${phone.slice(-3)}` : phone;
        const name = r.customer_name ? r.customer_name : maskedPhone;
        const stars = '⭐'.repeat(r.rating || 5);
        const dateStr = r.created_at ? r.created_at.slice(0, 10) : '';
        text += `• ${stars} oleh *${name}* (${dateStr})\n`;
      }
      text += `\n`;
    }

    text +=
      `───────────────────────\n` +
      `✨ *Kepercayaan & Kepuasan Pelanggan adalah Prioritas Utama DitsStore!*`;

    await ctx.reply(text);
  } catch (err) {
    await ctx.reply('⚠️ Gagal memuat ulasan pelanggan saat ini.');
  }
}

module.exports = { handle };
