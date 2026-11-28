import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const image = 'auction-c2c-aws-emulator:1.0.385.1';
const port = 9297;
const startupTimeoutMs = 60_000;

export async function withAwsEmulator(run) {
  const containerName = `auction-c2c-aws-emulator-${process.pid}-${randomUUID().slice(0, 8)}`;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'auction-c2c-aws-emulator-'));
  const startupStartedAt = performance.now();
  let started = false;

  try {
    docker([
      'run', '--detach', '--rm',
      '--name', containerName,
      '--memory', '2g', '--memory-swap', '2g', '--cpus', '2',
      '--publish', `127.0.0.1:${port}:${port}`,
      image,
      '--port', String(port), '--telemetry', 'off', '--idle-timeout', '120',
    ], { capture: true });
    started = true;

    await waitForGeneratedConfiguration(containerName);
    const metrics = readContainerMetrics(containerName, performance.now() - startupStartedAt);
    const caPath = path.join(temporaryDirectory, 'ca.pem');
    const credentialsPath = path.join(temporaryDirectory, 'emulator_credentials');
    docker(['cp', `${containerName}:/home/emulator/.aws/emulator/${port}/ca.pem`, caPath]);
    docker(['cp', `${containerName}:/home/emulator/.aws/emulator/${port}/emulator_credentials`, credentialsPath]);

    const credentials = parseEmulatorCredentials(await readFile(credentialsPath, 'utf8'));
    await run({
      endpoint: `https://127.0.0.1:${port}`,
      region: 'us-east-1',
      credentials,
      caPath,
      metrics,
    });
  } catch (error) {
    if (started) printContainerLogs(containerName);
    throw error;
  } finally {
    if (started) docker(['rm', '--force', containerName], { allowFailure: true, capture: true });
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function readContainerMetrics(containerName, startupDurationMs) {
  const statsResult = docker([
    'stats', '--no-stream', '--format', '{{json .}}', containerName,
  ], { capture: true });
  const stats = JSON.parse(statsResult.stdout.trim());
  const imageResult = docker([
    'image', 'inspect', '--format', '{{.Id}}', image,
  ], { capture: true });
  const imageId = imageResult.stdout.trim();

  if (!stats.MemUsage || !stats.CPUPerc || !imageId.startsWith('sha256:')) {
    throw new Error('AWS Emulator resource metrics are incomplete.');
  }
  return {
    startupDurationMs: Math.round(startupDurationMs),
    memoryUsage: stats.MemUsage,
    memoryPercentage: stats.MemPerc ?? 'unknown',
    cpuPercentage: stats.CPUPerc,
    imageId,
  };
}

async function waitForGeneratedConfiguration(containerName) {
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    const result = docker([
      'exec', containerName, 'sh', '-c',
      `test -s /home/emulator/.aws/emulator/${port}/ca.pem && test -s /home/emulator/.aws/emulator/${port}/emulator_credentials`,
    ], { allowFailure: true, capture: true });
    if (result.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`AWS Emulator did not generate TLS and credential files within ${startupTimeoutMs}ms.`);
}

function parseEmulatorCredentials(contents) {
  const values = new Map();
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*([a-z_]+)\s*=\s*(\S+)\s*$/.exec(line);
    if (match) values.set(match[1], match[2]);
  }

  const accessKeyId = values.get('aws_access_key_id');
  const secretAccessKey = values.get('aws_secret_access_key');
  if (!accessKeyId?.startsWith('EMULATOR') || !secretAccessKey) {
    throw new Error('AWS Emulator generated credentials are missing or do not use the EMULATOR access-key namespace.');
  }
  return { accessKeyId, secretAccessKey };
}

function printContainerLogs(containerName) {
  const result = docker(['logs', containerName], { allowFailure: true, capture: true });
  if (result.stdout) process.stderr.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

function docker(args, options = {}) {
  const result = spawnSync('docker', args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (!options.allowFailure && result.status !== 0) {
    const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(
      `Docker command failed with exit code ${result.status}: docker ${args.slice(0, 2).join(' ')}` +
      (diagnostic ? `\n${diagnostic}` : ''),
    );
  }
  return result;
}
