import { parse as parseCsv } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import path from 'path';
import ImportBatch from '../models/ImportBatch.js';
import Item, { buildItemSpecKey } from '../models/Item.js';
import Category, { normalizeCategoryName } from '../models/Category.js';
import Brand, { normalizeBrandName } from '../models/Brand.js';
import PriceHistory from '../models/PriceHistory.js';
import StockMovement from '../models/StockMovement.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toPaise, toRupees } from '../utils/money.js';
import { createWorkbook, addStyledSheet, finalizeWorkbookBuffer } from '../utils/excelExport.js';
import auditService from './auditService.js';
import stockService from './stockService.js';

const ALLOWED_TAX_RATES = new Set([0, 5, 12, 18, 28]);
const ALLOWED_IMPORT_STATUSES = new Set(['draft', 'active', 'inactive']);

export function parseCleanNumber(raw, { stripPercent = false } = {}) {
  if (typeof raw === 'number') {
    return raw;
  }
  let cleaned = String(raw ?? '')
    .trim()
    .replace(/[,₹]/g, '')
    .replace(/\bRs\.?\s*/gi, '')
    .trim();
  if (stripPercent) {
    cleaned = cleaned.replace(/%$/, '').trim();
  }
  if (!cleaned) return NaN;
  return Number(cleaned);
}

function extractExcelCellValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    if (Array.isArray(val.richText)) {
      return val.richText.map((part) => part.text || '').join('');
    }
    if (val.result !== undefined && val.result !== null) {
      return val.result;
    }
    if (val.text !== undefined && val.text !== null) {
      return val.text;
    }
  }
  return val;
}

function stripHeaderSuffix(rawKey) {
  return String(rawKey ?? '')
    .trim()
    .replace(/\s*\((?:mandatory|recommended|optional)\)\s*$/i, '')
    .trim();
}

/**
 * Normalizes an object's keys to canonical import fields,
 * stripping "(Mandatory)" / "(Recommended)" suffixes while supporting legacy headers.
 */
function normalizeRowKeys(rawRow) {
  const normalized = {};
  for (const [key, value] of Object.entries(rawRow)) {
    const cleanKey = stripHeaderSuffix(key)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    if (['productcode', 'itemcode', 'code', 'sku', 'partnumber'].includes(cleanKey)) {
      normalized.productCode = value;
    } else if (['name', 'itemname', 'description', 'productname', 'item'].includes(cleanKey)) {
      normalized.name = value;
    } else if (['brand', 'make', 'manufacturer'].includes(cleanKey)) {
      normalized.brand = value;
    } else if (['category', 'group', 'subgroup', 'cat'].includes(cleanKey)) {
      normalized.category = value;
    } else if (['classseries', 'class', 'series'].includes(cleanKey)) {
      normalized.classSeries = value;
    } else if (['size', 'dimensions', 'dia'].includes(cleanKey)) {
      normalized.size = value;
    } else if (['length', 'len'].includes(cleanKey)) {
      normalized.length = value;
    } else if (['variant', 'color', 'type'].includes(cleanKey)) {
      normalized.variant = value;
    } else if (['sellingunit', 'unit', 'uom'].includes(cleanKey)) {
      normalized.sellingUnit = value;
    } else if (['unitsperpack', 'packqty', 'packquantity', 'packsize'].includes(cleanKey)) {
      normalized.unitsPerPack = value;
    } else if (['mrp', 'mrpprice', 'retailprice', 'listprice'].includes(cleanKey)) {
      normalized.mrp = value;
    } else if (['sellingprice', 'sellprice', 'saleprice'].includes(cleanKey)) {
      normalized.sellingPrice = value;
    } else if (['purchaseprice', 'costprice', 'buyprice', 'cost'].includes(cleanKey)) {
      normalized.purchasePrice = value;
    } else if (['hsncode', 'hsn', 'hsnsac', 'saccode'].includes(cleanKey)) {
      normalized.hsnCode = value;
    } else if (['taxratepercent', 'taxrate', 'tax', 'gst', 'gstrate'].includes(cleanKey)) {
      normalized.taxRatePercent = value;
    } else if (
      ['openingstock', 'openingqty', 'openingquantity', 'initialstock'].includes(cleanKey)
    ) {
      normalized.openingStock = value;
    } else if (['status', 'itemstatus'].includes(cleanKey)) {
      normalized.status = value;
    } else if (['barcode', 'ean', 'ean13', 'upc'].includes(cleanKey)) {
      normalized.barcode = value;
    } else if (cleanKey) {
      normalized[cleanKey] = value;
    }
  }

  const trimText = (v) => (v !== undefined && v !== null ? String(v).trim() : '');

  normalized.productCode = trimText(normalized.productCode);
  normalized.name = trimText(normalized.name);
  normalized.brand = trimText(normalized.brand);
  normalized.category = trimText(normalized.category);
  normalized.classSeries = trimText(normalized.classSeries);
  normalized.size = trimText(normalized.size);
  normalized.length = trimText(normalized.length);
  normalized.variant = trimText(normalized.variant);

  const rawUnit = trimText(normalized.sellingUnit);
  normalized.rawSellingUnit = rawUnit;
  normalized.sellingUnit = rawUnit ? rawUnit.toUpperCase() : 'PCS';

  const rawUnitsPerPack = trimText(normalized.unitsPerPack);
  normalized.unitsPerPack = rawUnitsPerPack !== '' ? parseCleanNumber(normalized.unitsPerPack) : 1;

  normalized.hsnCode = trimText(normalized.hsnCode);
  normalized.barcode = trimText(normalized.barcode);

  const rawStatus = trimText(normalized.status).toLowerCase();
  normalized.statusSpecified = rawStatus !== '';
  normalized.status = rawStatus || 'draft';

  return normalized;
}

/**
 * Extracts raw row objects from CSV or XLSX buffer.
 */
