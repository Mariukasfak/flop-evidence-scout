import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { retryableRpc, patientProviderClass } from '../chain/net.mjs';

const req = createRequire(new URL('../chain/package.json', import.meta.url));

test('retryableRpc: unsent calls always, in-flight reads only, never an in-flight submission (2026-12-13)', () => {
  assert.equal(retryableRpc('author_submitAndWatchExtrinsic', 'WebSocket is not connected\nFailed WS Request: {}'), true);
  assert.equal(retryableRpc('state_getStorage', 'disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure'), true);
  assert.equal(retryableRpc('author_submitAndWatchExtrinsic', 'disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure'), false);
  assert.equal(retryableRpc('state_getStorage', '1010: Invalid Transaction'), false);
});

test('patientProviderClass: a call made while the socket is down waits for the reconnect instead of failing', async () => {
  const { WebSocketServer } = req('ws');
  const { WsProvider } = req('@polkadot/rpc-provider');
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (sock) => sock.on('message', (m) => {
    const q = JSON.parse(String(m));
    sock.send(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: `ok:${q.method}` }));
  }));
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const Patient = patientProviderClass(WsProvider, { waitMs: 10_000 });
  const plain = new WsProvider(url, 300);
  const patient = new Patient(url, 300);
  try {
    await plain.isReady; await patient.isReady;
    assert.equal(await patient.send('system_chain', []), 'ok:system_chain');
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(plain.isConnected || patient.isConnected, false, 'both sockets are down');
    await assert.rejects(plain.send('state_getStorage', []), /WebSocket is not connected/);
    assert.equal(await patient.send('state_getStorage', []), 'ok:state_getStorage');
  } finally {
    await plain.disconnect().catch(() => {}); await patient.disconnect().catch(() => {});
    await new Promise((r) => wss.close(r));
  }
});
