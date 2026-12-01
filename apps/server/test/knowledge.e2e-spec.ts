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
  const adminToken = 'dc_knowledge_admin_key';
  const adminCookie = 'datacube_session=knowledge-admin-session';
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

  function rpc(key: string, method: string, params: Record<string, unknown>) {
    return request(app.getHttpServer())
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${key}`)
      .send({ jsonrpc: '2.0', id: 1, method, params });
  }

  async function mcp(name: string, args: Record<string, unknown> = {}, key = token) {
    const response = await rpc(key, 'tools/call', { name, arguments: args });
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
    const writeScopes = ['knowledge:create', 'knowledge:update', 'knowledge:archive'];
    process.env.MCP_SPACE_SCOPES = JSON.stringify({
      [spaceId]: ['knowledge:read', 'dataset:read', 'chart:execute', ...writeScopes],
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
    const admin = await prisma.user.create({
      data: { email: 'admin@example.com', name: '测试管理员', password: 'unused' },
    });
    await prisma.spaceMember.create({ data: { spaceId, userId: admin.id, role: 'admin' } });
    await prisma.apiKey.create({
      data: {
        spaceId,
        userId: admin.id,
        name: 'editor',
        prefix: adminToken.slice(0, 11),
        digest: digestToken(adminToken),
        scopes: { create: ['knowledge:read', ...writeScopes].map((scope) => ({ scope })) },
      },
    });
    await prisma.session.create({
      data: {
        spaceId,
        userId: admin.id,
        digest: digestToken('knowledge-admin-session'),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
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

  it('publishes, updates and archives topics through MCP with retry and version checks', async () => {
    const topic = 'mcp-topic';
    const web = request(app.getHttpServer());
    const create = {
      topic,
      markdown: '# MCP 主题\n\n原始摘要。',
      owner: '经营分析组',
      idempotencyKey: 'create',
      catalog: [{ key: 'net', kind: 'metric', title: '净额', summary: '总额减去退款。' }],
    };
    const adminMcp = (name: string, args: Record<string, unknown>) => mcp(name, args, adminToken);
    const call = { name: 'create_knowledge', arguments: create };

    const tools = await rpc(adminToken, 'tools/list', {}).expect(200);
    for (const name of ['create_knowledge', 'update_knowledge', 'delete_knowledge']) {
      expect(tools.text).toContain(name);
    }
    await rpc(token, 'tools/call', call).expect(403);
    await prisma.apiKeyScope.create({ data: { apiKeyId, scope: 'knowledge:create' } });
    try {
      await rpc(token, 'tools/call', call).expect(403);
      expect((await rpc(token, 'tools/list', {}).expect(200)).text).not.toContain(
        'create_knowledge',
      );
    } finally {
      await prisma.apiKeyScope.delete({
        where: { apiKeyId_scope: { apiKeyId, scope: 'knowledge:create' } },
      });
    }

    expect((await adminMcp('create_knowledge', { ...create, markdown: '无标题' })).error.code).toBe(
      'INVALID_ARGUMENT',
    );
    const responses = await Promise.all([
      adminMcp('create_knowledge', create),
      adminMcp('create_knowledge', create),
    ]);
    expect(responses[0]).toMatchObject({ topic, version: 1, archived: false });
    expect(responses[1]).toEqual(responses[0]);
    expect(await adminMcp('get_knowledge', { topic, key: 'net' })).toMatchObject({
      objects: [{ key: 'net', referenceOnly: true, executable: false }],
    });
    expect((await adminMcp('create_knowledge', { ...create, owner: '其他' })).error.code).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
    expect(
      (await adminMcp('create_knowledge', { ...create, idempotencyKey: 'duplicate' })).error.code,
    ).toBe('KNOWLEDGE_TOPIC_EXISTS');
    expect(
      (
        await web
          .get('/api/knowledge?topic=mcp-topic&kind=topic')
          .set('Cookie', adminCookie)
          .expect(200)
      ).body,
    ).toMatchObject({ total: 1 });
    await web.get('/api/knowledge/mcp-topic').set('Cookie', cookie).expect(404);
    await web.get('/api/knowledge/mcp-topic').set('Cookie', otherCookie).expect(404);

    const update = {
      topic,
      expectedVersion: 1,
      patch: { markdown: '# 新标题\n\n新摘要。' },
      idempotencyKey: 'update',
    };
    const edits = await Promise.all([
      adminMcp('update_knowledge', update),
      adminMcp('update_knowledge', { ...update, idempotencyKey: 'concurrent-update' }),
    ]);
    expect(edits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ topic, version: 2, archived: false }),
        expect.objectContaining({ error: expect.objectContaining({ code: 'REVISION_CONFLICT' }) }),
      ]),
    );
    const updated = edits.find((result) => result.ok);
    expect(updated).toMatchObject({ topic, version: 2, archived: false });
    const winningKey = edits[0].ok ? update.idempotencyKey : 'concurrent-update';
    expect(await adminMcp('update_knowledge', { ...update, idempotencyKey: winningKey })).toEqual(
      updated,
    );
    expect(
      (await adminMcp('update_knowledge', { ...update, idempotencyKey: 'stale' })).error.code,
    ).toBe('REVISION_CONFLICT');
    expect((await adminMcp('get_knowledge', { topic })).title).toBe('新标题');
    expect((await adminMcp('get_knowledge', { topic, version: 1 })).title).toBe('MCP 主题');
    expect(
      (
        await adminMcp('delete_knowledge', {
          topic,
          expectedVersion: 1,
          idempotencyKey: 'stale-delete',
        })
      ).error.code,
    ).toBe('REVISION_CONFLICT');

    const remove = { topic, expectedVersion: 2, idempotencyKey: 'delete' };
    const archived = await adminMcp('delete_knowledge', remove);
    expect(archived).toMatchObject({ topic, version: 2, archived: true });
    expect(await adminMcp('delete_knowledge', remove)).toEqual(archived);
    expect(await adminMcp('search_knowledge', { topic })).toMatchObject({ total: 0 });
    expect(
      (await web.get('/api/knowledge?topic=mcp-topic').set('Cookie', adminCookie).expect(200)).body,
    ).toMatchObject({ total: 0 });
    await web.get('/api/knowledge/mcp-topic').set('Cookie', adminCookie).expect(404);
    const history = await web
      .get('/api/knowledge/mcp-topic/v2/source')
      .set('Cookie', adminCookie)
      .expect(200);
    expect(history.text).toBe(update.patch.markdown);
  });

  it('shares Web mutations with MCP and preserves session permissions', async () => {
    const web = request(app.getHttpServer());
    const topic = 'web-topic';
    const path = `/api/knowledge/${topic}`;
    const create = {
      topic,
      markdown: '# Web 主题\n\n浏览器发布的摘要。',
      owner: '经营分析组',
      aliases: ['网页测试'],
      idempotencyKey: 'web-create',
    };
    await web.post('/api/knowledge').send(create).expect(401);
    await web.post('/api/knowledge').set('Cookie', cookie).send(create).expect(403);
    await web
      .post('/api/knowledge?space=wrong-space')
      .set('Cookie', adminCookie)
      .send(create)
      .expect(404);
    await web.post('/api/knowledge').set('Cookie', adminCookie).send(create).expect(201);
    expect(await mcp('get_knowledge', { topic }, adminToken)).toMatchObject({
      version: 1,
      currentVersion: 1,
      aliases: ['网页测试'],
    });

    const update = {
      expectedVersion: 1,
      patch: { owner: '知识维护组' },
      idempotencyKey: 'web-update',
    };
    await web.patch(path).set('Cookie', cookie).send(update).expect(403);
    await web.patch(path).set('Cookie', adminCookie).send(update).expect(200);
    const old = await web.get(`${path}/v1`).set('Cookie', adminCookie).expect(200);
    expect(old.body).toMatchObject({ version: 1, currentVersion: 2, owner: '经营分析组' });
    const current = await web.get(path).set('Cookie', adminCookie).expect(200);
    expect(current.body).toMatchObject({ version: 2, currentVersion: 2, owner: '知识维护组' });

    await web
      .delete(path)
      .set('Cookie', adminCookie)
      .send({
        expectedVersion: 1,
        idempotencyKey: 'web-delete-stale',
      })
      .expect(409);
    await web
      .delete(path)
      .set('Cookie', adminCookie)
      .send({
        expectedVersion: 2,
        idempotencyKey: 'web-delete',
      })
      .expect(200);
    expect(await mcp('search_knowledge', { topic }, adminToken)).toMatchObject({ total: 0 });
    const archived = await web.get(`${path}/v2`).set('Cookie', adminCookie).expect(200);
    expect(archived.body).toMatchObject({ version: 2, currentVersion: null });
  });

  it('edits all catalog kinds across Web and MCP without overwriting bound entries', async () => {
    const topic = 'sales';
    const web = request(app.getHttpServer());
    const admin = await prisma.apiKey.findUniqueOrThrow({
      where: { digest: digestToken(adminToken) },
      select: { userId: true },
    });
    await prisma.knowledgeGrant.create({ data: { spaceId, userId: admin.userId, topic } });
    const original = await prisma.knowledgeVersion.findUniqueOrThrow({
      where: { spaceId_topic_version: { spaceId, topic, version: 2 } },
    });
    const existing = JSON.parse(original.content).objects;
    const metric = {
      key: 'gross-sales',
      kind: 'metric',
      title: '销售总额',
      summary: '已支付订单的金额合计',
      aliases: ['支付额'],
      facts: [{ label: '单位', value: '元' }],
    };
    const dataset = {
      key: 'sales-orders',
      kind: 'dataset',
      title: '销售订单',
      summary: '一行一笔订单',
    };
    const relationship = {
      key: 'sales-refunds',
      kind: 'relationship',
      title: '订单退款关系',
      summary: '按订单号关联',
    };
    const path = '/api/knowledge/sales';
    const catalog = [metric, dataset, relationship];
    const write = { expectedVersion: 2, patch: { catalog }, idempotencyKey: 'catalog-web' };
    await web
      .patch(path)
      .set('Cookie', adminCookie)
      .send({
        ...write,
        patch: { catalog: [{ ...metric, key: 'net-sales' }] },
      })
      .expect(400);
    const created = await web.patch(path).set('Cookie', adminCookie).send(write).expect(200);
    expect(created.body.version).toBe(3);
    for (const object of catalog) {
      const result = await mcp('search_knowledge', { topic, kind: object.kind }, adminToken);
      expect(result.items).toEqual([
        expect.objectContaining({
          key: object.key,
          version: 3,
          executable: false,
        }),
      ]);
    }
    const current = await mcp('get_knowledge', { topic }, adminToken);
    expect(current.objects[0]).toMatchObject({ ...metric, referenceOnly: true, demoOnly: false });
    const edit = {
      topic,
      expectedVersion: 3,
      patch: { catalog: [{ ...dataset, title: '销售订单明细' }] },
      idempotencyKey: 'catalog-mcp',
    };
    expect(await mcp('update_knowledge', edit, adminToken)).toMatchObject({ version: 4 });
    const read = await web.get(path).set('Cookie', adminCookie).expect(200);
    expect(
      read.body.objects.filter((entry: { referenceOnly: boolean }) => entry.referenceOnly),
    ).toEqual([
      expect.objectContaining({
        key: dataset.key,
        title: '销售订单明细',
        referenceOnly: true,
      }),
    ]);
    const history = await web
      .get(path + '/v3')
      .set('Cookie', adminCookie)
      .expect(200);
    expect(
      history.body.objects.filter((entry: { referenceOnly: boolean }) => entry.referenceOnly),
    ).toHaveLength(3);
    const stored = await prisma.knowledgeVersion.findUniqueOrThrow({
      where: { spaceId_topic_version: { spaceId, topic, version: 4 } },
    });
    expect(
      JSON.parse(stored.content).objects.filter(
        (entry: { referenceOnly?: boolean }) => !entry.referenceOnly,
      ),
    ).toEqual(existing);
  });
});
