import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const entry = resolve('dist/index.js');
const scratch = mkdtempSync(join(tmpdir(), 'ACP session '));
const globalDir = join(process.env.RUNNER_TEMP, 'Claude global');
const localDir = join(process.env.RUNNER_TEMP, 'Claude project', 'node_modules', '.bin');
const native = join(globalDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
const globalShim = join(globalDir, 'claude.cmd');
const baseline = process.argv[2] === 'baseline';
const localEnv = {
  ...process.env,
  CLAUDE_CONFIG_DIR: scratch,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ANTHROPIC_API_KEY: 'local-smoke-only',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
};
assert.match(execFileSync(native, ['--version'], { encoding: 'utf8' }), /2\.1\.331/);

async function session(version, cli, expected) {
  const env = { ...localEnv, CLAUDE_CODE_EXECUTABLE: cli };
  const child = spawn(process.execPath, [entry], { cwd: scratch, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  child.stderr.pipe(process.stderr);
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 60_000);
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(id, method, params) {
    send({ id, method, params });
    for (;;) {
      const { value, done } = await messages.next();
      assert.ok(!done, 'agent exited before ' + method);
      const message = JSON.parse(value);
      if (message.method === undefined && message.id === id) return message;
      if (message.method && message.id !== undefined)
        send({ id: message.id, error: { code: -32601, message: 'Method not supported by smoke client' } });
    }
  }
  try {
    const init = await request(1, 'initialize', version === 1 ? { protocolVersion: 1, clientCapabilities: {} } :
      { protocolVersion: 2, info: { name: 'session-smoke', version: '1' }, capabilities: {} });
    assert.equal(init.result?.protocolVersion, version, JSON.stringify(init.error));
    const created = await request(2, 'session/new', { cwd: scratch, mcpServers: [] });
    const result = created.result?.sessionId ?? created.error;
    console.log(JSON.stringify({ protocol: version, cli, result }));
    if (expected === 'session') {
      assert.equal(typeof created.result?.sessionId, 'string');
      assert.ok(created.result.sessionId.length > 0);
    } else {
      assert.equal(created.error?.code, -32603);
      if (expected === 'EINVAL') assert.match(JSON.stringify(created.error), /spawn EINVAL/);
      else {
        assert.ok(created.error.message.includes(cli), created.error.message);
        assert.match(created.error.message, /claude\.exe/i);
        assert.match(created.error.message, /unset CLAUDE_CODE_EXECUTABLE/i);
      }
    }
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 7000);
    await exited;
    clearTimeout(stop);
    lines.close();
  }
}

for (const version of [1, 2]) {
  await session(version, native, 'session');
  for (const shim of [globalShim, join(localDir, 'claude.cmd')]) {
    if (!baseline) assert.match(execFileSync(process.execPath, [entry, '--cli', '--version'], {
      env: { ...localEnv, CLAUDE_CODE_EXECUTABLE: shim }, encoding: 'utf8' }), /2\.1\.331/);
    await session(version, shim, baseline ? 'EINVAL' : 'session');
  }
}
if (!baseline) {
  const original = readFileSync(globalShim, 'utf8');
  writeFileSync(globalShim, original.replace('SETLOCAL', 'SETLOCAL\r\nSET CUSTOM_CONFIG=1'));
  for (const version of [1, 2]) await session(version, globalShim, 'diagnostic');
  const batch = join(globalDir, 'custom.bat');
  writeFileSync(batch, '@echo off\r\n');
  await session(1, batch, 'diagnostic');
  const skipped = join(process.env.RUNNER_TEMP, 'Skipped postinstall', 'claude.cmd');
  await session(1, skipped, 'diagnostic');
}
