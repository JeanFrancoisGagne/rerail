import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';

const [, , mode, file, wait] = process.argv;
if (mode === 'write') {
  await delay(Number(wait));
  writeFileSync(1, readFileSync(file));
  process.exit(0);
}

const keyText = 'private key\n';
const small = Buffer.alloc(765, 80);
const large = Buffer.concat([Buffer.alloc(2 * 1024 * 1024 - 3, 88), Buffer.from('end')]);
const home = process.env.TLS_PROOF_CACHE ?? join(homedir(), '.cache');
mkdirSync(home, { recursive: true });
const root = mkdtempSync(join(home, 'rerail-tls-reader-'));
const key = join(root, 'key.pem');
const shortFile = join(root, 'short.pem');
const largeFile = join(root, 'large.pem');
const self = fileURLToPath(import.meta.url);
writeFileSync(key, keyText);
writeFileSync(shortFile, small);
writeFileSync(largeFile, large);

async function reader(source) {
  if (source === 'main') return async pipe => Promise.all([readFile(pipe, 'utf8'), readFile(key, 'utf8')]);
  const url = pathToFileURL(join(process.cwd(), 'src/runtime/daemon/tls-startup.ts'));
  const { readTlsPem } = await import(url.href);
  return pipe => readTlsPem([
    { file: pipe, kind: { name: 'TLS certificate', holds: 'a PEM X.509 certificate' } },
    { file: key, kind: { name: 'TLS private key', holds: 'a PEM private key' } },
  ]);
}

function fifo(name) {
  const pipe = join(root, `${name}.fifo`);
  execFileSync('mkfifo', ['-m', '0600', pipe], { timeout: 2_000 });
  return pipe;
}

function startWriter(pipe, bytes, waitMs) {
  const anchor = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
  let fd;
  try {
    fd = openSync(pipe, constants.O_WRONLY);
    const child = spawn(process.execPath, [self, 'write', bytes, String(waitMs)], { stdio: ['ignore', fd, 'inherit'] });
    const ended = once(child, 'exit');
    return {
      async stop() {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          await ended;
        } finally {
          // Keep the first reader open until the writer has left. It never reads any bytes.
          closeSync(anchor);
        }
      },
      async check() {
        const [code, signal] = await ended;
        assert.equal(code, 0, `writer exit ${code}, ${signal}`);
      },
    };
  } catch (error) {
    closeSync(anchor);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function timed(read, name, pipe, expected) {
  const began = performance.now();
  let result;
  try {
    const [cert, material] = await read(pipe);
    assert.equal(material, keyText);
    result = { bytes: Buffer.byteLength(cert), same: Buffer.from(cert).equals(expected ?? Buffer.alloc(0)) };
  } catch (error) {
    result = { error: error.code ?? error.message, named: error.message.includes(pipe) };
  }
  console.log('READER', JSON.stringify({ name, ms: +(performance.now() - began).toFixed(2), ...result }));
  return result;
}

async function unixCases() {
  const read = await reader('head');
  for (const [name, file, waitMs, expected] of [
    ['writer-first', shortFile, 0, small],
    ['late-write', shortFile, 500, small],
    ['2-MiB', largeFile, 0, large],
  ]) {
    const pipe = fifo(name);
    const writer = startWriter(pipe, file, waitMs);
    try {
      assert.equal((await timed(read, name, pipe, expected)).same, true, name);
      await writer.check();
    } finally {
      await writer.stop();
    }
  }
  const result = await timed(read, 'no-writer', fifo('no-writer'));
  assert.equal(result.named, true);
  assert.match(result.error, /pipe with no writer/u);
}

async function reviewProbe() {
  // The reviewer's probe: deliver bytes through a socket on the descriptor and watch for EOF.
  const pipe = fifo('socket');
  const writer = startWriter(pipe, shortFile, 500);
  try {
    const fd = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      readSync(fd, Buffer.alloc(65_536), 0, 65_536, null);
    } catch (error) {
      console.log('SOCKET first read:', error.code);
    }
    const socket = new Socket({ fd, readable: true, writable: false });
    let bytes = 0;
    socket.on('data', piece => { bytes += piece.length; });
    const limit = new AbortController();
    try {
      const end = await Promise.race([once(socket, 'end').then(() => true), delay(3_000, false, { signal: limit.signal })]);
      console.log('SOCKET', JSON.stringify({ bytes, end, boundMs: 3_000 }));
      assert.equal(bytes, small.length);
      await writer.check();
    } finally {
      limit.abort();
      socket.destroy();
    }
  } finally {
    await writer.stop();
  }
}

async function windowsCases(source) {
  // Windows named pipes are not Unix FIFOs. Compare its ordinary file reader, not the polling path.
  const read = await reader(source);
  const prefix = `\\\\.\\pipe\\rerail-tls-proof-${process.pid}`;
  for (const [name, waitMs, expected] of [
    ['writer-first', 0, small], ['late-write', 500, small], ['2-MiB', 0, large], ['no-writer', 0, undefined],
  ]) {
    const pipe = `${prefix}-${name}`;
    const server = createServer({ allowHalfOpen: true }, socket => {
      const send = setTimeout(() => socket.end(expected, () => socket.destroy()), waitMs);
      const bound = setTimeout(() => socket.destroy(), 7_000);
      socket.once('close', () => { clearTimeout(send); clearTimeout(bound); });
      socket.on('error', () => socket.destroy());
    });
    try {
      if (expected !== undefined) {
        server.listen(pipe);
        await once(server, 'listening');
      }
      const result = await timed(read, name, pipe, expected);
      if (expected !== undefined) assert.equal(result.same, true, name);
      else assert.deepEqual(result, { error: 'ENOENT', named: true });
    } finally {
      if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
}

try {
  if (mode === 'socket') await reviewProbe();
  else if (process.platform === 'win32') await windowsCases(mode);
  else await unixCases();
} finally {
  rmSync(root, { recursive: true, force: true });
}
