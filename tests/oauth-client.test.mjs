import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { XiaomiOAuthClient, XiaomiOAuthError } from '../dist/src/xiaomi-oauth-client.js';

// Exercise the real child-process bridge with an entirely local fake SDK.
// No network, credentials, actual devices, or mi-home-cli installation needed.
test('OAuth bridge regression tests', async t => {
    const root = await mkdtemp(join(tmpdir(), 'xiaoai-oauth-test-'));
    const sdk = join(root, 'mi_home_cli');
    const log = join(root, 'calls.jsonl');
    const oldPath = process.env.PYTHONPATH;
    const oldLog = process.env.MOCK_OAUTH_LOG;
    const python = process.env.XIAOAI_TEST_PYTHON || 'python3';
    try {
        await mkdir(join(sdk, 'core'), { recursive: true });
        await writeFile(join(sdk, '__init__.py'), '');
        await writeFile(join(sdk, 'core', '__init__.py'), '');
        await writeFile(join(sdk, 'store.py'), "from pathlib import Path\nclass Profile:\n    def __init__(self, name, root):\n        self.path = Path(root) / 'profiles' / name\n        self.auth_path = self.path / 'auth.json'\n");
        await writeFile(join(sdk, 'errors.py'), "class CloudError(Exception):\n    def __init__(self, code):\n        super().__init__('private value should not leak')\n        self.code = code\nclass NetworkError(Exception): pass\nclass NotAuthenticated(Exception): pass\n");
        await writeFile(join(sdk, 'core', 'session.py'), "from types import SimpleNamespace\nclass Session:\n    def __init__(self, profile, region, timeout):\n        self.auth = SimpleNamespace(region='cn')\n    def __enter__(self): return self\n    def __exit__(self, *args): pass\n");
        await writeFile(join(sdk, 'core', 'cloud.py'), "import json, os, sys, time\nfrom mi_home_cli.errors import CloudError, NetworkError, NotAuthenticated\nclass CloudApi:\n    def __init__(self, session): pass\n    def call_action(self, did, siid, aiid, values):\n        with open(os.environ['MOCK_OAUTH_LOG'], 'a') as f:\n            f.write(json.dumps(values) + '\\n')\n        assert all(not any(isinstance(v, str) and v in a for v in values) for a in sys.argv[1:])\n        if values == ['slow-request']: time.sleep(0.8)\n        if values == ['hang-request']: time.sleep(5)\n        if values == ['limited-request']: raise CloudError(429)\n        if values == ['legacy-limit-request']: raise CloudError(-127)\n        if values == ['auth-error-request']: raise NotAuthenticated('secret')\n        if values == ['network-error-request']: raise NetworkError('secret')\n        if values == ['failure-code-request']: return {'code': -704010000}\n        if values == ['bad-response-request']: return {'unexpected': True}\n        return {'did': did, 'siid': siid, 'aiid': aiid, 'code': 0}\n    def get_props(self, params):\n        return [dict(p, code=0, value=30) for p in reversed(params)]\n    def set_props(self, params):\n        return [dict(p, code=0) for p in reversed(params)]\n");
        for (const profile of ['default','other']) {
            const dir = join(root, 'profiles', profile);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, 'auth.json'), '{}', { mode: 0o600 });
        }
        process.env.PYTHONPATH = root;
        process.env.MOCK_OAUTH_LOG = log;
        const client = new XiaomiOAuthClient('cn', { pythonPath: python, configDir: root });
        const action = (value, timeoutMs) => client.action('test-device', 5, 3, [value], { timeoutMs });
        const prop = [{ did: 'test-device', siid: 2, piid: 1 }, { did: 'test-device', siid: 2, piid: 2 }];
        const checkError = (kind, code) => e => e instanceof XiaomiOAuthError && e.kind === kind && (code === undefined || e.code === code) && !e.message.includes('secret') && !e.message.includes('private value');
        const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(s => JSON.parse(s)[0]);
        await t.test('actions, raw error codes, get/set response order, stdin privacy', async () => {
            assert.equal((await action('private-speech-content', 5000)).code, 0);
            assert.equal((await action('failure-code-request', 5000)).code, -704010000);
            assert.deepEqual((await client.getProps(prop)).map(p => p.piid), [1, 2]);
            assert.deepEqual((await client.setProps(prop.map(p => ({ ...p, value: 30 })))).map(p => p.code), [0, 0]);
            assert.deepEqual(await client.getProps([]), []);
        });
        await t.test('classified sanitized failures', async () => {
            await assert.rejects(action('limited-request', 5000), checkError('rate_limit', 429));
            await assert.rejects(action('legacy-limit-request', 5000), checkError('rate_limit', -127));
            await assert.rejects(action('auth-error-request', 5000), checkError('auth'));
            await assert.rejects(action('network-error-request', 5000), checkError('network'));
            await assert.rejects(action('bad-response-request', 5000), checkError('protocol'));
            const bad = new XiaomiOAuthClient('cn', { pythonPath: join(root, 'no-such-python'), configDir: root });
            await assert.rejects(bad.action('test-device', 5, 3, ['not-run'], { timeoutMs: 5000 }), checkError('dependency'));
        });
        await t.test('queue deadline rejects before earlier task finishes and never dispatches expired task', async () => {
            const slow = action('slow-request', 5000);
            const start = performance.now();
            await assert.rejects(action('expired-queued-request', 120), checkError('timeout'));
            assert.ok(performance.now() - start < 650);
            assert.equal((await slow).code, 0);
            assert.equal((await action('after-queue-request', 5000)).code, 0);
            assert.ok(!(await calls()).includes('expired-queued-request'));
        });
        await t.test('in-flight timeout kills child and permits subsequent calls', async () => {
            await assert.rejects(action('hang-request', 350), checkError('timeout'));
            assert.equal((await action('after-timeout-request', 5000)).code, 0);
        });
        await t.test('cooperating process lock blocks actual cloud call, releases afterward', async () => {
            const lock = join(root, 'profiles', 'default', '.xiaoai-oauth.lock');
            const holder = spawn(python, ['-c', 'import fcntl, sys, time; f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); print("locked", flush=True); time.sleep(20)', lock], { stdio: ['ignore', 'pipe', 'ignore'] });
            const closed = once(holder, 'close');
            try {
                await once(holder.stdout, 'data');
                await assert.rejects(action('locked-request', 350), checkError('timeout'));
                assert.ok(!(await calls()).includes('locked-request'));
                const other = new XiaomiOAuthClient('cn', { pythonPath: python, configDir: root, profile: 'other' });
                assert.equal((await other.action('test-device', 5, 3, ['other-profile-request'], { timeoutMs: 5000 })).code, 0);
            } finally {
                holder.kill('SIGKILL');
                await closed;
            }
            assert.equal((await action('after-lock-request', 5000)).code, 0);
        });
        await t.test('profile validation and region mismatch', async () => {
            assert.throws(() => new XiaomiOAuthClient('cn', { profile: '../secret', configDir: root }), checkError('dependency'));
            const wrong = new XiaomiOAuthClient('de', { pythonPath: python, configDir: root });
            await assert.rejects(wrong.action('test-device', 5, 3, ['wrong-region-request'], { timeoutMs: 5000 }), checkError('auth'));
        });
    } finally {
        if (oldPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = oldPath;
        if (oldLog === undefined) delete process.env.MOCK_OAUTH_LOG; else process.env.MOCK_OAUTH_LOG = oldLog;
        await rm(root, { recursive: true, force: true });
    }
});
