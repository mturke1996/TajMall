import { notFound } from 'next/navigation';
import { PayrollPreview } from './payroll-preview';

/** Development-only preview of the payroll screens with fictional data (no sign-in, no database). */
export default async function PayrollPreviewPage({
  searchParams,
}: {
  // Next 16: searchParams is a Promise and must be awaited.
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  if (process.env.NODE_ENV === 'production') notFound();
  const { tab } = await searchParams;
  return <PayrollPreview initialTab={(Array.isArray(tab) ? tab[0] : tab) ?? 'run'} />;
}
