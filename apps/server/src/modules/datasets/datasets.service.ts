import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool as PgPool, types as pgTypes, type QueryArrayConfig } from 'pg';
import {
  createPool as createMySqlPool,
  type Pool as MySqlPool,
  type RowDataPacket,
} from 'mysql2/promise';
import { querySqlite } from './sqlite-query';
import type { KnowledgeBinding } from '../knowledge/knowledge.types';
import { analyzeSql, type SqlDependency, type SqlDialect } from './sql-analysis';
import { PrismaService } from '../../prisma/prisma.service';
import { type InvocationIdentity } from '../auth/invocation';

export type Cell = string | number | boolean | null;
export type QueryRow = Record<string, Cell>;
export type QueryResult = { columns: string[]; rows: QueryRow[] };

export class ResultTooLargeException extends HttpException {
  constructor(message = '查询结果超过 10,000 行或 10 MiB。') {
    super({ code: 'RESULT_TOO_LARGE', message }, 400);
  }
}

export class QueryFailedException extends HttpException {
  constructor() {
    super({ code: 'QUERY_FAILED', message: '数据库查询失败，请核对数据连接和查询语句。' }, 502);
  }
}

export class QueryTimeoutException extends HttpException {
  constructor() {
    super({ code: 'QUERY_TIMEOUT', message: '查询超时。' }, 504);
  }
}

export class DatasetUnavailableException extends HttpException {
  constructor(message = '数据集或数据连接不可用。') {
    super({ code: 'DATASET_UNAVAILABLE', message }, 503);
  }
}

type Connection =
  | { kind: 'postgresql'; pool: PgPool }
  | { kind: 'mysql'; pool: MySqlPool }
  | { kind: 'sqlite'; filename: string };

export interface DatasetFieldView {
  id: string;
  key: string;
  name: string;
  dataType: string;
  unit: string | null;
  description: string | null;
}

export type LoadedDataset = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  kind: string;
  table: string;
  timeField?: string;
  fields: DatasetFieldView[];
  allFields: { id: string; key: string; sensitive: boolean }[];
  connectionId: string;
  connectionName: string;
  connectionKind: string;
  mappingVersionId: string | null;
  mappingVersion: number | null;
  objectKind: string;
  admin: boolean;
};

export interface DatasetSummary {
  id: string;
  key: string;
  name: string;
  description?: string;
  kind: string;
  connection: { id: string; name: string; kind: string };
  table: string;
  fields: string[];
  timeField?: string;
}

export interface DatasetDetail extends Omit<DatasetSummary, 'fields'> {
  fields: {
    key: string;
    name: string;
    dataType: string;
    unit?: string;
    description?: string;
  }[];
}

export interface McpDatasetRecord {
  id: string;
  key: string;
  name: string;
  kind: string;
  queryable: boolean;
  table: string | null;
  timeField: string | null;
  fields: {
    key: string;
    name: string;
    dataType: string;
    unit: string | null;
    description: string | null;
  }[];
}

export interface SqlDependencyResult {
  dependency: SqlDependency;
  fieldIds: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function date(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function cell(value: unknown): value is Cell {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ServiceUnavailableException(`${label}配置无效。`);
  }
}

export function bindQuery(
  statement: string,
  params: Record<string, Cell>,
  postgres = true,
  strict = true,
) {
  const values: Cell[] = [];
  const used = new Set<string>();
  const tokens =
    /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|\\[\s\S]|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1|::|:([A-Za-z_]\w*)|[;?]|\$\d+/g;
  const sql = statement.replace(tokens, (token, _dollar, name: string | undefined) => {
    if (name) {
      const value = Object.hasOwn(params, name) ? params[name] : undefined;
      if (!cell(value)) throw new BadRequestException(`缺少有效的查询参数 ${name}。`);
      used.add(name);
      values.push(value);
      return postgres ? `$${values.length}` : '?';
    }
    if (token === ';' || token === '?' || /^\$\d+$/.test(token)) {
      throw new BadRequestException('请输入单条查询，参数使用 :名称。');
    }
    return token;
  });
  if (strict && used.size !== Object.keys(params).length) {
    throw new BadRequestException('查询参数须与语句中的占位符一致。');
  }
  return { sql, values };
}

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const tableName = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
export const rowLimit = 10_000;
export const resultLimit = 10 * 1024 * 1024;
const timeout = 5000;

function mappingFingerprint(input: {
  connectionId: string;
  connectionKind: string;
  objectKind: string;
  objectParts: string;
  fieldMap: string;
  viewDefinitionFingerprint: string | null;
}) {
  return createHash('sha256').update(JSON.stringify(input)).digest('base64url');
}

function dependencyError(code: string, message: string): never {
  if (code === 'UNSUPPORTED_SQL_SCOPE') {
    throw new BadRequestException({ code, message });
  }
  throw new BadRequestException({ code: 'INVALID_QUERY', message });
}

@Injectable()
export class DatasetsService implements OnModuleDestroy {
  private readonly logger = new Logger(DatasetsService.name);
  private readonly connections = new Map<string, { key: string; connection: Connection }>();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  private dialectOf(kind: string): SqlDialect {
    return kind === 'mysql' || kind === 'postgresql' ? kind : 'sqlite';
  }

