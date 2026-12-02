import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = join(root, 'dist');
mkdirSync(directory, { recursive: true });
const archive = join(directory, `chain-of-command-${Date.now()}.zip`);
const included = ['src', 'web', 'tests', 'examples', 'scripts', 'package.json', 'package-lock.json', 'README.md', 'MCP-CONNECTION-GUIDE.txt', '.env.example', '.gitignore', 'Dockerfile', '.dockerignore'];
const tar = process.platform === 'win32' ? 'tar.exe' : 'bsdtar';
function run(args) {
  const result = spawnSync(tar, args, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || 'Archive command failed');
  return result.stdout;
}
try {
  run(['-a', '-cf', archive, ...included]);
  const entries = run(['-tf', archive]).trim().split(/\r?\n/).map(path => path.replaceAll('\\', '/'));
  if (!entries.includes('package-lock.json') || !entries.includes('Dockerfile') || !entries.includes('MCP-CONNECTION-GUIDE.txt') || entries.some(path => /(^|\/)(node_modules|\.data|results|\.env)(\/|$)/.test(path))) throw new Error('Archive content validation failed');
  console.log(`Created ${archive} (${entries.length} entries). Credentials and runtime history excluded.`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
