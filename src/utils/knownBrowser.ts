import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export const BROWSER_COOKIE = 'fotoqr_browser';
const SECRET = `${env.JWT_SECRET}:browser`;
const DAYS = 180;
/** Accounts remembered by one browser (a shared computer has a few). */
const MAX_ACCOUNTS = 10;

/** Account id and session version: a new password makes every browser be confirmed again. */
type Entry = [id: number, tokenVersion: number];

function readEntries(req: Request): Entry[] {
  try {
    const { accounts } = jwt.verify(req.cookies?.[BROWSER_COOKIE] ?? '', SECRET, { algorithms: ['HS256'] }) as { accounts: Entry[] };
    return accounts;
  } catch {
    return [];
  }
}

/** Whether this account has already logged in on this browser. */
export const isKnownBrowser = (req: Request, user: { id: number; tokenVersion: number }): boolean =>
  readEntries(req).some(([id, version]) => id === user.id && version === user.tokenVersion);

/** Called whenever a session is opened. The cookie opens nothing by itself: it only avoids the PIN. */
export function rememberBrowser(res: Response, { id, tv = 0 }: { id: number; tv?: number }): void {
  const accounts: Entry[] = [[id, tv], ...readEntries(res.req).filter(([other]) => other !== id)];
  res.cookie(BROWSER_COOKIE, jwt.sign({ accounts: accounts.slice(0, MAX_ACCOUNTS) }, SECRET, { expiresIn: `${DAYS}d` }), {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: env.NODE_ENV === 'production' ? 'none' : 'lax',
    maxAge: DAYS * 24 * 60 * 60 * 1000,
    path: '/',
  });
}
