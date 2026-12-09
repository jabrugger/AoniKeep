import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const bundleRoot = path.resolve('src-tauri/target/release/bundle');
const candidates = [
	path.join(bundleRoot, 'nsis'),
	path.join(bundleRoot, 'msi'),
];

const lines = [];
for (const dir of candidates) {
	if (!fs.existsSync(dir)) continue;
	for (const entry of fs.readdirSync(dir)) {
		if (!entry.endsWith('.exe') && !entry.endsWith('.msi')) continue;
		const fullPath = path.join(dir, entry);
		const hash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
		lines.push(`${hash}  ${entry}`);
	}
}

if (lines.length === 0) {
	console.error('No se encontraron instaladores en src-tauri/target/release/bundle/.');
	process.exit(1);
}

const outPath = path.join(bundleRoot, 'SHA256SUMS.txt');
fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
console.log('Generado:', outPath);
console.log(lines.join('\n'));
