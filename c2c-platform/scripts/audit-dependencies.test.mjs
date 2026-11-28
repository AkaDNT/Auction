import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAudit } from './audit-dependencies.mjs';

const findings = { picomatch: { severity: 'high', via: [
  { url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf', severity: 'high' },
], nodes: ['node_modules/picomatch'] } };
const exception = {
  advisory: 'GHSA-fc5q-39xc-vjpf', packageName: 'picomatch', paths: ['node_modules/picomatch'],
  lockHash: 'reviewed', expires: '2026-12-18T00:00:00+07:00',
};
const input = { report: { auditReportVersion: 2, vulnerabilities: findings, metadata: {
  vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 },
} }, status: 1, lockHash: 'reviewed', now: Date.parse('2026-11-18') };

test('accepts only the reviewed report before expiration', () => {
  assert.equal(evaluateAudit(input, exception), 'exception');
  for (const change of [
    { lockHash: 'changed' },
    { report: { ...input.report, vulnerabilities: {
      picomatch: { ...findings.picomatch, via: [
        ...findings.picomatch.via, { url: 'new-advisory', severity: 'high' },
      ] },
    } } },
    { report: { ...input.report, vulnerabilities: {
      picomatch: { ...findings.picomatch, nodes: ['node_modules/other/node_modules/picomatch'] },
    } } },
    { now: Date.parse(exception.expires) },
    { report: { error: { code: 'ECONNRESET' } } },
    { status: null },
    { status: 0 },
  ]) {
    assert.throws(() => evaluateAudit({ ...input, ...change }, exception));
  }
});

test('accepts a clean audit without relying on the exception', () => {
  const report = { ...input.report, vulnerabilities: {}, metadata: { vulnerabilities: {
    info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0,
  } } };
  assert.equal(evaluateAudit({ ...input, report, status: 0, lockHash: 'changed' }, exception), 'clean');
});

test('accepts equivalent transitive paths to the approved advisory', () => {
  const vulnerabilities = {
    ...findings,
    wrapper: { severity: 'high', via: ['picomatch'], nodes: ['node_modules/wrapper'] },
    tooling: { severity: 'high', via: ['wrapper', 'picomatch'], nodes: ['node_modules/tooling'] },
  };
  const report = { ...input.report, vulnerabilities, metadata: {
    vulnerabilities: { high: 3, critical: 0 },
  } };
  assert.equal(evaluateAudit({ ...input, report }, exception), 'exception');
  vulnerabilities.tooling = { ...vulnerabilities.tooling, via: ['missing'] };
  assert.throws(() => evaluateAudit({ ...input, report }, exception));
});
