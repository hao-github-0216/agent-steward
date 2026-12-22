#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
exec python3 - "$ROOT" "$@" <<'PY'
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

ROOT = Path(sys.argv[1])
OUT = Path('/private/tmp/claude-501')
DERIVED = OUT / 'boardB-derived'
PROJECT = ROOT / 'ios-native/Steward.xcodeproj'
BUNDLE = 'io.github.haogithub0216.agentsteward.native'
TIMEOUT = ROOT / 'scripts/mosh-ios/with-timeout.py'
PASSWORD = 'board-cache-synthetic-test-password'
ORIGINAL = 'Synthetic live card before update'
parser = argparse.ArgumentParser(description='Verify lite boards and cached cold starts through the slow proxy, on isolated loopback stewards.',
    epilog='Examples:\n  sim-lock run --name agent-steward:board-cache -- sh scripts/run-board-cache-test.sh\n  sim-lock run --name agent-steward:board-cache -- sh scripts/run-board-cache-test.sh --device iphone --phase ui',
    formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument('--device', choices=['both', 'iphone', 'ipad'], default='both', help='Simulator family (default: both).')
parser.add_argument('--phase', choices=['all', 'build', 'unit', 'ui'], default='all', help='Build and run everything, build only, or use the existing build for unit/UI tests.')
parser.add_argument('--language', choices=['both', 'zh-Hant', 'en'], default='both', help='UI test language (default: both).')
args = parser.parse_args(sys.argv[2:])
OUT.mkdir(parents=True, exist_ok=True)
os.umask(0o077)
booted = []
servers = []


def run(command, **kwargs):
    return subprocess.run(command, check=True, text=True, capture_output=True, **kwargs).stdout.strip()


def unused_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


SEED = r'''import {DEFAULTS} from './src/settings.ts';
import {randomBytes,scryptSync} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const home=process.env.HOME, data=process.env.STEWARD_DATA_DIR;
const config=structuredClone(DEFAULTS), salt=randomBytes(16);
config.aiDetected=true; config.setupDone=true; config.patrol.enabled=false; config.push.relay='';
config.server.tailnetBindReviewed=true; config.access.lan.enabled=false;
config.access.passwordHash=['scrypt',salt.toString('hex'),scryptSync(process.env.BOARD_CACHE_PASSWORD,salt,32).toString('hex')].join('$');
writeFileSync(join(data,'settings.json'),JSON.stringify(config));
function text(n,seed) {
 let x=seed+1, value='Synthetic fixture ';
 const words=['board','project','synthetic','verify','progress','cache','mobile','next','request','result','中英','😀','完整','狀態'];
 while(Array.from(value).length<n) { x^=x<<13; x^=x>>>17; x^=x<<5; value+=words[(x>>>0)%words.length]+' '; }
 return Array.from(value).slice(0,n).join('');
}
const projects={}, cards={}, at='2026-01-01T00:00:00.000Z';
for(let i=0;i<64;i++) {
 const id='boardB-project-'+i, root=join(home,'projects',String(i)); mkdirSync(root,{recursive:true});
 projects[id]={id,root,name:'Synthetic project '+i,kind:'project',status:i<4?'active':'closed',private:false,createdAt:at,lastActivityAt:at,
 state:{goal:text(400,i),progress:text(2000,i+100),nextSteps:Array.from({length:6},(_,j)=>text(180,i*100+j)),
 blockers:[text(170,i+300)],decisions:Array.from({length:12},(_,j)=>text(180,i*200+j)),
 recent:Array.from({length:8},(_,j)=>({at,agent:'pi',summary:text(240,i*300+j)})),updatedAt:at}};
}
for(let i=0;i<160;i++) {
 const id='boardB-card-'+i;
 cards[id]={id,projectId:'boardB-project-'+(i%64),title:'Synthetic work card '+i,agent:'pi',column:i<115?'done':i<134?'rejected':'proposed',
 instructions:text(1500,10000+i),note:text(700,20000+i),doneCriteria:text(400,30000+i),createdAt:at,updatedAt:at};
}
projects['boardB-project-0'].name='CACHE BOARD';
cards['boardB-live']={id:'boardB-live',projectId:'boardB-project-0',title:'Synthetic live card before update',agent:'pi',column:'proposed',
 instructions:text(400,40000),note:'Synthetic note',doneCriteria:'Synthetic criteria',createdAt:at,updatedAt:at};
cards['boardB-done']={id:'boardB-done',projectId:'boardB-project-0',title:'Synthetic done card',agent:'pi',column:'done',
 instructions:text(480,50000)+' BOARD_CACHE_FULL_INSTRUCTIONS_😀_END',note:'Synthetic full note END',doneCriteria:'Synthetic full criteria END',createdAt:at,updatedAt:'2026-01-02T00:00:00.000Z'};
writeFileSync(join(data,'state.json'),JSON.stringify({version:1,projects,cards,cursors:{}}));'''

PROXY = r'''import {createServer as tcpServer,createConnection} from 'node:net';
import {createServer as httpServer} from 'node:http';
import {pathToFileURL} from 'node:url';
const {createSlowProxy}=await import(pathToFileURL(process.env.BOARD_CACHE_ROOT+'/test/helpers/slow-proxy.mjs'));
const targetPort=Number(process.env.BOARD_CACHE_TARGET), base='http://127.0.0.1:'+targetPort;
let holdUntil=0;
const sockets=new Set(), proxies=new Set();
async function closeProxy(proxy) { if(proxies.delete(proxy)) await proxy.close(); }
const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json',origin:base},body:JSON.stringify({password:process.env.BOARD_CACHE_PASSWORD})});
if(!login.ok) throw new Error('Proxy control login failed');
const cookie=login.headers.get('set-cookie').split(';')[0]; await login.arrayBuffer();
const front=tcpServer(async client=>{
 sockets.add(client); client.pause(); client.setNoDelay(true);
 client.on('error',()=>client.destroy()); client.once('close',()=>sockets.delete(client));
 const proxy=await createSlowProxy({targetPort,delayMs:110,bytesPerSecond:40000,holdMs:Math.max(0,holdUntil-Date.now())});
 proxies.add(proxy);
 if(client.destroyed) { await closeProxy(proxy); return; }
 const upstream=createConnection({host:'127.0.0.1',port:proxy.port}); sockets.add(upstream); upstream.setNoDelay(true);
 upstream.on('error',()=>client.destroy());
 upstream.once('close',()=>{sockets.delete(upstream);client.destroy();});
 client.once('close',()=>{upstream.destroy();closeProxy(proxy).catch(()=>{});});
 upstream.once('connect',()=>{client.pipe(upstream);upstream.pipe(client);client.resume();});
});
async function reset(holdMs) {
 for(const socket of sockets) socket.destroy(); sockets.clear();
 await Promise.all([...proxies].map(closeProxy)); holdUntil=Date.now()+holdMs;
}
const control=httpServer(async(req,res)=>{
 try {
  let raw=''; for await(const part of req) { raw+=part; if(raw.length>2048) throw new Error('Request too large'); }
  const input=raw?JSON.parse(raw):{};
  if(req.method==='POST'&&req.url==='/configure') {
   if(!Number.isInteger(input.holdMs)||input.holdMs<0||input.holdMs>20000) throw new Error('Invalid holdMs');
   await reset(input.holdMs);
  } else if(req.method==='POST'&&req.url==='/update') {
   if(typeof input.title!=='string'||input.title.length>200) throw new Error('Invalid synthetic title');
   const result=await fetch(base+'/api/cards/boardB-live',{method:'POST',headers:{cookie,origin:base,'content-type':'application/json'},body:JSON.stringify({title:input.title})});
   if(!result.ok) throw new Error('Synthetic update failed: '+result.status); await result.arrayBuffer();
  } else { res.writeHead(404).end(); return; }
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true,holdUntil}));
 } catch(error) { res.writeHead(500,{'content-type':'application/json'}).end(JSON.stringify({error:String(error)})); }
});
await new Promise(resolve=>front.listen(0,'127.0.0.1',resolve));
await new Promise(resolve=>control.listen(0,'127.0.0.1',resolve));
console.log(JSON.stringify({url:'http://127.0.0.1:'+front.address().port+'/',control:'http://127.0.0.1:'+control.address().port+'/'}));
async function close() { await reset(0);front.close();control.closeAllConnections();control.close();process.exit(0); }
process.on('SIGTERM',close); process.stdin.resume(); process.stdin.on('end',close);'''


class IsolatedSteward:
    def __init__(self):
        self.temp = tempfile.TemporaryDirectory(prefix='steward-boardB-')
        self.home = Path(self.temp.name)
        self.data = self.home / 'data'
        self.data.mkdir()
        self.port = unused_port()
        self.base = f'http://127.0.0.1:{self.port}/'
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('HERDR_', 'STEWARD_', 'BOARD_CACHE_'))}
        self.env.update(HOME=str(self.home), USERPROFILE=str(self.home), XDG_CONFIG_HOME=str(self.home),
                        XDG_RUNTIME_DIR=str(self.home / 'run'), APPDATA=str(self.home), TMPDIR=str(self.home),
                        STEWARD_DATA_DIR=str(self.data), STEWARD_HOSTS='127.0.0.1', STEWARD_PORT=str(self.port),
                        STEWARD_TERMINAL_PORT=str(unused_port()), STEWARD_DESKTOP='1', STEWARD_APP_DIR=str(ROOT),
                        HERDR_SOCKET_PATH=str(self.home / 'no-herdr.sock'),
                        GIT_CONFIG_GLOBAL=str(self.home / 'gitconfig'), GIT_CONFIG_NOSYSTEM='1', BOARD_CACHE_PASSWORD=PASSWORD)
        herdr = self.home / 'herdr'
        herdr.write_text('#!/bin/sh\nexit 1\n')
        herdr.chmod(0o755)
        self.env['HERDR_BIN_PATH'] = str(herdr)
        run(['node', '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', SEED], cwd=ROOT, env=self.env)
        self.log = open(OUT / ('boardB-server-' + uuid.uuid4().hex + '.log'), 'w')
        self.child = subprocess.Popen(['node', '--experimental-strip-types', '--no-warnings', str(ROOT / 'src/main.ts')],
            cwd=ROOT, env=self.env, stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        self.proxy = None
        servers.append(self)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.child.poll() is not None:
                raise RuntimeError('Isolated steward exited; see ' + self.log.name)
            try:
                with urllib.request.urlopen(self.base + 'api/health', timeout=0.5) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError('Isolated steward did not become ready; see ' + self.log.name)
        self.proxy = subprocess.Popen(['node', '--input-type=module', '-e', PROXY], cwd=ROOT,
            env={**self.env, 'BOARD_CACHE_ROOT': str(ROOT), 'BOARD_CACHE_TARGET': str(self.port)},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True, start_new_session=True)
        ready, _, _ = select.select([self.proxy.stdout], [], [], 15)
        if not ready:
            raise RuntimeError('Slow proxy did not start; see ' + self.log.name)
        config = json.loads(self.proxy.stdout.readline())
        self.url = config['url']
        self.control = config['control']
        print(f'ISOLATED: {self.url} -> slow-proxy (110 ms each way, 40000 bytes/s) -> {self.base}', flush=True)

    def close(self):
        for child in [self.proxy, self.child]:
            if child and child.poll() is None:
                child.stdin.close()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGTERM)
                    child.wait(timeout=5)
        self.log.close()
        self.temp.cleanup()
        servers.remove(self)

    def control_request(self, path, body):
        request = urllib.request.Request(self.control + path, method='POST', data=json.dumps(body).encode(),
                                         headers={'content-type': 'application/json'})
        with urllib.request.urlopen(request, timeout=5) as response:
            if response.status != 200:
                raise RuntimeError('Proxy control failed')


