import { db } from '../config/database.js';
import { eventGuests, eventInvitations, EventGuest } from '../models/schema.js';
import { eq, and, or, ilike, desc, sql, ne, inArray } from 'drizzle-orm';
import { logAuditEvent } from './audit.service.js';
import * as xlsx from 'xlsx';
import { readSpreadsheetRows } from '../utils/spreadsheet.js';
import { HttpError } from '../utils/httpError.js';

export interface CreateGuestDTO {
  name: string;
  email?: string | null;
  phone?: string | null;
  category?: string;
  notes?: string | null;
  externalId?: string | null;
}

export interface UpdateGuestDTO {
  name?: string;
  email?: string | null;
  phone?: string | null;
  category?: string;
  notes?: string | null;
  externalId?: string | null;
}

export interface GuestListQuery {
  search?: string;
  category?: string;
  page?: number;
  limit?: number;
}

export interface ImportResult {
  total: number;
  imported: number;
  duplicates: number;
  errors: Array<{ row: number; reason: string }>;
}

export class GuestService {
  /**
   * Sanitizes and normalizes phone numbers (keeps only digits).
   */
  normalizePhone(phone?: string | null): string | null {
    if (!phone) return null;
    const cleaned = phone.replace(/\D/g, '');
    return cleaned.length > 0 ? cleaned : null;
  }

  /**
   * Validates guest input.
   */
  validateGuestData(data: CreateGuestDTO): void {
    for (const key of ['name', 'email', 'phone', 'category', 'notes', 'externalId'] as const) {
      const value = data[key];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        throw new Error(`O campo "${key}" do convidado é inválido.`);
      }
    }
    if (!data.name || data.name.trim().length < 2) {
      throw new Error('O nome do convidado é obrigatório (mínimo de 2 caracteres).');
    }

