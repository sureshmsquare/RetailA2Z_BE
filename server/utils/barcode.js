import crypto from 'crypto';
import zlib from 'zlib';
import bwipjs from 'bwip-js';
import { AppError } from './AppError.js';
import { toRupees } from './money.js';

/**
 * Computes the EAN-13 check digit (13th digit) from a 12-digit numeric string.
 */
export function computeEan13CheckDigit(twelveDigits) {
  const digits = String(twelveDigits || '');
  if (!/^\d{12}$/.test(digits)) {
    throw new AppError('EAN-13 base must contain exactly 12 digits', 400);
  }

  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const num = Number(digits[i]);
    sum += i % 2 === 0 ? num : num * 3;
  }
  return String((10 - (sum % 10)) % 10);
}

/**
 * Validates whether a barcode string is a well-formed 13-digit EAN-13 with matching check digit.
 */
export function isValidEan13(code) {
  const clean = String(code || '').trim();
  if (!/^\d{13}$/.test(clean)) return false;
  return computeEan13CheckDigit(clean.slice(0, 12)) === clean[12];
}

/**
 * Generates a random internal EAN-13 barcode with prefix "20" + 10 random digits + check digit.
 */
export function generateCandidateEan13() {
  let payload = '20';
  for (let i = 0; i < 10; i++) {
    payload += String(crypto.randomInt(0, 10));
  }
  return payload + computeEan13CheckDigit(payload);
}

/**
 * Parses thermal label dimensions formatted as "WxH" mm (e.g. "50x30").
 */
export function parseLabelSize(size = '50x30') {
  const match = /^(\d{2,3})x(\d{2,3})$/i.exec(String(size || '50x30').trim());
  if (!match) {
    throw new AppError('Invalid label size format. Use WxH in mm (e.g. 50x30).', 400);
  }
  const widthMm = Number(match[1]);
  const heightMm = Number(match[2]);
  if (widthMm < 20 || widthMm > 150 || heightMm < 15 || heightMm > 150) {
    throw new AppError('Label dimensions must be between 20x15 mm and 150x150 mm.', 400);
  }
  return { widthMm, heightMm };
}

function sanitizeLabelText(value, maxLen = 140) {
  const normalized = String(value || '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/×/g, 'x')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen).trim();
}

function sanitizeZplField(value, maxLen = 140) {
  return sanitizeLabelText(value, maxLen).replace(/[\^~\\]/g, ' ');
}

function formatPriceText(sellingPricePaise) {
  if (sellingPricePaise === null || sellingPricePaise === undefined) {
    return 'Price: Not set';
  }
  const rupees = toRupees(sellingPricePaise);
  return `Rs. ${Number(rupees).toFixed(2)}`;
}

function buildSafeFilenameBase(code) {
  return (
    String(code || 'item')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'item'
  );
}

// ---------- Pure Node PNG helpers (zero extra native dependencies) ----------

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function isPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 24 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(pngBuf) {
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats = [];

  while (off < pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString('ascii', off + 4, off + 8);
    const data = pngBuf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }

  if (colorType !== 6 || bitDepth !== 8 || width <= 0 || height <= 0) {
    throw new Error(`Unsupported PNG format (colorType=${colorType}, bitDepth=${bitDepth})`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idats));
  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const rgba = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    const srcStart = y * stride + 1;
    const dstStart = y * rowBytes;

    if (filter === 0) {
      raw.copy(rgba, dstStart, srcStart, srcStart + rowBytes);
    } else {
      for (let i = 0; i < rowBytes; i++) {
        const x = raw[srcStart + i];
        const a = i >= 4 ? rgba[dstStart + i - 4] : 0;
        const b = y > 0 ? rgba[(y - 1) * rowBytes + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[(y - 1) * rowBytes + i - 4] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 0xff;
        else if (filter === 2) val = (x + b) & 0xff;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
        rgba[dstStart + i] = val;
      }
    }
  }

  return { width, height, rgba };
}

function encodePngRgba(width, height, rgba, { pixelsPerMeterX = 0, pixelsPerMeterY = 0 } = {}) {
  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * rowBytes, (y + 1) * rowBytes);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const chunks = [Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', ihdr)];

  if (pixelsPerMeterX > 0 && pixelsPerMeterY > 0) {
    const phys = Buffer.alloc(9);
    phys.writeUInt32BE(Math.round(pixelsPerMeterX), 0);
    phys.writeUInt32BE(Math.round(pixelsPerMeterY), 4);
    phys[8] = 1; // meters
    chunks.push(pngChunk('pHYs', phys));
  }

  chunks.push(pngChunk('IDAT', zlib.deflateSync(raw)));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function measureBitmapText(FontLib, fontId, str, size) {
  let width = 0;
  let ascent = 0;
  let descent = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const glyph = FontLib.getglyph(fontId, code >= 32 && code <= 126 ? code : 63, size, size);
    ascent = Math.max(ascent, glyph.top);
    descent = Math.max(descent, glyph.height - glyph.top);
    width += i === str.length - 1 ? glyph.left + glyph.width : glyph.advance;
  }
  return { width, ascent, descent };
}

function wrapBitmapText(FontLib, fontId, text, size, maxWidth) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['Item'];

  const lines = [];
  let current = '';

  const pushLongWord = (word) => {
    let chunk = '';
    for (const ch of word) {
      if (!chunk || measureBitmapText(FontLib, fontId, chunk + ch, size).width <= maxWidth) {
        chunk += ch;
      } else {
        lines.push(chunk);
        chunk = ch;
      }
    }
    return chunk;
  };

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measureBitmapText(FontLib, fontId, candidate, size).width <= maxWidth) {
      current = candidate;
    } else if (!current) {
      current = pushLongWord(word);
    } else {
      lines.push(current);
      if (measureBitmapText(FontLib, fontId, word, size).width <= maxWidth) {
        current = word;
      } else {
        current = pushLongWord(word);
      }
    }
  }

  if (current) lines.push(current);
  return lines;
}

