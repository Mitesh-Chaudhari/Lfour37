import type { ShipmentCarrier } from '@/lib/shipment-carrier'

export const VEBLIKA_TEMPLATE_CONFIG = {
  phone_otp_verify: { language: 'en', includeOtpButton: true },
  order_confirmation_update: { language: 'en' },
  order_shipped_updated: { language: 'en', includeUrlButton: true },
  order_picked_up: { language: 'en', includeUrlButton: true },
  order_in_transit: { language: 'en', includeUrlButton: true },
  order_out_for_delivery: { language: 'en', includeUrlButton: true },
  order_delivered: { language: 'en' },
  order_review_request: { language: 'en', includeUrlButton: true },
  order_cancelled: { language: 'en' },
  exchange_requested: { language: 'en' },
  return_requested: { language: 'en' },
  return_pickup_picked_up: { language: 'en', includeUrlButton: true },
  return_pickup_received: { language: 'en' },
  exchange_pickup_picked_up: { language: 'en', includeUrlButton: true },
  exchange_pickup_received: { language: 'en' },
  welcome_lfour37: { language: 'en' },
  abandoned_cart_reminder: {
    language: 'en',
    includeUrlButton: true,
    includeImageHeader: true,
  },
  cod_prepaid_offer: { language: 'en', includeUrlButton: true },
  cod_prepaid_reminder_1: { language: 'en', includeUrlButton: true },
  cod_prepaid_reminder_2: { language: 'en', includeUrlButton: true },
  cod_prepaid_confirmed: { language: 'en' },
  /**
   * Approved in Meta/Veblika with two quick replies:
   * "YES - Send Parcel" and "NO - Don't Send".
   * Body: {{1}} name, {{2}} order number, {{3}} items, {{4}} COD amount.
   */
  cod_dispatch_confirm: { language: 'en' },
  /**
   * Store (Jamnagar / Odoo→ERPNext JMN-INV) invoice receipt.
   * DOCUMENT header + body: {{1}} name, {{2}} invoice no, {{3}} date, {{4}} amount.
   */
  store_invoice_receipt: {
    language: 'en',
    includeDocumentHeader: true,
  },
} as const

export type VeblikaTemplateName = keyof typeof VEBLIKA_TEMPLATE_CONFIG

export type ShipmentWhatsAppMilestone =
  | 'picked_up'
  | 'in_transit'
  | 'out_for_delivery'

export const SHIPMENT_MILESTONE_TEMPLATES: Record<
  ShipmentWhatsAppMilestone,
  VeblikaTemplateName
> = {
  // Skip shipment_created — AWB generate is not "shipped". First ship WhatsApp is pickup.
  picked_up: 'order_picked_up',
  in_transit: 'order_in_transit',
  out_for_delivery: 'order_out_for_delivery',
}

export function isShipmentWhatsAppMilestone(
  milestone: string
): milestone is ShipmentWhatsAppMilestone {
  return milestone in SHIPMENT_MILESTONE_TEMPLATES
}

export type ReversePickupWhatsAppMilestone =
  | 'reverse_picked_up'
  | 'reverse_dto'

export const REVERSE_PICKUP_MILESTONE_TEMPLATES: Record<
  ReversePickupWhatsAppMilestone,
  VeblikaTemplateName
> = {
  reverse_picked_up: 'return_pickup_picked_up',
  reverse_dto: 'return_pickup_received',
}

export const EXCHANGE_PICKUP_MILESTONE_TEMPLATES: Record<
  ReversePickupWhatsAppMilestone,
  VeblikaTemplateName
> = {
  reverse_picked_up: 'exchange_pickup_picked_up',
  reverse_dto: 'exchange_pickup_received',
}

export function getReversePickupTemplateName(
  milestone: ReversePickupWhatsAppMilestone,
  pickupType: 'return' | 'exchange' = 'return'
): VeblikaTemplateName {
  if (pickupType === 'exchange') {
    return EXCHANGE_PICKUP_MILESTONE_TEMPLATES[milestone]
  }
  return REVERSE_PICKUP_MILESTONE_TEMPLATES[milestone]
}

