import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  copyFileSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const dir = mkdtempSync(join(tmpdir(), 'herdr-launch space-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
copyFileSync(
  fileURLToPath(new URL('./launch.sh', import.meta.url)),
  join(dir, 'launch.sh'),
);
writeFileSync(
  join(dir, 'index.mjs'),
  'console.log(JSON.stringify(process.argv.slice(2)));',
);
symlinkSync(process.execPath, join(dir, 'node'));
const run = (env) =>
  spawnSync(
    '/bin/sh',
    [join(dir, 'launch.sh'), 'scan', 'argument with spaces'],
    {
      env: { PATH: '/usr/bin:/bin', HOME: dir, ...env },
      encoding: 'utf8',
    },
  );

test('explicit Node override works with a restricted server PATH and spaces', () => {
  const result = run({ OPEN_LINKS_NODE: process.execPath });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['scan', 'argument with spaces']);
});
test('discovers Node on PATH without a hardcoded installation', () => {
  const result = run({ PATH: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['scan', 'argument with spaces']);
});
test('invalid explicit override fails with a useful message', () => {
  const result = run({ OPEN_LINKS_NODE: join(dir, 'missing-node') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /OPEN_LINKS_NODE must point to an executable/);
});

test("launches from the plugin root using Herdr's relative script filename", () => {
  const result = spawnSync('/bin/sh', ['launch.sh', 'setup-keys'], {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin', OPEN_LINKS_NODE: process.execPath },
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['setup-keys']);
});

const mockHerdr = join(dir, 'herdr');
writeFileSync(
  mockHerdr,
  `#!/bin/sh
case "$*" in
  'pane get test-pane')
    printf '{"result":{"pane":{"cwd":"/tmp","scroll":{"offset_from_bottom":%s,"viewport_rows":12}}}}\\n' "$SCROLL_OFFSET"
    ;;
  'pane read test-pane --source recent-unwrapped --lines 12')
    [ "$UNWRAPPED" = supported ] || exit 2
    printf '%s\\n' "$OAUTH_URL"
    ;;
  'pane read test-pane --source visible')
    printf '%s\\n' "$VISIBLE_TEXT"
    ;;
  'pane read test-pane --source visible --ansi')
    printf '\\033]8;;https://example.test/hidden\\007Docs\\033]8;;\\007\\n'
    ;;
  *) exit 2 ;;
esac
`,
  { mode: 0o700 },
);

const scopes = Array.from(
  { length: 16 },
  (_, i) => `https://www.googleapis.com/auth/example${i}`,
).join('%20');
const oauthUrl =
  `https://accounts.google.com/o/oauth2/auth?scope=${scopes}` +
  '&redirect_uri=http://localhost:65171&prompt=select_account+consent';
const wrappedUrl = oauthUrl.match(/.{1,100}/g).join('\n');

function scan(visibleText, scrollOffset = 0, unwrapped = 'supported') {
  const result = spawnSync(
    '/bin/sh',
    [fileURLToPath(new URL('./launch.sh', import.meta.url)), 'scan'],
    {
      env: {
        OPEN_LINKS_NODE: process.execPath,
        HERDR_BIN_PATH: mockHerdr,
        OPEN_LINKS_SOURCE_PANE: 'test-pane',
        SCROLL_OFFSET: String(scrollOffset),
        UNWRAPPED: unwrapped,
        VISIBLE_TEXT: visibleText,
        OAUTH_URL: oauthUrl,
      },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).map((item) => item.value);
}

test('scans a soft-wrapped OAuth URL as one byte-for-byte target', () => {
  assert.deepEqual(scan(wrappedUrl), [oauthUrl, 'https://example.test/hidden']);
});

test('uses the visible source when scrolled or unwrapping is unsupported', () => {
  const visibleUrl = 'https://example.test/visible';
  const expected = [visibleUrl, 'https://example.test/hidden'];
  assert.deepEqual(scan(visibleUrl, 5), expected);
  assert.deepEqual(scan(visibleUrl, 0, 'unsupported'), expected);
});

test('keeps the entire OAuth URL in both visible-pane fallbacks', () => {
  const visible = ('  ' + oauthUrl).match(/.{1,65}/g).join('\n');
  const expected = [oauthUrl, 'https://example.test/hidden'];
  assert.deepEqual(scan(visible, 5), expected);
  assert.deepEqual(scan(visible, 0, 'unsupported'), expected);
});
