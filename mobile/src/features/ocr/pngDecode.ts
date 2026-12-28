import { inflate } from 'pako';

export interface DecodedPng {
  width: number;
  height: number;
  data: Uint8Array;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CHANNELS_BY_COLOR_TYPE: Record<number, number> = {
  0: 1, // Grayscale
  2: 3, // RGB
  3: 1, // Indexed palette
  4: 2, // Grayscale + Alpha
  6: 4, // RGBA
};

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Pure-TS, Hermes-safe PNG decoder (color types 0/2/3/4/6, bit depth 8 or 16, non-interlaced).
 * Uses `pako.inflate` only — avoids `TextDecoder('latin1')` and `Buffer`, which fail on Hermes.
 */
export function decodePngToRgba(bytes: Uint8Array): DecodedPng {
  if (bytes.length < 8) {
    throw new Error('Invalid PNG: truncated header.');
  }
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new Error('Invalid PNG signature.');
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let hasIhdr = false;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const c0 = bytes[offset + 4];
    const c1 = bytes[offset + 5];
    const c2 = bytes[offset + 6];
    const c3 = bytes[offset + 7];
    const chunkType = String.fromCharCode(c0, c1, c2, c3);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Invalid PNG: chunk ${chunkType} exceeds input length.`);
    }

    if (chunkType === 'IHDR') {
      if (length < 13) throw new Error('Invalid PNG: short IHDR.');
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (width === 0 || height === 0) throw new Error('Invalid PNG: zero dimensions.');
      if (bitDepth !== 8 && bitDepth !== 16) {
        throw new Error(`Unsupported PNG bit depth: ${bitDepth}.`);
      }
      if (!(colorType in CHANNELS_BY_COLOR_TYPE)) {
        throw new Error(`Unsupported PNG color type: ${colorType}.`);
      }
      if (compression !== 0 || filter !== 0) {
        throw new Error('Unsupported PNG compression or filter method.');
      }
      if (interlace !== 0) {
        throw new Error('Interlaced PNG images are not supported.');
      }
      hasIhdr = true;
    } else if (chunkType === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === 'tRNS') {
      transparency = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // skip 4-byte CRC
  }

  if (!hasIhdr || idatChunks.length === 0) {
    throw new Error('Invalid PNG: missing IHDR or IDAT.');
  }

  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  const sampleBytes = bitDepth / 8;
  const bpp = channels * sampleBytes;
  const stride = width * bpp;
  const inflated = inflate(concatChunks(idatChunks));
  const expectedBytes = height * (1 + stride);
  if (inflated.length < expectedBytes) {
    throw new Error(
      `Invalid PNG scanline length: got ${inflated.length}, expected ${expectedBytes}.`,
    );
  }

  const rowLen = stride;
  let prevRow = new Uint8Array(rowLen);
  let currRow = new Uint8Array(rowLen);
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    const filterType = inflated[rowStart];
    const srcOffset = rowStart + 1;

    switch (filterType) {
      case 0:
        for (let i = 0; i < rowLen; i += 1) {
          currRow[i] = inflated[srcOffset + i];
        }
        break;
      case 1:
        for (let i = 0; i < rowLen; i += 1) {
          const left = i >= bpp ? currRow[i - bpp] : 0;
          currRow[i] = (inflated[srcOffset + i] + left) & 0xff;
        }
        break;
      case 2:
        for (let i = 0; i < rowLen; i += 1) {
          currRow[i] = (inflated[srcOffset + i] + prevRow[i]) & 0xff;
        }
        break;
      case 3:
        for (let i = 0; i < rowLen; i += 1) {
          const left = i >= bpp ? currRow[i - bpp] : 0;
          const up = prevRow[i];
          currRow[i] = (inflated[srcOffset + i] + ((left + up) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < rowLen; i += 1) {
          const left = i >= bpp ? currRow[i - bpp] : 0;
          const up = prevRow[i];
          const upLeft = i >= bpp ? prevRow[i - bpp] : 0;
          currRow[i] = (inflated[srcOffset + i] + paethPredictor(left, up, upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`Unsupported PNG scanline filter type: ${filterType}.`);
    }

    const rowOutOffset = y * width * 4;
    if (colorType === 6) {
      if (sampleBytes === 1) {
        rgba.set(currRow, rowOutOffset);
      } else {
        for (let x = 0; x < width; x += 1) {
          const s = x * 8;
          const d = rowOutOffset + x * 4;
          rgba[d] = currRow[s];
          rgba[d + 1] = currRow[s + 2];
          rgba[d + 2] = currRow[s + 4];
          rgba[d + 3] = currRow[s + 6];
        }
      }
    } else if (colorType === 2) {
      for (let x = 0; x < width; x += 1) {
        const s = x * bpp;
        const d = rowOutOffset + x * 4;
        rgba[d] = currRow[s];
        rgba[d + 1] = currRow[s + sampleBytes];
        rgba[d + 2] = currRow[s + 2 * sampleBytes];
        rgba[d + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x += 1) {
        const v = currRow[x * bpp];
        const d = rowOutOffset + x * 4;
        rgba[d] = v;
        rgba[d + 1] = v;
        rgba[d + 2] = v;
        rgba[d + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x += 1) {
        const s = x * bpp;
        const v = currRow[s];
        const a = currRow[s + sampleBytes];
        const d = rowOutOffset + x * 4;
        rgba[d] = v;
        rgba[d + 1] = v;
        rgba[d + 2] = v;
        rgba[d + 3] = a;
      }
    } else if (colorType === 3) {
      if (!palette) throw new Error('Invalid indexed PNG: missing PLTE.');
      for (let x = 0; x < width; x += 1) {
        const idx = currRow[x];
        const p = idx * 3;
        const d = rowOutOffset + x * 4;
        rgba[d] = p + 2 < palette.length ? palette[p] : 0;
        rgba[d + 1] = p + 2 < palette.length ? palette[p + 1] : 0;
        rgba[d + 2] = p + 2 < palette.length ? palette[p + 2] : 0;
        rgba[d + 3] = transparency && idx < transparency.length ? transparency[idx] : 255;
      }
    }

    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }

  return { width, height, data: rgba };
}
