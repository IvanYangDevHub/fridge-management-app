import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {test,expect} from 'vitest';

test('only the lazy entry can load the workspace, and styles avoid relational selectors', () => {
  for (const file of readdirSync('src', {recursive:true})) {
    if (file.endsWith('.css')) expect(readFileSync('src/'+file,'utf8')).not.toMatch(/:has\(/i);
    if (!/\.tsx?$/.test(file) || file.includes('.test.')) continue;
    const source = readFileSync('src/'+file,'utf8');
    const imports = source.match(/(?:from\s*|import\s*\(?\s*)['"][^'"]*\/admin\/[^'"]*['"]\)?/g) ?? [];
    expect(imports,file).toEqual(file === 'adminEntry.tsx' ? ["import('./admin/AdminApp')"] : []);
    if (file.startsWith('admin/')) {
      expect(source).not.toMatch(/import\s*\(|dangerouslySetInnerHTML|localStorage|sessionStorage|offlineData|console\.|lineUserId|accessToken|refreshToken|tokenHash/);
    }
  }
});

test.runIf(existsSync('dist/.vite/manifest.json'))('production worker excludes lazy workspace assets', () => {
  const manifest = JSON.parse(readFileSync('dist/.vite/manifest.json','utf8'));
  const sw = readFileSync('dist/sw.js','utf8');
  const entry = 'src/admin/AdminApp.tsx';
  expect(manifest[entry].isDynamicEntry).toBe(true);
  expect(manifest[entry].css).toHaveLength(1);
  function assets(key,found=new Set()) {
    const chunk = manifest[key];
    if (!found.has(chunk.file)) {
      found.add(chunk.file);
      for (const css of chunk.css ?? []) found.add(css);
      for (const dependency of chunk.imports ?? []) assets(dependency,found);
    }
    return found;
  }
  const main = assets('index.html');
  for (const file of [manifest[entry].file,...manifest[entry].css]) expect(main.has(file)).toBe(false);
  for (const file of assets(entry)) if (!main.has(file)) expect(sw).not.toContain(file);
});
