import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// Ensure Spotify credentials are configured in this test module
process.env.SPOTIFY_CLIENT_ID = 'test-client-id';
process.env.SPOTIFY_CLIENT_SECRET = 'test-client-secret';

const mockNodeFetch = vi.fn();
vi.mock('node-fetch', () => ({
  default: (...args: any[]) => mockNodeFetch(...args),
}));

import { createApp } from '../src/app.js';

describe('DJ Music Search (Spotify & Deezer)', () => {
  const app = createApp();
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = vi.fn() as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const mockSpotifySuccess = () => {
    mockNodeFetch.mockImplementation(async (url: string) => {
      if (url.includes('accounts.spotify.com/api/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'mock-token', expires_in: 3600 }),
        };
      }
      if (url.includes('api.spotify.com/v1/search')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tracks: {
              items: [
                {
                  id: 'sp123',
                  name: 'Evidencias',
                  artists: [{ name: 'Chitao & Xororo' }],
                  album: { name: 'Classicos', images: [{ url: 'https://cdn.test/sp.jpg' }] },
                  preview_url: null,
                  duration_ms: 280000,
                  external_urls: { spotify: 'https://open.spotify.com/track/sp123' },
                },
              ],
            },
          }),
        };
      }
      throw new Error(`Unexpected node-fetch URL: ${url}`);
    });
  };

  const mockDeezerSuccess = () => {
    (globalThis.fetch as any).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            id: 998877,
            title: 'Evidencias (Ao Vivo)',
            artist: { name: 'Chitao & Xororo' },
            album: { title: 'Ao Vivo', cover_medium: 'https://cdn.test/dz.jpg' },
            preview: 'https://cdn.deezer.test/preview.mp3',
            duration: 275,
            link: 'https://www.deezer.com/track/998877',
          },
        ],
      }),
    });
  };

  it('returns combined Spotify and Deezer results when provider=all', async () => {
    mockSpotifySuccess();
    mockDeezerSuccess();

    const res = await request(app).get('/api/music/search?q=evidencias&provider=all');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.source).toBe('all');
    expect(res.body.providers).toEqual({ spotify: true, deezer: true });
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0]).toMatchObject({
      id: 'sp123',
      source: 'spotify',
      spotifyUrl: 'https://open.spotify.com/track/sp123',
    });
    expect(res.body.data[0].deezerUrl).toContain('deezer.com/search/');
    expect(res.body.data[1]).toMatchObject({
      id: 'deezer:998877',
      source: 'deezer',
      deezerUrl: 'https://www.deezer.com/track/998877',
      previewUrl: 'https://cdn.deezer.test/preview.mp3',
    });
    expect(res.body.data[1].spotifyUrl).toContain('open.spotify.com/search/');
  });

  it('supports searching only Deezer via provider=deezer', async () => {
    mockDeezerSuccess();

    const res = await request(app).get('/api/spotify/search?q=evidencias&provider=deezer');

    expect(res.status).toBe(200);
    expect(res.body.source).toBe('deezer');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      id: 'deezer:998877',
      source: 'deezer',
    });
  });

  it('still returns Deezer results under provider=all when Spotify fails', async () => {
    mockNodeFetch.mockImplementation(async (url: string) => {
      if (url.includes('accounts.spotify.com/api/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'mock-token', expires_in: 3600 }),
        };
      }
      return {
        ok: false,
        status: 403,
        text: async () => 'Premium required',
      };
    });
    mockDeezerSuccess();

    const res = await request(app).get('/api/music/search?q=evidencias&provider=all');

    expect(res.status).toBe(200);
    expect(res.body.source).toBe('deezer');
    expect(res.body.providers).toEqual({ spotify: false, deezer: true });
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe('deezer:998877');
  });

  it('falls back to Deezer with Spotify link when provider=spotify and Spotify returns 403', async () => {
    mockNodeFetch.mockImplementation(async (url: string) => {
      if (url.includes('accounts.spotify.com/api/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'mock-token', expires_in: 3600 }),
        };
      }
      return {
        ok: false,
        status: 403,
        text: async () => 'Active premium subscription required',
      };
    });
    mockDeezerSuccess();

    const res = await request(app).get('/api/music/search?q=evidencias&provider=spotify');

    expect(res.status).toBe(200);
    expect(res.body.source).toBe('deezer');
    expect(res.body.providers).toEqual({ spotify: false, deezer: true });
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].spotifyUrl).toContain('open.spotify.com/search/');
  });
});
