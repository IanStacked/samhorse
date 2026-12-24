// `scripts/rollback.sh` is the undo for a bad publish and changes the live site, so where it takes
// its key from, and when it changes nothing, is pinned here against a stand-in for Cloudflare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(new URL('..', import.meta.url).pathname, 'scripts', 'rollback.sh');
const KEYS = [
  { key: 'CLOUDFLARE_API_TOKEN', value: 'tok-secret' },
  { key: 'CLOUDFLARE_ACCOUNT_ID', value: 'acc' },
];

async function rollback(args, secrets, rows) {
  const asked = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    res.end(JSON.stringify({ success: true, result: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const home = mkdtempSync(join(tmpdir(), 'rollback-'));
  writeFileSync(join(home, '.secrets.sh'), secrets);
  const stub = `#!/bin/sh\n[ "$BWS_ACCESS_TOKEN" = open ] || exit 1\ncat <<'EOF'\n${JSON.stringify(rows)}\nEOF\n`;
  writeFileSync(join(home, 'bws'), stub);
  chmodSync(join(home, 'bws'), 0o755);
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${home}:${process.env.PATH}`,
    BWS_ACCESS_TOKEN: '',
    CLOUDFLARE_API_TOKEN: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    CLOUDFLARE_API_BASE: `http://127.0.0.1:${server.address().port}`,
  };
  const done = await new Promise((resolve) => {
    // Run outside the repo: under an untrusted mise.toml the python3 shim refuses to start.
    execFile('bash', [SCRIPT, ...args], { env, cwd: home }, (error, out, err) =>
      resolve({ code: error ? error.code : 0, out: out + err }),
    );
  });
  await new Promise((resolve) => server.close(resolve));
  return { ...done, asked };
}

test('takes its key from Bitwarden when none is set, and prints none of it', async () => {
  const r = await rollback(['dep-1'], 'export BWS_ACCESS_TOKEN=open', KEYS);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.asked, [
    'POST /accounts/acc/pages/projects/samhorse/deployments/dep-1/rollback Bearer tok-secret',
  ]);
  assert.ok(!r.out.includes('tok-secret'));
});

for (const [name, secrets, rows] of [
  ['no Bitwarden login', '', KEYS],
  ['a Bitwarden that will not open', 'export BWS_ACCESS_TOKEN=stale', KEYS],
  ['no key in Bitwarden', 'export BWS_ACCESS_TOKEN=open', KEYS.slice(1)],
]) {
  test(`changes nothing with ${name}`, async () => {
    const r = await rollback(['dep-1'], secrets, rows);
    assert.equal(r.code, 1);
    assert.match(r.out, /Nothing changed/);
    assert.deepEqual(r.asked, []);
  });
}
