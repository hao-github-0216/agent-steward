#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
exec python3 - "$ROOT" "$@" <<'PY'
import argparse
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
import urllib.request
import uuid

ROOT = Path(sys.argv[1])
OUT = Path('/tmp/claude-501')
DERIVED = OUT / 'p2-derived'
PROJECT = ROOT / 'ios-native/Steward.xcodeproj'
BUNDLE = 'io.github.haogithub0216.agentsteward.native'
TIMEOUT = ROOT / 'scripts/mosh-ios/with-timeout.py'
OUT.mkdir(parents=True, exist_ok=True)
os.umask(0o077)

parser = argparse.ArgumentParser(description='Run isolated native mosh tests inside sim-lock.',
    epilog='Example: sim-lock run --name agent-steward:mosh-p2 -- sh scripts/run-mosh-p2-test.sh')
parser.add_argument('--phase', choices=['all', 'build', 'test'], default='all', help='Build and test, build only, or test without rebuilding.')
parser.add_argument('--device', choices=['both', 'iphone', 'ipad'], default='both', help='Simulator family to test (default: both).')
args = parser.parse_args(sys.argv[2:])


def run(command, **kwargs):
    return subprocess.run(command, check=True, text=True, capture_output=True, **kwargs).stdout.strip()


def mosh_pids():
    result = subprocess.run(['pgrep', '-x', 'mosh-server'], text=True, capture_output=True)
    if result.returncode not in (0, 1):
        raise RuntimeError('Cannot record mosh-server baseline')
    return {int(pid) for pid in result.stdout.split()}


baseline = mosh_pids()
owned = {}
servers = []
previous_device = None


def identity(pid):
    result = subprocess.run(['ps', '-p', str(pid), '-o', 'lstart=', '-o', 'comm='], text=True, capture_output=True)
    return result.stdout.strip() if result.returncode == 0 else None


def stop_owned(pid, expected=None):
    if pid in baseline:
        raise RuntimeError('Refusing to stop a baseline mosh-server')
    current = identity(pid)
    if not current or expected is None or current != expected:
        return
    executable = subprocess.run(['ps', '-p', str(pid), '-o', 'comm='], text=True, capture_output=True).stdout.strip()
    if Path(executable).name != 'mosh-server':
        raise RuntimeError('Recorded PID no longer belongs to mosh-server')
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 5
    while identity(pid) == current and time.monotonic() < deadline:
        time.sleep(0.05)
    if identity(pid) == current:
        os.kill(pid, signal.SIGKILL)
        deadline = time.monotonic() + 5
        while identity(pid) == current and time.monotonic() < deadline:
            time.sleep(0.05)
        if identity(pid) == current:
            raise RuntimeError('Owned mosh-server did not stop after SIGKILL')


def simulator(family):
    data = json.loads(run(['xcrun', 'simctl', 'list', '--json']))
    runtimes = sorted((r for r in data['runtimes'] if r.get('isAvailable') and r['identifier'].startswith('com.apple.CoreSimulator.SimRuntime.iOS-')),
                      key=lambda r: tuple(map(int, r['version'].split('.'))), reverse=True)
    if not runtimes:
        raise RuntimeError('No available iOS runtime')
    runtime = runtimes[0]['identifier']
    name = 'Steward P2 iPhone' if family == 'iphone' else 'Steward P2 iPad'
    existing = [d for d in data['devices'].get(runtime, []) if d.get('isAvailable') and d['name'] == name]
    if existing:
        if existing[0]['state'] != 'Shutdown':
            raise RuntimeError('The dedicated P2 simulator is already booted; do not reuse another run')
        return existing[0]['udid'], name
    prefix = 'iPhone 17' if family == 'iphone' else 'iPad Pro'
    types = [t for t in data['devicetypes'] if t['name'].startswith(prefix)]
    if not types:
        raise RuntimeError('Required simulator device type is missing')
    return run(['xcrun', 'simctl', 'create', name, types[0]['identifier'], runtime]), name