def simulator(family):
    data = json.loads(run(['xcrun', 'simctl', 'list', '--json']))
    runtime = sorted((r for r in data['runtimes'] if r.get('isAvailable') and '.iOS-' in r['identifier']),
                     key=lambda r: tuple(map(int, r['version'].split('.'))), reverse=True)[0]['identifier']
    name = 'Steward Pairing iPhone' if family == 'iphone' else 'Steward Pairing iPad'
    existing = [d for d in data['devices'].get(runtime, []) if d.get('isAvailable') and d['name'] == name]
    if existing:
        if existing[0]['state'] != 'Shutdown':
            raise RuntimeError('Dedicated simulator is already booted; refusing to reuse it')
        return existing[0]['udid'], name
    prefix = 'iPhone 17' if family == 'iphone' else 'iPad Pro'
    device_type = next(t for t in data['devicetypes'] if t['name'].startswith(prefix))
    return run(['xcrun', 'simctl', 'create', name, device_type['identifier'], runtime]), name


OCR = r'''import Foundation
import Vision
let arguments = Array(CommandLine.arguments.dropFirst())
let fast = arguments.first == "--fast"
let paths = fast ? Array(arguments.dropFirst()) : arguments
let request = VNRecognizeTextRequest()
request.usesCPUOnly = true
request.recognitionLevel = fast ? .fast : .accurate
request.recognitionLanguages = fast ? ["en-US"] : ["zh-Hant", "en-US"]
request.usesLanguageCorrection = true
var texts: [String] = []
for path in paths {
 let text = try autoreleasepool {
  try VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:]).perform([request])
  let observations = request.results ?? []
  let clockBottom = observations.filter {
   $0.boundingBox.midY > 0.8 && $0.topCandidates(1).first?.string.range(of: #"^\d{1,2}[:：]\d{2}"#, options: .regularExpression) != nil
  }.map { $0.boundingBox.minY }.min() ?? 0.95
  return observations.filter { $0.boundingBox.midY < clockBottom - 0.002 }.compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
 }
 texts.append(text)
}
print(String(decoding: try JSONSerialization.data(withJSONObject: texts), as: UTF8.self))
'''


