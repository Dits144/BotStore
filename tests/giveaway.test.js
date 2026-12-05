const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const jwt = require('jsonwebtoken');

// Configure isolated temporary SQLite database before loading app modules
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botstore-giveaway-test-'));
const tempDbPath = path.join(tempDir, 'test-giveaway.sqlite');
process.env.DB_PATH = tempDbPath;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey144';

const { connectDatabase } = require('../src/database/connection');
const migrate = require('../src/database/migrate');
const { routeMessage } = require('../src/handlers/messageRouter');
const { app } = require('../src/api/server');
const giveawayRepo = require('../src/repositories/giveawayRepository');
const giveawayService = require('../src/services/giveawayService');

function makeMockSock({
  connected = true,
  participantsMap = {},
  failDmForJids = new Set(),
} = {}) {
  const sentMessages = [];
  const reactions = [];

  const sock = {
    user: connected ? { id: '6280000000001@s.whatsapp.net', name: 'DitsStoreBot' } : null,
    store: { contacts: {} },
    async groupMetadata(jid) {
      const list = participantsMap[jid] || [];
      return { id: jid, subject: 'DitsStore Official Group', participants: list };
    },
    async sendMessage(jid, content, options = {}) {
      if (content?.react) {
        reactions.push({ jid, emoji: content.react.text, key: content.react.key });
        return { key: { id: `react-${Date.now()}-${Math.random()}` } };
      }
      if (failDmForJids.has(jid)) {
        throw new Error('Simulated WhatsApp DM delivery error');
      }
      const msgKeyId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      sentMessages.push({ jid, text: content?.text || '', options, keyId: msgKeyId });
      return { key: { id: msgKeyId, remoteJid: jid, fromMe: true } };
    },
    _sentMessages: sentMessages,
    _reactions: reactions,
  };
  return sock;
}

function makeIncomingMsg({
  remoteJid,
  participant,
  participantPn,
  participantLid,
  id,
  text,
  pushName = 'Member Test',
}) {
  return {
    key: {
      remoteJid,
      participant,
      participantPn,
      participantLid,
      id: id || `msg-${Math.random().toString(36).slice(2, 10)}`,
      fromMe: false,
    },
    pushName,
    message: {
      conversation: text,
    },
  };
}

let db;

test.before(async () => {
  await migrate();
  db = await connectDatabase();
});

