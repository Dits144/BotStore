const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botstore-cust-test-'));
process.env.DB_PATH = path.join(tempDir, 'test-cust.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey144';

const { connectDatabase } = require('../src/database/connection');
const migrate = require('../src/database/migrate');
const { app } = require('../src/api/server');
const customerRepository = require('../src/repositories/customerRepository');
const contactRepository = require('../src/repositories/contactRepository');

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

test('Customer Leaderboard resolves customerName from contacts & allows admin rename', async () => {
  const groupJid = '120363888111222@g.us';
  await customerRepository.addSuccessTransaction(groupJid, '162306948358214@lid');
  await customerRepository.addSuccessTransaction(groupJid, '162306948358214@lid');
  await contactRepository.upsert('162306948358214@lid', 'Raka Store');

  await customerRepository.addSuccessTransaction(groupJid, '90250634379371@lid');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = jwt.sign({ id: 1, email: 'owner@test.id', role: 'owner' }, process.env.JWT_SECRET);

  try {
    const res1 = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(groupJid)}/customers`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res1.status, 200);
    const list1 = await res1.json();
    assert.equal(list1.length, 2);
    assert.equal(list1[0].customerName, 'Raka Store');
    assert.equal(list1[0].totalTransactions, 2);
    assert.equal(list1[1].customerName, null);

    // Rename second customer via PUT /customers/name
    const putRes = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(groupJid)}/customers/name`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ customerJid: '90250634379371@lid', name: '@DinaVIP' }),
    });
    assert.equal(putRes.status, 200);

    const res2 = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(groupJid)}/customers`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const list2 = await res2.json();
    assert.equal(list2[1].customerName, 'DinaVIP');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
