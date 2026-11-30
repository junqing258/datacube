import { analyzeSql } from './sql-analysis';

const fields = ['day', 'channel', 'order_count', 'paid_amount', 'refund_amount', 'net_amount'];

describe('analyzeSql', () => {
  it('extracts dependencies from the MCP subset', () => {
    const result = analyzeSql(
      `SELECT day AS label, SUM(net_amount) AS value
       FROM sales_daily
       WHERE day >= :startDay AND day < :endDay AND channel IN (:channel)
       GROUP BY day
       ORDER BY day`,
      { table: 'sales_daily', fields, subsetOnly: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis.dependency.fields).toEqual(['channel', 'day', 'net_amount']);
    expect(result.analysis.dependency.tables).toEqual(['sales_daily']);
    expect(result.analysis.dependency.rowAggregate).toBe(false);
  });

  it('accepts LIMIT inside the MCP subset and proves its dependencies', () => {
    const result = analyzeSql(
      `SELECT session_name AS label, net_amount AS value
       FROM live_sessions
       WHERE day >= :startDay AND day < :endDay
       ORDER BY net_amount DESC, day DESC, session_name
       LIMIT 7`,
      {
        table: 'live_sessions',
        fields: ['day', 'platform', 'session_name', 'net_amount'],
        subsetOnly: true,
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis.dependency.fields).toEqual(['day', 'net_amount', 'session_name']);
    expect(result.analysis.dependency.tables).toEqual(['live_sessions']);
  });

  it('rejects constructs outside the MCP subset', () => {
    const cases = [
      ['WITH x AS (SELECT day FROM sales_daily) SELECT day FROM x', 'WITH'],
      ['SELECT a.day FROM sales_daily a JOIN sales_daily b ON a.day = b.day', 'JOIN'],
      ['SELECT COUNT(*) AS value FROM sales_daily', 'COUNT(*)'],
      ['SELECT day, CAST(net_amount AS DECIMAL(20, 4)) AS value FROM sales_daily', '算术'],
      ['SELECT CASE WHEN net_amount = 0 THEN 1 END AS value FROM sales_daily', 'CASE'],
      ['SELECT DISTINCT day FROM sales_daily', 'DISTINCT'],
    ];
    for (const [sql] of cases) {
      const result = analyzeSql(sql, { table: 'sales_daily', fields, subsetOnly: true });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe('UNSUPPORTED_SQL_SCOPE');
    }
  });

  it('proves dependencies for Web CTE, JOIN and subquery charts', () => {
    const result = analyzeSql(
      `WITH latest AS (
         SELECT warehouse, sku, available_qty, snapshot_at
         FROM stock_snapshots
         WHERE snapshot_at = (SELECT MAX(snapshot_at) FROM stock_snapshots
                              WHERE day >= :startDay AND day < :endDay)
       )
       SELECT warehouse AS label, SUM(available_qty) AS value
       FROM latest
       GROUP BY warehouse
       ORDER BY value DESC`,
      {
        table: 'stock_snapshots',
        fields: ['day', 'snapshot_at', 'warehouse', 'sku', 'available_qty'],
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis.dependency.fields).toEqual([
      'available_qty',
      'day',
      'sku',
      'snapshot_at',
      'warehouse',
    ]);
  });

  it('tracks COUNT(*) as a row-set dependency', () => {
    const result = analyzeSql(
      'SELECT receipt_status AS label, COUNT(*) AS value FROM processing_batches GROUP BY receipt_status',
      {
        table: 'processing_batches',
        fields: ['day', 'receipt_status'],
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis.dependency.rowAggregate).toBe(true);
    expect(result.analysis.dependency.fields).toEqual(['receipt_status']);
  });

  it('rejects unprovable identifiers and foreign tables', () => {
    const unknown = analyzeSql('SELECT day, mystery_column AS value FROM sales_daily', {
      table: 'sales_daily',
      fields,
    });
    expect(unknown.ok).toBe(false);

    const foreign = analyzeSql('SELECT day FROM other_table', {
      table: 'sales_daily',
      fields,
    });
    expect(foreign.ok).toBe(false);
    if (foreign.ok) return;
    expect(foreign.error.code).toBe('INVALID_QUERY');
  });

  it('accepts quoted identifiers and column aliases in ORDER BY', () => {
    const result = analyzeSql(
      `SELECT warehouse AS "仓库", SUM(available_qty) AS "库存"
       FROM stock_snapshots
       GROUP BY warehouse
       ORDER BY "库存" DESC`,
      { table: 'stock_snapshots', fields: ['warehouse', 'available_qty'] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.analysis.dependency.fields).toEqual(['available_qty', 'warehouse']);
  });
});
