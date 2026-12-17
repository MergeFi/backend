import { createHmac } from 'crypto';
import { verifyGithubSignature } from './webhook-signature.util';

describe('verifyGithubSignature edge cases (#998)', () => {
  const secret = 'edge-secret';
  const body = '{"action":"opened"}';

  function sign(content: string | Buffer, key = secret): string {
    return `sha256=${createHmac('sha256', key).update(content).digest('hex')}`;
  }

  it('accepts a Buffer body with the same bytes as the signed string', () => {
    expect(verifyGithubSignature(secret, Buffer.from(body), sign(body))).toBe(true);
  });

  it('accepts a signature computed over an empty body', () => {
    expect(verifyGithubSignature(secret, '', sign(''))).toBe(true);
  });

  it('rejects an uppercase hex digest, since GitHub sends lowercase', () => {
    const upper = sign(body).toUpperCase().replace('SHA256=', 'sha256=');
    expect(verifyGithubSignature(secret, body, upper)).toBe(false);
  });

  it('rejects a signature without the sha256= prefix', () => {
    const bare = sign(body).replace('sha256=', '');
    expect(verifyGithubSignature(secret, body, bare)).toBe(false);
  });

  it('rejects a signature using another algorithm prefix', () => {
    const sha1Style = `sha1=${sign(body).slice('sha256='.length)}`;
    expect(verifyGithubSignature(secret, body, sha1Style)).toBe(false);
  });

  it('rejects a header with trailing whitespace', () => {
    expect(verifyGithubSignature(secret, body, `${sign(body)} `)).toBe(false);
  });

  it('does not throw on a multibyte header of a different length', () => {
    expect(() => verifyGithubSignature(secret, body, 'sha256=ünïcødé')).not.toThrow();
    expect(verifyGithubSignature(secret, body, 'sha256=ünïcødé')).toBe(false);
  });

  it('rejects a signature made with a secret that differs only by case', () => {
    expect(verifyGithubSignature(secret, body, sign(body, 'EDGE-SECRET'))).toBe(false);
  });
});
