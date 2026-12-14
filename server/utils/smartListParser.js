import { AppError } from './AppError.js';
import billingConfig from '../config/billingConfig.js';

export const BILLING_UNIT_TOKENS = {
  pc: 'UNIT',
  pcs: 'UNIT',
  piece: 'UNIT',
  pieces: 'UNIT',
  no: 'UNIT',
  nos: 'UNIT',
  unit: 'UNIT',
  units: 'UNIT',
  qty: 'UNIT',
  mtr: 'UNIT',
  mtrs: 'UNIT',
  meter: 'UNIT',
  meters: 'UNIT',
  metre: 'UNIT',
  metres: 'UNIT',
  roll: 'UNIT',
  rolls: 'UNIT',
  set: 'UNIT',
  sets: 'UNIT',
  pair: 'UNIT',
  pairs: 'UNIT',
  box: 'PACK',
  boxes: 'PACK',
  pack: 'PACK',
  packs: 'PACK',
  pkt: 'PACK',
  pkts: 'PACK',
  bag: 'PACK',
  bags: 'PACK',
  carton: 'PACK',
  cartons: 'PACK',
  ctn: 'PACK',
  ctns: 'PACK',
  bundle: 'PACK',
  bundles: 'PACK',
};

const UNIT_WORDS_PATTERN = Object.keys(BILLING_UNIT_TOKENS).join('|');
const SPEC_PREFIX_BEFORE_NUMBER_RE = /(?:^|\s)(?:sdr|sch|schedule|class|type|grade|layer|model|ver|v|part|series|code|no\.?|#)$/i;
const LEADING_SPEC_UNIT_LOOKAHEAD = '(?!mm\\b|cm\\b|inch(?:es)?\\b|in\\b|ft\\b|ltrs?\\b|ml\\b|l\\b|kgs?\\b|gms?\\b|g\\b|deg(?:rees?)?\\b|%|layer\\b|sdr\\b)';

const LEADING_LIST_MARKER_RE = /^(?:\d{1,2}[.)]\s+|[-*•–—]+\s+)/;

// Pre-compiled extraction patterns ordered from most explicit to fallback
const TRAILING_OP_RE = new RegExp(
  `^(.+?)\\s+(?:[xX*×:=]|[-–—])\\s*(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})?\\s*$`,
  'i'
);
const TRAILING_SYMBOL_TIGHT_RE = new RegExp(
  `^(.+?)\\s*[*×:=]\\s*(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})?\\s*$`,
  'i'
);
const TRAILING_DIGIT_X_RE = new RegExp(
  `^(.+\\d)[xX](\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})?\\s*$`,
  'i'
);
const TRAILING_SPACE_NAME_DASH_RE = new RegExp(
  `^(.+\\s+\\S+?)[-–—](\\d{1,4}(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})?\\s*$`,
  'i'
);

const LEADING_OP_RE = new RegExp(
  `^(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})?\\s*(?:[xX*×:=]|\\s+[-–—])\\s*(.+)$`,
  'i'
);
const LEADING_NUM_UNIT_RE = new RegExp(
  `^(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})\\s+(.+)$`,
  'i'
);
const LEADING_BARE_QTY_RE = new RegExp(
  `^(\\d{1,4}(?:\\.\\d+)?)\\s+${LEADING_SPEC_UNIT_LOOKAHEAD}(.+)$`,
  'i'
);

const TRAILING_NUM_UNIT_RE = new RegExp(
  `^(.+?)\\s+(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS_PATTERN})\\s*$`,
  'i'
);
const TRAILING_BARE_QTY_RE = /^(.+?)\s+(\d{1,4}(?:\.\d+)?)$/;

/**
 * Classifies a unit token into 'UNIT' or 'PACK'.
 */
export function resolveUnitType(rawUnit) {
  if (!rawUnit) return 'UNIT';
  const key = String(rawUnit).trim().toLowerCase();
  return BILLING_UNIT_TOKENS[key] || 'UNIT';
}

function normalizePositiveQty(rawQty) {
  const num = Number(rawQty);
  const maxQty = billingConfig.MAX_QUANTITY || 999999.999;
  if (!Number.isFinite(num) || num <= 0 || num > maxQty) {
    return 1;
  }
  return Math.round(num * 1000) / 1000;
}