export async function parseFileBuffer(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  const rows = [];

  if (ext === '.csv') {
    const records = parseCsv(file.buffer, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
      bom: true,
    });
    for (const record of records) {
      rows.push(record);
    }
  } else if (ext === '.xls') {
    throw new AppError(
      'Legacy .xls format is not supported. Please save the file as .xlsx or .csv and upload again.',
      400
    );
  } else if (ext === '.xlsx') {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.buffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      throw new AppError('Excel file contains no worksheets.', 400);
    }

    let headers = [];
    worksheet.eachRow((row, rowNumber) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : []; // ExcelJS values are 1-indexed
      if (rowNumber === 1) {
        headers = values.map((v) => String(extractExcelCellValue(v)).trim());
      } else {
        const rowObj = {};
        headers.forEach((header, index) => {
          if (header) {
            const val = extractExcelCellValue(values[index]);
            rowObj[header] = val !== null && val !== undefined ? val : '';
          }
        });
        // Check if row has any non-empty value
        const hasValues = Object.values(rowObj).some((v) => String(v).trim() !== '');
        if (hasValues) {
          rows.push(rowObj);
        }
      }
    });
  } else {
    throw new AppError('Unsupported file format. Please upload CSV (.csv) or Excel (.xlsx) file.', 400);
  }

  return rows;
}

