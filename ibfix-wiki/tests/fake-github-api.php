<?php
// Fake GitHub "releases/latest" for the tests (separate process). Mode and hit counter live in MW_FAKE_DIR.
$dir = getenv('MW_FAKE_DIR');
file_put_contents("$dir/hits", '.', FILE_APPEND | LOCK_EX);
$mode = trim((string)@file_get_contents("$dir/mode")) ?: 'ok';
if ($mode === 'down') { http_response_code(500); echo 'boom'; return true; }
header('Content-Type: application/json');
if ($mode === 'garbage') { echo '{"message":"rate limited"'; return true; }
readfile("$dir/release.json");
return true;
