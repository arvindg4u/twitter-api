/**
 * The static-bearer branch, unit-tested without Workers. This is the one place a
 * credential is compared, so "it looked fine" is not a test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_STATIC_TOKEN_CHARS, staticTokenValid, timingSafeEqualStr, bearerFrom } from '../src/authz.ts';

const TOKEN = 'a'.repeat(MIN_STATIC_TOKEN_CHARS + 16);

test('a configured static token is accepted, and nothing else is', () => {
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: TOKEN }, TOKEN), true);
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: TOKEN }, TOKEN.slice(0, -1) + 'b'), false);
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: TOKEN }, TOKEN.slice(0, -1)), false);
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: TOKEN }, TOKEN + 'x'), false);
});

test('no configured token means OAuth only, never an empty token', () => {
    assert.equal(staticTokenValid({}, TOKEN), false);
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: '' }, ''), false);
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: '   ' }, '   '), false);
});

test('a short configured token is refused', () => {
    const short = 'abcdef';
    assert.ok(short.length < MIN_STATIC_TOKEN_CHARS);
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: short }, short), false);
});

test('a secret pasted with a trailing newline still works', () => {
    assert.equal(staticTokenValid({ MCP_BEARER_TOKEN: TOKEN + '\n' }, TOKEN), true);
});

test('timingSafeEqualStr compares bytes, not prefixes', () => {
    assert.equal(timingSafeEqualStr('hello', 'hello'), true);
    assert.equal(timingSafeEqualStr('hello', 'hellp'), false);
    assert.equal(timingSafeEqualStr('hello', 'hell'), false);
    assert.equal(timingSafeEqualStr('', ''), true);
    assert.equal(timingSafeEqualStr('é', 'é'), true);
    assert.equal(timingSafeEqualStr('é', 'e'), false);
});

test('bearerFrom reads the token or returns null', () => {
    assert.equal(bearerFrom(new Request('https://x/', { headers: { Authorization: 'Bearer abc' } })), 'abc');
    assert.equal(bearerFrom(new Request('https://x/', { headers: { Authorization: 'bearer  abc ' } })), 'abc');
    assert.equal(bearerFrom(new Request('https://x/')), null);
});
