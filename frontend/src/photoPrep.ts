async function withPhoto<T>(file: Blob, edge: number,
  read: (canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) => T | Promise<T>): Promise<T> {
  const canvas = document.createElement('canvas');
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error();
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await read(canvas, context);
  } catch {
    throw new Error('這張照片無法讀取，請重拍。');
  } finally {
    bitmap?.close();
    canvas.width = canvas.height = 0;
  }
}

export function readQrImageData(file: Blob) {
  return withPhoto(file, 4096, (canvas, context) => context.getImageData(0, 0, canvas.width, canvas.height));
}

export function preparePhotoJpeg(file: Blob) {
  return withPhoto(file, 2560, async canvas => {
    for (const quality of [0.92, 0.82, 0.7, 0.55, 0.4, 0.25]) {
      const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (!jpeg || jpeg.type !== 'image/jpeg' || !jpeg.size) throw new Error();
      if (jpeg.size <= 3 * 1024 * 1024) return jpeg;
    }
    throw new Error();
  });
}
