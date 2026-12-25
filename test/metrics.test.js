import { describe, it, expect } from 'vitest';
import { metricsHandler } from '../src/metrics.js';

function createRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('metricsHandler auth', () => {
  const token = 'super-secret-token';

  it('accepts a lowercase bearer scheme with the correct token', async () => {
    const handler = metricsHandler({ token });
    const req = { headers: { authorization: `bearer ${token}` } };
    const res = createRes();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toBeDefined();
  });

  it('rejects an incorrect token', async () => {
    const handler = metricsHandler({ token });
    const req = { headers: { authorization: 'Bearer wrong-token' } };
    const res = createRes();

    await handler(req, res);

    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
  });
});
