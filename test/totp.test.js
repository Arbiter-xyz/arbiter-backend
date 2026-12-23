import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateTotp, verifyTotp } from '../src/totp.js';
import { validateBase32Secret } from '../src/config.js';

// RFC 6238 Appendix B SHA-1 test vectors. The RFC uses the ASCII secret
// "12345678901234567890" (20 bytes); its base32 encoding is the value below.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

// RFC 6238 vectors are 8-digit codes; totp.js emits 6-digit codes, so we
// compare the trailing 6 digits of each RFC value.
const RFC_VECTORS = [
  { t: 59, code: '287082' },
  { t: 1111111109, code: '081804' },
  { t: 1111111111, code: '050471' },
  { t: 1234567890, code: '005924' },
  { t: 2000000000, code: '279037' },
  { t: 20000000000, code: '353130' },
];

describe('totp.js RFC 6238 vectors', () => {
  for (const { t, code } of RFC_VECTORS) {
    it(`matches RFC 6238 SHA-1 vector at T=${t}`, () => {
      assert.equal(generateTotp(RFC_SECRET, t * 1000), code);
      assert.equal(verifyTotp(RFC_SECRET, code, t * 1000), true);
    });
  }
});

describe('totp.js window handling', () => {
  const t = 1111111109;
  const code = '081804';

  it('accepts the current step', () => {
    assert.equal(verifyTotp(RFC_SECRET, code, t * 1000), true);
  });

  it('accepts the previous step (window -1)', () => {
    assert.equal(verifyTotp(RFC_SECRET, code, (t + 30) * 1000), true);
  });

  it('accepts the next step (window +1)', () => {
    assert.equal(verifyTotp(RFC_SECRET, code, (t - 30) * 1000), true);
  });

  it('rejects codes outside the window', () => {
    assert.equal(verifyTotp(RFC_SECRET, code, (t + 60) * 1000), false);
    assert.equal(verifyTotp(RFC_SECRET, code, (t - 60) * 1000), false);
  });
});

describe('totp.js invalid secret handling', () => {
  it('returns false for an invalid base32 secret', () => {
    assert.equal(verifyTotp('not-base32!', '123456'), false);
  });
});

describe('config ADMIN_TOTP_SECRET validation', () => {
  it('accepts a valid base32 secret', () => {
    assert.equal(validateBase32Secret('ADMIN_TOTP_SECRET', RFC_SECRET), RFC_SECRET);
  });

  it('rejects an invalid base32 secret with a clear error', () => {
    assert.throws(
      () => validateBase32Secret('ADMIN_TOTP_SECRET', 'not-base32!'),
      /ADMIN_TOTP_SECRET must be a valid base32 secret/,
    );
  });
});