export function isReversePickupWhatsAppMilestone(
  milestone: string
): milestone is ReversePickupWhatsAppMilestone {
  return milestone in REVERSE_PICKUP_MILESTONE_TEMPLATES
}

/**
 * WhatsApp/Meta rejects newlines and very long values inside template variables.
 * Keep each value on a single line and within Meta's limits.
 */
export function sanitizeWhatsAppParam(
  value: string | number | null | undefined,
  fallback = '-'
): string {
  const text = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()

  if (!text) return fallback

  // Meta utility templates: keep variables reasonably short.
  return text.slice(0, 900)
}

/**
 * Comma-separated single-line summary (no line breaks — required by Meta).
 */
export function formatOrderItemsSummary(
  items: Array<{
    product_name: string
    variant_size?: string | null
    variant_color?: string | null
    quantity: number
  }> = []
): string {
  if (!items.length) return 'Your order items'

  return items
    .map((item) => {
      const variant = [item.variant_size, item.variant_color]
        .filter(Boolean)
        .join('/')
      const variantLabel = variant ? ` (${variant})` : ''
      return `${item.product_name}${variantLabel} x${item.quantity}`
    })
    .join(', ')
}

export function formatItemVariant(
  size?: string | null,
  color?: string | null
): string {
  const parts = [size, color].filter(Boolean)
  if (!parts.length) return '-'
  return parts.join(' / ')
}

export function formatItemLabel(
  productName: string,
  size?: string | null,
  color?: string | null
): string {
  const variant = formatItemVariant(size, color)
  if (variant === '-') return productName
  return `${productName} (${variant})`
}

export function formatWhatsAppStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    return_requested: 'Return Requested',
    return_approved: 'Return Approved',
    return_rejected: 'Return Rejected',
    cancel_requested: 'Cancellation Requested',
    cancelled: 'Cancelled',
    exchange_requested: 'Exchange Requested',
  }

  return (
    labels[status] ||
    status.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())
  )
}

export type OrderConfirmationContext = {
  orderNumber: string
  total: string
  ordersUrl: string
  itemsSummary?: string
}

/**
 * Build bodyParams for order_confirmation_update (LFOUR37 approved template).
 *
 *   {{1}} order number — "Your order {{1}} has been confirmed."
 *   {{2}} items        — under "🛍️ Items:"
 *   {{3}} total        — under "💰 Total:"
 *
 * "View your order" CTA uses a static URL baked into the approved template
 * (https://www.lfour37.com/dashboard/orders) — no button param is sent.
 */
export function buildOrderConfirmationParams(
  context: OrderConfirmationContext
): string[] {
  const fields =
    process.env.WHATSAPP_ORDER_CONFIRMATION_FIELDS?.split(',')
      .map((field) => field.trim())
      .filter(Boolean) || ['order_number', 'items_summary', 'total']

  const values: Record<string, string> = {
    order_number: sanitizeWhatsAppParam(context.orderNumber),
    items_summary: sanitizeWhatsAppParam(
      context.itemsSummary,
      'Your order items'
    ),
    total: sanitizeWhatsAppParam(context.total),
    orders_url: sanitizeWhatsAppParam(context.ordersUrl),
  }

  return fields.map(
    (field) => values[field] || sanitizeWhatsAppParam(null)
  )
}

export function getCarrierTrackingUrl(
  awb: string,
  carrier?: ShipmentCarrier | null
): string {
  const cleaned = sanitizeWhatsAppParam(awb, 'N/A')
  if (carrier === 'delhivery') {
    return `https://www.delhivery.com/track/package/${encodeURIComponent(cleaned)}`
  }
  return `https://www.dtdc.in/tracking/tracking_results.asp?Ttype=awb_no&strCnno=${encodeURIComponent(cleaned)}`
}

