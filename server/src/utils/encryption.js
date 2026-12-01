const crypto = require('crypto');

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits for GCM
const TAG_LENGTH = 16; // 128 bits for GCM
const SALT_LENGTH = 16;

/**
 * Derive a 256-bit key from ENCRYPTION_KEY using PBKDF2.
 * Falls back to using the raw key (hashed) if ENCRYPTION_KEY is set.
 */
function deriveKey() {
  if (!ENCRYPTION_KEY) {
    throw new Error('ENCRYPTION_KEY environment variable is not set — credential encryption requires it');
  }
  return crypto.scryptSync(ENCRYPTION_KEY, 'dataanalyst-pro-v2', 32);
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 * Returns: base64(salt + iv + authTag + ciphertext)
 */
function encrypt(plaintext) {
  if (!plaintext) return plaintext;
  const key = deriveKey();
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from('dataanalyst-pro', 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([salt, iv, authTag, ciphertext]).toString('base64');
}

/**
 * Decrypt a ciphertext string produced by encrypt().
 * Returns: plaintext string, or null if decryption fails.
 */
function decrypt(ciphertextB64) {
  if (!ciphertextB64) return ciphertextB64;
  try {
    const key = deriveKey();
    const data = Buffer.from(ciphertextB64, 'base64');
    const salt = data.subarray(0, SALT_LENGTH);
    const iv = data.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
    const authTag = data.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
    const encrypted = data.subarray(SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(Buffer.from('dataanalyst-pro', 'utf8'));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (e) {
    return null;
  }
}

/**
 * Check if encryption is available (ENCRYPTION_KEY set).
 */
function isEnabled() {
  return !!ENCRYPTION_KEY;
}

module.exports = { encrypt, decrypt, isEnabled };
