#!/usr/bin/env node
// 零依赖静态语法检查：对全部 .mjs 跑 node --check（CI 与本地共用）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'fixtures') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full);
  }
}
for (const root of ['server.mjs', 'src', 'test', 'scripts']) {
  const full = path.join(ROOT, root);
  if (!fs.existsSync(full)) continue;
  if (fs.statSync(full).isFile()) files.push(full);
  else walk(full);
}
let failed = 0;
for (const file of files.sort()) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    failed += 1;
    process.stderr.write(`语法检查失败：${path.relative(ROOT, file)}\n${error.stderr?.toString() ?? error.message}\n`);
  }
}
if (failed > 0) process.exit(1);
console.log(`语法检查通过：${files.length} 个 .mjs 文件`);
