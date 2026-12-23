/**
 * Passwords that meet every rule (upper case, number, symbol) and are still among the first ones
 * tried: "Senha123!", "P@ssw0rd", "Qwerty2026#", the person's own name. The frontend shows the same
 * rule while typing (src/utils/commonPasswords.ts there): change both together.
 */
const COMMON_WORDS = [
  'senha', 'password', 'passw', 'pass', 'admin', 'administrador', 'administrator', 'usuario', 'user', 'root', 'master',
  'login', 'acesso', 'entrar', 'mudar', 'trocar', 'nova', 'teste', 'test', 'temp', 'welcome', 'bemvindo', 'letmein',
  'cliente', 'empresa', 'evento', 'eventos', 'fotoqr', 'foto', 'fotos', 'brasil', 'amor', 'iloveyou', 'teamo', 'jesus', 'deus',
  'familia', 'princesa', 'futebol', 'flamengo', 'corinthians', 'palmeiras', 'santos', 'vasco', 'gremio', 'cruzeiro',
  'dragon', 'monkey', 'football', 'sunshine', 'superman', 'batman', 'pokemon',
];
const SEQUENCES = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1q2w3e4r5t6y', '1qaz2wsx3edc'];
const LOOKALIKES: Record<string, string> = { '@': 'a', '4': 'a', '3': 'e', '1': 'i', '0': 'o', $: 's', '5': 's', '7': 't' };
/** Letters and digits that must be left once everything predictable is taken out. */
const MIN_UNPREDICTABLE = 4;

const simplify = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function removeSequences(text: string): string {
  const sequences = SEQUENCES.flatMap((s) => [s, [...s].reverse().join('')]);
  let result = '';
  for (let i = 0; i < text.length; ) {
    let length = 0;
    for (let size = 3; i + size <= text.length && sequences.some((s) => s.includes(text.slice(i, i + size))); size += 1) length = size;
    if (length === 0) result += text[i];
    i += length || 1;
  }
  return result;
}

/** `personal`: name, e-mail and the like, whose parts count as predictable. */
export function isObviousPassword(password: string, personal: string[] = []): boolean {
  const text = simplify(password);
  if (new Set(text).size < 5) return true;

  const words = [...COMMON_WORDS, ...personal.flatMap((value) => simplify(value).split(/[^a-z0-9]+/))]
    .filter((word) => word.length >= 3)
    .sort((a, b) => b.length - a.length);
  // Years go first: read as look-alikes, their digits would turn into letters
  const withoutYears = text.replace(/(19|20)\d\d/g, ' ');
  const variants = [withoutYears, withoutYears.replace(/[@431$057]/g, (char) => LOOKALIKES[char])];

  return variants.some((variant) => {
    // The separator keeps the pieces around a removed word from forming another one
    const withoutWords = words.reduce((rest, word) => rest.split(word).join(' '), variant);
    const rest = removeSequences(withoutWords).replace(/(.)\1{2,}/g, ' ');
    return rest.replace(/[^a-z0-9]/g, '').length < MIN_UNPREDICTABLE;
  });
}
