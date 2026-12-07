import ExcelJS from 'exceljs';
import ImportBatch from '../models/ImportBatch.js';
import Customer, {
  normalizeIndianMobile,
  isValidGSTIN,
} from '../models/Customer.js';
import CustomerCreditHistory from '../models/CustomerCreditHistory.js';
import { scopeToStore } from '../middleware/auth.js';
import { AppError } from '../utils/AppError.js';
import { toPaise } from '../utils/money.js';
import auditService from './auditService.js';
import { parseCleanNumber, parseFileBuffer } from './importService.js';
import {
  MAX_CUSTOMERS_PER_MOBILE,
  generateUniqueCustomerCode,
} from './customerService.js';

function parseCreditEnabled(raw) {
  if (raw === undefined || raw === null) {
    return { provided: false, value: false, valid: true };
  }
  if (typeof raw === 'boolean') {
    return { provided: true, value: raw, valid: true };
  }
  const cleaned = String(raw).trim().toLowerCase();
  if (!cleaned) {
    return { provided: false, value: false, valid: true };
  }
  if (['true', 'yes', 'y', '1', 'enabled', 'on'].includes(cleaned)) {
    return { provided: true, value: true, valid: true };
  }
  if (['false', 'no', 'n', '0', 'disabled', 'off'].includes(cleaned)) {
    return { provided: true, value: false, valid: true };
  }
  return { provided: true, value: false, valid: false };
}

/**
 * Normalizes raw CSV/XLSX row keys to canonical customer fields.
 */
function normalizeCustomerRowKeys(rawRow) {
  const normalized = {};

  for (const [key, value] of Object.entries(rawRow)) {
    const cleanKey = String(key)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    if (['customercode', 'code', 'custcode', 'customerid'].includes(cleanKey)) {
      normalized.customerCode = value;
    } else if (['customername', 'name', 'fullname', 'partyname', 'party'].includes(cleanKey)) {
      normalized.name = value;
    } else if (['mobile', 'mobilenumber', 'phone', 'phonenumber', 'contact', 'contactnumber'].includes(cleanKey)) {
      normalized.mobile = value;
    } else if (['businessname', 'business', 'firmname', 'company', 'shopname'].includes(cleanKey)) {
      normalized.businessName = value;
    } else if (['locality', 'area', 'address', 'city', 'location'].includes(cleanKey)) {
      normalized.locality = value;
    } else if (['gstnumber', 'gstin', 'gst', 'gstno'].includes(cleanKey)) {
      normalized.gstNumber = value;
    } else if (['creditenabled', 'credit', 'allowcredit', 'iscredit'].includes(cleanKey)) {
      normalized.creditEnabled = value;
    } else if (['creditlimit', 'limit', 'maxcredit'].includes(cleanKey)) {
      normalized.creditLimit = value;
    } else if (['creditdays', 'days', 'creditperiod', 'termsdays'].includes(cleanKey)) {
      normalized.creditDays = value;
    }
  }

  return {
    customerCode:
      normalized.customerCode !== undefined && normalized.customerCode !== null
        ? String(normalized.customerCode).trim().toUpperCase()
        : '',
    name:
      normalized.name !== undefined && normalized.name !== null
        ? String(normalized.name).trim()
        : '',
    mobile:
      normalized.mobile !== undefined && normalized.mobile !== null
        ? String(normalized.mobile).trim()
        : '',
    businessName:
      normalized.businessName !== undefined && normalized.businessName !== null
        ? String(normalized.businessName).trim()
        : '',
    locality:
      normalized.locality !== undefined && normalized.locality !== null
        ? String(normalized.locality).trim()
        : '',
    gstNumber:
      normalized.gstNumber !== undefined && normalized.gstNumber !== null
        ? String(normalized.gstNumber).trim().toUpperCase()
        : '',
    rawCreditEnabled: normalized.creditEnabled,
    rawCreditLimit: normalized.creditLimit,
    rawCreditDays: normalized.creditDays,
  };
}

function getMobileUsageSummary(existingCustomersForMobile) {
  return existingCustomersForMobile
    .map((c) => `${c.name}${c.customerCode ? ` (${c.customerCode})` : ''}${c.isActive === false ? ' [Inactive]' : ''}`)
    .join(', ');
}

