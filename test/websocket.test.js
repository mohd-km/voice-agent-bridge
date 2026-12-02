import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { canUpgrade, connect, frame, upgrade } from '../src/websocket.js';

test('frame encodes small and medium payloads', () => {
  const small = frame(1, Buffer.from('hi'));
  assert.equal(small[0], 0x81);
  assert.equal(small[1], 2);

  const mediumPayload = Buffer.alloc(200, 0x41);
  const medium = frame(1, mediumPayload, { mask: true });
  assert.equal(medium[0], 0x81);
  assert.equal(medium[1] & 127, 126);
  assert.equal(medium.readUInt16BE(2), 200);
});

test('WebSocketPeer exchanges JSON messages between server and client', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket, head) => {
    assert.equal(canUpgrade(req), true);
    const peer = upgrade(req, socket, head);
    peer.on('message', msg => {
      peer.send({ echoed: msg.hello });
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const client = await connect(`ws://127.0.0.1:${port}/ws`);
    const reply = new Promise(resolve => client.once('message', resolve));
    client.send({ hello: 'world' });
    assert.deepEqual(await reply, { echoed: 'world' });
    client.close(1000);
    await new Promise(resolve => client.once('close', resolve));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
