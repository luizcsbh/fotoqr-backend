/**
 * Spotify Web API Service for FotoQREventos
 *
 * Handles OAuth2 Client Credentials flow to get access tokens,
 * then proxies track search requests from the frontend.
 *
 * Required env vars:
 *   SPOTIFY_CLIENT_ID
 *   SPOTIFY_CLIENT_SECRET
 */

import { logger } from '../utils/logger.js';

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || '';
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || '';

interface SpotifyToken {
  access_token: string;
  expires_at: number; // Unix timestamp ms
}

let cachedToken: SpotifyToken | null = null;

const UNAVAILABLE_BACKOFF_MS = 60 * 1000;
let unavailableUntil = 0;

/** Spotify could not serve the request; callers fall back to manual song entry. */
export class SpotifyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpotifyUnavailableError';
  }
}

/**
 * Gets a valid Spotify access token using Client Credentials flow.
 * Caches the token until it expires.
 */
async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expires_at - 30_000) {
    return cachedToken.access_token;
  }

  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) {
    throw new Error('Spotify API credentials not configured (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET).');
  }

  const fetch = (await import('node-fetch')).default;

  const credentials = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');

  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  if (!response.ok) {
    logger.error(`Spotify token error: ${response.status}`);
    if (response.status === 400 || response.status === 401) unavailableUntil = Date.now() + UNAVAILABLE_BACKOFF_MS;
    throw new SpotifyUnavailableError(`Spotify token request failed with status ${response.status}`);
  }

  const data = (await response.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    access_token: data.access_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };

  return cachedToken.access_token;
}

export type MusicProvider = 'spotify' | 'deezer';
export type MusicSearchProvider = 'all' | MusicProvider;

export interface SpotifyTrack {
  id: string;
  source: MusicProvider;
  title: string;
  artist: string;
  albumName: string;
  albumArtUrl: string | null;
  previewUrl: string | null;
  durationMs: number;
  spotifyUrl: string;
  deezerUrl?: string;
}

export interface MusicCatalogSearchResult {
  tracks: SpotifyTrack[];
  providers: {
    spotify: boolean;
    deezer: boolean;
  };
  source: MusicSearchProvider;
  message?: string;
}

/**
 * Searches Spotify for tracks matching the given query.
 * Returns up to `limit` results.
 */
export async function searchSpotifyTracks(query: string, limit = 8): Promise<SpotifyTrack[]> {
  const token = await getAccessToken();
  const fetch = (await import('node-fetch')).default;

  const url = new URL('https://api.spotify.com/v1/search');
  url.searchParams.set('q', query);
  url.searchParams.set('type', 'track');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('market', 'BR');

  const response = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    logger.error(`Spotify search error: ${response.status} ${detail.slice(0, 200)}`);
    if (response.status === 401) cachedToken = null;
    // 403 means the app itself is refused (e.g. "Active premium subscription required for the
    // owner of the app"); stop calling Spotify for a while instead of failing every search
    if (response.status === 403) unavailableUntil = Date.now() + UNAVAILABLE_BACKOFF_MS;
    throw new SpotifyUnavailableError(`Spotify search failed with status ${response.status}`);
  }

  const data = (await response.json()) as any;
  const items = data.tracks?.items ?? [];

  return items.map((track: any) => {
    const title = track.name ?? '';
    const artist = track.artists?.map((a: any) => a.name).join(', ') ?? 'Artista Desconhecido';
    return {
      id: track.id,
      source: 'spotify' as const,
      title,
      artist,
      albumName: track.album?.name ?? '',
      albumArtUrl: track.album?.images?.[0]?.url ?? null,
      previewUrl: track.preview_url ?? null,
      durationMs: track.duration_ms ?? 0,
      spotifyUrl: track.external_urls?.spotify ?? '',
      deezerUrl: `https://www.deezer.com/search/${encodeURIComponent(`${title} ${artist}`)}`,
    };
  });
}

/**
 * Searches Deezer's public track catalog (no API key required).
 * Ids are prefixed with "deezer:" so they never collide with Spotify ids, and both
 * direct Deezer URLs and Spotify search URLs are included for the DJ.
 */
