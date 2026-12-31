import { describe, expect, it, vi } from 'vitest'
import { PaymentService } from '../src/domain/service/payment'
import { MockPaymentProvider } from '../src/domain/service/paymentProvider'
import { PaymentMerchantDO, PaymentTransactionDO, PaymentWebhookDeliveryDO } from '../src/domain/mapper/entity'
import { createInMemoryDataSource } from './helpers/inMemoryDataSource'
import { compareBill, dayRange, parseBill } from '../scripts/payment-ops.cjs'

vi.mock('../src/config/runtime', () => ({ getConfig: (key: string) => key === 'payment.provider' ? 'mock' : undefined }))

const success = { status: 'paid' as const, providerOrderId: 'wx1', amountMinor: '100', raw: {} }
const notification = { body: { ...success, tradeNo: 'PAY1', eventId: 'wx1' }, rawBody: '' }

async function fixture(status = 'pending') {
  const db = createInMemoryDataSource()
  const merchant = { merchantId: 'm', callbackUrl: 'https://example.test/hook', status: 'active' } as PaymentMerchantDO
  await db.getRepository(PaymentMerchantDO).save(merchant)
  const transactions = db.getRepository(PaymentTransactionDO)
  const deliveries = db.getRepository(PaymentWebhookDeliveryDO)
  await transactions.save({
    tradeNo: 'PAY1', externalOrderId: 'order', merchantId: 'm', amountMinor: '100', currency: 'CNY',
    provider: 'mock', status, reconcileAttempts: 0, reconcileAfter: '', createdAt: '2020-01-01T00:00:00Z',
  })
  const provider = new MockPaymentProvider()
  const query = vi.spyOn(provider, 'queryPayment').mockResolvedValue(success)
  const deliver = vi.fn(async () => ({ status: 200 }))
  const service = new PaymentService({ dataSource: db, provider, deliverWebhook: deliver, secrets: { encrypt: x => x, decrypt: x => x } })
  const current = () => transactions.findOneBy({ tradeNo: 'PAY1' })
  return { service, transactions, deliveries, current, query, merchant, deliver }
}

