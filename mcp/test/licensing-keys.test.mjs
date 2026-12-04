import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKey, hashKey, extractKey, normalizeEmail, safeEqual } from '../licensing/keys.mjs';

test('generateKey format and uniqueness', () => {
  const a = generateKey(), b = generateKey();
  assert.match(a, /^aur_[A-Za-z0-9_-]{43}$/); assert.notEqual(a, b);
});
test('hashKey is stable hex', async () => {
  assert.equal(await hashKey('aur_x'), await hashKey('aur_x'));
  assert.match(await hashKey('aur_x'), /^[0-9a-f]{64}$/);
});
test('extractKey prefers header over path and strips path key', () => {
  const r = new Request('https://h/mcp/k/aur_PATH?x=1', { headers: { authorization: 'Bearer aur_HEAD' } });
  assert.deepEqual(extractKey(r), { key: 'aur_HEAD', source: 'header', mcpUrl: 'https://h/mcp?x=1' });
  assert.deepEqual(extractKey(new Request('https://h/mcp/k/aur_PATH')), { key: 'aur_PATH', source: 'path', mcpUrl: 'https://h/mcp' });
  assert.equal(extractKey(new Request('https://h/mcp')).key, null);
  assert.equal(extractKey(new Request('https://h/mcp', { headers: { authorization: 'Basic abc' } })).key, null);
});
test('extractKey accepts the header line as buyers paste it', () => {
  for (const authorization of ['Bearer Bearer aur_K', 'Bearer Authorization: Bearer aur_K', 'Authorization: Bearer aur_K', 'aur_K', 'bearer  aur_K'])
    assert.equal(extractKey(new Request('https://h/mcp', { headers: { authorization } })).key, 'aur_K', authorization);
  for (const authorization of ['Basic aur_K', 'Bearer aur_K extra', 'Bearer'])
    assert.equal(extractKey(new Request('https://h/mcp', { headers: { authorization } })).key, null, authorization);
});
test('extractKey handles a hostile header quickly', () => {
  const start = performance.now();
  extractKey(new Request('https://h/mcp', { headers: { authorization: 'authorization:'.repeat(4000) + 'x y' } }));
  assert.ok(performance.now() - start < 50);
});
test('extractKey accepts a trailing slash after the path key', () => {
  assert.deepEqual(extractKey(new Request('https://h/mcp/k/aur_PATH/?x=1')), { key: 'aur_PATH', source: 'path', mcpUrl: 'https://h/mcp?x=1' });
});
test('extractKey plain /mcp keeps url unchanged with null source', () => {
  assert.deepEqual(extractKey(new Request('https://h/mcp?a=1')), { key: null, source: null, mcpUrl: 'https://h/mcp?a=1' });
});
test('normalizeEmail and safeEqual', async () => {
  assert.equal(normalizeEmail('  A@B.com '), 'a@b.com');
  assert.equal(await safeEqual('tok', 'tok'), true); assert.equal(await safeEqual('tok', 'tok2'), false);
});
