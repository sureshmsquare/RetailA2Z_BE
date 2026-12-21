/**
 * Shared GST Compliance, State Code, UQC, HSN, Supply-Type, and Period-Eligibility Rules.
 * Used across billing snapshots, invoice posting, and GSTR-1 / Tax Summary reporting.
 */

export const GST_SUPPLY_TYPES = ['taxable', 'nil_rated', 'exempt', 'non_gst'];
export const TURNOVER_TIERS = ['up_to_5cr', 'above_5cr'];

export const GST_STATE_CODES = {
  '01': '01-Jammu & Kashmir',
  '02': '02-Himachal Pradesh',
  '03': '03-Punjab',
  '04': '04-Chandigarh',
  '05': '05-Uttarakhand',
  '06': '06-Haryana',
  '07': '07-Delhi',
  '08': '08-Rajasthan',
  '09': '09-Uttar Pradesh',
  '10': '10-Bihar',
  '11': '11-Sikkim',
  '12': '12-Arunachal Pradesh',
  '13': '13-Nagaland',
  '14': '14-Manipur',
  '15': '15-Mizoram',
  '16': '16-Tripura',
  '17': '17-Meghalaya',
  '18': '18-Assam',
  '19': '19-West Bengal',
  '20': '20-Jharkhand',
  '21': '21-Odisha',
  '22': '22-Chhattisgarh',
  '23': '23-Madhya Pradesh',
  '24': '24-Gujarat',
  '26': '26-Dadra & Nagar Haveli and Daman & Diu',
  '27': '27-Maharashtra',
  '29': '29-Karnataka',
  '30': '30-Goa',
  '31': '31-Lakshadweep',
  '32': '32-Kerala',
  '33': '33-Tamil Nadu',
  '34': '34-Puducherry',
  '35': '35-Andaman & Nicobar Islands',
  '36': '36-Telangana',
  '37': '37-Andhra Pradesh',
  '38': '38-Ladakh',
  '96': '96-Foreign Country',
  '97': '97-Other Territory',
};

const STATE_NAME_ALIASES = {
  'jammu & kashmir': '01',
  'jammu and kashmir': '01',
  jk: '01',
  'himachal pradesh': '02',
  hp: '02',
  punjab: '03',
  pb: '03',
  chandigarh: '04',
  ch: '04',
  uttarakhand: '05',
  uttaranchal: '05',
  uk: '05',
  haryana: '06',
  hr: '06',
  delhi: '07',
  'new delhi': '07',
  'nct of delhi': '07',
  dl: '07',
  rajasthan: '08',
  rj: '08',
  'uttar pradesh': '09',
  up: '09',
  bihar: '10',
  br: '10',
  sikkim: '11',
  sk: '11',
  'arunachal pradesh': '12',
  ar: '12',
  nagaland: '13',
  nl: '13',
  manipur: '14',
  mn: '14',
  mizoram: '15',
  mz: '15',
  tripura: '16',
  tr: '16',
  meghalaya: '17',
  ml: '17',
  assam: '18',
  as: '18',
  'west bengal': '19',
  wb: '19',
  jharkhand: '20',
  jh: '20',
  odisha: '21',
  orissa: '21',
  od: '21',
  chhattisgarh: '22',
  chattisgarh: '22',
  cg: '22',
  'madhya pradesh': '23',
  mp: '23',
  gujarat: '24',
  gj: '24',
  'dadra & nagar haveli and daman & diu': '26',
  'dadra and nagar haveli and daman and diu': '26',
  'dadra & nagar haveli': '26',
  'dadra and nagar haveli': '26',
  'daman & diu': '26',
  'daman and diu': '26',
  maharashtra: '27',
  mh: '27',
  karnataka: '29',
  ka: '29',
  goa: '30',
  ga: '30',
  lakshadweep: '31',
  ld: '31',
  kerala: '32',
  kl: '32',
  'tamil nadu': '33',
  tamilnadu: '33',
  tn: '33',
  puducherry: '34',
  pondicherry: '34',
  py: '34',
  'andaman & nicobar islands': '35',
  'andaman and nicobar islands': '35',
  'andaman & nicobar': '35',
  'andaman and nicobar': '35',
  telangana: '36',
  ts: '36',
  tg: '36',
  'andhra pradesh': '37',
  ap: '37',
  ladakh: '38',
  la: '38',
  'foreign country': '96',
  'other territory': '97',
};

