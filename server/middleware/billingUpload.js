import multer from 'multer';
import path from 'path';
import { AppError } from '../utils/AppError.js';

const storage = multer.memoryStorage();

export const MAX_BILLING_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

export const ALLOWED_BILLING_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png'];
export const ALLOWED_BILLING_DOC_EXTENSIONS = ['.pdf', '.docx'];
export const ALLOWED_BILLING_EXTENSIONS = [
  ...ALLOWED_BILLING_IMAGE_EXTENSIONS,
  ...ALLOWED_BILLING_DOC_EXTENSIONS,
];

const MIME_BY_EXTENSION = {
  '.jpg': ['image/jpeg', 'image/jpg', 'image/pjpeg', 'application/octet-stream'],
  '.jpeg': ['image/jpeg', 'image/jpg', 'image/pjpeg', 'application/octet-stream'],
  '.png': ['image/png', 'image/x-png', 'application/octet-stream'],
  '.pdf': ['application/pdf', 'application/x-pdf', 'application/octet-stream'],
  '.docx': [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/zip',
    'application/octet-stream',
  ],
};

const DIRECT_IMAGE_OR_DOC_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/png',
  'image/x-png',
  'application/pdf',
  'application/x-pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

function billingFileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = String(file.mimetype || '').toLowerCase();

  if (ext === '.doc') {
    return cb(
      new AppError(
        'Legacy .doc format is not supported. Please upload a .docx, .pdf, .jpg, or .png file.',
        400
      ),
      false
    );
  }

  // Allow extension-less camera blobs when browser supplies a valid image/document MIME type
  if (!ext && DIRECT_IMAGE_OR_DOC_MIMES.has(mime)) {
    return cb(null, true);
  }

  if (!ALLOWED_BILLING_EXTENSIONS.includes(ext)) {
    return cb(
      new AppError(
        'Unsupported file format. Only JPG, JPEG, PNG, PDF, and DOCX files are allowed.',
        400
      ),
      false
    );
  }

  const validMimes = MIME_BY_EXTENSION[ext] || [];
  if (mime && !validMimes.includes(mime)) {
    return cb(
      new AppError(
        'File MIME type does not match extension. Only valid JPG, PNG, PDF, and DOCX files are allowed.',
        400
      ),
      false
    );
  }

  return cb(null, true);
}

export const billingUpload = multer({
  storage,
  limits: {
    fileSize: MAX_BILLING_UPLOAD_BYTES,
  },
  fileFilter: billingFileFilter,
});

export default billingUpload;

