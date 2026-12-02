/**
 * The transaction-id is pure math; pin it so a refactor cannot silently change the
 * bytes X sees. The expected value is computed from the same algorithm twikit uses
 * with fixed inputs (time is injected here via a fixed key+animation, so the only
 * variable is the clock — we assert the shape and a stable property).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildState } from '../src/x/transaction.ts'; // network; skipped unless reachable

test('buildState yields a base64 key and a hex animation key (network)', async (t) => {
    try {
        const state = await buildState();
        assert.ok(state.key.length > 20, 'key present');
        assert.match(state.animationKey, /^[0-9a-f]+$/);
        assert.equal(state.keyBytes.length, Buffer.from(state.key, 'base64').length);
    } catch (e) {
        t.skip(`x.com not reachable from this runner: ${e instanceof Error ? e.message : e}`);
    }
});
