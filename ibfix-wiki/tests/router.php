<?php
// Test router for `php -S`: does what wiki/.htaccess does on the real server (Apache / LiteSpeed).
$path = (string)parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (preg_match('#^/wiki/cache(/|$)#', $path)) { http_response_code(403); echo 'Forbidden'; return true; }
if ($path === '/wiki' || strpos($path, '/wiki/') === 0) { require __DIR__ . '/../wiki/index.php'; return true; }
if ($path === '/.well-known/assetlinks.json') { header('Content-Type: application/json'); readfile(__DIR__ . '/../well-known/assetlinks.json'); return true; }
http_response_code(404); echo 'not part of /wiki'; return true;