function drawBitmapTextCentered(rgba, cw, ch, baselineY, str, FontLib, fontId, size, rgb = [15, 23, 42]) {
  const [r, g, b] = rgb;
  const { width } = measureBitmapText(FontLib, fontId, str, size);
  let gx = Math.max(8, Math.floor((cw - width) / 2));

  for (let k = 0; k < str.length; k++) {
    const code = str.charCodeAt(k);
    const glyph = FontLib.getglyph(fontId, code >= 32 && code <= 126 ? code : 63, size, size);
    for (let i = 0; i < glyph.width; i++) {
      for (let j = 0; j < glyph.height; j++) {
        const alphaByte = glyph.bytes[glyph.offset + j * glyph.width + i];
        if (!alphaByte) continue;
        const px = gx + glyph.left + i;
        const py = baselineY - glyph.top + j;
        if (px < 0 || px >= cw || py < 0 || py >= ch) continue;
        const idx = (py * cw + px) * 4;
        const alpha = alphaByte / 255;
        rgba[idx] = Math.round(rgba[idx] * (1 - alpha) + r * alpha);
        rgba[idx + 1] = Math.round(rgba[idx + 1] * (1 - alpha) + g * alpha);
        rgba[idx + 2] = Math.round(rgba[idx + 2] * (1 - alpha) + b * alpha);
        rgba[idx + 3] = 255;
      }
    }
    gx += glyph.advance;
  }
}

function fitTitleLines(FontLib, fontId, itemName, maxTextWidth, baseFontSize, minFontSize) {
  let fontSize = baseFontSize;
  let lines = wrapBitmapText(FontLib, fontId, itemName, fontSize, maxTextWidth);

  while (lines.length > 2 && fontSize > minFontSize) {
    fontSize -= 2;
    lines = wrapBitmapText(FontLib, fontId, itemName, fontSize, maxTextWidth);
  }

  return { lines, fontSize };
}