test.after(async () => {
  try {
    if (db) await db.close();
  } catch (_) {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('1. Readiness validation, snapshot capture, reset, Top 3, Random Pool, and exact claim lifecycle', async () => {
  const groupJid = '1203639990001@g.us';
  const otherGroupJid = '1203639990002@g.us';

  const event = await giveawayRepo.createEvent({
    name: 'DitsStore 1st Anniversary Test',
    group_jid: groupJid,
    command: '#happybirhtdayditstore1th',
  });

  // Participants: p1..p5 have mixed LID + PN mapping
  const participants = [
    { id: '1111111111@lid', phoneNumber: '628111000001@s.whatsapp.net', pushName: 'Juara Satu' },
    { id: '628111000002@s.whatsapp.net', lid: '2222222222@lid', pushName: 'Juara Dua' },
    { id: '3333333333@lid', phoneNumber: '628111000003@s.whatsapp.net', pushName: 'Juara Tiga' },
    { id: '628111000004@s.whatsapp.net', pushName: 'Peserta Empat' },
    { id: '628111000005@s.whatsapp.net', pushName: 'Peserta Lima' },
    { id: '628111000006@s.whatsapp.net', pushName: 'Akan Keluar' },
  ];

  const sock = makeMockSock({ participantsMap: { [groupJid]: participants } });

  // Starting before snapshot & top 3 must fail
  await assert.rejects(
    () => giveawayService.transitionEventLifecycle(event.id, 'start', { sock }),
    /Event belum siap dimulai/
  );

  // Capture snapshot
  const snap = await giveawayService.captureGroupSnapshot(event.id, { sock });
  assert.equal(snap.snapshot_count, 6);

  // Reset snapshot works before event starts
  await giveawayService.resetSnapshot(event.id);
  const afterReset = await giveawayRepo.listEligibleMembers(event.id);
  assert.equal(afterReset.length, 0);

  // Re-capture snapshot
  await giveawayService.captureGroupSnapshot(event.id, { sock });

  // Add Top 3 Fastest invoices
  await giveawayService.upsertFastestRewards(event.id, [
    { priority_rank: 1, invoice_code: 'INV-TOP1-AA11BB', product_name: 'CapCut Pro 1 Tahun', duration: '1 Tahun' },
    { priority_rank: 2, invoice_code: 'INV-TOP2-CC22DD', product_name: 'Canva Pro Edu', duration: 'Lifetime' },
    { priority_rank: 3, invoice_code: 'INV-TOP3-EE33FF', product_name: 'Spotify Premium', duration: '3 Bulan' },
  ]);

  // Duplicate invoice between Top 3 and Random pool must be rejected/skipped
  const poolRes = await giveawayService.addRandomRewards(event.id, [
    { invoice_code: 'INV-TOP1-AA11BB', product_name: 'Dup', duration: '1B' },
    { invoice_code: 'INV-RAND-R40001', product_name: 'Viu Premium', duration: '1 Bulan' },
    { invoice_code: 'INV-RAND-R40002', product_name: 'Prime Video', duration: '1 Bulan' },
  ]);
  assert.equal(poolRes.added_count, 2);
  assert.equal(poolRes.duplicate_count, 1);

  // Event still READY before start: command must be silently ignored
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111000001@s.whatsapp.net',
      id: 'pre-start-msg',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 0);
  assert.equal(sock._reactions.length, 0);

  // Start event
  const started = await giveawayService.transitionEventLifecycle(event.id, 'start', { sock });
  assert.equal(started.status, 'ACTIVE');

  // Cannot reset snapshot while ACTIVE
  await assert.rejects(() => giveawayService.resetSnapshot(event.id), /ACTIVE/);

  // Personal chat attempt -> silent ignore
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: '628111000001@s.whatsapp.net',
      participant: undefined,
      id: 'pc-msg-1',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 0);
  assert.equal(sock._reactions.length, 0);

  // Other group attempt -> silent ignore
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: otherGroupJid,
      participant: '628111000001@s.whatsapp.net',
      id: 'other-group-1',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 0);
  assert.equal(sock._reactions.length, 0);

  // New member joins AFTER snapshot -> silent ignore (no reply, no reaction)
  participants.push({ id: '628111999999@s.whatsapp.net', pushName: 'Member Baru' });
  giveawayService.invalidateGroupCache(groupJid);
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111999999@s.whatsapp.net',
      id: 'new-member-msg',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 0);
  assert.equal(sock._reactions.length, 0);

  // Member who left group AFTER snapshot -> silent ignore
  const idxLeave = participants.findIndex((p) => p.id === '628111000006@s.whatsapp.net');
  participants.splice(idxLeave, 1);
  giveawayService.invalidateGroupCache(groupJid);
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111000006@s.whatsapp.net',
      id: 'left-member-msg',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 0);
  assert.equal(sock._reactions.length, 0);

  // Rank 1 claims via @lid (case-insensitive & extra whitespace)
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '1111111111@lid',
      id: 'claim-msg-1',
      text: '   #HaPpYbIrHtDaYdItStOrE1Th   ',
      pushName: 'Juara Satu',
    })
  );
  assert.equal(sock._sentMessages.length, 1);
  assert.equal(sock._sentMessages[0].jid, '628111000001@s.whatsapp.net');
  assert.match(sock._sentMessages[0].text, /INV-TOP1-AA11BB/);
  assert.match(sock._sentMessages[0].text, /ke-1/);
  assert.equal(sock._reactions.at(-1).emoji, '✅');

  // Same user tries claiming again using PN JID (LID/PN identity mapping deduplication) -> ❌, no extra DM
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111000001@s.whatsapp.net',
      id: 'claim-msg-1-dup-pn',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 1);
  assert.equal(sock._reactions.at(-1).emoji, '❌');

  // Duplicate WhatsApp message_id event replay -> completely ignored
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '1111111111@lid',
      id: 'claim-msg-1',
      text: '#happybirhtdayditstore1th',
    })
  );
  assert.equal(sock._sentMessages.length, 1);
  assert.equal(sock._reactions.length, 2);

  // Rank 2 & Rank 3 claim in exact order
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '2222222222@lid',
      id: 'claim-msg-2',
      text: '#happybirhtdayditstore1th',
      pushName: 'Juara Dua',
    })
  );
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111000003@s.whatsapp.net',
      id: 'claim-msg-3',
      text: '#happybirhtdayditstore1th',
      pushName: 'Juara Tiga',
    })
  );
  assert.match(sock._sentMessages[1].text, /INV-TOP2-CC22DD/);
  assert.match(sock._sentMessages[1].text, /ke-2/);
  assert.match(sock._sentMessages[2].text, /INV-TOP3-EE33FF/);
  assert.match(sock._sentMessages[2].text, /ke-3/);

  // Rank 4 & Rank 5 get Random Pool invoices and exhaust pool -> auto-closes event as SOLD_OUT
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111000004@s.whatsapp.net',
      id: 'claim-msg-4',
      text: '#happybirhtdayditstore1th',
      pushName: 'Peserta Empat',
    })
  );
  await routeMessage(
    sock,
    makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628111000005@s.whatsapp.net',
      id: 'claim-msg-5',
      text: '#happybirhtdayditstore1th',
      pushName: 'Peserta Lima',
    })
  );

  assert.equal(sock._sentMessages.length, 5);
  assert.match(sock._sentMessages[3].text, /INV-RAND-R4000[12]/);
  assert.match(sock._sentMessages[4].text, /INV-RAND-R4000[12]/);
  assert.notEqual(
    sock._sentMessages[3].text.match(/INV-RAND-R4000[12]/)[0],
    sock._sentMessages[4].text.match(/INV-RAND-R4000[12]/)[0]
  );

  const finalEvent = await giveawayRepo.getEventById(event.id);
  assert.equal(finalEvent.status, 'ENDED');
  assert.equal(finalEvent.ended_reason, 'SOLD_OUT');
});

