import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EventEmitter } from 'events';
import type Broadlink from 'kiwicam-broadlinkjs-rm';
import type { Logger } from 'homebridge';

import { BroadlinkClient, buildFindRfPacket, readReplyError, waitForReply } from '../src/broadlinkClient';
import type { NtfyNotifier } from '../src/ntfyNotifier';

test('buildFindRfPacket is 10 bytes: 2-byte length + 4-byte command + 4-byte data', () => {
  const packet = buildFindRfPacket(433.92);
  assert.equal(packet.length, 10);
});

test('buildFindRfPacket encodes the length prefix as data.length + 4', () => {
  const packet = buildFindRfPacket(433.92);
  assert.equal(packet.readUInt16LE(0), 8);
});

test('buildFindRfPacket encodes the command as a full 4-byte little-endian 0x1b', () => {
  const packet = buildFindRfPacket(433.92);
  assert.equal(packet.readUInt32LE(2), 0x1b);
});

test('buildFindRfPacket encodes the frequency in kHz as a little-endian uint32 after the command', () => {
  const packet = buildFindRfPacket(433.92);
  assert.equal(packet.readUInt32LE(6), 433920);
});

test('buildFindRfPacket rounds fractional kHz', () => {
  const packet = buildFindRfPacket(315.111);
  assert.equal(packet.readUInt32LE(6), 315111);
});

// ---------------------------------------------------------------------------
// Confirmed sends
// ---------------------------------------------------------------------------

const IP = '192.168.1.50';

function reply(error: number): Buffer {
  const message = Buffer.alloc(0x48, 0);
  message.writeUInt16LE(error, 0x22);
  return message;
}

type Answer = 'ok' | 'error' | 'silent';

class FakeSocket extends EventEmitter {
  closed = false;
  close(): void {
    this.closed = true;
  }
}

// One fake blaster session per Broadlink instance. `answers` is shared across
// sessions and consumed one per send, so a test scripts the whole exchange.
function fakeBroadlinkFactory(answers: Answer[]) {
  const sockets: FakeSocket[] = [];
  const sent: Buffer[] = [];
  const create = () => {
    const broadlink = new EventEmitter() as EventEmitter & { devices: Record<string, unknown>; addDevice: (host: { address: string }) => void };
    broadlink.devices = {};
    broadlink.addDevice = (host) => {
      if (broadlink.devices.placeholder) {
        return;
      }
      const socket = new FakeSocket();
      sockets.push(socket);
      const device = {
        host,
        socket,
        sendData: async (data: Buffer) => {
          sent.push(data);
          const answer = answers.shift() ?? 'silent';
          if (answer !== 'silent') {
            setImmediate(() => socket.emit('message', reply(answer === 'ok' ? 0 : 0xfff9)));
          }
        },
      };
      broadlink.devices.placeholder = device;
      setImmediate(() => broadlink.emit('deviceReady', device));
    };
    return broadlink as unknown as Broadlink;
  };
  return { create, sockets, sent };
}

function fakeLogger() {
  const lines: { level: string; message: string }[] = [];
  const at = (level: string) => (message: string) => lines.push({ level, message });
  const log = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug'), success: at('success') };
  return { log: log as unknown as Logger, lines };
}

function fakeNotifier() {
  const failures: string[] = [];
  const notifier = {
    notifyConnectionFailure: (ip: string) => failures.push(ip),
    notifyConnectionRecovered: () => undefined,
  };
  return { notifier: notifier as unknown as NtfyNotifier, failures };
}

test('readReplyError reads the little-endian error code at 0x22, and nothing from a short packet', () => {
  assert.equal(readReplyError(reply(0)), 0);
  assert.equal(readReplyError(reply(0xfff9)), 0xfff9);
  assert.equal(readReplyError(Buffer.alloc(0x20)), undefined);
});

