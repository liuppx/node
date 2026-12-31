import { MigrationInterface, QueryRunner } from 'typeorm'

function schemaOf(runner: QueryRunner) {
    const schema = (runner.connection.options as { schema?: string }).schema || 'public'
    return '"' + schema.replace(/"/g, '""') + '"'
}

export class PaymentReconciliation20261231000000 implements MigrationInterface {
    async up(runner: QueryRunner) {
        const table = `${schemaOf(runner)}."payment_transactions"`
        await runner.query(`ALTER TABLE ${table}
            ADD COLUMN reconcile_after varchar(64) NOT NULL DEFAULT '',
            ADD COLUMN reconcile_attempts integer NOT NULL DEFAULT 0,
            ADD COLUMN reconcile_error varchar(64) NOT NULL DEFAULT ''`)
        await runner.query(`CREATE INDEX idx_payment_reconcile ON ${table} (reconcile_after, created_at, uid)
            WHERE status IN ('creating', 'pending')`)
    }

    async down(runner: QueryRunner) {
        await runner.query(`ALTER TABLE ${schemaOf(runner)}."payment_transactions"
            DROP COLUMN reconcile_after, DROP COLUMN reconcile_attempts, DROP COLUMN reconcile_error`)
    }
}
