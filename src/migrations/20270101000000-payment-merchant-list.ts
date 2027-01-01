import { MigrationInterface, QueryRunner } from 'typeorm'

function schemaOf(runner: QueryRunner) {
    const schema = (runner.connection.options as { schema?: string }).schema || 'public'
    return '"' + schema.replace(/"/g, '""') + '"'
}

export class PaymentMerchantList20270101000000 implements MigrationInterface {
    async up(runner: QueryRunner) {
        const schema = schemaOf(runner)
        await runner.query(`CREATE INDEX idx_payment_transaction_merchant_updated ON ${schema}."payment_transactions" (merchant_id, updated_at, uid)`)
        await runner.query(`CREATE INDEX idx_payment_refund_merchant_updated ON ${schema}."payment_refunds" (merchant_id, updated_at, uid)`)
    }

    async down(runner: QueryRunner) {
        const schema = schemaOf(runner)
        await runner.query(`DROP INDEX ${schema}.idx_payment_transaction_merchant_updated`)
        await runner.query(`DROP INDEX ${schema}.idx_payment_refund_merchant_updated`)
    }
}
