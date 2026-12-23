import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import * as xlsx from 'xlsx';
import { deflateRawSync } from 'node:zlib';
import { createApp } from '../src/app.js';
import { generateJWT } from '../src/services/auth.service.js';
import { guestService } from '../src/services/guest.service.js';
import { MAX_IMPORT_ROWS, readSpreadsheetRows } from '../src/utils/spreadsheet.js';

vi.mock('../src/middleware/rbac.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  requireEventAdmin: (req: { eventAccess?: object }, _res: unknown, next: () => void) => {
    req.eventAccess = { eventId: 10, userId: 1, role: 'admin' };
    next();
  },
  requireEventFeature: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

function workbook(rows: object[], bookType: 'xlsx' | 'xls' = 'xlsx'): Buffer {
  const book = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(book, xlsx.utils.json_to_sheet(rows), 'Convidados');
  return xlsx.write(book, { type: 'buffer', bookType, compression: true });
}

const guests = (total: number) =>
  Array.from({ length: total }, (_, i) => ({ Nome: `Convidado ${i}`, Email: `c${i}@teste.com` }));

/** Single-entry zip whose headers declare `declaredSize`, whatever the real size is. */
function zip(content: Buffer, declaredSize: number): Buffer {
  const name = Buffer.from('xl/worksheets/sheet1.xml');
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(declaredSize, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(declaredSize, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

describe('Leitura segura da planilha de convidados', () => {
  it.each(['xlsx', 'xls'] as const)('lê .%s', (type) => {
    const rows = readSpreadsheetRows(workbook(guests(3), type), `lista.${type}`);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toEqual({ Nome: 'Convidado 2', Email: 'c2@teste.com' });
  });

  it('lê CSV em UTF-8 com BOM, com acentos e extensão maiúscula', () => {
    const rows = readSpreadsheetRows(Buffer.from('\uFEFFNome,Observações\nJoão,Mesa 1\n'), 'LISTA.CSV');
    expect(rows).toEqual([{ Nome: 'João', Observações: 'Mesa 1' }]);
  });

  it('lê os modelos gerados pelo próprio sistema', () => {
    for (const format of ['xlsx', 'csv'] as const) {
      const template = guestService.buildImportTemplate(format);
      const rows = readSpreadsheetRows(Buffer.from(template.buffer), template.filename);
      expect(rows[0]).toHaveProperty('Nome', 'Maria Silva');
      expect(rows[0]).toHaveProperty('Observações');
    }
  });

  it('aceita o limite exato de linhas e recusa uma a mais', () => {
    expect(readSpreadsheetRows(workbook(guests(MAX_IMPORT_ROWS)), 'a.xlsx')).toHaveLength(MAX_IMPORT_ROWS);
    expect(() => readSpreadsheetRows(workbook(guests(MAX_IMPORT_ROWS + 1)), 'a.xlsx')).toThrow(/limite de 5000/);
  });

  it.each(['csv', 'xlsx'] as const)('não descarta em silêncio linhas após muitas vazias (%s)', (type) => {
    let file: Buffer;
    if (type === 'csv') {
      file = Buffer.from(`Nome\nAna\n${'\n'.repeat(25000)}Bia\n`);
    } else {
      const sheet = xlsx.utils.aoa_to_sheet([['Nome'], ['Ana']]);
      xlsx.utils.sheet_add_aoa(sheet, [['Bia']], { origin: 'A25000' });
      const book = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(book, sheet, 'A');
      file = xlsx.write(book, { type: 'buffer', bookType: 'xlsx' });
    }
    expect(() => readSpreadsheetRows(file, `a.${type}`)).toThrow(/limite de 5000/);
  });

  it('recusa conteúdo que não corresponde à extensão', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
    for (const name of ['a.xlsx', 'a.xls', 'a.csv']) {
      expect(() => readSpreadsheetRows(png, name)).toThrow(/Formato de arquivo inválido/);
    }
    expect(() => readSpreadsheetRows(workbook(guests(1)), 'a.csv')).toThrow(/Formato de arquivo inválido/);
  });

  it('recusa zip bomb mesmo com tamanho declarado falso', () => {
    const bomb = zip(Buffer.alloc(60 * 1024 * 1024), 100);
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(() => readSpreadsheetRows(bomb, 'a.xlsx')).toThrow(/descompactada/);
  });

  it('recusa xlsx corrompido', () => {
    const file = workbook(guests(5));
    expect(() => readSpreadsheetRows(file.subarray(0, file.length / 2), 'a.xlsx')).toThrow(/ilegível/);
  });
});

describe('POST /api/events/:id/guests/import', () => {
  const app = createApp();
  const token = generateJWT({ id: 1, email: 'admin@evento.com', name: 'Admin', role: 'user' });
  const send = (file: Buffer, filename: string) =>
    request(app)
      .post('/api/events/10/guests/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', file, filename);

  beforeEach(() => {
    vi.spyOn(guestService, 'importGuests');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recusa extensão não permitida antes de processar', async () => {
    const res = await send(Buffer.from('MZ'), 'virus.exe');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/CSV ou XLSX/);
    expect(guestService.importGuests).not.toHaveBeenCalled();
  });

  it('responde 400 para conteúdo falso e para linhas demais', async () => {
    const fake = await send(Buffer.from('não é planilha'), 'lista.xlsx');
    expect(fake.status).toBe(400);
    const tooMany = await send(workbook(guests(MAX_IMPORT_ROWS + 1)), 'lista.xlsx');
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error).toMatch(/limite de 5000/);
  });

  it('informa o limite correto de 15MB', async () => {
    const res = await send(Buffer.alloc(15 * 1024 * 1024 + 1, 'a'), 'lista.csv');
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('15MB');
  });
});
