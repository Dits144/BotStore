'use strict';

/**
 * backupService.js — System Backup Database Terenkripsi AES-256 (BotStore & BotUang)
 * Otomatis meng-copy, meng-enkripsi, dan meng-push file database ke GitHub secara berkala.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const logger = require('../config/logger');

// Kunci enkripsi default (bisa di-override via env ENCRYPTION_PASSPHRASE)
const PASSPHRASE = process.env.ENCRYPTION_PASSPHRASE || 'DitsStoreBotUangEncryptedBackup144Secret!';
const ALGORITHM = 'aes-256-cbc';
const SALT = Buffer.from('BotStoreBotUangSalt2026', 'utf-8');

/**
 * Enkripsi buffer/file menggunakan AES-256-CBC
 */
function encryptBuffer(buffer) {
  const key = crypto.scryptSync(PASSPHRASE, SALT, 32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
  // Simpan IV (16 bytes) di depan file terenkripsi
  return Buffer.concat([iv, encrypted]);
}

/**
 * Dekripsi buffer terenkripsi AES-256-CBC
 */
function decryptBuffer(encryptedBuffer) {
  const key = crypto.scryptSync(PASSPHRASE, SALT, 32);
  const iv = encryptedBuffer.subarray(0, 16);
  const ciphertext = encryptedBuffer.subarray(16);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Jalankan proses backup terenkripsi untuk BotStore & BotUang
 */
async function runEncryptedBackup() {
  logger.info('[backupService] Memulai proses backup database terenkripsi...');

  const rootDir = path.join(__dirname, '../../');
  const backupDir = path.join(rootDir, 'backups');

  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  // Daftar database target yang akan di-backup
  const targets = [
    {
      name: 'BotStore',
      src: path.join(rootDir, 'data/botstore.sqlite'),
      dest: path.join(backupDir, 'botstore.db.enc')
    },
    {
      name: 'BotUang',
      src: '/root/BotUang/db/finance.sqlite',
      dest: path.join(backupDir, 'botuang.db.enc')
    }
  ];

  const results = [];

  for (const t of targets) {
    try {
      if (fs.existsSync(t.src)) {
        const rawData = fs.readFileSync(t.src);
        const encrypted = encryptBuffer(rawData);
        fs.writeFileSync(t.dest, encrypted);
        const sizeKb = (encrypted.length / 1024).toFixed(2);
        logger.info({ name: t.name, dest: t.dest, sizeKb }, '[backupService] Enkripsi database sukses');
        results.push({ name: t.name, status: 'OK', sizeKb });
      } else {
        logger.warn({ name: t.name, src: t.src }, '[backupService] File database sumber tidak ditemukan');
        results.push({ name: t.name, status: 'NOT_FOUND' });
      }
    } catch (err) {
      logger.error({ name: t.name, err: err.message }, '[backupService] Gagal mem-backup database');
      results.push({ name: t.name, status: 'ERROR', error: err.message });
    }
  }

  // Coba Git Commit & Push jika di git repository
  try {
    const gitStatus = execSync('git status --porcelain', { cwd: rootDir, encoding: 'utf-8' });
    if (gitStatus.includes('backups/')) {
      logger.info('[backupService] Meng-push file backup terenkripsi ke GitHub...');
      execSync('git add backups/*.enc', { cwd: rootDir });
      execSync('git commit -m "chore(backup): auto weekly encrypted database backup [BotStore & BotUang]"', { cwd: rootDir });
      execSync('git push origin wa-store-web-integration', { cwd: rootDir });
      logger.info('[backupService] Git push backup sukses!');
    }
  } catch (gitErr) {
    logger.warn({ err: gitErr.message }, '[backupService] Git push diabaikan/gagal');
  }

  return results;
}

module.exports = { runEncryptedBackup, encryptBuffer, decryptBuffer };