export function getDelhiveryTrackingUrl(
  awb: string,
  carrier?: ShipmentCarrier | null
): string {
  return getCarrierTrackingUrl(awb, carrier)
}

/**
 * Dynamic URL button suffix for shipment Track buttons.
 * Prefer Meta template button URL:
 *   https://www.lfour37.com/track/{{1}}
 * so one template works for both Delhivery and DTDC (redirect chooses carrier).
 *
 * Fallback (legacy Delhivery-only Meta templates): pass AWB only.
 */
export function getCarrierTrackingUrlButtonParam(
  awb: string,
  _carrier?: ShipmentCarrier | null
): string {
  return sanitizeWhatsAppParam(awb, 'N/A')
}

/** @deprecated Use getCarrierTrackingUrlButtonParam */
export function getDelhiveryTrackingUrlButtonParam(awb: string): string {
  return getCarrierTrackingUrlButtonParam(awb)
}

/**
 * Body params for shipment milestone templates (all 4 templates share this shape).
 *
 *   {{1}} order id
 *   {{2}} items summary
 *   {{3}} tracking number (AWB)
 *   {{4}} carrier tracking URL (DTDC for new orders, Delhivery for legacy)
 */
export function buildOrderShipmentMilestoneParams(
  orderNumber: string,
  itemsSummary: string,
  trackingNumber: string,
  carrier?: ShipmentCarrier | null
): string[] {
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(itemsSummary, 'Your order items'),
    sanitizeWhatsAppParam(trackingNumber, 'N/A'),
    sanitizeWhatsAppParam(getCarrierTrackingUrl(trackingNumber, carrier)),
  ]
}

export function buildOrderDeliveredParams(
  orderNumber: string,
  ordersUrl: string
): string[] {
  // {{1}} order id, {{2}} check order url (https://www.lfour37.com/dashboard/orders)
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(ordersUrl),
  ]
}

/** Body params for order_review_request (sent after delivery). */
export function buildOrderReviewRequestParams(
  customerFirstName: string,
  orderNumber: string
): string[] {
  return [
    sanitizeWhatsAppParam(customerFirstName, 'there'),
    sanitizeWhatsAppParam(orderNumber),
  ]
}

/** Dynamic URL button suffix → /dashboard/orders/{orderId}/review */
export function getOrderReviewUrlButtonParam(orderId: string): string {
  return sanitizeWhatsAppParam(
    `dashboard/orders/${orderId}/review`,
    'dashboard/orders'
  )
}

export function buildOrderCancelledParams(
  orderNumber: string,
  productName: string,
  variant: string,
  quantity: string,
  ordersUrl: string
): string[] {
  // {{1}} order id, {{2}} product, {{3}} variant, {{4}} qty, {{5}} track orders url
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(productName, 'Order item'),
    sanitizeWhatsAppParam(variant),
    sanitizeWhatsAppParam(quantity, '1'),
    sanitizeWhatsAppParam(ordersUrl),
  ]
}

export function buildExchangeRequestedParams(
  orderNumber: string,
  productName: string,
  variant: string,
  ordersUrl: string
): string[] {
  // {{1}} order id, {{2}} product, {{3}} variant, {{4}} track orders url
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(productName, 'Order item'),
    sanitizeWhatsAppParam(variant),
    sanitizeWhatsAppParam(ordersUrl),
  ]
}

export function buildReturnRequestedParams(
  orderNumber: string,
  itemLabel: string,
  currentStatus: string,
  ordersUrl: string
): string[] {
  // {{1}} order id, {{2}} item, {{3}} current status, {{4}} track updates url
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(itemLabel, 'Order item'),
    sanitizeWhatsAppParam(currentStatus, 'Return Requested'),
    sanitizeWhatsAppParam(ordersUrl),
  ]
}

