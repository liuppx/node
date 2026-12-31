import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { DataSource } from 'typeorm'
import { expect, it, vi } from 'vitest'
import { PaymentService } from '../src/domain/service/payment'
import { MockPaymentProvider } from '../src/domain/service/paymentProvider'
import * as entities from '../src/domain/mapper/entity'
import { AddPayments20261015100000 } from '../src/migrations/20261015100000-add-payments'
import { PaymentReconciliation20261231000000 } from '../src/migrations/20261231000000-payment-reconciliation'
import { run } from '../scripts/payment-ops.cjs'
import { Client } from 'pg'

vi.mock('../src/config/runtime', () => ({
  getConfig: (key: string) => ({ 'app.env': 'dev', 'payment.provider': 'mock', 'payment.webhookMaxAttempts': 1 }[key]),
}))

it.skipIf(!process.env.TEST_DATABASE_URL)('migrates existing payments, leases a trade once and requeues a failed delivery once', async () => {
  const schema = 'payments_' + randomUUID().replace(/-/g, '')
  const db = new DataSource({
    type: 'postgres', url: process.env.TEST_DATABASE_URL, schema, synchronize: false,
    entities: Object.values(entities).filter(entity => /^Payment.*DO$/.test(entity.name)),
  })
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL })
  await db.initialize()
  const runner = db.createQueryRunner()
  try {
    await client.connect()
    await db.query(`CREATE SCHEMA "${schema}"`)
    await new AddPayments20261015100000().up(runner)
    const migration = new PaymentReconciliation20261231000000()
    await migration.up(runner)
    const provider = new MockPaymentProvider()
    const query = vi.spyOn(provider, 'queryPayment').mockResolvedValue({
      status: 'paid', amountMinor: '100', providerOrderId: 'WX9', raw: {},
    })
    const options = {
      dataSource: db, provider, secrets: { encrypt: (x: string) => x, decrypt: (x: string) => x },
      deliverWebhook: async () => { throw Error('PAYMENT_CALLBACK_TIMEOUT') },
    }
    const service = new PaymentService(options)
    const merchant = await service.createMerchant('admin', { name: 'shop', callbackUrl: 'http://127.0.0.1:8000/pay' })
    const payment = await service.createTransaction(merchant as any, {
      externalOrderId: 'order1', amountMinor: '100', description: 'demo', idempotencyKey: 'key_00001',
    })
    await db.getRepository(entities.PaymentTransactionDO).update({ tradeNo: payment.tradeNo }, { createdAt: '2020-01-01T00:00:00Z' })
    await migration.down(runner)
    await migration.up(runner)
    const batches = await Promise.all([service.reconcilePaymentsOnce(), new PaymentService(options).reconcilePaymentsOnce()])
    expect(batches[0].checked + batches[1].checked).toBe(1)
    expect(query).toHaveBeenCalledTimes(1)
    expect((await service.queryTransaction(merchant, payment.tradeNo)).status).toBe('paid')
    expect(await service.deliverCallbacksOnce()).toBe(1)
    const event = 'payment.succeeded:' + payment.tradeNo
    expect((await run(client, schema, ['issues'])).deliveries).toMatchObject([{ event_id: event, error_code: 'PAYMENT_CALLBACK_TIMEOUT' }])
    expect((await run(client, schema, ['retry', event])).mode).toBe('preview')
    const retries = await Promise.allSettled([1, 2].map(() => run(client, schema, ['retry', event, '--execute'])))
    expect(retries.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const healthy = new PaymentService({ ...options, deliverWebhook: async () => ({ status: 200 }) })
    expect(await healthy.deliverCallbacksOnce()).toBe(1)
    await expect(run(client, schema, ['retry', event, '--execute'])).rejects.toThrow('No eligible')
  } finally {
    await client.end()
    await runner.release()
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await db.destroy()
  }
})
