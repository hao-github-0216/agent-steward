import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolvePorts } from '../src/ports.ts';

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL('../src/ports.ts', import.meta.url));
const defaults = { port: 8791, terminalPort: 8792, changed: false, conflict: null };
const base = { server: { port: 8791, terminalPort: 8792, hosts: ['127.0.0.1'] } };

async function fixture(t, settings = base) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'steward-ports-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const data = path.join(home, 'data');
  await mkdir(data);
  const settingsPath = path.join(data, 'settings.json');
  if (settings !== null) await writeFile(settingsPath, JSON.stringify(settings));
  return {
    home, data, settingsPath,
    options: { env: { HOME: home, STEWARD_DATA_DIR: data }, homedir: () => home },
  };
}

function blocked(server = {}) {
  return { server: { ...base.server, publicUrl: 'https://example.test', ...server } };
}

function lsofError(code = 1, stderr = '') {
  return Object.assign(new Error('lsof failure'), { code, stderr });
}

const tcpHeader = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
function tcpRows(rows = []) {
  return tcpHeader + '\n' + rows.map(({ port = 8791, uid = 501, state = '0A' }, i) =>
    ` ${i}: 00000000:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 123 1`
  ).join('\n') + '\n';
}

for (const owner of ['free', 'mine', 'unknown']) {
  test(`${owner}: preserve configured ports without conflict or write`, async t => {
    const f = await fixture(t);
    const before = await readFile(f.settingsPath, 'utf8');
    const seen = [];
    const result = await resolvePorts({ ...f.options, getOwner: async port => { seen.push(port); return owner; } });
    assert.deepEqual(result, defaults);
    assert.deepEqual(seen, [8791, 8792]);
    assert.equal(await readFile(f.settingsPath, 'utf8'), before);
  });
}