  private async loadRows(spaceId: string, userId: string, role: string | null, datasetId: string) {
    if (!identifier.test(datasetId)) throw new NotFoundException('数据集不存在。');
    const dataset = await this.prisma.dataset.findFirst({
      where: { spaceId, id: datasetId, disabledAt: null },
      include: {
        fields: true,
        connection: true,
        grants: { where: { userId } },
        activeMappingVersion: true,
      },
    });
    if (!dataset || !dataset.connection || dataset.connection.disabledAt) {
      throw new NotFoundException('数据集不存在或已停用。');
    }
    const admin = role === 'admin';
    if (!admin && !dataset.grants.length) throw new NotFoundException('数据集不存在。');
    const fieldGrants = await this.prisma.fieldGrant.findMany({
      where: { spaceId, datasetId, userId },
      select: { fieldId: true },
    });
    return { dataset, admin, fieldGrants: fieldGrants.map(({ fieldId }) => fieldId) };
  }

  private allowed(field: { id: string; sensitive: boolean }, admin: boolean, granted: Set<string>) {
    // Field grants are an allowlist. Empty means no field access, never "all".
    if (admin) return granted.has(field.id) || !field.sensitive;
    return granted.has(field.id);
  }

  async visibleFieldIds(identity: InvocationIdentity, datasetId: string) {
    try {
      const { dataset, admin, fieldGrants } = await this.loadRows(
        identity.spaceId,
        identity.userId,
        identity.role,
        datasetId,
      );
      const granted = new Set(fieldGrants);
      return new Set(
        dataset.fields.filter((field) => this.allowed(field, admin, granted)).map(({ id }) => id),
      );
    } catch (error) {
      if (error instanceof NotFoundException) return null;
      throw error;
    }
  }

