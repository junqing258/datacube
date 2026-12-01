import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { publishKnowledge } from '../prisma/knowledge-publications';
import { installSalesKnowledgeDemo, salesDemoCutoff } from '../prisma/knowledge-sales-demo';
import { AppModule } from '../src/app.module';
import { digestToken } from '../src/modules/auth/password';
import { McpHttpService } from '../src/modules/mcp/mcp-http.service';

// The SQLite worker is forked by Node and needs the compiled JavaScript entry point.
jest.mock('../src/modules/datasets/sqlite-query', () =>
  jest.requireActual('../dist/modules/datasets/sqlite-query.js'),
);

describe('published knowledge and metric execution (e2e)', () => {
  const directory = mkdtempSync(join(tmpdir(), 'datacube-knowledge-'));
  const token = 'dc_knowledge_test_key';
  const cookie = 'datacube_session=knowledge-session';
  const otherCookie = 'datacube_session=other-space-session';
  const reference = { topic: 'sales', version: 2, key: 'net-sales' };
  const dateWindow = { startDay: '2026-11-01', endDay: '2026-11-26' };
  const source = join(directory, 'business.db');
  const publications = join(directory, 'knowledge');
  const manifest = join(publications, 'pilot.json');
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let spaceId: string;
  let userId: string;
  let chartId: string;
  let datasetId: string;
  let netFieldId: string;
  let snapshotId: string;
  let apiKeyId: string;

  async function mcp(name: string, args: Record<string, unknown> = {}) {
    const response = await request(app.getHttpServer())
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect(response.status).toBe(200);
    const message = JSON.parse(response.text.match(/^data: (.+)$/m)?.[1] ?? response.text);
    return message.result.structuredContent ?? JSON.parse(message.result.content[0].text);
  }

  beforeAll(async () => {
    const platformPath = join(directory, 'platform.db');
    writeFileSync(platformPath, '');
    process.env.DATABASE_URL = `file:${platformPath}`;
    process.env.MCP_ENABLED = 'true';
    process.env.MCP_PUBLIC_URL = 'http://test.example/mcp';
    process.env.WEB_BASE_URL = 'http://test.example';
    execFileSync(resolve('node_modules/.bin/prisma'), ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'pipe',
    });

    prisma = new PrismaClient();
    const space = await prisma.space.create({ data: { slug: 'knowledge', name: '知识试点' } });
    spaceId = space.id;
    const otherSpace = await prisma.space.create({ data: { slug: 'other', name: '其他空间' } });
    const user = await prisma.user.create({
      data: { email: 'knowledge@example.com', name: '测试成员', password: 'unused' },
    });
    userId = user.id;
    await prisma.spaceMember.createMany({
      data: [
        { spaceId, userId },
        { spaceId: otherSpace.id, userId },
      ],
    });
    for (const [activeSpace, session] of [
      [spaceId, 'knowledge-session'],
      [otherSpace.id, 'other-space-session'],
    ]) {
      await prisma.session.create({
        data: {
          spaceId: activeSpace,
          userId,
          digest: digestToken(session),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    }
    process.env.MCP_SPACE_SCOPES = JSON.stringify({
      [spaceId]: ['knowledge:read', 'dataset:read', 'chart:execute'],
    });
    const apiKey = await prisma.apiKey.create({
      data: {
        spaceId,
        userId,
        name: 'pilot',
        prefix: token.slice(0, 11),
        digest: digestToken(token),
        scopes: {
          create: [
            { scope: 'knowledge:read' },
            { scope: 'dataset:read' },
            { scope: 'chart:execute' },
          ],
        },
      },
    });

    apiKeyId = apiKey.id;
    cpSync(resolve('../../docs/knowledge'), publications, { recursive: true });
    await publishKnowledge(prisma, spaceId, join(publications, 'legacy.demo.json'));
    ({ chartId, datasetId, netFieldId, snapshotId } = await installSalesKnowledgeDemo(prisma, {
      spaceId,
      userId,
      source,
      manifest,
    }));

    app = await NestFactory.create<NestExpressApplication>(AppModule, {
      bodyParser: false,
      logger: false,
    });
    app.getHttpAdapter().getInstance().all('/mcp', app.get(McpHttpService).middleware());
    app.use(express.json());
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    await app.init();
  }, 20_000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    rmSync(directory, { recursive: true, force: true });
  });

  it('shares exact versions across Web and MCP and preserves authorized history', async () => {
    const web = request(app.getHttpServer());
    await web.get('/api/knowledge/sales/v2/source').expect(401);
    await web.get('/api/knowledge/sales/v2').set('Cookie', otherCookie).expect(404);
    const current = await web.get('/api/knowledge/sales').set('Cookie', cookie).expect(200);
    expect(current.body.version).toBe(2);
    expect(current.headers['cache-control']).toBe('private, no-store');
    const old = await web.get('/api/knowledge/sales/v1/source').set('Cookie', cookie).expect(200);
    expect(old.text).toContain('1,430');
    const missing = await web.get('/api/knowledge/sales/v3').set('Cookie', cookie).expect(404);
    expect(missing.body.code).toBe('KNOWLEDGE_VERSION_NOT_FOUND');

    const search = await mcp('search_knowledge', { q: '本月净销售额' });
    expect(search.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...reference, kind: 'metric', executable: true }),
      ]),
    );
    const read = await mcp('get_knowledge', reference);
    expect(read.version).toBe(current.body.version);
    expect(read.objects[0].execution).toMatchObject({ chartId, reference });
  });

  it('executes the verified sample and reports the exact snapshot and statistical period', async () => {
    const run = async (idempotencyKey: string, endDay: string, groupBy?: string) => {
      const submitted = await mcp('run_chart', {
        chartId,
        parameters: { ...dateWindow, endDay, ...(groupBy ? { groupBy } : {}) },
        knowledge: reference,
        idempotencyKey,
      });
      expect(submitted.executionId).toBeTruthy();
      for (let retry = 0; retry < 20; retry++) {
        const result = await mcp('get_chart_result', { executionId: submitted.executionId });
        if (!['queued', 'running'].includes(result.status)) return result;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('样例查询未在测试期限内完成。');
    };

    const result = await run('first', dateWindow.endDay);
    expect(result).toMatchObject({
      status: 'succeeded',
      knowledge: {
        reference,
        snapshotId,
        refundsAsOf: salesDemoCutoff,
        statisticalPeriod: { start: dateWindow.startDay, end: dateWindow.endDay },
      },
    });
    expect(result.rows).toEqual(
      expect.arrayContaining([
        { label: '微信', value: 88000, paid: 100000, refunded: 12000 },
        { label: '商城', value: 55000, paid: 60000, refunded: 5000 },
      ]),
    );
    expect(result.rows.reduce((sum: number, row: { value: number }) => sum + row.value, 0)).toBe(
      143000,
    );
    const total = await run('total', dateWindow.endDay, 'total');
    expect(total.rows).toEqual([
      { label: '全部渠道', value: 143000, paid: 160000, refunded: 17000 },
    ]);
    const includingNoRefund = await run('no-refund', '2026-11-27');
    expect(includingNoRefund.rows).toContainEqual({
      label: '微信',
      value: 108000,
      paid: 120000,
      refunded: 12000,
    });
    const unsupported = await mcp('run_chart', {
      chartId,
      parameters: { ...dateWindow, groupBy: 'warehouse' },
      knowledge: reference,
      idempotencyKey: 'invalid',
    });
    expect(unsupported.error.code).toBe('KNOWLEDGE_PARAMETER_UNSUPPORTED');

    await prisma.activeDatasetSnapshot.delete({
      where: { spaceId_datasetId: { spaceId, datasetId } },
    });
    try {
      const stale = await mcp('run_chart', {
        chartId,
        knowledge: reference,
        idempotencyKey: 'stale',
      });
      expect(stale.error.code).toBe('KNOWLEDGE_BINDING_STALE');
    } finally {
      await prisma.activeDatasetSnapshot.create({ data: { spaceId, datasetId, snapshotId } });
    }
  });

  it('filters by field and topic grants before matching, pagination, and downloads', async () => {
    await prisma.apiKeyScope.delete({
      where: { apiKeyId_scope: { apiKeyId, scope: 'dataset:read' } },
    });
    try {
      expect((await mcp('search_knowledge', { kind: 'metric' })).total).toBe(0);
      expect((await mcp('get_knowledge', { topic: 'sales' })).markdown).toContain('1,430');
    } finally {
      await prisma.apiKeyScope.create({ data: { apiKeyId, scope: 'dataset:read' } });
    }

    await prisma.fieldGrant.deleteMany({
      where: { spaceId, datasetId, userId, fieldId: netFieldId },
    });
    expect((await mcp('search_knowledge', { kind: 'metric' })).total).toBe(0);
    expect((await mcp('get_knowledge', reference)).error.code).toBe('NOT_FOUND');

    await prisma.knowledgeGrant.deleteMany({ where: { spaceId, userId, topic: 'sales' } });
    const web = request(app.getHttpServer());
    expect((await web.get('/api/knowledge').set('Cookie', cookie).expect(200)).body).toMatchObject({
      total: 0,
    });
    await web.get('/api/knowledge/sales/v1/source').set('Cookie', cookie).expect(404);
    expect((await mcp('get_knowledge', reference)).error.code).toBe('NOT_FOUND');
  });

  it('switches and retries a batch atomically and keeps historical publications', async () => {
    const rollback = join(publications, 'rollback.json');
    writeFileSync(rollback, JSON.stringify({ activate: [{ topic: 'sales', version: 1 }] }));
    await publishKnowledge(prisma, spaceId, rollback);
    expect(
      (await prisma.activeKnowledgeVersion.findFirstOrThrow({ where: { spaceId, topic: 'sales' } }))
        .version,
    ).toBe(1);
    await publishKnowledge(prisma, spaceId, manifest);
    await publishKnowledge(prisma, spaceId, manifest);
    expect(await prisma.knowledgeVersion.count({ where: { spaceId, topic: 'sales' } })).toBe(2);
    writeFileSync(
      rollback,
      JSON.stringify({
        activate: [
          { topic: 'sales', version: 1 },
          { topic: 'live', version: 99 },
        ],
      }),
    );
    await expect(publishKnowledge(prisma, spaceId, rollback)).rejects.toThrow();
    expect(
      (await prisma.activeKnowledgeVersion.findFirstOrThrow({ where: { spaceId, topic: 'sales' } }))
        .version,
    ).toBe(2);
    writeFileSync(join(publications, 'sales', 'v2.md'), '# 销售经营\n\n同版本正文被修改。');
    await expect(publishKnowledge(prisma, spaceId, manifest)).rejects.toThrow('已发布');
  });
});
