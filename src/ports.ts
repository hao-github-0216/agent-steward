import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export type PortOwner = 'free' | 'mine' | 'other' | 'unknown';
export type PortsResult = {
  port: number;
  terminalPort: number;
  changed: boolean;
  conflict: number | null;
};

export type ResolvePortsOptions = {
  env?: Record<string, string | undefined>;
  platform?: string;
  uid?: number;
  homedir?: () => string;
  readFile?: (file: string, encoding: 'utf8') => Promise<string>;
  execFile?: (file: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>;
  connect?: (port: number) => Promise<boolean>;
  getOwner?: (port: number) => Promise<PortOwner>;
};

type JsonObject = Record<string, unknown>;
type Dependencies = {
  platform: string;
  uid: number | undefined;
  readFile: NonNullable<ResolvePortsOptions['readFile']>;
  execFile: NonNullable<ResolvePortsOptions['execFile']>;
  connect: NonNullable<ResolvePortsOptions['connect']>;
};

const runFile = promisify(execFileCallback);

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorCode(error: unknown): string | number | undefined {
  return (error as { code?: string | number } | null)?.code;
}

async function loadSettings(file: string, read: Dependencies['readFile']): Promise<JsonObject> {
  let text: string;
  try {
    text = await read(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return {};
    throw new Error('PORTS_SETTINGS_READ_FAILED', { cause: error });
  }
  try {
    const settings: unknown = JSON.parse(text);
    if (!isObject(settings) || (settings.server !== undefined && !isObject(settings.server))) {
      throw new Error('invalid object');
    }
    return settings;
  } catch (error) {
    throw new Error('PORTS_SETTINGS_INVALID', { cause: error });
  }
}

function probeHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host });
    socket.setTimeout(750);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', error => {
      socket.destroy();
      if (['ECONNREFUSED', 'EAFNOSUPPORT', 'ENETUNREACH', 'EADDRNOTAVAIL'].includes(errorCode(error) as string)) resolve(false);
      else reject(error);
    });
    socket.once('timeout', () => { socket.destroy(); reject(new Error('PORTS_CONNECT_TIMEOUT')); });
  });
}

async function canConnect(port: number): Promise<boolean> {
  const probes = await Promise.allSettled([probeHost(port, '127.0.0.1'), probeHost(port, '::1')]);
  if (probes.some(probe => probe.status === 'fulfilled' && probe.value)) return true;
  const failed = probes.find(probe => probe.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return false;
}

async function macOwner(port: number, deps: Dependencies): Promise<PortOwner> {
  if (deps.uid === undefined) return 'unknown';
  let output = '';
  try {
    const result = await deps.execFile('/usr/sbin/lsof', [
      '-nP', '-a', '-u', String(deps.uid), `-iTCP:${port}`, '-sTCP:LISTEN', '-t',
    ]);
    if (result.stderr?.trim()) return 'unknown';
    output = result.stdout.trim();
  } catch (error) {
    const diagnostic = (error as { stderr?: string }).stderr;
    if (errorCode(error) !== 1 || diagnostic?.trim()) return 'unknown';
  }
  if (output) return output.split(/\s+/).every(pid => /^[1-9]\d*$/.test(pid)) ? 'mine' : 'unknown';
  return await deps.connect(port) ? 'other' : 'free';
}

function linuxUids(text: string, port: number): number[] {
  const lines = text.trim().split('\n');
  if (!/\blocal_address\b/.test(lines[0]) || !/\buid\b/.test(lines[0])) throw new Error('PORTS_PROC_INVALID');
  const uids: number[] = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || !/^[\da-f]+:[\da-f]{4}$/i.test(fields[1]) || !/^[\da-f]{2}$/i.test(fields[3])) {
      throw new Error('PORTS_PROC_INVALID');
    }
    if (fields[3] !== '0A' || parseInt(fields[1].split(':')[1], 16) !== port) continue;
    if (!/^\d+$/.test(fields[7])) throw new Error('PORTS_PROC_INVALID');
    uids.push(Number(fields[7]));
  }
  return uids;
}

async function linuxOwner(port: number, deps: Dependencies): Promise<PortOwner> {
  if (deps.uid === undefined) return 'unknown';
  const tables = await Promise.all([
    deps.readFile('/proc/net/tcp', 'utf8'),
    deps.readFile('/proc/net/tcp6', 'utf8'),
  ]);
  const uids = tables.flatMap(text => linuxUids(text, port));
  if (uids.some(uid => uid !== deps.uid)) return 'other';
  if (uids.length) return 'mine';
  return await deps.connect(port) ? 'unknown' : 'free';
}

/** Windows:真的占一下這個埠,占得到就是空的。連到沒人聽的埠要等約 2 秒才會被拒絕,所以不用連線判斷。 */
function cannotBind(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(false)));
  });
}

/** 從 netstat -ano 找出正在聽這個埠的程序。狀態欄的文字會隨系統語言改變,所以改看遠端埠是不是 0。 */
function listeningPids(output: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*TCP\s+\S+:(\d+)\s+\S+:(\d+)\s.*?(\d+)\s*$/.exec(line);
    if (match && Number(match[1]) === port && match[2] === '0') pids.add(Number(match[3]));
  }
  return [...pids];
}

