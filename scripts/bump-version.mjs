import fs from 'node:fs';
import path from 'node:path';

const arg = (process.argv[2] ?? '').trim();
if (!arg) {
	console.error('Uso: node scripts/bump-version.mjs <X.Y.Z|patch>');
	process.exit(1);
}

const semverRe = /^(\d+)\.(\d+)\.(\d+)$/;

const pkgPath = path.resolve('package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

let nextVersion = arg;
if (arg === 'patch') {
	const m = semverRe.exec(pkg.version);
	if (!m) {
		console.error(`Versión actual inválida en package.json: ${pkg.version}`);
		process.exit(1);
	}
	nextVersion = `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

if (!semverRe.test(nextVersion)) {
	console.error(`Versión inválida "${nextVersion}". Formato esperado: X.Y.Z o "patch".`);
	process.exit(1);
}

function updateJsonFile(filePath, updater) {
	const raw = fs.readFileSync(filePath, 'utf8');
	const eol = raw.includes('\r\n') ? '\r\n' : '\n';
	const trailingNewline = raw.endsWith('\n');
	const data = JSON.parse(raw);
	updater(data);
	let out = JSON.stringify(data, null, 2).replace(/\n/g, eol);
	if (trailingNewline) out += eol;
	fs.writeFileSync(filePath, out, 'utf8');
}

// 1. package.json
updateJsonFile(pkgPath, (data) => {
	data.version = nextVersion;
});

// 2. package-lock.json
const lockPath = path.resolve('package-lock.json');
if (fs.existsSync(lockPath)) {
	updateJsonFile(lockPath, (data) => {
		data.version = nextVersion;
		if (data.packages && data.packages['']) {
			data.packages[''].version = nextVersion;
		}
	});
}

// 3. src-tauri/tauri.conf.json
const tauriConfPath = path.resolve('src-tauri/tauri.conf.json');
updateJsonFile(tauriConfPath, (data) => {
	data.version = nextVersion;
});

// 4. src-tauri/Cargo.toml (only [package] version)
const cargoTomlPath = path.resolve('src-tauri/Cargo.toml');
const cargoRaw = fs.readFileSync(cargoTomlPath, 'utf8');
const cargoEol = cargoRaw.includes('\r\n') ? '\r\n' : '\n';
const cargoLines = cargoRaw.split(/\r?\n/);
let inPackage = false;
let updatedCargo = false;
for (let i = 0; i < cargoLines.length; i++) {
	const trimmed = cargoLines[i].trim();
	if (trimmed.startsWith('[')) {
		inPackage = trimmed === '[package]';
		continue;
	}
	if (inPackage && /^version\s*=\s*"[^"]*"/.test(trimmed)) {
		cargoLines[i] = cargoLines[i].replace(/version\s*=\s*"[^"]*"/, `version = "${nextVersion}"`);
		updatedCargo = true;
		break;
	}
}
if (!updatedCargo) {
	console.error('No se encontró version en [package] dentro de src-tauri/Cargo.toml');
	process.exit(1);
}
fs.writeFileSync(cargoTomlPath, cargoLines.join(cargoEol), 'utf8');

// 5. src/lib/stores/update.svelte.ts
const updateStorePath = path.resolve('src/lib/stores/update.svelte.ts');
const storeRaw = fs.readFileSync(updateStorePath, 'utf8');
const storeRe = /(const APP_VERSION\s*=\s*')([^']*)(';)/;
if (!storeRe.test(storeRaw)) {
	console.error('No se encontró APP_VERSION en src/lib/stores/update.svelte.ts');
	process.exit(1);
}
const storeUpdated = storeRaw.replace(storeRe, `$1${nextVersion}$3`);
fs.writeFileSync(updateStorePath, storeUpdated, 'utf8');

console.log(`Versión actualizada: ${pkg.version} -> ${nextVersion}`);
