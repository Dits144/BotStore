'use strict';
/**
 * ratingRepository.js — CRUD & statistik untuk rating / testimoni pelanggan
 */
const { connectDatabase } = require('../database/connection');

module.exports = {
  /**
   * Simpan rating baru
   */
  async create({ customerJid, customerName = '', rating, comment = '' }) {
    const db = await connectDatabase();
    const now = new Date().toISOString();
    const result = await db.run(
      `INSERT INTO ratings (customer_jid, customer_name, rating, comment, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [customerJid, customerName, rating, comment, now]
    );
    return result.lastID;
  },

  /**
   * Ambil daftar rating terbaru
   */
  async getAll(limit = 50, offset = 0) {
    const db = await connectDatabase();
    return db.all(
      `SELECT * FROM ratings ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );
  },

  /**
   * Ambil statistik rating rata-rata & jumlah ulasan
   */
  async getSummary() {
    const db = await connectDatabase();
    const row = await db.get(
      `SELECT 
         COUNT(*) as total_reviews,
         COALESCE(AVG(rating), 0) as average_rating,
         SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END) as star_5,
         SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END) as star_4,
         SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END) as star_3,
         SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END) as star_2,
         SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) as star_1
       FROM ratings`
    );
    const total = row ? row.total_reviews : 0;
    const avg = row && total > 0 ? parseFloat(Number(row.average_rating).toFixed(1)) : 5.0;
    return {
      total_reviews: total,
      average_rating: avg,
      star_5: row ? row.star_5 || 0 : 0,
      star_4: row ? row.star_4 || 0 : 0,
      star_3: row ? row.star_3 || 0 : 0,
      star_2: row ? row.star_2 || 0 : 0,
      star_1: row ? row.star_1 || 0 : 0,
    };
  }
};