export const UQC_MAP = {
  PCS: 'PCS-PIECES',
  PC: 'PCS-PIECES',
  PIECE: 'PCS-PIECES',
  PIECES: 'PCS-PIECES',
  NOS: 'NOS-NUMBERS',
  NO: 'NOS-NUMBERS',
  NUMBER: 'NOS-NUMBERS',
  NUMBERS: 'NOS-NUMBERS',
  MTR: 'MTR-METERS',
  M: 'MTR-METERS',
  METER: 'MTR-METERS',
  METERS: 'MTR-METERS',
  KG: 'KGS-KILOGRAMS',
  KGS: 'KGS-KILOGRAMS',
  KILOGRAM: 'KGS-KILOGRAMS',
  KILOGRAMS: 'KGS-KILOGRAMS',
  GM: 'GMS-GRAMS',
  G: 'GMS-GRAMS',
  GMS: 'GMS-GRAMS',
  GRAMS: 'GMS-GRAMS',
  LTR: 'LTR-LITRES',
  L: 'LTR-LITRES',
  LT: 'LTR-LITRES',
  LITRE: 'LTR-LITRES',
  LITRES: 'LTR-LITRES',
  ML: 'MLT-MILLILITRE',
  MLT: 'MLT-MILLILITRE',
  BOX: 'BOX-BOX',
  SET: 'SET-SETS',
  SETS: 'SET-SETS',
  PAIR: 'PRS-PAIRS',
  PRS: 'PRS-PAIRS',
  PKT: 'PAC-PACKS',
  PACK: 'PAC-PACKS',
  PAC: 'PAC-PACKS',
  PACKS: 'PAC-PACKS',
  ROLL: 'ROL-ROLLS',
  ROL: 'ROL-ROLLS',
  BAG: 'BAG-BAGS',
  BAGS: 'BAG-BAGS',
  SQF: 'SQF-SQUARE FEET',
  SQM: 'SQM-SQUARE METERS',
  FT: 'FOT-FEET',
  FOT: 'FOT-FEET',
  DOZ: 'DOZ-DOZENS',
  BTL: 'BTL-BOTTLES',
  CAN: 'CAN-CANS',
  CTN: 'CTN-CARTONS',
  DRM: 'DRM-DRUMS',
  BDL: 'BDL-BUNDLES',
  TON: 'TON-TONNES',
  MT: 'MTS-METRIC TON',
  MTS: 'MTS-METRIC TON',
  QTL: 'QTL-QUINTAL',
  TUB: 'TUB-TUBES',
  UNT: 'UNT-UNITS',
  UNIT: 'UNT-UNITS',
  YDS: 'YDS-YARDS',
  OTH: 'OTH-OTHERS',
  OTHER: 'OTH-OTHERS',
  OTHERS: 'OTH-OTHERS',
};

export const VALID_GST_UQC_VALUES = new Set([
  'BAG-BAGS',
  'BAL-BALE',
  'BDL-BUNDLES',
  'BKL-BUCKLES',
  'BOU-BILLIONS OF UNITS',
  'BOX-BOX',
  'BTL-BOTTLES',
  'BUN-BUNCHES',
  'CAN-CANS',
  'CBM-CUBIC METER',
  'CCM-CUBIC CENTIMETER',
  'CMS-CENTIMETER',
  'CTN-CARTONS',
  'DOZ-DOZENS',
  'DRM-DRUMS',
  'FOT-FEET',
  'GGR-GREAT GROSS',
  'GMS-GRAMS',
  'GRS-GROSS',
  'GYD-GROSS YARDS',
  'KGS-KILOGRAMS',
  'KLR-KILOLITRE',
  'KME-KILOMETRE',
  'LTR-LITRES',
  'MLT-MILLILITRE',
  'MTR-METERS',
  'MTS-METRIC TON',
  'NOS-NUMBERS',
  'OTH-OTHERS',
  'PAC-PACKS',
  'PCS-PIECES',
  'PRS-PAIRS',
  'QTL-QUINTAL',
  'ROL-ROLLS',
  'SET-SETS',
  'SQF-SQUARE FEET',
  'SQM-SQUARE METERS',
  'SQY-SQUARE YARDS',
  'TBS-TABLETS',
  'TGM-TEN GROSS',
  'THD-THOUSANDS',
  'TON-TONNES',
  'TUB-TUBES',
  'UGS-US GALLONS',
  'UNT-UNITS',
  'YDS-YARDS',
]);

const GSTIN_STRUCTURE_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

/**
 * Validates a non-empty Indian GSTIN structurally AND checks its 2-digit state prefix
 * against official GST state/UT codes (01..38, 96, 97).
 */
export function isValidNonEmptyGstin(rawGstin) {
  const clean = String(rawGstin || '').trim().toUpperCase();
  if (!clean) return false;
  if (!GSTIN_STRUCTURE_RE.test(clean)) return false;
  return Boolean(GST_STATE_CODES[clean.slice(0, 2)]);
}

/**
 * Resolves a 2-digit GST state code from either a GSTIN, '27', '27-Maharashtra', or state name.
 */
