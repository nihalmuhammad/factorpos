import type { Order } from '@/lib/types';
import type { DeliverySlipContact } from '@/lib/printer/delivery-slip-encoder';

/**
 * The customer block of a delivery slip: the order's own delivery address first,
 * then the customer's saved address (orders made before the address column).
 */
export function deliverySlipContactFor(order: Order): DeliverySlipContact {
  const customer = order.customer;
  const phone = customer?.phone
    ? customer.country_code && !customer.phone.startsWith(customer.country_code)
      ? `${customer.country_code} ${customer.phone}`
      : customer.phone
    : '';
  return {
    name: customer?.name || '',
    phone,
    address: order.delivery_address || customer?.address || '',
  };
}