  private async load(
    spaceId: string,
    userId: string,
    role: string | null,
    datasetId: string,
  ): Promise<LoadedDataset> {
    const { dataset, admin, fieldGrants } = await this.loadRows(spaceId, userId, role, datasetId);
    const granted = new Set(fieldGrants);
    const contract = parseJson(dataset.contract, '数据集');
    if (
      !record(contract) ||
      typeof contract.table !== 'string' ||
      !tableName.test(contract.table)
    ) {
      throw new ServiceUnavailableException('数据集缺少有效的表或视图映射。');
    }
    const active = dataset.activeMappingVersion;
    let table = contract.table;
    let objectKind = 'table';
    let mappingVersionId: string | null = null;
    let mappingVersion: number | null = null;
    if (active) {
      const expected = mappingFingerprint({
        connectionId: active.connectionId,
        connectionKind: active.connectionKind,
        objectKind: active.objectKind,
        objectParts: active.objectParts,
        fieldMap: active.fieldMap,
        viewDefinitionFingerprint: active.viewDefinitionFingerprint,
      });
      if (expected !== active.fingerprint) {
        throw new DatasetUnavailableException('数据集映射版本校验失败，请重新发布映射。');
      }
      const parts = parseJson(active.objectParts, '映射版本');
      if (!Array.isArray(parts) || parts.some((part) => typeof part !== 'string')) {
        throw new DatasetUnavailableException('数据集映射版本无效。');
      }
      const bound = parts.join('.');
      if (!tableName.test(bound)) throw new DatasetUnavailableException('数据集映射版本无效。');
      table = bound;
      objectKind = active.objectKind;
      mappingVersionId = active.id;
      mappingVersion = active.version;
    }
    if (active && active.connectionId !== dataset.connectionId) {
      throw new DatasetUnavailableException('数据集连接与生效映射不一致。');
    }
    const fields = dataset.fields.filter((field) => this.allowed(field, admin, granted));
    return {
      id: dataset.id,
      key: dataset.key,
      name: dataset.name,
      description: dataset.description,
      kind: dataset.kind,
      table,
      timeField:
        dataset.timeFieldKey && fields.some((field) => field.key === dataset.timeFieldKey)
          ? dataset.timeFieldKey
          : undefined,
      fields: fields.map(({ id, key, name, dataType, unit, description }) => ({
        id,
        key,
        name,
        dataType,
        unit,
        description,
      })),
      allFields: dataset.fields.map(({ id, key, sensitive }) => ({ id, key, sensitive })),
      connectionId: dataset.connection.id,
      connectionName: dataset.connection.name,
      connectionKind: dataset.connection.kind,
      mappingVersionId,
      mappingVersion,
      objectKind,
      admin,
    };
  }

