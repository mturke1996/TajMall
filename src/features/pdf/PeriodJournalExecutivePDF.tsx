import React from 'react';
import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer';
import { ReportPageFrame } from './ReportPageFrame';
import { ar } from './arabicPDF';
import { PDF, pdfBase } from './pdfBase';
import { PDF_TABLE_ROW, PDF_AR_CELL, PDF_NUM_CELL } from './pdfTable';
import { pdfReportTable, PdfReportMoney, PdfReportCaption } from './pdfReportTable';
import { TajMallPdfFooter, PdfReportHeaderFlow } from './pdfBrandKit';
import { PdfPrintLine, PdfScopeNote, PdfSignatureBlock } from './options/PdfReportExtras';
import { BRAND } from '@/lib/brand';
import type { CashboxKind } from '@/lib/db/types';

/**
 * تقرير قيد الفترة المحاسبي والتنفيذي المتقدم — طراز تاج مول الأصلي الفاخر
 */

const W_SUMMARY = {
  net: '12%',
  credit: '15%',
  debit: '15%',
  role: '20%',
  name: '26%',
  code: '12%',
} as const;

const W_DETAILED = {
  amount: '16%',
  desc: '22%',
  tenant: '22%',
  targetMonth: '18%',
  date: '13%',
  number: '9%',
} as const;

/** room a bank band needs below it: the column head and two rows, so a band is never left alone at the foot of a page */
const DETAIL_HEAD_ROOM = 96;
/** room the grand total bar and the caption need after the last table (its bottom margin is counted separately) */
const CLOSING_AFTER_TABLE = 84;
const CLOSING_AFTER_GROUP = 72;
/**
 * A detailed table is drawn as one card in two seamless halves: the last rows and the subtotal row sit in the
 * second half, so they can travel to the next page together (and, for the last bank, with the grand total bar).
 */
const DETAIL_TAIL_ROWS = 1;
const CARD_OPEN_BOTTOM = {
  borderBottomWidth: 0,
  borderBottomLeftRadius: 0,
  borderBottomRightRadius: 0,
  marginBottom: 0,
};
const CARD_OPEN_TOP = {
  borderTopWidth: 0,
  borderTopLeftRadius: 0,
  borderTopRightRadius: 0,
};

