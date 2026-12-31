import crypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

const runtime = vi.hoisted(() => ({ environment: 'test' }))

vi.mock('../src/config/runtime', () => ({
  getConfig: (key: string) => {
    if (key === 'app.env') return runtime.environment
    if (key === 'payment.wechat') return { enabled: true, notifyUrl: 'https://node.example.com/payment-hook' }
    if (key === 'payment.allowMockProvider') return true
    return undefined
  },
}))

vi.mock('../src/security/secretVault', () => ({
  getRuntimeSecret: (name: string) => ({
    PAYMENT_WECHAT_APP_ID: 'app-test',
    PAYMENT_WECHAT_MCH_ID: 'merchant-test',
    PAYMENT_WECHAT_API_V2_KEY: 'api-key-test',
  }[name]),
}))

import { defaultPaymentProviderResolver, WechatPayV2Provider } from '../src/domain/service/paymentProvider'

function signV2(fields: Record<string, string>, key: string): string {
  const canonical = Object.keys(fields).sort().map(name => `${name}=${fields[name]}`).join('&')
  return crypto.createHash('md5').update(`${canonical}&key=${key}`).digest('hex').toUpperCase()
}

function webhookXml(overrides: Record<string, string> = {}): string {
  const fields = {
    appid: 'app-test',
    mch_id: 'merchant-test',
    return_code: 'SUCCESS',
    result_code: 'SUCCESS',
    out_trade_no: 'PAY-123',
    transaction_id: 'WX-456',
    total_fee: '100',
    time_end: '20261016010101',
    ...overrides,
  }
  const signed = { ...fields, sign: signV2(fields, 'api-key-test') }
  return `<xml>${Object.entries(signed).map(([key, value]) => `<${key}>${value}</${key}>`).join('')}</xml>`
}

describe('WeChat Pay V2 provider', () => {
  it('verifies signed success events and rejects forged or unsupported refund notifications', async () => {
    const provider = new WechatPayV2Provider()
    await expect(provider.verifyWebhook({ rawBody: webhookXml() })).resolves.toMatchObject({
      eventId: 'WX-456', tradeNo: 'PAY-123', amountMinor: '100', status: 'paid',
    })
    await expect(provider.verifyWebhook({ rawBody: webhookXml().replace('<total_fee>100</total_fee>', '<total_fee>101</total_fee>') }))
      .rejects.toThrow('PAYMENT_WEBHOOK_SIGNATURE_INVALID')
    await expect(provider.verifyWebhook({ rawBody: webhookXml({ out_refund_no: 'REFUND-1' }) })).rejects.toThrow('PAYMENT_WEBHOOK_EVENT_UNSUPPORTED')
    await expect(provider.verifyWebhook({ rawBody: '<!DOCTYPE xml [<!ENTITY x SYSTEM "file:///etc/passwd">]><xml>&x;</xml>' }))
      .rejects.toThrow('PAYMENT_PROVIDER_RESPONSE_INVALID')
  })

  it('allows the mock provider only outside production', () => {
    expect(defaultPaymentProviderResolver('mock').name).toBe('mock')
    runtime.environment = 'production'
    expect(() => defaultPaymentProviderResolver('mock')).toThrow('PAYMENT_MOCK_PROVIDER_DISABLED')
    runtime.environment = 'test'
  })
})

describe('WeChat payment status evidence', () => {
  async function query(fields: Record<string,string>) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(webhookXml(fields))))
    try {
      return await new WechatPayV2Provider().queryPayment('PAY-123')
    } finally {
      vi.unstubAllGlobals()
    }
  }

  it.each([
    { result_code: 'FAIL', err_code: 'SYSTEMERROR' },
    { result_code: 'FAIL', trade_state: 'SUCCESS' },
    {}, { trade_state: 'UNKNOWN' }, { trade_state: 'REFUND' },
    { trade_state: 'SUCCESS', out_trade_no: 'PAY-wrong' },
    { trade_state: 'SUCCESS', fee_type: 'USD' },
  ])('does not invent a payment outcome for %j', async fields => {
    await expect(query(fields)).rejects.toThrow()
  })

  it.each([
    ['SUCCESS', 'paid'], ['NOTPAY', 'pending'], ['USERPAYING', 'pending'],
    ['CLOSED', 'cancelled'], ['REVOKED', 'cancelled'], ['PAYERROR', 'failed'],
  ])('maps %s only after validating the query', async (trade_state, status) => {
    await expect(query({ trade_state })).resolves.toMatchObject({ status })
  })
})

it('keeps a signed WeChat business error recoverable by a later payment notification or query', async () => {
  const { PaymentService } = await import('../src/domain/service/payment')
  const { PaymentTransactionDO, PaymentMerchantDO, PaymentWebhookDeliveryDO } = await import('../src/domain/mapper/entity')
  const { createInMemoryDataSource } = await import('./helpers/inMemoryDataSource')
  for (const status of ['pending', 'failed']) {
    const db = createInMemoryDataSource()
    const service = new PaymentService({ dataSource: db, provider: new WechatPayV2Provider() })
    const merchant = { merchantId: 'shop', callbackUrl: 'https://example.com/hook' }
    await db.getRepository(PaymentMerchantDO).save(merchant)
    await db.getRepository(PaymentTransactionDO).save({
      status, merchantId: 'shop', tradeNo: 'PAY-123', amountMinor: '100', currency: 'CNY', provider: 'wechat',
    })
    const query = () => service.queryProviderPayment(merchant as any, 'PAY-123')
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(webhookXml({ result_code: 'FAIL', err_code: 'SYSTEMERROR' })))
      .mockResolvedValueOnce(new Response(webhookXml({ trade_state: 'SUCCESS' }))))
    try {
      await expect(query()).rejects.toThrow('PAYMENT_PROVIDER_REQUEST_FAILED')
      expect((await service.queryTransaction(merchant, 'PAY-123')).status).toBe(status)
      if (status === 'failed') expect((await query()).status).toBe('paid')
      await service.handleProviderWebhook('wechat', { rawBody: webhookXml() })
      expect((await service.queryTransaction(merchant, 'PAY-123')).status).toBe('paid')
      expect(await db.getRepository(PaymentWebhookDeliveryDO).find()).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  }
})
