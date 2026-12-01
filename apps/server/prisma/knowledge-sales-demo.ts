import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { applyKnowledgeManifest } from './knowledge-publications';

export const salesDemoCutoff = '2026-11-26T16:00:00.000Z';

export async function installSalesKnowledgeDemo(
  prisma: PrismaClient,
  {
    spaceId,
    userId,
    source,
    manifest,
  }: {
    spaceId: string;
    userId: string;
    source: string;
    manifest: string;
  },
) {
  // The mapping points at this immutable snapshot. An existing database is never replaced.
  writeFileSync(source, '', { flag: 'wx' });
  try {
    const dateCutoff = salesDemoCutoff;
    const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const business = new sqlite.DatabaseSync(source);
    try {
      business.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, day TEXT, channel TEXT, cents INTEGER, paid INTEGER, test INTEGER);
      INSERT INTO orders VALUES
        (1, '2026-11-05', '微信', 100000, 1, 0),
        (2, '2026-10-25', '微信', 80000, 1, 0),
        (3, '2026-11-25', '商城', 60000, 1, 0),
        (4, '2026-11-26', '微信', 20000, 1, 0),
        (5, '2026-11-05', '微信', 10000, 0, 0),
        (6, '2026-11-05', '微信', 10000, 1, 1);
      CREATE TABLE refunds (order_id INTEGER, cents INTEGER, status TEXT, success_at TEXT);
      INSERT INTO refunds VALUES
        (1, 10000, 'success', '2026-11-20T00:00:00.000Z'),
        (1, 2000, 'success', '2026-11-20T00:00:00.000Z'),
        (1, 9900, 'pending', NULL),
        (2, 8000, 'success', '2026-11-02T00:00:00.000Z'),
        (3, 5000, 'success', '2026-11-26T15:59:59.999Z'),
        (3, 7000, 'success', '${dateCutoff}');
      CREATE TABLE net_sales_20261126 AS
      SELECT day, channel, 'channel' AS grain, SUM(orders.cents) AS paid_cents,
             SUM(COALESCE(settled.cents, 0)) AS refund_cents,
             SUM(orders.cents - COALESCE(settled.cents, 0)) AS net_cents
      FROM orders
      LEFT JOIN (
        SELECT order_id, SUM(cents) AS cents
        FROM refunds
        WHERE status = 'success' AND success_at < '${dateCutoff}'
        GROUP BY order_id
      ) settled ON settled.order_id = orders.id
      WHERE paid = 1 AND test = 0
      GROUP BY day, channel;
      INSERT INTO net_sales_20261126
      SELECT day, '全部渠道', 'total', SUM(paid_cents), SUM(refund_cents), SUM(net_cents)
      FROM net_sales_20261126 WHERE grain = 'channel' GROUP BY day;

    `);
    } finally {
      business.close();
    }

    return await prisma.$transaction(
      async (tx) => {
        const connection = await tx.dataConnection.create({
          data: {
            spaceId,
            name: '商城固定样例',
            kind: 'sqlite',
            settings: JSON.stringify({ path: source }),
          },
        });
        const table = 'net_sales_20261126';
        const dataset = await tx.dataset.create({
          data: {
            spaceId,
            connectionId: connection.id,
            key: 'net_sales',
            name: '净销售额快照',
            kind: 'table',
            grain: '支付日 × 汇总层级 × 渠道。总计与渠道记录分开使用。',
            contract: JSON.stringify({ table }),
            timeFieldKey: 'day',
          },
        });
        const datasetId = dataset.id;
        let netFieldId = '';
        await tx.datasetGrant.create({ data: { spaceId, datasetId, userId } });
        const fieldKeys = ['day', 'channel', 'grain', 'paid_cents', 'refund_cents', 'net_cents'];
        const fieldMapEntries: [string, string][] = [];
        for (const key of fieldKeys) {
          const field = await tx.datasetField.create({
            data: {
              spaceId,
              datasetId,
              key,
              name: key,
              dataType: key.endsWith('_cents') ? 'number' : 'string',
            },
          });
          if (key === 'net_cents') netFieldId = field.id;
          fieldMapEntries.push([field.id, key]);
          await tx.fieldGrant.create({ data: { spaceId, datasetId, userId, fieldId: field.id } });
        }
        const mappingContent = {
          connectionId: connection.id,
          connectionKind: 'sqlite',
          objectKind: 'table',
          objectParts: JSON.stringify([table]),
          fieldMap: JSON.stringify(
            Object.fromEntries(
              fieldMapEntries.sort(([left], [right]) => left.localeCompare(right)),
            ),
          ),
          viewDefinitionFingerprint: null,
        };
        const mapping = await tx.datasetMappingVersion.create({
          data: {
            spaceId,
            datasetId,
            version: 1,
            ...mappingContent,
            fingerprint: createHash('sha256')
              .update(JSON.stringify(mappingContent))
              .digest('base64url'),
          },
        });
        await tx.dataset.update({
          where: { id: datasetId },
          data: { activeMappingVersionId: mapping.id },
        });
        const snapshot = await tx.datasetSnapshot.create({
          data: {
            spaceId,
            datasetId,
            status: 'succeeded',
            storageRef: table,
            dataAsOf: dateCutoff,
          },
        });
        const snapshotId = snapshot.id;
        await tx.activeDatasetSnapshot.create({ data: { spaceId, datasetId, snapshotId } });
        await tx.metric.create({
          data: {
            spaceId,
            datasetId,
            key: 'net_sales',
            name: '净销售额',
            definition: JSON.stringify({
              formula: '支付金额减去成功退款金额',
              unit: '人民币分',
              filters: '已支付且非测试订单；仅包括快照截止前的成功退款。',
              timeRule: '北京时间原订单支付日，半开区间。',
              dimensions: ['原订单渠道'],
              aggregation: '对每日渠道净额求和。',
              missingValues: '无退款的订单退款金额计为 0。',
            }),
          },
        });

        const query = await tx.queryDefinition.create({
          data: {
            spaceId,
            datasetId,
            kind: 'sql',
            spec: JSON.stringify({
              source: 'sql',
              datasetId,
              window: { days: 30 },
              parameters: {
                startDay: { type: 'date', default: '2026-11-01' },
                endDay: { type: 'date', default: '2026-11-26' },
                groupBy: { type: 'string', default: 'channel' },
              },
              sql: `SELECT channel AS label, SUM(net_cents) AS value,
            SUM(paid_cents) AS paid, SUM(refund_cents) AS refunded
            FROM ${table} WHERE grain = :groupBy AND day >= :startDay AND day < :endDay GROUP BY channel ORDER BY label`,
            }),
          },
        });
        const chart = await tx.chart.create({
          data: {
            spaceId,
            queryId: query.id,
            createdById: userId,
            name: '净销售额（固定演示）',
            display: JSON.stringify({ kind: 'bar', dataset: '净销售额快照' }),
          },
        });
        const chartId = chart.id;
        await tx.chartKnowledgeReference.create({
          data: { spaceId, chartId, topic: 'sales', version: 2 },
        });
        mkdirSync(join(dirname(manifest), 'sales'), { recursive: true });
        writeFileSync(
          join(dirname(manifest), 'sales', 'v2.md'),
          '# 销售经营\n\n查看按原订单支付日和渠道统计的净销售额。此版本使用固定演示快照。\n\n## 使用说明\n\n统计 2026 年 11 月 1–25 日，使用 11 月 26 日结束时的退款快照。支付 1,600 元，成功退款 170 元，净销售额 1,430 元。查询金额以人民币分返回。\n',
        );
        writeFileSync(
          manifest,
          JSON.stringify({
            versions: [
              {
                topic: 'sales',
                version: 2,
                owner: '经营分析组',
                demo: true,
                reviewedBy: '仓库固定对账样例',
                aliases: ['本月净销售额'],
                objects: [
                  {
                    key: 'net-sales-model',
                    kind: 'dataset',
                    dataset: { connectionId: connection.id, datasetKey: dataset.key, fieldKeys },
                  },
                  {
                    key: 'net-sales',
                    kind: 'metric',
                    metricKey: 'net_sales',
                    aliases: ['净销额'],
                    dataset: { connectionId: connection.id, datasetKey: dataset.key },
                    dependencies: [
                      { connectionId: connection.id, datasetKey: dataset.key, fieldKeys },
                    ],
                    execution: {
                      chartId,
                      queryId: query.id,
                      mappingVersionId: mapping.id,
                      snapshotId,
                      ordersAsOf: dateCutoff,
                      parameters: ['startDay', 'endDay', 'groupBy'],
                      allowedValues: { groupBy: ['channel', 'total'] },
                    },
                  },
                ],
              },
            ],
            activate: [{ topic: 'sales', version: 2 }],
          }),
        );
        await applyKnowledgeManifest(tx, spaceId, manifest);
        const grant = { spaceId, userId, topic: 'sales' };
        await tx.knowledgeGrant.upsert({
          where: { spaceId_userId_topic: grant },
          create: grant,
          update: {},
        });
        return { chartId, datasetId, netFieldId, snapshotId };
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    rmSync(source, { force: true });
    throw error;
  }
}
