import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Trino, BasicAuth } from 'trino-client';
import { ConfigService } from '@nestjs/config';

const QUERY_TIMEOUT_S = 60;
// Backstop for when Trino never answers at all (TCP stall, Trino down mid-query),
// which the server-side limit above can't cover.
// shortcut: the abandoned query may still be running when the queue moves on,
// briefly allowing two concurrent queries; acceptable for a stalled-connection edge case.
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
  private client: Trino;

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    const server = this.configService.get<string>('TRINO_HOST') ?? 'http://127.0.0.1:8080';
    const catalog = this.configService.get<string>('TRINO_CATALOG') ?? 'iceberg';
    const schema = this.configService.get<string>('TRINO_SCHEMA') ?? 'scisci';
    const user = this.configService.get<string>('TRINO_USER') ?? 'insyx-backend';
    const password = this.configService.get<string>('TRINO_PASSWORD');

    this.client = Trino.create({
      server,
      catalog,
      schema,
      // BasicAuth required even with no Trino authenticator: it's the only way to get the X-Trino-User header sent.
      auth: new BasicAuth(user, password),
      // Trino itself kills any query running longer than this, so one runaway
      // query can't hold the serialized queue (below) for everyone.
      session: { query_max_execution_time: `${QUERY_TIMEOUT_S}s` },
    });
    this.logger.log(`Configured Trino connection: ${server}/${catalog}/${schema} as ${user}`);
  }

  // Concurrent queries on this shared Trino connection silently return empty
  // rows (a known trino-client issue) — call sites already await one query
  // before firing the next, but that only serializes within one request.
  // Two different visitors' requests can still race on this same client, so
  // the queue lives here, not at each call site, to protect every caller.
  private queue: Promise<unknown> = Promise.resolve();

  async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    const run = this.queue.then(() => withTimeout(this.runQuery<T>(sql), CLIENT_TIMEOUT_MS));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runQuery<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    try {
      const iter = await this.client.query(sql);
      const rows: T[] = [];
      let columns: string[] = [];

      for await (const chunk of iter) {
        // trino-client hands back a failed query (syntax error, timeout, Trino
        // overloaded) as a chunk with `error`, it never throws — without this a
        // failure silently looked like an empty result.
        if (chunk.error) {
          throw new Error(`Trino ${chunk.error.errorName}: ${chunk.error.message}`);
        }
        if (chunk.columns && columns.length === 0) {
          columns = chunk.columns.map((c: { name: string }) => c.name);
        }
        if (chunk.data && columns.length > 0) {
          for (const row of chunk.data as unknown[][]) {
            const obj = Object.fromEntries(columns.map((col, i) => [col, row[i]]));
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
    } catch (error) {
      // /works/health exists specifically to report a down connection, not
      // to throw one — a Trino outage must come back as a clean { ok: false }
      // the caller can render, not an unhandled 500.
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
