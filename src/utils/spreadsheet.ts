import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import * as xlsx from 'xlsx';

/** Maximum number of guests accepted in a single import. */
export const MAX_IMPORT_ROWS = 5000;

const ALLOWED_EXTENSIONS = ['.csv', '.xlsx', '.xls'];
// Physical rows read from the sheet. Leaves room for blank rows between guests.
const MAX_SHEET_ROWS = 20000;
const MAX_SHEET_COLUMNS = 100;
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;

const XLS_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_CENTRAL_ENTRY = 0x02014b50;
const ZIP_LOCAL_ENTRY = 0x04034b50;
const ZIP_END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

const INVALID_FORMAT = 'Formato de arquivo inválido. Envie uma planilha CSV ou XLSX.';
const UNREADABLE = 'A planilha enviada está vazia ou ilegível.';
const TOO_MANY_ROWS = `A planilha excede o limite de ${MAX_IMPORT_ROWS} convidados por importação. Divida o arquivo em partes menores.`;
const TOO_LARGE = 'A planilha excede o tamanho máximo permitido depois de descompactada.';

export class SpreadsheetError extends Error {
  readonly statusCode = 400;
}

export function assertSpreadsheetFilename(filename: string): void {
  if (!ALLOWED_EXTENSIONS.includes(path.extname(filename).toLowerCase())) {
    throw new SpreadsheetError(INVALID_FORMAT);
  }
}

/** The extension is chosen by the sender, so the content has to match it. */
function assertContentMatchesExtension(buffer: Buffer, filename: string): void {
  assertSpreadsheetFilename(filename);
  const extension = path.extname(filename).toLowerCase();
  const isZip = buffer.subarray(0, 4).equals(ZIP_SIGNATURE);
  const isXls = buffer.subarray(0, 8).equals(XLS_SIGNATURE);

  let isValid: boolean;
  if (extension === '.xlsx') {
    isValid = isZip;
  } else if (extension === '.xls') {
    isValid = isXls;
  } else {
    // Excel's "Unicode text" is UTF-16, the only text format where NUL bytes are expected
    const isUtf16 = buffer.length >= 2 && [0xfeff, 0xfffe].includes(buffer.readUInt16BE(0));
    isValid = !isZip && !isXls && (isUtf16 || !buffer.includes(0));
  }
  if (!isValid) throw new SpreadsheetError(INVALID_FORMAT);
}

/**
 * Rejects zip bombs. The sizes declared in the file can be forged, so every entry is actually
 * inflated, stopping as soon as the total passes the limit.
 */
function assertUncompressedSize(buffer: Buffer): void {
  let remaining = MAX_UNCOMPRESSED_BYTES;
  try {
    const end = buffer.lastIndexOf(ZIP_END_SIGNATURE);
    if (end < 0) throw new SpreadsheetError(UNREADABLE);
    const entries = buffer.readUInt16LE(end + 10);
    if (entries > MAX_ZIP_ENTRIES) throw new SpreadsheetError(TOO_LARGE);

    let offset = buffer.readUInt32LE(end + 16);
    for (let i = 0; i < entries; i += 1) {
      if (buffer.readUInt32LE(offset) !== ZIP_CENTRAL_ENTRY) throw new SpreadsheetError(UNREADABLE);
      const compressedSize = buffer.readUInt32LE(offset + 20);
      const local = buffer.readUInt32LE(offset + 42);
      if (buffer.readUInt32LE(local) !== ZIP_LOCAL_ENTRY) throw new SpreadsheetError(UNREADABLE);
      const isStored = buffer.readUInt16LE(local + 8) === 0;
      const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);

      remaining -= isStored
        ? compressedSize
        : inflateRawSync(buffer.subarray(dataStart), { maxOutputLength: Math.max(remaining, 1) }).length;
      if (remaining < 0) throw new SpreadsheetError(TOO_LARGE);

      offset +=
        46 +
        buffer.readUInt16LE(offset + 28) +
        buffer.readUInt16LE(offset + 30) +
        buffer.readUInt16LE(offset + 32);
    }
  } catch (error) {
    if (error instanceof SpreadsheetError) throw error;
    const isTooLarge = (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
    throw new SpreadsheetError(isTooLarge ? TOO_LARGE : UNREADABLE);
  }
}

/** SheetJS does not report when it cuts a CSV, so long files are rejected before parsing. */
function assertCsvLineCount(buffer: Buffer): void {
  let lf = 0;
  let cr = 0;
  for (const byte of buffer) {
    if (byte === 0x0a) lf += 1;
    else if (byte === 0x0d) cr += 1;
  }
  if (Math.max(lf, cr) >= MAX_SHEET_ROWS) throw new SpreadsheetError(TOO_MANY_ROWS);
}

/** Reads the first sheet of an uploaded CSV/XLSX/XLS, enforcing type, size and row limits. */
export function readSpreadsheetRows(buffer: Buffer, filename: string): Record<string, any>[] {
  assertContentMatchesExtension(buffer, filename);
  const extension = path.extname(filename).toLowerCase();
  if (extension === '.xlsx') assertUncompressedSize(buffer);
  if (extension === '.csv') assertCsvLineCount(buffer);

  let sheet: xlsx.WorkSheet | undefined;
  try {
    const workbook = xlsx.read(buffer, {
      type: 'buffer',
      sheets: 0,
      sheetRows: MAX_SHEET_ROWS,
      cellFormula: false,
      cellHTML: false,
    });
    sheet = workbook.Sheets[workbook.SheetNames[0]];
  } catch {
    throw new SpreadsheetError(UNREADABLE);
  }
  if (!sheet) throw new SpreadsheetError(UNREADABLE);
  if (!sheet['!ref']) return [];

  // "!fullref" is only set when sheetRows cut the sheet: never drop the remaining guests silently
  const fullRef = sheet['!fullref'] as string | undefined;
  if (fullRef && xlsx.utils.decode_range(fullRef).e.r >= MAX_SHEET_ROWS) {
    throw new SpreadsheetError(TOO_MANY_ROWS);
  }

  const range = xlsx.utils.decode_range(sheet['!ref']);
  range.e.c = Math.min(range.e.c, range.s.c + MAX_SHEET_COLUMNS - 1);
  range.e.r = Math.min(range.e.r, MAX_SHEET_ROWS - 1);

  const rows = xlsx.utils.sheet_to_json<Record<string, any>>(sheet, { range });
  if (rows.length > MAX_IMPORT_ROWS) throw new SpreadsheetError(TOO_MANY_ROWS);
  return rows;
}
