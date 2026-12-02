/**
 * Compresses and resizes an image file in the browser before uploading.
 * Converts heavy camera photos (3MB-12MB) into lightweight ~40KB-180KB WebP files
 * so both Supabase storage/egress and Vercel bandwidth stay minimal.
 */
export async function compressImage(
  file: File,
  options: {
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
    mimeType?: string;
    targetMaxKB?: number;
  } = {}
): Promise<File> {
  // Never alter non-images or vector SVGs / animated GIFs
  if (
    !file.type.startsWith("image/") ||
    file.type === "image/svg+xml" ||
    file.type === "image/gif"
  ) {
    return file;
  }

  const maxWidth = options.maxWidth ?? 1440;
  const maxHeight = options.maxHeight ?? 1440;
  const quality = options.quality ?? 0.72;
  const outputMime = options.mimeType ?? "image/webp";
  const targetMaxBytes = (options.targetMaxKB ?? 180) * 1024;

  const encodeCanvas = (
    canvas: HTMLCanvasElement,
    mime: string,
    q: number
  ): Promise<Blob | null> =>
    new Promise((res) => {
      canvas.toBlob((b) => res(b), mime, q);
    });

  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = async () => {
      try {
        let { width, height } = img;

        if (width > height) {
          if (width > maxWidth) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          }
        } else {
          if (height > maxHeight) {
            width = Math.round((width * maxHeight) / height);
            height = maxHeight;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, width);
        canvas.height = Math.max(1, height);

        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          return resolve(file);
        }

        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        let usedMime = outputMime;
        let blob = await encodeCanvas(canvas, usedMime, quality);

        // Fallback to JPEG if browser cannot encode requested format
        if (!blob || (usedMime === "image/webp" && blob.type !== "image/webp")) {
          usedMime = "image/jpeg";
          blob = await encodeCanvas(canvas, usedMime, quality);
        }

        // Second lighter pass if image still exceeds target budget
        if (blob && blob.size > targetMaxBytes && quality > 0.56) {
          const secondPass = await encodeCanvas(
            canvas,
            usedMime,
            Math.max(0.54, Number((quality - 0.14).toFixed(2)))
          );
          if (secondPass && secondPass.size < blob.size) {
            blob = secondPass;
          }
        }

        URL.revokeObjectURL(objectUrl);

        if (!blob || blob.size >= file.size) {
          return resolve(file);
        }

        const cleanName = file.name.replace(/\.[^/.]+$/, "");
        const ext = usedMime === "image/webp" ? "webp" : "jpg";
        const compressedFile = new File([blob], `${cleanName}.${ext}`, {
          type: usedMime,
          lastModified: Date.now(),
        });

        resolve(compressedFile);
      } catch {
        URL.revokeObjectURL(objectUrl);
        resolve(file);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };

    img.src = objectUrl;
  });
}
