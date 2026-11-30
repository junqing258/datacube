/**
 * Backfills the field-grant and mapping-version model for datasets registered
 * before explicit field authorization. Safe to run repeatedly.
 *
 * - Existing explicit field lists are preserved.
 * - Members with a dataset grant and no field list receive the dataset's
 *   non-sensitive fields.
 * - Every dataset receives an immutable mapping version bound to its current
 *   connection, physical object and field map.
 */
import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';

const prisma = new PrismaClient();

function fingerprint(input: {
  connectionId: string;
  connectionKind: string;
  objectKind: string;
  objectParts: string;
  fieldMap: string;
  viewDefinitionFingerprint: string | null;
}) {
  return createHash('sha256').update(JSON.stringify(input)).digest('base64url');
}

async function main() {
  const datasets = await prisma.dataset.findMany({
    where: { disabledAt: null },
    include: { fields: true, connection: true },
  });
  let grantsCreated = 0;
  let mappingsCreated = 0;
  for (const dataset of datasets) {
    if (!dataset.connection) continue;
    const members = await prisma.spaceMember.findMany({
      where: { spaceId: dataset.spaceId, disabledAt: null },
      select: { userId: true },
    });
    for (const { userId } of members) {
      const grant = await prisma.datasetGrant.findFirst({
        where: { spaceId: dataset.spaceId, datasetId: dataset.id, userId },
      });
      if (!grant) continue;
      const explicit = await prisma.fieldGrant.count({
        where: { spaceId: dataset.spaceId, datasetId: dataset.id, userId },
      });
      if (explicit > 0) continue;
      for (const field of dataset.fields.filter((item) => !item.sensitive)) {
        await prisma.fieldGrant.upsert({
          where: {
            spaceId_datasetId_userId_fieldId: {
              spaceId: dataset.spaceId,
              datasetId: dataset.id,
              userId,
              fieldId: field.id,
            },
          },
          create: {
            spaceId: dataset.spaceId,
            datasetId: dataset.id,
            userId,
            fieldId: field.id,
          },
          update: {},
        });
        grantsCreated += 1;
      }
    }

    const contract = JSON.parse(dataset.contract) as { table?: unknown };
    if (typeof contract.table !== 'string') continue;
    const objectParts = JSON.stringify(contract.table.split('.'));
    const fieldMap = JSON.stringify(
      Object.fromEntries(
        dataset.fields
          .slice()
          .sort((left, right) => left.id.localeCompare(right.id))
          .map((field) => [field.id, field.key]),
      ),
    );
    const computed = fingerprint({
      connectionId: dataset.connection.id,
      connectionKind: dataset.connection.kind,
      objectKind: 'table',
      objectParts,
      fieldMap,
      viewDefinitionFingerprint: null,
    });
    const active = await prisma.datasetMappingVersion.findFirst({
      where: { spaceId: dataset.spaceId, datasetId: dataset.id },
      orderBy: { version: 'desc' },
    });
    if (active?.fingerprint === computed) {
      if (dataset.activeMappingVersionId !== active.id) {
        await prisma.dataset.update({
          where: { id: dataset.id },
          data: { activeMappingVersionId: active.id },
        });
      }
      continue;
    }
    const created = await prisma.datasetMappingVersion.create({
      data: {
        spaceId: dataset.spaceId,
        datasetId: dataset.id,
        version: (active?.version ?? 0) + 1,
        connectionId: dataset.connection.id,
        connectionKind: dataset.connection.kind,
        objectKind: 'table',
        objectParts,
        fieldMap,
        fingerprint: computed,
      },
    });
    await prisma.dataset.update({
      where: { id: dataset.id },
      data: { activeMappingVersionId: created.id },
    });
    mappingsCreated += 1;
  }
  console.log(`字段授权回填 ${grantsCreated} 条，映射版本 ${mappingsCreated} 个。`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