function cleanExtractedName(name) {
  return String(name || '')
    .replace(/^[-–—*•xX×:=\s]+|[-–—*•×:=\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts { name, qty, unitType, rawUnit, inputText } from a single raw line.
 * Defaults qty to 1 when no valid quantity is present.
 */
export function parseSmartLine(rawLine) {
  const original = String(rawLine ?? '').trim();
  if (!original) return null;

  let line = original.replace(/\s+/g, ' ').trim();
  // Strip optional list prefixes like "1. Water Tank" or "- Water Tank" without touching quantities
  line = line.replace(LEADING_LIST_MARKER_RE, '').trim();
  if (!line || !/[a-zA-Z0-9\u0900-\u097F]/.test(line)) {
    return null;
  }

  const buildResult = (candidateName, rawQty, rawUnit = null) => {
    const cleaned = cleanExtractedName(candidateName);
    if (!cleaned) {
      return {
        name: line,
        qty: 1,
        unitType: 'UNIT',
        rawUnit: null,
        inputText: original,
      };
    }
    const cleanUnit = rawUnit ? String(rawUnit).trim().toLowerCase() : null;
    return {
      name: cleaned,
      qty: normalizePositiveQty(rawQty),
      unitType: resolveUnitType(cleanUnit),
      rawUnit: cleanUnit,
      inputText: original,
    };
  };

  // 1. Explicit trailing operators: "pipe x 2", "water tank -2", "elbo * 3pc", "water tank-2", "96000001X2"
  let match =
    line.match(TRAILING_OP_RE) ||
    line.match(TRAILING_SYMBOL_TIGHT_RE) ||
    line.match(TRAILING_DIGIT_X_RE);
  if (match) {
    return buildResult(match[1], match[2], match[3]);
  }

  match = line.match(TRAILING_SPACE_NAME_DASH_RE);
  if (match && !SPEC_PREFIX_BEFORE_NUMBER_RE.test(match[1].trim())) {
    return buildResult(match[1], match[2], match[3]);
  }

  // 2. Leading explicit operators / qty+unit: "2 x pipe", "2x pipe", "3pc elbo", "2 box pipe"
  match = line.match(LEADING_OP_RE) || line.match(LEADING_NUM_UNIT_RE);
  if (match) {
    return buildResult(match[3], match[1], match[2]);
  }

  // 3. Trailing number + billing unit: "elbo 3pc", "cpvc elbow 1/2 inch 5 pcs", "pipe 2 box"
  match = line.match(TRAILING_NUM_UNIT_RE);
  if (match) {
    return buildResult(match[1], match[2], match[3]);
  }

  // 4. Trailing standalone number (unless preceded by a spec keyword like "SDR 11")
  match = line.match(TRAILING_BARE_QTY_RE);
  if (match && !SPEC_PREFIX_BEFORE_NUMBER_RE.test(match[1].trim())) {
    return buildResult(match[1], match[2], null);
  }

  // 5. Leading small standalone number (unless followed by size/spec unit like "20 mm")
  match = line.match(LEADING_BARE_QTY_RE);
  if (match && Number(match[1]) > 0) {
    return buildResult(match[2], match[1], null);
  }

  // 6. Default: whole line is the item name, qty defaults to 1
  return {
    name: cleanExtractedName(line) || line,
    qty: 1,
    unitType: 'UNIT',
    rawUnit: null,
    inputText: original,
  };
}

/**
 * Parses multiline or comma/semicolon-separated messy item text into { name, qty, unitType, rawUnit, inputText } entries.
 */
export function parseSmartList(text) {
  if (!text || typeof text !== 'string') {
    return [];
  }

  const rawParts = text.split(/[\r\n,;]+/);
  const parts = rawParts.map((p) => p.trim()).filter(Boolean);

  if (parts.length > 100) {
    throw new AppError('Maximum 100 entries allowed per parse request', 400);
  }

  const results = [];
  for (const part of parts) {
    const parsed = parseSmartLine(part);
    if (parsed) {
      results.push(parsed);
    }
  }

  return results;
}

export default {
  parseSmartList,
  parseSmartLine,
  resolveUnitType,
  BILLING_UNIT_TOKENS,
};