test('other: replace both ports with the first consecutive free pair', async t => {
  const original = { ...base, keep: { nested: ['unchanged'] }, server: { ...base.server, extra: 'keep' } };
  const f = await fixture(t, original);
  const seen = [];
  const result = await resolvePorts({
    ...f.options,
    getOwner: async port => {
      seen.push(port);
      return ({ 8791: 'other', 8792: 'mine', 8801: 'unknown', 8802: 'mine', 8803: 'free', 8804: 'free' })[port] ?? 'other';
    },
  });
  assert.deepEqual(result, { port: 8803, terminalPort: 8804, changed: true, conflict: null });
  assert.ok(!seen.includes(8793));
  assert.deepEqual(JSON.parse(await readFile(f.settingsPath, 'utf8')), {
    ...original, server: { ...original.server, port: 8803, terminalPort: 8804 },
  });
  if (process.platform !== 'win32') assert.equal((await stat(f.settingsPath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(f.data), ['settings.json']);
});

test('terminal other: swaps the pair even when the server port is free', async t => {
  const f = await fixture(t);
  assert.deepEqual(await resolvePorts({ ...f.options, getOwner: async port => port === 8792 ? 'other' : 'free' }), {
    port: 8801, terminalPort: 8802, changed: true, conflict: null,
  });
});

for (const [name, settings] of [
  ['tailscale', { ...base, access: { tailscale: { enabled: true } } }],
  ['lan', { ...base, access: { lan: { enabled: true } } }],
  ['publicUrl', blocked()],
  ['hosts', { server: { ...base.server, hosts: ['127.0.0.1', '::1'] } }],
]) {
  test(`${name}: external access blocks reassignment and reports original other port`, async t => {
    const f = await fixture(t, settings);
    const before = await readFile(f.settingsPath, 'utf8');
    const seen = [];
    const result = await resolvePorts({ ...f.options, getOwner: async port => { seen.push(port); return port === 8792 ? 'other' : 'mine'; } });
    assert.deepEqual(result, { ...defaults, conflict: 8792 });
    assert.deepEqual(seen, [8791, 8792]);
    assert.equal(await readFile(f.settingsPath, 'utf8'), before);
  });
}

for (const overrides of [
  { STEWARD_PORT: '9401' },
  { STEWARD_TERMINAL_PORT: '9402' },
  { STEWARD_PORT: '9401', STEWARD_TERMINAL_PORT: '9402' },
  { STEWARD_PORT: '0' },
  { STEWARD_PORT: '' },
]) {
  test(`env ${JSON.stringify(overrides)}: bypass all checks and all writes`, async t => {
    const f = await fixture(t, { server: { port: 9301, terminalPort: 9302 }, keep: true });
    const before = await readFile(f.settingsPath, 'utf8');
    const unexpected = async () => { throw new Error('must not inspect ports'); };
    assert.deepEqual(await resolvePorts({
      ...f.options, env: { ...f.options.env, ...overrides }, getOwner: unexpected, execFile: unexpected, connect: unexpected,
    }), {
      port: overrides.STEWARD_PORT === undefined ? 9301 : Number(overrides.STEWARD_PORT),
      terminalPort: overrides.STEWARD_TERMINAL_PORT === undefined ? 9302 : Number(overrides.STEWARD_TERMINAL_PORT),
      changed: false, conflict: null,
    });
    assert.equal(await readFile(f.settingsPath, 'utf8'), before);
  });
}

test('missing settings uses defaults and homedir/.agent-steward without writing', async t => {
  const f = await fixture(t, null);
  await mkdir(path.join(f.home, '.agent-steward'));
  assert.deepEqual(await resolvePorts({ env: { HOME: f.home }, homedir: () => f.home, getOwner: async () => 'free' }), defaults);
  await assert.rejects(readFile(path.join(f.home, '.agent-steward/settings.json')), { code: 'ENOENT' });
});

test('missing settings is created atomically when replacement is required', async t => {
  const f = await fixture(t, null);
  assert.equal((await resolvePorts({ ...f.options, getOwner: async p => p === 8791 ? 'other' : 'free' })).changed, true);
  assert.deepEqual(JSON.parse(await readFile(f.settingsPath, 'utf8')), { server: { port: 8801, terminalPort: 8802 } });
  if (process.platform !== 'win32') assert.equal((await stat(f.settingsPath)).mode & 0o777, 0o600);
});

for (const [name, exec, connected, expected] of [
  ['mine', async () => ({ stdout: '123\n' }), true, null],
  ['free (exit 1)', async () => { throw lsofError(); }, false, null],
  ['free (empty success)', async () => ({ stdout: '' }), false, null],
  ['other', async () => { throw lsofError(); }, true, 8791],
  ['unknown missing tool', async () => { throw lsofError('ENOENT'); }, true, null],
  ['unknown tool diagnostic', async () => { throw lsofError(1, 'permission denied'); }, true, null],
  ['unknown malformed output', async () => ({ stdout: 'not-a-pid' }), true, null],
]) {
  test(`macOS owner ${name}`, async t => {
    const f = await fixture(t, blocked());
    let probes = 0;
    const result = await resolvePorts({
      ...f.options, platform: 'darwin', uid: 501,
      execFile: async (file, args) => {
        assert.equal(file, '/usr/sbin/lsof');
        assert.deepEqual(args.slice(0, 4), ['-nP', '-a', '-u', '501']);
        assert.match(args[4], /^-iTCP:879[12]$/);
        assert.deepEqual(args.slice(5), ['-sTCP:LISTEN', '-t']);
        return exec();
      },
      connect: async () => { probes++; return connected; },
    });
    assert.deepEqual(result, { ...defaults, conflict: expected });
    if (name.startsWith('mine') || name.startsWith('unknown')) assert.equal(probes, 0);
    else assert.equal(probes, 2);
  });
}

for (const [name, tcp, tcp6, connected, expected] of [
  ['mine ipv4', tcpRows([{ uid: 501 }]), tcpRows(), true, null],
  ['mine ipv6', tcpRows(), tcpRows([{ uid: 501 }]), true, null],
  ['other ipv4', tcpRows([{ uid: 502 }]), tcpRows(), true, 8791],
  ['other ipv6', tcpRows(), tcpRows([{ uid: 502 }]), true, 8791],
  ['free ignores non-LISTEN', tcpRows([{ uid: 502, state: '01' }]), tcpRows(), false, null],
  ['unknown missing ownership despite connection', tcpRows(), tcpRows(), true, null],
  ['unknown unreadable proc', null, tcpRows(), true, null],
  ['unknown malformed proc', 'unexpected', tcpRows(), true, null],
]) {
  test(`Linux owner ${name}`, async t => {
    const f = await fixture(t, blocked());
    const result = await resolvePorts({
      ...f.options, platform: 'linux', uid: 501,
      readFile: async (file, encoding) => {
        if (file === '/proc/net/tcp') {
          if (tcp === null) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return tcp;
        }
        if (file === '/proc/net/tcp6') return tcp6;
        return readFile(file, encoding);
      },
      execFile: async () => { throw new Error('Linux must not use lsof'); },
      connect: async () => connected,
    });
    assert.deepEqual(result, { ...defaults, conflict: expected });
  });
}

function netstat(ports) {
  return ['', 'Active Connections', '', '  Proto  Local Address          Foreign Address        State           PID',
    // 同一個埠的已建立連線與 UDP 不能算成有人在聽
    '  TCP    127.0.0.1:8791         127.0.0.1:50000        ESTABLISHED     999', '  UDP    0.0.0.0:8791           *:*                                    998',
    ...ports.flatMap(port => [`  TCP    127.0.0.1:${port}         0.0.0.0:0              ABHÖREN         4321`, `  TCP    [::1]:${port}             [::]:0                 ABHÖREN         4321`]), ''].join('\r\n');
}

for (const [name, response, connected, expected] of [
  ['mine', { currentSid: 'S-1-me', owners: [{ returnValue: 0, sid: 'S-1-me' }] }, true, null],
  ['other SID', { currentSid: 'S-1-me', owners: [{ returnValue: 0, sid: 'S-1-them' }] }, true, 8791],
  ['other denied ReturnValue 2', { currentSid: 'S-1-me', owners: [{ returnValue: 2, sid: null }] }, true, 8791],
  ['unknown missing owner', { currentSid: 'S-1-me', owners: [{ returnValue: null, sid: null }] }, true, null],
  ['unknown SID missing', { currentSid: null, owners: [{ returnValue: 0, sid: 'S-1-me' }] }, true, null],
  ['unknown no owner despite connection', { currentSid: 'S-1-me', owners: [] }, true, null],
  ['free', { currentSid: 'S-1-me', owners: [] }, false, null],
  ['unknown invalid JSON', 'not-json', true, null],
  ['unknown tool error', null, true, null],
]) {
  test(`Windows owner ${name} (injected only)`, async t => {
    const f = await fixture(t, blocked());
    const result = await resolvePorts({
      ...f.options, platform: 'win32',
      execFile: async (file, args) => {
        if (file === 'netstat.exe') return { stdout: netstat(name === 'free' || name.startsWith('unknown no owner') ? [] : [8791, 8792]) };
        assert.equal(file, 'powershell.exe');
        assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
        assert.match(args[3], /@\(4321 \|/, 'only the listening process is inspected, once');
        assert.match(args[3], /Win32_Process/);
        assert.match(args[3], /GetOwnerSid/);
        assert.match(args[3], /WindowsIdentity/);
        if (response === null) throw new Error('PowerShell failed');
        return { stdout: typeof response === 'string' ? response : JSON.stringify(response) };
      },
      connect: async () => connected,
    });
    assert.deepEqual(result, { ...defaults, conflict: expected });
  });
}

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`${platform}: platform detection permits a pair only when both candidates are free`, async t => {
    const f = await fixture(t);
    const probes = [];
    const result = await resolvePorts({
      ...f.options, platform, uid: 501,
      readFile: async (file, encoding) => {
        if (file === '/proc/net/tcp') return tcpRows([{ uid: 502 }]);
        if (file === '/proc/net/tcp6') return tcpRows();
        return readFile(file, encoding);
      },
      execFile: async (file, args) => {
        if (platform === 'darwin') throw lsofError();
        if (file === 'netstat.exe') return { stdout: netstat([8791, 8792]) };
        assert.equal(file, 'powershell.exe');
        return { stdout: JSON.stringify({ currentSid: 'S-1-me', owners: [{ returnValue: 2 }] }) };
      },
      connect: async port => { probes.push(port); return port === 8791; },
    });
    assert.deepEqual(result, { port: 8801, terminalPort: 8802, changed: true, conflict: null });
    assert.ok(probes.includes(8801));
    assert.ok(probes.includes(8802));
  });
}

test('failed atomic replacement leaves no temporary file', async t => {
  const f = await fixture(t);
  let prepared = false;
  await assert.rejects(resolvePorts({
    ...f.options,
    getOwner: async port => {
      if (port === 8801 && !prepared) {
        prepared = true;
        await rm(f.settingsPath);
        await mkdir(f.settingsPath);
      }
      return port === 8791 ? 'other' : 'free';
    },
  }), /PORTS_SETTINGS_WRITE_FAILED/);
  assert.deepEqual(await readdir(f.data), ['settings.json']);
  assert.ok((await stat(f.settingsPath)).isDirectory());
});

test('exhausted candidates fail without changing the settings file', async t => {
  const f = await fixture(t);
  const before = await readFile(f.settingsPath, 'utf8');
  let last;
  await assert.rejects(resolvePorts({
    ...f.options, getOwner: async port => { last = port; return 'other'; },
  }), /PORTS_NO_FREE_PAIR/);
  assert.equal(last, 65535);
  assert.equal(await readFile(f.settingsPath, 'utf8'), before);
});

test('settings read errors are internal errors, not missing settings', async t => {
  const f = await fixture(t);
  await assert.rejects(resolvePorts({
    ...f.options, readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  }), /PORTS_SETTINGS_READ_FAILED/);
});

test('unsupported platform and failed connection are unknown, not other', async t => {
  const f = await fixture(t, blocked());
  assert.deepEqual(await resolvePorts({ ...f.options, platform: 'unsupported', connect: async () => true }), defaults);
  assert.deepEqual(await resolvePorts({
    ...f.options, platform: 'darwin', uid: 501,
    execFile: async () => { throw lsofError(); }, connect: async () => { throw new Error('denied'); },
  }), defaults);
});

test('CLI prints exactly one JSON line without inspecting overridden ports', async t => {
  const f = await fixture(t);
  const { STEWARD_TERMINAL_PORT: _terminal, ...env } = process.env;
  const result = await execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', cli], {
    env: { ...env, HOME: f.home, STEWARD_DATA_DIR: f.data, STEWARD_PORT: '9410' },
  });
  assert.equal(result.stdout, JSON.stringify({ ...defaults, port: 9410 }) + '\n');
  assert.equal(result.stderr, '');
});

