export interface ImageOptimizeOptions {
	maxDimension?: number;
	quality?: number;
	minBytesToCompress?: number;
}

const COMPRESSIBLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp']);
const DEFAULT_MAX_DIMENSION = 1920;
const DEFAULT_QUALITY = 0.82;
const DEFAULT_MIN_BYTES = 180_000;

export function shouldCompressImage(
	file: Pick<File, 'type' | 'size'>,
	minBytes: number = DEFAULT_MIN_BYTES,
): boolean {
	const mime = (file.type || '').split(';')[0].trim().toLowerCase();
	if (!COMPRESSIBLE_MIMES.has(mime)) return false;
	return file.size >= minBytes;
}

function replaceFileExtension(name: string, nextExt: string): string {
	const base = name.replace(/\.[^./\\]+$/, '');
	return `${base || 'imagen'}.${nextExt}`;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
	return new Promise((resolve) => {
		canvas.toBlob((blob) => resolve(blob), mime, quality);
	});
}

function loadImage(url: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image();
		img.onload = () => resolve(img);
		img.onerror = () => reject(new Error('No se pudo cargar la imagen.'));
		img.src = url;
	});
}

/**
 * Downscales and compresses large raster screenshots/photos before encrypting & storing as attachments.
 * Skips GIF (animations), SVG, small files, and falls back to the original file whenever compression
 * doesn't reduce size or canvas APIs are unavailable.
 */
export async function optimizeImageFile(
	file: File,
	options: ImageOptimizeOptions = {},
): Promise<File> {
	const maxDim = options.maxDimension ?? DEFAULT_MAX_DIMENSION;
	const quality = options.quality ?? DEFAULT_QUALITY;
	const minBytes = options.minBytesToCompress ?? DEFAULT_MIN_BYTES;

	if (!shouldCompressImage(file, minBytes)) return file;
	if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
		return file;
	}

	const objectUrl = URL.createObjectURL(file);
	try {
		const img = await loadImage(objectUrl);
		const srcW = img.naturalWidth || img.width;
		const srcH = img.naturalHeight || img.height;
		if (srcW <= 0 || srcH <= 0) return file;

		const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
		const dstW = Math.max(1, Math.round(srcW * scale));
		const dstH = Math.max(1, Math.round(srcH * scale));

		const canvas = document.createElement('canvas');
		canvas.width = dstW;
		canvas.height = dstH;
		const ctx = canvas.getContext('2d');
		if (!ctx) return file;
		ctx.drawImage(img, 0, 0, dstW, dstH);

		let blob = await canvasToBlob(canvas, 'image/webp', quality);
		let ext = 'webp';
		let mime = 'image/webp';
		if (!blob || (blob.type && blob.type !== 'image/webp')) {
			blob = await canvasToBlob(canvas, 'image/jpeg', quality);
			ext = 'jpg';
			mime = 'image/jpeg';
		}
		if (!blob || blob.size >= file.size) return file;

		return new File([blob], replaceFileExtension(file.name, ext), {
			type: mime,
			lastModified: file.lastModified,
		});
	} catch {
		return file;
	} finally {
		URL.revokeObjectURL(objectUrl);
	}
}
