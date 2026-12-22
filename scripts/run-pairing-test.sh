#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
exec python3 - "$ROOT" "$@" <<'PY'
import argparse
import http.cookiejar
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = Path(sys.argv[1])
OUT = Path('/tmp/claude-501')
DERIVED = OUT / 'pairB-derived'
PROJECT = ROOT / 'ios-native/Steward.xcodeproj'
BUNDLE = 'io.github.haogithub0216.agentsteward.native'
TIMEOUT = ROOT / 'scripts/mosh-ios/with-timeout.py'
CASES = [
    'testFreshInstallOpensColdPairingLink',
    'testManualPairingReachesDashboard',
    'testInvalidCodeShowsTheServerError',
    'testRememberedServersSwitchRenameAndRemove',
    'testUnreachableTailnetShowsOfflineGuidance',
    'testUnreachablePairingShowsTailscaleGuidance',
    'testPastedPairingLinkUsesFallbackURL',
]
parser = argparse.ArgumentParser(description='Run real pairing flows against two loopback-only isolated stewards.',
    epilog='Examples:\n  sh scripts/run-pairing-test.sh --phase probe\n  sim-lock run --name agent-steward:pairing -- sh scripts/run-pairing-test.sh',
    formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument('--phase', choices=['all', 'probe', 'build', 'test'], default='all', help='Probe the server API, build only, test existing build, or build and test (default).')
parser.add_argument('--device', choices=['both', 'iphone', 'ipad'], default='both', help='Simulator family (default: both).')
parser.add_argument('--case', choices=CASES, help='Run one new UI test, rather than the full pairing suite.')
args = parser.parse_args(sys.argv[2:])
OUT.mkdir(parents=True, exist_ok=True)
os.umask(0o077)
servers = []
booted = []


def run(command, **kwargs):
    return subprocess.run(command, check=True, text=True, capture_output=True, **kwargs).stdout.strip()


def unused_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class WaitingForServer(Exception):
    pass


class IsolatedSteward:
    def __init__(self, label, host):
        self.temp = tempfile.TemporaryDirectory(prefix='steward-pairing-' + label + '-')
        self.home = Path(self.temp.name)
        self.data = self.home / 'data'
        self.data.mkdir()
        self.port = unused_port()
        self.url = f'http://{host}:{self.port}/'
        self.password = secrets.token_urlsafe(24)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('HERDR_', 'STEWARD_'))}
        self.env.update(HOME=str(self.home), USERPROFILE=str(self.home), XDG_CONFIG_HOME=str(self.home),
                        XDG_RUNTIME_DIR=str(self.home / 'run'), APPDATA=str(self.home), TMPDIR=str(self.home),
                        STEWARD_DATA_DIR=str(self.data), STEWARD_HOSTS='127.0.0.1', STEWARD_PORT=str(self.port),
                        STEWARD_TERMINAL_PORT=str(unused_port()), STEWARD_DESKTOP='1', STEWARD_APP_DIR=str(ROOT),
                        HERDR_SOCKET_PATH=str(self.home / 'herdr.sock'),
                        GIT_CONFIG_GLOBAL=str(self.home / 'gitconfig'), GIT_CONFIG_NOSYSTEM='1')
        herdr = self.home / 'herdr'
        herdr.write_text('#!/bin/sh\nexit 1\n')
        herdr.chmod(0o755)
        self.env['HERDR_BIN_PATH'] = str(herdr)
        script = '''import {DEFAULTS} from './src/settings.ts';
import {randomBytes,scryptSync} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const config=structuredClone(DEFAULTS); config.aiDetected=true; config.setupDone=true;
config.server.tailnetBindReviewed=true; config.access.lan.enabled=false;
config.access.tailscale.enabled=true; config.server.publicUrl=process.env.PAIRING_TEST_URL;
config.patrol.enabled=false;
const salt=randomBytes(16); config.access.passwordHash=['scrypt',salt.toString('hex'),scryptSync(process.env.PAIRING_TEST_PASSWORD,salt,32).toString('hex')].join('$');
writeFileSync(process.env.STEWARD_DATA_DIR+'/settings.json',JSON.stringify(config));'''
        run(['node', '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], cwd=ROOT,
            env={**self.env, 'PAIRING_TEST_PASSWORD': self.password, 'PAIRING_TEST_URL': self.url})
        self.http = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.log = open(OUT / ('pairB-server-' + label + '.log'), 'w')
        self.child = subprocess.Popen(['node', '--experimental-strip-types', '--no-warnings', str(ROOT / 'src/main.ts')],
            cwd=ROOT, env=self.env, stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        servers.append(self)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.child.poll() is not None:
                raise RuntimeError('Isolated steward exited during startup; see ' + self.log.name)
            try:
                if self.request('api/health')[0] == 200:
                    return
            except (OSError, urllib.error.URLError):
                time.sleep(0.05)
        raise RuntimeError('Isolated steward did not become ready; see ' + self.log.name)

    def request(self, path, body=None):
        request = urllib.request.Request(self.url + path, headers={'accept': 'application/json'})
        if body is not None:
            request.method = 'POST'
            request.data = json.dumps(body).encode()
            request.add_header('content-type', 'application/json')
        try:
            with self.http.open(request, timeout=5) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def pair(self):
        status, _ = self.request('api/auth/login', {'password': self.password})
        if status != 200:
            raise RuntimeError(f'Isolated HTTP login failed: {status}')
        status, pair = self.request('api/auth/pair', {})
        print(f'HTTP POST {self.url}api/auth/pair -> {status}', flush=True)
        if status == 404:
            raise WaitingForServer('WAITING_FOR_SERVER: POST /api/auth/pair returned 404')
        if status != 200:
            raise RuntimeError(f'Pair API returned {status}: {pair}')
        link = urllib.parse.urlsplit(pair['link'])
        query = urllib.parse.parse_qs(link.query)
        if link.scheme != 'agentsteward' or link.netloc != 'pair' or query.get('u') != [self.url] or query.get('c') != [pair['code']]:
            raise RuntimeError('Pair API did not return the isolated steward URL and its code')
        return pair

    def close(self):
        if self.child.poll() is None:
            self.child.stdin.close()
            try:
                self.child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.child.pid, signal.SIGTERM)
                self.child.wait(timeout=5)
        self.log.close()
        self.temp.cleanup()
        servers.remove(self)


def simulator(family):
    data = json.loads(run(['xcrun', 'simctl', 'list', '--json']))
    runtimes = sorted((r for r in data['runtimes'] if r.get('isAvailable') and '.iOS-' in r['identifier']),
                      key=lambda r: tuple(map(int, r['version'].split('.'))), reverse=True)
    if not runtimes:
        raise RuntimeError('No available iOS runtime')
    runtime = runtimes[0]['identifier']
    name = 'Steward Pairing iPhone' if family == 'iphone' else 'Steward Pairing iPad'
    existing = [d for d in data['devices'].get(runtime, []) if d.get('isAvailable') and d['name'] == name]
    if existing:
        if existing[0]['state'] != 'Shutdown':
            raise RuntimeError('Dedicated pairing simulator is already booted; refusing to reuse it')
        return existing[0]['udid'], name
    prefix = 'iPhone 17' if family == 'iphone' else 'iPad Pro'
    types = [t for t in data['devicetypes'] if t['name'].startswith(prefix)]
    if not types:
        raise RuntimeError('Required simulator device type is missing')
    return run(['xcrun', 'simctl', 'create', name, types[0]['identifier'], runtime]), name


def xcode(command, device, label, filters=(), environment=None, open_link=None, redact=()):
    log = OUT / ('pairB-' + label + '.log')
    cmd = [sys.executable, str(TIMEOUT), '1200', 'xcodebuild', command,
           '-project', str(PROJECT), '-scheme', 'Steward', '-derivedDataPath', str(DERIVED),
           '-destination', 'platform=iOS Simulator,id=' + device, '-parallel-testing-enabled', 'NO',
           '-maximum-concurrent-test-simulator-destinations', '1', '-skipPackagePluginValidation']
    if command != 'build-for-testing':
        cmd += ['-resultBundlePath', str(OUT / ('pairB-' + label + '-' + uuid.uuid4().hex + '.xcresult'))]
    cmd += list(filters)
    opened = False
    with log.open('w') as output:
        child = subprocess.Popen(cmd, env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            for line in child.stdout:
                if 'PAIRING_OPEN_URL_READY' in line and open_link is not None:
                    print('OPENURL: launching the installed App from the pairing link at ' + time.strftime('%H:%M:%S'), flush=True)
                    run(['xcrun', 'simctl', 'openurl', device, open_link], timeout=15)
                    opened = True
                for secret in redact:
                    line = line.replace(secret, '[redacted]')
                output.write(line)
            code = child.wait()
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=15)
    content = log.read_text()
    for line in content.splitlines():
        if 'error:' in line or 'Test Case ' in line or 'Executed ' in line or '** TEST ' in line:
            print(line, flush=True)
    if code != 0:
        subprocess.run(['sim-lock', 'check'], check=False)
        raise RuntimeError(f'xcodebuild {command} failed (exit {code}); see {log}')
    if open_link is not None and not opened:
        raise RuntimeError('The cold-start test did not request simctl openurl')
    return content


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)
exit_code = 0
try:
    first = IsolatedSteward('first', '127.0.0.1')
    first.pair()
    if args.phase != 'probe':
        subprocess.run(['sim-lock', 'check'], check=True)
        families = ['iphone', 'ipad'] if args.device == 'both' else [args.device]
        devices = [(family, *simulator(family)) for family in families]
        if args.phase in ('all', 'build'):
            with (OUT / 'pairB-xcodegen.log').open('w') as log:
                subprocess.run(['xcodegen', 'generate'], cwd=ROOT / 'ios-native', stdout=log, stderr=subprocess.STDOUT, check=True)
            xcode('build-for-testing', devices[0][1], 'build')
            print('PASS: pairing build-for-testing', flush=True)
        if args.phase != 'build':
            second = IsolatedSteward('second', 'localhost')
            for family, device, name in devices:
                run(['xcrun', 'simctl', 'boot', device])
                booted.append(device)
                run(['xcrun', 'simctl', 'bootstatus', device, '-b'], timeout=180)
                for case in ([args.case] if args.case else CASES):
                    subprocess.run(['xcrun', 'simctl', 'uninstall', device, BUNDLE], capture_output=True, check=False)
                    run(['xcrun', 'simctl', 'install', device, str(DERIVED / 'Build/Products/Debug-iphonesimulator/Steward.app')])
                    pair = first.pair()
                    other = second.pair()
                    bad = ('0' if pair['code'][0] != '0' else '1') + pair['code'][1:]
                    status, error = first.request('api/auth/pair/redeem', {'code': bad, 'device': 'Pairing test invalid-code probe'})
                    if status != 401 or not error.get('error'):
                        raise RuntimeError('Invalid-code probe must return a real server error')
                    fallback = 'agentsteward://pair?' + urllib.parse.urlencode([
                        ('c', pair['code']), ('u', f'http://127.0.0.1:{unused_port()}/'), ('u', first.url)])
                    values = {'PAIRING_URL': first.url, 'PAIRING_CODE': pair['code'], 'PAIRING_BAD_CODE': bad,
                              'PAIRING_ERROR': error['error'], 'PAIRING_SECOND_URL': second.url,
                              'PAIRING_SECOND_CODE': other['code'], 'PAIRING_FALLBACK_LINK': fallback}
                    environment = {**os.environ, **{'TEST_RUNNER_' + key: value for key, value in values.items()}}
                    content = xcode('test-without-building', device, family + '-' + case,
                                    ['-only-testing:StewardUITests/PairingTests/' + case], environment,
                                    pair['link'] if case == 'testFreshInstallOpensColdPairingLink' else None,
                                    [first.password, second.password, pair['code'], other['code']])
                    if not re.search(r'Test Case .*PairingTests.*' + case + r'.*passed', content):
                        raise RuntimeError(f'{family} pairing test did not pass (skips are not allowed): {case}')
                    runner = Path(run(['xcrun', 'simctl', 'get_app_container', device, BUNDLE + '.uitests.xctrunner', 'data']))
                    for screenshot in (runner / 'Documents').glob('pairB-*.png'):
                        target = OUT / (screenshot.stem + '-' + family + '.png')
                        shutil.copyfile(screenshot, target)
                    print(f'PASS: {family} {case} (not skipped)', flush=True)
                run(['xcrun', 'simctl', 'shutdown', device])
                booted.remove(device)
                print('Shutdown owned pairing simulator: ' + name + ' ' + device, flush=True)
except WaitingForServer as error:
    print(str(error), flush=True)
    exit_code = 75
finally:
    for device in booted:
        subprocess.run(['xcrun', 'simctl', 'shutdown', device], capture_output=True, check=False)
        print('Shutdown owned pairing simulator: ' + device, flush=True)
    for server in list(servers):
        server.close()
    print('Stopped all isolated pairing stewards; no production server was used', flush=True)
sys.exit(exit_code)
PY
