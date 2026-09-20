const { connectDatabase } = require('../database/connection');

module.exports = {
  async upsert(jid, name) {
    if (!jid || !name) return;
    const db = await connectDatabase();
    const now = new Date().toISOString();
    try {
      await db.run(
        `INSERT INTO contacts (jid, name, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET name = ?, updated_at = ?`,
        [jid, name, now, name, now]
      );
    } catch (err) {
      // Ignore database write failures for auxiliary names
    }
  },

  async getAll() {
    try {
      const db = await connectDatabase();
      return await db.all('SELECT jid, name FROM contacts');
    } catch (err) {
      return [];
    }
  },

  async getName(jid) {
    if (!jid) return null;
    try {
      const db = await connectDatabase();
      // Coba exact match dulu (mendukung @lid langsung)
      const exact = await db.get('SELECT name FROM contacts WHERE jid = ? AND name IS NOT NULL AND name != ""', [jid]);
      if (exact && exact.name) return exact.name.trim();

      // Fallback: cocokkan berdasarkan bagian numerik
      const cleanNum = jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
      if (!cleanNum) return null;

      const rows = await db.all('SELECT jid, name FROM contacts WHERE name IS NOT NULL AND name != ""');
      for (const row of rows) {
        const rowNum = row.jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        if (rowNum === cleanNum) {
          return row.name.trim();
        }
      }
    } catch (err) {
      // Ignore DB errors
    }
    return null;
  }
};
