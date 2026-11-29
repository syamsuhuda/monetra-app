export interface CompressedImageResult {
  blob: Blob;
  previewUrl: string;
  fileName: string;
  width: number;
  height: number;
  mimeType: string;
}

export const MAX_LONGEST_SIDE_PX = 1280;
export const COMPRESSION_QUALITY = 0.78;
export const JPEG_QUALITY = COMPRESSION_QUALITY;

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Gagal membaca file gambar struk."));
    };
    img.src = objectUrl;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (result) => {
        resolve(result);
      },
      mimeType,
      quality,
    );
  });
}

/**
 * Compresses receipt photo in the browser using Canvas API:
 * - Proportional resize to max 1280px longest side
 * - Encodes to `image/webp` quality 0.78, falling back cleanly to `image/jpeg`
 *   if the browser does not support WebP canvas encoding.
 */
export async function compressReceiptImage(
  file: File,
): Promise<CompressedImageResult> {
  const img = await loadImageElement(file);
  const longestSide = Math.max(img.width, img.height);
  const scale =
    longestSide > MAX_LONGEST_SIDE_PX ? MAX_LONGEST_SIDE_PX / longestSide : 1;
  const targetWidth = Math.max(1, Math.round(img.width * scale));
  const targetHeight = Math.max(1, Math.round(img.height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas tidak tersedia di browser.");
  }

  // White canvas backdrop prevents black artifacts when compressing transparent PNGs
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  let blob = await canvasToBlob(canvas, "image/webp", COMPRESSION_QUALITY);
  let mimeType = "image/webp";
  let ext = "webp";

  // Verify the browser genuinely encoded WebP (some Safari/WebViews fall back to PNG silently)
  if (!blob || blob.size === 0 || blob.type !== "image/webp") {
    blob = await canvasToBlob(canvas, "image/jpeg", COMPRESSION_QUALITY);
    mimeType = "image/jpeg";
    ext = "jpg";
  }

  if (!blob || blob.size === 0) {
    throw new Error("Gagal mengompres gambar struk.");
  }

  const baseName = file.name.replace(/\.[^.]+$/, "") || "receipt";
  const previewUrl = URL.createObjectURL(blob);

  return {
    blob,
    previewUrl,
    fileName: `${baseName}.${ext}`,
    width: targetWidth,
    height: targetHeight,
    mimeType,
  };
}