function composeThermalPngLabel({
  bwip,
  symbolPngBuffer,
  itemName,
  priceText,
  footerText = null,
  widthMm,
  heightMm,
  scale,
}) {
  if (!bwip?.FontLib || !isPngBuffer(symbolPngBuffer)) {
    return symbolPngBuffer;
  }

  const symbolImg = decodePngRgba(symbolPngBuffer);
  const FontLib = bwip.FontLib;
  const fontId = FontLib.lookup('OCR-B');

  // Quiet zone >= 12X left/right on linear barcodes, minimum 24px
  const quietX = Math.max(24, scale * 12);
  const marginTop = Math.max(16, scale * 6);
  const marginBottom = Math.max(16, scale * 6);
  const pxPerMm = scale >= 4 ? 10.5 : scale === 3 ? 9.2 : 8.5;
  const targetCanvasWidth = Math.round(widthMm * pxPerMm);
  const cw = Math.max(symbolImg.width + quietX * 2, targetCanvasWidth);
  const maxTextWidth = cw - 36;

  const baseNameFont = scale >= 4 ? 25 : scale === 3 ? 21 : 17;
  const minNameFont = scale === 2 ? 12 : 14;
  const { lines: nameLines, fontSize: nameFontSize } = fitTitleLines(
    FontLib,
    fontId,
    itemName,
    maxTextWidth,
    baseNameFont,
    minNameFont
  );

  const priceFontSize = Math.max(minNameFont, Math.round(nameFontSize * 0.85));
  const footerFontSize = footerText ? Math.max(12, Math.round(scale * 5.2)) : 0;

  const nameLineHeight = Math.round(nameFontSize * 1.28);
  const priceLineHeight = Math.round(priceFontSize * 1.25);
  const nameToPriceGap = Math.max(5, Math.round(scale * 2));
  const priceToBarGap = Math.max(12, Math.round(scale * 4.5));
  const barToFooterGap = footerText ? Math.max(8, Math.round(scale * 3)) : 0;
  const footerHeight = footerText ? Math.round(footerFontSize * 1.25) : 0;

  const contentHeight =
    marginTop +
    nameLines.length * nameLineHeight +
    nameToPriceGap +
    priceLineHeight +
    priceToBarGap +
    symbolImg.height +
    barToFooterGap +
    footerHeight +
    marginBottom;

  const ch = Math.max(contentHeight, Math.round(heightMm * (pxPerMm * 0.9)));
  const extraY = Math.floor((ch - contentHeight) / 2);

  const canvas = Buffer.alloc(cw * ch * 4, 255);
  let cursorY = marginTop + extraY;

  for (const line of nameLines) {
    const metrics = measureBitmapText(FontLib, fontId, line, nameFontSize);
    drawBitmapTextCentered(
      canvas,
      cw,
      ch,
      cursorY + metrics.ascent + 2,
      line,
      FontLib,
      fontId,
      nameFontSize,
      [15, 23, 42]
    );
    cursorY += nameLineHeight;
  }

  cursorY += nameToPriceGap;
  const priceMetrics = measureBitmapText(FontLib, fontId, priceText, priceFontSize);
  drawBitmapTextCentered(
    canvas,
    cw,
    ch,
    cursorY + priceMetrics.ascent + 2,
    priceText,
    FontLib,
    fontId,
    priceFontSize,
    [15, 23, 42]
  );
  cursorY += priceLineHeight + priceToBarGap;

  const symbolX = Math.floor((cw - symbolImg.width) / 2);
  for (let y = 0; y < symbolImg.height; y++) {
    const srcStart = y * symbolImg.width * 4;
    const dstStart = ((cursorY + y) * cw + symbolX) * 4;
    symbolImg.rgba.copy(canvas, dstStart, srcStart, srcStart + symbolImg.width * 4);
  }
  cursorY += symbolImg.height;

  if (footerText) {
    cursorY += barToFooterGap;
    const footerMetrics = measureBitmapText(FontLib, fontId, footerText, footerFontSize);
    drawBitmapTextCentered(
      canvas,
      cw,
      ch,
      cursorY + footerMetrics.ascent + 2,
      footerText,
      FontLib,
      fontId,
      footerFontSize,
      [15, 23, 42]
    );
  }

  return encodePngRgba(cw, ch, canvas, {
    pixelsPerMeterX: (cw / widthMm) * 1000,
    pixelsPerMeterY: (ch / heightMm) * 1000,
  });
}

function estimateZplWrappedLines(text, maxDotsWidth, charDotsWidth) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  const maxCharsPerLine = Math.max(8, Math.floor(maxDotsWidth / Math.max(6, charDotsWidth)));
  let lines = 1;
  let lineLen = 0;
  for (const word of words) {
    if (lineLen === 0) {
      if (word.length > maxCharsPerLine) {
        lines += Math.ceil(word.length / maxCharsPerLine) - 1;
        lineLen = word.length % maxCharsPerLine || maxCharsPerLine;
      } else {
        lineLen = word.length;
      }
    } else if (lineLen + 1 + word.length <= maxCharsPerLine) {
      lineLen += 1 + word.length;
    } else {
      lines += 1;
      lineLen = word.length;
    }
  }
  return lines;
}