export async function searchDeezerTracks(query: string, limit = 8): Promise<SpotifyTrack[]> {
  const url = new URL('https://api.deezer.com/search/track');
  url.searchParams.set('q', query);
  url.searchParams.set('limit', String(limit));

  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const data = (await response.json().catch(() => null)) as any;
  if (!response.ok || !data || data.error) {
    throw new Error(`Deezer search failed with status ${response.status}`);
  }

  return (data.data ?? []).map((track: any) => {
    const title = track.title ?? '';
    const artist = track.artist?.name ?? 'Artista Desconhecido';
    return {
      id: `deezer:${track.id}`,
      source: 'deezer' as const,
      title,
      artist,
      albumName: track.album?.title ?? '',
      albumArtUrl: track.album?.cover_medium ?? null,
      previewUrl: track.preview || null,
      durationMs: (track.duration ?? 0) * 1000,
      spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(`${title} ${artist}`)}`,
      deezerUrl: track.link || `https://www.deezer.com/track/${track.id}`,
    };
  });
}

/**
 * Interleaves tracks from Spotify and Deezer so both streaming catalogs stay represented.
 */
function interleaveTracks(spotifyTracks: SpotifyTrack[], deezerTracks: SpotifyTrack[], maxTotal = 12): SpotifyTrack[] {
  const merged: SpotifyTrack[] = [];
  const maxLen = Math.max(spotifyTracks.length, deezerTracks.length);
  for (let i = 0; i < maxLen && merged.length < maxTotal; i++) {
    if (i < spotifyTracks.length && merged.length < maxTotal) merged.push(spotifyTracks[i]);
    if (i < deezerTracks.length && merged.length < maxTotal) merged.push(deezerTracks[i]);
  }
  return merged;
}

/**
 * Searches Spotify, Deezer, or both catalogs in parallel depending on `provider`.
 */
export async function searchMusicCatalogs(
  query: string,
  provider: MusicSearchProvider = 'all',
  limit = 8
): Promise<MusicCatalogSearchResult> {
  if (provider === 'deezer') {
    const tracks = await searchDeezerTracks(query, limit);
    return {
      tracks,
      providers: { spotify: isSpotifyAvailable(), deezer: true },
      source: 'deezer',
    };
  }

  if (provider === 'spotify') {
    if (isSpotifyAvailable()) {
      try {
        const tracks = await searchSpotifyTracks(query, limit);
        return {
          tracks,
          providers: { spotify: true, deezer: true },
          source: 'spotify',
        };
      } catch {
        // Fall through to Deezer catalog below so the user can still find the track and send it with Spotify link
      }
    }
    const tracks = await searchDeezerTracks(query, limit);
    return {
      tracks,
      providers: { spotify: false, deezer: true },
      source: 'deezer',
    };
  }

  // provider === 'all': query Spotify (when available) and Deezer simultaneously
  const perProviderLimit = Math.max(4, Math.ceil(limit / 2) + 2);
  const spotifyPromise = isSpotifyAvailable()
    ? searchSpotifyTracks(query, perProviderLimit)
    : Promise.reject(new SpotifyUnavailableError('Spotify unavailable'));
  const deezerPromise = searchDeezerTracks(query, perProviderLimit);

  const [spotifyOutcome, deezerOutcome] = await Promise.allSettled([spotifyPromise, deezerPromise]);
  const spotifyOk = spotifyOutcome.status === 'fulfilled';
  const deezerOk = deezerOutcome.status === 'fulfilled';

  const spotifyTracks = spotifyOk ? spotifyOutcome.value : [];
  const deezerTracks = deezerOk ? deezerOutcome.value : [];

  if (!spotifyOk && !deezerOk) {
    throw new Error('Falha ao buscar nos catálogos do Spotify e Deezer.');
  }

  return {
    tracks: interleaveTracks(spotifyTracks, deezerTracks, 12),
    providers: { spotify: spotifyOk, deezer: deezerOk },
    source: spotifyOk && deezerOk ? 'all' : spotifyOk ? 'spotify' : 'deezer',
  };
}

/** Whether Spotify is configured in this environment */
export function isSpotifyConfigured(): boolean {
  return Boolean(SPOTIFY_CLIENT_ID && SPOTIFY_CLIENT_SECRET);
}

/** Configured and not recently refused by Spotify */
export function isSpotifyAvailable(): boolean {
  return isSpotifyConfigured() && Date.now() >= unavailableUntil;
}