/**
 * Body params for return_pickup_picked_up (4 vars + dynamic track button).
 *
 *   {{1}} order number
 *   {{2}} item label
 *   {{3}} reverse AWB
 *   {{4}} Delhivery tracking URL
 */
export function buildReturnPickupPickedUpParams(
  orderNumber: string,
  itemLabel: string,
  trackingNumber: string,
  carrier?: ShipmentCarrier | null
): string[] {
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(itemLabel, 'Your item'),
    sanitizeWhatsAppParam(trackingNumber, 'N/A'),
    sanitizeWhatsAppParam(getCarrierTrackingUrl(trackingNumber, carrier)),
  ]
}

/**
 * Body params for return_pickup_received (DTO at warehouse).
 *
 *   {{1}} order number
 *   {{2}} item label
 *   {{3}} orders dashboard URL
 */
export function buildReturnPickupReceivedParams(
  orderNumber: string,
  itemLabel: string,
  ordersUrl: string
): string[] {
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(itemLabel, 'Your item'),
    sanitizeWhatsAppParam(ordersUrl),
  ]
}

/**
 * Body params for exchange_pickup_picked_up (4 vars + dynamic track button).
 *
 *   {{1}} order number
 *   {{2}} original item label being collected
 *   {{3}} reverse AWB
 *   {{4}} Delhivery tracking URL
 */
export function buildExchangePickupPickedUpParams(
  orderNumber: string,
  itemLabel: string,
  trackingNumber: string,
  carrier?: ShipmentCarrier | null
): string[] {
  return buildReturnPickupPickedUpParams(
    orderNumber,
    itemLabel,
    trackingNumber,
    carrier
  )
}

/**
 * Body params for exchange_pickup_received (DTO at warehouse).
 *
 *   {{1}} order number
 *   {{2}} original item label returned
 *   {{3}} new exchange variant (size / color)
 *   {{4}} orders dashboard URL
 */
export function buildExchangePickupReceivedParams(
  orderNumber: string,
  itemLabel: string,
  exchangeVariant: string,
  ordersUrl: string
): string[] {
  return [
    sanitizeWhatsAppParam(orderNumber),
    sanitizeWhatsAppParam(itemLabel, 'Your item'),
    sanitizeWhatsAppParam(exchangeVariant, 'New size / color'),
    sanitizeWhatsAppParam(ordersUrl),
  ]
}

/**
 * URL button param for abandoned_cart_reminder Shop Now CTA.
 * Template URL is typically `https://yourdomain.com/{{1}}` → pass `cart`.
 */
export function getAbandonedCartUrlButtonParam(path = 'cart'): string {
  return sanitizeWhatsAppParam(path.replace(/^\//, ''), 'cart')
}

/**
 * Body params for store_invoice_receipt (DOCUMENT header template).
 *
 *   {{1}} customer first name
 *   {{2}} ERPNext invoice name (JMN-INV-…)
 *   {{3}} invoice date (e.g. 22 Nov 2026)
 *   {{4}} grand total (e.g. 2499.00)
 */
export function buildStoreInvoiceReceiptParams(input: {
  customerName: string
  invoiceName: string
  invoiceDate: string
  amountTotal: number | string
}): string[] {
  const firstName =
    String(input.customerName || '')
      .trim()
      .split(/\s+/)[0] || 'there'

  let dateLabel = String(input.invoiceDate || '').trim()
  const parsed = Date.parse(dateLabel)
  if (Number.isFinite(parsed)) {
    dateLabel = new Date(parsed).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    })
  }

  const amount = Number(input.amountTotal)
  const amountLabel = Number.isFinite(amount)
    ? amount.toFixed(2)
    : String(input.amountTotal || '0')

  return [
    sanitizeWhatsAppParam(firstName, 'there'),
    sanitizeWhatsAppParam(input.invoiceName),
    sanitizeWhatsAppParam(dateLabel, '-'),
    sanitizeWhatsAppParam(amountLabel, '0.00'),
  ]
}