const s = StyleSheet.create({
  scopeStrip: {
    direction: 'ltr',
    flexDirection: 'row-reverse',
    justifyContent: 'space-between',
    backgroundColor: PDF.mutedBg,
    borderWidth: 1,
    borderColor: PDF.border,
    borderRadius: 3,
    paddingVertical: 8,
    paddingHorizontal: 12,
    marginBottom: 12,
  },
  scopeItem: {
    direction: 'rtl',
    alignItems: 'flex-start',
  },
  scopeLabel: {
    fontSize: 7,
    color: PDF.muted,
    fontWeight: 'bold',
    marginBottom: 2,
    textAlign: 'right',
  },
  scopeValue: {
    fontSize: 8.5,
    fontWeight: 'bold',
    color: PDF.primary,
    textAlign: 'right',
  },
  kpiStrip: {
    direction: 'ltr',
    flexDirection: 'row-reverse',
    justifyContent: 'space-between',
    gap: 8,
    backgroundColor: PDF.logoGreenSoft,
    borderWidth: 1,
    borderColor: PDF.border,
    borderRightWidth: 3.5,
    borderRightColor: PDF.logoGreen,
    borderRadius: 3,
    paddingVertical: 10,
    paddingHorizontal: 12,
    marginBottom: 14,
  },
  kpiCell: {
    direction: 'rtl',
    flex: 1,
    minWidth: 0,
  },
  kpiLabel: {
    fontSize: 7,
    color: PDF.muted,
    fontWeight: 'bold',
    marginBottom: 3,
    textAlign: 'right',
  },
  kpiValue: {
    fontSize: 10,
    fontWeight: 'bold',
    color: PDF.primary,
    textAlign: 'right',
  },
  categoryBand: {
    ...PDF_TABLE_ROW,
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: PDF.headerBg,
    paddingVertical: 9,
    paddingHorizontal: 12,
    borderRadius: 3,
    marginTop: 10,
    marginBottom: 8,
  },
  categoryBandCash: {
    backgroundColor: '#1e3a2f',
  },
  categoryBandBank: {
    backgroundColor: '#1a365d',
  },
  categoryBandTitle: {
    flex: 1,
    paddingLeft: 8,
  },
  categoryBandEyebrow: {
    fontSize: 7,
    color: 'rgba(255,255,255,0.75)',
    textAlign: 'right',
    marginBottom: 2,
  },
  categoryBandName: {
    fontSize: 11,
    fontWeight: 'bold',
    color: PDF.white,
    textAlign: 'right',
    lineHeight: 1.3,
  },
  categoryBandMeta: {
    fontSize: 7.5,
    color: 'rgba(255,255,255,0.85)',
    textAlign: 'right',
    marginTop: 2,
  },
  badgeOk: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 3,
    backgroundColor: '#dcfce7',
  },
  badgeTextOk: {
    fontSize: 7.5,
    fontWeight: 'bold',
    color: '#166534',
    textAlign: 'center',
  },
  badgeWarn: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 3,
    backgroundColor: '#fef3c7',
  },
  badgeTextWarn: {
    fontSize: 7.5,
    fontWeight: 'bold',
    color: '#92400e',
    textAlign: 'center',
  },
  rentBadgePrior: {
    backgroundColor: '#fef3c7',
    color: '#92400e',
    fontSize: 7,
    fontWeight: 'bold',
    paddingVertical: 2,
    paddingHorizontal: 5,
    borderRadius: 2,
    textAlign: 'center',
  },
  rentBadgeCurrent: {
    backgroundColor: '#dcfce7',
    color: '#166534',
    fontSize: 7,
    fontWeight: 'bold',
    paddingVertical: 2,
    paddingHorizontal: 5,
    borderRadius: 2,
    textAlign: 'center',
  },
  rentBadgeFuture: {
    backgroundColor: '#e0e7ff',
    color: '#3730a3',
    fontSize: 7,
    fontWeight: 'bold',
    paddingVertical: 2,
    paddingHorizontal: 5,
    borderRadius: 2,
    textAlign: 'center',
  },
  rentBadgeGeneral: {
    backgroundColor: '#f1f5f9',
    color: '#475569',
    fontSize: 7,
    fontWeight: 'bold',
    paddingVertical: 2,
    paddingHorizontal: 5,
    borderRadius: 2,
    textAlign: 'center',
  },
  emptyBox: {
    paddingVertical: 24,
    paddingHorizontal: 16,
    textAlign: 'center',
    fontSize: 9,
    color: PDF.muted,
    backgroundColor: PDF.rowAlt,
    borderWidth: 1,
    borderColor: PDF.border,
    borderRadius: 3,
    marginVertical: 12,
  },
});

export type PeriodJournalBankGroup = {
  cashboxId: string;
  name: string;
  kind: CashboxKind | null;
  totalDebit: number;
  totalCredit: number;
  entryCount: number;
  focusLineName: string;
  focusLineCode: string;
  focusAmount: number;
  contraLineName: string;
  contraAmount: number;
  isCredit: boolean;
  items: Array<{
    id: string;
    number: number;
    date: string;
    description: string | null;
    tenantName: string | null;
    shopNumber: string | null;
    targetRentMonth: string | null;
    targetMonthStatus: 'PRIOR' | 'CURRENT' | 'FUTURE' | 'GENERAL';
    debit: number;
    credit: number;
    amount: number;
  }>;
};

