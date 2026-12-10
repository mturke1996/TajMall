/**
 * قسيمة راتب موظف لشهر واحد: المستحقات يميناً، الاستقطاعات تحتها، والصافي في الأسفل.
 */
import React from 'react';
import { Text, View, StyleSheet } from '@react-pdf/renderer';
import { ReportShell } from './ReportShell';
import { ar } from './arabicPDF';
import { pdfBase, PDF } from './pdfBase';
import { PdfMoneyText } from './pdfBrandKit';
import { PDF_TABLE_ROW } from './pdfTable';
import { formatMonthKeyAr } from '@/lib/utils';
import type { PayrollAdjustment, PayrollRunLine } from '@/lib/db/payroll-queries';

/** Money fields arrive as numeric strings from PostgREST; null/blank/NaN count as 0. */
const n = (v: number | string | null | undefined): number => Number(v) || 0;

const KIND_AR = {
  BONUS: 'مكافأة',
  OVERTIME: 'عمل إضافي',
  ABSENCE: 'خصم غياب',
  PENALTY: 'جزاء',
  OTHER_DEDUCTION: 'خصم آخر',
};

const s = StyleSheet.create({
  table: { borderWidth: 0.8, borderColor: PDF.border, borderRadius: 3 },
  row: {
    ...PDF_TABLE_ROW,
    justifyContent: 'space-between',
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderBottomWidth: 0.5,
    borderBottomColor: PDF.border,
  },
  last: { borderBottomWidth: 0 },
  amount: { width: '35%' },
  /** the label and its reason take the rest of the row: a long reason wraps inside this column instead of running across the amount */
  labelCol: { width: '62%' },
  /** react-pdf does not pass a box's direction down to its text: the text carries it (the ":" and "·" of a reason keep their place) */
  label: { direction: 'rtl', fontSize: 9, color: PDF.text, textAlign: 'right' },
  hint: { direction: 'rtl', fontSize: 7.5, color: PDF.muted, textAlign: 'right', marginTop: 1 },
  subtotal: { backgroundColor: PDF.rowAlt },
  subtotalLabel: { direction: 'rtl', fontSize: 9, fontWeight: 'bold', color: PDF.text, textAlign: 'right' },
  net: {
    ...PDF_TABLE_ROW,
    justifyContent: 'space-between',
    marginTop: 14,
    paddingVertical: 12,
    paddingHorizontal: 12,
    backgroundColor: PDF.logoGreenSoft,
    borderTopWidth: 1.5,
    borderTopColor: PDF.primary,
  },
  netLabel: { fontSize: 11, fontWeight: 'bold', color: PDF.text, textAlign: 'right' },
  sign: { ...PDF_TABLE_ROW, justifyContent: 'space-between', marginTop: 40, paddingHorizontal: 12 },
  signBox: { width: '40%', borderTopWidth: 0.8, borderTopColor: PDF.border, paddingTop: 5 },
  signText: { fontSize: 8, color: PDF.muted, textAlign: 'center' },
});

function Line({ label, hint, amount, last, strong }: { label: string; hint?: string; amount: number; last?: boolean; strong?: boolean }) {
  return (
    <View style={[s.row, last ? s.last : {}, strong ? s.subtotal : {}]} wrap={false}>
      <View style={s.amount}>
        <PdfMoneyText amount={amount} align="left" style={{ fontSize: 9, fontWeight: strong ? 'bold' : 'normal' }} />
      </View>
      <View style={s.labelCol}>
        <Text style={strong ? s.subtotalLabel : s.label}>{ar(label)}</Text>
        {hint ? <Text style={s.hint}>{ar(hint)}</Text> : null}
      </View>
    </View>
  );
}

/** How the salary is paid, from the employee file: by bank when it holds an account number or an IBAN. */
export type PayslipPayment = { byBank: boolean; bankName?: string | null; account?: string | null };

/** "تحويل مصرفي · مصرف … · حساب ينتهي بـ 1234", or "نقداً"; only the last four characters of an account are printed. */
export function payslipPaymentText(payment: PayslipPayment): string {
  if (!payment.byBank) return 'نقداً';
  const account = (payment.account ?? '').replace(/\s+/g, '');
  return [
    'تحويل مصرفي',
    payment.bankName?.trim() || null,
    account ? `حساب ينتهي بـ ${account.slice(-4)}` : null,
  ].filter(Boolean).join(' · ');
}

