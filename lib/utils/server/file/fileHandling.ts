import { checkLibreOfficeInput } from '@/lib/services/documents/render/libreOfficeInputs';
import { RenderLane } from '@/lib/services/documents/render/renderQueue';
import { getRenderService } from '@/lib/services/documents/render/renderService';

import {
  perfLog,
  sanitizeForLog,
} from '@/lib/utils/server/log/logSanitization';

import { getPdfPageCount } from './pdfUtils';
import { hasUsablePdfText } from './textQuality';

import {
  requiresContentValidation,
  validateDocumentContent,
} from '@/lib/constants/fileLimits';
import { execFile, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import { lookup } from 'mime-types';
import os from 'os';
import path from 'path';
import { performance } from 'perf_hooks';
import { promisify } from 'util';

export { looksLikeGarbledText } from './textQuality';

const execFileAsync = promisify(execFile);

/**
 * Converter execution options applied to every external-tool invocation
 * (pandoc, pdftotext, ssconvert, libreoffice). Bounds wall-clock and output
 * buffer so a malformed input cannot pin a worker indefinitely or exhaust
 * memory with unbounded stdout. The timeout matches the outer
 * ChatPipeline.EXECUTION_TIMEOUT_MS so legitimate large conversions don't
 * fail here when they would otherwise succeed at the pipeline level.
 */
export const CONVERTER_EXEC_OPTS = {
  timeout: 180_000,
  killSignal: 'SIGKILL' as const,
  maxBuffer: 100 * 1024 * 1024,
};

/**
 * Per-call extraction options. `signal` is forwarded to every external
 * converter spawned for the document, so a caller that gives up on a
 * conversion (the M365 index job's time box, for instance) actually kills
 * the pandoc/LibreOffice/ssconvert child instead of leaving it running
 * until CONVERTER_EXEC_OPTS.timeout.
 */
export interface ExtractionOptions {
  signal?: AbortSignal;
}

function execOpts(options?: ExtractionOptions) {
  return options?.signal
    ? { ...CONVERTER_EXEC_OPTS, signal: options.signal }
    : CONVERTER_EXEC_OPTS;
}

/**
 * Upper bound on extracted text size across every converter path.
 * Decompressed CSV from an XLSX can balloon orders of magnitude past the
 * compressed upload limit; this prevents unbounded string growth.
 */
const MAX_EXTRACTED_TEXT_BYTES = 20 * 1024 * 1024;

/**
 * Configure pdfjs-dist for server-side use.
 * Uses the legacy build which has better Node.js compatibility
 * (avoids DOMMatrix and other browser-only dependencies).
 *
 * Must be done before any PDF operations.
 */
async function configurePdfJs(): Promise<typeof import('pdfjs-dist')> {
  // Use legacy build for better Node.js compatibility
  // The standard build requires DOMMatrix and other browser APIs
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');

  // Keep the legacy build's default worker URL. Node uses a fake worker,
  // but still needs that module path to load the parser implementation.

  return pdfjsLib as unknown as typeof import('pdfjs-dist');
}

async function retryRemoveFile(
  filePath: string,
  maxRetries = 3,
): Promise<void> {
  const delay = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      await fs.promises.unlink(filePath);
      console.log(`Successfully removed file: ${filePath}`);
      return;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        console.log(`File not found, considered as removed: ${filePath}`);
        return;
      }
      if (attempt === maxRetries - 1) {
        console.warn(
          `Failed to remove file after ${maxRetries} attempts: ${filePath}`,
        );
        return;
      }
      console.warn(`Attempt ${attempt + 1} to remove file failed. Retrying...`);
      await delay(Math.pow(2, attempt) * 1000); // Exponential backoff: 1s, 2s, 4s
    }
  }
}

