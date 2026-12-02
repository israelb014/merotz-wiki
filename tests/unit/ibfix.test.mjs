// ib-fix.com/wiki short links (ibfix-wiki/): redirect rules checked with curl and real User-Agents against `php -S`
// (tests/router.php does what wiki/.htaccess does on the server). GitHub's releases API is a local fake – no network.
// Also: the assetlinks.json statement (App Links) and the merge into an existing file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeAssetLinks } from '../../scripts/merge-assetlinks.mjs';

const ROOT = new URL('../../ibfix-wiki/', import.meta.url).pathname;
const SITE = 'https://israelb014.github.io/merotz-wiki/';
const DL = `${SITE}download/`;
const APK = 'https://github.com/israelb014/merotz-wiki/releases/download/v1.1.0/merotz-wiki.apk';
const EXE = 'https://github.com/israelb014/merotz-wiki/releases/download/v1.1.0/merotz-wiki-setup.exe';
const UA = {
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  chromeos: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  bot: 'curl/8.5.0',
};

let api, php, port, cacheDir, fakeDir;
const release = () => ({
  tag_name: 'v1.1.0',
  assets: [
    { name: 'latest.yml', browser_download_url: 'https://github.com/israelb014/merotz-wiki/releases/download/v1.1.0/latest.yml' },
    { name: 'merotz-wiki-setup.exe.blockmap', browser_download_url: `${EXE}.blockmap` },
    { name: 'merotz-wiki-setup.exe', browser_download_url: EXE },
    { name: 'merotz-wiki.apk', browser_download_url: APK },
    { name: 'evil.apk', browser_download_url: 'https://evil.example/x.apk' },
  ],
});
// the fake API runs in its own php -S process (curl here is synchronous and would block an in-process server)
const setApiMode = (m) => writeFileSync(join(fakeDir, 'mode'), m);
const apiHits = () => { try { return readFileSync(join(fakeDir, 'hits'), 'utf8').length; } catch { return 0; } };
const NOPROXY = { no_proxy: '127.0.0.1,localhost', NO_PROXY: '127.0.0.1,localhost' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp(p) { for (let i = 0; i < 80; i++) { try { execFileSync('curl', ['-s', '--noproxy', '*', '-o', '/dev/null', `http://127.0.0.1:${p}/`]); return; } catch { await sleep(100); } } throw new Error(`port ${p} did not start`); }

before(async () => {
  fakeDir = mkdtempSync(join(tmpdir(), 'mw-fakeapi-'));
  writeFileSync(join(fakeDir, 'release.json'), JSON.stringify(release()));
  setApiMode('ok');
  cacheDir = mkdtempSync(join(tmpdir(), 'mw-ibfix-'));
  port = 18000 + Math.floor(Math.random() * 1000);
  const apiPort = port + 1000;
  api = spawn('php', ['-S', `127.0.0.1:${apiPort}`, join(ROOT, 'tests/fake-github-api.php')], { env: { ...process.env, MW_FAKE_DIR: fakeDir }, stdio: 'ignore' });
  php = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', ROOT, join(ROOT, 'tests/router.php')], {
    env: { ...process.env, ...NOPROXY, MW_RELEASES_API: `http://127.0.0.1:${apiPort}/releases/latest`, MW_CACHE_DIR: cacheDir },
    stdio: 'ignore',
  });
  await waitUp(apiPort); await waitUp(port);
});
after(() => { php?.kill(); api?.kill(); rmSync(cacheDir, { recursive: true, force: true }); rmSync(fakeDir, { recursive: true, force: true }); });

