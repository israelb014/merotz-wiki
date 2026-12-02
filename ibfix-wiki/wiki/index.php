<?php
/**
 * Short smart links for מרוץ ויקי – deployed to https://ib-fix.com/wiki/ (this folder only).
 *
 *   /wiki          → by device: Android → latest APK, Windows → latest .exe, Linux → download page (#linux),
 *                    anything else (iPhone / iPad / Mac / …) → play in the browser.
 *   /wiki/1234     → https://israelb014.github.io/merotz-wiki/?room=1234 (the app opens it directly via App Links)
 *   /wiki/<other>  → the game's home page.
 *
 * The latest release assets are resolved through the GitHub API and cached for an hour in cache/ (failures for
 * 5 minutes, so a GitHub outage or rate limit never hammers the API). Any failure → the download page.
 * Every redirect is a non-cacheable 302.
 */

declare(strict_types=1);

const SITE = 'https://israelb014.github.io/merotz-wiki/';
const DOWNLOAD = SITE . 'download/';
const ASSET_PREFIX = 'https://github.com/israelb014/merotz-wiki/releases/download/';
const CACHE_TTL = 3600;
const FAIL_TTL = 300;

function mw_api_url(): string {
    $u = getenv('MW_RELEASES_API'); // tests only
    return $u ?: 'https://api.github.com/repos/israelb014/merotz-wiki/releases/latest';
}

function mw_cache_file(): string {
    $dir = getenv('MW_CACHE_DIR') ?: (__DIR__ . '/cache');
    if (!is_dir($dir)) @mkdir($dir, 0755, true);
    if (!is_dir($dir) || !is_writable($dir)) $dir = sys_get_temp_dir();
    return rtrim($dir, '/') . '/latest-release.json';
}

/** Which platform the visitor is on: android | windows | linux | other. */
function mw_platform(string $ua): string {
    if (preg_match('/Android/i', $ua)) return 'android';            // Android UAs also contain "Linux"
    if (preg_match('/iPhone|iPad|iPod/i', $ua)) return 'other';
    if (preg_match('/Windows Phone/i', $ua)) return 'other';
    if (preg_match('/Windows/i', $ua)) return 'windows';
    if (preg_match('/CrOS/i', $ua)) return 'other';                  // ChromeOS: play in the browser
    if (preg_match('/Linux|X11/i', $ua) && !preg_match('/Macintosh/i', $ua)) return 'linux';
    return 'other';
}

function mw_fetch(string $url): ?string {
    $headers = ['User-Agent: merotz-wiki-shortlink', 'Accept: application/vnd.github+json'];
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_MAXREDIRS => 3,
            CURLOPT_CONNECTTIMEOUT => 4, CURLOPT_TIMEOUT => 6, CURLOPT_HTTPHEADER => $headers,
        ]);
        $body = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        return ($body !== false && $code === 200) ? (string)$body : null;
    }
    $ctx = stream_context_create(['http' => ['timeout' => 6, 'header' => implode("\r\n", $headers), 'ignore_errors' => true]]);
    $body = @file_get_contents($url, false, $ctx);
    $status = isset($http_response_header[0]) ? $http_response_header[0] : '';
    return ($body !== false && preg_match('/\s200\s/', $status)) ? $body : null;
}

/** ['apk' => url|null, 'exe' => url|null] from the cache or the GitHub API; null on failure. */
function mw_latest_assets(): ?array {
    $file = mw_cache_file();
    $now = time();
    $cached = is_file($file) ? json_decode((string)@file_get_contents($file), true) : null;
    if (is_array($cached) && isset($cached['at'])) {
        $ttl = !empty($cached['ok']) ? CACHE_TTL : FAIL_TTL;
        if ($now - (int)$cached['at'] < $ttl) return !empty($cached['ok']) ? $cached['assets'] : null;
    }
    $assets = null;
    $body = mw_fetch(mw_api_url());
    $rel = $body !== null ? json_decode($body, true) : null;
    if (is_array($rel) && !empty($rel['assets']) && is_array($rel['assets'])) {
        $found = ['apk' => null, 'exe' => null];
        foreach ($rel['assets'] as $a) {
            $u = isset($a['browser_download_url']) ? (string)$a['browser_download_url'] : '';
            if (strpos($u, ASSET_PREFIX) !== 0) continue; // only this repo's release files
            $name = strtolower((string)($a['name'] ?? ''));
            if (!$found['apk'] && substr($name, -4) === '.apk') $found['apk'] = $u;
            if (!$found['exe'] && substr($name, -4) === '.exe') $found['exe'] = $u;
        }
        if ($found['apk'] || $found['exe']) $assets = $found;
    }
    @file_put_contents($file, json_encode(['at' => $now, 'ok' => $assets !== null, 'assets' => $assets]), LOCK_EX);
    return $assets;
}

/** Path after /wiki, without slashes: '' | '1234' | anything. */
function mw_tail(string $requestUri): string {
    $path = (string)parse_url($requestUri, PHP_URL_PATH);
    $path = rawurldecode($path);
    if (preg_match('#^/wiki(?:/(.*))?$#', $path, $m)) return trim($m[1] ?? '', '/');
    return trim($path, '/');
}

/** Where to send a request. */
function mw_target(string $requestUri, string $ua): string {
    $tail = mw_tail($requestUri);
    if ($tail === '' || $tail === 'index.php') {
        switch (mw_platform($ua)) {
            case 'android': $a = mw_latest_assets(); return ($a && $a['apk']) ? $a['apk'] : DOWNLOAD;
            case 'windows': $a = mw_latest_assets(); return ($a && $a['exe']) ? $a['exe'] : DOWNLOAD;
            case 'linux': return DOWNLOAD . '#linux';
            default: return SITE;
        }
    }
    if (preg_match('/^\d{4}$/', $tail)) return SITE . '?room=' . $tail;
    return SITE;
}

if (PHP_SAPI !== 'cli') {
    $to = mw_target((string)($_SERVER['REQUEST_URI'] ?? '/wiki'), (string)($_SERVER['HTTP_USER_AGENT'] ?? ''));
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
    header('Expires: 0');
    header('Vary: User-Agent');
    header('X-Robots-Tag: noindex');
    header('Location: ' . $to, true, 302);
    exit;
}
