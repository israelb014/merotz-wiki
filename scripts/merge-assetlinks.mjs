// Merge our Android App Links statement into ib-fix.com's /.well-known/assetlinks.json without touching other apps.
// Usage: node scripts/merge-assetlinks.mjs <existing.json | missing> <ours.json> <out.json>
// A missing / empty existing file → just ours. An existing file that is not a JSON array → exit 1 (never overwrite it).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export function mergeAssetLinks(existingText, ours) {
  let list = [];
  if (existingText != null && existingText.trim() !== '') {
    list = JSON.parse(existingText); // throws on invalid JSON → caller refuses to overwrite
    if (!Array.isArray(list)) throw new Error('existing assetlinks.json is not a JSON array');
  }
  const out = list.map((s) => JSON.parse(JSON.stringify(s)));
  for (const st of ours) {
    const pkg = st.target?.package_name;
    const rel = JSON.stringify(st.relation);
    const same = out.find((s) => s.target?.namespace === 'android_app' && s.target?.package_name === pkg && JSON.stringify(s.relation) === rel);
    if (!same) { out.push(st); continue; }
    const fps = new Set(same.target.sha256_cert_fingerprints || []);
    for (const f of st.target.sha256_cert_fingerprints) fps.add(f);
    same.target.sha256_cert_fingerprints = [...fps];
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [existingPath, oursPath, outPath] = process.argv.slice(2);
  const existing = existingPath && existsSync(existingPath) ? readFileSync(existingPath, 'utf8') : null;
  const ours = JSON.parse(readFileSync(oursPath, 'utf8'));
  try {
    writeFileSync(outPath, JSON.stringify(mergeAssetLinks(existing, ours), null, 2) + '\n');
  } catch (e) {
    console.error(`refusing to overwrite: ${e.message}`);
    process.exit(1);
  }
}
