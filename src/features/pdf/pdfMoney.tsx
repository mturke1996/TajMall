/**
 * عرض المبالغ في PDF — نفس أسلوب مشروع Etlala (debtflow-pro)
 *
 * مكوّن من Textين منفصلين + flexDirection: 'row-reverse'
 * → الرقم يُقرأ أولاً ثم «د.ل» في السياق العربي.
 * لا تستخدم سلسلة نصية واحدة (تنقلب البيدي).
 */
import React from 'react';
import { Text, View } from '@react-pdf/renderer';
import { PDF_FONT_FAMILY } from './pdfFonts';
import { PDF, pdfStyleList, pdfStyleValue, type PdfStyleProp } from './pdfBase';
import { pdfAdaptiveMoneySizes } from './pdfAdaptiveMoney';

export const PDF_CURRENCY_AR = 'د.ل';

export function pdfFormatAmountRaw(n: number): string {
  const v = Number(n);
  const safe = Number.isFinite(v) ? Math.abs(v) : 0;
  const hasFraction = Math.abs(v % 1) > 1e-9;
  return new Intl.NumberFormat('en-US', {
    useGrouping: true,
    maximumFractionDigits: hasFraction ? 6 : 0,
    minimumFractionDigits: 0,
  }).format(safe);
}

export function pdfFormatAmountLtr(n: number): string {
  const sign = Number(n) < 0 ? '-' : '';
  return `${sign}${pdfFormatAmountRaw(n)}`;
}

/** للطوارئ فقط — يفضّل PdfMoneyText دائماً داخل PDF */
export function pdfFormatMoneyLtr(amount: number, currency: string = PDF_CURRENCY_AR): string {
  const sign = Number(amount) < 0 ? '-' : '';
  const curr = String(currency ?? PDF_CURRENCY_AR).trim() || PDF_CURRENCY_AR;
  return `${sign}${curr}\u00A0${pdfFormatAmountRaw(amount)}`;
}

type PdfMoneyTextProps = {
  amount: number;
  currency?: string;
  style?: PdfStyleProp;
  currStyle?: PdfStyleProp;
  align?: 'left' | 'center' | 'right';
  containerStyle?: PdfStyleProp;
  color?: string;
  light?: boolean;
  /** يصغّر الخط تلقائياً للمبالغ الطويلة */
  adaptive?: boolean;
  adaptiveBase?: number;
};

/** مكوّن يعرض المبلغ ثم العملة — مطابق لـ Etlala pdfKit.tsx */
export function PdfMoneyText({
  amount,
  currency = PDF_CURRENCY_AR,
  style,
  currStyle,
  align = 'center',
  containerStyle,
  color,
  light = false,
  adaptive = false,
  adaptiveBase = 18,
}: PdfMoneyTextProps) {
  const formatted = pdfFormatAmountRaw(amount);
  const sign = Number(amount) < 0 ? '-' : '';
  const curr = String(currency ?? PDF_CURRENCY_AR).trim() || PDF_CURRENCY_AR;
  const currColor = light ? 'rgba(255,255,255,0.92)' : PDF.muted;
  const amtColor = color || (light ? '#FBF8F1' : PDF.text);

  const sizes = adaptive ? pdfAdaptiveMoneySizes(amount, adaptiveBase) : null;
  const sizeOf = (s: PdfStyleProp | undefined) => {
    const v = pdfStyleValue(s, 'fontSize');
    return typeof v === 'number' ? v : undefined;
  };
  const amountFontSize = sizes?.amountSize ?? sizeOf(style) ?? 9;
  const currencyFontSize = sizes?.currencySize ?? sizeOf(currStyle) ?? 8;

  const justify =
    align === 'right' ? 'flex-end' : align === 'left' ? 'flex-start' : 'center';

  return (
    <View
      wrap={false}
      style={pdfStyleList(
        {
          flexDirection: 'row-reverse',
          alignItems: 'baseline',
          justifyContent: justify,
          width: '100%',
          maxWidth: '100%',
        },
        containerStyle,
      )}
    >
      <Text
        style={pdfStyleList(
          {
            fontFamily: PDF_FONT_FAMILY,
            fontSize: amountFontSize,
            fontWeight: 'bold',
            color: amtColor,
            flexShrink: 1,
          },
          style,
          sizes ? { fontSize: amountFontSize } : null,
        )}
      >
        {`${sign}${formatted}`}
      </Text>
      <Text
        style={pdfStyleList(
          {
            fontFamily: PDF_FONT_FAMILY,
            fontSize: currencyFontSize,
            color: currColor,
            fontWeight: 'bold',
            marginRight: 3,
            flexShrink: 0,
          },
          currStyle,
          sizes ? { fontSize: currencyFontSize } : null,
        )}
      >
        {curr}
      </Text>
    </View>
  );
}

export function PdfNumberText({
  value,
  style,
  align = 'center',
}: {
  value: number | string;
  style?: PdfStyleProp;
  align?: 'left' | 'center' | 'right';
}) {
  const raw =
    typeof value === 'number' ? pdfFormatAmountLtr(value) : String(value ?? '');
  return (
    <Text
      style={pdfStyleList({ fontFamily: PDF_FONT_FAMILY, textAlign: align, direction: 'ltr' }, style)}
    >
      {raw}
    </Text>
  );
}