async function windowsOwner(port: number, deps: Dependencies): Promise<PortOwner> {
  // PowerShell 啟動要好幾秒,所以先用 netstat 找程序,有人在聽才查是哪個帳號
  const listening = await deps.execFile('netstat.exe', ['-ano']);
  const pids = listeningPids(listening.stdout, port);
  if (!pids.length) return await deps.connect(port) ? 'unknown' : 'free';
  const script = `
$ErrorActionPreference = 'Stop'
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owners = @(${pids.join(', ')} | ForEach-Object {
  try {
    $process = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $_)
    if ($null -eq $process) { [PSCustomObject]@{ returnValue = $null; sid = $null } }
    else {
      $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
      [PSCustomObject]@{ returnValue = $owner.ReturnValue; sid = $owner.Sid }
    }
  } catch { [PSCustomObject]@{ returnValue = $null; sid = $null } }
})
[PSCustomObject]@{ currentSid = $currentSid; owners = @($owners) } | ConvertTo-Json -Depth 4 -Compress
`;
  const result = await deps.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  if (result.stderr?.trim()) return 'unknown';
  const response: unknown = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
  if (!isObject(response) || !Array.isArray(response.owners)) return 'unknown';
  if (!response.owners.length) return 'unknown';
  let unknown = false;
  for (const owner of response.owners) {
    if (!isObject(owner)) { unknown = true; continue; }
    if (owner.returnValue === 2) return 'other';
    if (owner.returnValue !== 0 || typeof owner.sid !== 'string' || !owner.sid ||
        typeof response.currentSid !== 'string' || !response.currentSid) {
      unknown = true;
    } else if (owner.sid !== response.currentSid) return 'other';
  }
  return unknown ? 'unknown' : 'mine';
}

async function getPortOwner(port: number, deps: Dependencies): Promise<PortOwner> {
  try {
    switch (deps.platform) {
      case 'darwin': return await macOwner(port, deps);
      case 'linux': return await linuxOwner(port, deps);
      case 'win32': return await windowsOwner(port, deps);
      default: return 'unknown';
    }
  } catch {
    return 'unknown';
  }
}

function hasExternalAccess(settings: JsonObject, server: JsonObject): boolean {
  const access = isObject(settings.access) ? settings.access : {};
  return Boolean(
    (isObject(access.tailscale) && access.tailscale.enabled) ||
    (isObject(access.lan) && access.lan.enabled) ||
    (typeof server.publicUrl === 'string' && server.publicUrl.length > 0) ||
    (Array.isArray(server.hosts) && server.hosts.some(host => host !== '127.0.0.1'))
  );
}

async function saveSettings(file: string, settings: JsonObject): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } catch (error) {
    throw new Error('PORTS_SETTINGS_WRITE_FAILED', { cause: error });
  } finally {
    await unlink(temporary).catch(error => { if (errorCode(error) !== 'ENOENT') throw error; });
  }
}

export async function resolvePorts(options: ResolvePortsOptions = {}): Promise<PortsResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const deps: Dependencies = {
    platform,
    uid: options.uid ?? process.getuid?.(),
    readFile: options.readFile ?? ((file, encoding) => readFile(file, encoding)),
    execFile: options.execFile ?? ((file, args) => runFile(file, args, { timeout: platform === 'win32' ? 12_000 : 5000, encoding: 'utf8', windowsHide: true })),
    connect: options.connect ?? (platform === 'win32' ? cannotBind : canConnect),
  };
  const directory = env.STEWARD_DATA_DIR || path.join((options.homedir ?? homedir)(), '.agent-steward');
  const file = path.join(directory, 'settings.json');
  const settings = await loadSettings(file, deps.readFile);
  const server = isObject(settings.server) ? settings.server : {};
  const port = env.STEWARD_PORT !== undefined ? Number(env.STEWARD_PORT) : Number(server.port ?? 8791);
  const terminalPort = env.STEWARD_TERMINAL_PORT !== undefined ? Number(env.STEWARD_TERMINAL_PORT) : Number(server.terminalPort ?? 8792);
  const unchanged: PortsResult = { port, terminalPort, changed: false, conflict: null };
  if (env.STEWARD_PORT !== undefined || env.STEWARD_TERMINAL_PORT !== undefined) return unchanged;
  if (![port, terminalPort].every(value => Number.isInteger(value) && value > 0 && value <= 65535)) {
    throw new Error('PORTS_SETTINGS_INVALID');
  }
  const owner = options.getOwner ?? ((value: number) => getPortOwner(value, deps));
  const owners = await Promise.all([owner(port), owner(terminalPort)]);
  const conflicting = owners.indexOf('other');
  if (conflicting < 0) return unchanged;
  if (hasExternalAccess(settings, server)) return { ...unchanged, conflict: [port, terminalPort][conflicting] };

  // 逐埠找相鄰且皆空閒的配對，不把無法確認歸屬的埠當成空閒。
  let previousFree = false;
  for (let candidate = 8801; candidate <= 65535; candidate++) {
    const free = await owner(candidate) === 'free';
    if (free && previousFree) {
      const replacement = { port: candidate - 1, terminalPort: candidate };
      await saveSettings(file, { ...settings, server: { ...server, ...replacement } });
      return { ...replacement, changed: true, conflict: null };
    }
    previousFree = free;
  }
  throw new Error('PORTS_NO_FREE_PAIR');
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  resolvePorts().then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(error => {
    process.stderr.write((error instanceof Error ? error.message : 'PORTS_INTERNAL_ERROR') + '\n');
    process.exitCode = 1;
  });
}
