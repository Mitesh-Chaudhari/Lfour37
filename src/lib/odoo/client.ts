const DEFAULT_URL = "https://yadevi.odoo.com"
const DEFAULT_DB = "yadevi"

type JsonRpcResult = {
  result?: unknown
  error?: { message?: string; data?: { message?: string } }
}

export class OdooError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OdooError"
  }
}

export function isOdooConfigured(): boolean {
  return Boolean(
    process.env.ODOO_USERNAME?.trim() && process.env.ODOO_API_KEY?.trim()
  )
}

function odooUrl(): string {
  return (process.env.ODOO_URL || DEFAULT_URL).replace(/\/$/, "")
}

function odooDb(): string {
  return process.env.ODOO_DB?.trim() || DEFAULT_DB
}

async function jsonRpc(
  service: string,
  method: string,
  args: unknown[]
): Promise<unknown> {
  const response = await fetch(`${odooUrl()}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "call",
      params: { service, method, args },
      id: Date.now(),
    }),
  })

  const raw = await response.text()
  let body: JsonRpcResult | null = null
  try {
    body = JSON.parse(raw) as JsonRpcResult
  } catch {
    throw new OdooError(`Odoo returned non-JSON (${response.status})`)
  }

  if (!response.ok) {
    throw new OdooError(`Odoo HTTP ${response.status}`)
  }
  if (body.error) {
    throw new OdooError(
      body.error.data?.message || body.error.message || "Odoo RPC error"
    )
  }
  return body.result
}

let cachedUid: number | null = null

export async function odooAuthenticate(): Promise<number> {
  if (cachedUid) return cachedUid
  if (!isOdooConfigured()) {
    throw new OdooError("Odoo is not configured")
  }

  const uid = await jsonRpc("common", "authenticate", [
    odooDb(),
    process.env.ODOO_USERNAME,
    process.env.ODOO_API_KEY,
    {},
  ])

  if (typeof uid !== "number" || uid <= 0) {
    throw new OdooError("Odoo authentication failed")
  }
  cachedUid = uid
  return uid
}

export async function odooExecuteKw(
  model: string,
  method: string,
  args: unknown[] = [],
  kwargs: Record<string, unknown> = {}
): Promise<unknown> {
  const uid = await odooAuthenticate()
  return jsonRpc("object", "execute_kw", [
    odooDb(),
    uid,
    process.env.ODOO_API_KEY,
    model,
    method,
    args,
    kwargs,
  ])
}

export type OdooInvoiceLine = {
  id: number
  productId: number | null
  name: string
  quantity: number
  priceUnit: number
  discount: number
  priceSubtotal: number
  barcode: string | null
}

export type OdooPaymentInfo = {
  journalName: string
  amount: number
  paymentDate: string | null
}

export type OdooInvoice = {
  id: number
  name: string
  date: string
  amountUntaxed: number
  amountTax: number
  amountTotal: number
  amountResidual: number
  paymentState: string
  partnerId: number | null
  partnerName: string | null
  partnerState: string | null
  /** Best available phone from res.partner (Odoo 19: phone / phone_sanitized). */
  partnerPhone: string | null
  partnerEmail: string | null
  gstTreatment: string | null
  placeOfSupply: string | null
  lines: OdooInvoiceLine[]
  payments: OdooPaymentInfo[]
}

function asRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? (value as Array<Record<string, unknown>>)
    : []
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function str(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number") return String(value)
  return ""
}

function many2oneId(value: unknown): number | null {
  if (Array.isArray(value) && typeof value[0] === "number") return value[0]
  if (typeof value === "number" && value > 0) return value
  return null
}

function many2oneName(value: unknown): string | null {
  if (Array.isArray(value) && typeof value[1] === "string") return value[1]
  return null
}

/** Highest posted customer invoice id (for first-run watermark). */
export async function fetchMaxPostedInvoiceId(): Promise<number> {
  const rows = asRecords(
    await odooExecuteKw(
      "account.move",
      "search_read",
      [
        [
          ["move_type", "=", "out_invoice"],
          ["state", "=", "posted"],
        ],
      ],
      {
        fields: ["id"],
        limit: 1,
        order: "id desc",
      }
    )
  )
  return rows[0] ? num(rows[0].id) : 0
}

const INVOICE_FIELDS = [
  "id",
  "name",
  "invoice_date",
  "date",
  "amount_untaxed",
  "amount_tax",
  "amount_total",
  "amount_residual",
  "payment_state",
  "partner_id",
  "invoice_line_ids",
  "l10n_in_gst_treatment",
  "l10n_in_state_id",
]

export async function listPostedInvoiceRefs(): Promise<
  Array<{ id: number; name: string; amountTotal: number }>
> {
  const refs: Array<{ id: number; name: string; amountTotal: number }> = []
  let offset = 0
  const page = 200
  for (;;) {
    const rows = asRecords(
      await odooExecuteKw(
        "account.move",
        "search_read",
        [
          [
            ["move_type", "=", "out_invoice"],
            ["state", "=", "posted"],
          ],
        ],
        {
          fields: ["id", "name", "amount_total"],
          limit: page,
          offset,
          order: "id asc",
        }
      )
    )
    if (!rows.length) break
    for (const row of rows) {
      refs.push({
        id: num(row.id),
        name: str(row.name),
        amountTotal: num(row.amount_total),
      })
    }
    offset += rows.length
    if (rows.length < page) break
  }
  return refs
}

async function hydrateInvoices(
  moves: Array<Record<string, unknown>>
): Promise<OdooInvoice[]> {
  if (moves.length === 0) return []

  const partnerIds = [
    ...new Set(
      moves
        .map((move) => many2oneId(move.partner_id))
        .filter((id): id is number => Boolean(id))
    ),
  ]
  const partnerById = new Map<
    number,
    {
      name: string
      state: string | null
      phone: string | null
      email: string | null
    }
  >()
  if (partnerIds.length) {
    // Odoo 19 partner has phone / phone_sanitized (no classic `mobile` field).
    const partners = asRecords(
      await odooExecuteKw(
        "res.partner",
        "search_read",
        [[["id", "in", partnerIds]]],
        {
          fields: [
            "id",
            "name",
            "state_id",
            "phone",
            "phone_sanitized",
            "email",
          ],
        }
      )
    )
    for (const partner of partners) {
      const sanitized = str(partner.phone_sanitized).trim()
      const phone = str(partner.phone).trim()
      const email = str(partner.email).trim()
      partnerById.set(num(partner.id), {
        name: str(partner.name),
        state: many2oneName(partner.state_id),
        phone: sanitized || phone || null,
        email: email || null,
      })
    }
  }

  const lineIds = [
    ...new Set(
      moves.flatMap((move) =>
        Array.isArray(move.invoice_line_ids)
          ? (move.invoice_line_ids as number[])
          : []
      )
    ),
  ]

  const rawLines = lineIds.length
    ? asRecords(
        await odooExecuteKw(
          "account.move.line",
          "search_read",
          [[["id", "in", lineIds]]],
          {
            fields: [
              "id",
              "move_id",
              "product_id",
              "name",
              "quantity",
              "price_unit",
              "discount",
              "price_subtotal",
              "display_type",
            ],
          }
        )
      )
    : []

  const productIds = [
    ...new Set(
      rawLines
        .map((line) => many2oneId(line.product_id))
        .filter((id): id is number => Boolean(id))
    ),
  ]

  const barcodeByProduct = new Map<number, string | null>()
  if (productIds.length) {
    const products = asRecords(
      await odooExecuteKw(
        "product.product",
        "search_read",
        [[["id", "in", productIds]]],
        { fields: ["id", "barcode"] }
      )
    )
    for (const product of products) {
      const id = num(product.id)
      const barcode = str(product.barcode).trim()
      barcodeByProduct.set(id, barcode || null)
    }
  }

  const moveIds = moves.map((move) => num(move.id))
  const paymentsByMove = await fetchPaymentsForMoves(moveIds)

  const linesByMove = new Map<number, OdooInvoiceLine[]>()
  for (const line of rawLines) {
    // Odoo 19 uses display_type="product" for sellable lines; older DBs use false/empty.
    const displayType = str(line.display_type)
    if (displayType && displayType !== "product") continue
    const productId = many2oneId(line.product_id)
    if (!productId) continue
    const qty = num(line.quantity)
    if (qty <= 0) continue

    const moveId = many2oneId(line.move_id)
    if (!moveId) continue

    const entry: OdooInvoiceLine = {
      id: num(line.id),
      productId,
      name: str(line.name),
      quantity: qty,
      priceUnit: num(line.price_unit),
      discount: num(line.discount),
      priceSubtotal: num(line.price_subtotal),
      barcode: barcodeByProduct.get(productId) || null,
    }
    const list = linesByMove.get(moveId) || []
    list.push(entry)
    linesByMove.set(moveId, list)
  }

  return moves.map((move) => {
    const id = num(move.id)
    const partnerId = many2oneId(move.partner_id)
    const partner = partnerId ? partnerById.get(partnerId) : null
    return {
      id,
      name: str(move.name),
      date: str(move.invoice_date || move.date).slice(0, 10),
      amountUntaxed: num(move.amount_untaxed),
      amountTax: num(move.amount_tax),
      amountTotal: num(move.amount_total),
      amountResidual: num(move.amount_residual),
      paymentState: str(move.payment_state) || "not_paid",
      partnerId,
      partnerName: partner?.name || many2oneName(move.partner_id),
      partnerState: partner?.state || null,
      partnerPhone: partner?.phone || null,
      partnerEmail: partner?.email || null,
      gstTreatment: str(move.l10n_in_gst_treatment) || null,
      placeOfSupply: many2oneName(move.l10n_in_state_id),
      lines: linesByMove.get(id) || [],
      payments: paymentsByMove.get(id) || [],
    }
  })
}

export async function fetchPostedInvoicesAfter(
  afterMoveId: number,
  limit = 20
): Promise<OdooInvoice[]> {
  const moves = asRecords(
    await odooExecuteKw(
      "account.move",
      "search_read",
      [
        [
          ["move_type", "=", "out_invoice"],
          ["state", "=", "posted"],
          ["id", ">", afterMoveId],
        ],
      ],
      {
        fields: INVOICE_FIELDS,
        limit,
        order: "id asc",
      }
    )
  )
  return hydrateInvoices(moves)
}

export async function fetchPostedInvoicesByIds(
  ids: number[]
): Promise<OdooInvoice[]> {
  if (ids.length === 0) return []
  const moves = asRecords(
    await odooExecuteKw(
      "account.move",
      "search_read",
      [
        [
          ["move_type", "=", "out_invoice"],
          ["state", "=", "posted"],
          ["id", "in", ids],
        ],
      ],
      {
        fields: INVOICE_FIELDS,
        limit: ids.length,
        order: "id asc",
      }
    )
  )
  return hydrateInvoices(moves)
}

async function fetchPaymentsForMoves(
  moveIds: number[]
): Promise<Map<number, OdooPaymentInfo[]>> {
  const result = new Map<number, OdooPaymentInfo[]>()
  if (moveIds.length === 0) return result

  try {
    const partials = asRecords(
      await odooExecuteKw(
        "account.partial.reconcile",
        "search_read",
        [
          [
            "|",
            ["debit_move_id.move_id", "in", moveIds],
            ["credit_move_id.move_id", "in", moveIds],
          ],
        ],
        {
          fields: [
            "amount",
            "debit_move_id",
            "credit_move_id",
            "max_date",
          ],
          limit: 500,
        }
      )
    )

    const amlIds = [
      ...new Set(
        partials.flatMap((row) => {
          const ids: number[] = []
          const debit = many2oneId(row.debit_move_id)
          const credit = many2oneId(row.credit_move_id)
          if (debit) ids.push(debit)
          if (credit) ids.push(credit)
          return ids
        })
      ),
    ]

    if (amlIds.length === 0) return result

    const amls = asRecords(
      await odooExecuteKw(
        "account.move.line",
        "search_read",
        [[["id", "in", amlIds]]],
        { fields: ["id", "move_id", "payment_id", "date", "journal_id"] }
      )
    )

    const amlById = new Map(amls.map((row) => [num(row.id), row]))
    const paymentIds = [
      ...new Set(
        amls
          .map((row) => many2oneId(row.payment_id))
          .filter((id): id is number => Boolean(id))
      ),
    ]

    // Counterpart moves (payment journals) often hold payment_id / journal.
    const counterpartMoveIds = [
      ...new Set(
        amls
          .map((row) => many2oneId(row.move_id))
          .filter(
            (id): id is number => Boolean(id) && !moveIds.includes(id as number)
          )
      ),
    ]
    const counterpartMoves = counterpartMoveIds.length
      ? asRecords(
          await odooExecuteKw(
            "account.move",
            "search_read",
            [[["id", "in", counterpartMoveIds]]],
            { fields: ["id", "journal_id", "date", "ref"] }
          )
        )
      : []
    const counterpartById = new Map(
      counterpartMoves.map((row) => [num(row.id), row])
    )

    // account.payment linked from payment move lines
    const counterpartAmls = counterpartMoveIds.length
      ? asRecords(
          await odooExecuteKw(
            "account.move.line",
            "search_read",
            [
              [
                ["move_id", "in", counterpartMoveIds],
                ["payment_id", "!=", false],
              ],
            ],
            { fields: ["id", "move_id", "payment_id"], limit: 500 }
          )
        )
      : []
    for (const row of counterpartAmls) {
      const paymentId = many2oneId(row.payment_id)
      if (paymentId) paymentIds.push(paymentId)
    }
    const uniquePaymentIds = [...new Set(paymentIds)]

    const payments = uniquePaymentIds.length
      ? asRecords(
          await odooExecuteKw(
            "account.payment",
            "search_read",
            [[["id", "in", uniquePaymentIds]]],
            { fields: ["id", "journal_id", "amount", "date", "move_id"] }
          )
        )
      : []
    const paymentById = new Map(payments.map((row) => [num(row.id), row]))
    const paymentByMoveId = new Map<number, (typeof payments)[number]>()
    for (const payment of payments) {
      const moveId = many2oneId(payment.move_id)
      if (moveId) paymentByMoveId.set(moveId, payment)
    }

    for (const partial of partials) {
      const debitAml = amlById.get(many2oneId(partial.debit_move_id) || -1)
      const creditAml = amlById.get(many2oneId(partial.credit_move_id) || -1)
      if (!debitAml && !creditAml) continue

      const invoiceAml = [debitAml, creditAml].find((aml) => {
        const moveId = aml ? many2oneId(aml.move_id) : null
        return Boolean(moveId && moveIds.includes(moveId))
      })
      if (!invoiceAml) continue
      const invoiceMoveId = many2oneId(invoiceAml.move_id)
      if (!invoiceMoveId) continue

      const otherAml = invoiceAml === debitAml ? creditAml : debitAml
      const otherMoveId = otherAml ? many2oneId(otherAml.move_id) : null
      const paymentId =
        many2oneId(invoiceAml.payment_id) ||
        many2oneId(otherAml?.payment_id) ||
        null
      const payment =
        (paymentId ? paymentById.get(paymentId) : null) ||
        (otherMoveId ? paymentByMoveId.get(otherMoveId) : null) ||
        null
      const counterpart = otherMoveId
        ? counterpartById.get(otherMoveId)
        : null

      const journalName =
        (payment ? many2oneName(payment.journal_id) : "") ||
        (counterpart ? many2oneName(counterpart.journal_id) : "") ||
        (otherAml ? many2oneName(otherAml.journal_id) : "") ||
        "Unknown"

      const paymentDate =
        (payment ? str(payment.date).slice(0, 10) : "") ||
        (counterpart ? str(counterpart.date).slice(0, 10) : "") ||
        (otherAml ? str(otherAml.date).slice(0, 10) : "") ||
        null

      const list = result.get(invoiceMoveId) || []
      list.push({
        journalName,
        amount: num(partial.amount || payment?.amount),
        paymentDate: paymentDate || null,
      })
      result.set(invoiceMoveId, list)
    }
  } catch {
    // Payments are best-effort; unpaid invoices still sync as cash-pending-style sales.
  }

  return result
}

export type OdooProduct = {
  id: number
  displayName: string
  defaultCode: string | null
  barcode: string | null
  active: boolean
  templateName: string | null
  createDate: string | null
}

/** Highest product.product id (for first-run item sync watermark). */
export async function fetchMaxProductId(): Promise<number> {
  const rows = asRecords(
    await odooExecuteKw(
      "product.product",
      "search_read",
      [[["active", "in", [true, false]]]],
      {
        fields: ["id"],
        limit: 1,
        order: "id desc",
      }
    )
  )
  return rows[0] ? num(rows[0].id) : 0
}

/** Active (and optionally archived) products with id greater than afterProductId. */
export async function fetchProductsAfter(
  afterProductId: number,
  limit = 50
): Promise<OdooProduct[]> {
  const rows = asRecords(
    await odooExecuteKw(
      "product.product",
      "search_read",
      [
        [
          ["id", ">", afterProductId],
          ["active", "=", true],
        ],
      ],
      {
        fields: [
          "id",
          "display_name",
          "default_code",
          "barcode",
          "active",
          "product_tmpl_id",
          "create_date",
        ],
        limit: Math.min(Math.max(limit, 1), 100),
        order: "id asc",
      }
    )
  )

  return rows.map((row) => ({
    id: num(row.id),
    displayName: str(row.display_name) || `Odoo product ${num(row.id)}`,
    defaultCode: str(row.default_code).trim() || null,
    barcode: str(row.barcode).trim() || null,
    active: Boolean(row.active),
    templateName: many2oneName(row.product_tmpl_id),
    createDate: str(row.create_date) || null,
  }))
}
