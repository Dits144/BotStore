const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const contactRepository = require('../repositories/contactRepository');
const { extractJidDigits } = require('./jid');

/**
 * Populate name lookup entries across full JID, numeric digits, @s.whatsapp.net, and @lid keys.
 */
function addNameKey(map, jidOrDigits, rawName) {
  const cleanName = String(rawName || '').trim();
  if (!cleanName || /^\d+$/.test(cleanName)) return;

  const rawKey = String(jidOrDigits || '').trim().toLowerCase();
  if (rawKey) {
    if (!map.has(rawKey)) map.set(rawKey, cleanName);
  }

  const digits = extractJidDigits(jidOrDigits);
  if (digits) {
    if (!map.has(digits)) map.set(digits, cleanName);
    if (!map.has(`${digits}@s.whatsapp.net`)) map.set(`${digits}@s.whatsapp.net`, cleanName);
    if (!map.has(`${digits}@lid`)) map.set(`${digits}@lid`, cleanName);
  }
}

/**
 * Resolve customer display names and real phone numbers for a group's leaderboard
 * using contacts, ratings, giveaway snapshots, sock.store.contacts, and live groupMetadata.
 */
async function resolveGroupContactDirectory(db, sock, groupToken) {
  const nameMap = new Map();
  const lidToPhoneMap = new Map();
  const phoneToLidMap = new Map();

  // Seed main owner LID -> PN bridge from env config
  if (config.mainOwnerLid && config.mainOwnerJid) {
    const ownerLidDigits = extractJidDigits(config.mainOwnerLid);
    const ownerPnDigits = extractJidDigits(config.mainOwnerJid);
    if (ownerLidDigits && ownerPnDigits) {
      lidToPhoneMap.set(ownerLidDigits, ownerPnDigits);
      lidToPhoneMap.set(`${ownerLidDigits}@lid`, ownerPnDigits);
      phoneToLidMap.set(ownerPnDigits, ownerLidDigits);
    }
  }

  // Read Baileys persisted lid-mapping-*_reverse.json files if present
  try {
    if (config.sessionsPath && fs.existsSync(config.sessionsPath)) {
      const files = fs.readdirSync(config.sessionsPath);
      for (const file of files) {
        const match = file.match(/^lid-mapping-(\d+)_reverse\.json$/);
        if (!match) continue;
        try {
          const raw = fs.readFileSync(path.join(config.sessionsPath, file), 'utf8');
          const parsed = JSON.parse(raw);
          const pnDigits = extractJidDigits(typeof parsed === 'string' ? parsed : parsed?.pn || '');
          if (pnDigits) {
            lidToPhoneMap.set(match[1], pnDigits);
            lidToPhoneMap.set(`${match[1]}@lid`, pnDigits);
            phoneToLidMap.set(pnDigits, match[1]);
          }
        } catch (_) {}
      }
    }
  } catch (_) {}

  // 1. Live Baileys groupMetadata (highest accuracy for current participants)
  if (sock?.user && groupToken) {
    try {
      const meta = await sock.groupMetadata(groupToken);
      for (const p of meta?.participants || []) {
        const phoneJid = p.phoneNumber || (p.id?.endsWith('@s.whatsapp.net') ? p.id : '');
        const lidJid = p.id?.endsWith('@lid') ? p.id : (p.lid || '');
        const phoneDigits = extractJidDigits(phoneJid);
        const lidDigits = extractJidDigits(lidJid);

        if (lidDigits && phoneDigits) {
          lidToPhoneMap.set(lidDigits, phoneDigits);
          lidToPhoneMap.set(`${lidDigits}@lid`, phoneDigits);
          phoneToLidMap.set(phoneDigits, lidDigits);
        }

        const liveName =
          p.pushName ||
          p.notify ||
          p.name ||
          (phoneJid && sock.store?.contacts?.[phoneJid]?.name) ||
          (phoneJid && sock.store?.contacts?.[phoneJid]?.notify) ||
          (lidJid && sock.store?.contacts?.[lidJid]?.name) ||
          (lidJid && sock.store?.contacts?.[lidJid]?.notify) ||
          (p.id && sock.store?.contacts?.[p.id]?.name) ||
          (p.id && sock.store?.contacts?.[p.id]?.notify) ||
          '';

        if (liveName) {
          if (p.id) addNameKey(nameMap, p.id, liveName);
          if (phoneJid) addNameKey(nameMap, phoneJid, liveName);
          if (lidJid) addNameKey(nameMap, lidJid, liveName);
          // Persist newly discovered participant names into SQLite contacts asynchronously
          if (p.id) contactRepository.upsert(p.id, liveName).catch(() => {});
          if (phoneJid) contactRepository.upsert(phoneJid, liveName).catch(() => {});
        }
      }
    } catch (_) {
      // Group metadata unavailable if offline/disconnected; continue with DB sources
    }
  }

  // 2. Database contacts table
  const contacts = await contactRepository.getAll();
  for (const c of contacts || []) {
    addNameKey(nameMap, c.jid, c.name);
  }

  // 3. In-memory Baileys store contacts
  if (sock?.store?.contacts) {
    for (const [jid, contact] of Object.entries(sock.store.contacts)) {
      const n = contact?.name || contact?.notify || contact?.verifiedName;
      if (n) addNameKey(nameMap, jid, n);
    }
  }

  // 4. Ratings table customer_name
  try {
    const ratingRows = await db.all(
      'SELECT customer_jid, customer_name FROM ratings WHERE customer_name IS NOT NULL AND customer_name != ""'
    );
    for (const r of ratingRows || []) {
      addNameKey(nameMap, r.customer_jid, r.customer_name);
    }
  } catch (_) {}

  // 5. Giveaway snapshot display names if available
  try {
    const snapRows = await db.all(
      `SELECT canonical_member_id, whatsapp_jid, whatsapp_lid, display_name
       FROM giveaway_eligible_members
       WHERE group_jid = ? AND display_name IS NOT NULL AND display_name != ''`,
      [groupToken]
    );
    for (const s of snapRows || []) {
      if (s.whatsapp_jid) addNameKey(nameMap, s.whatsapp_jid, s.display_name);
      if (s.whatsapp_lid) addNameKey(nameMap, s.whatsapp_lid, s.display_name);
      if (s.canonical_member_id) addNameKey(nameMap, s.canonical_member_id, s.display_name);
    }
  } catch (_) {}

  return { nameMap, lidToPhoneMap, phoneToLidMap };
}

function lookupCustomerIdentity(customerJid, { nameMap, lidToPhoneMap, phoneToLidMap }) {
  const rawJid = String(customerJid || '').trim();
  const digits = extractJidDigits(rawJid);
  const mappedPhone = lidToPhoneMap.get(rawJid.toLowerCase()) || lidToPhoneMap.get(digits) || '';
  const mappedLid = (phoneToLidMap && phoneToLidMap.get(digits)) || '';

  const customerName =
    nameMap.get(rawJid.toLowerCase()) ||
    nameMap.get(digits) ||
    (mappedPhone ? nameMap.get(mappedPhone) || nameMap.get(`${mappedPhone}@s.whatsapp.net`) : '') ||
    (mappedLid ? nameMap.get(mappedLid) || nameMap.get(`${mappedLid}@lid`) : '') ||
    null;

  return {
    phone: mappedPhone || digits || rawJid.split('@')[0],
    customerName,
  };
}

module.exports = {
  resolveGroupContactDirectory,
  lookupCustomerIdentity,
};
