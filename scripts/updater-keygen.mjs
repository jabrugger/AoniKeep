import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const force = process.argv.includes('--force');
const keyDir = path.resolve('.keys');
const privateKeyPath = path.join(keyDir, 'aonikeep-updater.key');
const publicKeyPath = path.resolve('src-tauri/updater_public_key.txt');

if (fs.existsSync(privateKeyPath) && !force) {
	console.error(
		`Ya existe una llave privada en ${privateKeyPath}.\n` +
			'Usá --force solo si realmente querés rotar el par de llaves (las versiones viejas no confiarán en la nueva llave).',
	);
	process.exit(1);
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

// Extract raw 32-byte Ed25519 public key from SPKI DER (last 32 bytes of 44-byte Ed25519 SPKI)
const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
const rawPubKey = spkiDer.subarray(spkiDer.length - 32);
if (rawPubKey.length !== 32) {
	throw new Error(`Longitud inesperada de llave pública Ed25519: ${rawPubKey.length}`);
}
const pubKeyB64 = rawPubKey.toString('base64');

const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

fs.mkdirSync(keyDir, { recursive: true });
fs.writeFileSync(privateKeyPath, privatePem, { encoding: 'utf8', mode: 0o600 });
fs.writeFileSync(publicKeyPath, `${pubKeyB64}\n`, 'utf8');

console.log('Par de llaves Ed25519 generado correctamente:');
console.log('  Llave privada (NO subir a git):', privateKeyPath);
console.log('  Llave pública embebida:        ', publicKeyPath);
console.log('  Public key (Base64):           ', pubKeyB64);