test('CLI invocation through a symlink still prints its JSON line', async t => {
  const f = await fixture(t);
  const link = path.join(f.home, 'ports-link.ts');
  await symlink(cli, link);
  const result = await execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', link], {
    env: { ...process.env, HOME: f.home, STEWARD_DATA_DIR: f.data, STEWARD_PORT: '9410', STEWARD_TERMINAL_PORT: '9411' },
  });
  assert.equal(result.stdout, JSON.stringify({ ...defaults, port: 9410, terminalPort: 9411 }) + '\n');
  assert.equal(result.stderr, '');
});

test('CLI internal error exits 1 with stderr reason and no stdout', async t => {
  const f = await fixture(t);
  await writeFile(f.settingsPath, '{broken');
  const { STEWARD_PORT: _port, STEWARD_TERMINAL_PORT: _terminal, ...env } = process.env;
  await assert.rejects(execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', cli], {
    env: { ...env, HOME: f.home, STEWARD_DATA_DIR: f.data },
  }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /PORTS_SETTINGS_INVALID/);
    return true;
  });
});

test('import is silent and never runs CLI', async t => {
  const f = await fixture(t);
  await writeFile(f.settingsPath, '{broken');
  const result = await execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', `await import(${JSON.stringify(new URL('../src/ports.ts', import.meta.url).href)})`], {
    env: { ...process.env, HOME: f.home, STEWARD_DATA_DIR: f.data },
  });
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

