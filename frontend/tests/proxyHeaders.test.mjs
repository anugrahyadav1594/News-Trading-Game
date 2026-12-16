import test from 'node:test';
import assert from 'node:assert/strict';
import { backendHeaders } from '../proxyHeaders.mjs';

test('the proxy replaces spoofed credentials and retains user authorization', () => {
  const headers = backendHeaders({
    'x-trading-proxy-secret': 'attacker',
    'X-Trading-Proxy-Secret': 'another-spoof',
    authorization: 'Bearer session-token',
    host: 'public.example',
  }, 'backend:8000', 'server-only-secret');
  assert.equal(headers['x-trading-proxy-secret'], 'server-only-secret');
  assert.equal(headers['X-Trading-Proxy-Secret'], undefined);
  assert.equal(headers.authorization, 'Bearer session-token');
  assert.equal(headers.host, 'backend:8000');
});

test('a client credential is not forwarded when proxy secret is absent', () => {
  assert.equal(backendHeaders({ 'x-trading-proxy-secret': 'attacker' }, 'backend', '')['x-trading-proxy-secret'], undefined);
});