export type PeriodJournalExecutivePdfProps = {
  titleAr?: string;
  subtitleAr?: string;
  documentTitle?: string;
  periodLabel: string;
  categoryLabel?: string;
  basisLabel?: string;
  viewLevel?: 'SUMMARY_ONLY' | 'DETAILED';
  grandTotal: number;
  totalEntries: number;
  priorPeriodTotal?: number;
  priorPeriodCount?: number;
  currentPeriodTotal?: number;
  currentPeriodCount?: number;
  futurePeriodTotal?: number;
  futurePeriodCount?: number;
  /** entries whose description names no rent month; when left out, what the three above leave of the grand total */
  generalPeriodTotal?: number;
  generalPeriodCount?: number;
  bankGroups: PeriodJournalBankGroup[];
  categoriesSummary?: Array<{ name: string; code: string; count: number; total: number }>;
  paymentMethodsSummary?: Array<{ method: string; labelAr: string; count: number; total: number }>;
  /**
   * Added for the options dialog; every one is optional and a report that sets none of them renders as before.
   * One muted line under the scope strip saying which filters were applied.
   */
  scopeNote?: string;
  /** who made the report and when, printed under the totals */
  printedBy?: string;
  printedAt?: string;
  /** the «أعدّه / اعتمده» lines after the totals */
  signature?: boolean;
};

type RentMonthBucket = { total: number; count: number };

/**
 * The rent-month split the KPI strip prints. Every entry is in exactly one bucket, so the four add up to the grand
 * total: a caller that leaves the GENERAL bucket out gets what the other three leave of it (counted in thousandths,
 * so 0.1 + 0.2 leaves no drift). A bucket of 0 is a real 0, never replaced by the grand total.
 */
export function executiveRentMonthSplit(
  p: Pick<
    PeriodJournalExecutivePdfProps,
    | 'grandTotal'
    | 'totalEntries'
    | 'priorPeriodTotal'
    | 'priorPeriodCount'
    | 'currentPeriodTotal'
    | 'currentPeriodCount'
    | 'futurePeriodTotal'
    | 'futurePeriodCount'
    | 'generalPeriodTotal'
    | 'generalPeriodCount'
  >,
): { prior: RentMonthBucket; current: RentMonthBucket; future: RentMonthBucket; general: RentMonthBucket } {
  const millis = (n: number | undefined) => Math.round((n ?? 0) * 1000);
  const prior = { total: p.priorPeriodTotal ?? 0, count: p.priorPeriodCount ?? 0 };
  const current = { total: p.currentPeriodTotal ?? 0, count: p.currentPeriodCount ?? 0 };
  const future = { total: p.futurePeriodTotal ?? 0, count: p.futurePeriodCount ?? 0 };
  const general = {
    total:
      p.generalPeriodTotal ??
      (millis(p.grandTotal) - millis(prior.total) - millis(current.total) - millis(future.total)) / 1000,
    count: p.generalPeriodCount ?? Math.max(0, p.totalEntries - prior.count - current.count - future.count),
  };
  return { prior, current, future, general };
}

/** a bucket with no entry and no money is left off the KPI strip; the ones shown still add up to the grand total */
const hasBucket = (b: RentMonthBucket) => b.count > 0 || Math.abs(b.total) >= 0.0005;

