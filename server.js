// Glass Strike relay: passes messages between a host phone and up to three friends.
// No packages needed. Run with: node server.js
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const MOST_ROOMS = 100, FRIENDS = 3, LARGEST = 64 * 1024, BACKLOG = 1024 * 1024;
const rooms = new Map();
let sockets = 0;

function frame(opcode, data) {
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) { head = Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
}

function send(line, opcode, data) {
  if (line.socket.destroyed) return;
  // A phone that cannot keep up is cut off rather than filling the memory.
  if (line.socket.writableLength > BACKLOG) return line.socket.destroy();
  line.socket.write(frame(opcode, data));
}
const say = (line, text) => send(line, 1, Buffer.from(text));

function refuse(line, why) {
  say(line, 'err:' + why);
  line.socket.end();
  setTimeout(() => line.socket.destroy(), 2000);
}

function newCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do code = Array.from({ length: 5 }, () => letters[crypto.randomInt(letters.length)]).join('');
  while (rooms.has(code));
  return code;
}

// Reads the frames a phone sends and hands each one on.
function listen(line, got) {
  let held = Buffer.alloc(0);
  line.socket.on('data', chunk => {
    held = Buffer.concat([held, chunk]);
    for (;;) {
      if (held.length < 2) return;
      const opcode = held[0] & 15, masked = held[1] & 128;
      let n = held[1] & 127, at = 2;
      if (n === 126) { if (held.length < 4) return; n = held.readUInt16BE(2); at = 4; }
      else if (n === 127) return line.socket.destroy();
      if (!masked || n > LARGEST || !(held[0] & 128)) return line.socket.destroy();
      if (held.length < at + 4 + n) return;
      const mask = held.subarray(at, at + 4), data = Buffer.from(held.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
      held = held.subarray(at + 4 + n);
      if (opcode === 8) return line.socket.end();
      if (opcode === 9) send(line, 10, data);
      else if (opcode === 1) say(line, 'k');           // keeps the line, and the server, awake
      else if (opcode === 2) got(data);
    }
  });
}

function join(line, url) {
  const [, what, code, ticket] = url.split('?')[0].split('/');
  if (what === 'host') {
    if (rooms.size >= MOST_ROOMS) return refuse(line, 'The server is full. Try again later.');
    const name = newCode(), room = { host: line, waiting: new Map(), pairs: new Set() };
    rooms.set(name, room);
    line.socket.on('close', () => {
      rooms.delete(name);
      for (const guest of room.waiting.values()) refuse(guest, 'The host left.');
    });
    listen(line, () => {});
    say(line, 'code:' + name);
    return;
  }
  const room = rooms.get((code || '').toUpperCase());
  if (what === 'join') {
    if (!room) return refuse(line, 'No room with that code.');
    if (room.pairs.size + room.waiting.size >= FRIENDS) return refuse(line, 'That room is full.');
    const pass = crypto.randomBytes(8).toString('hex');
    room.waiting.set(pass, line);
    line.socket.on('close', () => {
      room.waiting.delete(pass);
      room.pairs.delete(line);
      if (line.other) line.other.socket.destroy();
    });
    listen(line, data => { if (line.other) send(line.other, 2, data); });
    say(room.host, 'join:' + pass);
    setTimeout(() => { if (!line.other) refuse(line, 'The host did not answer.'); }, 20000).unref();
    return;
  }
  if (what === 'accept' && room && room.waiting.has(ticket)) {
    const guest = room.waiting.get(ticket);
    room.waiting.delete(ticket);
    room.pairs.add(guest);
    guest.other = line;
    line.other = guest;
    line.socket.on('close', () => guest.socket.destroy());
    listen(line, data => send(guest, 2, data));
    say(line, 'go');
    say(guest, 'go');
    return;
  }
  refuse(line, 'That did not work. Try again.');
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Glass Strike relay is running. Rooms open: ' + rooms.size + '\n');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || sockets >= MOST_ROOMS * 8) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sockets++;
  socket.setNoDelay(true);
  socket.setTimeout(75000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('end', () => socket.destroy());
  socket.on('close', () => sockets--);
  join({ socket }, req.url);
});

server.listen(PORT, '0.0.0.0', () => console.log('Relay listening on ' + PORT));
