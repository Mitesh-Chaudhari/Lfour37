import { NextRequest, NextResponse } from 'next/server'
import { sendStoreInvoiceFromErpNext } from '@/lib/whatsapp/store-invoice'
import logger from '@/lib/logger'

export const dynamic = 'force-dynamic'

function isAuthorized(request: NextRequest): boolean {
  const authorization = request.headers.get('authorization')
  const accepted = [
    process.env.ERPNEXT_WHATSAPP_SEND_SECRET,
    process.env.ODOO_CRON_SECRET,
    process.env.CRON_SECRET,
    process.env.ERPNEXT_CRON_SECRET,
    process.env.DELHIVERY_CRON_SECRET,
  ].filter((value): value is string => Boolean(value && value.trim()))

  return Boolean(
    authorization &&
      accepted.some((secret) => authorization === `Bearer ${secret}`)
  )
}

/**
 * Manual store invoice WhatsApp send (called from ERPNext "Send → Send WhatsApp").
 *
 * POST { "invoice_name": "JMN-INV-26-00554", "force": true }
 * Authorization: Bearer <ERPNEXT_WHATSAPP_SEND_SECRET or ODOO_CRON_SECRET>
 */
export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const body = (await request.json().catch(() => ({}))) as {
      invoice_name?: string
      invoiceName?: string
      force?: boolean
    }
    const invoiceName = String(
      body.invoice_name || body.invoiceName || ''
    ).trim()
    if (!invoiceName) {
      return NextResponse.json(
        { error: 'invoice_name is required' },
        { status: 400 }
      )
    }

    const result = await sendStoreInvoiceFromErpNext(invoiceName, {
      force: body.force !== false,
    })

    if (!result.ok) {
      logger.warn('Manual store invoice WhatsApp failed', result)
      return NextResponse.json(result, { status: 422 })
    }

    logger.info('Manual store invoice WhatsApp sent', result)
    return NextResponse.json(result)
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Send store invoice failed'
    logger.error('Manual store invoice WhatsApp error', { error: message })
    return NextResponse.json({ ok: false, error: message }, { status: 500 })
  }
}