export function PayslipPDF({
  line,
  adjustments = [],
  payment,
}: {
  line: PayrollRunLine;
  /** The approved adjustments of this month, listed under their totals for the reason. */
  adjustments?: PayrollAdjustment[];
  payment?: PayslipPayment;
}) {
  const monthAr = formatMonthKeyAr(line.period_month);
  const reasons = (kinds: string[]) =>
    adjustments
      .filter((a) => kinds.includes(a.kind) && a.status === 'APPROVED')
      .map((a) => `${KIND_AR[a.kind]}: ${a.reason}`)
      .join(' · ');

  const earnings = [
    { label: 'الراتب الأساسي', amount: n(line.base_salary) },
    { label: 'البدلات', amount: n(line.allowances) },
    { label: 'المكافآت', amount: n(line.bonuses), hint: reasons(['BONUS']) },
    { label: 'العمل الإضافي', amount: n(line.overtime), hint: reasons(['OVERTIME']) },
  ].filter((r) => r.amount > 0.0005 || r.label === 'الراتب الأساسي');

  const deductions = [
    { label: 'خصم الغياب', amount: n(line.absence_deduction), hint: reasons(['ABSENCE']) },
    { label: 'الجزاءات', amount: n(line.penalties), hint: reasons(['PENALTY']) },
    { label: 'خصومات أخرى', amount: n(line.other_deductions), hint: reasons(['OTHER_DEDUCTION']) },
    { label: 'قسط السلفة', amount: n(line.advance_repayment) },
  ].filter((r) => r.amount > 0.0005);

  const earned = n(line.base_salary) + n(line.allowances) + n(line.bonuses) + n(line.overtime);
  const deducted = deductions.reduce((acc, r) => acc + r.amount, 0);

  return (
    <ReportShell
      title="قسيمة راتب"
      titleEn="PAYSLIP"
      subtitle={`${line.employee_name} · ${monthAr}`}
      documentTitle={`قسيمة راتب ${line.employee_name} ${monthAr}`}
      periodSummary={{
        eyebrow: 'Payslip',
        title: monthAr,
        subtitle: line.employee_name,
        hint: [line.job_title, line.department].filter(Boolean).join(' · '),
      }}
      metaCells={[
        // the employee's name is already in the title line and in the period cell: a third, large copy wrapped to four lines for a long name and made this card a quarter of the page
        { label: 'صافي الراتب', moneyAmount: n(line.net), adaptiveMoney: true },
        { label: 'صُرف', moneyAmount: n(line.paid), adaptiveMoney: true },
      ]}
    >
      {/* each section (title + table) stays whole, and the net, the balance and the signatures stay together */}
      <View wrap={false}>
        <Text style={pdfBase.sectionTitle}>{ar('المستحقات')}</Text>
        <View style={s.table}>
          {earnings.map((r) => (
            <Line key={r.label} label={r.label} hint={r.hint} amount={r.amount} />
          ))}
          <Line label="إجمالي المستحقات" amount={earned} strong last />
        </View>
      </View>

      {deductions.length > 0 && (
        <View wrap={false}>
          <Text style={pdfBase.sectionTitle}>{ar('الاستقطاعات')}</Text>
          <View style={s.table}>
            {deductions.map((r) => (
              <Line key={r.label} label={r.label} hint={r.hint} amount={r.amount} />
            ))}
            <Line label="إجمالي الاستقطاعات" amount={deducted} strong last />
          </View>
        </View>
      )}

      <View wrap={false}>
        <View style={s.net}>
          <View style={s.amount}>
            <PdfMoneyText amount={n(line.net)} align="left" style={{ fontSize: 13, fontWeight: 'bold' }} />
          </View>
          <Text style={s.netLabel}>{ar('صافي الراتب')}</Text>
        </View>

        {n(line.outstanding) > 0.0005 && line.run_status === 'POSTED' && (
          <View style={[s.row, { marginTop: 6, borderBottomWidth: 0 }]}>
            <View style={s.amount}>
              <PdfMoneyText amount={n(line.outstanding)} align="left" style={{ fontSize: 9 }} />
            </View>
            <Text style={s.label}>{ar('المتبقي للصرف')}</Text>
          </View>
        )}

        {payment && (
          <View style={[s.row, { marginTop: 6, borderBottomWidth: 0 }]}>
            <View style={s.amount}>
              <Text style={{ fontSize: 9, textAlign: 'left' }}>{ar(payslipPaymentText(payment))}</Text>
            </View>
            <Text style={s.label}>{ar('طريقة الصرف')}</Text>
          </View>
        )}

        <View style={s.sign}>
          <View style={s.signBox}><Text style={s.signText}>{ar('توقيع المحاسب')}</Text></View>
          <View style={s.signBox}><Text style={s.signText}>{ar('توقيع الموظف بالاستلام')}</Text></View>
        </View>
      </View>
    </ReportShell>
  );
}