def xcode(command, device, log, filters, environment=None, redact=(), screenshot=None):
    result_bundle = OUT / ('p2-' + uuid.uuid4().hex + '.xcresult')
    cmd = [sys.executable, str(TIMEOUT), '1200', 'xcodebuild', command,
           '-project', str(PROJECT), '-scheme', 'Steward', '-derivedDataPath', str(DERIVED),
           '-destination', 'platform=iOS Simulator,id=' + device,
           '-parallel-testing-enabled', 'NO', '-maximum-concurrent-test-simulator-destinations', '1',
           '-skipPackagePluginValidation']
    if command != 'build-for-testing':
        cmd += ['-resultBundlePath', str(result_bundle), '-test-timeouts-enabled', 'YES',
                '-default-test-execution-time-allowance', '600', '-maximum-test-execution-time-allowance', '900']
    cmd += filters
    with open(log, 'w') as output:
        child = subprocess.Popen(cmd, env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            for line in child.stdout:
                for secret in redact:
                    line = line.replace(secret, '[redacted]')
                output.write(line)
                if 'P2_CAPTURE_READY' in line and screenshot is not None:
                    container = Path(run(['xcrun', 'simctl', 'get_app_container', device, BUNDLE, 'data']))
                    run(['xcrun', 'simctl', 'io', device, 'screenshot', str(screenshot)])
                    shutil.copyfile(screenshot, container / 'Documents/mosh-p2.png')
                    (container / 'Documents/mosh-p2-captured').write_text('captured')
            code = child.wait()
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=15)
    content = Path(log).read_text()
    for line in content.splitlines():
        if ('Test Case ' in line and ('MoshP2' in line or 'MoshConnected' in line or 'MoshTerminalController' in line or 'TerminalKeyBarTests' in line or 'TerminalKeyBarPadTests' in line)) or 'Executed ' in line or '** TEST ' in line:
            print(line, flush=True)
    if code != 0:
        subprocess.run(['sim-lock', 'check'], check=False)
        raise RuntimeError(f'xcodebuild {command} failed (exit {code}); see {log}')
    return content


