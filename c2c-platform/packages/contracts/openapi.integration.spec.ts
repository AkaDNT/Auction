import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const canonical = join(root, 'packages/contracts/openapi.yaml');
const validator = join(root, 'node_modules/@redocly/cli/bin/cli.js');

describe('OpenAPI document validation gate', () => {
  const fixtures = mkdtempSync(join(tmpdir(), 'auction-openapi-'));
  const source = readFileSync(canonical, 'utf8');

  afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

  function validate(file: string) {
    const result = spawnSync(process.execPath, [validator, 'lint', '--extends', 'spec', file], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    });
    if (result.error) throw result.error;
    return result;
  }

  it('accepts the canonical document', () => {
    expect(validate(canonical).status).toBe(0);
  }, 30000);

  it('accepts the separate internal listener contract', () => {
    expect(validate(join(root, 'packages/contracts/internal-openapi.yaml')).status).toBe(0);
  }, 30000);
  it('accepts the implemented browser auth contract', () => {
    expect(validate(join(root, 'packages/contracts/bff-openapi.yaml')).status).toBe(0);
  }, 30000);

  it('rejects a document missing the required info.version', () => {
    const file = join(fixtures, 'missing-version.yaml');
    const invalid = source.replace(/^  version:.*\r?\n/m, '');
    expect(invalid).not.toBe(source);
    writeFileSync(file, invalid);
    const result = validate(file);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/version/);
  }, 30000);

  it('rejects an unresolved schema reference', () => {
    const file = join(fixtures, 'unresolved-reference.yaml');
    const invalid = source.replace('type: string', "$ref: '#/components/schemas/Missing'");
    expect(invalid).not.toBe(source);
    writeFileSync(file, invalid);
    const result = validate(file);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/Missing/);
  }, 30000);
});
