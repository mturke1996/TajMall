// @ts-nocheck
/**
 * نصوص PDF والعربية
 *
 * في debtflow-pro تُكتب الجمل العربية مباشرة داخل `<Text>` مع خط Tajawal (مسجَّل في react-pdf تحت اسم عائلة مثل Cairo أو TajMallPdf)،
 * دون «تشكيل يدوي + عكس» — react-pdf يضمّن الخط ويعرض Unicode المنطقي بشكل صحيح.
 *
 * النسخة السابقة من `ar()` كانت تعيد تشكيل الحروف وعكس الترتيب، فظهر النص كرموز غير مقروءة
 * عند استخدام Tajawal (تضارب بين أشكال العرض والخط الحقيقي).
 */

import { pdfFormatMoneyLtr, pdfFormatAmountRaw } from './pdfMoney';
import { LIBYA_TIME_ZONE, libyaDateParts } from '@/lib/utils';

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A date as a Date plus the time zone to read it in. "YYYY-MM-DD" is a calendar day, not an instant: it is
 * pinned to noon UTC and read in UTC, so no device time zone moves it to the day before. A timestamp is an
 * instant and is read in Libya time. A Date the caller built is read on this machine, as it was made.
 */
function datePlan(date: Date | string): { d: Date; timeZone?: string } {
  if (typeof date !== 'string') return { d: date };
  const m = DATE_ONLY.exec(date.trim());
  if (m) return { d: new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)), timeZone: 'UTC' };
  return { d: new Date(date), timeZone: LIBYA_TIME_ZONE };
}

/**
 * للعرض داخل مكوّنات @react-pdf/renderer: أعد النص كما هو (أو سلسلة الأرقام).
 */
export function ar(text: string | number | null | undefined): string {
  if (text == null) return '';
  return String(text);
}

/**
 * مبلغ + عملة — للنص العادي فقط؛ داخل PDF استخدم PdfMoneyText.
 * ترتيب Etlala: العملة ثم الرقم في السلسلة (للسياقات التي لا تدعم المكوّن).
 */
export function ltrAmountCurrency(amount: number, currency = 'د.ل'): string {
  return pdfFormatMoneyLtr(amount, currency);
}

/** تنسيق المال بالدينار الليبي */
export function arMoney(amount: number, currency = 'د.ل'): string {
  return pdfFormatMoneyLtr(amount, currency);
}

/** رقم معزول LTR */
export function ltrNum(amount: number): string {
  return pdfFormatAmountRaw(amount);
}

/**
 * تنسيق التاريخ DD/MM/YYYY
 */
export function arDate(date: Date | string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (typeof date === 'string') {
    // a calendar day is printed from its own parts; a timestamp as the day it is in Libya
    const m = DATE_ONLY.exec(date.trim());
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
    const at = new Date(date);
    if (Number.isNaN(at.getTime())) return '—';
    const { year, month, day } = libyaDateParts(at);
    return `${pad(day)}/${pad(month)}/${year}`;
  }
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/** تاريخ طويل بالعربية للتقارير الرسمية */
export function arDateFormal(date: Date | string): string {
  const { d, timeZone } = datePlan(date);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar-LY-u-ca-gregory', {
      ...(timeZone ? { timeZone } : {}),
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
  } catch {
    return arDate(date);
  }
}

/** تاريخ مختصر للسطر الرسمي (بدون اسم اليوم) */
export function arDateMedium(date: Date | string): string {
  const { d, timeZone } = datePlan(date);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar-LY-u-ca-gregory', {
      ...(timeZone ? { timeZone } : {}),
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
  } catch {
    return arDate(date);
  }
}

/** تاريخ ميلادي يوم/شهر/سنة إنجليزي قصير — يُعرض بجانب العربية في الوثائق الرسمية */
export function arDateGregorianShort(date: Date | string): string {
  const { d, timeZone } = datePlan(date);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      ...(timeZone ? { timeZone } : {}),
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(d);
  } catch {
    return arDate(date);
  }
}

/** صيغة ISO للتاريخ yyyy-mm-dd (محايدة للعروض الثانوية) */
export function arDateIso8601Date(date: Date | string): string {
  if (typeof date === 'string') {
    const m = DATE_ONLY.exec(date.trim());
    if (m) return date.trim();
    const at = new Date(date);
    if (Number.isNaN(at.getTime())) return '';
    const p = libyaDateParts(at);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  }
  const d = date;
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * أجزاء التاريخ منفصلة لتصميم بطاقة فاخرة:
 * — رقم اليوم بأرقام لاتينية كبيرة (مثل الوثائق البنكية الدولية)
 * — اسم اليوم بالعربية كعنوان فرعي
 * — الشهر والسنة معاً
 * — السطر الميلادي المختصر للأسفل
 */
export function arDateParts(date: Date | string): {
  day: string;
  weekday: string;
  monthYear: string;
  gregorian: string;
} {
  // a calendar day (YYYY-MM-DD) is read at local noon, so no time zone moves it to another day
  const d =
    typeof date === 'string'
      ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00:00` : date)
      : date;
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  try {
    const day = new Intl.DateTimeFormat('ar-LY-u-ca-gregory-nu-latn', {
      day: 'numeric',
    }).format(safe);
    const weekday = new Intl.DateTimeFormat('ar-LY-u-ca-gregory', {
      weekday: 'long',
    }).format(safe);
    const monthYear = new Intl.DateTimeFormat('ar-LY-u-ca-gregory-nu-latn', {
      month: 'long',
      year: 'numeric',
    }).format(safe);
    return {
      day,
      weekday,
      monthYear,
      gregorian: arDate(safe),
    };
  } catch {
    return {
      day: String(safe.getDate()),
      weekday: '',
      monthYear: `${safe.getMonth() + 1}/${safe.getFullYear()}`,
      gregorian: arDate(safe),
    };
  }
}