describe('cashier recovery', () => {
  it('preserves payment on a channel error and accepts late success once', async () => {
    const f = await fixture()
    f.query.mockRejectedValueOnce(new Error('system error'))
    await expect(f.service.queryProviderPayment(f.merchant, 'PAY1')).rejects.toThrow('PAYMENT_PROVIDER_REQUEST_FAILED')
    expect((await f.current()).status).toBe('pending')
    await f.service.handleProviderWebhook('mock', notification)
    expect((await f.service.queryProviderPayment(f.merchant, 'PAY1')).status).toBe('paid')
    expect(f.query).toHaveBeenCalledTimes(1)
  })

  it('recovers a missed notification once and deduplicates a later notification', async () => {
    const f = await fixture()
    expect(await f.service.reconcilePaymentsOnce()).toEqual({ checked: 1, errors: 0, exhausted: 0 })
    expect((await f.current()).status).toBe('paid')
    expect((await f.service.handleProviderWebhook('mock', notification)).duplicate).toBe(true)
    expect(await f.deliveries.find()).toHaveLength(1)
    expect((await f.service.reconcilePaymentsOnce()).checked).toBe(0)
  })

  it('backs off ambiguous results, allows expired leases and stops at the retry budget', async () => {
    const f = await fixture('creating')
    f.query.mockResolvedValueOnce({ ...success, amountMinor: '101' })
    expect((await f.service.reconcilePaymentsOnce()).errors).toBe(1)
    expect(await f.current()).toMatchObject({ status: 'creating', reconcileAttempts: 1, reconcileError: 'PAYMENT_WEBHOOK_AMOUNT_MISMATCH' })
    expect((await f.service.reconcilePaymentsOnce()).checked).toBe(0)
    await f.transactions.update({ tradeNo: 'PAY1' }, { reconcileAttempts: 31, reconcileAfter: '' })
    f.query.mockRejectedValueOnce(new Error('error containing sensitive data'))
    expect((await f.service.reconcilePaymentsOnce()).exhausted).toBe(1)
    await f.transactions.update({ tradeNo: 'PAY1' }, { reconcileAfter: '' })
    expect((await f.service.reconcilePaymentsOnce()).checked).toBe(0)
    expect(await f.current()).toMatchObject({ reconcileError: 'PAYMENT_PROVIDER_REQUEST_FAILED' })
    expect((await f.service.queryProviderPayment(f.merchant, 'PAY1')).status).toBe('paid')
  })

  it('corrects a legacy failed transaction only with matching payment evidence', async () => {
    const f = await fixture('failed')
    await expect(f.service.handleProviderWebhook('mock', { ...notification, body: { ...notification.body, amountMinor: '99' } })).rejects.toThrow()
    expect((await f.current()).status).toBe('failed')
    await f.service.handleProviderWebhook('mock', notification)
    expect((await f.current()).status).toBe('paid')
    expect(await f.deliveries.find()).toHaveLength(1)
  })

  it('does not downgrade payment when a stale failed query races a notification', async () => {
    const f = await fixture()
    f.query.mockImplementationOnce(async () => {
      await f.service.handleProviderWebhook('mock', notification)
      return { ...success, status: 'failed' }
    })
    expect((await f.service.queryProviderPayment(f.merchant, 'PAY1')).status).toBe('paid')
  })

  it('filters exhausted events before the batch limit and suppresses stale success after refund', async () => {
    const f = await fixture()
    for (const eventId of ['old1','old2','old3']) {
      await f.deliveries.save({ merchantId: 'm', eventId, status: 'failed', attemptCount: 5, createdAt: '', nextRetryAt: '' })
    }
    await f.service.handleProviderWebhook('mock', notification)
    await f.deliveries.update({ eventId: 'payment.succeeded:PAY1' }, { status: 'failed', attemptCount: 1 })
    expect(await f.service.deliverCallbacksOnce(1)).toBe(1)
    expect(f.deliver).toHaveBeenCalledTimes(1)
    await f.deliveries.update({ eventId: 'payment.succeeded:PAY1' }, { status: 'pending' })
    await f.transactions.update({ tradeNo: 'PAY1' }, { status: 'refunded' })
    await f.service.deliverCallbacksOnce()
    expect(f.deliver).toHaveBeenCalledTimes(1)
    expect((await f.deliveries.findOneBy({ eventId: 'payment.succeeded:PAY1' })).lastError).toBe('PAYMENT_CALLBACK_NO_LONGER_PAID')
  })
})

it('compares gross CNY receipts by trade number and detects duplicates, missing or offsetting entries', () => {
  expect(dayRange('2026-12-31')).toEqual(['2026-12-30T16:00:00.000Z','2026-12-31T16:00:00.000Z'])
  const csv = 'tradeNo,providerOrderId,amountMinor,currency\nPAY1,wx1,100,CNY\nPAY2,wx2,50,CNY'
  expect(() => parseBill(csv + '\nPAY1,wx3,100,CNY')).toThrow('Duplicate')
  expect(() => parseBill(csv.replace('100', '1.00'))).toThrow()
  const row = { trade_no: 'PAY1', provider_order_id: 'wx1', amount_minor: '99', currency: 'CNY', paid_at: 'now', in_day: true }
  expect(compareBill(parseBill(csv), [row, { ...row, trade_no: 'PAY3', amount_minor: '51' }])).toEqual({
    nodeMinor: '150', channelMinor: '150', differences: [
      { tradeNo: 'PAY1', reasons: ['amount'] }, { tradeNo: 'PAY3', reasons: ['node_only'] }, { tradeNo: 'PAY2', reasons: ['channel_only'] },
    ],
  })
})