def proxy_control(environment, path, body):
    request = urllib.request.Request(environment['TEST_RUNNER_BOARD_CACHE_CONTROL'] + path, method='POST',
                                     data=json.dumps(body).encode(), headers={'content-type': 'application/json'})
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response)


def visual_cold_launch(device, language, environment, locked=False):
    runner = Path(run(['xcrun', 'simctl', 'get_app_container', device, BUNDLE + '.uitests.xctrunner', 'data']))
    documents = runner / 'Documents'
    documents.mkdir(parents=True, exist_ok=True)
    arguments = ['-serverURL', environment['TEST_RUNNER_BOARD_CACHE_URL'], '-noPush', 'YES', '-mode', 'board',
                 '-isDemo', 'NO', '-demo', 'NO', '-settingsFixture', 'NO', '-terminalKeysFixture', 'NO',
                 '-faceIDLock', 'YES' if locked else 'NO', '-fakeBiometrics', 'cancel', '-AppleLanguages', '(' + language + ')',
                 '-AppleLocale', 'en_US' if language == 'en' else 'zh_TW', '-currentProject', 'boardB-project-0',
                 '-boardCollapsed', 'NO', '-allCards', 'NO', '-foldedColumns', '()']
    mode = 'locked' if locked else 'cache'
    foreground = documents / ('boardB-foreground-' + mode)
    screenshot = OUT / ('boardB-timed-' + mode + '-' + label_family(device) + '-' + language + '.png')
    configured = proxy_control(environment, 'configure', {'holdMs': 20000})
    hold_until = configured['holdUntil'] / 1000
    started_wall = time.time()
    started = time.monotonic()
    run(['xcrun', 'simctl', 'launch', device, BUNDLE, *arguments], timeout=10)
    frames = []
    update_seconds = None
    while time.time() < hold_until:
        frame = screenshot.with_name(screenshot.stem + '-frame-' + str(len(frames)) + '.jpg')
        run(['xcrun', 'simctl', 'io', device, 'screenshot', '--type=jpeg', '--mask=black', str(frame)], timeout=5)
        frames.append((time.monotonic() - started, time.time() <= hold_until, frame, foreground.exists()))
        if not locked and update_seconds is None and time.monotonic() - started >= 5:
            proxy_control(environment, 'update', {'title': 'Synthetic live card updated during hold ' + language})
            update_seconds = time.monotonic() - started
    observations = []
    first = None
    loading_frames = []
    project_frames = []
    unique = {}
    digests = []
    for _, _, frame, _ in frames:
        digest = hashlib.sha256(frame.read_bytes()).hexdigest()
        digests.append(digest)
        unique.setdefault(digest, frame)
    options = ['--fast'] if locked else []
    texts = json.loads(run([str(OUT / 'boardB-ocr'), *options, *map(str, unique.values())], timeout=40))
    if len(texts) != len(unique):
        raise RuntimeError('OCR must return a result for every unique sampled image')
    by_digest = dict(zip(unique, texts))
    for (captured_at, during_hold, frame, app_foreground), digest in zip(frames, digests):
        text = by_digest[digest]
        observation = {'seconds': captured_at, 'duringHold': during_hold, 'appForeground': app_foreground, 'frame': str(frame), 'text': text}
        observations.append(observation)
        if not during_hold:
            continue
        compact = ''.join(text.lower().split()).replace('0', 'o')
        # The first App-drawn frame is the first one showing text that only the App draws:
        # the cached project, the connecting overlay, or the cached-data banner.
        # The iPad home screen stays visible during the launch animation and must not count.
        app_drawn = any(marker in compact for marker in ('cacheboard', '連線到管家', 'connectingtothesteward',
                                                          '顯示上次', 'thelastdata'))
        if first is None and app_foreground and app_drawn:
            first = observation
            run(['sips', '--setProperty', 'format', 'png', str(frame), '--out', str(screenshot)], timeout=5)
            if not locked:
                shutil.copyfile(screenshot, documents / ('boardB-cache-' + language + '.png'))
        if 'cacheboard' in compact:
            project_frames.append(captured_at)
        if '連線到管家' in compact or 'connectingtothesteward' in compact:
            loading_frames.append(captured_at)
    screenshot.with_suffix('.json').write_text(json.dumps(observations, ensure_ascii=False, indent=2))
    result = {'seconds': first['seconds'] if first else 999, 'text': first['text'] if first else '',
              'loadingFrames': loading_frames, 'projectFrames': project_frames,
              'sampleCount': sum(1 for _, during, _, _ in frames if during), 'uniqueImageCount': len(unique),
              'maxGapSeconds': max((b[0] - a[0] for a, b in zip(frames, frames[1:]) if b[1]), default=999),
              'holdSeconds': hold_until - started_wall, 'updateSeconds': update_seconds}
    target = documents / ('boardB-locked-launch.json' if locked else 'boardB-cold-launch.json')
    temporary = target.with_suffix('.tmp')
    temporary.write_text(json.dumps(result))
    temporary.replace(target)
    print(f'BOARD_CACHE_VISUAL_FIRST_DISPLAY mode={mode} language={language} seconds={result["seconds"]:.3f} samples={result["sampleCount"]}; screenshot={screenshot}', flush=True)


