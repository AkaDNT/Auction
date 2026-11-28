import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootManifest = JSON.parse(
  readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'),
);
const ignoredDirectories = new Set([
  '.git',
  '.next',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
]);
const noTestReasons = new Map();
const suffixByKind = {
  unit: '.unit.spec.ts',
  integration: '.integration.spec.ts',
};

function listWorkspaces() {
  return rootManifest.workspaces.flatMap((pattern) => {
    const segments = pattern.split('/');
    const childPattern = segments.at(-1);

    if (childPattern !== '*') {
      return [readWorkspace(pattern)];
    }

    const parent = segments.slice(0, -1).join('/');

    return readdirSync(path.join(repositoryRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => readWorkspace(path.join(parent, entry.name)));
  });
}

function readWorkspace(workspacePath) {
  const directory = path.resolve(repositoryRoot, workspacePath);
  const relative = path.relative(repositoryRoot, directory);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Workspace path must stay inside the repository: ${workspacePath}`);
  }

  const manifestPath = path.join(directory, 'package.json');
  try {
    return {
      directory,
      manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Workspace directory has no package.json: ${directory}`);
    }
    throw error;
  }
}

function collectSpecs(directory) {
  const specs = [];
  const visit = (currentDirectory) => {
    for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
      const fullPath = path.join(currentDirectory, entry.name);

      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) visit(fullPath);
        continue;
      }

      if (entry.isFile() && /\.spec\.tsx?$/.test(entry.name)) {
        specs.push(fullPath);
      }
    }
  };

  visit(directory);
  return specs;
}

function runJest(args, environment = process.env) {
  const jestEntry = path.join(repositoryRoot, 'node_modules/jest/bin/jest.js');
  const result = spawnSync(process.execPath, [jestEntry, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: environment,
    windowsHide: true,
  });

  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);

  if (result.error) throw result.error;
  return result.status ?? 1;
}

function verifyAndRun(kind) {
  const suffix = suffixByKind[kind];
  if (!suffix) throw new Error(`Expected test group "unit" or "integration", got: ${kind}`);

  const workspaces = listWorkspaces();
  const jestProjects = [path.join(repositoryRoot, 'apps/api/package.json')];
  const expected = [];
  const workspacesWithoutTests = [];

  for (const workspace of workspaces) {
    const workspaceJestConfig = path.join(workspace.directory, 'jest.config.cjs');
    if (workspace.manifest.name !== 'api' && existsSync(workspaceJestConfig)) {
      jestProjects.push(workspaceJestConfig);
    }

    const specs = collectSpecs(workspace.directory);
    const unsupported = specs.filter(
      (specPath) =>
        !specPath.endsWith(suffixByKind.unit) &&
        !specPath.endsWith(suffixByKind.integration),
    );

    if (unsupported.length > 0) {
      throw new Error(
        `Test files must use .unit.spec.ts or .integration.spec.ts:\n${unsupported.join('\n')}`,
      );
    }

    expected.push(...specs.filter((specPath) => specPath.endsWith(suffix)));
    if (specs.length === 0) workspacesWithoutTests.push(workspace.manifest.name);
  }

  if (expected.length === 0) {
    throw new Error(`No ${kind} suites were found; refusing a false green.`);
  }

  const unaccountedWorkspaces = workspacesWithoutTests.filter(
    (name) => !noTestReasons.has(name),
  );
  const staleReasons = [...noTestReasons.keys()].filter(
    (name) => !workspacesWithoutTests.includes(name),
  );

  if (unaccountedWorkspaces.length > 0 || staleReasons.length > 0) {
    throw new Error(
      [
        unaccountedWorkspaces.length > 0
          ? `Workspaces without suites need an explicit reason: ${unaccountedWorkspaces.join(', ')}`
          : '',
        staleReasons.length > 0
          ? `Remove stale no-test reasons; suites now exist: ${staleReasons.join(', ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  for (const name of workspacesWithoutTests) {
    process.stdout.write(`No ${kind} suite for ${name}: ${noTestReasons.get(name)}\n`);
  }

  const regex = `.*\\.${kind}\\.spec\\.ts$`;
  const discoveryArgs = [
    '--projects',
    ...jestProjects,
    '--runInBand',
    '--listTests',
    '--testRegex',
    regex,
  ];
  const listResult = spawnSync(
    process.execPath,
    [path.join(repositoryRoot, 'node_modules/jest/bin/jest.js'), ...discoveryArgs],
    { cwd: repositoryRoot, encoding: 'utf8', windowsHide: true },
  );

  if (listResult.error) throw listResult.error;
  if (listResult.status !== 0) {
    if (listResult.stdout) process.stdout.write(listResult.stdout);
    if (listResult.stderr) process.stderr.write(listResult.stderr);
    return listResult.status ?? 1;
  }

  const discoveredByJest = listResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((specPath) => path.resolve(specPath));
  const expectedSet = new Set(expected.map((specPath) => path.resolve(specPath)));
  const discoveredSet = new Set(discoveredByJest);
  const missing = [...expectedSet].filter((specPath) => !discoveredSet.has(specPath));
  const unexpected = [...discoveredSet].filter((specPath) => !expectedSet.has(specPath));

  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      [
        missing.length > 0 ? `Jest omitted workspace suites:\n${missing.join('\n')}` : '',
        unexpected.length > 0 ? `Jest included unregistered suites:\n${unexpected.join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  process.stdout.write(`Verified Jest discovery: ${expectedSet.size} ${kind} suite(s).\n`);
  const testEnvironment = { ...process.env };
  if (kind === 'integration' && process.env.TEST_DATABASE_URL) {
    const runtimeTestUrl = new URL(process.env.TEST_DATABASE_URL);
    runtimeTestUrl.pathname = '/postgres';
    runtimeTestUrl.search = '';
    runtimeTestUrl.hash = '';
    testEnvironment.DATABASE_URL = runtimeTestUrl.toString();
  }
  return runJest([
    '--projects',
    ...jestProjects,
    '--runInBand',
    '--testRegex',
    regex,
  ], testEnvironment);
}

const requestedGroups = process.argv.slice(2);
if (requestedGroups.length !== 1) {
  throw new Error('Usage: node scripts/run-tests.mjs <unit|integration>');
}

process.exitCode = verifyAndRun(requestedGroups[0]);
