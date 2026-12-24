import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// GitHub Pages serves the checked-in HTML. Change the cache key only when the
// asset changes, ignoring Windows checkout line endings. Update the loader first
// because staff.html references it in turn.
export function stalePages(write = false) {
  const stale: string[] = [];
  for (const file of ['pages/start.js', 'index.html', 'judge/index.html', 'judges.html', 'staff.html']) {
    const content = readFileSync(file, 'utf8');
    const references = file.endsWith('.html')
      ? /((?:src|href)=")([./\w-]+\.(?:css|js))(?:\?v=\w+)?(?=")/g
      : /(')(dashboard\/[\w-]+\.(?:css|js|html))(?:\?v=\w+)?(?=')/g;
    const updated = content.replace(references, (_, prefix: string, asset: string) => {
      const path = resolve(file.endsWith('.html') ? dirname(file) : '.', asset);
      const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
      const version = createHash('sha256').update(source).digest('hex').slice(0, 12);
      return `${prefix}${asset}?v=${version}`;
    });
    if (updated === content) continue;
    stale.push(file);
    if (write) writeFileSync(file, updated);
  }
  return stale;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const file of stalePages(true)) console.log(`Updated ${file}`);
}
