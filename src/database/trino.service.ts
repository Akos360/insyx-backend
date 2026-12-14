import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Trino, BasicAuth } from 'trino-client';
import { ConfigService } from '@nestjs/config';
import { decodeHtmlEntities } from './html-entities';

const QUERY_TIMEOUT_S = 60;
// Backstop for when Trino never answers (TCP stall), which the server-side limit can't cover.
// shortcut: the abandoned query may still run when the queue moves on; fine for a rare stall.
const CLIENT_TIMEOUT_MS = (QUERY_TIMEOUT_S + 10) * 1000;

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Trino query timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

@Injectable()
export class TrinoService implements OnModuleInit {
  private readonly logger = new Logger(TrinoService.name);
  // Several clients, each with its own queue, so one slow query doesn't block every visitor.
  // TRINO_CONCURRENCY sets how many (default 2).
  private clients: Trino[] = [];
  private queues: Promise<unknown>[] = [];
  private pending: number[] = [];

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    const server = this.configService.get<string>('TRINO_HOST') ?? 'http://127.0.0.1:8080';
    const catalog = this.configService.get<string>('TRINO_CATALOG') ?? 'iceberg';
    const schema = this.configService.get<string>('TRINO_SCHEMA') ?? 'scisci';
    const user = this.configService.get<string>('TRINO_USER') ?? 'insyx-backend';
    const password = this.configService.get<string>('TRINO_PASSWORD');

    const concurrency = Math.max(
      1,
      Number(this.configService.get<string>('TRINO_CONCURRENCY') ?? 2) || 1,
    );
    const create = () =>
      Trino.create({
        server,
        catalog,
        schema,
        // BasicAuth required even with no Trino authenticator: it's the only way to get the X-Trino-User header sent.
        auth: new BasicAuth(user, password),
        // Trino kills longer queries, so a runaway query can't hold a queue.
        session: { query_max_execution_time: `${QUERY_TIMEOUT_S}s` },
      });
    this.clients = Array.from({ length: concurrency }, create);
    this.queues = this.clients.map(() => Promise.resolve());
    this.pending = this.clients.map(() => 0);
    this.logger.log(
      `Configured Trino connection: ${server}/${catalog}/${schema} as ${user}, ${concurrency} client(s)`,
    );
  }

  // Concurrent queries on one trino-client instance silently return empty rows, so each client
  // runs one at a time; a new query goes to the least busy client.
  async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    const i = this.pending.indexOf(Math.min(...this.pending));
    this.pending[i]++;
    const run = this.queues[i].then(() =>
      withTimeout(this.runQuery<T>(this.clients[i], sql), CLIENT_TIMEOUT_MS),
    );
    this.queues[i] = run.catch(() => undefined);
    return run.finally(() => this.pending[i]--);
  }

  private async runQuery<T = Record<string, unknown>>(client: Trino, sql: string): Promise<T[]> {
    try {
      const iter = await client.query(sql);
      const rows: T[] = [];
      let columns: string[] = [];

      for await (const chunk of iter) {
        // trino-client returns a failed query as a chunk with `error` and never throws.
        if (chunk.error) {
          throw new Error(`Trino ${chunk.error.errorName}: ${chunk.error.message}`);
        }
        if (chunk.columns && columns.length === 0) {
          columns = chunk.columns.map((c: { name: string }) => c.name);
        }
        if (chunk.data && columns.length > 0) {
          for (const row of chunk.data as unknown[][]) {
            const obj = Object.fromEntries(
              columns.map((col, i) => {
                const v = row[i];
                return [col, typeof v === 'string' ? decodeHtmlEntities(v) : v];
              }),
            );
            rows.push(obj as T);
          }
        }
      }

      return rows;
    } catch (error) {
      this.logger.error(`Query failed: ${sql}`, error);
      throw error;
    }
  }

  async health(): Promise<{ ok: boolean; rows?: Record<string, unknown>[]; error?: string }> {
    try {
      const rows = await this.query('SELECT current_catalog AS catalog, current_schema AS schema');
      return { ok: true, rows };
    } catch {
      // An outage returns { ok: false }, not a 500. The route is public, so the driver's
      // message (hosts, SQL) stays in the log only.
      return { ok: false, error: 'Trino unavailable' };
    }
  }
}
