import { Banknote, CreditCard, Truck } from 'lucide-react';

export const DeliveryPaymentIcon = Truck;

export const PAYMENT_METHODS = Object.freeze([
  { key: 'cash' as const, labelKey: 'pos.methodCash', icon: Banknote },
  { key: 'card' as const, labelKey: 'pos.methodCard', icon: CreditCard },
]);

export interface CustomPaymentMethod {
  id: number;
  name: string;
  is_active: boolean;
  sort_order: number;
  usage_count?: number;
  /** Dunch POS: the driver collects the money. For delivery orders only, and filled in there. */
  for_delivery?: boolean;
  /** Dunch POS: the driver still has this bill's money, so nothing comes out of the drawer. */
  refund_only_here?: boolean;
}