  /** The dataset catalog available to the caller, with only permitted fields. */
  async list(spaceId: string, userId: string, role: string | null): Promise<DatasetSummary[]> {
    const admin = role === 'admin';
    const datasets = await this.prisma.dataset.findMany({
      where: {
        spaceId,
        disabledAt: null,
        ...(admin ? {} : { grants: { some: { userId } } }),
      },
      include: {
        fields: true,
        connection: true,
        grants: { where: { userId } },
        activeMappingVersion: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    const fieldGrants = await this.prisma.fieldGrant.findMany({
      where: { spaceId, userId },
      select: { datasetId: true, fieldId: true },
    });
    return datasets
      .filter(({ connection }) => connection && !connection.disabledAt)
      .map((dataset) => {
        const contract = parseJson(dataset.contract, '数据集');
        const fallback =
          record(contract) && typeof contract.table === 'string' ? contract.table : '';
        const mappingParts =
          dataset.activeMappingVersion &&
          record(parseJson(dataset.activeMappingVersion.objectParts, '数据集'))
            ? (parseJson(dataset.activeMappingVersion.objectParts, '数据集') as unknown[])
            : [];
        const table =
          mappingParts.every((part) => typeof part === 'string') && mappingParts.length
            ? (mappingParts as string[]).join('.')
            : fallback;
        const granted = new Set(
          fieldGrants
            .filter(({ datasetId }) => datasetId === dataset.id)
            .map(({ fieldId }) => fieldId),
        );
        const fields = dataset.fields
          .filter((field) => this.allowed(field, admin, granted))
          .map(({ key }) => key);
        return {
          id: dataset.id,
          key: dataset.key,
          name: dataset.name,
          description: dataset.description ?? undefined,
          kind: dataset.kind,
          connection: {
            id: dataset.connection!.id,
            name: dataset.connection!.name,
            kind: dataset.connection!.kind,
          },
          table,
          fields,
          timeField:
            dataset.timeFieldKey && fields.includes(dataset.timeFieldKey)
              ? dataset.timeFieldKey
              : undefined,
        };
      });
  }

  async detail(
    spaceId: string,
    userId: string,
    role: string | null,
    datasetId: string,
  ): Promise<DatasetDetail> {
    const dataset = await this.load(spaceId, userId, role, datasetId);
    return {
      id: dataset.id,
      key: dataset.key,
      name: dataset.name,
      description: dataset.description ?? undefined,
      kind: dataset.kind,
      connection: {
        id: dataset.connectionId,
        name: dataset.connectionName,
        kind: dataset.connectionKind,
      },
      table: dataset.table,
      fields: dataset.fields.map(({ key, name, dataType, unit, description }) => ({
        key,
        name,
        dataType,
        unit: unit ?? undefined,
        description: description ?? undefined,
      })),
      timeField: dataset.timeField,
    };
  }

  /** Cursor-paginated catalog used by `list_datasets`. */
  async catalog(identity: InvocationIdentity, options: { cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20) || 20, 1), 100);
    const decoded = decodeCursor(options.cursor);
    if (options.cursor && !decoded) {
      throw new BadRequestException({ code: 'INVALID_ARGUMENT', message: '游标无效。' });
    }
    const datasets = await this.prisma.dataset.findMany({
      where: {
        spaceId: identity.spaceId,
        disabledAt: null,
        ...(identity.role === 'admin' ? {} : { grants: { some: { userId: identity.userId } } }),
        ...(decoded
          ? {
              OR: [
                { createdAt: { gt: decoded.createdAt } },
                { createdAt: decoded.createdAt, id: { gt: decoded.id } },
              ],
            }
          : {}),
      },
      include: {
        fields: true,
        connection: true,
        grants: { where: { userId: identity.userId } },
        activeMappingVersion: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const fieldGrants = await this.prisma.fieldGrant.findMany({
      where: { spaceId: identity.spaceId, userId: identity.userId },
      select: { datasetId: true, fieldId: true },
    });
    const page = datasets.slice(0, limit);
    const records: McpDatasetRecord[] = page
      .filter(({ connection }) => connection && !connection.disabledAt)
      .map((dataset) => {
        const contract = parseJson(dataset.contract, '数据集');
        const fallback =
          record(contract) && typeof contract.table === 'string' ? contract.table : '';
        const active = dataset.activeMappingVersion;
        let table = fallback;
        if (active) {
          const parts = parseJson(active.objectParts, '数据集');
          if (
            Array.isArray(parts) &&
            parts.length &&
            parts.every((part) => typeof part === 'string')
          ) {
            table = parts.join('.');
          }
        }
        const granted = new Set(
          fieldGrants
            .filter(({ datasetId }) => datasetId === dataset.id)
            .map(({ fieldId }) => fieldId),
        );
        const fields = dataset.fields
          .filter((field) => this.allowed(field, identity.role === 'admin', granted))
          .map(({ key, name, dataType, unit, description }) => ({
            key,
            name,
            dataType,
            unit,
            description,
          }));
        return {
          id: dataset.id,
          key: dataset.key,
          name: dataset.name,
          kind: dataset.kind,
          queryable: dataset.kind === 'table',
          table: table || null,
          timeField:
            dataset.timeFieldKey && fields.some(({ key }) => key === dataset.timeFieldKey)
              ? dataset.timeFieldKey
              : null,
          fields,
        };
      });
    const last = page.at(-1);
    const nextCursor =
      datasets.length > limit && last
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null;
    return { datasets: records, nextCursor };
  }

  /**
   * Analyzes a statement against the dataset binding and verifies that every
   * referenced field is currently granted. Returns the dependency evidence used
   * for execution provenance.
   */
  async authorizeSql(
    spaceId: string,
    userId: string,
    role: string | null,
    datasetId: string,
    statement: string,
    options: { subsetOnly?: boolean } = {},
  ): Promise<{ dataset: LoadedDataset } & SqlDependencyResult> {
    const dataset = await this.load(spaceId, userId, role, datasetId);
    if (dataset.kind !== 'table') {
      throw new ForbiddenException({
        code: 'UNSUPPORTED_DATASET_KIND',
        message: 'API 数据集不支持执行 SQL 查询。',
      });
    }
    // Prove visibility and field access first; the MCP subset limit is reported
    // only after permissions pass.
    const analyzed = analyzeSql(
      statement,
      {
        table: dataset.table,
        fields: dataset.allFields.map(({ key }) => key),
      },
      this.dialectOf(dataset.connectionKind),
    );
    if (!analyzed.ok) dependencyError(analyzed.error.code, analyzed.error.message);
    const allowedIds = new Set(dataset.fields.map(({ id }) => id));
    const fieldIds: string[] = [];
    for (const key of analyzed.analysis.requiredFields) {
      const field = dataset.allFields.find((item) => item.key === key);
      if (!field) {
        throw new BadRequestException({ code: 'INVALID_QUERY', message: `未知字段 ${key}。` });
      }
      if (!allowedIds.has(field.id)) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: `没有读取字段 ${key} 的权限。`,
        });
      }
      fieldIds.push(field.id);
    }
    if (options.subsetOnly) {
      const subset = analyzeSql(
        statement,
        {
          table: dataset.table,
          fields: dataset.allFields.map(({ key }) => key),
          subsetOnly: true,
        },
        this.dialectOf(dataset.connectionKind),
      );
      if (!subset.ok) dependencyError(subset.error.code, subset.error.message);
    }
    return { dataset, dependency: analyzed.analysis.dependency, fieldIds };
  }

  private async connection(connectionId: string): Promise<Connection> {
    const stored = await this.prisma.dataConnection.findFirst({
      where: { id: connectionId, disabledAt: null },
    });
    if (!stored) throw new DatasetUnavailableException('数据连接不存在或已停用。');
    const cacheKey = `${stored.id}:${stored.updatedAt.getTime()}`;
    const cached = this.connections.get(stored.id);
    if (cached?.key === cacheKey) return cached.connection;

    const settings = parseJson(stored.settings, '数据连接');
    let connection: Connection;
    try {
      if (stored.kind === 'sqlite') {
        if (!record(settings) || typeof settings.path !== 'string') throw new Error();
        const path = settings.path.startsWith('file:///')
          ? fileURLToPath(settings.path)
          : isAbsolute(settings.path)
            ? settings.path
            : undefined;
        if (!path || !existsSync(path)) throw new Error();
        connection = { kind: 'sqlite', filename: path };
      } else {
        const url = this.resolveSecret(stored.secretRef);
        const { protocol } = new URL(url);
        if (protocol === 'postgresql:' || protocol === 'postgres:') {
          connection = {
            kind: 'postgresql',
            pool: new PgPool({
              connectionString: url,
              connectionTimeoutMillis: 3000,
              statement_timeout: timeout,
              query_timeout: timeout + 1000,
              max: 5,
              types: {
                getTypeParser(oid, format) {
                  if (oid === 1082) return (value: string) => value;
                  if (oid === 20 || oid === 1700)
                    return (value: string) => {
                      const numeric = Number(value);
                      return oid === 20 && !Number.isSafeInteger(numeric) ? value : numeric;
                    };
                  return pgTypes.getTypeParser(oid, format);
                },
              },
            }),
          };
          connection.pool.on('error', () => {
            // Unusable idle connections are discarded by the pool.
          });
        } else if (protocol === 'mysql:') {
          connection = {
            kind: 'mysql',
            pool: createMySqlPool({
              uri: url,
              connectionLimit: 5,
              queueLimit: 10,
              connectTimeout: 3000,
              dateStrings: true,
              supportBigNumbers: true,
              bigNumberStrings: false,
              decimalNumbers: true,
              multipleStatements: false,
            }),
          };
        } else {
          throw new Error();
        }
      }
    } catch {
      throw new DatasetUnavailableException('该数据连接的凭据或配置无效。');
    }
    const previous = this.connections.get(stored.id);
    if (previous && previous.connection.kind !== 'sqlite' && previous.connection !== connection) {
      await previous.connection.pool.end();
    }
    this.connections.set(stored.id, { key: cacheKey, connection });
    return connection;
  }

  private resolveSecret(secretRef: string | null) {
    if (!secretRef) throw new DatasetUnavailableException('数据连接缺少凭据引用。');
    if (secretRef.startsWith('env:')) {
      const value = this.config.get<string>(secretRef.slice(4));
      if (!value) throw new DatasetUnavailableException('数据连接凭据未配置。');
      return value;
    }
    if (secretRef.startsWith('connections:')) {
      const raw: unknown = JSON.parse(this.config.get<string>('CHART_DATA_CONNECTIONS') || '{}');
      const key = secretRef.slice('connections:'.length);
      const value = record(raw) ? raw[key] : undefined;
      if (typeof value !== 'string') throw new DatasetUnavailableException('数据连接凭据未配置。');
      return value;
    }
    throw new DatasetUnavailableException('数据连接凭据引用无效。');
  }

  private async run(
    connection: Connection,
    sql: string,
    values: Cell[],
    limit: number,
  ): Promise<QueryResult> {
    const query = `SELECT * FROM (\n${sql}\n) AS chart_result LIMIT ${limit + 1}`;
    let columns: string[];
    let raw: unknown[][];
    try {
      if (connection.kind === 'postgresql') {
        const client = await connection.pool.connect();
        try {
          await client.query('BEGIN READ ONLY');
          const statement: QueryArrayConfig<Cell[]> & { queryMode: 'extended' } = {
            text: query,
            values,
            rowMode: 'array',
            queryMode: 'extended',
          };
          const result = await client.query<unknown[], Cell[]>(statement);
          raw = result.rows as unknown[][];
          columns = result.fields.map(({ name }) => name);
        } finally {
          client.release(true);
        }
      } else if (connection.kind === 'mysql') {
        const client = await connection.pool.getConnection();
        const timer = setTimeout(() => client.destroy(), timeout);
        try {
          await client.query('SET SESSION MAX_EXECUTION_TIME = 5000');
          await client.query('START TRANSACTION READ ONLY');
          const [result, metadata] = await client.execute<RowDataPacket[][]>(
            { sql: query, rowsAsArray: true },
            values,
          );
          raw = result as unknown[][];
          columns = metadata.map(({ name }) => name);
        } finally {
          clearTimeout(timer);
          client.destroy();
        }
      } else {
        const result = await querySqlite({
          filename: connection.filename,
          sql: query,
          values,
        });
        raw = result.rows;
        columns = result.columns;
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // Log a stable classification only: never SQL, parameters, results or driver messages.
      const message = error instanceof Error ? error.message : '';
      const classification = /timeout|超时/i.test(message) ? 'QUERY_TIMEOUT' : 'QUERY_FAILED';
      this.logger.error(
        JSON.stringify({
          event: 'dataset.query.failed',
          connectionKind: connection.kind,
          classification,
        }),
      );
      if (classification === 'QUERY_TIMEOUT') throw new QueryTimeoutException();
      throw new QueryFailedException();
    }
    if (raw.length > limit) throw new ResultTooLargeException();
    if (new Set(columns).size !== columns.length) {
      throw new BadRequestException('查询结果列名不能重复。');
    }
    let bytes = 0;
    const rows = raw.map((row) => {
      const item = Object.fromEntries(
        columns.map((column, index) => {
          const value = row[index];
          if (cell(value)) return [column, value];
          if (value instanceof Date && Number.isFinite(value.getTime())) {
            return [column, value.toISOString()];
          }
          if (typeof value === 'bigint') {
            const numeric = Number(value);
            return [column, Number.isSafeInteger(numeric) ? numeric : value.toString()];
          }
          throw new BadRequestException(`查询列 ${column} 须返回文本、数值、布尔值或空值。`);
        }),
      );
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > resultLimit) throw new ResultTooLargeException();
      return item;
    });
    return { columns, rows };
  }

  /** Executes a saved, parameterized SQL statement against one dataset. */
  async executeSql(
    identity: InvocationIdentity,
    datasetId: string,
    query: string,
    params: Record<string, Cell>,
    options: {
      subsetOnly?: boolean;
      knowledge?: Pick<KnowledgeBinding, 'mappingVersionId' | 'snapshotId' | 'sources'>;
    } = {},
  ) {
    const authorized = await this.authorizeSql(
      identity.spaceId,
      identity.userId,
      identity.role,
      datasetId,
      query,
      options,
    );
    const { dataset } = authorized;
    if (!dataset.mappingVersionId) {
      throw new DatasetUnavailableException('数据集缺少生效的映射版本，请发布映射后重试。');
    }
    if (options.knowledge) {
      const { mappingVersionId, snapshotId } = options.knowledge;
      const active = await this.prisma.activeDatasetSnapshot.findFirst({
        where: {
          spaceId: identity.spaceId,
          datasetId,
          snapshotId,
          snapshot: {
            status: 'succeeded',
            storageRef: dataset.table,
            dataAsOf: new Date(options.knowledge.sources.refundsAsOf),
          },
          dataset: { activeMappingVersionId: mappingVersionId },
        },
        select: { snapshotId: true },
      });
      if (!active || dataset.mappingVersionId !== mappingVersionId) {
        throw new ConflictException({
          code: 'KNOWLEDGE_BINDING_STALE',
          message: '指标查询的数据映射或快照已变更。',
        });
      }
    }
    const statement = query.trim().replace(/;$/, '');
    const connection = await this.connection(dataset.connectionId);
    const { sql, values } = bindQuery(statement, params, connection.kind === 'postgresql');
    const result = await this.run(connection, sql, values, rowLimit);
    return {
      ...result,
      dataset,
      dependency: authorized.dependency,
      fieldIds: authorized.fieldIds,
    };
  }

  /** Runs a structured dataset read for browser-side JS chart transforms. */
  async read(identity: InvocationIdentity, body: unknown) {
    if (!record(body) || typeof body.dataset !== 'string') {
      throw new BadRequestException('请指定数据集。');
    }
    const visible = await this.load(identity.spaceId, identity.userId, identity.role, body.dataset);
    const connection = await this.connection(visible.connectionId);
    const allowedKeys = visible.fields.map(({ key }) => key);
    if (!allowedKeys.length) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '没有读取该数据集字段的权限。' });
    }
    const fields = body.fields;
    if (
      fields !== undefined &&
      (!Array.isArray(fields) ||
        !fields.length ||
        fields.some((field) => typeof field !== 'string' || !identifier.test(field)) ||
        new Set(fields).size !== fields.length ||
        fields.some((field) => !allowedKeys.includes(field)))
    ) {
      throw new BadRequestException('查询字段须已登记且已授权。');
    }
    const quote = (name: string) => (connection.kind === 'mysql' ? `\`${name}\`` : `"${name}"`);
    const values: Cell[] = [];
    const bind = (value: Cell) => {
      values.push(value);
      return connection.kind === 'postgresql' ? `$${values.length}` : '?';
    };
    const projection = (fields as string[] | undefined) ?? allowedKeys.slice(0, 40);
    const table = visible.table.split('.').map(quote).join('.');
    const conditions: string[] = [];
    let sql: string;

