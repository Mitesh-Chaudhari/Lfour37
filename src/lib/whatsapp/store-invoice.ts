import { createAdminClient } from '@/lib/supabase/server'
import logger from '@/lib/logger'
import {
  isWhatsAppConfigured,
  normalizePhone,
  sendWhatsAppTemplate,
} from '@/lib/whatsapp'
import { buildStoreInvoiceReceiptParams } from '@/lib/whatsapp/templates'
import { erpDownloadPdf, erpGetList } from '@/lib/erpnext/client'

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
  /** Prefer Odoo partner mobile/phone */
  phone?: string | null
  /** ERPNext Customer name — used to look up mobile_no if phone missing */
  erpCustomer?: string | null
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
 * Send Veblika store_invoice_receipt after a JMN-INV is created from Odoo.
 * Failures are logged and never thrown — invoice sync must not roll back.
 */
export async function notifyStoreInvoiceReceipt(
  input: NotifyStoreInvoiceInput
): Promise<unknown | null> {
  if (!isWhatsAppConfigured()) {
    logger.warn('Store invoice WhatsApp skipped — WhatsApp not configured', {
      invoiceName: input.invoiceName,
    })
    return null
  }

  const phone = await resolvePhone(input.phone, input.erpCustomer)
  if (!phone) {
    logger.warn('Store invoice WhatsApp skipped — no customer phone', {
      invoiceName: input.invoiceName,
      customerName: input.customerName,
      erpCustomer: input.erpCustomer,
    })
    return null
  }

  if (await alreadySent(input.invoiceName, phone)) {
    logger.info('Store invoice WhatsApp skipped — already sent', {
      invoiceName: input.invoiceName,
      phone: normalizePhone(phone),
    })
    return null
  }

  try {
    const pdf = await erpDownloadPdf({
      doctype: 'Sales Invoice',
      name: input.invoiceName,
    })
    const { publicUrl, filename } = await uploadInvoicePdf(input.invoiceName, pdf)

    const variables = buildStoreInvoiceReceiptParams({
      customerName: input.customerName,
      invoiceName: input.invoiceName,
      invoiceDate: input.invoiceDate,
      amountTotal: input.amountTotal,
    })

    return await sendWhatsAppTemplate({
      phone,
      templateName: TEMPLATE_NAME,
      variables,
      headerDocumentUrl: publicUrl,
      headerDocumentFilename: filename,
    })
  } catch (error) {
    logger.error('Store invoice WhatsApp failed', {
      invoiceName: input.invoiceName,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
