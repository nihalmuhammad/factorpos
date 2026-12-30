import type { Metadata } from 'next';
import '../globals.css';
import { PRODUCT_NAME } from '@/lib/product';
import { KdsHtmlLang } from '@/components/kds/KdsHtmlLang';

export const metadata: Metadata = {
  title: `${PRODUCT_NAME} KDS - Kitchen Display`,
  description: 'Kitchen Display System',
};

export default function KdsStandaloneLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen h-full flex flex-col p-4 bg-muted">
      <KdsHtmlLang />
      {children}
    </div>
  );
}
