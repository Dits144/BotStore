function normalizeUserJid(input = '') {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return '';

  let user = raw;
  if (raw.includes('@')) user = raw.split('@')[0];
  user = user.split(':')[0].split('.')[0].replace(/[^0-9]/g, '');
  if (!user) return '';

  if (raw.endsWith('@lid')) {
    return `${user}@lid`;
  }
  return `${user}@s.whatsapp.net`;
}

function normalizeGroupJid(input = '') {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return '';
  const user = raw.split('@')[0].replace(/[^0-9-]/g, '');
  if (!user) return '';
  return `${user}@g.us`;
}

function normalizeAnyJid(input = '') {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.endsWith('@g.us')) return normalizeGroupJid(raw);
  return normalizeUserJid(raw);
}

function getChatJid(msg = {}) {
  return normalizeAnyJid(msg?.key?.remoteJid || '');
}

function getSenderJid(msg = {}) {
  const key = msg.key || {};
  const chatJid = String(key.remoteJid || '').trim().toLowerCase();

  if (chatJid.endsWith('@g.us')) {
    const participant =
      key.participant ||
      msg.message?.extendedTextMessage?.contextInfo?.participant ||
      msg.message?.imageMessage?.contextInfo?.participant ||
      msg.message?.videoMessage?.contextInfo?.participant ||
      msg.message?.documentMessage?.contextInfo?.participant ||
      '';
    return normalizeUserJid(participant);
  }

  return normalizeUserJid(chatJid);
}

function jidToPhone(jid = '') {
  return normalizeUserJid(jid).split('@')[0] || '-';
}

function extractJidDigits(input = '') {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const local = raw.includes('@') ? raw.split('@')[0] : raw;
  return local.split(':')[0].split('.')[0].replace(/[^0-9]/g, '');
}

function buildCanonicalMemberId({ phoneJid = '', lidJid = '', fallbackJid = '' } = {}) {
  const cleanPhone = normalizeUserJid(phoneJid);
  if (cleanPhone.endsWith('@s.whatsapp.net')) {
    const digits = extractJidDigits(cleanPhone);
    if (digits) return `pn:${digits}`;
  }

  const cleanFallback = normalizeUserJid(fallbackJid);
  if (cleanFallback.endsWith('@s.whatsapp.net')) {
    const digits = extractJidDigits(cleanFallback);
    if (digits) return `pn:${digits}`;
  }

  const cleanLid = normalizeUserJid(lidJid || fallbackJid);
  const lidDigits = extractJidDigits(cleanLid);
  if (lidDigits) return `lid:${lidDigits}`;

  return '';
}

function maskPhoneNumber(input = '') {
  const digits = extractJidDigits(input);
  if (!digits) return '***';
  if (digits.length <= 5) return `${digits.slice(0, 2)}***`;
  const prefix = digits.slice(0, 4);
  const suffix = digits.slice(-3);
  return `+${prefix}${'*'.repeat(Math.max(3, digits.length - 7))}${suffix}`;
}

function getBotJids(sock) {
  const jids = new Set();
  
  // 1. Phone number based
  const id = sock?.user?.id || sock?.user?.jid || sock?.authState?.creds?.me?.id || '';
  if (id) {
    jids.add(normalizeUserJid(id));
  }
  
  // 2. LID based (WhatsApp LID system)
  const lid = sock?.user?.lid || sock?.authState?.creds?.me?.lid || '';
  if (lid) {
    jids.add(normalizeUserJid(lid));
  }
  
  return Array.from(jids).filter(Boolean);
}

module.exports = {
  normalizeUserJid,
  normalizeGroupJid,
  normalizeAnyJid,
  getSenderJid,
  getChatJid,
  jidToPhone,
  extractJidDigits,
  buildCanonicalMemberId,
  maskPhoneNumber,
  getBotJids,
  // backward compatibility aliases
  normalizeJid: normalizeAnyJid,
  toMentionJid: normalizeUserJid,
  toPhoneNumber: jidToPhone
};
