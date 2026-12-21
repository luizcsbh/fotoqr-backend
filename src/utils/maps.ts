const ALLOWED_MAPS_HOSTS = new Set([
  'maps.google.com',
  'www.google.com',
  'google.com',
  'maps.app.goo.gl',
  'goo.gl',
  'waze.com',
  'www.waze.com',
  'maps.apple.com',
  'openstreetmap.org',
  'www.openstreetmap.org',
]);

/**
 * Validates and normalizes an external map URL pasted by an organizer.
 * Returns:
 * - `undefined` when omitted (caller leaves existing DB column untouched)
 * - `null` when explicitly cleared (`''` or `null`)
 * - sanitized URL string when valid
 * Throws an Error with statusCode 400 when invalid.
 */
export function sanitizeMapsUrl(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;

  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(
      new Error('Link do Maps inválido. Cole uma URL completa começando com https://.'),
      { statusCode: 400 }
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(
      new Error('Link do Maps inválido. Use um endereço https:// válido.'),
      { statusCode: 400 }
    );
  }

  const host = parsed.hostname.toLowerCase();
  const isGoogleSubdomain = host.endsWith('.google.com') && parsed.pathname.startsWith('/maps');
  const isGoogleMapsHost =
    host === 'maps.google.com' ||
    host === 'maps.app.goo.gl' ||
    ((host === 'www.google.com' || host === 'google.com' || host === 'goo.gl') &&
      parsed.pathname.startsWith('/maps')) ||
    isGoogleSubdomain;

  if (!ALLOWED_MAPS_HOSTS.has(host) && !isGoogleMapsHost) {
    throw Object.assign(
      new Error('Use um link válido do Google Maps, Waze, Apple Maps ou OpenStreetMap.'),
      { statusCode: 400 }
    );
  }

  // Normalize google.com/www.google.com paths outside /maps
  if ((host === 'www.google.com' || host === 'google.com' || host === 'goo.gl') && !parsed.pathname.startsWith('/maps')) {
    throw Object.assign(
      new Error('Link do Google inválido. Use um link do Google Maps (ex.: https://maps.google.com/...).'),
      { statusCode: 400 }
    );
  }

  return parsed.toString().slice(0, 1000);
}

/**
 * Builds a Google Maps search URL for a plain-text address (stripping optional labels like "Cerimônia:").
 */
export function buildGoogleMapsSearchUrl(address: string): string {
  const cleaned = address.replace(/^[^:]{2,25}:\s*/, '').trim() || address.trim();
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(cleaned)}`;
}