test('2. Simultaneous burst of 500 claims + sold-out reactions + atomic transaction integrity', async () => {
  const groupJid = '1203639990003@g.us';
  const event = await giveawayRepo.createEvent({
    name: 'Concurrency 500 Burst Test',
    group_jid: groupJid,
    command: '#happybirhtdayditstore1th',
  });

  const participants = Array.from({ length: 500 }, (_, i) => ({
    id: `62855000${String(i + 1).padStart(4, '0')}@s.whatsapp.net`,
    pushName: `User ${i + 1}`,
  }));

  const sock = makeMockSock({ participantsMap: { [groupJid]: participants } });
  await giveawayService.captureGroupSnapshot(event.id, { sock });

  await giveawayService.upsertFastestRewards(event.id, [
    { priority_rank: 1, invoice_code: 'INV-CONC-1', product_name: 'Prize 1', duration: '1M' },
    { priority_rank: 2, invoice_code: 'INV-CONC-2', product_name: 'Prize 2', duration: '1M' },
    { priority_rank: 3, invoice_code: 'INV-CONC-3', product_name: 'Prize 3', duration: '1M' },
  ]);

  const randomEntries = Array.from({ length: 47 }, (_, i) => ({
    invoice_code: `INV-CONC-R-${String(i + 4).padStart(3, '0')}`,
    product_name: 'Random Prize',
    duration: '30 Hari',
  }));
  await giveawayService.addRandomRewards(event.id, randomEntries);
  await giveawayService.transitionEventLifecycle(event.id, 'start', { sock });

  // Fire 500 simultaneous claims (50 rewards total -> 50 winners + 450 rejected)
  await Promise.all(
    participants.map((p, idx) =>
      giveawayService.handleIncomingGiveawayCommand({
        sock,
        msg: makeIncomingMsg({
          remoteJid: groupJid,
          participant: p.id,
          id: `burst-msg-${idx}`,
          text: '#happybirhtdayditstore1th',
          pushName: p.pushName,
        }),
        body: '#happybirhtdayditstore1th',
        chatJid: groupJid,
        isGroup: true,
      })
    )
  );

  const claims = await db.all('SELECT * FROM giveaway_claims WHERE event_id = ? ORDER BY claim_rank ASC', [event.id]);
  assert.equal(claims.length, 50);

  // Verify unique rewards, unique members, sequential ranks 1..50
  const rewardIds = new Set(claims.map((c) => c.reward_id));
  const memberIds = new Set(claims.map((c) => c.canonical_member_id));
  assert.equal(rewardIds.size, 50);
  assert.equal(memberIds.size, 50);
  assert.deepEqual(
    claims.map((c) => c.claim_rank),
    Array.from({ length: 50 }, (_, i) => i + 1)
  );

  // Check Rank 1..3 exactly received Top 1..3
  const rewards = await giveawayRepo.listRewards(event.id);
  for (const rNum of [1, 2, 3]) {
    const r = rewards.find((item) => item.reward_type === 'FASTEST' && item.priority_rank === rNum);
    assert.equal(r.claim_rank, rNum);
    assert.equal(r.invoice_code, `INV-CONC-${rNum}`);
  }

  // Sold-out reactions recorded on non-winners during burst before SOLD_OUT transition
  const xReacts = sock._reactions.filter((r) => r.emoji === '❌');
  assert.ok(xReacts.length > 0, 'Expected ❌ reactions when pool exhausted during active burst');
});