export const importService = {
  /**
   * Generates a downloadable Excel (.xlsx) sample template for Item Master import,
   * including the store's active Categories & Brands in a reference sheet.
   */
  async generateImportTemplate({ storeId, session = null }) {
    const [activeCategories, activeBrands] = await Promise.all([
      Category.find(scopeToStore({ isActive: true }, storeId))
        .select('name')
        .sort({ name: 1 })
        .lean()
        .session(session || null),
      Brand.find(scopeToStore({ isActive: true }, storeId))
        .select('name')
        .sort({ name: 1 })
        .lean()
        .session(session || null),
    ]);

    const workbook = createWorkbook();

    addStyledSheet(workbook, {
      name: 'Items',
      headerBgColor: 'FF008B7B',
      headerBorderColor: 'FF006E62',
      columns: [
        { header: 'Product Code', key: 'productCode', width: 18, style: { numFmt: '@' } },
        { header: 'Item Name (Mandatory)', key: 'name', width: 34 },
        { header: 'Brand (Mandatory)', key: 'brand', width: 22 },
        { header: 'Category (Mandatory)', key: 'category', width: 24 },
        { header: 'Class / Series', key: 'classSeries', width: 16 },
        { header: 'Size', key: 'size', width: 12 },
        { header: 'Length', key: 'length', width: 12 },
        { header: 'Variant', key: 'variant', width: 14 },
        { header: 'Selling Unit (Mandatory)', key: 'sellingUnit', width: 24 },
        { header: 'Units per Pack (Mandatory)', key: 'unitsPerPack', width: 26 },
        { header: 'MRP (Mandatory)', key: 'mrp', width: 16 },
        { header: 'Selling Price (Mandatory)', key: 'sellingPrice', width: 24 },
        { header: 'Purchase Price (Recommended)', key: 'purchasePrice', width: 28 },
        { header: 'HSN Code (Mandatory)', key: 'hsnCode', width: 22, style: { numFmt: '@' } },
        { header: 'Tax Rate % (Mandatory)', key: 'taxRatePercent', width: 24, style: { numFmt: '0.##' } },
        { header: 'Opening Stock (Mandatory)', key: 'openingStock', width: 26 },
        { header: 'Status', key: 'status', width: 14 },
        { header: 'Barcode', key: 'barcode', width: 20, style: { numFmt: '@' } },
      ],
      rows: [
        {
          productCode: 'SAMPLE-001',
          name: 'Sample PVC Pipe 110mm (Replace or delete)',
          brand: activeBrands[0]?.name || '',
          category: activeCategories[0]?.name || '',
          classSeries: 'Class 3',
          size: '110mm',
          length: '6m',
          variant: 'Grey',
          sellingUnit: 'PCS',
          unitsPerPack: 1,
          mrp: 450,
          sellingPrice: 420,
          purchasePrice: 360,
          hsnCode: '3917',
          taxRatePercent: 18,
          openingStock: 50,
          status: activeBrands.length > 0 && activeCategories.length > 0 ? 'ACTIVE' : 'DRAFT',
          barcode: '',
        },
      ],
    });

    const ruleAndColumnDocs = [
      ['Rule 1: Pricing', 'Validation', 'Selling Price must be ≤ MRP.'],
      [
        'Rule 2: Master Data',
        'Mandatory',
        'Category and Brand must already exist in Category Master / Brand Master.',
      ],
      ['Rule 3: HSN for Active', 'Active Items', 'HSN Code is mandatory for Active items.'],
      ['Rule 4: Stock Unit', 'Base Unit', 'Opening Stock is in base unit.'],
      [
        'Rule 5: Product Code',
        'Unique',
        'No duplicate Product Code (within file or DB). Cannot match an auto-generated in-house code.',
      ],
      [
        'Rule 6: Item + Specs',
        'Unique',
        'No duplicate Item Name + Specs (Brand, Category, Class / Series, Size, Length, Variant) in the same file or DB.',
      ],
      ['Rule 7: GST Slabs', 'Validation', 'Tax Rate allowed: 0, 5, 12, 18, 28.'],
      ['Rule 8: Number Format', 'Format', 'Numeric columns: plain numbers only (no ₹ or commas).'],
      ['Rule 9: Pack Default', 'Default', 'Units per Pack defaults to 1 if blank.'],
      ['Rule 10: Status Default', 'Default', 'Status defaults to DRAFT if blank (allowed: DRAFT, ACTIVE, INACTIVE).'],
      ['Product Code', 'Required', 'Unique supplier/SKU code used to create or match existing imported items.'],
      ['Item Name (Mandatory)', 'Mandatory', 'Product display name (e.g. PVC Pressure Pipe 110mm).'],
      ['Brand (Mandatory)', 'Mandatory', 'Must match an ACTIVE Brand in Brand Master (case-insensitive).'],
      ['Category (Mandatory)', 'Mandatory', 'Must match an ACTIVE Category in Category Master (case-insensitive).'],
      ['Class / Series', 'Optional', 'Product class or series (e.g. Class 3, Schedule 40).'],
      ['Size', 'Optional', 'Dimension or diameter (e.g. 110mm, 1 inch).'],
      ['Length', 'Optional', 'Pipe/item length (e.g. 6m, 3m).'],
      ['Variant', 'Optional', 'Color, finish, or variant.'],
      ['Selling Unit (Mandatory)', 'Mandatory', 'E.g. PCS, BOX, MTR, KG, LTR (defaults to PCS only for DRAFT).'],
      ['Units per Pack (Mandatory)', 'Mandatory', 'Units per Pack defaults to 1 if blank. Must be at least 1.'],
      ['MRP (Mandatory)', 'Mandatory', 'Maximum Retail Price (plain number, no ₹ or commas).'],
      ['Selling Price (Mandatory)', 'Mandatory', 'Selling Price must be ≤ MRP (mandatory for Active items).'],
      ['Purchase Price (Recommended)', 'Recommended', 'Cost price per unit used for profit & margin reports.'],
      ['HSN Code (Mandatory)', 'Mandatory (Active)', 'HSN Code is mandatory for Active items (stored as text).'],
      ['Tax Rate % (Mandatory)', 'Mandatory', 'Tax Rate allowed: 0, 5, 12, 18, 28.'],
      ['Opening Stock (Mandatory)', 'Mandatory', 'Opening Stock is in base unit (recorded once as OPENING stock).'],
      ['Status', 'Optional', 'Status defaults to DRAFT if blank (use ACTIVE for ready-to-bill items).'],
      ['Barcode', 'Optional', 'Optional EAN-13 / Code128 barcode (must be unique per store, max 64 chars).'],
    ];

    const maxRows = Math.max(
      ruleAndColumnDocs.length,
      activeCategories.length,
      activeBrands.length
    );
    const instructionRows = [];
    for (let i = 0; i < maxRows; i++) {
      const doc = ruleAndColumnDocs[i] || ['', '', ''];
      instructionRows.push({
        column: doc[0],
        required: doc[1],
        notes: doc[2],
        activeCategories: activeCategories[i]?.name || '',
        activeBrands: activeBrands[i]?.name || '',
      });
    }

    addStyledSheet(workbook, {
      name: 'Instructions',
      headerBgColor: 'FF1E293B',
      columns: [
        { header: 'Rule / Column Name', key: 'column', width: 28 },
        { header: 'Requirement', key: 'required', width: 20 },
        { header: 'Rules & Notes', key: 'notes', width: 68 },
        { header: 'Active Categories (Store)', key: 'activeCategories', width: 28 },
        { header: 'Active Brands (Store)', key: 'activeBrands', width: 28 },
      ],
      rows: instructionRows,
    });

    return {
      buffer: await finalizeWorkbookBuffer(workbook),
      filename: 'retaila2z-item-import-template.xlsx',
    };
  },

  /**
   * Stages an import file (CSV/XLSX).
   * Validates each row and classifies as "new", "update", "unchanged", or "error".
   */
  async stageImport({ storeId, actor, file, sourceInfo = {}, session = null }) {
    if (!file || !file.buffer) {
      throw new AppError('Upload file is required', 400);
    }

    const rawRows = await parseFileBuffer(file);
    if (rawRows.length === 0) {
      throw new AppError('The uploaded file contains no data rows.', 400);
    }

    // Load existing items, ACTIVE categories, ACTIVE brands, and existing OPENING stock item IDs
    const [existingItems, activeCategories, activeBrands, openingItemIds] = await Promise.all([
      Item.find(scopeToStore({}, storeId)).lean().session(session || null),
      Category.find(scopeToStore({ isActive: true }, storeId)).lean().session(session || null),
      Brand.find(scopeToStore({ isActive: true }, storeId)).lean().session(session || null),
      StockMovement.distinct('itemId', scopeToStore({ type: 'OPENING' }, storeId)).session(
        session || null
      ),
    ]);

    const existingOpeningItemIds = new Set(openingItemIds.map((id) => String(id)));

    const existingItemMap = new Map();
    const existingSpecMap = new Map();
    const existingBarcodeMap = new Map();
    for (const item of existingItems) {
      existingItemMap.set(String(item.productCode).toLowerCase().trim(), item);
      existingSpecMap.set(buildItemSpecKey(item), item);
      if (item.barcode && String(item.barcode).trim()) {
        existingBarcodeMap.set(String(item.barcode).trim(), item);
      }
    }

    const activeCategoryMap = new Map();
    for (const cat of activeCategories) {
      activeCategoryMap.set(cat.nameKey, cat);
    }

    const activeBrandMap = new Map();
    for (const brand of activeBrands) {
      activeBrandMap.set(brand.nameKey, brand);
    }

    const processedRows = [];
    const seenCodesInFile = new Map();
    const seenSpecsInFile = new Map();
    const seenBarcodesInFile = new Map();
    let newCount = 0;
    let updateCount = 0;
    let unchangedCount = 0;
    let errorCount = 0;
    let warningCount = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const rowNumber = i + 1;
      const normalized = normalizeRowKeys(rawRows[i]);
      const errors = [];
      const warnings = [];

      // Status validation
      const isValidStatus = ALLOWED_IMPORT_STATUSES.has(normalized.status);
      if (!isValidStatus) {
        errors.push(`Invalid Status '${normalized.status}'. Allowed: DRAFT, ACTIVE, or INACTIVE`);
      }
      const isTargetActive = isValidStatus && normalized.status === 'active';

      // Row Validation
      if (!normalized.productCode) {
        errors.push('Product code is required');
      }

      if (!normalized.name) {
        errors.push('Item name is required');
      }

      // MRP numeric validation
      let validMrp = false;
      if (normalized.mrp !== undefined && normalized.mrp !== null && String(normalized.mrp).trim() !== '') {
        const mrpNum = parseCleanNumber(normalized.mrp);
        if (isNaN(mrpNum) || mrpNum < 0) {
          errors.push('MRP must be a valid non-negative number');
        } else {
          normalized.mrp = mrpNum;
          normalized.mrpPaise = toPaise(mrpNum);
          validMrp = true;
        }
      } else {
        errors.push('MRP is required');
        normalized.mrpPaise = null;
      }

      // Selling Price validation (mandatory for Active; must be <= MRP)
      const rawSellingPriceStr =
        normalized.sellingPrice !== undefined && normalized.sellingPrice !== null
          ? String(normalized.sellingPrice).trim()
          : '';
      if (rawSellingPriceStr !== '') {
        const sellingPriceNum = parseCleanNumber(normalized.sellingPrice);
        if (isNaN(sellingPriceNum) || sellingPriceNum < 0) {
          errors.push('Selling Price must be a valid non-negative number');
          normalized.sellingPrice = null;
          normalized.sellingPricePaise = null;
        } else {
          const spPaise = toPaise(sellingPriceNum);
          normalized.sellingPrice = toRupees(spPaise);
          normalized.sellingPricePaise = spPaise;
          if (validMrp && spPaise > normalized.mrpPaise) {
            errors.push('Selling Price cannot exceed MRP (Selling Price must be ≤ MRP)');
          }
        }
      } else {
        normalized.sellingPrice = null;
        normalized.sellingPricePaise = null;
        if (isTargetActive) {
          errors.push('Selling Price is mandatory for Active items');
        } else {
          warnings.push('Selling Price not provided; item cannot be activated until Selling Price is set.');
        }
      }

      // Purchase Price validation (optional, warning recommended if blank)
      const rawPurchasePriceStr =
        normalized.purchasePrice !== undefined && normalized.purchasePrice !== null
          ? String(normalized.purchasePrice).trim()
          : '';
      if (rawPurchasePriceStr !== '') {
        const purchasePriceNum = parseCleanNumber(normalized.purchasePrice);
        if (isNaN(purchasePriceNum) || purchasePriceNum < 0) {
          errors.push('Purchase Price must be a valid non-negative number');
          normalized.purchasePrice = null;
          normalized.purchasePricePaise = null;
        } else {
          const ppPaise = toPaise(purchasePriceNum);
          normalized.purchasePrice = toRupees(ppPaise);
          normalized.purchasePricePaise = ppPaise;
        }
      } else {
        normalized.purchasePrice = null;
        normalized.purchasePricePaise = null;
        warnings.push('Purchase Price not provided (recommended for margin and profit reports).');
      }

      // HSN Code validation (mandatory for Active)
      if (!normalized.hsnCode) {
        if (isTargetActive) {
          errors.push('HSN Code is mandatory for Active items');
        } else {
          warnings.push('HSN Code not provided (required before activating item).');
        }
      }

      // Tax % validation (allowed: 0, 5, 12, 18, 28)
      const rawTaxStr =
        normalized.taxRatePercent !== undefined && normalized.taxRatePercent !== null
          ? String(normalized.taxRatePercent).trim()
          : '';
      if (rawTaxStr !== '') {
        const taxNum = parseCleanNumber(normalized.taxRatePercent, { stripPercent: true });
        if (isNaN(taxNum) || !ALLOWED_TAX_RATES.has(taxNum)) {
          errors.push('Tax Rate % must be one of: 0, 5, 12, 18, 28');
          normalized.taxRatePercent = null;
        } else {
          normalized.taxRatePercent = taxNum;
        }
      } else {
        normalized.taxRatePercent = null;
        if (isTargetActive) {
          errors.push('Tax Rate % is mandatory for Active items (allowed: 0, 5, 12, 18, 28)');
        }
      }

      // Opening Stock validation (base unit, >= 0, mandatory for Active)
      const rawOpeningStockStr =
        normalized.openingStock !== undefined && normalized.openingStock !== null
          ? String(normalized.openingStock).trim()
          : '';
      if (rawOpeningStockStr !== '') {
        const stockNum = parseCleanNumber(normalized.openingStock);
        if (!Number.isFinite(stockNum) || stockNum < 0) {
          errors.push('Opening Stock must be a valid non-negative number');
          normalized.openingStock = null;
        } else {
          normalized.openingStock = Math.round(stockNum * 1000) / 1000;
        }
      } else {
        normalized.openingStock = null;
        if (isTargetActive) {
          errors.push('Opening Stock is mandatory for Active items (enter 0 if currently out of stock)');
        }
      }

      // Units per pack validation
      if (isNaN(normalized.unitsPerPack) || !Number.isFinite(normalized.unitsPerPack) || normalized.unitsPerPack < 1) {
        errors.push('Units per Pack must be a valid number of at least 1');
        normalized.unitsPerPack = null;
      }

      // Selling unit validation (mandatory for Active; defaults to PCS for draft/legacy)
      if (isTargetActive && !normalized.rawSellingUnit) {
        errors.push('Selling Unit is mandatory for Active items');
      } else if (!normalized.sellingUnit) {
        errors.push('Selling unit is required');
      }

      // Category matching against ACTIVE categories of the same store via nameKey (mandatory)
      let catOrBrandError = false;
      const rawCategory = (normalized.category || '').trim();
      if (rawCategory) {
        const { nameKey } = normalizeCategoryName(rawCategory);
        const matchedCat = activeCategoryMap.get(nameKey);
        if (!matchedCat) {
          errors.push(`Category not found: ${rawCategory}. Add it in Category Master first.`);
          normalized.categoryId = null;
          catOrBrandError = true;
        } else {
          normalized.categoryId = String(matchedCat._id);
          normalized.category = matchedCat.name;
        }
      } else {
        errors.push('Category is required (must exist in Category Master)');
        normalized.categoryId = null;
        normalized.category = '';
        catOrBrandError = true;
      }

      // Brand matching against ACTIVE brands of the same store via nameKey (mandatory)
      const rawBrand = (normalized.brand || '').trim();
      if (rawBrand) {
        const { nameKey } = normalizeBrandName(rawBrand);
        const matchedBrand = activeBrandMap.get(nameKey);
        if (!matchedBrand) {
          errors.push(`Brand not found: ${rawBrand}. Add it in Brand Master first.`);
          normalized.brandId = null;
          catOrBrandError = true;
        } else {
          normalized.brandId = String(matchedBrand._id);
          normalized.brand = matchedBrand.name;
        }
      } else {
        errors.push('Brand is required (must exist in Brand Master)');
        normalized.brandId = null;
        normalized.brand = '';
        catOrBrandError = true;
      }

      // Lookup existing item by productCode (if productCode present)
      const lookupCode = normalized.productCode ? normalized.productCode.toLowerCase() : '';
      const existing = lookupCode ? existingItemMap.get(lookupCode) : null;

      // Barcode length and uniqueness checks
      if (normalized.barcode) {
        if (normalized.barcode.length > 64) {
          errors.push('Barcode cannot exceed 64 characters');
        } else {
          if (seenBarcodesInFile.has(normalized.barcode)) {
            errors.push(
              `Duplicate barcode in this file (first seen at row ${seenBarcodesInFile.get(normalized.barcode)}).`
            );
          } else {
            seenBarcodesInFile.set(normalized.barcode, rowNumber);
          }

          const existingBarcodeItem = existingBarcodeMap.get(normalized.barcode);
          if (existingBarcodeItem && String(existingBarcodeItem._id) !== String(existing?._id || '')) {
            errors.push(
              `Barcode ${normalized.barcode} is already assigned to existing item ${existingBarcodeItem.name} (${existingBarcodeItem.productCode}).`
            );
          }
        }
      }

      // Product code duplicate checks (in file & auto-generated in DB)
      let duplicateCodeInFile = false;
      if (lookupCode) {
        if (seenCodesInFile.has(lookupCode)) {
          errors.push(
            `Duplicate product code in this file (first seen at row ${seenCodesInFile.get(lookupCode)}).`
          );
          duplicateCodeInFile = true;
        } else {
          seenCodesInFile.set(lookupCode, rowNumber);
        }
      }

      if (existing && (existing.codeSource || 'manual') === 'auto') {
        errors.push(
          `Code ${normalized.productCode} is already used by an in-house item (${existing.name}). Resolve it before importing.`
        );
      }

      // Duplicate Item Name + Specs check (within file and DB)
      let effectiveSpecKey = null;
      if (normalized.name && !catOrBrandError && !duplicateCodeInFile) {
        effectiveSpecKey = existing
          ? buildItemSpecKey({
              name: normalized.name,
              categoryId: normalized.categoryId || existing.categoryId || null,
              brandId: normalized.brandId || existing.brandId || null,
              classSeries: normalized.classSeries || existing.classSeries || '',
              size: normalized.size || existing.size || '',
              length: normalized.length || existing.length || '',
              variant: normalized.variant || existing.variant || '',
            })
          : buildItemSpecKey(normalized);

        const matchedSpecItem = existingSpecMap.get(effectiveSpecKey);
        if (!existing) {
          if (matchedSpecItem) {
            errors.push(
              `Duplicate item specifications: matches existing item ${matchedSpecItem.name} (${matchedSpecItem.productCode}).`
            );
          }
        } else if (
          (existing.codeSource || 'manual') !== 'auto' &&
          matchedSpecItem &&
          String(matchedSpecItem._id) !== String(existing._id)
        ) {
          errors.push(
            `Duplicate item specifications: matches another existing item ${matchedSpecItem.name} (${matchedSpecItem.productCode}).`
          );
        }

        if (seenSpecsInFile.has(effectiveSpecKey)) {
          errors.push(
            `Duplicate item specifications in this file (matches row ${seenSpecsInFile.get(effectiveSpecKey)}).`
          );
        } else {
          seenSpecsInFile.set(effectiveSpecKey, rowNumber);
        }
      }

      // Warning if updating an existing item that already has an OPENING stock movement
      let canApplyNewOpeningStock = false;
      if (existing && normalized.openingStock !== null && normalized.openingStock !== undefined) {
        if (existingOpeningItemIds.has(String(existing._id))) {
          warnings.push(
            'Opening stock is already recorded for this item; existing stock ledger will be kept.'
          );
        } else {
          canApplyNewOpeningStock = true;
        }
      }

      let result = 'error';

      if (errors.length > 0 || duplicateCodeInFile) {
        result = 'error';
        errorCount++;
      } else if (!existing) {
        result = 'new';
        newCount++;
      } else {
        // Compare MRP, selling price, purchase price, barcode, status, opening stock, and specs
        const newMrpPaise = normalized.mrpPaise;
        const mrpChanged = newMrpPaise !== existing.mrpPaise;

        const sellingPriceChanged =
          normalized.sellingPricePaise !== null &&
          normalized.sellingPricePaise !== undefined &&
          normalized.sellingPricePaise !== existing.sellingPricePaise;

        const purchasePriceChanged =
          normalized.purchasePricePaise !== null &&
          normalized.purchasePricePaise !== undefined &&
          normalized.purchasePricePaise !== existing.purchasePricePaise;

        const incomingCatId = normalized.categoryId ? String(normalized.categoryId) : '';
        const existingCatId = existing.categoryId ? String(existing.categoryId) : '';
        const categoryChanged = incomingCatId !== '' && incomingCatId !== existingCatId;

        const incomingBrandId = normalized.brandId ? String(normalized.brandId) : '';
        const existingBrandId = existing.brandId ? String(existing.brandId) : '';
        const brandChanged = incomingBrandId !== '' && incomingBrandId !== existingBrandId;

        const hsnChanged =
          normalized.hsnCode !== '' && normalized.hsnCode !== (existing.tax?.hsnCode || '');
        const taxChanged =
          normalized.taxRatePercent !== null &&
          normalized.taxRatePercent !== undefined &&
          Number(normalized.taxRatePercent) !== (existing.tax?.taxRatePercent ?? 0);

        const barcodeChanged =
          normalized.barcode !== '' && normalized.barcode !== (existing.barcode || '');
        const statusChanged =
          normalized.statusSpecified && normalized.status !== (existing.status || 'draft');

        const specsChanged =
          normalized.name !== existing.name ||
          brandChanged ||
          categoryChanged ||
          normalized.classSeries !== (existing.classSeries || '') ||
          normalized.size !== (existing.size || '') ||
          normalized.length !== (existing.length || '') ||
          normalized.variant !== (existing.variant || '') ||
          normalized.sellingUnit !== (existing.sellingUnit || 'PCS') ||
          normalized.unitsPerPack !== (existing.unitsPerPack || 1) ||
          hsnChanged ||
          taxChanged;

        if (
          mrpChanged ||
          sellingPriceChanged ||
          purchasePriceChanged ||
          barcodeChanged ||
          statusChanged ||
          canApplyNewOpeningStock ||
          specsChanged
        ) {
          result = 'update';
          updateCount++;
        } else {
          result = 'unchanged';
          unchangedCount++;
        }
      }

      if (warnings.length > 0) {
        warningCount++;
      }

      processedRows.push({
        rowNumber,
        data: normalized,
        result,
        errors,
        warnings,
        approved: false,
      });
    }

    // Create ImportBatch
    const batch = new ImportBatch({
      storeId,
      entityType: 'item',
      sourceName: sourceInfo.sourceName || file.originalname,
      sourceVersion: sourceInfo.sourceVersion || '',
      sourceDate: sourceInfo.sourceDate ? new Date(sourceInfo.sourceDate) : new Date(),
      fileName: file.originalname,
      status: 'staged',
      createdBy: actor,
      rows: processedRows,
    });

    await batch.save({ session: session || undefined });

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'IMPORT_STAGE',
      entity: 'ImportBatch',
      entityId: batch._id,
      after: {
        fileName: file.originalname,
        totalRows: processedRows.length,
        newCount,
        updateCount,
        unchangedCount,
        errorCount,
      },
      reason: `Staged import batch from file ${file.originalname}`,
    });

    return {
      batchId: batch._id,
      fileName: batch.fileName,
      sourceName: batch.sourceName,
      sourceVersion: batch.sourceVersion,
      status: batch.status,
      totalRows: processedRows.length,
      newCount,
      updateCount,
      unchangedCount,
      errorCount,
      warningCount,
      rows: processedRows,
    };
  },

  /**
   * Retrieves single import batch.
   */
  async getImportBatch({ storeId, batchId, session = null }) {
    const batch = await ImportBatch.findOne(
      scopeToStore({ _id: batchId, entityType: { $ne: 'customer' } }, storeId)
    ).session(session || null);
    if (!batch) {
      throw new AppError('Import batch not found', 404);
    }
    return batch;
  },

  /**
   * Approves staged import batch.
   * Stores validated sellingPricePaise, purchasePricePaise, tax, barcode, status, and OPENING stock.
   * Error rows stay in the batch with their reasons.
   */
  async approveImport({ storeId, actor, batchId, options = {}, session = null }) {
    const batch = await ImportBatch.findOne(
      scopeToStore({ _id: batchId, entityType: { $ne: 'customer' } }, storeId)
    ).session(session || null);
    if (!batch) {
      throw new AppError('Import batch not found', 404);
    }

    if (batch.status !== 'staged') {
      throw new AppError(`Cannot approve batch with status '${batch.status}'`, 400);
    }

    const { allValid, rowNumbers } = options;
    const targetRowNumbers = Array.isArray(rowNumbers) ? new Set(rowNumbers) : null;

    const [existingItemsForApprove, openingItemIds] = await Promise.all([
      Item.find(scopeToStore({}, storeId))
        .select('_id productCode barcode name categoryId brandId classSeries size length variant')
        .lean()
        .session(session || null),
      StockMovement.distinct('itemId', scopeToStore({ type: 'OPENING' }, storeId)).session(
        session || null
      ),
    ]);

    const existingSpecMap = new Map();
    const existingBarcodeMap = new Map();
    for (const existingItem of existingItemsForApprove) {
      existingSpecMap.set(buildItemSpecKey(existingItem), existingItem);
      if (existingItem.barcode && String(existingItem.barcode).trim()) {
        existingBarcodeMap.set(String(existingItem.barcode).trim(), existingItem);
      }
    }
    const existingOpeningSet = new Set(openingItemIds.map((id) => String(id)));

    let approvedCount = 0;
    let newlyCreatedCount = 0;
    let updatedCount = 0;

    for (const row of batch.rows) {
      if (row.result === 'error') {
        continue; // Never approve error rows
      }

      const shouldApprove = allValid ? true : targetRowNumbers && targetRowNumbers.has(row.rowNumber);

      if (!shouldApprove) {
        continue;
      }

      const data = row.data;
      const mrpPaise = data.mrpPaise !== undefined && data.mrpPaise !== null ? data.mrpPaise : toPaise(data.mrp);
      const hasSellingPrice =
        data.sellingPricePaise !== undefined && data.sellingPricePaise !== null
          ? true
          : data.sellingPrice !== undefined && data.sellingPrice !== null && data.sellingPrice !== '';
      const sellingPricePaise = hasSellingPrice
        ? (data.sellingPricePaise !== undefined && data.sellingPricePaise !== null
            ? data.sellingPricePaise
            : toPaise(data.sellingPrice))
        : null;

      const hasPurchasePrice =
        data.purchasePricePaise !== undefined && data.purchasePricePaise !== null
          ? true
          : data.purchasePrice !== undefined && data.purchasePrice !== null && data.purchasePrice !== '';
      const purchasePricePaise = hasPurchasePrice
        ? (data.purchasePricePaise !== undefined && data.purchasePricePaise !== null
            ? data.purchasePricePaise
            : toPaise(data.purchasePrice))
        : null;
      const purchasePrice = purchasePricePaise !== null ? toRupees(purchasePricePaise) : null;

      const cleanBarcode =
        data.barcode && String(data.barcode).trim() ? String(data.barcode).trim() : undefined;
      const targetStatus = ALLOWED_IMPORT_STATUSES.has(data.status) ? data.status : 'draft';

      if (sellingPricePaise !== null && mrpPaise !== null && sellingPricePaise > mrpPaise) {
        throw new AppError(
          `Cannot approve row ${row.rowNumber}: Selling Price cannot exceed MRP.`,
          400
        );
      }

      if (row.result === 'new') {
        const newSpecKey = buildItemSpecKey(data);
        const dupSpec = existingSpecMap.get(newSpecKey);
        if (dupSpec) {
          throw new AppError(
            `Cannot approve row ${row.rowNumber}: item specifications match existing item ${dupSpec.name} (${dupSpec.productCode}).`,
            409
          );
        }

        if (cleanBarcode && existingBarcodeMap.has(cleanBarcode)) {
          const dupBarcodeItem = existingBarcodeMap.get(cleanBarcode);
          throw new AppError(
            `Cannot approve row ${row.rowNumber}: barcode ${cleanBarcode} is already used by ${dupBarcodeItem.name} (${dupBarcodeItem.productCode}).`,
            409
          );
        }

        if (targetStatus === 'active') {
          if (sellingPricePaise === null) {
            throw new AppError(
              `Cannot approve row ${row.rowNumber}: Selling Price is mandatory for Active items.`,
              400
            );
          }
          if (!String(data.hsnCode || '').trim()) {
            throw new AppError(
              `Cannot approve row ${row.rowNumber}: HSN Code is mandatory for Active items.`,
              400
            );
          }
        }

        const item = new Item({
          storeId,
          productCode: data.productCode,
          barcode: cleanBarcode,
          codeSource: 'import',
          name: data.name,
          brandId: data.brandId || null,
          categoryId: data.categoryId || null,
          classSeries: data.classSeries || '',
          size: data.size || '',
          length: data.length || '',
          variant: data.variant || '',
          sellingUnit: data.sellingUnit || 'PCS',
          unitsPerPack: Number(data.unitsPerPack) || 1,
          tax: {
            hsnCode: data.hsnCode || '',
            taxRatePercent:
              data.taxRatePercent !== undefined && data.taxRatePercent !== null && data.taxRatePercent !== ''
                ? Number(data.taxRatePercent)
                : 0,
          },
          mrpPaise,
          mrpSource: {
            sourceName: batch.sourceName,
            sourceVersion: batch.sourceVersion,
            sourceDate: batch.sourceDate,
          },
          sellingPricePaise,
          purchasePrice,
          purchasePricePaise,
          status: targetStatus,
          createdBy: actor,
          updatedBy: actor,
        });

        await item.save({ session: session || undefined });
        existingSpecMap.set(newSpecKey, item);
        if (cleanBarcode) {
          existingBarcodeMap.set(cleanBarcode, item);
        }

        // Record initial MRP in PriceHistory
        if (mrpPaise !== null) {
          const mrpHistory = new PriceHistory({
            storeId,
            itemId: item._id,
            field: 'mrp',
            oldValuePaise: null,
            newValuePaise: mrpPaise,
            effectiveFrom: batch.sourceDate || new Date(),
            reason: `Imported from ${batch.sourceName} ${batch.sourceVersion}`.trim(),
            changedBy: actor,
          });
          await mrpHistory.save({ session: session || undefined });
        }

        // Record initial Selling Price in PriceHistory if provided
        if (sellingPricePaise !== null) {
          const spHistory = new PriceHistory({
            storeId,
            itemId: item._id,
            field: 'sellingPrice',
            oldValuePaise: null,
            newValuePaise: sellingPricePaise,
            effectiveFrom: batch.sourceDate || new Date(),
            reason: `Imported from ${batch.sourceName} ${batch.sourceVersion}`.trim(),
            changedBy: actor,
          });
          await spHistory.save({ session: session || undefined });
        }

        // Record OPENING stock movement if openingStock provided
        if (data.openingStock !== undefined && data.openingStock !== null && data.openingStock !== '') {
          await stockService.postOpeningStock({
            storeId,
            actor,
            itemId: item._id,
            quantity: Number(data.openingStock),
            effectiveDate: batch.sourceDate || new Date(),
            reference: `Imported from ${batch.fileName || batch.sourceName || 'Excel/CSV'}`,
            session,
          });
          existingOpeningSet.add(String(item._id));
        }

        row.approved = true;
        approvedCount++;
        newlyCreatedCount++;
      } else if (row.result === 'update') {
        const item = await Item.findOne(scopeToStore({ productCode: data.productCode }, storeId)).session(
          session || null
        );

        if (item && (item.codeSource || 'manual') !== 'auto') {
          const oldSpecKey = buildItemSpecKey(item);
          const nextBrandId = data.brandId || item.brandId || null;
          const nextCategoryId = data.categoryId || item.categoryId || null;
          const nextClassSeries = data.classSeries || item.classSeries || '';
          const nextSize = data.size || item.size || '';
          const nextLength = data.length || item.length || '';
          const nextVariant = data.variant || item.variant || '';
          const updatedSpecKey = buildItemSpecKey({
            name: data.name,
            categoryId: nextCategoryId,
            brandId: nextBrandId,
            classSeries: nextClassSeries,
            size: nextSize,
            length: nextLength,
            variant: nextVariant,
          });
          const dupSpec = existingSpecMap.get(updatedSpecKey);
          if (dupSpec && String(dupSpec._id) !== String(item._id)) {
            throw new AppError(
              `Cannot approve row ${row.rowNumber}: item specifications match existing item ${dupSpec.name} (${dupSpec.productCode}).`,
              409
            );
          }

          if (cleanBarcode) {
            const dupBarcodeItem = existingBarcodeMap.get(cleanBarcode);
            if (dupBarcodeItem && String(dupBarcodeItem._id) !== String(item._id)) {
              throw new AppError(
                `Cannot approve row ${row.rowNumber}: barcode ${cleanBarcode} is already used by ${dupBarcodeItem.name} (${dupBarcodeItem.productCode}).`,
                409
              );
            }
          }

          // If MRP changed, record PriceHistory
          if (mrpPaise !== null && mrpPaise !== item.mrpPaise) {
            const mrpHistory = new PriceHistory({
              storeId,
              itemId: item._id,
              field: 'mrp',
              oldValuePaise: item.mrpPaise,
              newValuePaise: mrpPaise,
              effectiveFrom: batch.sourceDate || new Date(),
              reason: `Updated from import ${batch.sourceName} ${batch.sourceVersion}`.trim(),
              changedBy: actor,
            });
            await mrpHistory.save({ session: session || undefined });
            item.mrpPaise = mrpPaise;
          }

          // If Selling Price provided and changed, validate <= MRP, record PriceHistory & update
          if (sellingPricePaise !== null && sellingPricePaise !== item.sellingPricePaise) {
            const effectiveMrpPaise = item.mrpPaise;
            if (effectiveMrpPaise !== null && sellingPricePaise > effectiveMrpPaise) {
              throw new AppError(
                `Cannot approve row ${row.rowNumber}: Selling Price cannot exceed MRP.`,
                400
              );
            }
            const spHistory = new PriceHistory({
              storeId,
              itemId: item._id,
              field: 'sellingPrice',
              oldValuePaise: item.sellingPricePaise ?? null,
              newValuePaise: sellingPricePaise,
              effectiveFrom: batch.sourceDate || new Date(),
              reason: `Updated from import ${batch.sourceName} ${batch.sourceVersion}`.trim(),
              changedBy: actor,
            });
            await spHistory.save({ session: session || undefined });
            item.sellingPricePaise = sellingPricePaise;
          }

          if (purchasePricePaise !== null) {
            item.purchasePricePaise = purchasePricePaise;
            item.purchasePrice = purchasePrice;
          }

          if (cleanBarcode && cleanBarcode !== item.barcode) {
            if (item.barcode) {
              existingBarcodeMap.delete(item.barcode);
            }
            item.barcode = cleanBarcode;
            existingBarcodeMap.set(cleanBarcode, item);
          }

          // Update specs
          item.name = data.name;
          if (data.brandId) {
            item.brandId = data.brandId;
          }
          if (data.categoryId) {
            item.categoryId = data.categoryId;
          }
          item.classSeries = data.classSeries || item.classSeries;
          item.size = data.size || item.size;
          item.length = data.length || item.length;
          item.variant = data.variant || item.variant;
          item.sellingUnit = data.sellingUnit || item.sellingUnit;
          item.unitsPerPack = Number(data.unitsPerPack) || item.unitsPerPack;
          item.tax = {
            hsnCode: data.hsnCode ? data.hsnCode : (item.tax?.hsnCode || ''),
            taxRatePercent:
              data.taxRatePercent !== undefined && data.taxRatePercent !== null && data.taxRatePercent !== ''
                ? Number(data.taxRatePercent)
                : (item.tax?.taxRatePercent ?? 0),
          };
          item.mrpSource = {
            sourceName: batch.sourceName,
            sourceVersion: batch.sourceVersion,
            sourceDate: batch.sourceDate,
          };

          if (data.statusSpecified) {
            if (targetStatus === 'active') {
              if (item.sellingPricePaise === null || item.sellingPricePaise === undefined) {
                throw new AppError(
                  `Cannot approve row ${row.rowNumber}: Selling Price is mandatory for Active items.`,
                  400
                );
              }
              if (!String(item.tax?.hsnCode || '').trim()) {
                throw new AppError(
                  `Cannot approve row ${row.rowNumber}: HSN Code is mandatory for Active items.`,
                  400
                );
              }
            }
            item.status = targetStatus;
          }

          item.updatedBy = actor;

          await item.save({ session: session || undefined });
          if (oldSpecKey !== updatedSpecKey) {
            existingSpecMap.delete(oldSpecKey);
          }
          existingSpecMap.set(updatedSpecKey, item);

          // Record OPENING stock movement if provided and item has no prior OPENING movement
          if (
            data.openingStock !== undefined &&
            data.openingStock !== null &&
            data.openingStock !== '' &&
            !existingOpeningSet.has(String(item._id))
          ) {
            await stockService.postOpeningStock({
              storeId,
              actor,
              itemId: item._id,
              quantity: Number(data.openingStock),
              effectiveDate: batch.sourceDate || new Date(),
              reference: `Imported from ${batch.fileName || batch.sourceName || 'Excel/CSV'}`,
              session,
            });
            existingOpeningSet.add(String(item._id));
          }

          row.approved = true;
          approvedCount++;
          updatedCount++;
        }
      } else if (row.result === 'unchanged') {
        row.approved = true;
      }
    }

    batch.status = 'approved';
    batch.approvedBy = actor;
    await batch.save({ session: session || undefined });

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'IMPORT_APPROVE',
      entity: 'ImportBatch',
      entityId: batch._id,
      after: {
        batchId: batch._id,
        approvedCount,
        newlyCreatedCount,
        updatedCount,
      },
      reason: `Approved import batch ${batch._id}`,
    });

    return {
      batchId: batch._id,
      status: 'approved',
      approvedCount,
      newlyCreatedCount,
      updatedCount,
      totalRows: batch.rows.length,
    };
  },

  /**
   * Cancels a staged import batch.
   */
  async cancelImport({ storeId, actor, batchId, session = null }) {
    const batch = await ImportBatch.findOne(
      scopeToStore({ _id: batchId, entityType: { $ne: 'customer' } }, storeId)
    ).session(session || null);
    if (!batch) {
      throw new AppError('Import batch not found', 404);
    }

    if (batch.status !== 'staged') {
      throw new AppError(`Cannot cancel batch with status '${batch.status}'`, 400);
    }

    batch.status = 'cancelled';
    await batch.save({ session: session || undefined });

    // Audit log
    await auditService.log({
      actor,
      storeId,
      action: 'IMPORT_CANCEL',
      entity: 'ImportBatch',
      entityId: batch._id,
      reason: `Cancelled import batch ${batch._id}`,
    });

    return {
      batchId: batch._id,
      status: 'cancelled',
    };
  },
};

export default importService;

