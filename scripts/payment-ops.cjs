#!/usr/bin/env node
// PostgreSQL operations for the Node cashier. No channel requests or balance changes.
const fs = require('node:fs')
const path = require('node:path')
const { Client } = require('pg')
const { loadVault, decryptSecrets, readPassword } = require('./secret-vault.cjs')

function dayRange(day) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day) throw Error('Invalid bill day')
  const from = Date.parse(day + 'T00:00:00+08:00')
  return [new Date(from).toISOString(), new Date(from + 86400000).toISOString()]
}

// Only normalized, complete gross receipts for this Node instance. No floating point yuan conversion.
function parseBill(csv) {
  const [header, ...lines] = csv.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/)
  if (header !== 'tradeNo,providerOrderId,amountMinor,currency') throw Error('Unexpected bill columns')
  const ids = new Set()
  const bill = new Map()
  for (const line of lines) {
    const fields = line.split(',')
    const [tradeNo, providerOrderId, amountMinor, currency] = fields
    if (fields.length !== 4 || !/^PAY[A-Za-z0-9_-]{1,61}$/.test(tradeNo) ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(providerOrderId) || !/^[1-9]\d{0,14}$/.test(amountMinor) || currency !== 'CNY') {
      throw Error('Invalid bill row ' + (bill.size + 2))
    }
    if (bill.has(tradeNo) || ids.has(providerOrderId)) throw Error('Duplicate channel receipt')
    ids.add(providerOrderId)
    bill.set(tradeNo, { providerOrderId, amountMinor, currency })
  }
  return bill
}

function compareBill(bill, rows) {
  const differences = []
  const unmatched = new Set(bill.keys())
  let nodeTotal = 0n
  let channelTotal = 0n
  for (const item of bill.values()) channelTotal += BigInt(item.amountMinor)
  for (const row of rows) {
    const tradeNo = row.trade_no
    const receipt = bill.get(tradeNo)
    if (row.in_day) nodeTotal += BigInt(row.amount_minor)
    unmatched.delete(tradeNo)
    const reasons = []
    if (!receipt) reasons.push('node_only')
    else {
      if (!row.paid_at) reasons.push('payment_unconfirmed')
      else if (!row.in_day) reasons.push('different_day')
      if (row.provider_order_id !== receipt.providerOrderId) reasons.push('provider_order_id')
      if (row.amount_minor !== receipt.amountMinor) reasons.push('amount')
      if (row.currency !== receipt.currency) reasons.push('currency')
    }
    if (reasons.length) differences.push({ tradeNo, reasons })
  }
  for (const tradeNo of unmatched) differences.push({ tradeNo, reasons: ['channel_only'] })
  return { nodeMinor: String(nodeTotal), channelMinor: String(channelTotal), differences }
}

async function run(client, schema, args) {
  const prefix = '"' + schema.replace(/"/g, '""') + '".'
  const payments = prefix + 'payment_transactions'
  const events = prefix + 'payment_webhook_deliveries'
  const [action, id, option] = args
  if (action === 'bill' && args.length === 3) {
    const [start, end] = dayRange(id)
    const bill = parseBill(fs.readFileSync(option, 'utf8'))
    const inDay = '(paid_at >= $1 AND paid_at < $2)'
    const result = await client.query(`SELECT trade_no, provider_order_id, amount_minor::text, currency, paid_at, ${inDay} AS in_day
      FROM ${payments} WHERE provider='wechat' AND (${inDay} OR trade_no = ANY($3::varchar[]))`, [start, end, [...bill.keys()]])
    return { day: id, ...compareBill(bill, result.rows) }
  }
  if (action === 'issues' && args.length === 1) {
    const deliveries = await client.query(`SELECT merchant_id, event_id, attempt_count, next_retry_at, updated_at,
      CASE WHEN last_error ~ '^PAYMENT_[A-Z0-9_]{1,80}$' THEN last_error ELSE 'PAYMENT_CALLBACK_FAILED' END AS error_code
      FROM ${events} WHERE status='failed' ORDER BY updated_at DESC LIMIT 100`)
    const unresolved = await client.query(`SELECT merchant_id, trade_no, status, reconcile_attempts, reconcile_error, reconcile_after
      FROM ${payments} WHERE status IN ('creating','pending') AND (reconcile_error <> '' OR reconcile_attempts >= 32)
      ORDER BY reconcile_attempts DESC, updated_at LIMIT 100`)
    return { deliveries: deliveries.rows, unresolved: unresolved.rows }
  }
  if (action !== 'retry' || !/^(payment|refund)\.succeeded:[A-Za-z0-9_-]+$/.test(id) ||
      !(args.length === 2 || (args.length === 3 && option === '--execute'))) throw Error('Expected issues | bill YYYY-MM-DD file.csv | retry eventId [--execute]')
  const eligible = `event_id=$1 AND status='failed' AND next_retry_at='' AND lock_token=''
    AND EXISTS (SELECT 1 FROM ${prefix}payment_merchants m WHERE m.merchant_id=d.merchant_id AND m.status='active')
    AND (EXISTS (SELECT 1 FROM ${payments} t WHERE t.merchant_id=d.merchant_id AND t.status='paid'
        AND d.event_id='payment.succeeded:' || t.trade_no)
      OR EXISTS (SELECT 1 FROM ${prefix}payment_refunds r WHERE r.merchant_id=d.merchant_id AND r.status='succeeded'
        AND d.event_id='refund.succeeded:' || r.refund_no))`
  const columns = 'event_id,merchant_id,status,attempt_count,updated_at'
  const result = option === '--execute'
    ? await client.query(`UPDATE ${events} d SET status='pending',attempt_count=0,updated_at=$2
        WHERE ${eligible} RETURNING ${columns}`, [id, new Date().toISOString()])
    : await client.query(`SELECT ${columns} FROM ${events} d WHERE ${eligible}`, [id])
  if (result.rowCount !== 1) throw Error('No eligible exhausted delivery')
  return { mode: option ? 'requeued' : 'preview', delivery: result.rows[0] }
}

async function main() {
  const cfg = require(path.resolve(process.env.APP_CONFIG_PATH || 'config.js'))
  if (cfg.database.type !== 'postgres') throw Error('PostgreSQL required')
  const password = await readPassword({ promptText: '请输入密钥文件密码' })
  const secrets = decryptSecrets(loadVault(path.resolve(cfg.secrets?.file || 'run/secrets.enc.json')), password)
  if (!secrets.DATABASE_USERNAME || !secrets.DATABASE_PASSWORD) throw Error('Missing database credentials')
  const client = new Client({ ...cfg.database, user: secrets.DATABASE_USERNAME, password: secrets.DATABASE_PASSWORD })
  await client.connect()
  try {
    const result = await run(client, cfg.database.schema || 'public', process.argv.slice(2))
    console.log(JSON.stringify(result, null, 2))
    if (result.differences?.length) process.exitCode = 2
  } finally { await client.end() }
}
module.exports = { run, parseBill, compareBill, dayRange }
if (require.main === module) main().catch(error => {
  console.error(error.code || error.message)
  process.exitCode = 1
})
