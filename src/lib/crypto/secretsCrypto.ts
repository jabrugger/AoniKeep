const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export interface TotpResult {
	code: string;
	remainingSeconds: number;
	period: number;
}

export interface PasswordOptions {
	length?: number;
	uppercase?: boolean;
	lowercase?: boolean;
	digits?: boolean;
	symbols?: boolean;
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*()-_=+[]{}';

const PASSPHRASE_WORDS = [
	'aguila', 'albor', 'alce', 'ambar', 'ancla', 'arena', 'aroma', 'astro', 'atlas', 'aurora',
	'bahia', 'bambu', 'barco', 'bosque', 'brisa', 'bruma', 'cabo', 'calma', 'campo', 'canoa',
	'cedro', 'cima', 'cobre', 'coral', 'costa', 'cumbre', 'delta', 'duna', 'eco', 'esfera',
	'farol', 'fibra', 'flama', 'flora', 'fuego', 'gema', 'globo', 'grano', 'hielo', 'hoja',
	'isla', 'jade', 'lago', 'lanza', 'laurel', 'lino', 'llama', 'loma', 'luna', 'marea',
	'monte', 'musgo', 'nube', 'oasis', 'ocaso', 'olivo', 'onda', 'orbe', 'palma', 'pampa',
	'piedra', 'pino', 'plata', 'pluma', 'polen', 'prado', 'pulso', 'quasar', 'radio', 'rama',
	'rayo', 'rima', 'roble', 'roca', 'rumbo', 'sable', 'salto', 'selva', 'senda', 'sierra',
	'signo', 'solar', 'sombra', 'surco', 'tallo', 'terra', 'tigre', 'torre', 'tramo', 'trigo',
	'trono', 'valle', 'vapor', 'vela', 'viento', 'volcan', 'zafiro', 'zorro',
];

function randomUint32(maxExclusive: number): number {
	if (maxExclusive <= 1) return 0;
	const maxUnbiased = Math.floor(0x1_0000_0000 / maxExclusive) * maxExclusive;
	const buf = new Uint32Array(1);
	while (true) {
		globalThis.crypto.getRandomValues(buf);
		if (buf[0] < maxUnbiased) {
			return buf[0] % maxExclusive;
		}
	}
}

export function generatePassword(options: PasswordOptions = {}): string {
	const length = Math.min(64, Math.max(8, Math.floor(options.length ?? 20)));
	const useUpper = options.uppercase ?? true;
	const useLower = options.lowercase ?? true;
	const useDigits = options.digits ?? true;
	const useSymbols = options.symbols ?? true;

	const pools: string[] = [];
	if (useUpper) pools.push(UPPER);
	if (useLower) pools.push(LOWER);
	if (useDigits) pools.push(DIGITS);
	if (useSymbols) pools.push(SYMBOLS);
	if (pools.length === 0) pools.push(LOWER, DIGITS);

	const combined = pools.join('');
	const chars: string[] = [];

	// Guarantee at least one character from each enabled pool
	for (const pool of pools) {
		if (chars.length < length) {
			chars.push(pool[randomUint32(pool.length)]);
		}
	}
	while (chars.length < length) {
		chars.push(combined[randomUint32(combined.length)]);
	}

	// Fisher-Yates shuffle using unbiased CSPRNG
	for (let i = chars.length - 1; i > 0; i--) {
		const j = randomUint32(i + 1);
		const tmp = chars[i];
		chars[i] = chars[j];
		chars[j] = tmp;
	}
	return chars.join('');
}

export function generatePassphrase(wordCount = 4, separator = '-'): string {
	const count = Math.min(8, Math.max(3, Math.floor(wordCount)));
	const chosen: string[] = [];
	for (let i = 0; i < count; i++) {
		chosen.push(PASSPHRASE_WORDS[randomUint32(PASSPHRASE_WORDS.length)]);
	}
	const num = randomUint32(90) + 10;
	return `${chosen.join(separator)}${separator}${num}`;
}

export function base32Decode(input: string): Uint8Array<ArrayBuffer> {
	const cleaned = input.toUpperCase().replace(/[\s\-=]/g, '');
	if (!cleaned) {
		throw new Error('Secreto TOTP vacío.');
	}
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];

