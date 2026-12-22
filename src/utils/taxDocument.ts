/** Validation of Brazilian tax documents (CPF and CNPJ, including the alphanumeric CNPJ of July 2026). */

export function normalizeTaxDocument(value: string): string {
  return value.replace(/[^0-9a-z]/gi, '').toUpperCase();
}

/** Módulo 11 check digit. Characters count as their ASCII code minus 48, so '0'–'9' keep their value. */
function checkDigit(base: string, weights: number[]): number {
  const sum = weights.reduce((total, weight, i) => total + (base.charCodeAt(i) - 48) * weight, 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

const CPF_WEIGHTS = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

function hasValidCheckDigits(document: string, weights: number[]): boolean {
  const base = document.slice(0, -2);
  const first = checkDigit(base, weights.slice(1));
  const second = checkDigit(`${base}${first}`, weights);
  return document.endsWith(`${first}${second}`);
}

/** Expects a normalized document. */
export function isValidTaxDocument(document: string): boolean {
  if (/^(.)\1+$/.test(document)) return false;
  if (/^\d{11}$/.test(document)) return hasValidCheckDigits(document, CPF_WEIGHTS);
  if (/^[0-9A-Z]{12}\d{2}$/.test(document)) return hasValidCheckDigits(document, CNPJ_WEIGHTS);
  return false;
}

export function formatTaxDocument(document: string): string {
  return document.length === 11
    ? document.replace(/^(.{3})(.{3})(.{3})(.{2})$/, '$1.$2.$3-$4')
    : document.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
}
