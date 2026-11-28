const { copyFile, mkdir } = require('node:fs/promises');
const { join } = require('node:path');

async function main() {
  const packageRoot = join(__dirname, '..');
  const relativePath = join('modules', 'listing', 'infrastructure', 'media-processing', 'sharp-image-decoder-child.cjs');
  const source = join(packageRoot, 'src', relativePath);
  const destination = join(packageRoot, 'dist', relativePath);
  await mkdir(join(packageRoot, 'dist', 'modules', 'listing', 'infrastructure', 'media-processing'),
    { recursive: true });
  await copyFile(source, destination);
}

main().catch(error => {
  process.stderr.write(`Failed to copy backend runtime assets: ${error.message}\n`);
  process.exitCode = 1;
});
