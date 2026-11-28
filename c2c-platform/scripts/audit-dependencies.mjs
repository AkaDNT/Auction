import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const exception = {
  advisory: 'GHSA-fc5q-39xc-vjpf',
  packageName: 'picomatch',
  paths: [
    'node_modules/@parcel/watcher/node_modules/picomatch',
    'node_modules/anymatch/node_modules/picomatch',
    'node_modules/jest-haste-map/node_modules/picomatch',
    'node_modules/jest-message-util/node_modules/picomatch',
    'node_modules/micromatch/node_modules/picomatch',
    'node_modules/picomatch',
  ],
  expires: '2026-12-18T00:00:00+07:00',
  lockHash: '77b62d79620d2d7987f17ccce81595f6417ddee534a308a3ac290b92c6c1de37',
};

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function matchesException(vulnerabilities, approved) {
  const url = `https://github.com/advisories/${approved.advisory}`;
  for (const [name, finding] of Object.entries(vulnerabilities)) {
    if (!Array.isArray(finding?.via) || finding.via.length === 0) return false;
    for (const cause of finding.via) {
      if (typeof cause === 'string') {
        if (!Object.hasOwn(vulnerabilities, cause)) return false;
      } else if (cause?.severity === 'high') {
        if (name !== approved.packageName || cause.url !== url ||
            !Array.isArray(finding.nodes) || finding.nodes.length === 0 ||
            !finding.nodes.every((path) => approved.paths.includes(path))) return false;
      } else if (!['info', 'low', 'moderate'].includes(cause?.severity)) {
        return false;
      }
    }
  }

  // Compute reachability from the reviewed advisory, independent of edge ordering or cycles.
  const covered = new Set();
  const root = vulnerabilities[approved.packageName];
  if (root?.via.some((cause) => cause?.url === url && cause.severity === 'high')) {
    covered.add(approved.packageName);
  }
  let previousSize;
  do {
    previousSize = covered.size;
    for (const [name, finding] of Object.entries(vulnerabilities)) {
      if (finding.via.some((cause) => typeof cause === 'string' && covered.has(cause))) covered.add(name);
    }
  } while (covered.size !== previousSize);
  return Object.entries(vulnerabilities).every(([name, finding]) =>
    finding.severity !== 'high' || covered.has(name));
}

export function evaluateAudit({ report, status, lockHash, now }, approved) {
  const counts = report?.metadata?.vulnerabilities;
  if (report?.error || report?.auditReportVersion !== 2 || !report.vulnerabilities ||
      !counts || ![counts.high, counts.critical].every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new Error('npm audit did not return a valid vulnerability report.');
  }
  const findings = Object.values(report.vulnerabilities);
  const high = findings.filter(({ severity }) => severity === 'high').length;
  const critical = findings.filter(({ severity }) => severity === 'critical').length;
  if (high !== counts.high || critical !== counts.critical) {
    throw new Error('npm audit finding counts do not match the report.');
  }
  if (status === 0 && high === 0 && critical === 0) return 'clean';
  if (status !== 1 || critical !== 0 || high === 0 || now >= Date.parse(approved.expires) ||
      lockHash !== approved.lockHash || !matchesException(report.vulnerabilities, approved)) {
    throw new Error('Dependency audit did not pass and does not match the active exception.');
  }
  return 'exception';
}

function main() {
  const result = spawnSync(process.execPath, [
    process.env.npm_execpath, 'audit', '--audit-level=high', '--json',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  const outcome = evaluateAudit({
    report: JSON.parse(result.stdout),
    status: result.status,
    lockHash: sha256(readFileSync('package-lock.json', 'utf8').replace(/\r\n/g, '\n')),
    now: Date.now(),
  }, exception);
  if (outcome === 'exception') {
    console.warn(`Dependency audit passed under exception ${exception.advisory}, expiring ${exception.expires}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
