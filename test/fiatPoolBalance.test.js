// Must be the FIRST import: sets the billing env vars config.js reads at
// load time, so isBillingConfigured() is true for this file (see the
// helper's own comment).
import './helpers/billing-test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getFiatPoolBalanceStroops, usdcBalanceToStroops } from '../src/billing.js';
import { config } from '../src/config.js';

// #644: the pool balance is the on-chain USDC trustline balance, not a
// `pool:<addr>` store key nothing ever wrote.
test('getFiatPoolBalanceStroops returns the on-chain USDC balance in stroops', async () => {
  let askedFor = null;
  const loadAccount = async (address) => {
    askedFor = address;
    return {
      balances: [
        { asset_type: 'native', balance: '12.5000000' },
        { asset_code: 'USDC', asset_issuer: 'GOTHERISSUER', balance: '999.0000000' },
        { asset_code: config.usdc.code, asset_issuer: config.usdc.issuer, balance: '123.4567890' },
      ],
    };
  };
  assert.equal(await getFiatPoolBalanceStroops({ loadAccount }), 1_234_567_890);
  assert.equal(askedFor, config.billing.fiatPoolAddress);
});

test('getFiatPoolBalanceStroops returns null (not 0) when Horizon fails', async () => {
  const loadAccount = async () => {
    throw new Error('horizon unavailable');
  };
  assert.equal(await getFiatPoolBalanceStroops({ loadAccount }), null);
});

test('getFiatPoolBalanceStroops returns 0 when the account has no USDC trustline', async () => {
  const loadAccount = async () => ({ balances: [{ asset_type: 'native', balance: '1.0000000' }] });
  assert.equal(await getFiatPoolBalanceStroops({ loadAccount }), 0);
});

test('usdcBalanceToStroops converts exactly and rejects malformed input', () => {
  assert.equal(usdcBalanceToStroops('0'), 0);
  assert.equal(usdcBalanceToStroops('1'), 10_000_000);
  assert.equal(usdcBalanceToStroops('0.0000001'), 1);
  assert.equal(usdcBalanceToStroops('123.4567890'), 1_234_567_890);
  assert.equal(usdcBalanceToStroops('1.00000001'), null); // more than 7 decimals
  assert.equal(usdcBalanceToStroops('-5'), null);
  assert.equal(usdcBalanceToStroops('abc'), null);
  assert.equal(usdcBalanceToStroops(undefined), null);
});
