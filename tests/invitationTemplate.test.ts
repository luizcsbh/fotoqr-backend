import { describe, it, expect } from 'vitest';
import { parseInvitationTemplate } from '../src/routes/invitation.routes.js';
import { sanitizeMapsUrl, buildGoogleMapsSearchUrl } from '../src/utils/maps.js';

describe('parseInvitationTemplate', () => {
  it('keeps a template slug', () => {
    expect(parseInvitationTemplate('aniv-confete')).toBe('aniv-confete');
  });

  it('clears the template with an empty value', () => {
    expect(parseInvitationTemplate('')).toBeNull();
    expect(parseInvitationTemplate(null)).toBeNull();
  });

  it('rejects anything that is not a short slug', () => {
    expect(parseInvitationTemplate('<script>')).toBeUndefined();
    expect(parseInvitationTemplate('Aniv Confete')).toBeUndefined();
    expect(parseInvitationTemplate('a'.repeat(51))).toBeUndefined();
    expect(parseInvitationTemplate(42)).toBeUndefined();
  });
});

describe('Maps location helpers', () => {
  it('accepts Google Maps, Waze, Apple Maps, and OpenStreetMap URLs', () => {
    expect(sanitizeMapsUrl('https://www.google.com/maps/search/?api=1&query=-23.55,-46.63')).toBe(
      'https://www.google.com/maps/search/?api=1&query=-23.55,-46.63'
    );
    expect(sanitizeMapsUrl('https://maps.app.goo.gl/abc123')).toBe('https://maps.app.goo.gl/abc123');
    expect(sanitizeMapsUrl('https://maps.google.com/?q=Av+Paulista')).toBe('https://maps.google.com/?q=Av+Paulista');
    expect(sanitizeMapsUrl('https://waze.com/ul?ll=-23.5,-46.6')).toBe('https://waze.com/ul?ll=-23.5,-46.6');
  });

  it('returns undefined when omitted and null when cleared', () => {
    expect(sanitizeMapsUrl(undefined)).toBeUndefined();
    expect(sanitizeMapsUrl('')).toBeNull();
    expect(sanitizeMapsUrl(null)).toBeNull();
  });

  it('rejects non-map URLs and javascript payloads', () => {
    expect(() => sanitizeMapsUrl('javascript:alert(1)')).toThrow();
    expect(() => sanitizeMapsUrl('https://evil.example.com/phishing')).toThrow();
    expect(() => sanitizeMapsUrl('https://www.google.com/search?q=test')).toThrow();
  });

  it('builds Google Maps search URL stripping optional label prefix', () => {
    expect(buildGoogleMapsSearchUrl('Recepção: Rua das Flores, 120')).toBe(
      'https://www.google.com/maps/search/?api=1&query=Rua%20das%20Flores%2C%20120'
    );
  });
});