export function resolveGstStateCode(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';

  const prefixMatch = /^(\d{2})(?:\b|-)/.exec(raw);
  if (prefixMatch && GST_STATE_CODES[prefixMatch[1]]) {
    return prefixMatch[1];
  }

  const normalizedName = raw
    .toLowerCase()
    .replace(/^\d{2}\s*-\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (STATE_NAME_ALIASES[normalizedName]) {
    return STATE_NAME_ALIASES[normalizedName];
  }

  return '';
}

/**
 * Formats a 2-digit state code into GST Portal POS format (e.g. '27-Maharashtra').
 */
export function formatPlaceOfSupply(stateCode) {
  const code = String(stateCode || '').trim();
  if (!code) return '';
  return GST_STATE_CODES[code] || '';
}

/**
 * Resolves raw unit label or canonical UQC string into a valid GST UQC code.
 * Returns '' when missing or unmapped (never coerces missing/unknown units silently).
 */
export function resolveGstUqc(rawUnit) {
  const clean = String(rawUnit || '').trim().toUpperCase();
  if (!clean) return '';
  if (VALID_GST_UQC_VALUES.has(clean)) return clean;
  if (UQC_MAP[clean]) return UQC_MAP[clean];
  return '';
}

/**
 * Period-specific B2CL (inter-state unregistered large invoice) threshold in integer paise.
 * Notification No. 12/2024-CT (effective 01 Aug 2024) lowered threshold from ₹2,50,000 to ₹1,00,000.
 */
export function getB2clThresholdPaise(monthStr) {
  const clean = String(monthStr || '').trim();
  if (/^\d{4}-\d{2}$/.test(clean) && clean < '2024-08') {
    return 25000000; // ₹2,50,000.00 prior to Aug 2024
  }
  return 10000000; // ₹1,00,000.00 from Aug 2024 onwards
}

/**
 * Period-specific Table 12 HSN rule:
 * Phase-3 bifurcation into separate B2B & B2C HSN summaries became mandatory from May 2025 onward.
 */
export function requiresSplitTable12Hsn(monthStr) {
  const clean = String(monthStr || '').trim();
  if (/^\d{4}-\d{2}$/.test(clean) && clean < '2025-05') {
    return false;
  }
  return true;
}

/**
 * Validates HSN/SAC code format strictly as a string (preserving leading zeroes).
 * Valid GST codes are 4, 6, or 8 ASCII digits (or 6-digit SAC starting with 99).
 */
export function validateHsnCodeString(rawHsn) {
  const hsn = String(rawHsn ?? '').trim();
  if (!hsn) {
    return { validFormat: false, reason: 'missing', hsn: '' };
  }
  if (!/^\d+$/.test(hsn)) {
    return { validFormat: false, reason: 'non_numeric', hsn };
  }
  if (hsn.length < 4 || hsn.length > 8 || ![4, 6, 8].includes(hsn.length)) {
    return { validFormat: false, reason: 'invalid_length', hsn };
  }
  return { validFormat: true, reason: null, hsn, digits: hsn.length };
}

/**
 * Evaluates HSN digit compliance against confirmed preceding-year turnover tier.
 * - 'up_to_5cr': min 4 digits for B2B; B2C legally optional per Notif. 78/2020 (4 digits if declared / Phase-3 portal dropdown)
 * - 'above_5cr': min 6 digits for both B2B & B2C
 * - null / unconfirmed: flags missing turnover evidence
 */
export function checkHsnTurnoverCompliance({ hsn, turnoverTier, supplyCategory }) {
  const formatCheck = validateHsnCodeString(hsn);
  if (!formatCheck.validFormat) {
    return {
      compliant: false,
      blocking: true,
      code:
        formatCheck.reason === 'missing'
          ? 'MISSING_HSN'
          : formatCheck.reason === 'non_numeric'
            ? 'INVALID_HSN_FORMAT'
            : 'INVALID_HSN_LENGTH',
      hsn: formatCheck.hsn,
      missingTurnoverEvidence: false,
    };
  }

  if (turnoverTier === 'above_5cr') {
    if (formatCheck.digits < 6) {
      return {
        compliant: false,
        blocking: true,
        code: 'INSUFFICIENT_HSN_DIGITS_FOR_TURNOVER',
        hsn: formatCheck.hsn,
        requiredDigits: 6,
        actualDigits: formatCheck.digits,
        missingTurnoverEvidence: false,
      };
    }
    return {
      compliant: true,
      blocking: false,
      code: null,
      hsn: formatCheck.hsn,
      missingTurnoverEvidence: false,
    };
  }

  if (turnoverTier === 'up_to_5cr') {
    return {
      compliant: true,
      blocking: false,
      code: null,
      hsn: formatCheck.hsn,
      b2cOptionalNote: supplyCategory === 'B2C',
      missingTurnoverEvidence: false,
    };
  }

  // Unconfirmed preceding-year turnover: 6/8-digit codes satisfy every tier,
  // whereas 4-digit codes require confirmed AATO <= ₹5 Cr.
  if (formatCheck.digits < 6) {
    return {
      compliant: false,
      blocking: false,
      code: 'UNCONFIRMED_TURNOVER_FOR_4_DIGIT_HSN',
      hsn: formatCheck.hsn,
      actualDigits: formatCheck.digits,
      missingTurnoverEvidence: true,
    };
  }

  return {
    compliant: true,
    blocking: false,
    code: null,
    hsn: formatCheck.hsn,
    missingTurnoverEvidence: true,
  };
}