export function PeriodJournalExecutivePDF({
  titleAr = 'قيد الفترة المحاسبي المعتمد',
  subtitleAr,
  documentTitle,
  periodLabel,
  categoryLabel = 'كافة البنود المحاسبية',
  basisLabel = 'التحصيل والتسجيل الفعلي',
  viewLevel = 'SUMMARY_ONLY',
  grandTotal,
  totalEntries,
  priorPeriodTotal,
  priorPeriodCount,
  currentPeriodTotal,
  currentPeriodCount,
  futurePeriodTotal,
  futurePeriodCount,
  generalPeriodTotal,
  generalPeriodCount,
  bankGroups,
  categoriesSummary = [],
  paymentMethodsSummary = [],
  scopeNote,
  printedBy,
  printedAt,
  signature,
}: PeriodJournalExecutivePdfProps) {
  const subtitle = subtitleAr || `${periodLabel} · ${categoryLabel} · ${basisLabel}`;
  const docTitle = documentTitle || `${BRAND.name} - ${titleAr} - ${periodLabel}`;
  const { prior, current, future, general } = executiveRentMonthSplit({
    grandTotal,
    totalEntries,
    priorPeriodTotal,
    priorPeriodCount,
    currentPeriodTotal,
    currentPeriodCount,
    futurePeriodTotal,
    futurePeriodCount,
    generalPeriodTotal,
    generalPeriodCount,
  });

  return (
    <Document title={docTitle} author={BRAND.fullName}>
      <Page size="A4" style={pdfBase.page} wrap>
        <View style={pdfBase.pageAccentBar} fixed />
        <View style={pdfBase.pageFlow}>
          <PdfReportHeaderFlow title={titleAr} subtitle={subtitle} titleEn="JOURNAL ENTRY" />

          {/* 1. Scope & Meta Strip */}
          <View style={scopeNote ? [s.scopeStrip, { marginBottom: 4 }] : s.scopeStrip} wrap={false}>
            <View style={s.scopeItem}>
              <Text style={s.scopeLabel}>{ar('الفترة المحاسبية')}</Text>
              <Text style={s.scopeValue}>{ar(periodLabel)}</Text>
            </View>
            <View style={s.scopeItem}>
              <Text style={s.scopeLabel}>{ar('البند المحاسبي')}</Text>
              <Text style={s.scopeValue}>{ar(categoryLabel)}</Text>
            </View>
            <View style={s.scopeItem}>
              <Text style={s.scopeLabel}>{ar('مستوى العرض')}</Text>
              <Text style={s.scopeValue}>
                {ar(viewLevel === 'SUMMARY_ONLY' ? 'مجموع فقط (لكل مصرف)' : 'تفصيلي بكافة القيود')}
              </Text>
            </View>
            <View style={s.scopeItem}>
              <Text style={s.scopeLabel}>{ar('الأساس والفرز')}</Text>
              <Text style={s.scopeValue}>{ar(basisLabel)}</Text>
            </View>
            <View style={s.scopeItem}>
              <Text style={s.scopeLabel}>{ar('إجمالي الحركة')}</Text>
              <PdfReportMoney amount={grandTotal} bold color={PDF.primary} />
            </View>
          </View>

          {scopeNote ? <PdfScopeNote text={scopeNote} /> : null}

          {/* 2. KPI Summary Cards */}
          <View style={s.kpiStrip} wrap={false}>
            <View style={s.kpiCell}>
              <Text style={s.kpiLabel}>{ar('إجمالي الحركات المسجلة')}</Text>
              <PdfReportMoney amount={grandTotal} bold color={PDF.primary} />
              <Text style={{ fontSize: 7, color: PDF.muted, textAlign: 'right', marginTop: 2 }}>
                {ar(`${totalEntries} حركة / قيد`)}
              </Text>
            </View>

            {hasBucket(prior) ? (
              <View style={s.kpiCell}>
                <Text style={s.kpiLabel}>{ar('متأخرات شهور سابقة')}</Text>
                <PdfReportMoney amount={prior.total} bold color="#b45309" showZero />
                <Text style={{ fontSize: 7, color: '#b45309', textAlign: 'right', marginTop: 2 }}>
                  {ar(`${prior.count} حركة سابقة`)}
                </Text>
              </View>
            ) : null}

            {/* always shown, with its own figure: a month with no entry for itself shows 0, not the grand total */}
            <View style={s.kpiCell}>
              <Text style={s.kpiLabel}>{ar('حركات الشهر الحالي')}</Text>
              <PdfReportMoney amount={current.total} bold color={PDF.success} showZero />
              <Text style={{ fontSize: 7, color: PDF.success, textAlign: 'right', marginTop: 2 }}>
                {ar(`${current.count} حركة حالية`)}
              </Text>
            </View>

            {hasBucket(future) ? (
              <View style={s.kpiCell}>
                <Text style={s.kpiLabel}>{ar('مقدم عن شهور لاحقة')}</Text>
                <PdfReportMoney amount={future.total} bold color="#3730a3" showZero />
                <Text style={{ fontSize: 7, color: '#3730a3', textAlign: 'right', marginTop: 2 }}>
                  {ar(`${future.count} حركة مقدمة`)}
                </Text>
              </View>
            ) : null}

            {hasBucket(general) ? (
              <View style={s.kpiCell}>
                <Text style={s.kpiLabel}>{ar('حركات بدون شهر محدد')}</Text>
                <PdfReportMoney amount={general.total} bold color="#475569" showZero />
                <Text style={{ fontSize: 7, color: '#475569', textAlign: 'right', marginTop: 2 }}>
                  {ar(`${general.count} حركة بلا شهر`)}
                </Text>
              </View>
            ) : null}

            <View style={s.kpiCell}>
              <Text style={s.kpiLabel}>{ar('الحسابات والمصارف')}</Text>
              <Text style={s.kpiValue}>{ar(`${bankGroups.length} حسابات`)}</Text>
              <Text style={{ fontSize: 7, color: PDF.muted, textAlign: 'right', marginTop: 2 }}>
                {ar('خزائن ومصارف مفصولة')}
              </Text>
            </View>
          </View>

          {/* 3. Bank / Cashbox Tables */}
          {bankGroups.length === 0 ? (
            <Text style={s.emptyBox}>{ar('لا توجد حركات أو قيود مطابقة للخيارات المحددة')}</Text>
          ) : (
            bankGroups.map((bg, bgIdx) => {
              const isCash = bg.kind === 'CASH';
              const bandStyle = isCash
                ? [s.categoryBand, s.categoryBandCash]
                : [s.categoryBand, s.categoryBandBank];
              const sectionAmount = bg.totalDebit > 0 ? bg.totalDebit : bg.totalCredit;

              const detailed = viewLevel !== 'SUMMARY_ONLY';
              const isLastGroup = bgIdx === bankGroups.length - 1;

              /* Category Band Bar — in the detailed view it carries a keep-with-next rule for its table head */
              const band = (
              <View
                style={detailed && bgIdx > 0 ? [...bandStyle, { marginTop: 24 }] : bandStyle}
                wrap={false}
                {...(detailed ? { minPresenceAhead: DETAIL_HEAD_ROOM } : {})}
              >
                <View style={s.badgeOk}>
                  <Text style={s.badgeTextOk}>
                    {ar(viewLevel === 'SUMMARY_ONLY' ? 'قيد مجمّع متوازن' : `${bg.entryCount} حركة`)}
                  </Text>
                </View>
                <View style={s.categoryBandTitle}>
                  <Text style={s.categoryBandEyebrow}>
                    {ar(
                      isCash
                        ? 'الخزينة النقدية الرئيسية · قيد المقبوضات النقدية'
                        : `الحساب المصرفي · ${bg.name}`
                    )}
                  </Text>
                  <Text style={s.categoryBandName}>{ar(bg.name)}</Text>
                  <Text style={s.categoryBandMeta}>
                    {ar(
                      `إجمالي حركة الحساب: ${sectionAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} د.ل · عدد الحركات: ${bg.entryCount}`
                    )}
                  </Text>
                </View>
              </View>
              );

              // ================= 3A: SUMMARY ONLY (مجموع البند فقط) =================
              const summaryTable = (
                <View style={pdfReportTable.tableWrap}>
                  <View style={pdfReportTable.tableHead} fixed>
                    <Text style={[pdfReportTable.th, { width: W_SUMMARY.net }]}>{ar('الصافي')}</Text>
                    <Text style={[pdfReportTable.th, { width: W_SUMMARY.credit }]}>{ar('دائن')}</Text>
                    <Text style={[pdfReportTable.th, { width: W_SUMMARY.debit }]}>{ar('مدين')}</Text>
                    <Text style={[pdfReportTable.thAr, { width: W_SUMMARY.role }]}>{ar('الدور المحاسبي')}</Text>
                    <Text style={[pdfReportTable.thAr, { width: W_SUMMARY.name }]}>{ar('الطرف / الحساب')}</Text>
                    <Text style={[pdfReportTable.th, { width: W_SUMMARY.code }]}>{ar('الرمز')}</Text>
                  </View>

                  {/* Line 1: Focus Category (البند المحدد) */}
                  <View
                    style={[pdfReportTable.tableRow, { backgroundColor: PDF.logoGreenSoft }]}
                    wrap={false}
                  >
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.net }]}>
                      <PdfReportMoney amount={bg.focusAmount} bold showZero />
                    </View>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.credit }]}>
                      <PdfReportMoney
                        amount={bg.isCredit ? bg.focusAmount : 0}
                        bold
                        color={bg.isCredit ? PDF.danger : undefined}
                        showZero
                      />
                    </View>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.debit }]}>
                      <PdfReportMoney
                        amount={!bg.isCredit ? bg.focusAmount : 0}
                        bold
                        color={!bg.isCredit ? PDF.success : undefined}
                        showZero
                      />
                    </View>
                    <Text
                      style={[
                        pdfReportTable.tdAr,
                        { width: W_SUMMARY.role, fontWeight: 'bold', color: PDF.primary },
                      ]}
                    >
                      {ar(bg.isCredit ? 'دائن — إجمالي البند' : 'مدين — إجمالي البند')}
                    </Text>
                    <View style={{ width: W_SUMMARY.name, ...pdfReportTable.tdAr }}>
                      <Text style={{ fontSize: 9, fontWeight: 'bold', color: PDF.text }}>
                        {ar(bg.focusLineName)}
                      </Text>
                      <Text style={{ fontSize: 7, color: PDF.muted }}>
                        {ar('إجمالي حركة الفترة للبند')}
                      </Text>
                    </View>
                    <Text style={[pdfReportTable.tdMuted, { width: W_SUMMARY.code, fontWeight: 'bold' }]}>
                      {ar(bg.focusLineCode || '—')}
                    </Text>
                  </View>

                  {/* Line 2: Contra Account (الخزينة/المصرف) */}
                  <View style={pdfReportTable.tableRow} wrap={false}>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.net }]}>
                      <PdfReportMoney amount={bg.contraAmount} showZero />
                    </View>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.credit }]}>
                      <PdfReportMoney
                        amount={!bg.isCredit ? bg.contraAmount : 0}
                        color={!bg.isCredit ? PDF.danger : undefined}
                        showZero
                      />
                    </View>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.debit }]}>
                      <PdfReportMoney
                        amount={bg.isCredit ? bg.contraAmount : 0}
                        color={bg.isCredit ? PDF.success : undefined}
                        showZero
                      />
                    </View>
                    <Text style={[pdfReportTable.tdAr, { width: W_SUMMARY.role }]}>
                      {ar(!bg.isCredit ? `دائن ${bg.name}` : `مدين ${bg.name}`)}
                    </Text>
                    <View style={{ width: W_SUMMARY.name, ...pdfReportTable.tdAr }}>
                      <Text style={{ fontSize: 8.5, fontWeight: 'bold', color: PDF.text }}>
                        {ar(bg.name)}
                      </Text>
                      <Text style={{ fontSize: 7, color: PDF.muted }}>
                        {ar(isCash ? 'خزينة نقدية' : 'حساب بنكي')}
                      </Text>
                    </View>
                    <Text style={[pdfReportTable.tdMuted, { width: W_SUMMARY.code }]}>
                      {ar(isCash ? '1101' : '1102')}
                    </Text>
                  </View>

                  {/* Total Double-Entry Row */}
                  <View style={pdfReportTable.totalsRow} wrap={false}>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.net }]}>
                      <PdfReportMoney amount={0} bold showZero />
                    </View>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.credit }]}>
                      <PdfReportMoney
                        amount={bg.totalCredit}
                        bold
                        color={PDF.danger}
                        showZero
                      />
                    </View>
                    <View style={[pdfReportTable.tdNum, { width: W_SUMMARY.debit }]}>
                      <PdfReportMoney
                        amount={bg.totalDebit}
                        bold
                        color={PDF.success}
                        showZero
                      />
                    </View>
                    <Text style={[pdfReportTable.tdMuted, { width: W_SUMMARY.role }]}>{ar('')}</Text>
                    <Text style={[pdfReportTable.totalsRowLabel, { width: W_SUMMARY.name }]}>
                      {ar('مجموع القيد — متوازن')}
                    </Text>
                    <Text style={[pdfReportTable.tdMuted, { width: W_SUMMARY.code }]}>{ar('')}</Text>
                  </View>
                </View>
              );

              const renderItem = (it: (typeof bg.items)[number], idx: number) => {
                const isAlt = idx % 2 === 1;
                return (
                  <View
                    key={it.id || idx}
                    style={[pdfReportTable.tableRow, isAlt ? pdfReportTable.rowAlt : {}]}
                    wrap={false}
                  >
                    <View style={[pdfReportTable.tdNum, { width: W_DETAILED.amount }]}>
                      <PdfReportMoney amount={it.amount} bold color={PDF.primary} />
                    </View>

                    <Text
                      style={[pdfReportTable.tdAr, { width: W_DETAILED.desc, fontSize: 8 }]}
                     
                    >
                      {ar(it.description || '—')}
                    </Text>

                    <View style={{ width: W_DETAILED.tenant, ...pdfReportTable.tdAr }}>
                      <Text style={{ fontSize: 8.5, fontWeight: 'bold', color: PDF.text }}>
                        {ar(it.tenantName || 'عميل / جهة عامة')}
                      </Text>
                      {it.shopNumber ? (
                        <Text style={{ fontSize: 7, color: PDF.muted }}>
                          {ar(`محل رقم: ${it.shopNumber}`)}
                        </Text>
                      ) : null}
                    </View>

                    <View style={{ width: W_DETAILED.targetMonth, alignItems: 'center' }}>
                      {it.targetMonthStatus === 'PRIOR' ? (
                        <Text style={s.rentBadgePrior}>
                          {ar(`سابق: ${it.targetRentMonth || 'متأخر'}`)}
                        </Text>
                      ) : it.targetMonthStatus === 'FUTURE' ? (
                        <Text style={s.rentBadgeFuture}>
                          {ar(`مقدم: ${it.targetRentMonth || 'مستقبلي'}`)}
                        </Text>
                      ) : it.targetMonthStatus === 'GENERAL' ? (
                        <Text style={s.rentBadgeGeneral}>{ar('بدون شهر محدد')}</Text>
                      ) : (
                        <Text style={s.rentBadgeCurrent}>
                          {ar(it.targetRentMonth || 'الشهر الحالي')}
                        </Text>
                      )}
                    </View>

                    <Text style={[pdfReportTable.tdMuted, { width: W_DETAILED.date }]}>
                      {ar(it.date ? it.date.slice(0, 10) : '—')}
                    </Text>

                    <Text
                      style={[
                        pdfReportTable.tdMuted,
                        { width: W_DETAILED.number, fontWeight: 'bold', color: PDF.primary },
                      ]}
                    >
                      {ar(`#${it.number}`)}
                    </Text>
                  </View>
                );
              };

              // ================= 3B: DETAILED (تفصيلي بكافة القيود) =================
              const detailSplit = bg.items.length > DETAIL_TAIL_ROWS;
              const topItems = detailSplit ? bg.items.slice(0, bg.items.length - DETAIL_TAIL_ROWS) : bg.items;
              const tailItems = detailSplit ? bg.items.slice(bg.items.length - DETAIL_TAIL_ROWS) : [];

              const subtotalRow = (
                <View style={pdfReportTable.totalsRow} wrap={false}>
                  <View style={[pdfReportTable.tdNum, { width: W_DETAILED.amount }]}>
                    <PdfReportMoney amount={sectionAmount} bold color={PDF.primary} />
                  </View>
                  <Text style={[pdfReportTable.totalsRowLabel, { width: '84%', textAlign: 'right' }]}>
                    {ar(`مجموع حركات ${bg.name} (${bg.items.length} حركة)`)}
                  </Text>
                </View>
              );

              const detailTable = (
                <>
                  <View style={[pdfReportTable.tableWrap, detailSplit ? CARD_OPEN_BOTTOM : {}]}>
                    <View style={pdfReportTable.tableHead} fixed>
                      <Text style={[pdfReportTable.th, { width: W_DETAILED.amount }]}>{ar('المبلغ')}</Text>
                      <Text style={[pdfReportTable.thAr, { width: W_DETAILED.desc }]}>{ar('البيان والتفاصيل')}</Text>
                      <Text style={[pdfReportTable.thAr, { width: W_DETAILED.tenant }]}>{ar('المستأجر / المحل')}</Text>
                      <Text style={[pdfReportTable.th, { width: W_DETAILED.targetMonth }]}>{ar('شهر الاستحقاق')}</Text>
                      <Text style={[pdfReportTable.th, { width: W_DETAILED.date }]}>{ar('تاريخ التسجيل')}</Text>
                      <Text style={[pdfReportTable.th, { width: W_DETAILED.number }]}>{ar('رقم السند')}</Text>
                    </View>

                    {topItems.map((it, idx) => renderItem(it, idx))}
                    {detailSplit ? null : subtotalRow}
                  </View>

                  {/* the last rows and the subtotal row: one unit (and, for the last bank, kept with the grand total bar) */}
                  {detailSplit ? (
                    <View
                      style={[pdfReportTable.tableWrap, CARD_OPEN_TOP]}
                      wrap={false}
                      {...(isLastGroup ? { minPresenceAhead: CLOSING_AFTER_TABLE } : {})}
                    >
                      {tailItems.map((it, k) => renderItem(it, topItems.length + k))}
                      {subtotalRow}
                    </View>
                  ) : null}
                </>
              );

              // the small summary groups are never split; the detailed ones flow, but their band keeps its table head with it
              if (!detailed) {
                return (
                  <View
                    key={bg.cashboxId}
                    style={{ marginBottom: 14 }}
                    wrap={false}
                    {...(isLastGroup ? { minPresenceAhead: CLOSING_AFTER_GROUP } : {})}
                  >
                    {band}
                    {summaryTable}
                  </View>
                );
              }

              return (
                <React.Fragment key={bg.cashboxId}>
                  {band}
                  {detailTable}
                </React.Fragment>
              );
            })
          )}

          {/* 4. Final Balanced Grand Total Bar — kept with the caption (14pt of air after the detailed tables, as the summary groups have) */}
          <View wrap={false} style={viewLevel !== 'SUMMARY_ONLY' && bankGroups.length > 0 ? { marginTop: 14 } : undefined}>
            <View style={pdfReportTable.totalBar}>
              <View style={pdfReportTable.totalCluster}>
                <View style={pdfReportTable.totalMini}>
                  <Text style={pdfReportTable.totalMiniLabel}>{ar('إجمالي المبلغ المعتمد')}</Text>
                  <PdfReportMoney amount={grandTotal} bold light />
                </View>
                <View style={pdfReportTable.totalMini}>
                  <Text style={pdfReportTable.totalMiniLabel}>{ar('عدد القيود والحركات')}</Text>
                  <Text style={{ fontSize: 9.5, fontWeight: 'bold', color: '#fff', textAlign: 'center' }}>
                    {ar(`${totalEntries} قيداً`)}
                  </Text>
                </View>
              </View>
              <Text style={pdfReportTable.totalLabel}>
                {ar(`الإجمالي العام لقيد الفترة — ${periodLabel}`)}
              </Text>
            </View>

            <PdfReportCaption />
          </View>

          {/* print line and signature lines: one block, so the line is never left alone on a page without its signature lines */}
          {printedBy || printedAt || signature ? (
            <View wrap={false}>
              <PdfPrintLine printedBy={printedBy} printedAt={printedAt} />
              {signature ? <PdfSignatureBlock preparedBy={printedBy} /> : null}
            </View>
          ) : null}
        </View>

        <TajMallPdfFooter fixed />
        <Text
          style={pdfBase.pageNumber}
          render={({ pageNumber, totalPages }) =>
            ar(`صفحة ${pageNumber ?? 1} من ${totalPages ?? 1}`)
          }
          fixed
        />
      </Page>
    </Document>
  );
}
