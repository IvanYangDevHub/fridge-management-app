// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import * as photo from './photoPrep';

const file = new Blob();
function setup(width = 3000, height = 6000) {
  const bitmap = { width, height, close: vi.fn() };
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
  const drawImage = vi.fn();
  const pixels = { width, height };
  const canvas = document.createElement('canvas');
  const context = vi.fn().mockReturnValue({ drawImage, getImageData: () => pixels });
  canvas.getContext = context;
  vi.spyOn(document, 'createElement').mockReturnValue(canvas);
  return { canvas, bitmap, drawImage, pixels, context };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('reads oriented pixels with a bounded long edge then releases memory', async () => {
  const { bitmap, canvas, drawImage, pixels } = setup();
  expect(await photo.readQrImageData(file)).toBe(pixels);
  expect(createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 2048, 4096);
  expect(bitmap.close).toHaveBeenCalled();
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
});

it('does not enlarge small photos', async () => {
  const { bitmap, drawImage } = setup(400, 300);
  await photo.readQrImageData(file);
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 400, 300);
});

it('reports damaged photos and unavailable canvases', async () => {
  const { bitmap, context } = setup();
  context.mockReturnValue(null);
  await expect(photo.readQrImageData(file)).rejects.toThrow('請重拍');
  expect(bitmap.close).toHaveBeenCalled();
  vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error()));
  await expect(photo.readQrImageData(file)).rejects.toThrow('請重拍');
});

const limit = 3 * 1024 * 1024;
const large = new Blob([new ArrayBuffer(limit + 1)], { type: 'image/jpeg' });
it('re-encodes pixels at lower quality until within 3 MiB', async () => {
  const { canvas, bitmap, drawImage } = setup();
  const jpeg = large.slice(0, limit, 'image/jpeg');
  const encode = vi.fn().mockImplementationOnce(cb => cb(large)).mockImplementation(cb => cb(jpeg));
  canvas.toBlob = encode;
  expect(await photo.preparePhotoJpeg(file)).toBe(jpeg);
  expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 1280, 2560);
  expect(encode.mock.calls[1][1]).toBe('image/jpeg');
  expect(encode.mock.calls[1][2]).toBeLessThan(encode.mock.calls[0][2]);
  expect(canvas.width).toBe(0);
});

it.each([null, large, new Blob()])('rejects unusable output %#', async value => {
  const { canvas, bitmap } = setup();
  canvas.toBlob = cb => cb(value);
  await expect(photo.preparePhotoJpeg(file)).rejects.toThrow('請重拍');
  expect(bitmap.close).toHaveBeenCalled();
  expect(canvas.height).toBe(0);
});