export async function generateBarcodeLabelBuffer({
  item,
  type = 'png',
  size = '50x30',
  bwip = bwipjs,
}) {
  if (!item) {
    throw new AppError('Item not found', 404);
  }

  const normalizedType = String(type || 'png').trim().toLowerCase();
  if (!['png', 'qr', 'zpl'].includes(normalizedType)) {
    throw new AppError('Invalid label type. Supported types: png, qr, zpl', 400);
  }

  const { widthMm, heightMm } = parseLabelSize(size);
  const code = String(item.barcode || '').trim();
  if (!code) {
    throw new AppError('Item does not have a barcode to print', 400);
  }

  const itemName = sanitizeLabelText(item.name || 'Item', 140) || 'Item';
  const priceText = formatPriceText(item.sellingPricePaise);
  const fileBase = buildSafeFilenameBase(code);
  const useEan13 = isValidEan13(code);

  if (normalizedType === 'zpl') {
    const dotsPerMm = 8; // Standard 203 dpi Zebra printer
    const pw = Math.round(widthMm * dotsPerMm);
    const ll = Math.round(heightMm * dotsPerMm);
    const safeName = sanitizeZplField(itemName, 140);
    const safePrice = sanitizeZplField(priceText, 40);
    const safeCode = sanitizeZplField(code, 64);

    const padX = 24;
    const innerW = Math.max(120, pw - padX * 2);

    let nameFontSize = widthMm >= 60 ? 28 : 24;
    let maxNameLines = 2;
    if (safeName.length > 52) {
      nameFontSize = 18;
      maxNameLines = 3;
    } else if (safeName.length > 26) {
      nameFontSize = 20;
      maxNameLines = 2;
    }

    const usedLines = Math.min(
      maxNameLines,
      estimateZplWrappedLines(safeName, innerW, nameFontSize * 0.56)
    );
    const nameBlockY = 14;
    const priceFontSize = 20;
    const priceY = nameBlockY + usedLines * (nameFontSize + 4) + 4;
    const barY = priceY + priceFontSize + 8;
    const availableBarHeight = ll - barY - 34;
    const barHeight = Math.max(40, Math.min(widthMm >= 60 ? 100 : 80, availableBarHeight));

    // Centered X offset while reserving >= 32 dots (~4mm) horizontal quiet zone
    const approxEanWidthDots = 226;
    const barX = useEan13
      ? Math.max(32, Math.round((pw - approxEanWidthDots) / 2))
      : Math.max(32, Math.round(pw * 0.1));

    const barcodeCommand = useEan13
      ? `^FO${barX},${barY}^BY2,2,${barHeight}^BEN,${barHeight},Y,N^FD${safeCode}^FS`
      : `^FO${barX},${barY}^BY2,2,${barHeight}^BCN,${barHeight},Y,N,N^FD${safeCode}^FS`;

    const zpl = [
      '^XA',
      `^PW${pw}`,
      `^LL${ll}`,
      '^CI28',
      `^FO${padX},${nameBlockY}^A0N,${nameFontSize},${nameFontSize}^FB${innerW},${maxNameLines},2,C,0^FD${safeName}^FS`,
      `^FO${padX},${priceY}^A0N,${priceFontSize},${priceFontSize}^FB${innerW},1,0,C,0^FD${safePrice}^FS`,
      barcodeCommand,
      '^XZ',
    ].join('\n');

    return {
      buffer: Buffer.from(zpl, 'utf8'),
      contentType: 'text/plain; charset=utf-8',
      filename: `${fileBase}-label-${widthMm}x${heightMm}.zpl`,
      code,
      type: normalizedType,
      symbology: useEan13 ? 'ean13' : 'code128',
    };
  }

  const scale = widthMm >= 60 ? 4 : widthMm >= 48 ? 3 : 2;

  if (normalizedType === 'qr') {
    const qrScale = widthMm >= 60 ? 4 : 3;
    const symbolBuf = await bwip.toBuffer({
      bcid: 'qrcode',
      text: code,
      scale: qrScale,
      eclevel: 'M',
      backgroundcolor: 'ffffff',
      paddingwidth: 0,
      paddingheight: 0,
    });

    const buffer = composeThermalPngLabel({
      bwip,
      symbolPngBuffer: symbolBuf,
      itemName,
      priceText,
      footerText: code,
      widthMm,
      heightMm,
      scale,
    });

    return {
      buffer,
      contentType: 'image/png',
      filename: `${fileBase}-qr-${widthMm}x${heightMm}.png`,
      code,
      type: normalizedType,
      symbology: 'qrcode',
    };
  }

  // PNG linear barcode: valid 13-digit EAN-13 uses 'ean13' with default 13-digit layout; non-13-digit uses 'code128'
  const heightMmBar = Math.max(10, Math.min(20, Math.round(heightMm * 0.48)));
  const symbolBuf = await bwip.toBuffer({
    bcid: useEan13 ? 'ean13' : 'code128',
    text: code,
    scale,
    height: heightMmBar,
    includetext: true,
    ...(useEan13 ? {} : { textxalign: 'center', textyoffset: -4 }),
    backgroundcolor: 'ffffff',
    paddingwidth: 0,
    paddingheight: 0,
  });

  const buffer = composeThermalPngLabel({
    bwip,
    symbolPngBuffer: symbolBuf,
    itemName,
    priceText,
    widthMm,
    heightMm,
    scale,
  });

  return {
    buffer,
    contentType: 'image/png',
    filename: `${fileBase}-label-${widthMm}x${heightMm}.png`,
    code,
    type: normalizedType,
    symbology: useEan13 ? 'ean13' : 'code128',
  };
}
