'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowRight, Plus, Save, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AccountingPageBody } from '@/components/accounting/accounting-page-body';
import { TajMallPdfToolbar } from '@/features/pdf/taj-mall-pdf-toolbar';
import type { ReceiptVoucherPdfModel } from '@/features/pdf/ReceiptVoucherPDF';
import { useCreateReceiptVoucher, useReceiptVouchers } from '@/lib/db/document-queries';
import { useCashboxes, useCategories } from '@/lib/db/queries';
import { receiptUiMethodToPaymentMethod } from '@/lib/receipt-voucher-db';
import {
  formatDocumentPdfExportNames,
  formatSuggestedDocNumber,
  nextDocNumber,
} from '@/lib/document-pdf-export';
import { toast } from 'sonner';
import { formatMoney, preferredCashboxId, todayISODate, parseAmountInput } from '@/lib/utils';

const METHODS: ReceiptVoucherPdfModel['method'][] = ['نقدي', 'صك', 'حوالة'];

export default function NewReceiptPage() {
  const router = useRouter();
  const createReceipt = useCreateReceiptVoucher();
  const { data: cashboxes = [] } = useCashboxes();
  const { data: revenueCategories = [] } = useCategories('REVENUE');

  const { data: existingReceipts } = useReceiptVouchers();
  // the next free number once the existing receipts are known, unless the user typed one
  const [typedNumber, setTypedNumber] = useState<string | null>(null);
  const suggestedNumber = useMemo(
    () =>
      existingReceipts
        ? nextDocNumber('RCV', existingReceipts.map((r) => r.receipt_number))
        : formatSuggestedDocNumber('RCV', 1),
    [existingReceipts],
  );
  const number = typedNumber ?? suggestedNumber;
  const [receiptDate, setReceiptDate] = useState(() => todayISODate());
  const [payer, setPayer] = useState('');
  const [cashboxChoice, setCashboxId] = useState('');
  const [categoryChoice, setCategoryId] = useState('');
  // the one picked, else the preferred cash box / first revenue item of whatever list has arrived
  const cashboxId = cashboxChoice || preferredCashboxId(cashboxes);
  const categoryId = categoryChoice || revenueCategories[0]?.id || '';
  const [method, setMethod] = useState<ReceiptVoucherPdfModel['method']>('نقدي');
  const [bank, setBank] = useState('');
  const [account, setAccount] = useState('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState([{ description: '', amount: '' }]);


  const totalAmount = useMemo(
    () =>
      lines.reduce((s, l) => {
        const n = parseAmountInput(l.amount);
        return s + (Number.isFinite(n) ? n : 0);
      }, 0),
    [lines],
  );

  const previewModel: ReceiptVoucherPdfModel = useMemo(
    () => ({
      number: number || '—',
      receiptDate: `${receiptDate}T12:00:00.000Z`,
      payer: payer || '—',
      bank: bank || undefined,
      account: account || undefined,
      method,
      lines: lines.map((l) => ({
        description: l.description || '—',
        amount: parseAmountInput(l.amount) || 0,
      })),
      total: totalAmount,
      notes: notes || undefined,
    }),
    [number, receiptDate, payer, bank, account, method, lines, totalAmount, notes],
  );

  const pdfExport = useMemo(
    () =>
      formatDocumentPdfExportNames({
        docKindAr: 'إيصال قبض',
        docKindEn: 'receipt-voucher',
        docNumber: number || 'draft',
        docDate: receiptDate,
        recipientOrParty: payer,
      }),
    [number, receiptDate, payer],
  );

  async function handleSave() {
    if (!number.trim() || !payer.trim()) {
      toast.error('أدخل رقم الإيصال واسم الدافع');
      return;
    }
    const normalizedLines = lines
      .map((l) => ({
        description: l.description.trim(),
        amount: parseAmountInput(l.amount),
      }))
      .filter((l) => l.description || l.amount > 0);
    if (normalizedLines.some((l) => !Number.isFinite(l.amount) || l.amount < 0)) {
      toast.error('مبلغ غير صالح في أحد البنود — أدخل رقماً موجباً بثلاث خانات عشرية على الأكثر.');
      return;
    }
    if (normalizedLines.reduce((s, l) => s + l.amount, 0) <= 0) {
      toast.error('أضف بنداً بمبلغ أكبر من صفر');
      return;
    }
    try {
      await createReceipt.mutateAsync({
        receipt_number: number,
        receipt_date: receiptDate,
        payer_name: payer,
        cashbox_id: cashboxId || undefined,
        category_id: categoryId || undefined,
        method: receiptUiMethodToPaymentMethod(method),
        bank_name: bank,
        account_number: account,
        notes,
        lines: normalizedLines,
      });
    } catch {
      // the hook already showed the error; the form stays filled so it can be saved again
      return;
    }
    router.push('/documents/receipts');
  }

  return (
    <>
      <PageHeader
        eyebrow="مركز الوثائق"
        title="إيصال قبض جديد"
        description="معاينة PDF مباشرة — ثم الحفظ"
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link href="/documents/receipts">
                <ArrowRight className="h-4 w-4 me-1" />
                رجوع
              </Link>
            </Button>
            <TajMallPdfToolbar
              fileName={pdfExport.fileName}
              shareTitle={pdfExport.shareTitle}
              shareText={pdfExport.shareText}
              render={async () => {
                const { ReceiptVoucherPDF } = await import(
                  '@/features/pdf/ReceiptVoucherPDF'
                );
                return (
                  <ReceiptVoucherPDF
                    voucher={{ ...previewModel, documentTitle: pdfExport.documentTitle }}
                  />
                );
              }}
            />
            <Button
              size="sm"
              className="bg-foreground hover:bg-foreground"
              disabled={createReceipt.isPending}
              onClick={() => void handleSave()}
            >
              <Save className="h-4 w-4 me-1" />
              حفظ الإيصال
            </Button>
          </>
        }
      />

      <AccountingPageBody>
        {/* saving only stores the document: the cashbox and revenue item are printed on it, no transaction is created */}
        <p className="mb-4 max-w-3xl rounded-lg border border-warning-line bg-warning-soft px-3 py-2 text-[12.5px] leading-relaxed text-warning-ink">
          إيصال القبض وثيقة للطباعة والأرشفة فقط: لا يُضاف مبلغه إلى الخزينة ولا إلى الإيرادات. إن لم تسجّله بعد، سجّل المبلغ من صفحة الإيرادات.
        </p>
        <Card className="p-4 sm:p-6 space-y-5 max-w-3xl">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="num">رقم الإيصال</Label>
              <Input
                id="num"
                value={number}
                onChange={(e) => {
                  setTypedNumber(e.target.value);
                }}
                dir="ltr"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="date">التاريخ</Label>
              <Input
                id="date"
                type="date"
                dir="ltr"
                value={receiptDate}
                onChange={(e) => setReceiptDate(e.target.value)}
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor="payer">استلمنا من</Label>
              <Input id="payer" value={payer} onChange={(e) => setPayer(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label>الخزينة</Label>
              <Select value={cashboxId} onValueChange={setCashboxId}>
                <SelectTrigger>
                  <SelectValue placeholder="اختر الخزينة" />
                </SelectTrigger>
                <SelectContent>
                  {cashboxes.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name_ar}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>بند الإيراد</Label>
              <Select value={categoryId} onValueChange={setCategoryId}>
                <SelectTrigger>
                  <SelectValue placeholder="اختر البند" />
                </SelectTrigger>
                <SelectContent>
                  {revenueCategories.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name_ar}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>طريقة التحصيل</Label>
              <Select value={method} onValueChange={(v) => setMethod(v as ReceiptVoucherPdfModel['method'])}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="bank">المصرف</Label>
              <Input id="bank" value={bank} onChange={(e) => setBank(e.target.value)} />
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label>بنود الإيصال</Label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setLines((prev) => [...prev, { description: '', amount: '' }])}
              >
                <Plus className="h-3.5 w-3.5 me-1" />
                بند
              </Button>
            </div>
            {lines.map((line, idx) => (
              <div key={idx} className="flex gap-2 items-end">
                <div className="flex-1 space-y-1">
                  <Label className="text-xs">البيان</Label>
                  <Input
                    value={line.description}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l, i) =>
                          i === idx ? { ...l, description: e.target.value } : l,
                        ),
                      )
                    }
                  />
                </div>
                <div className="w-32 space-y-1">
                  <Label className="text-xs">المبلغ</Label>
                  <Input
                    type="number"
                    min={0}
                    dir="ltr"
                    value={line.amount}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l, i) => (i === idx ? { ...l, amount: e.target.value } : l)),
                      )
                    }
                  />
                </div>
                {lines.length > 1 ? (
                  <Button aria-label="حذف السطر"
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="shrink-0 text-danger"
                    onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                ) : null}
              </div>
            ))}
            <p className="text-sm font-mono font-semibold text-success-ink">
              الإجمالي: {formatMoney(totalAmount)}
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="notes">ملاحظات</Label>
            <Input id="notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
        </Card>
      </AccountingPageBody>
    </>
  );
}