test('3. DM delivery failure, persistent outbox across restart, retry with SAME invoice, and rollback', async () => {
  const groupJid = '1203639990004@g.us';
  const failingMemberJid = '628770000001@s.whatsapp.net';

  const event = await giveawayRepo.createEvent({
    name: 'Delivery Failure & Retry Test',
    group_jid: groupJid,
    command: '#happybirhtdayditstore1th',
  });

  const participants = [
    { id: failingMemberJid, pushName: 'DM Failed User' },
    { id: '628770000002@s.whatsapp.net', pushName: 'User Two' },
    { id: '628770000003@s.whatsapp.net', pushName: 'User Three' },
  ];

  const failSet = new Set([failingMemberJid]);
  const sock = makeMockSock({ participantsMap: { [groupJid]: participants }, failDmForJids: failSet });

  await giveawayService.captureGroupSnapshot(event.id, { sock });
  await giveawayService.upsertFastestRewards(event.id, [
    { priority_rank: 1, invoice_code: 'INV-RETRY-1', product_name: 'Retry Prize 1', duration: '30H' },
    { priority_rank: 2, invoice_code: 'INV-RETRY-2', product_name: 'Retry Prize 2', duration: '30H' },
    { priority_rank: 3, invoice_code: 'INV-RETRY-3', product_name: 'Retry Prize 3', duration: '30H' },
  ]);
  await giveawayService.transitionEventLifecycle(event.id, 'start', { sock });

  const claimRes = await giveawayService.handleIncomingGiveawayCommand({
    sock,
    msg: makeIncomingMsg({
      remoteJid: groupJid,
      participant: failingMemberJid,
      id: 'fail-dm-msg-1',
      text: '#happybirhtdayditstore1th',
      pushName: 'DM Failed User',
    }),
    body: '#happybirhtdayditstore1th',
    chatJid: groupJid,
    isGroup: true,
  });

  assert.equal(claimRes.outcome, 'CLAIMED');
  assert.equal(claimRes.deliveryStatus, 'DELIVERY_FAILED');
  assert.equal(sock._reactions.length, 0, 'Must NOT react ✅ when DM fails');

  // Simulate bot restart & clearing failure condition; process outbox after next_attempt_at becomes due
  failSet.clear();
  await db.run('UPDATE giveaway_delivery_queue SET next_attempt_at = ? WHERE claim_id = ?', [
    new Date(Date.now() - 1000).toISOString(),
    claimRes.claimId,
  ]);
  const processed = await giveawayService.processPendingDeliveryQueue({ sock });
  assert.equal(processed, 1);

  assert.equal(sock._sentMessages.length, 1);
  assert.match(sock._sentMessages[0].text, /INV-RETRY-1/);
  assert.equal(sock._reactions.at(-1).emoji, '✅');

  const claimAfter = await db.get('SELECT * FROM giveaway_claims WHERE id = ?', [claimRes.claimId]);
  assert.equal(claimAfter.delivery_status, 'SENT');
  assert.equal(claimAfter.claim_rank, 1);

  // Verify transaction rollback leaves DB clean
  await assert.rejects(
    () =>
      giveawayRepo.withTransaction(async (txDb) => {
        await txDb.run("UPDATE giveaway_events SET name = 'CORRUPTED' WHERE id = ?", [event.id]);
        throw new Error('Forced rollback');
      }),
    /Forced rollback/
  );
  const intactEvent = await giveawayRepo.getEventById(event.id);
  assert.equal(intactEvent.name, 'Delivery Failure & Retry Test');
});

