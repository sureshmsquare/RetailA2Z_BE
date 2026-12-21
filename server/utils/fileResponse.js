export const EXCEL_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const CSV_MIME_TYPE = 'text/csv; charset=utf-8';

/**
 * Sends a downloadable Excel (.xlsx) Buffer with standard attachment headers.
 */
export function sendExcelBuffer(res, { buffer, filename }) {
  res.setHeader('Content-Type', EXCEL_MIME_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', buffer.length);
  return res.status(200).send(buffer);
}

/**
 * Sends a downloadable CSV string with standard UTF-8 attachment headers.
 */
export function sendCsvResponse(res, { csv, filename }) {
  res.setHeader('Content-Type', CSV_MIME_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).send(csv);
}

export default {
  EXCEL_MIME_TYPE,
  CSV_MIME_TYPE,
  sendExcelBuffer,
  sendCsvResponse,
};
