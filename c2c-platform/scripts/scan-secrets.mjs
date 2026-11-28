import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scanner = process.env.GITLEAKS_BIN || 'gitleaks';
function scan(args) {
  const result = spawnSync(scanner, [...args, '--redact', '--no-banner'], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Secret scan failed (exit ${result.status}).`);
}

scan(['git', root, '--log-opts=--all']);
const snapshot = mkdtempSync(path.join(tmpdir(), 'auction-secret-scan-'));
try {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  }).split('\0').filter(Boolean);
  for (const file of new Set(files)) {
    const destination = path.resolve(snapshot, file);
    if (!destination.startsWith(snapshot + path.sep)) throw new Error('Invalid Git path.');
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(root, file), destination);
  }
  scan(['dir', snapshot]);
} finally {
  rmSync(snapshot, { recursive: true, force: true });
}
