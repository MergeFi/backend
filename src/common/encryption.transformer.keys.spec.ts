// The transformer caches the key on first use, so each case loads a fresh module.
type Transformer = import('./encryption.transformer').EncryptionTransformer;

const VALID_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function loadTransformer(allowLegacy = true): Transformer {
  let mod!: typeof import('./encryption.transformer');
  jest.isolateModules(() => {
    mod = require('./encryption.transformer');
  });
  return new mod.EncryptionTransformer(allowLegacy);
}

describe('EncryptionTransformer key handling and edge cases (#996)', () => {
  const ORIGINAL_KEY = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = VALID_KEY;
  });

  afterAll(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = ORIGINAL_KEY;
  });

  it('throws when ENCRYPTION_KEY is unset, with no default key', () => {
    delete process.env.ENCRYPTION_KEY;
    expect(() => loadTransformer().to('secret')).toThrow(/ENCRYPTION_KEY must be set/);
  });

  it('throws when ENCRYPTION_KEY is not 64 hex characters', () => {
    process.env.ENCRYPTION_KEY = 'abcd';
    expect(() => loadTransformer().to('secret')).toThrow(/64 hex characters/);
    process.env.ENCRYPTION_KEY = 'z'.repeat(64);
    expect(() => loadTransformer().to('secret')).toThrow(/64 hex characters/);
  });

  it('returns null for null and empty values without touching the key', () => {
    delete process.env.ENCRYPTION_KEY;
    const transformer = loadTransformer();
    expect(transformer.to(null)).toBeNull();
    expect(transformer.to('')).toBeNull();
    expect(transformer.from(null)).toBeNull();
    expect(transformer.from('')).toBeNull();
  });

  it('uses a fresh IV, so encrypting the same value twice gives different ciphertext', () => {
    const transformer = loadTransformer();
    const a = transformer.to('gho_same_value');
    const b = transformer.to('gho_same_value');
    expect(a).not.toEqual(b);
    expect(transformer.from(a!)).toBe('gho_same_value');
    expect(transformer.from(b!)).toBe('gho_same_value');
  });

  it('does not leave the plaintext visible in the stored value', () => {
    const cipher = loadTransformer().to('gho_visible_plaintext');
    expect(cipher).not.toContain('gho_visible_plaintext');
  });

  it('rejects ciphertext whose auth tag was altered (GCM integrity)', () => {
    const transformer = loadTransformer();
    const [iv, tag, data] = transformer.to('gho_integrity')!.split(':');
    const flippedTag = (tag[0] === '0' ? '1' : '0') + tag.slice(1);
    expect(() => transformer.from(`${iv}:${flippedTag}:${data}`)).toThrow();
  });

  it('rejects ciphertext whose body was altered', () => {
    const transformer = loadTransformer();
    const [iv, tag, data] = transformer.to('gho_integrity')!.split(':');
    const flippedData = (data[0] === '0' ? '1' : '0') + data.slice(1);
    expect(() => transformer.from(`${iv}:${tag}:${flippedData}`)).toThrow();
  });

  it('fails to decrypt when the key has been rotated', () => {
    const cipher = loadTransformer().to('gho_rotated');
    process.env.ENCRYPTION_KEY = 'f'.repeat(64);
    expect(() => loadTransformer().from(cipher!)).toThrow();
  });

  it('refuses legacy plaintext tokens when the fallback is disabled', () => {
    const transformer = loadTransformer(false);
    expect(() => transformer.from('gho_legacytoken123')).toThrow(/Malformed encrypted/);
  });
});
