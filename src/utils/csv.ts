/**
 * Excel and Sheets run a CSV cell as a formula when it starts with one of these characters, even
 * after blanks. Names and notes come from other people, so a leading apostrophe turns them into text.
 */
const FORMULA_START = /^\s*[=+\-@].|^[\t\n]/s;
// Phone numbers ("+55 (11) 99999-8888") are kept as they are, so the file can be imported again
const PHONE_NUMBER = /^\+\d[\d\s().-]*$/;

export function escapeCsvFormula<T>(value: T): T | string {
  if (typeof value !== 'string' || PHONE_NUMBER.test(value)) return value;
  // SheetJS only quotes "\n": a lone "\r" would start a new row, whose first cell could be a formula
  const text = value.replace(/\r\n?/g, '\n');
  return FORMULA_START.test(text) ? `'${text}` : text;
}
