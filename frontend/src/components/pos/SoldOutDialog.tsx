'use client';

// FactorPOS: a tap on a grey dish on the POS. Staff can bring it back there.

import { useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import api from '@/lib/api';
import type { Product } from '@/lib/types';

export default function SoldOutDialog(props: {
  product: Product;
  onClose: () => void;
  onAvailable: () => void;
}) {
  const t = useTranslations('pos');
  const tCommon = useTranslations('common');
  const [busy, setBusy] = useState(false);

  const bringBack = async () => {
    setBusy(true);
    try {
      await api.post(`/products/${props.product.id}/sold-out`, { soldOut: false });
      props.onAvailable();
    } catch {
      setBusy(false);
      toast.error(tCommon('saveFailed'));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('soldOutTitle', { name: props.product.name })}</DialogTitle>
          <DialogDescription>{t('soldOutAgain')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" className="h-11" onClick={props.onClose}>
            {tCommon('cancel')}
          </Button>
          <Button className="h-11" disabled={busy} onClick={() => void bringBack()}>
            {t('soldOutBack')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
