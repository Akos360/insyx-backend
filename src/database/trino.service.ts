import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Trino, BasicAuth } from 'trino-client';
import { ConfigService } from '@nestjs/config';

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
    const run = this.queue.then(() => this.runQuery<T>(sql));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runQuery<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    try {
      const iter = await this.client.query(sql);
      const rows: T[] = [];
      let columns: string[] = [];

      for await (const chunk of iter) {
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
