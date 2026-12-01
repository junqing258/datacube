import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import cookieParser from 'cookie-parser';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { McpHttpService } from '../src/modules/mcp/mcp-http.service';
import { digestToken } from '../src/modules/auth/password';
import { SESSION_COOKIE } from '../src/modules/auth/session.types';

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

describe('MCP HTTP entry (e2e)', () => {
  const databasePath = join(tmpdir(), `datacube-mcp-e2e-${process.pid}.db`);
  const token = `dc_e2e_${process.pid}_secret`;
  let app: NestExpressApplication;
  let prisma: PrismaClient;

  beforeAll(async () => {
    writeFileSync(databasePath, '');
    process.env.DATABASE_URL = `file:${databasePath}`;
    process.env.MCP_ENABLED = 'true';
    process.env.MCP_ALLOWED_ORIGINS = 'http://allowed.example';
    process.env.MCP_PUBLIC_URL = 'http://test.example/mcp';
    process.env.WEB_BASE_URL = 'http://test.example';
    process.env.MCP_PREAUTH_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.MCP_RATE_LIMIT_PER_MINUTE = '1000';
    process.env.MCP_MAX_BODY_BYTES = '1048576';
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      cwd: resolve(__dirname, '..'),
      env: { ...process.env },
      stdio: 'pipe',
    });

    prisma = new PrismaClient();
    const space = await prisma.space.create({
      data: { slug: `e2e-${process.pid}`, name: 'E2E 空间' },
    });
    process.env.MCP_SPACE_SCOPES = JSON.stringify({ [space.id]: ['dataset:read'] });
    const user = await prisma.user.create({
      data: { email: `e2e-${process.pid}@example.com`, name: 'E2E', password: 'x' },
    });
    await prisma.spaceMember.create({
      data: { spaceId: space.id, userId: user.id, role: 'member' },
    });
    const connection = await prisma.dataConnection.create({
      data: {
        spaceId: space.id,
        name: 'E2E 连接',
        kind: 'sqlite',
        settings: '{}',
        checkStatus: 'ok',
      },
    });
    const dataset = await prisma.dataset.create({
      data: {
        spaceId: space.id,
        connectionId: connection.id,
        key: 'sales_daily',
        name: '销售日汇总',
        grain: 'daily',
        kind: 'table',
        contract: JSON.stringify({ table: 'sales_daily' }),
        timeFieldKey: 'day',
      },
    });
    await prisma.datasetField.createMany({
      data: [
        { spaceId: space.id, datasetId: dataset.id, key: 'day', name: '日期', dataType: 'date' },
        {
          spaceId: space.id,
          datasetId: dataset.id,
          key: 'net_amount',
          name: '净成交额',
          dataType: 'number',
        },
      ],
    });
    await prisma.datasetGrant.create({
      data: { spaceId: space.id, datasetId: dataset.id, userId: user.id },
    });
    const fields = await prisma.datasetField.findMany({
      where: { spaceId: space.id, datasetId: dataset.id },
    });
    for (const field of fields) {
      await prisma.fieldGrant.create({
        data: { spaceId: space.id, datasetId: dataset.id, userId: user.id, fieldId: field.id },
      });
    }
    const objectParts = JSON.stringify(['sales_daily']);
    const fieldMap = JSON.stringify(
      Object.fromEntries(
        fields
          .slice()
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((f) => [f.id, f.key]),
      ),
    );
    const mapping = await prisma.datasetMappingVersion.create({
      data: {
        spaceId: space.id,
        datasetId: dataset.id,
        version: 1,
        connectionId: connection.id,
        connectionKind: connection.kind,
        objectKind: 'table',
        objectParts,
        fieldMap,
        fingerprint: fingerprint({
          connectionId: connection.id,
          connectionKind: connection.kind,
          objectKind: 'table',
          objectParts,
          fieldMap,
          viewDefinitionFingerprint: null,
        }),
      },
    });
    await prisma.dataset.update({
      where: { id: dataset.id },
      data: { activeMappingVersionId: mapping.id },
    });
    await prisma.apiKey.create({
      data: {
        spaceId: space.id,
        userId: user.id,
        name: 'e2e',
        prefix: token.slice(0, 11),
        digest: digestToken(token),
        expiresAt: new Date(Date.now() + 86_400_000),
        scopes: { create: [{ scope: 'dataset:read' }] },
      },
    });

    app = await NestFactory.create<NestExpressApplication>(AppModule, {
      bodyParser: false,
      logger: false,
    });
    const server = app.getHttpAdapter().getInstance();
    server.all('/mcp', app.get(McpHttpService).middleware());
    app.use(express.json({ limit: '1mb' }));
    app.setGlobalPrefix('api');
    app.use(cookieParser());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const file = `${databasePath}${suffix}`;
      if (existsSync(file)) rmSync(file, { force: true });
    }
  });

  it('rejects GET with 405 and missing keys with a Bearer challenge', async () => {
    const get = await request(app.getHttpServer()).get('/mcp');
    expect(get.status).toBe(405);

    const missing = await request(app.getHttpServer())
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(missing.status).toBe(401);
    expect(missing.headers['www-authenticate']).toBe('Bearer');
  });

  it('rejects an unlisted origin before authentication', async () => {
    const response = await request(app.getHttpServer())
      .post('/mcp')
      .set('Origin', 'https://evil.example')
      .set('Content-Type', 'application/json')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('INVALID_ORIGIN');
  });

  it('lists only tools allowed by the key scopes and returns structured data', async () => {
    const list = await request(app.getHttpServer())
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(list.status).toBe(200);
    expect(list.text).toContain('list_datasets');
    expect(list.text).not.toContain('create_chart');

    const call = await request(app.getHttpServer())
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_datasets', arguments: { limit: 1 } },
      });
    expect(call.status).toBe(200);
    expect(call.text).toContain('"ok":true');
    expect(call.text).toContain('sales_daily');
  });

  it('formats invalid arguments as INVALID_ARGUMENT business errors', async () => {
    const call = await request(app.getHttpServer())
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'list_datasets', arguments: { unknown: true } },
      });
    expect(call.status).toBe(200);
    expect(call.text).toContain('"isError":true');
    expect(call.text).toContain('INVALID_ARGUMENT');
  });

  it('answers CORS preflight without touching authentication', async () => {
    const response = await request(app.getHttpServer())
      .options('/mcp')
      .set('Origin', 'http://allowed.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('http://allowed.example');
    expect(response.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('removes a deleted key from the list, rejects its token, and preserves its calls', async () => {
    const owner = await prisma.apiKey.findUniqueOrThrow({
      where: { digest: digestToken(token) },
      select: { spaceId: true, userId: true },
    });
    const sessionToken = 'e2e-delete-key-session';
    await prisma.session.create({
      data: {
        ...owner,
        digest: digestToken(sessionToken),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const api = request(app.getHttpServer());
    const cookie = `${SESSION_COOKIE}=${sessionToken}`;
    const created = await api
      .post('/api/api-keys')
      .set('Cookie', cookie)
      .send({ name: 'Key to delete', scopes: ['dataset:read'] })
      .expect(201);
    const { id, name, prefix } = created.body.record;
    const call = () =>
      api
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', `Bearer ${created.body.key}`)
        .send({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'list_datasets', arguments: { limit: 1 } },
        });

    await call().expect(200);
    const before = await api.get('/api/api-keys').set('Cookie', cookie).expect(200);
    expect(before.body).toContainEqual(expect.objectContaining({ id }));

    await api.delete(`/api/api-keys/${id}`).set('Cookie', cookie).expect(200);
    await api.delete(`/api/api-keys/${id}`).set('Cookie', cookie).expect(200);
    const after = await api.get('/api/api-keys').set('Cookie', cookie).expect(200);
    expect(after.body).not.toContainEqual(expect.objectContaining({ id }));
    await call().expect(401);

    const audit = await api.get('/api/ai-access/calls').set('Cookie', cookie).expect(200);
    expect(audit.body.items).toContainEqual(
      expect.objectContaining({ keyId: id, keyName: name, keyPrefix: prefix }),
    );
  });
});