export async function removeTempDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    console.warn(
      `[fileHandling] Failed to remove temp dir ${dir}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

function buildTempFilePath(originalFilename: string): string {
  // Derive a safe temp file path. Preserve only the extension from the
  // user-supplied filename so downstream format detection (MIME lookup,
  // `.endsWith('.xlsx')` checks, pandoc output naming) still works. The
  // rest of the filename is replaced with a random UUID to close
  // path-traversal and shell-injection vectors via `file.name`.
  const ext = path.extname(originalFilename || '');
  return path.join(os.tmpdir(), `${randomUUID()}${ext}`);
}

function truncateToBudget(text: string): string {
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength <= MAX_EXTRACTED_TEXT_BYTES) return text;
  // Truncate from the end in UTF-8 safe units. `Buffer.from(text).slice()` on
  // byte count may split a codepoint; decode with fatal=false to drop the
  // trailing partial char.
  const buf = Buffer.from(text, 'utf8').subarray(0, MAX_EXTRACTED_TEXT_BYTES);
  const truncated = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  const mb = Math.round(MAX_EXTRACTED_TEXT_BYTES / (1024 * 1024));
  return `${truncated}\n\n[… truncated at ${mb}MB …]\n`;
}

/**
 * Converts a file using Pandoc.
 *
 * @param {string} inputPath - The path of the input file.
 * @param {string} outputFormat - The desired output format.
 * @returns {Promise<string>} - A promise that resolves to the converted file content.
 * @throws {Error} - If there was an error converting the file.
 */
export async function convertWithPandoc(
  inputPath: string,
  outputFormat: string,
  options?: ExtractionOptions & {
    /** Extra pandoc arguments (e.g. an explicit `-f html`). */
    args?: string[];
  },
): Promise<string> {
  const outputPath = `${inputPath}.${outputFormat}`;
  const perfStart = performance.now();

  try {
    await execFileAsync(
      'pandoc',
      [inputPath, ...(options?.args ?? []), '-o', outputPath],
      execOpts(options),
    );
    const stdout = await fs.promises.readFile(outputPath, 'utf8');
    console.log(
      `[Perf] convertWithPandoc: ${(performance.now() - perfStart).toFixed(1)}ms`,
    );
    return truncateToBudget(stdout);
  } catch (error) {
    console.error(`Error converting file with Pandoc: ${error}`);
    throw error;
  } finally {
    // Clean up temporary files
    retryRemoveFile(inputPath).catch((error) => {
      console.error(`Failed to remove temporary file ${inputPath}:`, error);
    });
    retryRemoveFile(outputPath).catch((error) => {
      console.error(`Failed to remove temporary file ${outputPath}:`, error);
    });
  }
}

/**
 * Extract text from PDF using pdfjs-dist library.
 * Works server-side without browser dependencies.
 * More forgiving of malformed PDFs than CLI tools.
 *
 * @param filePath - Path to the PDF file
 * @returns Extracted text content
 */
async function extractTextWithPdfJs(filePath: string): Promise<string> {
  const pdfjsLib = await configurePdfJs();

  // Read file as Buffer and convert to ArrayBuffer
  const data = await fs.promises.readFile(filePath);
  const arrayBuffer = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  );

  // Load PDF document
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  try {
    const pdf = await loadingTask.promise;
    const textContents: string[] = [];

    // Extract text from each page
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();

      // Join text items with spaces, preserving structure
      // TextItem has 'str', TextMarkedContent does not
      const pageText = textContent.items
        .map((item) => ('str' in item ? (item as { str: string }).str : ''))
        .filter(Boolean)
        .join(' ');

      if (pageText.trim()) {
        textContents.push(`--- Page ${pageNum} ---\n${pageText}`);
      }
    }

    return textContents.join('\n\n');
  } finally {
    await loadingTask.destroy();
  }
}

/**
 * Every PDF extractor ran and none produced usable text: the document has
 * no text layer (scanned/image-only) or its fonts carry no Unicode
 * mapping. The structure is fine, so re-running extractors cannot help —
 * only OCR can. Indexers map this to `noText`; uploads still surface it
 * as an error, just a specific one.
 */
export class NoExtractableTextError extends Error {
  constructor(
    message = 'The PDF contains no extractable text (scanned or image-only?)',
  ) {
    super(message);
    this.name = 'NoExtractableTextError';
  }
}

/**
 * Every PDF extractor THREW. The message names each cause so an
 * encrypted or corrupt file is distinguishable from a scan.
 */
export class PdfExtractionError extends Error {
  constructor(readonly causes: string[]) {
    super(`Failed to extract text from PDF (${causes.join('; ')})`);
    this.name = 'PdfExtractionError';
  }
}

/**
 * Number of pages in a PDF held in memory — pdfjs first (no temp file),
 * `pdfinfo` as the fallback when pdfjs refuses the structure.
 */
export async function countPdfPages(
  buffer: Buffer,
  options?: ExtractionOptions,
): Promise<number> {
  try {
    const pdfjsLib = await configurePdfJs();
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer) });
    try {
      const pdf = await loadingTask.promise;
      return pdf.numPages;
    } finally {
      await loadingTask.destroy();
    }
  } catch (pdfjsError) {
    console.warn(
      '[countPdfPages] pdfjs failed, trying pdfinfo:',
      pdfjsError instanceof Error ? pdfjsError.message : pdfjsError,
    );
  }
  // Piped over stdin (`pdfinfo -`): the bytes came off the network and never
  // need to touch the filesystem for a page count.
  const { stdout } = await execWithStdin('pdfinfo', ['-'], buffer, options);
  const match = /^Pages:\s+(\d+)/m.exec(stdout);
  if (!match) throw new Error('pdfinfo reported no page count');
  return Number(match[1]);
}

/**
 * Runs a converter that accepts its input on stdin, with the same timeout,
 * kill signal and output cap as the file-based converters. Non-zero exit
 * rejects with the tool's stderr (trimmed).
 */
function execWithStdin(
  cmd: string,
  args: readonly string[],
  input: Buffer,
  options?: ExtractionOptions,
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: CONVERTER_EXEC_OPTS.timeout,
      killSignal: CONVERTER_EXEC_OPTS.killSignal,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > CONVERTER_EXEC_OPTS.maxBuffer) {
        child.kill(CONVERTER_EXEC_OPTS.killSignal);
        reject(new Error(`${cmd} output exceeded the size cap`));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout: Buffer.concat(out).toString('utf8') });
      } else {
        reject(
          new Error(
            `${cmd} exited with ${code ?? 'signal'}: ${Buffer.concat(err)
              .toString('utf8')
              .trim()
              .slice(0, 300)}`,
          ),
        );
      }
    });
    // The tool may exit before consuming all input (EPIPE) — the close
    // handler already reports the outcome.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

/**
 * Re-distills a structurally damaged PDF (broken xref, odd incremental
 * updates from signing tools) into a clean one with Ghostscript, so
 * pdftotext can read it. Returns the repaired file's path; the caller
 * removes it.
 */
async function repairPdfWithGhostscript(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string> {
  const outputPath = buildTempFilePath('repaired.pdf');
  await execFileAsync(
    'gs',
    [
      '-o',
      outputPath,
      '-sDEVICE=pdfwrite',
      '-dNOPAUSE',
      '-dBATCH',
      '-dQUIET',
      inputPath,
    ],
    execOpts(options),
  );
  return outputPath;
}

/**
 * Extract text from PDF using pdftotext CLI tool (poppler-utils).
 * Used as fallback when pdfjs-dist fails.
 *
 * @param inputPath - Path to the PDF file
 * @returns Extracted text content
 */
async function extractTextWithPdfToTextCli(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string> {
  const { stdout } = await execFileAsync(
    'pdftotext',
    [inputPath, '-'],
    execOpts(options),
  );
  return stdout;
}

/**
 * Extracts a PDF's text page by page, keeping line and paragraph breaks.
 *
 * Uses `pdftotext`, whose plain mode emits text in reading order with a form
 * feed after every page. Unlike `pdfToText` this returns one entry for EVERY
 * page (empty string for a page without text), so index `n - 1` is always
 * page `n` and two renditions of the same document line up page for page.
 *
 * @param inputPath - Path to the PDF on disk.
 * @param options - Optional abort signal for the converter process.
 * @returns One string per page, in page order.
 * @throws Error when `pdftotext` is missing, times out, or rejects the file.
 */
export async function extractPdfPageTexts(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string[]> {
  const stdout = await extractTextWithPdfToTextCli(inputPath, options);
  const pages = stdout.split('\f');
  // pdftotext terminates the last page with a form feed, which leaves one
  // empty trailing entry that is not a page.
  if (pages.length > 1 && pages[pages.length - 1].trim() === '') pages.pop();
  return pages.map((page) => page.trim());
}

/**
 * Extract text from a PDF: pdfjs-dist (most tolerant of malformed files),
 * then pdftotext, then — only when an extractor actually THREW, i.e. the
 * structure is suspect — a Ghostscript re-distill followed by pdftotext
 * again. Output passes a quality gate so glyph-id gibberish is not
 * mistaken for text.
 *
 * Outcomes:
 * - usable text → returned (budget-truncated)
 * - every extractor ran but found nothing → {@link NoExtractableTextError}
 *   (a scan; repair is pointless, OCR is the only fix — so Ghostscript is
 *   deliberately NOT run for the empty-but-well-formed case)
 * - every extractor threw → {@link PdfExtractionError} naming each cause
 */
async function pdfToText(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string> {
  const perfStart = performance.now();
  const causes: string[] = [];
  let sawNoText = false;
  const describe = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

  // Try pdfjs-dist first (more robust for malformed PDFs)
  try {
    const perfPdfjsStart = performance.now();
    const text = await extractTextWithPdfJs(inputPath);
    console.log(
      `[Perf] extractTextWithPdfJs: ${(performance.now() - perfPdfjsStart).toFixed(1)}ms`,
    );
    if (hasUsablePdfText(text)) {
      console.log('[pdfToText] Successfully extracted with pdfjs-dist');
      console.log(
        `[Perf] pdfToText (pdfjs-dist): ${(performance.now() - perfStart).toFixed(1)}ms`,
      );
      return truncateToBudget(text);
    }
    sawNoText = true;
    console.warn(
      `[pdfToText] pdfjs-dist returned ${text.trim() ? 'garbled' : 'empty'} text, trying CLI fallback`,
    );
  } catch (pdfjsError) {
    causes.push(`pdfjs: ${describe(pdfjsError)}`);
    console.warn(
      '[pdfToText] pdfjs-dist failed, trying pdftotext CLI:',
      describe(pdfjsError),
    );
  }

  // Fallback to pdftotext CLI
  try {
    const perfCliStart = performance.now();
    const stdout = await extractTextWithPdfToTextCli(inputPath, options);
    console.log(
      `[Perf] extractTextWithPdfToTextCli: ${(performance.now() - perfCliStart).toFixed(1)}ms`,
    );
    if (hasUsablePdfText(stdout)) {
      console.log('[pdfToText] Successfully extracted with pdftotext CLI');
      console.log(
        `[Perf] pdfToText (CLI fallback): ${(performance.now() - perfStart).toFixed(1)}ms`,
      );
      return truncateToBudget(stdout);
    }
    sawNoText = true;
    console.warn(
      `[pdfToText] pdftotext CLI returned ${stdout.trim() ? 'garbled' : 'empty'} text`,
    );
  } catch (cliError) {
    causes.push(`pdftotext: ${describe(cliError)}`);
    console.warn('[pdfToText] pdftotext CLI also failed:', describe(cliError));
  }

  // Structure suspect (something threw): re-distill and read again. A
  // well-formed PDF that simply has no text layer skips this — Ghostscript
  // cannot invent a text layer, and running it on every scan is wasted CPU.
  if (causes.length > 0) {
    let repairedPath: string | undefined;
    try {
      const perfRepairStart = performance.now();
      repairedPath = await repairPdfWithGhostscript(inputPath, options);
      const stdout = await extractTextWithPdfToTextCli(repairedPath, options);
      console.log(
        `[Perf] ghostscript repair + pdftotext: ${(performance.now() - perfRepairStart).toFixed(1)}ms`,
      );
      if (hasUsablePdfText(stdout)) {
        console.log(
          '[pdfToText] Successfully extracted after Ghostscript repair',
        );
        return truncateToBudget(stdout);
      }
      sawNoText = true;
      console.warn('[pdfToText] repaired PDF still has no usable text');
    } catch (repairError) {
      causes.push(
        `${repairedPath ? 'pdftotext (after repair)' : 'ghostscript'}: ${describe(repairError)}`,
      );
      console.warn(
        '[pdfToText] Ghostscript repair path failed:',
        describe(repairError),
      );
    } finally {
      if (repairedPath) await retryRemoveFile(repairedPath, 1);
    }
  }

  if (sawNoText) {
    throw new NoExtractableTextError(
      causes.length > 0
        ? `The PDF contains no extractable text (scanned or image-only?); also: ${causes.join('; ')}`
        : undefined,
    );
  }
  throw new PdfExtractionError(causes);
}

/**
 * Reads real sheet names from an XLSX via `ssconvert --list-sheets`.
 * Output is one sheet name per line, preceded by a header line we filter.
 * Sheet order in the output matches workbook order, which is what
 * `--export-file-per-sheet` uses to index its numbered outputs.
 */
async function listXlsxSheets(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'ssconvert',
      ['--list-sheets', inputPath],
      execOpts(options),
    );
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^Sheet names? in /i.test(line));
  } catch (error) {
    console.warn(
      '[xlsxToText] ssconvert --list-sheets failed; falling back to numeric sheet labels:',
      error instanceof Error ? error.message : error,
    );
    return [];
  }
}

/**
 * Workbook → one labelled CSV block per sheet. ssconvert (Gnumeric) reads
 * both OOXML `.xlsx` and legacy binary `.xls`, so the same path serves
 * `application/vnd.ms-excel`.
 */
async function xlsxToText(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string> {
  const perfStart = performance.now();
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xlsx-'));
  const baseName = path.basename(inputPath, path.extname(inputPath));
  const outputPattern = path.join(tempDir, `${baseName}_.csv`);

  try {
    // Read real sheet names first so we can label the numbered ssconvert
    // outputs with actual workbook sheet names instead of ".0", ".1", ...
    const sheetNames = await listXlsxSheets(inputPath, options);

    // Convert XLSX to one CSV per sheet. Output files are named
    // `<outputPattern>.0`, `.1`, ... in workbook order.
    await execFileAsync(
      'ssconvert',
      ['--export-file-per-sheet', inputPath, outputPattern],
      execOpts(options),
    );

    const files = await fs.promises.readdir(tempDir);
    const patternPrefix = path.basename(outputPattern); // "<baseName>_.csv"
    const indexed: Array<{ index: number; file: string }> = [];
    for (const file of files) {
      if (!file.startsWith(`${patternPrefix}.`)) continue;
      const suffix = file.slice(patternPrefix.length + 1);
      const idx = Number.parseInt(suffix, 10);
      if (Number.isInteger(idx) && String(idx) === suffix) {
        indexed.push({ index: idx, file });
      }
    }
    // Numeric sort: `.2` must come before `.10`.
    indexed.sort((a, b) => a.index - b.index);

    let result = '';
    let totalBytes = 0;
    const droppedSheetNames: string[] = [];

    for (let i = 0; i < indexed.length; i++) {
      const { index, file } = indexed[i];
      const sheetName = sheetNames[index] ?? `Sheet ${index + 1}`;
      const content = await fs.promises.readFile(
        path.join(tempDir, file),
        'utf8',
      );

      const block = `\n\n--- START OF SHEET: ${sheetName} ---\n\n${content}\n\n--- END OF SHEET: ${sheetName} ---\n\n`;
      const blockBytes = Buffer.byteLength(block, 'utf8');
      if (totalBytes + blockBytes > MAX_EXTRACTED_TEXT_BYTES) {
        // Record every remaining sheet (the current one and the rest) so
        // the marker names *exactly* what the model can't see, instead of
        // just saying "N sheets truncated".
        for (let j = i; j < indexed.length; j++) {
          const { index: dropIdx } = indexed[j];
          droppedSheetNames.push(sheetNames[dropIdx] ?? `Sheet ${dropIdx + 1}`);
        }
        break;
      }
      result += block;
      totalBytes += blockBytes;
    }

    if (droppedSheetNames.length > 0) {
      const mb = Math.round(MAX_EXTRACTED_TEXT_BYTES / (1024 * 1024));
      // The downstream token estimator (countTokens) runs on this returned
      // string, so appending a clear truncation notice both keeps the
      // estimate honest about what's actually included and tells the
      // model which sheets it cannot see. Cap the listed names so a
      // workbook with hundreds of dropped sheets doesn't produce a
      // multi-kilobyte marker that itself eats into the token budget.
      const SHEET_LIST_CAP = 5;
      const visibleNames = droppedSheetNames
        .slice(0, SHEET_LIST_CAP)
        .map((n) => `"${n}"`)
        .join(', ');
      const overflow = droppedSheetNames.length - SHEET_LIST_CAP;
      const list =
        overflow > 0 ? `${visibleNames}, and ${overflow} more` : visibleNames;
      result += `\n\n[… extraction truncated at ${mb}MB; ${droppedSheetNames.length} sheet(s) not shown to the model: ${list} …]\n\n`;
    }

    console.log(
      `[Perf] xlsxToText: ${(performance.now() - perfStart).toFixed(1)}ms`,
    );
    return result;
  } finally {
    await removeTempDir(tempDir);
  }
}

/** Options for one LibreOffice conversion. */
export interface LibreOfficeConvertOptions extends ExtractionOptions {
  /**
   * What the input is (extension, no dot); the input file's own extension
   * when absent. Checked against the file's first bytes.
   */
  type?: string;
  /** Queue lane; chat and previews are `interactive` (the default). */
  lane?: RenderLane;
}

/**
 * Converts one document with LibreOffice into `format` inside `outputDir`
 * and returns the produced file's path. Goes through the render service
 * (lib/services/documents/render), so it waits for a free slot and runs
 * within the service's time and memory limits.
 *
 * @throws DocumentSignatureError when the file is not its declared type.
 * @throws RenderBusyError when the converter's queue is full.
 * @throws LibreOfficeTimeoutError, LibreOfficeFailedError on failure.
 */
export async function libreOfficeConvert(
  inputPath: string,
  format: string,
  outputDir: string,
  options?: LibreOfficeConvertOptions,
): Promise<string> {
  return getRenderService().convert({
    inputPath,
    type: options?.type ?? path.extname(inputPath).slice(1),
    convertTo: format,
    outputDir,
    lane: options?.lane ?? 'interactive',
    signal: options?.signal,
  });
}

/**
 * Which PowerPoint type an upload is, for LibreOffice's import filter: the
 * file name's extension when it names one, else the MIME type. Extraction
 * temp files do not always keep the extension.
 */
export function powerPointTypeOf(mimeType: string, lowerName: string): string {
  const extension = path.extname(lowerName).slice(1);
  if (
    ['pptx', 'pptm', 'ppsx', 'potx', 'ppt', 'pps', 'pot'].includes(extension)
  ) {
    return extension;
  }
  if (
    mimeType.startsWith(
      'application/vnd.openxmlformats-officedocument.presentationml',
    )
  ) {
    return 'pptx';
  }
  if (
    mimeType.startsWith(
      'application/vnd.ms-powerpoint.presentation.macroenabled',
    )
  ) {
    return 'pptm';
  }
  return 'ppt';
}

/**
 * PDF export of a presentation with its hidden slides: LibreOffice leaves
 * them out by default, which shifts every later page number off its slide
 * number (measured; docs/POWERPOINT_TRANSLATION.md). With them, page n of
 * the text is slide n, as the translation workflow numbers slides.
 */
export const PPT_PDF_WITH_HIDDEN_SLIDES =
  'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}';

async function pptToText(
  inputPath: string,
  type: string,
  options?: ExtractionOptions,
): Promise<string> {
  const perfStart = performance.now();
  // TODO: Possibly find a way to do this without converting to PDF first
  const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ppt-'));
  try {
    const pdfPath = await libreOfficeConvert(
      inputPath,
      PPT_PDF_WITH_HIDDEN_SLIDES,
      outputDir,
      { ...options, type },
    );
    const text = await pdfToText(pdfPath, options);
    console.log(
      `[Perf] pptToText: ${(performance.now() - perfStart).toFixed(1)}ms`,
    );
    return text;
  } catch (error) {
    console.error(
      `Error converting PPT/PPTX to PDF and extracting text: ${error}`,
    );
    throw error;
  } finally {
    await removeTempDir(outputDir);
  }
}

/**
 * Legacy binary Word (`.doc`, OLE container). Pandoc cannot read it, so
 * LibreOffice first rewrites it as `.docx`, which then takes the ordinary
 * pandoc path (structure and headings preserved). Reading the OLE bytes as
 * UTF-8 — the old fall-through — produced mojibake that looked like a
 * successful extraction.
 */
async function docToText(
  inputPath: string,
  options?: ExtractionOptions,
): Promise<string> {
  const perfStart = performance.now();
  const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'doc-'));
  try {
    const docxPath = await libreOfficeConvert(inputPath, 'docx', outputDir, {
      ...options,
      type: 'doc',
    });
    const text = await convertWithPandoc(docxPath, 'markdown', options);
    console.log(
      `[Perf] docToText: ${(performance.now() - perfStart).toFixed(1)}ms`,
    );
    return text;
  } catch (error) {
    console.error(`Error converting DOC via LibreOffice: ${error}`);
    throw error;
  } finally {
    await removeTempDir(outputDir);
  }
}

/**
 * Extensions whose container pandoc is given unchecked and whose wrong
 * container has a known meaning: a zip-based document that is a compound
 * file instead is password protected or label-encrypted. Pandoc reports
 * that only as "couldn't unpack docx container".
 */
const SIGNATURE_CHECKED_PANDOC_TYPES = ['docx', 'odt'] as const;

/**
 * Refuses a file pandoc cannot open because it is not the container its
 * type needs, with the reason, and removes it (convertWithPandoc, which
 * otherwise removes its input, never runs).
 *
 * @param filePath - The file on disk.
 * @param lowerName - Its original name, lowercased.
 * @throws DocumentSignatureError when the file is protected or is not the
 *   type its name says.
 */
async function assertPandocInput(
  filePath: string,
  lowerName: string,
): Promise<void> {
  const type = SIGNATURE_CHECKED_PANDOC_TYPES.find((extension) =>
    lowerName.endsWith(`.${extension}`),
  );
  if (!type) return;
  try {
    await checkLibreOfficeInput(filePath, type);
  } catch (error) {
    retryRemoveFile(filePath).catch(() => {});
    throw error;
  }
}

/**
 * Extracts text content from a document file on disk.
 * Handles PDF, DOCX, XLSX, PPTX, EPUB, and plain text files.
 *
 * @param filePath - Path to the file on disk
 * @param mimeType - MIME type of the file
 * @param originalFilename - Original filename (used for extension-based fallback detection)
 * @returns Extracted text content
 * @throws Error if text extraction fails
 */
export async function loadDocumentFromPath(
  filePath: string,
  mimeType: string,
  originalFilename: string,
  options?: ExtractionOptions,
): Promise<string> {
  const perfStart = performance.now();
  const lowerName = originalFilename.toLowerCase();

  let text: string;
  switch (true) {
    case mimeType.startsWith('application/pdf'):
      text = await pdfToText(filePath, options);
      break;
    case mimeType === 'application/msword' || lowerName.endsWith('.doc'):
      text = await docToText(filePath, options);
      break;
    case mimeType.startsWith(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ) ||
      mimeType.startsWith('application/rtf') ||
      mimeType.startsWith('text/rtf') ||
      mimeType.startsWith('application/vnd.oasis.opendocument.text') ||
      lowerName.endsWith('.rtf') ||
      lowerName.endsWith('.odt'):
      // Pandoc infers the input format from the file extension, which
      // buildTempFilePath preserves. Legacy binary `.doc` is handled above
      // (LibreOffice → docx → pandoc); it must never reach the raw UTF-8
      // default, which would hand back mojibake as if it were text.
      await assertPandocInput(filePath, lowerName);
      text = await convertWithPandoc(filePath, 'markdown', options);
      break;
    case mimeType.startsWith(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ) ||
      mimeType === 'application/vnd.ms-excel' ||
      lowerName.endsWith('.xlsx') ||
      lowerName.endsWith('.xls'):
      text = await xlsxToText(filePath, options);
      break;
    case mimeType.startsWith(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ) || mimeType.startsWith('application/vnd.ms-powerpoint'):
      text = await pptToText(
        filePath,
        powerPointTypeOf(mimeType.toLowerCase(), lowerName),
        options,
      );
      break;
    case mimeType.startsWith('application/epub+zip'):
      text = await convertWithPandoc(filePath, 'markdown', options);
      break;
    case mimeType.startsWith('text/html') ||
      mimeType.startsWith('application/xhtml+xml') ||
      lowerName.endsWith('.html') ||
      lowerName.endsWith('.htm') ||
      lowerName.endsWith('.xhtml'):
      // Markup → markdown: pandoc's HTML reader drops <script>/<style>
      // bodies and tags, so the model (and the search index) sees prose
      // rather than a wall of attributes. `-raw_html` keeps unknown tags
      // from being passed through verbatim.
      text = await convertWithPandoc(filePath, 'markdown', {
        ...options,
        args: ['-f', 'html', '-t', 'markdown-raw_html'],
      });
      break;
    case mimeType.startsWith('text/') ||
      mimeType.startsWith('application/csv') ||
      lowerName.endsWith('.py') ||
      lowerName.endsWith('.sql') ||
      mimeType.startsWith('application/json') ||
      lowerName.endsWith('.tex'):
    default:
      text = truncateToBudget(await fs.promises.readFile(filePath, 'utf8'));
  }

  perfLog(
    'loadDocumentFromPath total',
    perfStart,
    `${sanitizeForLog(originalFilename)} (${mimeType})`,
  );
  return text;
}

export async function loadDocument(
  file: File,
  options?: ExtractionOptions,
): Promise<string> {
  const mimeType = lookup(file.name) || 'application/octet-stream';
  const perfStart = performance.now();
  const tempFilePath = buildTempFilePath(file.name);

  // Write the file to a temporary location with secure permissions (0o600 = read/write for owner only)
  const buffer = Buffer.from(await file.arrayBuffer());
  // 'wx': create only; never write through a path something else made first.
  await fs.promises.writeFile(tempFilePath, new Uint8Array(buffer), {
    mode: 0o600,
    flag: 'wx',
  });

  const text = await loadDocumentFromPath(
    tempFilePath,
    mimeType,
    file.name,
    options,
  );

  perfLog(
    'loadDocument total',
    perfStart,
    `${sanitizeForLog(file.name)} (${mimeType})`,
  );
  return text;
}

/**
 * Result of loading and validating a document.
 */
export interface LoadDocumentResult {
  text: string;
  pageCount?: number;
}

/**
 * Loads a document and validates its content length against configured limits.
 * Throws an error if the document exceeds content limits (page count for PDFs,
 * character count for text files).
 *
 * @param file - The file to load and validate
 * @returns Promise resolving to the extracted text and optional page count
 * @throws Error if content validation fails or document cannot be loaded
 */
export async function loadDocumentWithValidation(
  file: File,
): Promise<LoadDocumentResult> {
  const mimeType = lookup(file.name) || 'application/octet-stream';
  const tempFilePath = buildTempFilePath(file.name);

  // Write the file to a temporary location with secure permissions
  const buffer = Buffer.from(await file.arrayBuffer());
  // 'wx': create only; never write through a path something else made first.
  await fs.promises.writeFile(tempFilePath, new Uint8Array(buffer), {
    mode: 0o600,
    flag: 'wx',
  });

  let text: string;
  let pageCount: number | undefined;

  // Handle PDF separately to get page count for validation
  if (mimeType.startsWith('application/pdf')) {
    // Get page count first for validation
    try {
      pageCount = await getPdfPageCount(tempFilePath);
    } catch (error) {
      console.warn(
        '[loadDocumentWithValidation] Failed to get PDF page count:',
        error,
      );
      // Continue without page count - will fall back to character validation
    }

    // Validate page count if we got it
    if (pageCount !== undefined && requiresContentValidation(file.name)) {
      const validation = validateDocumentContent(file.name, '', pageCount);
      if (!validation.valid) {
        // Clean up temp file before throwing
        retryRemoveFile(tempFilePath).catch(() => {});
        throw new Error(validation.error);
      }
    }

    // Extract text
    text = await pdfToText(tempFilePath);
  } else {
    // For non-PDF files, load the document first
    text = await loadDocument(file);
  }

  // Validate content length for text-based files
  if (requiresContentValidation(file.name)) {
    const validation = validateDocumentContent(file.name, text, pageCount);
    if (!validation.valid) {
      throw new Error(validation.error);
    }
  }

  return { text, pageCount };
}
