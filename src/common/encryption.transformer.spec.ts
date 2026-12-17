import { EncryptionTransformer } from './encryption.transformer';

describe('EncryptionTransformer (#957)', () => {
  const ORIGINAL_KEY = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  });

  afterAll(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = ORIGINAL_KEY;
  });

  it('encrypts and decrypts values cleanly', () => {
    const transformer = new EncryptionTransformer();
    const cipher = transformer.to('gho_test_secret_token');
    expect(cipher?.split(':')).toHaveLength(3);
    expect(transformer.from(cipher!)).toBe('gho_test_secret_token');
  });

  it('allows known legacy plaintext OAuth tokens when migration fallback is enabled', () => {
    const transformer = new EncryptionTransformer(true);
    expect(transformer.from('gho_legacytoken123')).toBe('gho_legacytoken123');
  });

  it('throws on malformed or corrupted ciphertext instead of returning raw value', () => {
    const transformer = new EncryptionTransformer(true);
    expect(() => transformer.from('corrupted:not-valid')).toThrow(/Malformed encrypted/);
    expect(() => transformer.from('badiv:badtag:badcipher')).toThrow(/Malformed encrypted/);
  });
});
