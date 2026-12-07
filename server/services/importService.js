import { parse as parseCsv } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import path from 'path';
import ImportBatch from '../models/ImportBatch.js';
import Item, { buildItemSpecKey } from '../models/Item.js';
import Category, { normalizeCategoryName } from '../models/Category.js';
import Brand, { normalizeBrandName } from '../models/Brand.js';
import PriceHistory from '../models/PriceHistory.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toPaise } from '../utils/money.js';
import auditService from './auditService.js';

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

/**
 * Normalizes an object's keys to camelCase for consistent field access.
 */
function normalizeRowKeys(rawRow) {
  const normalized = {};
  for (const [key, value] of Object.entries(rawRow)) {
    const cleanKey = String(key)
      .trim()
      .toLowerCase()
      .replace(/[\s\-_]+([a-z0-9])/g, (_, letter) => letter.toUpperCase())
      .replace(/[^a-zA-Z0-9]/g, '');

    // Canonical mappings
    if (['productcode', 'itemcode', 'code', 'sku', 'barcode', 'partnumber'].includes(cleanKey.toLowerCase())) {
      normalized.productCode = value;
    } else if (['name', 'itemname', 'description', 'productname', 'item'].includes(cleanKey.toLowerCase())) {
      normalized.name = value;
    } else if (['mrp', 'mrpprice', 'retailprice', 'listprice'].includes(cleanKey.toLowerCase())) {
      normalized.mrp = value;
    } else if (['brand', 'make', 'manufacturer'].includes(cleanKey.toLowerCase())) {
      normalized.brand = value;
    } else if (['category', 'group', 'subgroup', 'cat'].includes(cleanKey.toLowerCase())) {
      normalized.category = value;
    } else if (['classseries', 'class', 'series'].includes(cleanKey.toLowerCase())) {
      normalized.classSeries = value;
    } else if (['size', 'dimensions', 'dia'].includes(cleanKey.toLowerCase())) {
      normalized.size = value;
    } else if (['length', 'len'].includes(cleanKey.toLowerCase())) {
      normalized.length = value;
    } else if (['variant', 'color', 'type'].includes(cleanKey.toLowerCase())) {
      normalized.variant = value;
    } else if (['sellingunit', 'unit', 'uom'].includes(cleanKey.toLowerCase())) {
      normalized.sellingUnit = value;
    } else if (['unitsperpack', 'packqty', 'packquantity', 'packsize'].includes(cleanKey.toLowerCase())) {
      normalized.unitsPerPack = value;
    } else if (['hsncode', 'hsn'].includes(cleanKey.toLowerCase())) {
      normalized.hsnCode = value;
    } else if (['taxratepercent', 'taxrate', 'tax', 'gst'].includes(cleanKey.toLowerCase())) {
      normalized.taxRatePercent = value;
    } else {
      normalized[cleanKey] = value;
    }
  }

  // Set default strings for safety
  normalized.productCode = normalized.productCode !== undefined ? String(normalized.productCode).trim() : '';
  normalized.name = normalized.name !== undefined ? String(normalized.name).trim() : '';
  normalized.brand = normalized.brand !== undefined ? String(normalized.brand).trim() : '';
  normalized.category = normalized.category !== undefined ? String(normalized.category).trim() : '';
  normalized.classSeries = normalized.classSeries !== undefined ? String(normalized.classSeries).trim() : '';
  normalized.size = normalized.size !== undefined ? String(normalized.size).trim() : '';
  normalized.length = normalized.length !== undefined ? String(normalized.length).trim() : '';
  normalized.variant = normalized.variant !== undefined ? String(normalized.variant).trim() : '';
  const rawUnit = normalized.sellingUnit !== undefined ? String(normalized.sellingUnit).trim() : '';
  normalized.sellingUnit = rawUnit || 'PCS';
  const rawUnitsPerPack =
    normalized.unitsPerPack !== undefined && normalized.unitsPerPack !== null
      ? String(normalized.unitsPerPack).trim()
      : '';
  normalized.unitsPerPack = rawUnitsPerPack !== '' ? parseCleanNumber(normalized.unitsPerPack) : 1;
  normalized.hsnCode =
    normalized.hsnCode !== undefined && normalized.hsnCode !== null
      ? String(normalized.hsnCode).trim()
      : '';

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
        headers = values.map((v) => (v !== null && v !== undefined ? String(v).trim() : ''));
      } else {
        const rowObj = {};
        headers.forEach((header, index) => {
          if (header) {
            let val = values[index];
            if (val && typeof val === 'object' && val.text) val = val.text;
            if (val && typeof val === 'object' && Array.isArray(val.richText)) {
              val = val.richText.map((part) => part.text || '').join('');
            }
            if (val && typeof val === 'object' && val.result !== undefined) val = val.result;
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

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'RetailA2Z';
    workbook.created = new Date();

    // Sheet 1: Items (Data entry sheet)
    const itemsSheet = workbook.addWorksheet('Items', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    itemsSheet.columns = [
      { header: 'Product Code', key: 'productCode', width: 18, style: { numFmt: '@' } },
      { header: 'Item Name', key: 'name', width: 34 },
      { header: 'MRP', key: 'mrp', width: 12 },
      { header: 'Brand', key: 'brand', width: 20 },
      { header: 'Category', key: 'category', width: 20 },
      { header: 'Class Series', key: 'classSeries', width: 15 },
      { header: 'Size', key: 'size', width: 12 },
      { header: 'Length', key: 'length', width: 12 },
      { header: 'Variant', key: 'variant', width: 14 },
      { header: 'Selling Unit', key: 'sellingUnit', width: 14 },
      { header: 'Units Per Pack', key: 'unitsPerPack', width: 16 },
      { header: 'HSN Code', key: 'hsnCode', width: 14, style: { numFmt: '@' } },
      { header: 'Tax %', key: 'taxRatePercent', width: 10, style: { numFmt: '0.##' } },
    ];

    const headerRow = itemsSheet.getRow(1);
    headerRow.height = 24;
    headerRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF008B7B' },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
      cell.border = {
        bottom: { style: 'thin', color: { argb: 'FF006E62' } },
      };
    });

    itemsSheet.addRow({
      productCode: 'SAMPLE-001',
      name: 'Sample PVC Pipe 110mm (Replace or delete)',
      mrp: 450,
      brand: activeBrands[0]?.name || '',
      category: activeCategories[0]?.name || '',
      classSeries: 'Class 3',
      size: '110mm',
      length: '6m',
      variant: 'Grey',
      sellingUnit: 'PCS',
      unitsPerPack: 1,
      hsnCode: '3917',
      taxRatePercent: 18,
    });

    // Sheet 2: Instructions & Active Store Reference
    const infoSheet = workbook.addWorksheet('Instructions', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    infoSheet.columns = [
      { header: 'Column Name', key: 'column', width: 18 },
      { header: 'Required', key: 'required', width: 12 },
      { header: 'Rules & Notes', key: 'notes', width: 58 },
      { header: 'Active Categories (Store)', key: 'activeCategories', width: 28 },
      { header: 'Active Brands (Store)', key: 'activeBrands', width: 28 },
    ];

    const infoHeader = infoSheet.getRow(1);
    infoHeader.height = 24;
    infoHeader.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF1E293B' },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    });

    const columnDocs = [
      ['Product Code', 'Required', 'Unique supplier/SKU code. Cannot match an auto-generated in-house item code.'],
      ['Item Name', 'Required', 'Product display name (e.g. PVC Pressure Pipe 110mm).'],
      ['MRP', 'Required', 'Valid non-negative number in INR. Selling price is set separately after import.'],
      ['Brand', 'Optional', 'Must match an ACTIVE Brand in Brand Master (case-insensitive).'],
      ['Category', 'Optional', 'Must match an ACTIVE Category in Category Master (case-insensitive).'],
      ['Class Series', 'Optional', 'Product class or series (e.g. Class 3, Schedule 40).'],
      ['Size', 'Optional', 'Dimension or diameter (e.g. 110mm, 1 inch).'],
      ['Length', 'Optional', 'Pipe/item length (e.g. 6m, 3m).'],
      ['Variant', 'Optional', 'Color, finish, or variant.'],
      ['Selling Unit', 'Optional', 'Defaults to PCS if blank (e.g. PCS, BOX, MTR, KG, LTR).'],
      ['Units Per Pack', 'Optional', 'Defaults to 1 if blank. Must be greater than 0.'],
      ['HSN Code', 'Optional', 'GST HSN code (stored as text).'],
      ['Tax %', 'Optional', 'GST percentage (e.g. 0, 5, 12, 18, 28).'],
    ];

    const maxRows = Math.max(columnDocs.length, activeCategories.length, activeBrands.length);
    for (let i = 0; i < maxRows; i++) {
      const doc = columnDocs[i] || ['', '', ''];
      infoSheet.addRow({
        column: doc[0],
        required: doc[1],
        notes: doc[2],
        activeCategories: activeCategories[i]?.name || '',
        activeBrands: activeBrands[i]?.name || '',
      });
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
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

    // Load existing items, ACTIVE categories, and ACTIVE brands in this store for comparison & matching
    const [existingItems, activeCategories, activeBrands] = await Promise.all([
      Item.find(scopeToStore({}, storeId)).lean().session(session || null),
      Category.find(scopeToStore({ isActive: true }, storeId)).lean().session(session || null),
      Brand.find(scopeToStore({ isActive: true }, storeId)).lean().session(session || null),
    ]);

    const existingItemMap = new Map();
    const existingSpecMap = new Map();
    for (const item of existingItems) {
      existingItemMap.set(String(item.productCode).toLowerCase().trim(), item);
      existingSpecMap.set(buildItemSpecKey(item), item);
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
    let newCount = 0;
    let updateCount = 0;
    let unchangedCount = 0;
    let errorCount = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const rowNumber = i + 1;
      const normalized = normalizeRowKeys(rawRows[i]);
      const errors = [];

      // Row Validation
      if (!normalized.productCode) {
        errors.push('Product code is required');
      }

      if (!normalized.name) {
        errors.push('Item name is required');
      }

      // MRP numeric validation (supports comma-separated values like "1,250.00" or "₹450")
      if (normalized.mrp !== undefined && normalized.mrp !== null && String(normalized.mrp).trim() !== '') {
        const mrpNum = parseCleanNumber(normalized.mrp);
        if (isNaN(mrpNum) || mrpNum < 0) {
          errors.push('MRP must be a valid non-negative number');
        } else {
          normalized.mrp = mrpNum;
        }
      } else {
        errors.push('MRP is required');
      }

      // Tax % numeric validation (supports "18" or "18%")
      if (
        normalized.taxRatePercent !== undefined &&
        normalized.taxRatePercent !== null &&
        String(normalized.taxRatePercent).trim() !== ''
      ) {
        const taxNum = parseCleanNumber(normalized.taxRatePercent, { stripPercent: true });
        if (isNaN(taxNum) || taxNum < 0 || taxNum > 100) {
          errors.push('Tax % must be a valid number between 0 and 100');
        } else {
          normalized.taxRatePercent = taxNum;
        }
      } else {
        normalized.taxRatePercent = null;
      }

      // Units per pack validation
      if (isNaN(normalized.unitsPerPack) || normalized.unitsPerPack <= 0) {
        errors.push('Units per pack must be greater than 0');
      }

      // Selling unit validation
      if (!normalized.sellingUnit) {
        errors.push('Selling unit is required');
      }

      // Category matching against ACTIVE categories of the same store via nameKey
      const rawCategory = (normalized.category || '').trim();
      if (rawCategory) {
        const { nameKey } = normalizeCategoryName(rawCategory);
        const matchedCat = activeCategoryMap.get(nameKey);
        if (!matchedCat) {
          errors.push(`Category not found: ${rawCategory}. Add it in Category Master first.`);
          normalized.categoryId = null;
        } else {
          normalized.categoryId = String(matchedCat._id);
          normalized.category = matchedCat.name;
        }
      } else {
        normalized.categoryId = null;
        normalized.category = '';
      }

      // Brand matching against ACTIVE brands of the same store via nameKey
      const rawBrand = (normalized.brand || '').trim();
      if (rawBrand) {
        const { nameKey } = normalizeBrandName(rawBrand);
        const matchedBrand = activeBrandMap.get(nameKey);
        if (!matchedBrand) {
          errors.push(`Brand not found: ${rawBrand}. Add it in Brand Master first.`);
          normalized.brandId = null;
        } else {
          normalized.brandId = String(matchedBrand._id);
          normalized.brand = matchedBrand.name;
        }
      } else {
        normalized.brandId = null;
        normalized.brand = '';
      }

      let result = 'error';

      if (errors.length > 0) {
        result = 'error';
        errorCount++;
      } else {
        const lookupCode = normalized.productCode.toLowerCase();

        if (seenCodesInFile.has(lookupCode)) {
          errors.push(
            `Duplicate product code in this file (first seen at row ${seenCodesInFile.get(lookupCode)}).`
          );
          result = 'error';
          errorCount++;
        } else {
          const existing = existingItemMap.get(lookupCode);

          if (!existing) {
            const rowSpecKey = buildItemSpecKey(normalized);
            const matchedSpecItem = existingSpecMap.get(rowSpecKey);

            if (matchedSpecItem) {
              errors.push(
                `Duplicate item specifications: matches existing item ${matchedSpecItem.name} (${matchedSpecItem.productCode}).`
              );
              result = 'error';
              errorCount++;
            } else if (seenSpecsInFile.has(rowSpecKey)) {
              errors.push(
                `Duplicate item specifications in this file (matches row ${seenSpecsInFile.get(rowSpecKey)}).`
              );
              result = 'error';
              errorCount++;
            } else {
              result = 'new';
              newCount++;
              seenCodesInFile.set(lookupCode, rowNumber);
              seenSpecsInFile.set(rowSpecKey, rowNumber);
            }
          } else if ((existing.codeSource || 'manual') === 'auto') {
            errors.push(
              `Code ${normalized.productCode} is already used by an in-house item (${existing.name}). Resolve it before importing.`
            );
            result = 'error';
            errorCount++;
          } else {
            const effectiveSpecKey = buildItemSpecKey({
              name: normalized.name,
              categoryId: normalized.categoryId || existing.categoryId || null,
              brandId: normalized.brandId || existing.brandId || null,
              classSeries: normalized.classSeries || existing.classSeries || '',
              size: normalized.size || existing.size || '',
              length: normalized.length || existing.length || '',
              variant: normalized.variant || existing.variant || '',
            });
            const matchedSpecItem = existingSpecMap.get(effectiveSpecKey);

            if (matchedSpecItem && String(matchedSpecItem._id) !== String(existing._id)) {
              errors.push(
                `Duplicate item specifications: matches another existing item ${matchedSpecItem.name} (${matchedSpecItem.productCode}).`
              );
              result = 'error';
              errorCount++;
            } else if (seenSpecsInFile.has(effectiveSpecKey)) {
              errors.push(
                `Duplicate item specifications in this file (matches row ${seenSpecsInFile.get(effectiveSpecKey)}).`
              );
              result = 'error';
              errorCount++;
            } else {
              // Compare MRP and specs (manual or import items only)
              const newMrpPaise = toPaise(normalized.mrp);
              const mrpChanged = newMrpPaise !== existing.mrpPaise;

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

              if (mrpChanged || specsChanged) {
                result = 'update';
                updateCount++;
              } else {
                result = 'unchanged';
                unchangedCount++;
              }

              seenCodesInFile.set(lookupCode, rowNumber);
              seenSpecsInFile.set(effectiveSpecKey, rowNumber);
            }
          }
        }
      }

      processedRows.push({
        rowNumber,
        data: normalized,
        result,
        errors,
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
   * Creates new items as DRAFT.
   * For "update" rows updates ONLY mrp, specs, and source (PriceHistory written for MRP).
   * RULE: MUST NEVER OVERWRITE AN EXISTING sellingPrice.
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

    const existingItemsForApprove = await Item.find(scopeToStore({}, storeId))
      .select('_id productCode name categoryId brandId classSeries size length variant')
      .lean()
      .session(session || null);
    const existingSpecMap = new Map();
    for (const existingItem of existingItemsForApprove) {
      existingSpecMap.set(buildItemSpecKey(existingItem), existingItem);
    }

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
      const mrpPaise = toPaise(data.mrp);

      if (row.result === 'new') {
        const newSpecKey = buildItemSpecKey(data);
        const dupSpec = existingSpecMap.get(newSpecKey);
        if (dupSpec) {
          throw new AppError(
            `Cannot approve row ${row.rowNumber}: item specifications match existing item ${dupSpec.name} (${dupSpec.productCode}).`,
            409
          );
        }

        // Create new item in DRAFT status with codeSource = "import"
        const item = new Item({
          storeId,
          productCode: data.productCode,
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
          sellingPricePaise: null, // NEVER set sellingPrice automatically!
          status: 'draft',
          createdBy: actor,
          updatedBy: actor,
        });

        await item.save({ session: session || undefined });
        existingSpecMap.set(newSpecKey, item);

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

        row.approved = true;
        approvedCount++;
        newlyCreatedCount++;
      } else if (row.result === 'update') {
        // Find existing item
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
          item.updatedBy = actor;

          // CRITICAL: sellingPricePaise is strictly preserved and NEVER modified by import
          await item.save({ session: session || undefined });
          if (oldSpecKey !== updatedSpecKey) {
            existingSpecMap.delete(oldSpecKey);
          }
          existingSpecMap.set(updatedSpecKey, item);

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