	for (let i = 0; i < cleaned.length; i++) {
		const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
		if (idx === -1) {
			throw new Error('Secreto TOTP inválido (debe ser Base32).');
		}
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}

	const buf = new ArrayBuffer(bytes.length);
	const out = new Uint8Array(buf);
	out.set(bytes);
	return out;
}

export function parseTotpInput(raw: string): {
	secret: string;
	digits: number;
	period: number;
} {
	const trimmed = raw.trim();
	if (trimmed.toLowerCase().startsWith('otpauth://')) {
		const parsed = new URL(trimmed);
		const secret = parsed.searchParams.get('secret') ?? '';
		const digits = Number(parsed.searchParams.get('digits')) || 6;
		const period = Number(parsed.searchParams.get('period')) || 30;
		return {
			secret,
			digits: digits === 8 ? 8 : 6,
			period: period > 0 ? period : 30,
		};
	}
	return { secret: trimmed, digits: 6, period: 30 };
}

/**
 * Generates an RFC 6238 TOTP code 100% offline using Web Crypto HMAC-SHA1.
 */
export async function generateTotp(
	rawSecretOrUri: string,
	timestampMs: number = Date.now(),
): Promise<TotpResult> {
	const { secret, digits, period } = parseTotpInput(rawSecretOrUri);
	const keyBytes = base32Decode(secret);
	const epochSec = Math.floor(timestampMs / 1000);
	const counter = Math.floor(epochSec / period);
	const remainingSeconds = period - (epochSec % period);

	const counterBuf = new ArrayBuffer(8);
	const view = new DataView(counterBuf);
	view.setUint32(0, Math.floor(counter / 0x1_0000_0000), false);
	view.setUint32(4, counter >>> 0, false);

	const hmacKey = await globalThis.crypto.subtle.importKey(
		'raw',
		keyBytes,
		{ name: 'HMAC', hash: 'SHA-1' },
		false,
		['sign'],
	);
	const sig = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', hmacKey, counterBuf));
	const offset = sig[sig.length - 1] & 0x0f;
	const binary =
		((sig[offset] & 0x7f) << 24) |
		((sig[offset + 1] & 0xff) << 16) |
		((sig[offset + 2] & 0xff) << 8) |
		(sig[offset + 3] & 0xff);
	const mod = 10 ** digits;
	const code = String(binary % mod).padStart(digits, '0');

	return { code, remainingSeconds, period };
}

// --- Auto-clearing clipboard helper ---

let clipboardClearTimer: ReturnType<typeof setTimeout> | null = null;
let lastCopiedSecret: string | null = null;

export async function copySecretWithAutoClear(
	secret: string,
	clearAfterMs = 30_000,
	onCleared?: () => void,
): Promise<void> {
	if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
		throw new Error('Portapapeles no disponible.');
	}
	await navigator.clipboard.writeText(secret);
	lastCopiedSecret = secret;
	if (clipboardClearTimer) clearTimeout(clipboardClearTimer);
	if (clearAfterMs > 0) {
		clipboardClearTimer = setTimeout(() => {
			void clearClipboardSecret(onCleared);
		}, clearAfterMs);
	}
}

export async function clearClipboardSecret(onCleared?: () => void): Promise<void> {
	if (clipboardClearTimer) {
		clearTimeout(clipboardClearTimer);
		clipboardClearTimer = null;
	}
	const hadSecret = lastCopiedSecret !== null;
	lastCopiedSecret = null;
	if (hadSecret && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText('');
		} catch {
			// Ignore if window is unfocused and browser rejects clipboard write
		}
	}
	onCleared?.();
}
