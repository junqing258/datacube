import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { installSalesKnowledgeDemo } from './knowledge-sales-demo';

const prisma = new PrismaClient();

async function main() {
  const [slug, email, path] = process.argv.slice(2);
  if (!slug || !email || !path) {
    throw new Error('用法：knowledge:demo <演示空间 slug> <成员邮箱> <新的 SQLite 文件路径>');
  }
  const member = await prisma.spaceMember.findFirst({
    where: { space: { slug }, user: { email }, disabledAt: null },
    select: { spaceId: true, userId: true },
  });
  if (!member) throw new Error('找不到该演示空间的有效成员。');
  const temporary = mkdtempSync(join(tmpdir(), 'datacube-knowledge-demo-'));
  try {
    const { chartId } = await installSalesKnowledgeDemo(prisma, {
      ...member,
      source: resolve(path),
      manifest: join(temporary, 'pilot.json'),
    });
    console.log(`已为 ${email} 发布净销售额演示。图表 ${chartId}，知识版本 sales/v2。`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
