import { Logger } from '@nestjs/common';
import { ValueTransformer } from 'typeorm';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const logger = new Logger('EncryptionTransformer');

let cachedKey: Buffer | null = null;

/**
 * The 32-byte AES key, validated on first use. A bad or missing key throws
 * here rather than letting values be written unencrypted (#783).
 */
function encryptionKey(): Buffer {
  if (cachedKey) return cachedKey;
  // There is no default key. A key committed to the repository is public, so an unset key must fail
  // closed in every environment, not only in production (#782).
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex) {
    throw new Error('ENCRYPTION_KEY must be set; there is no default encryption key');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
  }
  cachedKey = Buffer.from(hex, 'hex');
  return cachedKey;
}

const LEGACY_PLAINTEXT_TOKEN_RE = /^(gh[opusr]_|github_pat_)[A-Za-z0-9_]+$/;
const HEX_IV_RE = /^[0-9a-fA-F]{24}$/;
const HEX_TAG_RE = /^[0-9a-fA-F]{32}$/;
const HEX_CIPHER_RE = /^[0-9a-fA-F]+$/;

export class EncryptionTransformer implements ValueTransformer {
  constructor(private readonly allowLegacyPlaintext = true) {}

  /** Encrypts on write. Any failure throws, so a secret is never stored in plaintext. */
  to(value: string | null): string | null {
    if (!value) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
    let encrypted = cipher.update(value, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
  }

  /**
   * Decrypts on read. Rejects malformed/corrupted ciphertext rather than
   * returning raw input silently, while still permitting known legacy
   * pre-encryption OAuth token rows when enabled (#957).
   */
  from(value: string | null): string | null {
    if (!value) return null;
    const parts = value.split(':');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      if (this.allowLegacyPlaintext && LEGACY_PLAINTEXT_TOKEN_RE.test(value)) {
        logger.warn('Encrypted column holds a legacy pre-encryption OAuth token');
        return value;
      }
      logger.error('Encrypted column holds malformed ciphertext (expected iv:tag:ciphertext)');
      throw new Error('Malformed encrypted column value');
    }
    const [ivHex, authTagHex, encryptedDataHex] = parts;
    if (
      !HEX_IV_RE.test(ivHex) ||
      !HEX_TAG_RE.test(authTagHex) ||
      !HEX_CIPHER_RE.test(encryptedDataHex)
    ) {
      logger.error('Encrypted column contains invalid hex segments');
      throw new Error('Malformed encrypted column value');
    }
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        encryptionKey(),
        Buffer.from(ivHex, 'hex'),
      );
      decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
      let decrypted = decipher.update(encryptedDataHex, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (err) {
      logger.error('Failed to decrypt column value; check ENCRYPTION_KEY and key rotation');
      throw err;
    }
  }
}
