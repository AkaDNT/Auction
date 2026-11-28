require('node:fs').writeFileSync(process.argv[2], String(process.pid));
process.on('message', () => {});
