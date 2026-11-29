/**
 * True for `local@domain.tld`-shaped input: exactly one "@" with text before it, no whitespace,
 * and a "." inside the domain with text on both sides. Same result as
 * /^[^\s@]+@[^\s@]+\.[^\s@]+$/, without that pattern's backtracking.
 */
export function isEmailAddress(value: string): boolean {
  const at = value.indexOf('@')
  if (at < 1 || value.includes('@', at + 1) || /\s/.test(value)) return false
  return value.slice(at + 2, -1).includes('.')
}