async function listenRandom(t) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.listening ? server.close(error => error ? reject(error) : resolve()) : resolve()));
  const port = server.address().port;
  assert.ok(port > 8793, 'ephemeral ports must never touch 879x');
  return { server, port };
}

test('real random TCP ports: current user is mine and closed socket is free', async t => {
  const mine = await listenRandom(t);
  const free = await listenRandom(t);
  await new Promise((resolve, reject) => free.server.close(error => error ? reject(error) : resolve()));
  const f = await fixture(t, { server: { port: mine.port, terminalPort: free.port, publicUrl: 'https://example.test' } });
  const probes = [];
  const result = await resolvePorts({
    ...f.options,
    connect: async port => {
      probes.push(port);
      return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
      });
    },
  });
  assert.deepEqual(result, { port: mine.port, terminalPort: free.port, changed: false, conflict: null });
  assert.deepEqual(probes, [free.port]);
});

test('real Windows: a port owned by another account is replaced within the App time limit', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  // 135 埠由系統服務帳號持有,每台 Windows 都有
  const free = await listenRandom(t);
  await new Promise((resolve, reject) => free.server.close(error => error ? reject(error) : resolve()));
  const f = await fixture(t, { server: { port: 135, terminalPort: free.port, hosts: ['127.0.0.1'] } });
  const started = Date.now();
  const result = await resolvePorts(f.options);
  assert.equal(result.changed, true);
  assert.equal(result.conflict, null);
  assert.ok(result.port >= 8801 && result.terminalPort === result.port + 1);
  assert.equal(JSON.parse(await readFile(f.settingsPath, 'utf8')).server.port, result.port);
  assert.ok(Date.now() - started < 15_000, 'the App waits at most 15 seconds');
});

test('real connection implementation on random closed TCP port is free', async t => {
  const free = await listenRandom(t);
  await new Promise((resolve, reject) => free.server.close(error => error ? reject(error) : resolve()));
  const f = await fixture(t, { server: { port: free.port, terminalPort: free.port, publicUrl: 'https://example.test' } });
  assert.deepEqual(await resolvePorts(f.options), { port: free.port, terminalPort: free.port, changed: false, conflict: null });
});
