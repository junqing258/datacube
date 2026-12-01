import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { publishKnowledge } from './knowledge-publications';

const prisma = new PrismaClient();

async function main() {
  const [slug, manifest] = process.argv.slice(2);
  if (!slug || !manifest) throw new Error('用法：knowledge:publish <空间 slug> <发布清单.json>');
  const space = await prisma.space.findUniqueOrThrow({ where: { slug } });
  await publishKnowledge(prisma, space.id, resolve(manifest));
  console.log(`已发布空间 ${space.slug} 的知识版本。`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
