import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const requireSig = process.argv.includes('--require-sig');
const bundleRoot = path.resolve('src-tauri/target/release/bundle');
const candidates = [
	path.join(bundleRoot, 'nsis'),
	path.join(bundleRoot, 'msi'),
];

const lines = [];
for (const dir of candidates) {
	if (!fs.existsSync(dir)) continue;
	for (const entry of fs.readdirSync(dir).sort()) {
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
const manifestContent = lines.join('\n') + '\n';
fs.writeFileSync(outPath, manifestContent, 'utf8');
console.log('Generado:', outPath);
console.log(lines.join('\n'));

function loadPrivateKeyPem() {
	const envKey = (process.env.AONIKEEP_UPDATER_PRIVATE_KEY ?? '').trim();
	if (envKey) {
		if (envKey.includes('BEGIN PRIVATE KEY')) return envKey;
		return Buffer.from(envKey, 'base64').toString('utf8');
	}
	const localKeyPath = path.resolve('.keys/aonikeep-updater.key');
	if (fs.existsSync(localKeyPath)) {
		return fs.readFileSync(localKeyPath, 'utf8');
	}
	return null;
}

function loadEmbeddedPublicKeyDer() {
	const pubPath = path.resolve('src-tauri/updater_public_key.txt');
	if (!fs.existsSync(pubPath)) return null;
	const rawB64 = fs.readFileSync(pubPath, 'utf8').trim();
	if (!rawB64) return null;
	const raw = Buffer.from(rawB64, 'base64');
	if (raw.length !== 32) {
		throw new Error(`Llave pública inválida en ${pubPath} (${raw.length} bytes).`);
	}
	// ASN.1 SPKI prefix for Ed25519 (RFC 8410)
	const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
	return Buffer.concat([spkiPrefix, raw]);
}

const privatePem = loadPrivateKeyPem();
if (!privatePem) {
	const msg =
		'Aviso: no se encontró llave privada Ed25519 (.keys/aonikeep-updater.key ni AONIKEEP_UPDATER_PRIVATE_KEY). ' +
		'SHA256SUMS.txt NO fue firmado. Corré `npm run updater:keygen` para generar el par de llaves.';
	if (requireSig) {
		console.error(msg);
		process.exit(1);
	}
	console.warn(msg);
} else {
	const privateKey = crypto.createPrivateKey(privatePem);
	const manifestBytes = Buffer.from(manifestContent, 'utf8');
	const signature = crypto.sign(null, manifestBytes, privateKey);
	const sigB64 = signature.toString('base64');

	// Cross-check against the embedded public key so we never ship a mismatched signature
	const pubDer = loadEmbeddedPublicKeyDer();
	if (pubDer) {
		const pubKey = crypto.createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
		const ok = crypto.verify(null, manifestBytes, pubKey, signature);
		if (!ok) {
			console.error(
				'ERROR: La llave privada no coincide con la llave pública embebida en src-tauri/updater_public_key.txt.',
			);
			process.exit(1);
		}
	}

	const sigPath = `${outPath}.sig`;
	fs.writeFileSync(sigPath, `${sigB64}\n`, 'utf8');
	console.log('Firmado (Ed25519):', sigPath);
}
