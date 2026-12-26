import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { getServerLogs, logTools } from './logs.js';

const TOKEN = 'FakeServerToken123';

// Builds a small zip like the one Plex sends (checksums left at 0, the tool does not read them).
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(Buffer.byteLength(text), 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

const line = (n: number, level: string, message: string) =>
  `Dec 26, 2026 22:00:0${n}.000 [0x7f00] ${level} - ${message}`;

let reply: { status: number; body: Buffer };
let request: { method?: string; url?: string; token?: unknown };
const fakePlex = createServer((req, res) => {
  request = { method: req.method, url: req.url, token: req.headers['x-plex-token'] };
  res.writeHead(reply.status).end(reply.body);
});

before(async () => {
  await new Promise<void>((resolve) => fakePlex.listen(0, '127.0.0.1', resolve));
  process.env.PLEX_URL = `http://127.0.0.1:${(fakePlex.address() as AddressInfo).port}`;
  process.env.PLEX_TOKEN = TOKEN;
});
after(() => fakePlex.close());

const serve = (files: Record<string, string>) => {
  reply = { status: 200, body: makeZip(files) };
};
beforeEach(() =>
  serve({
    'Plex Media Server.1.log': line(1, 'ERROR', 'before the restart') + '\n',
    'Plex Media Server.log':
      [
        line(2, 'DEBUG', 'scanning Movies'),
        line(3, 'WARN', 'slow disk'),
        line(4, 'ERROR', 'Transcoder failed'),
        line(5, 'INFO', 'idle'),
      ].join('\r\n') + '\r\n',
    'Plex Media Scanner.log': line(6, 'ERROR', 'other file'),
  })
);

async function readLines(args: Record<string, unknown> = {}): Promise<string[]> {
  const result = await getServerLogs(args);
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text as string).lines;
}

test('downloads logs with a GET and returns both server log files, oldest first', async () => {
  const lines = await readLines();
  assert.deepEqual(request, { method: 'GET', url: '/diagnostics/logs', token: TOKEN });
  assert.deepEqual(
    lines.map((l) => l.split(' - ')[1]),
    ['before the restart', 'scanning Movies', 'slow disk', 'Transcoder failed', 'idle']
  );
});

test('limit keeps the newest lines', async () => {
  assert.deepEqual(await readLines({ limit: 1 }), [line(5, 'INFO', 'idle')]);
});

test('level returns that level and anything more serious', async () => {
  assert.deepEqual(await readLines({ level: 'warn' }), [
    line(1, 'ERROR', 'before the restart'),
    line(3, 'WARN', 'slow disk'),
    line(4, 'ERROR', 'Transcoder failed'),
  ]);
});

test('text filter ignores case and combines with level', async () => {
  assert.deepEqual(await readLines({ level: 'error', text: 'TRANSCODER' }), [
    line(4, 'ERROR', 'Transcoder failed'),
  ]);
});

test('hides tokens in every form, and cannot be searched for them', async () => {
  const secret = 'other-Secret_9.x';
  const forms = [
    `GET /x?X-Plex-Token=${secret}&a=1`,
    `url=%2Fx%3FX-Plex-Token%3D${secret}%26a%3D1`,
    `X-Plex-Token => ${secret}`,
    `"X-Plex-Token": "${secret}"`,
    `{\\"authToken\\":\\"${secret}\\"}`,
    `<User authenticationToken="${secret}"/>`,
    `Authorization: Bearer ${secret}`,
    `bare ${TOKEN} here`,
  ];
  serve({ 'Plex Media Server.log': forms.map((f) => line(1, 'DEBUG', f)).join('\n') });
  const lines = await readLines();
  assert.equal(lines.length, forms.length);
  for (const l of lines) {
    assert.ok(!l.includes(secret) && !l.includes(TOKEN), l);
    assert.match(l, /\[hidden\]/);
  }
  assert.match(lines[0], /&a=1$/);
  assert.deepEqual(await readLines({ text: TOKEN }), []);
});

test('very long lines are shortened', async () => {
  serve({ 'Plex Media Server.log': line(1, 'INFO', 'x'.repeat(5000)) });
  assert.ok((await readLines())[0].length < 1100);
});

test('bad input, refused access and unexpected downloads give clear errors', async () => {
  const errorFor = async (args = {}) => {
    const result = await getServerLogs(args);
    assert.equal(result.isError, true);
    return result.content[0].text as string;
  };
  assert.match(await errorFor({ limit: 100000 }), /500/);
  serve({ 'Something Else.log': 'x' });
  assert.match(await errorFor(), /Something Else\.log/);
  reply = { status: 200, body: Buffer.from('<html>not a zip</html>') };
  assert.match(await errorFor(), /not a readable zip/);
  reply = { status: 401, body: Buffer.from('') };
  assert.match(await errorFor(), /401/);
});

test('is registered as get_server_logs', () => {
  assert.deepEqual(logTools.map((t) => t.name), ['get_server_logs']);
});
