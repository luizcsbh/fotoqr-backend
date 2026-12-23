import { Request } from 'express';
import { auditContext, AuditEntry, recordAudit } from './audit.service.js';
import { securityAlertService } from './securityAlert.service.js';
import { describeDevice } from '../utils/device.js';

/**
 * Records who got in, who tried to and what was taken out, with the device used, and then looks for
 * strange patterns. The check runs in the background: it never delays or breaks the request.
 */
export async function recordAccess(req: Request, entry: AuditEntry): Promise<void> {
  const userAgent = req.get('user-agent')?.slice(0, 300);
  const full: AuditEntry = {
    ...auditContext(req),
    ...entry,
    metadata: { device: describeDevice(userAgent), ...(userAgent && { userAgent }), ...entry.metadata },
  };
  await recordAudit(full);
  securityAlertService.check(full);
}
