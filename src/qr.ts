import jsQRModule from "jsqr";
import { PNG } from "pngjs";

// jsqr is CommonJS with a `default` export: from ESM the function is the namespace's default's default.
type Decode = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
const jsQR = (jsQRModule as unknown as { default: Decode }).default;

/** The text of the QR code in a PNG screenshot, or null when none is found. */
export function decodeQr(png: Buffer): string | null {
  const { width, height, data } = PNG.sync.read(png);
  return jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width, height)?.data ?? null;
}
