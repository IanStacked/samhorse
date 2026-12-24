// `scripts/rollback.sh` is the undo for a bad publish and changes the live site, so where it takes
// its key from, and when it changes nothing, is pinned here against a stand-in for Cloudflare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(new URL('..', import.meta.url).pathname, 'scripts', 'rollback.sh');
const KEYS = [
  { key: 'CLOUDFLARE_API_TOKEN', value: 'tok-secret' },
  { key: 'CLOUDFLARE_ACCOUNT_ID', value: 'acc' },
];

// Stands in for mise's python3 shim, which refuses to start under a mise.toml nobody has trusted.
const SHIM = `#!/bin/sh
d=$PWD
while [ "$d" != / ]; do
  [ -f "$d/mise.toml" ] && { echo "mise ERROR $d/mise.toml is not trusted" >&2; exit 1; }
  d=$(dirname "$d")
done
PATH=$REAL_PATH exec python3 "$@"
`;

async function rollback(args, secrets, rows, keys = {}) {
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
  writeFileSync(join(home, 'python3'), SHIM);
  chmodSync(join(home, 'python3'), 0o755);
  const checkout = join(home, 'checkout');
  mkdirSync(checkout);
  writeFileSync(join(checkout, 'mise.toml'), '[tools]\nnode = "22"\n');
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${home}:${process.env.PATH}`,
    REAL_PATH: process.env.PATH,
    BWS_ACCESS_TOKEN: '',
    CLOUDFLARE_API_TOKEN: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    CLOUDFLARE_API_BASE: `http://127.0.0.1:${server.address().port}`,
    ...keys,
  };
  const done = await new Promise((resolve) => {
    execFile('bash', [SCRIPT, ...args], { env, cwd: checkout }, (error, out, err) =>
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

test('reports a rollback that worked as worked when the keys are already set', async () => {
  const r = await rollback(['dep-1'], '', [], {
    CLOUDFLARE_API_TOKEN: 'tok-secret',
    CLOUDFLARE_ACCOUNT_ID: 'acc',
  });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Rollback succeeded/);
  assert.equal(r.asked.length, 1);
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