    if (body.mode === 'dataset') {
      if (body.window !== undefined) {
        const { window } = body;
        if (
          !visible.timeField ||
          !record(window) ||
          !date(window.startDay) ||
          !date(window.endDay) ||
          window.startDay >= window.endDay
        ) {
          throw new BadRequestException('请选择有日期字段的数据集并提交有效日期窗口。');
        }
        conditions.push(
          `${quote(visible.timeField)} >= ${bind(window.startDay)}`,
          `${quote(visible.timeField)} < ${bind(window.endDay)}`,
        );
      }
      const filters = body.filters ?? [];
      if (!Array.isArray(filters) || filters.length > 20) {
        throw new BadRequestException('筛选条件无效。');
      }
      for (const filter of filters) {
        if (
          !record(filter) ||
          typeof filter.field !== 'string' ||
          !allowedKeys.includes(filter.field) ||
          !Array.isArray(filter.values) ||
          !filter.values.length ||
          filter.values.length > 100 ||
          !filter.values.every((value) => cell(value) && value !== null)
        ) {
          throw new BadRequestException('筛选须使用已登记的字段和有效的值。');
        }
        conditions.push(`${quote(filter.field)} IN (${filter.values.map(bind).join(', ')})`);
      }
      sql = `SELECT ${projection.map(quote).join(', ')} FROM ${table}`;
      if (conditions.length) sql += ` WHERE ${conditions.join(' AND ')}`;
    } else if (body.mode === 'sql' && typeof body.query === 'string') {
      const params = record(body.params) ? body.params : {};
      if (Object.values(params).some((value) => !cell(value))) {
        throw new BadRequestException('SQL 参数须为文本、数值、布尔值或空值。');
      }
      const authorized = await this.authorizeSql(
        identity.spaceId,
        identity.userId,
        identity.role,
        visible.id,
        body.query,
      );
      const statement = body.query.trim().replace(/;$/, '');
      const bound = bindQuery(
        statement,
        params as Record<string, Cell>,
        connection.kind === 'postgresql',
      );
      sql = bound.sql;
      values.push(...bound.values);
      void authorized;
    } else {
      throw new BadRequestException('查询方式无效。');
    }

