import ExcelJS from 'exceljs';

/**
 * Converts a 1-based column count into an Excel column letter (e.g. 1 -> A, 6 -> F, 27 -> AA).
 */
function toExcelColumnLetter(colCount) {
  let num = Math.max(1, Number(colCount) || 1);
  let letter = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    num = Math.floor((num - 1) / 26);
  }
  return letter;
}

/**
 * Creates a pre-configured RetailA2Z ExcelJS workbook.
 */
export function createWorkbook() {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'RetailA2Z';
  workbook.created = new Date();
  return workbook;
}

/**
 * Adds a frozen, header-styled worksheet to an ExcelJS workbook and populates rows.
 */
export function addStyledSheet(
  workbook,
  {
    name,
    columns = [],
    rows = [],
    headerBgColor = 'FF1E293B',
    headerBorderColor = null,
    autoFilter = false,
    rightAlignKeys = [],
  }
) {
  const sheet = workbook.addWorksheet(name, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  sheet.columns = columns;

  const rightAlignKeySet = new Set(rightAlignKeys);
  const rightAlignColIndices = new Set(
    columns
      .map((col, idx) => (rightAlignKeySet.has(col.key) ? idx + 1 : null))
      .filter(Boolean)
  );

  const headerRow = sheet.getRow(1);
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: headerBgColor },
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: rightAlignColIndices.has(cell.col) ? 'right' : 'left',
    };
    if (headerBorderColor) {
      cell.border = {
        bottom: { style: 'thin', color: { argb: headerBorderColor } },
      };
    }
  });

  for (const rowData of rows) {
    const row = sheet.addRow(rowData);
    for (const key of rightAlignKeys) {
      if (rowData && Object.prototype.hasOwnProperty.call(rowData, key)) {
        row.getCell(key).alignment = { horizontal: 'right' };
      }
    }
  }

  if (autoFilter && columns.length > 0) {
    sheet.autoFilter = `A1:${toExcelColumnLetter(columns.length)}1`;
  }

  return sheet;
}

/**
 * Serializes an ExcelJS workbook into a Node Buffer.
 */
export async function finalizeWorkbookBuffer(workbook) {
  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Builds a single-sheet Excel (.xlsx) Buffer + filename for list exports.
 */
export async function exportToExcelBuffer({
  sheetName,
  columns,
  rows = [],
  filename,
  headerBgColor = 'FF1E293B',
  headerBorderColor = null,
  autoFilter = true,
  rightAlignKeys = [],
}) {
  const workbook = createWorkbook();
  addStyledSheet(workbook, {
    name: sheetName,
    columns,
    rows,
    headerBgColor,
    headerBorderColor,
    autoFilter,
    rightAlignKeys,
  });
  const buffer = await finalizeWorkbookBuffer(workbook);
  return { buffer, filename };
}

export default {
  createWorkbook,
  addStyledSheet,
  finalizeWorkbookBuffer,
  exportToExcelBuffer,
};
