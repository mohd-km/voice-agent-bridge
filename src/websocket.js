import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const LIMIT = 256 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const acceptKey = key => createHash('sha1')
  .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

function websocketHeaders(headers) {
  return headers.upgrade?.toLowerCase() === 'websocket'
    && headers.connection?.toLowerCase().split(',').some(value => value.trim() === 'upgrade');
}

export function canUpgrade(req) {
  return req.method === 'GET' && websocketHeaders(req.headers)
    && req.headers['sec-websocket-version'] === '13'
    && /^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '');
}

export function frame(opcode, payload, { mask = false, final = true } = {}) {
  const size = payload.length;
  const extended = size < 126 ? 0 : size <= 65535 ? 2 : 8;
  const header = Buffer.alloc(2 + extended + (mask ? 4 : 0));
  header[0] = (final ? 128 : 0) | opcode;
  header[1] = (mask ? 128 : 0) | (extended ? (extended === 2 ? 126 : 127) : size);
  if (extended === 2) header.writeUInt16BE(size, 2);
  if (extended === 8) header.writeBigUInt64BE(BigInt(size), 2);
  if (mask) {
    const key = randomBytes(4);
    key.copy(header, 2 + extended);
    payload = Buffer.from(payload);
    for (let index = 0; index < size; index++) payload[index] ^= key[index % 4];
  }
  return Buffer.concat([header, payload]);
}

function validClose(code) {
  return [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014].includes(code)
    || (code >= 3000 && code <= 4999);
}

export class WebSocketPeer extends EventEmitter {
  #buffer = Buffer.alloc(0);
  #fragments = [];
  #fragmentSize = 0;
  #closing = false;

  constructor(socket, head, client = false) {
    super();
    this.socket = socket;
    this.client = client;
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      this.#closing = true;
      this.emit('close');
    });
    // Bind consumer listeners before processing bytes from the upgrade.
    socket.pause();
    setImmediate(() => {
      if (head.length) this.#receive(head);
      socket.on('data', chunk => this.#receive(chunk));
      socket.resume();
    });
  }

  send(value) {
    if (this.#closing || this.socket.destroyed) return false;
    const payload = Buffer.from(JSON.stringify(value));
    if (payload.length > LIMIT || this.socket.writableLength + payload.length > LIMIT * 2) {
      this.close(1009);
      return false;
    }
    this.socket.write(frame(1, payload, { mask: this.client }));
    return true;
  }

  close(code = 1000) {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.#end(payload);
  }

  #end(payload) {
    if (this.#closing || this.socket.destroyed) return;
    this.#closing = true;
    this.socket.end(frame(8, payload, { mask: this.client }));
    const timeout = setTimeout(() => this.socket.destroy(), 1000);
    timeout.unref();
    this.socket.once('close', () => clearTimeout(timeout));
  }

  #receive(chunk) {
    const buffer = Buffer.concat([this.#buffer, chunk]);
    let offset = 0;
    while (!this.#closing && buffer.length - offset >= 2) {
      const first = buffer[offset];
      const second = buffer[offset + 1];
      const final = Boolean(first & 128);
      const opcode = first & 15;
      const masked = Boolean(second & 128);
      let size = second & 127;
      const extended = size < 126 ? 0 : size === 126 ? 2 : 8;
      if ((first & 112) || masked === this.client || ![0, 1, 2, 8, 9, 10].includes(opcode)
        || (opcode >= 8 && (!final || extended))) return this.close(1002);

      let start = offset + 2 + extended + (masked ? 4 : 0);
      if (buffer.length < start) break;
      if (extended === 2) {
        size = buffer.readUInt16BE(offset + 2);
        if (size < 126) return this.close(1002);
      }
      if (extended === 8) {
        const length = buffer.readBigUInt64BE(offset + 2);
        if (length >> 63n || length <= 65535n) return this.close(1002);
        if (length > BigInt(LIMIT)) return this.close(1009);
        size = Number(length);
      }
      if (size > LIMIT || (opcode === 0 && this.#fragmentSize + size > LIMIT)) return this.close(1009);
      if (buffer.length < start + size) break;
      const payload = Buffer.from(buffer.subarray(start, start + size));
      if (masked) {
        for (let index = 0; index < size; index++) payload[index] ^= buffer[start - 4 + index % 4];
      }
      offset = start + size;
      this.#handle(opcode, final, payload);
    }
    this.#buffer = this.#closing ? Buffer.alloc(0) : buffer.subarray(offset);
  }

  #handle(opcode, final, payload) {
    if (opcode === 8) {
      if (payload.length === 1 || (payload.length && !validClose(payload.readUInt16BE()))) return this.close(1002);
      try { decoder.decode(payload.subarray(2)); } catch { return this.close(1007); }
      return this.#end(payload);
    }
    if (opcode === 9) {
      this.socket.write(frame(10, payload, { mask: this.client }));
      return;
    }
    if (opcode === 10) return;
    if (opcode === 2) return this.close(1003);
    if ((opcode === 0) !== Boolean(this.#fragments.length)) return this.close(1002);

    if (this.#fragments.length >= 1024) return this.close(1009);
    this.#fragments.push(payload);
    this.#fragmentSize += payload.length;
    if (!final) return;
    const message = Buffer.concat(this.#fragments, this.#fragmentSize);
    this.#fragments = [];
    this.#fragmentSize = 0;
    let value;
    try { value = JSON.parse(decoder.decode(message)); } catch { return this.close(1007); }
    if (!value || Array.isArray(value) || typeof value !== 'object') return this.close(1007);
    this.emit('message', value);
  }
}

export function upgrade(req, socket, head) {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\n\r\n`);
  return new WebSocketPeer(socket, head);
}

export function connect(url, { headers = {}, signal } = {}) {
  const endpoint = new URL(url);
  if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error('Invalid WebSocket endpoint');
  }
  const key = randomBytes(16).toString('base64');
  const request = endpoint.protocol === 'wss:' ? httpsRequest : httpRequest;
  endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
  return new Promise((resolve, reject) => {
    const req = request(endpoint, {
      signal,
      headers: { ...headers, Upgrade: 'websocket', Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    req.on('upgrade', (res, socket, head) => {
      if (res.statusCode !== 101 || !websocketHeaders(res.headers)
        || res.headers['sec-websocket-accept'] !== acceptKey(key)
        || res.headers['sec-websocket-extensions'] || res.headers['sec-websocket-protocol']) {
        socket.destroy();
        reject(new Error('Invalid WebSocket handshake'));
        return;
      }
      resolve(new WebSocketPeer(socket, head, true));
    });
    req.on('response', res => {
      res.destroy();
      reject(new Error('WebSocket handshake refused'));
    });
    req.on('error', reject);
    req.end();
  });
}