    if (data.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(data.email.trim())) {
        throw new Error('E-mail informado é inválido.');
      }
    }
  }

  /**
   * Checks if guest already exists in the same event by email or phone.
   */
  async findDuplicate(
    eventId: number,
    email?: string | null,
    phone?: string | null,
    excludeGuestId?: number
  ): Promise<EventGuest | null> {
    const conditions = [];

    const normEmail = email?.trim().toLowerCase();
    if (normEmail) {
      conditions.push(sql`lower(${eventGuests.email}) = ${normEmail}`);
    }

    const normPhone = this.normalizePhone(phone);
    if (normPhone) {
      conditions.push(sql`regexp_replace(${eventGuests.phone}, '\\D', '', 'g') = ${normPhone}`);
    }

    if (conditions.length === 0) return null;

    let baseQuery = db
      .select()
      .from(eventGuests)
      .where(and(eq(eventGuests.eventId, eventId), or(...conditions)));

    const rows = await baseQuery;
    const match = rows.find((r) => !excludeGuestId || r.id !== excludeGuestId);
    return match || null;
  }

  /**
   * Adds an individual guest.
   */
  async createGuest(
    eventId: number,
    userId: number,
    data: CreateGuestDTO,
    ipAddress?: string
  ): Promise<EventGuest> {
    this.validateGuestData(data);

    const normEmail = data.email ? data.email.trim().toLowerCase() : null;
    const normPhone = data.phone ? data.phone.trim() : null;

    // Check duplicate
    const duplicate = await this.findDuplicate(eventId, normEmail, normPhone);
    if (duplicate) {
      throw new HttpError(`Convidado já cadastrado neste evento com estes dados (${duplicate.name}).`, 409);
    }

    const [guest] = await db
      .insert(eventGuests)
      .values({
        eventId,
        name: data.name.trim(),
        email: normEmail,
        phone: normPhone,
        category: data.category?.trim() || 'Convidado',
        notes: data.notes?.trim() || null,
        externalId: data.externalId?.trim() || null,
      })
      .returning();

    await logAuditEvent(eventId, userId, 'GUEST_CREATE', 'event_guests', guest.id, { guestName: guest.name }, ipAddress);

    return guest;
  }

  /**
   * Lists guests with search, filters and pagination.
   */
  async listGuests(eventId: number, query: GuestListQuery) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 50));
    const offset = (page - 1) * limit;

    const whereConditions = [eq(eventGuests.eventId, eventId)];

    if (query.category) {
      whereConditions.push(eq(eventGuests.category, query.category));
    }

    if (query.search) {
      const term = `%${query.search.trim()}%`;
      whereConditions.push(
        or(
          ilike(eventGuests.name, term),
          ilike(eventGuests.email, term),
          ilike(eventGuests.phone, term)
        )!
      );
    }

    const [totalRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(eventGuests)
      .where(and(...whereConditions));

    const total = totalRow?.count || 0;

    const items = await db
      .select()
      .from(eventGuests)
      .where(and(...whereConditions))
      .orderBy(desc(eventGuests.createdAt), desc(eventGuests.id))
      .limit(limit)
      .offset(offset);

    const guestIds = items.map((g) => g.id);
    const inviteByGuest = new Map<number, { id: number; status: string }>();

    if (guestIds.length > 0) {
      const inviteRows = await db
        .select({
          id: eventInvitations.id,
          guestId: eventInvitations.guestId,
          status: eventInvitations.status,
        })
        .from(eventInvitations)
        .where(
          and(
            eq(eventInvitations.eventId, eventId),
            inArray(eventInvitations.guestId, guestIds),
            ne(eventInvitations.status, 'cancelled')
          )
        )
        .orderBy(desc(eventInvitations.id));

      for (const inv of inviteRows) {
        if (!inviteByGuest.has(inv.guestId)) {
          inviteByGuest.set(inv.guestId, { id: inv.id, status: inv.status });
        }
      }
    }

    const enrichedItems = items.map((guest) => {
      const inv = inviteByGuest.get(guest.id);
      return {
        ...guest,
        hasInvitation: Boolean(inv),
        invitationId: inv?.id ?? null,
        invitationStatus: inv?.status ?? null,
      };
    });

    return {
      items: enrichedItems,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * Updates guest details.
   */
  async updateGuest(
    guestId: number,
    userId: number,
    data: UpdateGuestDTO,
    ipAddress?: string
  ): Promise<EventGuest> {
    const [existing] = await db
      .select()
      .from(eventGuests)
      .where(eq(eventGuests.id, guestId))
      .limit(1);

    if (!existing) {
      throw new Error('Convidado não encontrado.');
    }

    for (const key of ['name', 'email', 'phone', 'category', 'notes', 'externalId'] as const) {
      const value = data[key];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        throw new Error(`O campo "${key}" do convidado é inválido.`);
      }
    }

    if (data.name !== undefined && (!data.name || data.name.trim().length < 2)) {
      throw new HttpError('O nome do convidado deve ter pelo menos 2 caracteres.', 400);
    }

    if (data.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(data.email.trim())) {
        throw new Error('E-mail informado é inválido.');
      }
    }

    const normEmail = data.email !== undefined ? (data.email ? data.email.trim().toLowerCase() : null) : existing.email;
    const normPhone = data.phone !== undefined ? (data.phone ? data.phone.trim() : null) : existing.phone;

    if (normEmail || normPhone) {
      const duplicate = await this.findDuplicate(existing.eventId, normEmail, normPhone, guestId);
      if (duplicate) {
        throw new HttpError(`Outro convidado já está cadastrado com estes dados (${duplicate.name}).`, 409);
      }
    }

    const [updated] = await db
      .update(eventGuests)
      .set({
        name: data.name !== undefined ? data.name.trim() : existing.name,
        email: normEmail,
        phone: normPhone,
        category: data.category ? data.category.trim() || existing.category : existing.category,
        notes: data.notes !== undefined ? (data.notes ? data.notes.trim() : null) : existing.notes,
        externalId: data.externalId !== undefined ? (data.externalId ? data.externalId.trim() : null) : existing.externalId,
        updatedAt: new Date(),
      })
      .where(eq(eventGuests.id, guestId))
      .returning();

    // The audit trail records that the notes changed, not what they say
    const changes = data.notes !== undefined ? { ...data, notes: '[alterado]' } : data;
    await logAuditEvent(existing.eventId, userId, 'GUEST_UPDATE', 'event_guests', guestId, { changes }, ipAddress);

    return updated;
  }

  /**
   * Deletes a guest.
   */
  async deleteGuest(eventId: number, guestId: number, userId: number, ipAddress?: string): Promise<void> {
    const [existing] = await db
      .select()
      .from(eventGuests)
      .where(and(eq(eventGuests.id, guestId), eq(eventGuests.eventId, eventId)))
      .limit(1);

    if (!existing) {
      throw new Error('Convidado não encontrado.');
    }

    await db.delete(eventGuests).where(eq(eventGuests.id, guestId));

    await logAuditEvent(existing.eventId, userId, 'GUEST_DELETE', 'event_guests', guestId, { guestName: existing.name }, ipAddress);
  }

  /**
   * Generates a sample spreadsheet (.xlsx or .csv) matching the exact columns accepted by importGuests.
   */
  buildImportTemplate(format: 'xlsx' | 'csv' = 'xlsx'): {
    buffer: Buffer;
    filename: string;
    contentType: string;
  } {
    const sampleRows = [
      {
        Nome: 'Maria Silva',
        Email: 'maria.silva@exemplo.com',
        Telefone: '11999998888',
        Categoria: 'VIP',
        Observações: 'Mesa 1 - Família',
      },
      {
        Nome: 'João Santos',
        Email: 'joao.santos@exemplo.com',
        Telefone: '11988887777',
        Categoria: 'Convidado',
        Observações: 'Sem restrições',
      },
      {
        Nome: 'Ana Costa',
        Email: 'ana.costa@exemplo.com',
        Telefone: '21977776666',
        Categoria: 'Equipe',
        Observações: 'Cerimonial',
      },
    ];

    const worksheet = xlsx.utils.json_to_sheet(sampleRows, {
      header: ['Nome', 'Email', 'Telefone', 'Categoria', 'Observações'],
    });
    worksheet['!cols'] = [
      { wch: 24 },
      { wch: 28 },
      { wch: 16 },
      { wch: 15 },
      { wch: 26 },
    ];

    if (format === 'csv') {
      const csv = xlsx.utils.sheet_to_csv(worksheet);
      return {
        buffer: Buffer.from(`\uFEFF${csv}`, 'utf8'),
        filename: 'modelo-importacao-convidados.csv',
        contentType: 'text/csv; charset=utf-8',
      };
    }

    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Convidados');
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return {
      buffer,
      filename: 'modelo-importacao-convidados.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }

  /**
   * Imports guests from a file buffer (CSV or XLSX) or array of objects.
   */
  async importGuests(
    eventId: number,
    userId: number,
    fileBuffer: Buffer,
    filename: string,
    ipAddress?: string
  ): Promise<ImportResult> {
    const rawRows = readSpreadsheetRows(fileBuffer, filename);

    if (rawRows.length === 0) {
      return { total: 0, imported: 0, duplicates: 0, errors: [] };
    }

    let imported = 0;
    let duplicates = 0;
    const errors: Array<{ row: number; reason: string }> = [];

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];
      const rowIndex = i + 2; // header is row 1

      // Flexible column name matching (case insensitive, pt/en)
      const name = row['Nome'] || row['nome'] || row['NOME'] || row['Name'] || row['name'] || row['CONVIDADO'] || row['convidado'];
      const email = row['Email'] || row['email'] || row['EMAIL'] || row['E-mail'] || row['e-mail'];
      const phone = row['Telefone'] || row['telefone'] || row['TELEFONE'] || row['Phone'] || row['phone'] || row['WhatsApp'] || row['whatsapp'] || row['Celular'];
      const category = row['Categoria'] || row['categoria'] || row['CATEGORIA'] || row['Category'] || row['category'] || 'Convidado';
      const notes = row['Observações'] || row['Observacoes'] || row['observacoes'] || row['Notas'] || row['notes'];
      const externalId = row['ID'] || row['id'] || row['Identificador'] || row['external_id'];

      if (!name || String(name).trim().length < 2) {
        errors.push({ row: rowIndex, reason: 'Nome ausente ou inválido.' });
        continue;
      }

      const guestData: CreateGuestDTO = {
        name: String(name).trim(),
        email: email ? String(email).trim().toLowerCase() : null,
        phone: phone ? String(phone).trim() : null,
        category: category ? String(category).trim() : 'Convidado',
        notes: notes ? String(notes).trim() : null,
        externalId: externalId ? String(externalId).trim() : null,
      };

      try {
        this.validateGuestData(guestData);

        const dup = await this.findDuplicate(eventId, guestData.email, guestData.phone);
        if (dup) {
          duplicates++;
          continue;
        }

        await db.insert(eventGuests).values({
          eventId,
          name: guestData.name,
          email: guestData.email,
          phone: guestData.phone,
          category: guestData.category || 'Convidado',
          notes: guestData.notes,
          externalId: guestData.externalId,
        });

        imported++;
      } catch (err: any) {
        errors.push({ row: rowIndex, reason: err.message || 'Erro ao processar linha' });
      }
    }

    await logAuditEvent(
      eventId,
      userId,
      'GUEST_IMPORT',
      'event_guests',
      undefined,
      { total: rawRows.length, imported, duplicates, errorsCount: errors.length, filename },
      ipAddress
    );

    return {
      total: rawRows.length,
      imported,
      duplicates,
      errors,
    };
  }
}

export const guestService = new GuestService();
export default guestService;

