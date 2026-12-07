import sharp from 'sharp';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { db } from '../config/database.js';
import { events, photos, Photo } from '../models/schema.js';
import { logger } from '../utils/logger.js';
import { photoUrls } from '../utils/photoAccess.js';
import { planService } from './plan.service.js';
import { quotaService } from './quota.service.js';

export interface UploadResult {
  id?: number;
  originalFilename: string;
  storedFilename: string;
  storageProvider: Photo['storageProvider'];
  storagePath: string;
  publicUrl?: string;
  thumbnailUrl?: string;
  fileSize: number;
  status: 'success' | 'failed' | 'duplicate';
  error?: string;
  /** Saved, but hidden from the public gallery until the event owner approves it */
  pendingApproval?: boolean;
}

export class PhotoService {
  /**
   * Processes images using Sharp (resize max 2048px, 80 quality, EXIF orientation),
   * generates thumbnails, checks for duplicates via SHA-256 hash, and stores them
   * EXCLUSIVELY in the database.
   */
  async processAndUpload(
    files: Express.Multer.File[],
    eventId: number,
    _storageMode?: 'fallback',
    /** Files that automatic moderation flagged or could not check, with the reason */
    reviewReasons: Map<Express.Multer.File, string> = new Map()
  ): Promise<UploadResult[]> {
    if (!files || files.length === 0) {
      return [];
    }

    // 1. Fetch event details
    const [event] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
    if (!event) {
      throw new Error('Evento não encontrado para upload de fotos.');
    }

    if (!event.isActive) {
      throw new Error('Este evento está inativo no momento e não aceita novos envios.');
    }

    const organizationId = event.organizationId ?? (await planService.resolveEventOrganizationId(event.id));

    const results: UploadResult[] = [];
    let successfullyAddedCount = 0;

    for (const file of files) {
      // Multer decodes multipart filenames as latin1; restore UTF-8 names (e.g. "formatura_três.jpg")
      // and keep them within the varchar(255) column.
      const originalFilename = Buffer.from(file.originalname, 'latin1').toString('utf8').slice(0, 255);
      // Hidden ('pending') until the owner approves it when host review is on for the event,
      // or when automatic moderation flagged the photo or could not check it
      const reviewReason = reviewReasons.get(file) ?? null;
      const reviewStatus = event.requirePhotoApproval || reviewReason ? 'pending' : 'approved';

      try {
        // 2. Image Optimization using Sharp
        const sharpInstance = sharp(file.buffer).rotate(); // Auto-rotate based on EXIF
        const metadata = await sharpInstance.metadata();

        if (
          (metadata.width && metadata.width > 2048) ||
          (metadata.height && metadata.height > 2048)
        ) {
          sharpInstance.resize({
            width: 2048,
            height: 2048,
            fit: 'inside',
            withoutEnlargement: true,
          });
        }

        // Compress to JPEG 80% quality
        const processedBuffer = await sharpInstance.jpeg({ quality: 80 }).toBuffer();

        // 3. Generate high-efficiency thumbnail (max 400x400)
        const thumbnailBuffer = await sharp(file.buffer)
          .rotate()
          .resize({
            width: 400,
            height: 400,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .jpeg({ quality: 70 })
          .toBuffer();

        const storedFilename = `${uuidv4()}.jpg`;
        const mimeType = 'image/jpeg';
        const fileSize = processedBuffer.length;
        const thumbnailSize = thumbnailBuffer.length;
        const totalBytes = fileSize + thumbnailSize;

        // 4. Duplicate Detection via SHA-256 Hash
        const fileHash = crypto.createHash('sha256').update(processedBuffer).digest('hex');

        const existingPhoto = await db
          .select({
            id: photos.id,
            originalFilename: photos.originalFilename,
            storedFilename: photos.storedFilename,
            storageProvider: photos.storageProvider,
            storagePath: photos.storagePath,
            fileSize: photos.fileSize,
          })
          .from(photos)
          .where(
            and(
              eq(photos.eventId, eventId),
              eq(photos.fileHash, fileHash),
              eq(photos.uploadStatus, 'success')
            )
          )
          .limit(1);

        if (existingPhoto.length > 0) {
          logger.info(`Foto duplicada detectada e ignorada: ${originalFilename}`);
          results.push({
            id: existingPhoto[0].id,
            originalFilename,
            storedFilename: existingPhoto[0].storedFilename,
            storageProvider: existingPhoto[0].storageProvider,
            storagePath: existingPhoto[0].storagePath,
            publicUrl: photoUrls(existingPhoto[0].id).url,
            thumbnailUrl: photoUrls(existingPhoto[0].id).thumbnailUrl,
            fileSize: existingPhoto[0].fileSize,
            status: 'duplicate',
            error: 'Esta foto já foi enviada anteriormente para este evento.',
          });
          continue;
        }

        // 5. Reserve storage quota atomically before persisting
        let reservedStorage = false;
        if (organizationId) {
          reservedStorage = await quotaService.reserveStorage(organizationId, eventId, totalBytes);
          if (!reservedStorage) {
            results.push({
              originalFilename,
              storedFilename: '',
              storageProvider: 'database',
              storagePath: '',
              fileSize,
              status: 'failed',
              error: 'O álbum atingiu o limite de armazenamento do plano.',
            });
            continue;
          }
        }

        // 6. Store directly and exclusively in database
        let photoRecord: Photo;
        try {
          const [inserted] = await db
            .insert(photos)
            .values({
              eventId,
              originalFilename,
              storedFilename,
              storagePath: 'database',
              storageProvider: 'database',
              mimeType,
              fileSize,
              thumbnailSize,
              fileHash,
              fileData: processedBuffer,
              thumbnailData: thumbnailBuffer,
              uploadStatus: 'success',
              reviewStatus,
              reviewReason,
            })
            .returning();
          photoRecord = inserted;
        } catch (insertErr) {
          if (reservedStorage && organizationId) {
            await quotaService.releaseStorage(organizationId, eventId, totalBytes).catch(() => undefined);
          }
          throw insertErr;
        }

        // photo_count only counts photos visible in the public gallery
        if (reviewStatus === 'approved') successfullyAddedCount++;

        results.push({
          id: photoRecord.id,
          originalFilename,
          storedFilename,
          storageProvider: 'database',
          storagePath: 'database',
          publicUrl: photoUrls(photoRecord.id).url,
          thumbnailUrl: photoUrls(photoRecord.id).thumbnailUrl,
          fileSize,
          status: 'success',
          pendingApproval: reviewStatus === 'pending',
        });
      } catch (fileError) {
        logger.error(`Erro ao processar foto ${originalFilename}:`, fileError);
        const rawMessage = fileError instanceof Error ? fileError.message : '';
        const errorMessage = /unsupported image format|bad seek|heif/i.test(rawMessage)
          ? 'Formato de imagem não suportado pelo servidor. Envie a foto em JPEG ou PNG.'
          : rawMessage || 'Erro ao processar imagem';

        results.push({
          originalFilename,
          storedFilename: '',
          storageProvider: 'database',
          storagePath: '',
          fileSize: file.size,
          status: 'failed',
          error: errorMessage,
        });
      }
    }

    // 7. Update event photo_count
    if (successfullyAddedCount > 0) {
      await db
        .update(events)
        .set({
          photoCount: sql`${events.photoCount} + ${successfullyAddedCount}`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId));
    }

    return results;
  }

  /**
   * Approves pending photos of an event (all of them when `photoIds` is omitted),
   * publishing them to the gallery and adding them to the event photo count.
   */
  async approvePhotos(eventId: number, photoIds?: number[]): Promise<number> {
    const conditions = [eq(photos.eventId, eventId), eq(photos.reviewStatus, 'pending')];
    if (photoIds && photoIds.length > 0) conditions.push(inArray(photos.id, photoIds));

    const approved = await db
      .update(photos)
      .set({ reviewStatus: 'approved' })
      .where(and(...conditions))
      .returning({ id: photos.id });

    if (approved.length > 0) {
      await db
        .update(events)
        .set({
          photoCount: sql`${events.photoCount} + ${approved.length}`,
          updatedAt: new Date(),
        })
        .where(eq(events.id, eventId));
    }

    return approved.length;
  }
}

export const photoService = new PhotoService();
export default photoService;
