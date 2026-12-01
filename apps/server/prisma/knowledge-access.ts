import { PrismaClient } from '@prisma/client';
import { knowledgeKey } from '../src/modules/knowledge/knowledge.types';

const prisma = new PrismaClient();

async function main() {
  const [action, slug, email, ...topics] = process.argv.slice(2);
  if ((action !== 'grant' && action !== 'revoke') || !slug || !email || !topics.length) {
    throw new Error('用法：knowledge:access <grant|revoke> <空间 slug> <用户邮箱> <主题...>');
  }
  topics.forEach((topic) => knowledgeKey.parse(topic));
  const member = await prisma.spaceMember.findFirst({
    where: { space: { slug }, user: { email }, disabledAt: action === 'grant' ? null : undefined },
    select: { spaceId: true, userId: true },
  });
  if (!member) throw new Error('找不到该空间成员。');
  if (action === 'revoke') {
    await prisma.knowledgeGrant.deleteMany({ where: { ...member, topic: { in: topics } } });
    return;
  }

  await prisma.$transaction(async (tx) => {
    for (const topic of new Set(topics)) {
      const version = await tx.knowledgeVersion.findFirst({
        where: { spaceId: member.spaceId, topic },
        select: { version: true },
      });
      if (!version) throw new Error(`该空间未发布主题 ${topic}。`);
      const grant = { ...member, topic };
      await tx.knowledgeGrant.upsert({
        where: { spaceId_userId_topic: grant },
        create: grant,
        update: {},
      });
    }
  });
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