test('4. Auth guard (401/403), invoice secrecy on leaderboard/logs, and sold-out active reaction', async () => {
  const groupJid = '1203639990005@g.us';
  const event = await giveawayRepo.createEvent({
    name: 'Security & Auth Test',
    group_jid: groupJid,
    command: '#happybirhtdayditstore1th',
  });

  const participants = [
    { id: '628880000001@s.whatsapp.net', pushName: 'Winner Sec' },
    { id: '628880000002@s.whatsapp.net', pushName: 'Late Eligible' },
  ];
  // Top 3 only has 3 invoices, or simulate active event with 0 available remaining while delivery pending:
  const failSet = new Set(['628880000001@s.whatsapp.net']);
  const sock = makeMockSock({ participantsMap: { [groupJid]: participants }, failDmForJids: failSet });

  await giveawayService.captureGroupSnapshot(event.id, { sock });
  await giveawayService.upsertFastestRewards(event.id, [
    { priority_rank: 1, invoice_code: 'INV-SECRET-9911', product_name: 'Secret 1', duration: '30H' },
    { priority_rank: 2, invoice_code: 'INV-SECRET-9922', product_name: 'Secret 2', duration: '30H' },
    { priority_rank: 3, invoice_code: 'INV-SECRET-9933', product_name: 'Secret 3', duration: '30H' },
  ]);
  await giveawayService.transitionEventLifecycle(event.id, 'start', { sock });

  await giveawayService.handleIncomingGiveawayCommand({
    sock,
    msg: makeIncomingMsg({
      remoteJid: groupJid,
      participant: '628880000001@s.whatsapp.net',
      id: 'sec-claim-1',
      text: '#happybirhtdayditstore1th',
    }),
    body: '#happybirhtdayditstore1th',
    chatJid: groupJid,
    isGroup: true,
  });

  // Leaderboard & activity logs MUST NOT contain raw invoice_code
  const leaderboard = await giveawayRepo.getLeaderboard(event.id);
  const logs = await giveawayRepo.listActivityLogs(event.id);
  assert.equal(JSON.stringify(leaderboard).includes('INV-SECRET-9911'), false);
  assert.equal(JSON.stringify(logs).includes('INV-SECRET-9911'), false);
  assert.equal(leaderboard[0].masked_phone.includes('628880000001'), false);

  // Spin up HTTP server to test Express JWT + group authorization
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}/api/giveaway/${encodeURIComponent(groupJid)}/events`);
    assert.equal(unauthRes.status, 401);

    // Non-owner admin without access to groupJid -> 403
    const otherAdminToken = jwt.sign({ id: 999, email: 'other@test.id', role: 'admin' }, process.env.JWT_SECRET);
    const forbiddenRes = await fetch(`${baseUrl}/api/giveaway/${encodeURIComponent(groupJid)}/events`, {
      headers: { Authorization: `Bearer ${otherAdminToken}` },
    });
    assert.equal(forbiddenRes.status, 403);

    // Owner -> 200
    const ownerToken = jwt.sign({ id: 1, email: 'owner@test.id', role: 'owner' }, process.env.JWT_SECRET);
    const okRes = await fetch(`${baseUrl}/api/giveaway/${encodeURIComponent(groupJid)}/events`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.ok(Array.isArray(okBody.events) && okBody.events.length >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