def label_family(device):
    return next(family for family, udid, _ in devices if udid == device)


def xcode(command, device, label, filters=(), environment=None):
    log = OUT / ('boardB-' + label + '.log')
    cmd = [sys.executable, str(TIMEOUT), '2350', 'xcodebuild', command, '-project', str(PROJECT), '-scheme', 'Steward',
           '-derivedDataPath', str(DERIVED), '-destination', 'platform=iOS Simulator,id=' + device,
           '-parallel-testing-enabled', 'NO', '-maximum-concurrent-test-simulator-destinations', '1', '-skipPackagePluginValidation']
    if command != 'build-for-testing':
        cmd += ['-resultBundlePath', str(OUT / ('boardB-' + label + '-' + uuid.uuid4().hex + '.xcresult'))]
    cmd += list(filters)
    with log.open('w') as output:
        child = subprocess.Popen(cmd, env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        with ThreadPoolExecutor(max_workers=1) as captures:
            capture = None
            try:
                for line in child.stdout:
                    output.write(line)
                    if capture is not None and capture.done():
                        capture.result()
                    marker = re.search(r'BOARD_CACHE_(COLD|LOCKED)_LAUNCH_READY language=(\S+)', line)
                    if marker:
                        if capture is not None:
                            capture.result()
                        capture = captures.submit(visual_cold_launch, device, marker[2], environment, locked=marker[1] == 'LOCKED')
                if capture is not None:
                    capture.result()
                code = child.wait()
            finally:
                if child.poll() is None:
                    child.terminate()
                    child.wait(timeout=15)
    subprocess.run(['grep', '-E', r'\*\* TEST (EXECUTE )?(SUCCEEDED|FAILED) \*\*|error:|Executed|BOARD_CACHE_FIRST_DISPLAY|Test Case .*BoardCacheTests', str(log)], check=False)
    if code != 0:
        subprocess.run(['sim-lock', 'check'], check=False)
        subprocess.run(['tail', '-n', '50', str(log)], check=False)
        raise RuntimeError(f'xcodebuild {command} failed (exit {code}); see {log}')
    return log.read_text()


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)
try:
    subprocess.run(['sim-lock', 'check'], check=True)
    families = ['iphone', 'ipad'] if args.device == 'both' else [args.device]
    devices = [(family, *simulator(family)) for family in families]
    if args.phase in ('all', 'build'):
        with (OUT / 'boardB-xcodegen.log').open('w') as log:
            subprocess.run(['xcodegen', 'generate'], cwd=ROOT / 'ios-native', stdout=log, stderr=subprocess.STDOUT, check=True)
        xcode('build-for-testing', devices[0][1], 'build')
        print('PASS: board-cache build-for-testing', flush=True)
    if args.phase in ('all', 'ui'):
        source = OUT / 'boardB-ocr.swift'
        source.write_text(OCR)
        with (OUT / 'boardB-ocr-build.log').open('w') as log:
            subprocess.run(['xcrun', 'swiftc', str(source), '-o', str(OUT / 'boardB-ocr')], stdout=log, stderr=subprocess.STDOUT, check=True)
    if args.phase != 'build':
        for family, device, name in devices:
            run(['xcrun', 'simctl', 'boot', device])
            booted.append(device)
            run(['xcrun', 'simctl', 'bootstatus', device, '-b'], timeout=180)
            subprocess.run(['xcrun', 'simctl', 'uninstall', device, BUNDLE], capture_output=True, check=False)
            if args.phase in ('all', 'unit'):
                content = xcode('test-without-building', device, 'unit-' + family,
                                ['-only-testing:StewardTests/BoardLiteTests'])
                if not re.search(r'Test Case .*BoardLiteTests.*passed', content) or 'skipped' in content:
                    raise RuntimeError('BoardLiteTests must pass without skips')
                print('PASS: ' + family + ' BoardLiteTests', flush=True)
            if args.phase in ('all', 'ui'):
                server = IsolatedSteward()
                languages = ['zh-Hant', 'en'] if args.language == 'both' else [args.language]
                for language in languages:
                    subprocess.run(['xcrun', 'simctl', 'uninstall', device, BUNDLE], capture_output=True, check=False)
                    server.control_request('configure', {'holdMs': 0})
                    server.control_request('update', {'title': ORIGINAL})
                    case = 'testCachedBoardChinese' if language == 'zh-Hant' else 'testCachedBoardEnglish'
                    values = {'BOARD_CACHE_URL': server.url, 'BOARD_CACHE_CONTROL': server.control, 'BOARD_CACHE_PASSWORD': PASSWORD}
                    environment = {**os.environ, **{'TEST_RUNNER_' + key: value for key, value in values.items()}}
                    content = xcode('test-without-building', device, 'ui-' + family + '-' + language,
                                    ['-only-testing:StewardUITests/BoardCacheTests/' + case], environment)
                    if not re.search(r'Test Case .*BoardCacheTests.*' + case + r'.*passed', content):
                        raise RuntimeError('Board cache UI test did not pass: ' + case)
                    runner = Path(run(['xcrun', 'simctl', 'get_app_container', device, BUNDLE + '.uitests.xctrunner', 'data']))
                    for screenshot in (runner / 'Documents').glob('boardB-*-' + language + '.png'):
                        shutil.copyfile(screenshot, OUT / (screenshot.stem + '-' + family + '.png'))
                    print(f'PASS: {family} {language} cached cold start, update, full done card and App lock (not skipped)', flush=True)
                server.close()
            run(['xcrun', 'simctl', 'shutdown', device])
            booted.remove(device)
            print('Shutdown owned board-cache simulator: ' + name + ' ' + device, flush=True)
finally:
    for device in booted:
        subprocess.run(['xcrun', 'simctl', 'shutdown', device], capture_output=True, check=False)
        print('Shutdown owned board-cache simulator: ' + device, flush=True)
    for server in list(servers):
        server.close()
    print('Stopped all isolated board-cache stewards and slow proxies; no production server was used', flush=True)
PY
