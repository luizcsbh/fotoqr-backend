import { Request, Response, NextFunction } from 'express';
import { isIP } from 'node:net';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

/**
 * The site reaches this API through Netlify's proxy, so req.ip is Netlify's address, shared by many
 * visitors. With signed proxy redirects Netlify proves it sent the request, and only then is the
 * visitor's address it reports trusted: this server is also reachable directly, where anyone could
 * write that header.
 */
export function resolveClientIp(req: Request, _res: Response, next: NextFunction): void {
  const signature = req.get('x-nf-sign');
  const visitorIp = req.get('x-nf-client-connection-ip')?.trim();
  if (env.NETLIFY_SIGNATURE_SECRET && signature && visitorIp && isIP(visitorIp)) {
    try {
      jwt.verify(signature, env.NETLIFY_SIGNATURE_SECRET, { algorithms: ['HS256'] });
      Object.defineProperty(req, 'ip', { value: visitorIp, configurable: true });
    } catch {
      // Not signed by our Netlify site: keep the address of the connection
    }
  }
  next();
}
