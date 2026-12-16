import path from 'path';
import OpenAI from 'openai';
import mammoth from 'mammoth';
import { AppError } from '../utils/AppError.js';

const IMAGE_EXTRACTION_PROMPT =
  "You are a billing assistant. Extract the item names and their quantities from this image. Format the output as a plain text list where each line is 'ItemName quantity'. If no quantity is written for an item, do NOT add a number. Example output: 'CPVC Pipe 2\nWater Tank'.";

const DOCUMENT_EXTRACTION_PROMPT =
  "You are a billing assistant. Extract the item names and their quantities from this document text. Format the output as a plain text list where each line is 'ItemName quantity'. If no quantity is written for an item, do NOT add a number. Example output: 'CPVC Pipe 2\nWater Tank'.";

const MAX_DOCUMENT_TEXT_CHARS = 12000;

function resolveFileCategory(file) {
  const ext = path.extname(file?.originalname || '').toLowerCase();
  const mime = String(file?.mimetype || '').toLowerCase();

  if (
    mime === 'image/png' ||
    mime === 'image/x-png' ||
    mime === 'image/jpeg' ||
    mime === 'image/jpg' ||
    mime === 'image/pjpeg' ||
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg'
  ) {
    const resolvedMime =
      mime === 'image/png' || mime === 'image/x-png' || ext === '.png'
        ? 'image/png'
        : 'image/jpeg';
    return { kind: 'image', mimeType: resolvedMime };
  }
  if (mime === 'application/pdf' || mime === 'application/x-pdf' || ext === '.pdf') {
    return { kind: 'pdf', mimeType: 'application/pdf' };
  }
  if (
    ext === '.docx' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return {
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
  }

  throw new AppError(
    'Unsupported file format. Only JPG, JPEG, PNG, PDF, and DOCX files are allowed.',
    400
  );
}

function coerceMessageContentToString(rawOutput) {
  if (typeof rawOutput === 'string') {
    return rawOutput;
  }
  if (Array.isArray(rawOutput)) {
    return rawOutput
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function normalizeExtractedItemsText(rawOutput) {
  let cleaned = coerceMessageContentToString(rawOutput).trim();
  cleaned = cleaned.replace(/^```(?:text|txt|markdown)?\s*/i, '').replace(/```$/i, '').trim();

  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith('"') && cleaned.endsWith('"'))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (
    !cleaned ||
    /^(?:none|no items(?: found| visible| detected| listed)?\.?|nothing found\.?|n\/a)$/i.test(
      cleaned
    )
  ) {
    throw new AppError('Could not find any readable billing items in the uploaded file.', 400);
  }

  return cleaned;
}

async function defaultPdfExtractor(buffer) {
  const { extractText } = await import('unpdf');
  const input = Buffer.isBuffer(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : buffer;
  const pdfData = await extractText(input, { mergePages: true });
  if (Array.isArray(pdfData?.text)) {
    return pdfData.text.join('\n');
  }
  return pdfData?.text || '';
}

async function defaultDocxExtractor(buffer) {
  const result = await mammoth.extractRawText({ buffer });
  return result?.value || '';
}

function defaultOpenAIClientFactory() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    throw new AppError(
      'OpenAI API key is missing on the server. Set OPENAI_API_KEY in backend .env.',
      503
    );
  }
  return new OpenAI({ apiKey: String(apiKey).trim() });
}

function mapOpenAIError(err) {
  if (err instanceof AppError) return err;
  const status = err?.status || err?.response?.status;
  const code = String(err?.code || '').toLowerCase();
  if (status === 401 || code === 'invalid_api_key') {
    return new AppError(
      'OpenAI API key is invalid or unauthorized. Please verify OPENAI_API_KEY.',
      502
    );
  }
  if (status === 429 || code === 'insufficient_quota' || code === 'rate_limit_exceeded') {
    return new AppError(
      'OpenAI quota or rate limit exceeded. Please try again shortly or check billing.',
      429
    );
  }
  if (status === 400 || status === 404) {
    return new AppError(
      err?.message || 'OpenAI model could not process the uploaded file.',
      400
    );
  }
  return new AppError(
    err?.message ? `OpenAI extraction failed: ${err.message}` : 'OpenAI extraction failed.',
    502
  );
}

/**
 * Factory supporting dependency injection in automated tests.
 */
export function createAIExtractionService({
  getOpenAIClient = defaultOpenAIClientFactory,
  extractPdfText = defaultPdfExtractor,
  extractDocxText = defaultDocxExtractor,
  getModel = () => String(process.env.OPENAI_MODEL || 'gpt-6-luna').trim() || 'gpt-6-luna',
} = {}) {
  return {
    async extractItemsTextFromFile(file) {
      if (!file || !file.buffer || file.buffer.length === 0) {
        throw new AppError('Uploaded file is empty or missing.', 400);
      }

      const { kind, mimeType } = resolveFileCategory(file);
      const model = getModel();
      const client = getOpenAIClient();

      let messages;
      if (kind === 'image') {
        const base64Data = file.buffer.toString('base64');
        const dataUrl = `data:${mimeType};base64,${base64Data}`;
        messages = [
          {
            role: 'user',
            content: [
              { type: 'text', text: IMAGE_EXTRACTION_PROMPT },
              {
                type: 'image_url',
                image_url: {
                  url: dataUrl,
                  detail: 'high',
                },
              },
            ],
          },
        ];
      } else {
        const rawText =
          kind === 'pdf'
            ? await extractPdfText(file.buffer)
            : await extractDocxText(file.buffer);
        const trimmedRaw = String(rawText || '').trim();
        if (!trimmedRaw) {
          throw new AppError(
            `No readable text found in the uploaded ${kind.toUpperCase()} document.`,
            400
          );
        }

        const clipped = trimmedRaw.slice(0, MAX_DOCUMENT_TEXT_CHARS);
        messages = [
          {
            role: 'user',
            content: `${DOCUMENT_EXTRACTION_PROMPT}\n\nDocument text:\n${clipped}`,
          },
        ];
      }

      try {
        const completion = await client.chat.completions.create({
          model,
          messages,
        });

        const rawContent = completion?.choices?.[0]?.message?.content;
        return normalizeExtractedItemsText(rawContent);
      } catch (err) {
        throw mapOpenAIError(err);
      }
    },
  };
}

const aiExtractionService = createAIExtractionService();
export default aiExtractionService;