class IsolatedSteward:
    def __init__(self, missing):
        self.temp = tempfile.TemporaryDirectory(prefix='steward-mosh-p2-')
        self.home = Path(self.temp.name)
        self.data = self.home / 'data'
        self.data.mkdir()
        self.password = secrets.token_urlsafe(24)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('HERDR_') and not k.startswith('STEWARD_')}
        self.env.update(HOME=str(self.home), USERPROFILE=str(self.home), XDG_CONFIG_HOME=str(self.home), APPDATA=str(self.home),
                        TMPDIR=str(self.home), STEWARD_DATA_DIR=str(self.data), STEWARD_HOSTS='127.0.0.1', STEWARD_PORT='18891',
                        STEWARD_DESKTOP='1', STEWARD_APP_DIR=str(ROOT), STEWARD_MOSH_BIND='127.0.0.1',
                        GIT_CONFIG_GLOBAL=str(self.home / 'gitconfig'), GIT_CONFIG_NOSYSTEM='1')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.env['STEWARD_TERMINAL_PORT'] = str(sock.getsockname()[1])
        if missing:
            self.env['STEWARD_MOSH_SERVER'] = str(self.home / 'no-mosh-server')
        else:
            self.env['STEWARD_MOSH_SERVER'] = shutil.which('mosh-server') or '/opt/homebrew/bin/mosh-server'
        herdr = self.home / 'herdr'
        herdr.write_text('#!/bin/sh\nexec /bin/bash --norc --noprofile\n')
        herdr.chmod(0o755)
        self.env['HERDR_BIN_PATH'] = str(herdr)
        script = '''import {DEFAULTS} from './src/settings.ts';
import {randomBytes,scryptSync} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const config=structuredClone(DEFAULTS); config.aiDetected=true; config.setupDone=true;
config.server.tailnetBindReviewed=true; config.access.lan.enabled=false;
const salt=randomBytes(16); config.access.passwordHash=['scrypt',salt.toString('hex'),scryptSync(process.env.P2_PASSWORD,salt,32).toString('hex')].join('$');
writeFileSync(process.env.STEWARD_DATA_DIR+'/settings.json',JSON.stringify(config));'''
        run(['node', '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], cwd=ROOT,
            env={**self.env, 'P2_PASSWORD': self.password})
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(('127.0.0.1', 18891))
        label = 'missing' if missing else 'real'
        self.log = open(OUT / ('p2-server-' + label + '.log'), 'w')
        self.child = subprocess.Popen(['node', '--experimental-strip-types', '--no-warnings', str(ROOT / 'src/main.ts')],
            cwd=ROOT, env=self.env, stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        servers.append(self)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.child.poll() is not None:
                raise RuntimeError('Isolated Steward exited during startup')
            try:
                with urllib.request.urlopen('http://127.0.0.1:18891/api/health', timeout=0.5) as response:
                    if response.status == 200:
                        return
            except Exception:
                time.sleep(0.05)
        raise RuntimeError('Isolated Steward did not become ready')

    def close(self):
        records = self.data / 'run/mosh-sessions.json'
        if records.exists():
            for session in json.loads(records.read_text()):
                pid = session['pid']
                if pid not in baseline:
                    owned.setdefault(pid, identity(pid))
                    stop_owned(pid, owned[pid])
        if self.child.poll() is None:
            self.child.stdin.close()
            try:
                self.child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.child.pid, signal.SIGTERM)
                self.child.wait(timeout=5)
        self.log.close()
        self.temp.cleanup()
        if self in servers:
            servers.remove(self)


def p0_session():
    env = {k: v for k, v in os.environ.items() if not k.startswith('HERDR_')}
    env.update(MOSH_SERVER_NETWORK_TMOUT='1300')
    env.pop('MOSH_SERVER_SIGNAL_TMOUT', None)
    result = subprocess.run(['mosh-server', 'new', '-s', '-i', '127.0.0.1', '-l', 'LANG=en_US.UTF-8', '--', '/bin/bash', '--norc', '--noprofile'],
                            env=env, text=True, capture_output=True, timeout=10)
    pid_match = re.search(r'detached, pid = (\d+)', result.stderr)
    if pid_match:
        pid = int(pid_match[1])
        if pid in baseline:
            raise RuntimeError('P0 session collided with a baseline PID')
        owned[pid] = identity(pid)
    else:
        raise RuntimeError('Could not identify the isolated P0 process')
    connection = re.search(r'^MOSH CONNECT (\d+) (\S+)$', result.stdout, re.M)
    if result.returncode != 0 or not connection:
        raise RuntimeError('Could not start the isolated P0 session')
    return pid, connection[1], connection[2]


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGINT, interrupted)
signal.signal(signal.SIGTERM, interrupted)
try:
    subprocess.run(['sim-lock', 'check'], check=True)
    families = ['iphone', 'ipad'] if args.device == 'both' else [args.device]
    devices = [(family, *simulator(family)) for family in families]
    if args.phase in ('all', 'build'):
        with open(OUT / 'p2-xcodegen.log', 'w') as log:
            subprocess.run(['xcodegen', 'generate'], cwd=ROOT / 'ios-native', stdout=log, stderr=subprocess.STDOUT, check=True)
        xcode('build-for-testing', devices[0][1], OUT / 'p2-build.log', [])
        print('PASS: P2 build-for-testing', flush=True)
    if args.phase != 'build':
        for family, device, name in devices:
            if previous_device:
                subprocess.run(['xcrun', 'simctl', 'shutdown', previous_device], check=True, capture_output=True)
                print('Shutdown owned P2 simulator: ' + previous_device, flush=True)
            previous_device = device
            subprocess.run(['sim-lock', 'check'], check=True)
            run(['xcrun', 'simctl', 'boot', device])
            run(['xcrun', 'simctl', 'bootstatus', device, '-b'], timeout=180)
            subprocess.run(['xcrun', 'simctl', 'spawn', device, 'defaults', 'delete', BUNDLE, 'serverURL'],
                           capture_output=True, check=False)
            server = IsolatedSteward(False)
            pid, p0_port, p0_key = p0_session()
            environment = {**os.environ, 'TEST_RUNNER_MOSH_P2_URL': 'http://127.0.0.1:18891/',
                           'TEST_RUNNER_MOSH_P2_PASSWORD': server.password,
                           'TEST_RUNNER_MOSH_PORT': p0_port, 'TEST_RUNNER_MOSH_KEY': p0_key}
            real = xcode('test-without-building', device, OUT / ('p2-' + family + '-real.log'),
                         ['-only-testing:StewardTests', '-skip-testing:StewardTests/MoshP2IntegrationTests/testMissingServerFallsBackAndMoshOnlyFails'], environment, [p0_key], OUT / ('p2-' + family + '.png'))
            if not re.search(r'Test Case .*testRoundTripAndNativeTerminalScreenshot.*passed', real):
                raise RuntimeError(f'{family} real integration did not pass')
            container = Path(run(['xcrun', 'simctl', 'get_app_container', device, BUNDLE, 'data']))
            screenshot = OUT / ('p2-' + family + '.png')
            shutil.copyfile(container / 'Documents/mosh-p2.png', screenshot)
            paste_keyboard = xcode('test-without-building', device, OUT / ('paste-keyboard-' + family + '.log'),
                                   ['-only-testing:StewardUITests/MoshPasteKeyboardTests'], environment, [p0_key, server.password])
            for case in ['testPasteReachesNativeMoshTerminal', 'testKeyboardButtonTogglesWithoutTerminalTap', 'testPasteReachesWebTerminalBridge']:
                if not re.search(r'Test Case .*MoshPasteKeyboardTests.*' + case + r'.*passed', paste_keyboard):
                    raise RuntimeError(f'{family} paste/keyboard case did not pass: {case}')
            for line in paste_keyboard.splitlines():
                if 'Test Case ' in line and 'MoshPasteKeyboardTests' in line:
                    print(line, flush=True)
            print(f'PASS: {family} native mosh paste, one-tap keyboard toggle, and web paste bridge (not skipped)', flush=True)
            longpress = xcode('test-without-building', device, OUT / ('longpress-' + family + '.log'),
                              ['-only-testing:StewardUITests/MoshLongPressSelectTests'], environment, [p0_key, server.password])
            for case in ['testLongPressDragShowsSelectionAndCopies', 'testDirectDragStillSendsWheelWithoutSelection']:
                if not re.search(r'Test Case .*MoshLongPressSelectTests.*' + case + r'.*passed', longpress):
                    raise RuntimeError(f'{family} long-press selection case did not pass: {case}')
            for line in longpress.splitlines():
                if 'Test Case ' in line and 'MoshLongPressSelectTests' in line:
                    print(line, flush=True)
            runner = Path(run(['xcrun', 'simctl', 'get_app_container', device, BUNDLE + '.uitests.xctrunner', 'data']))
            selection_screenshot = OUT / ('longpress-' + family + '.png')
            shutil.copyfile(runner / 'Documents/longpress.png', selection_screenshot)
            print(f'PASS: {family} long-press selection, copy, and direct-drag wheel (not skipped); screenshot={selection_screenshot}', flush=True)
            stop_owned(pid, owned[pid])
            server.close()
            print(f'PASS: {family} native mosh integration (not skipped); screenshot={screenshot}', flush=True)
            server = IsolatedSteward(True)
            environment['TEST_RUNNER_MOSH_P2_PASSWORD'] = server.password
            environment.pop('TEST_RUNNER_MOSH_PORT', None)
            environment.pop('TEST_RUNNER_MOSH_KEY', None)
            missing = xcode('test-without-building', device, OUT / ('p2-' + family + '-missing.log'),
                            ['-only-testing:StewardTests/MoshP2IntegrationTests/testMissingServerFallsBackAndMoshOnlyFails'], environment)
            if not re.search(r'Test Case .*testMissingServerFallsBackAndMoshOnlyFails.*passed', missing):
                raise RuntimeError(f'{family} missing-server integration did not pass')
            server.close()
            print(f'PASS: {family} missing mosh-server fallback and mosh-only failure (not skipped)', flush=True)
            keybar_suite = 'TerminalKeyBarTests' if family == 'iphone' else 'TerminalKeyBarPadTests'
            xcode('test-without-building', device, OUT / ('p2-' + family + '-keybar.log'), ['-only-testing:StewardUITests/' + keybar_suite])
            print(f'PASS: {family} terminal shortcut UI regression on {name}', flush=True)
finally:
    for server in list(servers):
        server.close()
    for pid, expected in owned.items():
        stop_owned(pid, expected)
    # 測試開的 mosh-server 一定綁 -i 127.0.0.1;使用者自己的 Moshi 連線不綁 127.0.0.1,測試期間開關不算殘留
    remaining = {pid for pid in mosh_pids() - baseline
                 if ' -i 127.0.0.1 ' in subprocess.run(['ps', '-o', 'command=', '-p', str(pid)],
                                                      text=True, capture_output=True).stdout + ' '}
    if remaining:
        raise RuntimeError('Non-baseline mosh-server PIDs remain: ' + str(sorted(remaining)))
    print('PASS: no new mosh-server PIDs remain; isolated Steward processes stopped', flush=True)
PY
