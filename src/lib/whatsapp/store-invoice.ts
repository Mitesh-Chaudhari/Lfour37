import { createAdminClient } from '@/lib/supabase/server'
import logger from '@/lib/logger'
import {
  isWhatsAppConfigured,
  normalizePhone,
  sendWhatsAppTemplate,
} from '@/lib/whatsapp'
import { buildStoreInvoiceReceiptParams } from '@/lib/whatsapp/templates'
import { erpDownloadPdf, erpGet, erpGetList } from '@/lib/erpnext/client'

const TEMPLATE_NAME = 'store_invoice_receipt'
const STORAGE_BUCKET = 'product-images'
const STORAGE_PREFIX = 'store-invoices'

export type NotifyStoreInvoiceInput = {
  /** ERPNext Sales Invoice name, e.g. JMN-INV-26-00553 */
  invoiceName: string
  /** Odoo / ERPNext customer display name */
  customerName: string
  /** ISO date YYYY-MM-DD */
  invoiceDate: string
  amountTotal: number
  /** Prefer known phone */
  phone?: string | null
  /** ERPNext Customer name — used to look up mobile_no if phone missing */
  erpCustomer?: string | null
  /** Manual Send may resend; auto/dedupe skips prior successful sends */
  force?: boolean
}

export type SendStoreInvoiceResult = {
  ok: boolean
  invoiceName: string
  phone?: string
  skipped?: boolean
  reason?: string
  error?: string
}

function isValidInPhone(phone: string | null | undefined): phone is string {
  if (!phone?.trim()) return false
  const digits = phone.replace(/\D/g, '')
  return digits.length >= 10
}

async function resolvePhone(
  phone: string | null | undefined,
  erpCustomer: string | null | undefined
): Promise<string | null> {
  if (isValidInPhone(phone)) return phone.trim()

  if (!erpCustomer?.trim()) return null

  try {
    const rows = await erpGetList(
      'Customer',
      [['name', '=', erpCustomer.trim()]],
      ['name', 'mobile_no']
    )
    const mobile = String(rows[0]?.mobile_no || '').trim()
    if (isValidInPhone(mobile)) return mobile
  } catch (error) {
    logger.warn('Store invoice WhatsApp: could not read Customer mobile_no', {
      erpCustomer,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  return null
}

async function alreadySent(invoiceName: string, phone: string): Promise<boolean> {
  try {
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('whatsapp_logs')
      .select('id, template_variables')
      .eq('template_name', TEMPLATE_NAME)
      .eq('status', 'sent')
      .eq('phone', normalizePhone(phone))
      .order('created_at', { ascending: false })
      .limit(20)

    if (error) {
      logger.warn('Store invoice WhatsApp dedupe lookup failed', { error })
      return false
    }

    return (data || []).some((row) => {
      const vars = row.template_variables
      if (Array.isArray(vars)) {
        return vars.some((v) => String(v) === invoiceName)
      }
      return false
    })
  } catch (error) {
    logger.warn('Store invoice WhatsApp dedupe failed', { error })
    return false
  }
}

async function uploadInvoicePdf(
  invoiceName: string,
  pdf: Uint8Array
): Promise<{ publicUrl: string; filename: string }> {
  const admin = createAdminClient()
  const safeName = invoiceName.replace(/[^a-zA-Z0-9._-]/g, '_')
  const filename = `${safeName}.pdf`
  const path = `${STORAGE_PREFIX}/${filename}`

  const { error } = await admin.storage.from(STORAGE_BUCKET).upload(path, pdf, {
    contentType: 'application/pdf',
    upsert: true,
  })

  if (error) {
    throw new Error(`Invoice PDF upload failed: ${error.message}`)
  }

  const { data } = admin.storage.from(STORAGE_BUCKET).getPublicUrl(path)
  if (!data?.publicUrl?.startsWith('https://')) {
    throw new Error('Invoice PDF public URL missing')
  }

  return { publicUrl: data.publicUrl, filename }
}

/**
 * Send Veblika store_invoice_receipt for a known invoice payload.
 */
export async function notifyStoreInvoiceReceipt(
  input: NotifyStoreInvoiceInput
): Promise<SendStoreInvoiceResult> {
  if (!isWhatsAppConfigured()) {
    return {
      ok: false,
      invoiceName: input.invoiceName,
      error: 'WhatsApp is not configured',
    }
  }

  const phone = await resolvePhone(input.phone, input.erpCustomer)
  if (!phone) {
    return {
      ok: false,
      invoiceName: input.invoiceName,
      error: 'Customer has no mobile/phone on ERPNext Customer',
    }
  }

  if (!input.force && (await alreadySent(input.invoiceName, phone))) {
    return {
      ok: true,
      skipped: true,
      invoiceName: input.invoiceName,
      phone: normalizePhone(phone),
      reason: 'Already sent',
    }
  }

  try {
    const pdf = await erpDownloadPdf({
      doctype: 'Sales Invoice',
      name: input.invoiceName,
    })
    const { publicUrl, filename } = await uploadInvoicePdf(
      input.invoiceName,
      pdf
    )

    const variables = buildStoreInvoiceReceiptParams({
      customerName: input.customerName,
      invoiceName: input.invoiceName,
      invoiceDate: input.invoiceDate,
      amountTotal: input.amountTotal,
    })

    const sent = await sendWhatsAppTemplate({
      phone,
      templateName: TEMPLATE_NAME,
      variables,
      headerDocumentUrl: publicUrl,
      headerDocumentFilename: filename,
    })

    if (!sent) {
      return {
        ok: false,
        invoiceName: input.invoiceName,
        phone: normalizePhone(phone),
        error: 'Veblika send failed — check whatsapp_logs',
      }
    }

    return {
      ok: true,
      invoiceName: input.invoiceName,
      phone: normalizePhone(phone),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('Store invoice WhatsApp failed', {
      invoiceName: input.invoiceName,
      error: message,
    })
    return {
      ok: false,
      invoiceName: input.invoiceName,
      phone: normalizePhone(phone),
      error: message,
    }
  }
}

/**
 * Manual Send from ERPNext: load Sales Invoice + Customer phone, then WhatsApp.
 */
export async function sendStoreInvoiceFromErpNext(
  invoiceName: string,
  options: { force?: boolean } = {}
): Promise<SendStoreInvoiceResult> {
  const name = String(invoiceName || '').trim()
  if (!name) {
    return { ok: false, invoiceName: '', error: 'invoice_name is required' }
  }

  const doc = await erpGet('Sales Invoice', name)
  if (!doc?.name) {
    return { ok: false, invoiceName: name, error: 'Sales Invoice not found' }
  }
  if (Number(doc.docstatus) !== 1) {
    return {
      ok: false,
      invoiceName: name,
      error: 'Only submitted Sales Invoices can be sent',
    }
  }

  const customer = String(doc.customer || '').trim()
  const customerName = String(
    doc.customer_name || doc.customer || 'Customer'
  ).trim()

  return notifyStoreInvoiceReceipt({
    invoiceName: name,
    customerName,
    invoiceDate: String(doc.posting_date || '').slice(0, 10),
    amountTotal: Number(doc.grand_total) || 0,
    erpCustomer: customer,
    force: options.force !== false,
  })
}