export const customerImportService = {
  /**
   * Generates a downloadable Excel (.xlsx) sample template for Customer Master import.
   */
  async generateImportTemplate() {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'RetailA2Z';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Customers', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    sheet.columns = [
      { header: 'Customer Code', key: 'customerCode', width: 18, style: { numFmt: '@' } },
      { header: 'Customer Name', key: 'name', width: 28 },
      { header: 'Mobile', key: 'mobile', width: 18, style: { numFmt: '@' } },
      { header: 'Business Name', key: 'businessName', width: 28 },
      { header: 'Locality', key: 'locality', width: 22 },
      { header: 'GST Number', key: 'gstNumber', width: 20, style: { numFmt: '@' } },
      { header: 'Credit Enabled', key: 'creditEnabled', width: 16 },
      { header: 'Credit Limit', key: 'creditLimit', width: 15 },
      { header: 'Credit Days', key: 'creditDays', width: 14 },
    ];

    const headerRow = sheet.getRow(1);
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

    sheet.addRow({
      customerCode: '',
      name: 'Ramesh Sharma (Sample - Replace or delete)',
      mobile: '9876543210',
      businessName: 'Sharma Hardware & Pipes',
      locality: 'Market Yard',
      gstNumber: '27AAAAA0000A1Z5',
      creditEnabled: 'NO',
      creditLimit: '',
      creditDays: '',
    });

    const infoSheet = workbook.addWorksheet('Instructions', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    infoSheet.columns = [
      { header: 'Column Name', key: 'column', width: 18 },
      { header: 'Required', key: 'required', width: 12 },
      { header: 'Rules & Notes', key: 'notes', width: 70 },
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
      ['Customer Code', 'Optional', 'Leave blank to auto-generate (CUS-00001). Provide an existing code to update that customer.'],
      ['Customer Name', 'Required', 'Full customer name (2 to 100 characters).'],
      ['Mobile', 'Required', 'Valid 10-digit Indian mobile (+91 / 0 normalized). Maximum 2 customers (active + inactive) allowed per mobile number.'],
      ['Business Name', 'Optional', 'Shop, firm, or company name.'],
      ['Locality', 'Optional', 'Area, market, or city.'],
      ['GST Number', 'Optional', '15-character Indian GSTIN (e.g. 27AAAAA0000A1Z5).'],
      ['Credit Enabled', 'Optional', 'YES or NO (defaults to NO if blank).'],
      ['Credit Limit', 'Conditional', 'Required non-negative amount in INR when Credit Enabled is YES.'],
      ['Credit Days', 'Conditional', 'Required whole number >= 1 when Credit Enabled is YES.'],
    ];

    for (const doc of columnDocs) {
      infoSheet.addRow({
        column: doc[0],
        required: doc[1],
        notes: doc[2],
      });
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      filename: 'retaila2z-customer-import-template.xlsx',
    };
  },

  /**
   * Stages and validates a customer CSV/XLSX upload.
   * Enforces max 2 customers per normalizedMobile across ALL customers (active + inactive).
   */
  async stageImport({ storeId, actor, file, sourceInfo = {}, session = null }) {
    if (!file || !file.buffer) {
      throw new AppError('Upload file is required', 400);
    }

    const rawRows = await parseFileBuffer(file);
    if (rawRows.length === 0) {
      throw new AppError('The uploaded file contains no data rows.', 400);
    }

    const existingCustomers = await Customer.find(scopeToStore({}, storeId))
      .sort({ createdAt: 1 })
      .lean()
      .session(session || null);

    const existingByCode = new Map();
    const existingByMobile = new Map();
    const projectedMobileCounts = new Map();

    for (const cust of existingCustomers) {
      if (cust.customerCode) {
        existingByCode.set(String(cust.customerCode).trim().toUpperCase(), cust);
      }
      if (cust.normalizedMobile) {
        const list = existingByMobile.get(cust.normalizedMobile) || [];
        list.push(cust);
        existingByMobile.set(cust.normalizedMobile, list);
        projectedMobileCounts.set(cust.normalizedMobile, list.length);
      }
    }

    const processedRows = [];
    const seenCodesInFile = new Map();
    let newCount = 0;
    let updateCount = 0;
    let unchangedCount = 0;
    let errorCount = 0;
    let warningCount = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const rowNumber = i + 1;
      const parsed = normalizeCustomerRowKeys(rawRows[i]);
      const errors = [];
      const warnings = [];

      if (!parsed.name || parsed.name.length < 2 || parsed.name.length > 100) {
        errors.push('Customer name must be between 2 and 100 characters');
      }

      const { mobile: cleanMobile, normalizedMobile, isValid: isMobileValid } = normalizeIndianMobile(
        parsed.mobile
      );
      if (!isMobileValid) {
        errors.push('Enter a valid 10-digit mobile number');
      }

      if (parsed.gstNumber && !isValidGSTIN(parsed.gstNumber)) {
        errors.push('Enter a valid 15-character GSTIN (e.g. 27AAAAA0000A1Z5)');
      }

      const creditToggle = parseCreditEnabled(parsed.rawCreditEnabled);
      if (!creditToggle.valid) {
        errors.push('Credit Enabled must be YES/NO or TRUE/FALSE');
      }

      let creditEnabled = creditToggle.value;
      let creditLimit = null;
      let creditLimitPaise = null;
      let creditDays = null;

      if (creditToggle.valid && creditEnabled) {
        const rawLimit =
          parsed.rawCreditLimit !== undefined && parsed.rawCreditLimit !== null
            ? String(parsed.rawCreditLimit).trim()
            : '';
        const limitNum = rawLimit !== '' ? parseCleanNumber(parsed.rawCreditLimit) : NaN;
        if (isNaN(limitNum) || limitNum < 0) {
          errors.push('Credit Limit is required and must be a non-negative number when credit is enabled');
        } else {
          creditLimit = limitNum;
          creditLimitPaise = toPaise(limitNum);
        }

        const rawDays =
          parsed.rawCreditDays !== undefined && parsed.rawCreditDays !== null
            ? String(parsed.rawCreditDays).trim()
            : '';
        const daysNum = rawDays !== '' ? parseCleanNumber(parsed.rawCreditDays) : NaN;
        if (isNaN(daysNum) || !Number.isInteger(daysNum) || daysNum < 1) {
          errors.push('Credit Days is required and must be an integer of at least 1 when credit is enabled');
        } else {
          creditDays = daysNum;
        }
      }

      if (parsed.customerCode) {
        if (seenCodesInFile.has(parsed.customerCode)) {
          errors.push(
            `Duplicate Customer Code in this file (first seen at row ${seenCodesInFile.get(parsed.customerCode)}).`
          );
        } else {
          seenCodesInFile.set(parsed.customerCode, rowNumber);
        }
      }

      let result = 'error';

      if (errors.length === 0) {
        const existingCustomer = parsed.customerCode ? existingByCode.get(parsed.customerCode) : null;

        if (existingCustomer) {
          const mobileChanged = normalizedMobile !== existingCustomer.normalizedMobile;

          if (mobileChanged) {
            const targetCount = projectedMobileCounts.get(normalizedMobile) || 0;
            if (targetCount >= MAX_CUSTOMERS_PER_MOBILE) {
              const existingList = existingByMobile.get(normalizedMobile) || [];
              const summary = getMobileUsageSummary(existingList);
              errors.push(
                `Maximum ${MAX_CUSTOMERS_PER_MOBILE} customers allowed per mobile number${summary ? ` (already used by: ${summary})` : ''}.`
              );
            } else if (targetCount === 1) {
              const existingList = existingByMobile.get(normalizedMobile) || [];
              const summary = getMobileUsageSummary(existingList);
              warnings.push(
                `Duplicate mobile: 1 customer already uses this number${summary ? ` (${summary})` : ''}.`
              );
            }
          }

          if (errors.length === 0) {
            if (mobileChanged) {
              const oldCount = projectedMobileCounts.get(existingCustomer.normalizedMobile) || 0;
              if (oldCount > 0) {
                projectedMobileCounts.set(existingCustomer.normalizedMobile, oldCount - 1);
              }
              projectedMobileCounts.set(
                normalizedMobile,
                (projectedMobileCounts.get(normalizedMobile) || 0) + 1
              );
            }

            const existingCreditEnabled = Boolean(existingCustomer.creditEnabled);
            const existingCreditLimitPaise = existingCreditEnabled
              ? existingCustomer.creditLimitPaise ?? null
              : null;
            const existingCreditDays = existingCreditEnabled
              ? existingCustomer.creditDays ?? null
              : null;

            const hasChanges =
              parsed.name !== existingCustomer.name ||
              normalizedMobile !== existingCustomer.normalizedMobile ||
              cleanMobile !== existingCustomer.mobile ||
              parsed.businessName !== (existingCustomer.businessName || '') ||
              parsed.locality !== (existingCustomer.locality || '') ||
              parsed.gstNumber !== (existingCustomer.gstNumber || '') ||
              creditEnabled !== existingCreditEnabled ||
              creditLimitPaise !== existingCreditLimitPaise ||
              creditDays !== existingCreditDays;

            if (hasChanges) {
              result = 'update';
              updateCount++;
            } else {
              result = 'unchanged';
              unchangedCount++;
            }
          }
        } else {
          const currentMobileCount = projectedMobileCounts.get(normalizedMobile) || 0;

          if (currentMobileCount >= MAX_CUSTOMERS_PER_MOBILE) {
            const existingList = existingByMobile.get(normalizedMobile) || [];
            const summary = getMobileUsageSummary(existingList);
            errors.push(
              `Maximum ${MAX_CUSTOMERS_PER_MOBILE} customers allowed per mobile number${summary ? ` (already used by: ${summary})` : ''}.`
            );
          } else {
            if (currentMobileCount === 1) {
              const existingList = existingByMobile.get(normalizedMobile) || [];
              const summary = getMobileUsageSummary(existingList);
              warnings.push(
                `Duplicate mobile: 1 customer already exists with this number${summary ? ` (${summary})` : ''}.`
              );
            }

            projectedMobileCounts.set(normalizedMobile, currentMobileCount + 1);
            result = 'new';
            newCount++;
          }
        }
      }

      if (errors.length > 0) {
        result = 'error';
        errorCount++;
      } else if (warnings.length > 0) {
        warningCount++;
      }

      processedRows.push({
        rowNumber,
        data: {
          customerCode: parsed.customerCode,
          name: parsed.name,
          mobile: cleanMobile || parsed.mobile,
          normalizedMobile,
          businessName: parsed.businessName,
          locality: parsed.locality,
          gstNumber: parsed.gstNumber,
          creditEnabled,
          creditLimit,
          creditLimitPaise,
          creditDays,
        },
        result,
        errors,
        warnings,
        approved: false,
      });
    }

    const batch = new ImportBatch({
      storeId,
      entityType: 'customer',
      sourceName: sourceInfo.sourceName || file.originalname,
      sourceVersion: sourceInfo.sourceVersion || '',
      sourceDate: sourceInfo.sourceDate ? new Date(sourceInfo.sourceDate) : new Date(),
      fileName: file.originalname,
      status: 'staged',
      createdBy: actor,
      rows: processedRows,
    });

    await batch.save({ session: session || undefined });

    await auditService.log({
      actor,
      storeId,
      action: 'CUSTOMER_IMPORT_STAGE',
      entity: 'ImportBatch',
      entityId: batch._id,
      after: {
        fileName: file.originalname,
        totalRows: processedRows.length,
        newCount,
        updateCount,
        unchangedCount,
        errorCount,
        warningCount,
      },
      reason: `Staged customer import batch from file ${file.originalname}`,
    });

    return {
      batchId: batch._id,
      entityType: 'customer',
      fileName: batch.fileName,
      sourceName: batch.sourceName,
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
   * Retrieves a single customer import batch.
   */
  async getImportBatch({ storeId, batchId, session = null }) {
    const batch = await ImportBatch.findOne(
      scopeToStore({ _id: batchId, entityType: 'customer' }, storeId)
    ).session(session || null);
    if (!batch) {
      throw new AppError('Customer import batch not found', 404);
    }
    return batch;
  },

  /**
   * Approves a staged customer import batch.
   * Re-verifies max 2 customers per mobile against live DB state before committing each row.
   */
  async approveImport({ storeId, actor, batchId, options = {}, session = null }) {
    const batch = await ImportBatch.findOne(
      scopeToStore({ _id: batchId, entityType: 'customer' }, storeId)
    ).session(session || null);

    if (!batch) {
      throw new AppError('Customer import batch not found', 404);
    }

    if (batch.status !== 'staged') {
      throw new AppError(`Cannot approve batch with status '${batch.status}'`, 400);
    }

    const { allValid, rowNumbers } = options;
    const targetRowNumbers = Array.isArray(rowNumbers) ? new Set(rowNumbers) : null;

    const liveCustomers = await Customer.find(scopeToStore({}, storeId))
      .session(session || null);

    const liveByCode = new Map();
    const liveMobileCounts = new Map();
    for (const cust of liveCustomers) {
      if (cust.customerCode) {
        liveByCode.set(String(cust.customerCode).trim().toUpperCase(), cust);
      }
      if (cust.normalizedMobile) {
        liveMobileCounts.set(
          cust.normalizedMobile,
          (liveMobileCounts.get(cust.normalizedMobile) || 0) + 1
        );
      }
    }

    let approvedCount = 0;
    let newlyCreatedCount = 0;
    let updatedCount = 0;

    for (const row of batch.rows) {
      if (row.result === 'error') {
        continue;
      }

      const shouldApprove = allValid ? true : targetRowNumbers && targetRowNumbers.has(row.rowNumber);
      if (!shouldApprove) {
        continue;
      }

      const data = row.data || {};

      if (row.result === 'new') {
        const currentCount = liveMobileCounts.get(data.normalizedMobile) || 0;
        if (currentCount >= MAX_CUSTOMERS_PER_MOBILE) {
          throw new AppError(
            `Cannot approve row ${row.rowNumber}: Maximum ${MAX_CUSTOMERS_PER_MOBILE} customers are allowed with mobile ${data.mobile} in this store.`,
            409,
            { code: 'DUPLICATE_MOBILE_LIMIT' }
          );
        }

        if (data.customerCode && liveByCode.has(data.customerCode)) {
          throw new AppError(
            `Cannot approve row ${row.rowNumber}: Customer Code ${data.customerCode} already exists.`,
            409
          );
        }

        const customerCode =
          data.customerCode || (await generateUniqueCustomerCode(storeId, session));

        const creditEnabled = Boolean(data.creditEnabled);
        const creditLimitPaise = creditEnabled ? data.creditLimitPaise : null;
        const creditDays = creditEnabled ? data.creditDays : null;

        const customer = new Customer({
          storeId,
          customerCode,
          name: data.name,
          mobile: data.mobile,
          normalizedMobile: data.normalizedMobile,
          businessName: data.businessName || '',
          locality: data.locality || '',
          gstNumber: data.gstNumber || '',
          creditEnabled,
          creditLimitPaise,
          creditDays,
          isActive: true,
          createdBy: actor,
          updatedBy: actor,
        });

        await customer.save({ session: session || undefined });

        if (creditEnabled) {
          await CustomerCreditHistory.create(
            [
              {
                customerId: customer._id,
                storeId,
                oldCreditEnabled: false,
                newCreditEnabled: true,
                oldCreditLimitPaise: null,
                newCreditLimitPaise: creditLimitPaise,
                oldCreditDays: null,
                newCreditDays: creditDays,
                changedBy: actor,
                changedAt: new Date(),
                reason: `Imported from ${batch.fileName || 'file'}`,
              },
            ],
            { session: session || undefined }
          );
        }

        liveByCode.set(customerCode, customer);
        liveMobileCounts.set(data.normalizedMobile, currentCount + 1);

        row.approved = true;
        approvedCount++;
        newlyCreatedCount++;
      } else if (row.result === 'update') {
        const existing = liveByCode.get(data.customerCode);
        if (!existing) {
          throw new AppError(
            `Cannot approve row ${row.rowNumber}: Customer ${data.customerCode} no longer exists.`,
            404
          );
        }

        const mobileChanged = data.normalizedMobile !== existing.normalizedMobile;
        if (mobileChanged) {
          const targetCount = liveMobileCounts.get(data.normalizedMobile) || 0;
          if (targetCount >= MAX_CUSTOMERS_PER_MOBILE) {
            throw new AppError(
              `Cannot approve row ${row.rowNumber}: Maximum ${MAX_CUSTOMERS_PER_MOBILE} customers are allowed with mobile ${data.mobile} in this store.`,
              409,
              { code: 'DUPLICATE_MOBILE_LIMIT' }
            );
          }

          const oldCount = liveMobileCounts.get(existing.normalizedMobile) || 0;
          if (oldCount > 0) {
            liveMobileCounts.set(existing.normalizedMobile, oldCount - 1);
          }
          liveMobileCounts.set(data.normalizedMobile, targetCount + 1);
        }

        const oldCreditEnabled = Boolean(existing.creditEnabled);
        const oldCreditLimitPaise = existing.creditLimitPaise;
        const oldCreditDays = existing.creditDays;

        const nextCreditEnabled = Boolean(data.creditEnabled);
        const nextCreditLimitPaise = nextCreditEnabled ? data.creditLimitPaise : null;
        const nextCreditDays = nextCreditEnabled ? data.creditDays : null;

        const creditChanged =
          oldCreditEnabled !== nextCreditEnabled ||
          oldCreditLimitPaise !== nextCreditLimitPaise ||
          oldCreditDays !== nextCreditDays;

        existing.name = data.name;
        existing.mobile = data.mobile;
        existing.normalizedMobile = data.normalizedMobile;
        existing.businessName = data.businessName || '';
        existing.locality = data.locality || '';
        existing.gstNumber = data.gstNumber || '';
        existing.creditEnabled = nextCreditEnabled;
        existing.creditLimitPaise = nextCreditLimitPaise;
        existing.creditDays = nextCreditDays;
        existing.updatedBy = actor;

        await existing.save({ session: session || undefined });

        if (creditChanged) {
          await CustomerCreditHistory.create(
            [
              {
                customerId: existing._id,
                storeId,
                oldCreditEnabled,
                newCreditEnabled: nextCreditEnabled,
                oldCreditLimitPaise,
                newCreditLimitPaise: nextCreditLimitPaise,
                oldCreditDays,
                newCreditDays: nextCreditDays,
                changedBy: actor,
                changedAt: new Date(),
                reason: `Updated via import (${batch.fileName || 'file'})`,
              },
            ],
            { session: session || undefined }
          );
        }

        row.approved = true;
        approvedCount++;
        updatedCount++;
      } else if (row.result === 'unchanged') {
        row.approved = true;
      }
    }

    batch.status = 'approved';
    batch.approvedBy = actor;
    await batch.save({ session: session || undefined });

    await auditService.log({
      actor,
      storeId,
      action: 'CUSTOMER_IMPORT_APPROVE',
      entity: 'ImportBatch',
      entityId: batch._id,
      after: {
        batchId: batch._id,
        approvedCount,
        newlyCreatedCount,
        updatedCount,
      },
      reason: `Approved customer import batch ${batch._id}`,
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
   * Cancels a staged customer import batch.
   */
  async cancelImport({ storeId, actor, batchId, session = null }) {
    const batch = await ImportBatch.findOne(
      scopeToStore({ _id: batchId, entityType: 'customer' }, storeId)
    ).session(session || null);

    if (!batch) {
      throw new AppError('Customer import batch not found', 404);
    }

    if (batch.status !== 'staged') {
      throw new AppError(`Cannot cancel batch with status '${batch.status}'`, 400);
    }

    batch.status = 'cancelled';
    await batch.save({ session: session || undefined });

    await auditService.log({
      actor,
      storeId,
      action: 'CUSTOMER_IMPORT_CANCEL',
      entity: 'ImportBatch',
      entityId: batch._id,
      reason: `Cancelled customer import batch ${batch._id}`,
    });

    return {
      batchId: batch._id,
      status: 'cancelled',
    };
  },
};

export default customerImportService;