    const limit = fields === undefined ? 500 : rowLimit;
    const result = await this.run(connection, sql, values, limit);
    if (fields === undefined) return { columns: result.columns, rows: result.rows };
    const selected = fields as string[];
    if (selected.some((field) => !result.columns.includes(field))) {
      throw new BadRequestException('查询结果须包含指定的列。');
    }
    return {
      columns: selected,
      rows: result.rows.map((row) =>
        Object.fromEntries(selected.map((field) => [field, row[field]])),
      ),
    };
  }

  /**
   * Re-reads the mapping snapshot and grants captured by an execution.
   * `expired` means the stored evidence can no longer be trusted and the
   * result must be re-run; `forbidden`/`not_found` describe current access.
   */
  async validateProvenance(
    identity: InvocationIdentity,
    provenance: string | null,
  ): Promise<
    | { ok: true; provenance: Record<string, unknown> }
    | { ok: false; reason: 'expired' | 'forbidden' | 'not_found' }
  > {
    if (!provenance) return { ok: false, reason: 'expired' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(provenance);
    } catch {
      return { ok: false, reason: 'expired' };
    }
    if (!record(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.sources)) {
      return { ok: false, reason: 'expired' };
    }
    const sources = parsed.sources;
    if (!sources.length) return { ok: false, reason: 'expired' };
    for (const source of sources) {
      if (!record(source) || typeof source.datasetId !== 'string') {
        return { ok: false, reason: 'expired' };
      }
      if (typeof source.mappingVersionId !== 'string') return { ok: false, reason: 'expired' };
      const mappingVersionId = source.mappingVersionId;
      const fieldIds = Array.isArray(source.fieldIds) ? source.fieldIds : [];
      const dataset = await this.prisma.dataset.findFirst({
        where: { spaceId: identity.spaceId, id: source.datasetId },
        include: {
          fields: true,
          connection: true,
          grants: { where: { userId: identity.userId } },
          activeMappingVersion: true,
        },
      });
      if (!dataset) return { ok: false, reason: 'not_found' };
      const admin = identity.role === 'admin';
      if (!admin && !dataset.grants.length) return { ok: false, reason: 'not_found' };
      if (!dataset.connection || dataset.connection.disabledAt) {
        return { ok: false, reason: 'expired' };
      }
      if (dataset.activeMappingVersionId !== mappingVersionId) {
        return { ok: false, reason: 'expired' };
      }
      const granted = await this.prisma.fieldGrant.findMany({
        where: { spaceId: identity.spaceId, datasetId: source.datasetId, userId: identity.userId },
        select: { fieldId: true },
      });
      const grantedIds = new Set(granted.map(({ fieldId }) => fieldId));
      for (const fieldId of fieldIds) {
        const field = dataset.fields.find((item) => item.id === fieldId);
        if (!field) return { ok: false, reason: 'expired' };
        if (!this.allowed(field, admin, grantedIds)) return { ok: false, reason: 'forbidden' };
      }
    }
    return { ok: true, provenance: parsed as Record<string, unknown> };
  }

  /** Proves field-level access for fields referenced by a chart SQL spec. */
  async authorizeSpec(
    identity: InvocationIdentity,
    datasetId: string,
    sql: string,
    options: { subsetOnly?: boolean } = {},
  ) {
    return this.authorizeSql(
      identity.spaceId,
      identity.userId,
      identity.role,
      datasetId,
      sql,
      options,
    );
  }

  async onModuleDestroy() {
    await Promise.all(
      [...this.connections.values()].map(({ connection }) =>
        connection.kind === 'sqlite' ? undefined : connection.pool.end(),
      ),
    );
  }
}

function encodeCursor(value: { createdAt: Date; id: string }) {
  return Buffer.from(
    JSON.stringify({ t: value.createdAt.toISOString(), i: value.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(value: string | undefined) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (!record(parsed) || typeof parsed.t !== 'string' || typeof parsed.i !== 'string')
      return null;
    const createdAt = new Date(parsed.t);
    if (!Number.isFinite(createdAt.getTime())) return null;
    return { createdAt, id: parsed.i };
  } catch {
    return null;
  }
}
