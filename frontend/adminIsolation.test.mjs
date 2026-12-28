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

test('tablet navigation close button uses a dark hover background with white icon', () => {
  const css = readFileSync('src/admin/admin.css','utf8');
  expect(css).toMatch(/@media \(hover: hover\)\s*\{[^{}]*\.admin-navsheet-close \.admin-iconbtn:hover\s*\{\s*background: var\(--a-nav-hover\); color: #fff;/);
  const token = readFileSync('src/adminEntry.css','utf8').match(/--a-nav-hover: #([\da-f]{6})/i)[1];
  const [r,g,b] = token.match(/../g).map(hex => {
    const c = parseInt(hex,16)/255;
    return c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4;
  });
  expect(1.05/(0.2126*r+0.7152*g+0.0722*b+0.05)).toBeGreaterThanOrEqual(3);
});

test('drawer padding respects both horizontal safe areas at all breakpoints', () => {
  const css = readFileSync('src/admin/admin.css','utf8');
  const rules = [...css.matchAll(/\.admin-drawer-(?:head|body)[^{}]*\{([^}]+)\}/g)];
  expect(rules).toHaveLength(3);
  for (const [,rule] of rules) {
    expect(rule).toMatch(/max\(var\(--a-sp-\d\), var\(--a-sal\)\)/);
    expect(rule).toMatch(/max\(var\(--a-sp-\d\), var\(--a-sar\)\)/);
  }
});
