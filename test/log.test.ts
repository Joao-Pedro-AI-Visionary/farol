import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { memoryLogger, registerSecret } from '../src/log.ts';

describe('logger secret protection', () => {
  it('redacts credential-like keys and every registered secret value, even inside messages', () => {
    const secret = 'hzn_test_value_123456';
    registerSecret(secret);
    const { logger, lines } = memoryLogger();
    logger.info(`calling with ${secret}`, { authorization: 'Bearer x', nested: { api_key: 'k', url: `https://h/?t=${secret}` }, err: new Error(`bad ${secret}`) });
    const out = lines.join('\n');
    assert.ok(!out.includes(secret));
    assert.ok(!out.includes('Bearer x'));
    assert.match(out, /\[redacted\]/);
  });

  it('keeps the admin token out of the config object', () => {
    const cfg = loadConfig({ HORIZON_ADMIN_TOKEN: 'super-secret-token-value' });
    assert.equal(cfg.liveAdmin.mode, 'env-token');
    assert.ok(!JSON.stringify(cfg).includes('super-secret-token-value'));
  });

  it('prefers the Sprites connector gateway over an environment token', () => {
    const cfg = loadConfig({ HORIZON_ADMIN_TOKEN: 'abc123456', HORIZON_ADMIN_GATEWAY_URL: 'http://sprite.internal/v1/gateway/custom_api/conn_1' });
    assert.equal(cfg.liveAdmin.mode, 'gateway');
  });

  it('rejects malformed numeric settings instead of silently defaulting', () => {
    assert.throws(() => loadConfig({ FAROL_MAX_ITEMS_PER_REPAIR: '500' }), /FAROL_MAX_ITEMS_PER_REPAIR/);
    assert.throws(() => loadConfig({ FAROL_COLLECTION_SLOTS: '7h30' }), /HH:MM/);
  });
});
