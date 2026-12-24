import multer from 'multer';
import { DOCUMENT_TYPES, DOCX_TYPE } from '../middleware/upload.js';

// An AFS file: PDF, a picture of a page (JPG, PNG, WEBP) or a Word document.
export const AFS_FILE_TYPES = [...DOCUMENT_TYPES, DOCX_TYPE];
// Vercel takes at most 4.5 MB in one request; a bigger scan is uploaded in parts
// (each part its own file of the same year).
export const AFS_MAX_BYTES = 4 * 1024 * 1024;

export const afsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AFS_MAX_BYTES, files: 1, fields: 10 },
  fileFilter: (_req, file, callback) => {
    if (!AFS_FILE_TYPES.includes(file.mimetype)) return callback(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
    return callback(null, true);
  },
}).single('file');
