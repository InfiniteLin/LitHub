import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { windowsRuntime } = require('../build/start-dev.cjs');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lithub-dev-runtime-test-'));
const source = path.join(directory, 'source');
const cache = path.join(directory, 'cache');
const executable = path.join(source, 'electron.exe');
const version = '44.5.1';

try {
  fs.mkdirSync(path.join(source, 'resources'), { recursive: true });
  fs.writeFileSync(executable, 'fixture executable');
  fs.writeFileSync(path.join(source, 'resources', 'default_app.asar'), 'fixture resource');
  fs.writeFileSync(path.join(source, 'snapshot_blob.bin'), 'fixture snapshot');

  // Reproduce the pre-existing incomplete destination that caused Windows EPERM.
  const incomplete = path.join(cache, `${version}-${process.arch}`);
  fs.mkdirSync(path.join(incomplete, 'resources'), { recursive: true });
  const first = windowsRuntime(executable, version, cache);
  assert.notEqual(path.dirname(first), incomplete);
  assert.equal(fs.readFileSync(first, 'utf8'), 'fixture executable');
  assert.equal(windowsRuntime(executable, version, cache), first);
  console.log('PASS incomplete legacy destination is bypassed and completed cache is reused');

  fs.unlinkSync(path.join(path.dirname(first), 'snapshot_blob.bin'));
  const second = windowsRuntime(executable, version, cache);
  assert.notEqual(second, first);
  assert.equal(fs.readFileSync(path.join(path.dirname(second), 'snapshot_blob.bin'), 'utf8'), 'fixture snapshot');
  fs.writeFileSync(path.join(path.dirname(second), 'resources', 'default_app.asar'), 'truncated');
  const third = windowsRuntime(executable, version, cache);
  assert.notEqual(third, second);
  console.log('PASS missing and truncated supporting files trigger a complete replacement cache');

  const concurrentCache = path.join(directory, 'concurrent-cache');
  const script = `
    const {windowsRuntime}=require(process.argv[1]);
    console.log(windowsRuntime(process.argv[2],process.argv[3],process.argv[4]));
  `;
  const run = promisify(execFile);
  const results = await Promise.all(Array.from({ length: 3 }, () =>
    run(process.execPath, ['-e', script, path.resolve('build/start-dev.cjs'),
      executable, version, concurrentCache], { windowsHide: true })));
  for (const result of results) {
    const runtime = path.dirname(result.stdout.trim());
    assert.equal(fs.readFileSync(path.join(runtime, 'electron.exe'), 'utf8'), 'fixture executable');
    assert.equal(fs.readFileSync(path.join(runtime, 'resources', 'default_app.asar'), 'utf8'), 'fixture resource');
    assert.ok(fs.existsSync(path.join(runtime, '.lithub-ready.json')));
  }
  console.log('PASS simultaneous launches each receive a complete runtime without destination conflicts');
} finally {
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
  fs.rmSync(directory, { recursive: true, force: true });
}
