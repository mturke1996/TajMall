/**
 * تصدير CSV بسيط بدون أي مكتبة خارجية — بديل/إضافة لتصدير PDF لكل من
 * يحتاج فتح التقرير كأرقام خام في Excel/Sheets بدل قراءته كوثيقة.
 */

/** A cell Excel/Sheets/LibreOffice would run as a formula: it starts with = + - @ or a tab / CR / LF / NUL. */
const FORMULA_START = /^[=+\-@\t\r\n\u0000]/;
/**
 * Exactly one plain number with an optional sign: "-12.5", "+3", "-1,250.00", "-.5". Only these skip the
 * apostrophe, so a signed amount exported as text still opens as a number. Anything else that starts with
 * + or - is protected, including "-5-3" (Excel evaluates it to -8) and phone numbers such as
 * "+218 91 234 5678" (Excel turns it into a formula / mangles it): those must stay text.
 */
const SINGLE_NUMBER = /^[+-]?(?=\.?\d)(?:\d+|\d{1,3}(?:,\d{3})+)?(?:\.\d+)?$/;

/**
 * Neutralises CSV/formula injection ("=HYPERLINK(...)", "+cmd|' /C calc'!A0", "@SUM(...)") by prefixing an
 * apostrophe to any text cell that starts like a formula. JavaScript numbers are never text, so a negative
 * amount stays numeric. Every other type (a Date, an array, an object with a toString) is turned into text
 * first and gets the same check, since "=1+1" can arrive through String(value) as well.
 */
export function neutralizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  const s = String(value);
  if (FORMULA_START.test(s) && !SINGLE_NUMBER.test(s)) return `'${s}`;
  return s;
}

/** يهرب حقلاً واحداً حسب معيار CSV (RFC 4180). */
function escapeCsvField(value: unknown): string {
  const s = neutralizeCsvCell(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers, ...rows].map((row) => row.map(escapeCsvField).join(','));
  // BOM في البداية ضروري ليفتح Excel على Windows الملف كـ UTF-8 ويعرض
  // العربية بشكل صحيح، بدل تفسيرها بترميز النظام المحلي فتظهر رموزاً.
  return '\uFEFF' + lines.join('\r\n');
}

export function downloadCsv(fileName: string, headers: string[], rows: Array<Array<unknown>>): void {
  const csv = buildCsv(headers, rows);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const name = fileName.endsWith('.csv') ? fileName : `${fileName}.csv`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}
