import { decode as decodeJpeg } from 'jpeg-js';

import { OcrBoundingBox } from './ocrTypes';
import { decodePngToRgba } from './pngDecode';

/**
 * Pure TypeScript image decoding + tensor preprocessing for the offline OCR stack.
 * No native imports (Jest-testable). jpeg-js / pako are pure JS so they need no APK rebuild.
 */

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Uint8Array | Uint8ClampedArray;
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i += 1) {
    table[B64_CHARS.charCodeAt(i)] = i;
  }
  table['-'.charCodeAt(0)] = 62;
  table['_'.charCodeAt(0)] = 63;
  return table;
})();

export function base64ToUint8Array(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^,]*,/, '');
  let validLen = 0;
  for (let i = 0; i < clean.length; i += 1) {
    if (B64_LOOKUP[clean.charCodeAt(i) & 0xff] >= 0 && clean.charCodeAt(i) < 256) validLen += 1;
  }
  const outLen = Math.floor((validLen * 3) / 4);
  const out = new Uint8Array(outLen);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < clean.length && o < outLen; i += 1) {
    const code = clean.charCodeAt(i);
    const v = code < 256 ? B64_LOOKUP[code] : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o] = (acc >> bits) & 0xff;
      o += 1;
    }
  }
  return out;
}

export function readJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let off = 2;
  while (off + 4 < bytes.length) {
    if (bytes[off] !== 0xff) break;
    const marker = bytes[off + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = (bytes[off + 2] << 8) | bytes[off + 3];
    if (
      marker === 0xe1 &&
      bytes[off + 4] === 0x45 &&
      bytes[off + 5] === 0x78 &&
      bytes[off + 6] === 0x69 &&
      bytes[off + 7] === 0x66
    ) {
      const tiff = off + 10;
      const little = bytes[tiff] === 0x49;
      const r16 = (p: number) =>
        little ? bytes[p] | (bytes[p + 1] << 8) : (bytes[p] << 8) | bytes[p + 1];
      const r32 = (p: number) =>
        little
          ? (bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16) | (bytes[p + 3] << 24)) >>> 0
          : ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
      const ifd = tiff + r32(tiff + 4);
      if (ifd + 2 > bytes.length) return 1;
      const count = r16(ifd);
      for (let i = 0; i < count; i += 1) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > bytes.length) break;
        if (r16(entry) === 0x0112) {
          const value = r16(entry + 8);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
      return 1;
    }
    off += 2 + len;
  }
  return 1;
}

export function applyExifOrientation(img: RgbaImage, orientation: number): RgbaImage {
  if (orientation <= 1 || orientation > 8) return img;
  const { width: w, height: h, data } = img;
  const swap = orientation >= 5;
  const dw = swap ? h : w;
  const dh = swap ? w : h;
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    for (let x = 0; x < dw; x += 1) {
      let sx = x;
      let sy = y;
      switch (orientation) {
        case 2:
          sx = w - 1 - x;
          break;
        case 3:
          sx = w - 1 - x;
          sy = h - 1 - y;
          break;
        case 4:
          sy = h - 1 - y;
          break;
        case 5:
          sx = y;
          sy = x;
          break;
        case 6:
          sx = y;
          sy = h - 1 - x;
          break;
        case 7:
          sx = w - 1 - y;
          sy = h - 1 - x;
          break;
        default: // 8
          sx = w - 1 - y;
          sy = x;
          break;
      }
      const si = (sy * w + sx) * 4;
      const di = (y * dw + x) * 4;
      out[di] = data[si];
      out[di + 1] = data[si + 1];
      out[di + 2] = data[si + 2];
      out[di + 3] = data[si + 3];
    }
  }
  return { width: dw, height: dh, data: out };
}

export function decodeImageBytes(bytes: Uint8Array): RgbaImage {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const decoded = decodeJpeg(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      maxMemoryUsageInMB: 768,
    });
    const img: RgbaImage = {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data as unknown as Uint8Array,
    };
    return applyExifOrientation(img, readJpegExifOrientation(bytes));
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return decodePngToRgba(bytes);
  }
  throw new Error('Unsupported image format (expected JPEG or PNG).');
}

