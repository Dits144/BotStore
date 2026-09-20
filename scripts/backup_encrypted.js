'use strict';
/**
 * backup_encrypted.js — CLI Script untuk memicu Backup Database Terenkripsi AES-256
 * Penggunaan: node scripts/backup_encrypted.js
 */
const { runEncryptedBackup } = require('../src/services/backupService');

console.log('🔒 Memulai backup database terenkripsi AES-256 (BotStore & BotUang)...');

runEncryptedBackup()
  .then((results) => {
    console.log('✅ Hasil Backup:', JSON.stringify(results, null, 2));
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ Error saat backup:', err);
    process.exit(1);
  });