/** curl a path; returns {code, location, headers}. Never follows redirects. */
function curl(path, ua = UA.bot) {
  const out = execFileSync('curl', ['-s', '--noproxy', '*', '-o', '/dev/null', '-D', '-', '-A', ua, '--max-time', '10', `http://127.0.0.1:${port}${path}`], { encoding: 'utf8' });
  const lines = out.split(/\r?\n/);
  const code = Number(lines[0].split(' ')[1]);
  const headers = Object.fromEntries(lines.slice(1).filter((l) => l.includes(':')).map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
  return { code, location: headers.location, headers };
}
const resetCache = () => { rmSync(cacheDir, { recursive: true, force: true }); execFileSync('mkdir', ['-p', cacheDir]); rmSync(join(fakeDir, 'hits'), { force: true }); };

test('/wiki by device: Android → latest APK, Windows → latest .exe, Linux → download page #linux, iPhone/iPad/Mac → play in browser', () => {
  resetCache(); setApiMode('ok');
  assert.equal(curl('/wiki', UA.android).location, APK);
  assert.equal(curl('/wiki/', UA.windows).location, EXE);
  assert.equal(curl('/wiki', UA.linux).location, `${DL}#linux`);
  for (const k of ['iphone', 'ipad', 'mac', 'chromeos', 'bot']) assert.equal(curl('/wiki', UA[k]).location, SITE, k);
});

test('every redirect is a 302 with no-cache headers (and Vary: User-Agent)', () => {
  for (const [path, ua] of [['/wiki', UA.android], ['/wiki', UA.iphone], ['/wiki/1234', UA.windows], ['/wiki/nope', UA.linux]]) {
    const r = curl(path, ua);
    assert.equal(r.code, 302, `${path} ${ua}`);
    assert.match(r.headers['cache-control'], /no-store/);
    assert.match(r.headers['cache-control'], /no-cache/);
    assert.match(r.headers['cache-control'], /max-age=0/);
    assert.equal(r.headers.pragma, 'no-cache');
    assert.equal(r.headers.expires, '0');
    assert.match(r.headers.vary, /User-Agent/);
  }
});

test('room links: /wiki/{4 digits} → game ?room=; anything else → the game home page', () => {
  assert.equal(curl('/wiki/1234', UA.android).location, `${SITE}?room=1234`);
  assert.equal(curl('/wiki/0042/', UA.iphone).location, `${SITE}?room=0042`);
  assert.equal(curl('/wiki/4821?utm=x', UA.windows).location, `${SITE}?room=4821`);
  for (const bad of ['/wiki/123', '/wiki/12345', '/wiki/abcd', '/wiki/12a4', '/wiki/1234/5', '/wiki/%3Cscript%3E', '/wiki/..%2F..%2Fetc']) {
    assert.equal(curl(bad, UA.android).location, SITE, bad);
  }
});

test('GitHub API is cached for an hour: many visits → one API call; foreign asset URLs are ignored', () => {
  resetCache(); setApiMode('ok');
  for (let i = 0; i < 5; i++) { assert.equal(curl('/wiki', UA.android).location, APK); assert.equal(curl('/wiki', UA.windows).location, EXE); }
  assert.equal(apiHits(), 1);
  const cached = JSON.parse(readFileSync(join(cacheDir, 'latest-release.json'), 'utf8'));
  assert.deepEqual(cached.assets, { apk: APK, exe: EXE });
  // an hour later the cache is refreshed
  writeFileSync(join(cacheDir, 'latest-release.json'), JSON.stringify({ ...cached, at: cached.at - 3601 }));
  curl('/wiki', UA.android);
  assert.equal(apiHits(), 2);
});

test('any API failure → download page; failures are cached briefly (no hammering)', () => {
  for (const mode of ['down', 'garbage']) {
    resetCache(); setApiMode(mode);
    assert.equal(curl('/wiki', UA.android).location, DL, mode);
    assert.equal(curl('/wiki', UA.windows).location, DL, mode);
    assert.equal(apiHits(), 1, `${mode}: second visit used the failure cache`);
  }
  // Linux / iPhone / rooms never need the API
  resetCache(); setApiMode('down');
  curl('/wiki', UA.linux); curl('/wiki', UA.iphone); curl('/wiki/1234', UA.android);
  assert.equal(apiHits(), 0);
  setApiMode('ok');
});

test('the release cache is never served', () => {
  assert.equal(curl('/wiki/cache/latest-release.json').code, 403);
  const ht = readFileSync(join(ROOT, 'wiki/.htaccess'), 'utf8');
  assert.match(ht, /RewriteRule \^cache\(\/\|\$\) - \[F,L\]/);
  assert.match(readFileSync(join(ROOT, 'wiki/cache/.htaccess'), 'utf8'), /Require all denied/);
});

test('.htaccess stays inside /wiki: no rules for other paths, no 301 for /wiki', () => {
  const ht = readFileSync(join(ROOT, 'wiki/.htaccess'), 'utf8');
  assert.match(ht, /DirectorySlash Off/);
  assert.match(ht, /RewriteOptions AllowNoSlash/); // found on Apache: without it "/wiki" (no slash) is a 403
  assert.doesNotMatch(ht, /RewriteBase\s+\/(?!wiki)/);
  assert.doesNotMatch(ht, /\.\.\//);
});

test('App Links: assetlinks.json statement matches the Android app and its release signing key', () => {
  const al = JSON.parse(readFileSync(join(ROOT, 'well-known/assetlinks.json'), 'utf8'));
  assert.equal(al.length, 1);
  assert.deepEqual(al[0].relation, ['delegate_permission/common.handle_all_urls']);
  assert.equal(al[0].target.namespace, 'android_app');
  const cap = JSON.parse(readFileSync(new URL('../../capacitor.config.json', import.meta.url), 'utf8'));
  assert.equal(al[0].target.package_name, cap.appId);
  // the release APK signature (checked against this file in the release workflow)
  assert.deepEqual(al[0].target.sha256_cert_fingerprints, ['CE:2B:51:90:0F:4D:03:4B:B9:61:E4:6A:B7:6E:DD:51:E4:DA:BA:0F:F5:9D:5B:7F:FF:9D:61:FA:C3:18:F4:BA']);
  const manifest = readFileSync(new URL('../../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /<intent-filter android:autoVerify="true">\s*<action android:name="android\.intent\.action\.VIEW" \/>\s*<category android:name="android\.intent\.category\.DEFAULT" \/>\s*<category android:name="android\.intent\.category\.BROWSABLE" \/>\s*<data android:scheme="https" android:host="ib-fix\.com" android:pathPrefix="\/wiki" \/>/);
});

test('assetlinks merge: missing file → ours; other apps are kept; same app gets the fingerprint added once; broken file is refused', () => {
  const ours = JSON.parse(readFileSync(join(ROOT, 'well-known/assetlinks.json'), 'utf8'));
  assert.deepEqual(mergeAssetLinks(null, ours), ours);
  assert.deepEqual(mergeAssetLinks('', ours), ours);
  const other = [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.ibfix.siddur', sha256_cert_fingerprints: ['0F:FB'] } }];
  const merged = mergeAssetLinks(JSON.stringify(other), ours);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0], other[0]);
  assert.deepEqual(merged[1], ours[0]);
  // idempotent
  assert.deepEqual(mergeAssetLinks(JSON.stringify(merged), ours), merged);
  // same app, older key → both fingerprints
  const oldKey = [{ ...ours[0], target: { ...ours[0].target, sha256_cert_fingerprints: ['AA:BB'] } }];
  assert.deepEqual(mergeAssetLinks(JSON.stringify(oldKey), ours)[0].target.sha256_cert_fingerprints, ['AA:BB', ours[0].target.sha256_cert_fingerprints[0]]);
  assert.throws(() => mergeAssetLinks('<html>404</html>', ours));
  assert.throws(() => mergeAssetLinks('{"a":1}', ours));
});