export function clampBox(box: OcrBoundingBox, width: number, height: number): OcrBoundingBox {
  const x1 = Math.max(0, Math.min(width - 1, Math.floor(box[0])));
  const y1 = Math.max(0, Math.min(height - 1, Math.floor(box[1])));
  const x2 = Math.max(x1 + 1, Math.min(width, Math.ceil(box[2])));
  const y2 = Math.max(y1 + 1, Math.min(height, Math.ceil(box[3])));
  return [x1, y1, x2, y2];
}

/** Bilinear sample with half-pixel centers into a planar CHW float tensor. */
function sampleBilinear(
  img: RgbaImage,
  box: [number, number, number, number],
  dstW: number,
  dstH: number,
  channelFn: (r: number, g: number, b: number, c: number) => number,
  out: Float32Array,
  dstOffsetX = 0,
  dstOffsetY = 0,
  planeW = dstW,
  planeH = dstH,
): void {
  const { width: sw, height: sh, data } = img;
  const [bx1, by1, bx2, by2] = box;
  const scaleX = (bx2 - bx1) / dstW;
  const scaleY = (by2 - by1) / dstH;
  const plane = planeW * planeH;
  for (let y = 0; y < dstH; y += 1) {
    const fy = Math.min(sh - 1, Math.max(0, by1 + (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < dstW; x += 1) {
      const fx = Math.min(sw - 1, Math.max(0, bx1 + (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const i00 = (y0 * sw + x0) * 4;
      const i01 = (y0 * sw + x1) * 4;
      const i10 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - wx) * (1 - wy);
      const w01 = wx * (1 - wy);
      const w10 = (1 - wx) * wy;
      const w11 = wx * wy;
      const r = data[i00] * w00 + data[i01] * w01 + data[i10] * w10 + data[i11] * w11;
      const g = data[i00 + 1] * w00 + data[i01 + 1] * w01 + data[i10 + 1] * w10 + data[i11 + 1] * w11;
      const b = data[i00 + 2] * w00 + data[i01 + 2] * w01 + data[i10 + 2] * w10 + data[i11 + 2] * w11;
      const pos = (y + dstOffsetY) * planeW + (x + dstOffsetX);
      out[pos] = channelFn(r, g, b, 0);
      out[plane + pos] = channelFn(r, g, b, 1);
      out[2 * plane + pos] = channelFn(r, g, b, 2);
    }
  }
}

export interface LetterboxTensor {
  tensor: Float32Array;
  size: number;
  scale: number;
  padX: number;
  padY: number;
}

/** YOLOv8 input: RGB, /255, gray(114) letterbox padding, CHW. */
export function buildYoloLetterboxTensor(img: RgbaImage, size = 320): LetterboxTensor {
  const scale = Math.min(size / img.width, size / img.height);
  const nw = Math.max(1, Math.round(img.width * scale));
  const nh = Math.max(1, Math.round(img.height * scale));
  const padX = Math.floor((size - nw) / 2);
  const padY = Math.floor((size - nh) / 2);
  const tensor = new Float32Array(3 * size * size).fill(114 / 255);
  sampleBilinear(
    img,
    [0, 0, img.width, img.height],
    nw,
    nh,
    (r, g, b, c) => (c === 0 ? r : c === 1 ? g : b) / 255,
    tensor,
    padX,
    padY,
    size,
    size,
  );
  return { tensor, size, scale, padX, padY };
}

export interface DetTensor {
  tensor: Float32Array;
  detW: number;
  detH: number;
  /** Source crop box in image pixels used to build the tensor. */
  cropBox: OcrBoundingBox;
  /** Source pixels per detector pixel. */
  scaleX: number;
  scaleY: number;
}

const DET_MEAN = [0.485, 0.456, 0.406];
const DET_STD = [0.229, 0.224, 0.225];

/**
 * PP-OCRv4 detector input. Channel order is BGR (PaddleOCR / RapidOCR feed cv2 images) with
 * ImageNet mean/std, sides rounded to multiples of 32.
 */
export function buildPaddleDetTensor(
  img: RgbaImage,
  regionBox: OcrBoundingBox,
  options?: { margin?: number; minLongSide?: number; maxLongSide?: number },
): DetTensor {
  const margin = options?.margin ?? 8;
  const minLong = options?.minLongSide ?? 640;
  const maxLong = options?.maxLongSide ?? 960;
  const crop = clampBox(
    [regionBox[0] - margin, regionBox[1] - margin, regionBox[2] + margin, regionBox[3] + margin],
    img.width,
    img.height,
  );
  const cw = crop[2] - crop[0];
  const ch = crop[3] - crop[1];
  const longest = Math.max(cw, ch);
  const s = longest < minLong ? minLong / longest : longest > maxLong ? maxLong / longest : 1;
  const detW = Math.max(32, Math.round((cw * s) / 32) * 32);
  const detH = Math.max(32, Math.round((ch * s) / 32) * 32);
  const tensor = new Float32Array(3 * detW * detH);
  // Tensor channel 0 = B, 1 = G, 2 = R
  sampleBilinear(
    img,
    crop,
    detW,
    detH,
    (r, g, b, c) => {
      const v = c === 0 ? b : c === 1 ? g : r;
      return (v / 255 - DET_MEAN[c]) / DET_STD[c];
    },
    tensor,
  );
  return { tensor, detW, detH, cropBox: crop, scaleX: cw / detW, scaleY: ch / detH };
}

export interface RecTensor {
  tensor: Float32Array;
  recW: number;
  recH: number;
}

/** PP-OCRv4 recognizer input: BGR, height 48, (v/255 - 0.5)/0.5. */
export function buildPaddleRecTensor(
  img: RgbaImage,
  lineBox: OcrBoundingBox,
  options?: { targetH?: number; maxW?: number; minW?: number },
): RecTensor {
  const targetH = options?.targetH ?? 48;
  const maxW = options?.maxW ?? 1600;
  const minW = options?.minW ?? 16;
  const crop = clampBox(lineBox, img.width, img.height);
  const cw = crop[2] - crop[0];
  const ch = crop[3] - crop[1];
  const recW = Math.max(minW, Math.min(maxW, Math.ceil((targetH * cw) / ch)));
  const tensor = new Float32Array(3 * targetH * recW);
  sampleBilinear(
    img,
    crop,
    recW,
    targetH,
    (r, g, b, c) => ((c === 0 ? b : c === 1 ? g : r) / 255 - 0.5) / 0.5,
    tensor,
  );
  return { tensor, recW, recH: targetH };
}

export interface RegionVisualStats {
  glareRatio: number;
  blurVariance: number;
  pixels: number;
}

/**
 * Real pixel statistics for the SCAN-03 quality gates (same definitions as the Part 1 harness):
 *  - glareRatio: share of pixels with luma >= 250 (washed out)
 *  - blurVariance: Laplacian variance (4-neighbour kernel) on luma, with crops wider than
 *    `canonicalWidth` downscaled first so thresholds do not depend on camera resolution.
 */
export function computeRegionVisualStats(
  img: RgbaImage,
  box: OcrBoundingBox,
  canonicalWidth = 960,
): RegionVisualStats {
  const crop = clampBox(box, img.width, img.height);
  const cw = crop[2] - crop[0];
  const ch = crop[3] - crop[1];
  const { data, width } = img;

  let white = 0;
  let total = 0;
  const stride = Math.max(1, Math.floor(Math.sqrt((cw * ch) / 250000)));
  for (let y = crop[1]; y < crop[3]; y += stride) {
    for (let x = crop[0]; x < crop[2]; x += stride) {
      const i = (y * width + x) * 4;
      const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (Math.round(luma) >= 250) white += 1;
      total += 1;
    }
  }

  const scale = Math.min(1, canonicalWidth / cw);
  const gw = Math.max(3, Math.round(cw * scale));
  const gh = Math.max(3, Math.round(ch * scale));
  const plane = new Float32Array(3 * gw * gh);
  sampleBilinear(img, crop, gw, gh, (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b, plane);
  const gray = plane.subarray(0, gw * gh);
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < gh - 1; y += 1) {
    for (let x = 1; x < gw - 1; x += 1) {
      const p = y * gw + x;
      const lap = gray[p - 1] + gray[p + 1] + gray[p - gw] + gray[p + gw] - 4 * gray[p];
      sum += lap;
      sumSq += lap * lap;
      n += 1;
    }
  }
  const mean = n > 0 ? sum / n : 0;
  const variance = n > 0 ? sumSq / n - mean * mean : 0;

  return {
    glareRatio: total > 0 ? white / total : 0,
    blurVariance: Math.max(0, variance),
    pixels: cw * ch,
  };
}
