'use strict';
/**
 * decrypt_backup.js — CLI Script untuk Mendekripsi Backup Database (.enc) kembali ke SQLite (.sqlite)
 * Penggunaan: node scripts/decrypt_backup.js [path_file_enc] [path_file_output]
 * Contoh: node scripts/decrypt_backup.js backups/botstore.db.enc restored_botstore.sqlite
 */
const fs = require('fs');
const path = require('path');
const { decryptBuffer } = require('../src/services/backupService');

const args = process.argv.slice(2);
const inputFile = args[0] || 'backups/botstore.db.enc';
const outputFile = args[1] || 'restored_database.sqlite';

try {
  const absInput = path.resolve(inputFile);
  const absOutput = path.resolve(outputFile);

  if (!fs.existsSync(absInput)) {
    console.error(`❌ File terenkripsi '${absInput}' tidak ditemukan.`);
    process.exit(1);
  }

  console.log(`🔓 Mendekripsi '${absInput}' -> '${absOutput}'...`);
  const encryptedBuf = fs.readFileSync(absInput);
  const decryptedBuf = decryptBuffer(encryptedBuf);

  fs.writeFileSync(absOutput, decryptedBuf);
  console.log(`✅ Dekripsi sukses! File SQLite hasil dekripsi disimpan di: ${absOutput}`);
} catch (err) {
  console.error(`❌ Gagal mendekripsi file:`, err.message);
  process.exit(1);
}