test('waitForReply confirms on a zero error code', async () => {
  const socket = new EventEmitter();
  const waiting = waitForReply(socket, 1000);
  socket.emit('message', reply(0));
  assert.deepEqual(await waiting, { ok: true });
  assert.equal(socket.listenerCount('message'), 0);
});

test('waitForReply reports an error reply, ignoring short packets before it', async () => {
  const socket = new EventEmitter();
  const waiting = waitForReply(socket, 1000);
  socket.emit('message', Buffer.alloc(4));
  socket.emit('message', reply(0xfff9));
  const outcome = await waiting;
  assert.equal(outcome.ok, false);
  assert.match((outcome as { reason: string }).reason, /error 0xfff9/);
});

test('waitForReply reports a missing reply after the timeout', async () => {
  const socket = new EventEmitter();
  const outcome = await waitForReply(socket, 10);
  assert.equal(outcome.ok, false);
  assert.match((outcome as { reason: string }).reason, /didn't confirm/);
  assert.equal(socket.listenerCount('message'), 0);
});

test('sendCode resolves once the blaster confirms, without reconnecting', async () => {
  const fake = fakeBroadlinkFactory(['ok']);
  const { log, lines } = fakeLogger();
  const client = new BroadlinkClient(log, undefined, { createBroadlink: fake.create, replyTimeoutMs: 50 });
  await client.sendCode(IP, 'aabb');
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sockets.length, 1);
  assert.equal(lines.filter((line) => line.level === 'warn').length, 0);
});

test('sendCode reconnects and sends again after an error reply, closing the old session', async () => {
  const fake = fakeBroadlinkFactory(['error', 'ok']);
  const { log, lines } = fakeLogger();
  const client = new BroadlinkClient(log, undefined, { createBroadlink: fake.create, replyTimeoutMs: 50 });
  await client.sendCode(IP, 'aabb');
  assert.equal(fake.sent.length, 2);
  assert.equal(fake.sockets.length, 2);
  assert.equal(fake.sockets[0].closed, true);
  assert.equal(fake.sockets[1].closed, false);
  assert.ok(lines.some((line) => line.level === 'warn' && /error 0xfff9.*Reconnecting/.test(line.message)));
});

test('sendCode reconnects after no reply at all', async () => {
  const fake = fakeBroadlinkFactory(['silent', 'ok']);
  const { log } = fakeLogger();
  const client = new BroadlinkClient(log, undefined, { createBroadlink: fake.create, replyTimeoutMs: 20 });
  await client.sendCode(IP, 'aabb');
  assert.equal(fake.sent.length, 2);
});

test('sendCode rejects and notifies when the resend is not confirmed either, then logs in afresh next time', async () => {
  const fake = fakeBroadlinkFactory(['silent', 'error', 'ok']);
  const { log } = fakeLogger();
  const { notifier, failures } = fakeNotifier();
  const client = new BroadlinkClient(log, notifier, { createBroadlink: fake.create, replyTimeoutMs: 20 });
  await assert.rejects(client.sendCode(IP, 'aabb'), /also after reconnecting/);
  assert.deepEqual(failures, [IP]);
  assert.equal(fake.sent.length, 2);

  await client.sendCode(IP, 'aabb');
  assert.equal(fake.sockets.length, 3);
});

test('sendCode never overlaps two sends to the same blaster', async () => {
  const fake = fakeBroadlinkFactory(['silent', 'ok', 'ok']);
  const { log } = fakeLogger();
  const client = new BroadlinkClient(log, undefined, { createBroadlink: fake.create, replyTimeoutMs: 20 });
  // The first send needs a resend; the second must wait for all of that
  // rather than having its reply taken for the first one's.
  const first = client.sendCode(IP, 'aa');
  const second = client.sendCode(IP, 'bb');
  await Promise.all([first, second]);
  assert.deepEqual(fake.sent.map((data) => data.toString('hex')), ['aa', 'aa', 'bb']);
});
