/**
 * Environment-injectable TestClient.
 *
 * The same test suite runs against either:
 *   - LocalClient  (default): drives the local better-sqlite3 store directly,
 *     against a throwaway database in a temp dir. No network, no services.
 *   - RemoteClient (TEST_TARGET=remote): drives a deployed Grov API over HTTP
 *     using GROV_API_URL + GROV_API_TOKEN + GROV_TEAM_ID.
 *
 * Select the target with the TEST_TARGET env var:
 *   TEST_TARGET=local  npm test        (default)
 *   TEST_TARGET=remote npm test
 */

import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/** A task/memory as exposed by the client, normalized across local + remote. */
export interface ClientTask {
  id: string;
  project_path: string;
  original_query: string;
  goal?: string;
  status: string;
  reasoning_trace: unknown[];
  files_touched: string[];
  tags: string[];
}

export interface CreateTaskArgs {
  project_path: string;
  original_query: string;
  goal?: string;
  status?: string;
  reasoning_trace?: unknown[];
  files_touched?: string[];
  tags?: string[];
}

export interface TestClient {
  /** Which backend this client talks to. */
  readonly mode: 'local' | 'remote';
  /** Prepare the backend (fresh temp DB locally, health check remotely). */
  setup(): Promise<void>;
  /** Release resources / clean up state created during the test. */
  teardown(): Promise<void>;
  /** Path of the backing database. Local only; throws when remote. */
  databasePath(): string;
  createTask(input: CreateTaskArgs): Promise<ClientTask>;
  getTasksForProject(projectPath: string): Promise<ClientTask[]>;
  getTaskCount(projectPath: string): Promise<number>;
}

/** Unique project path so runs never collide (matters for the shared remote backend). */
export function uniqueProjectPath(label: string): string {
  return `/test/${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalize(raw: Record<string, unknown>): ClientTask {
  return {
    id: String(raw.id),
    project_path: String(raw.project_path ?? ''),
    original_query: String(raw.original_query ?? ''),
    goal: raw.goal == null ? undefined : String(raw.goal),
    status: String(raw.status ?? ''),
    reasoning_trace: Array.isArray(raw.reasoning_trace) ? raw.reasoning_trace : [],
    files_touched: Array.isArray(raw.files_touched) ? (raw.files_touched as string[]) : [],
    tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : [],
  };
}

/** Drives the real local SQLite store, isolated in a temp directory. */
class LocalClient implements TestClient {
  readonly mode = 'local' as const;

  private tempDir: string | null = null;
  private previousDbPath: string | undefined;
  private store: typeof import('../../src/core/store/index.js') | null = null;

  async setup(): Promise<void> {
    this.tempDir = mkdtempSync(join(tmpdir(), 'grov-test-'));
    this.previousDbPath = process.env.GROV_DB_PATH;
    // Point the store at a throwaway DB so tests never touch the real ~/.grov.
    process.env.GROV_DB_PATH = join(this.tempDir, 'test.db');

    this.store = await import('../../src/core/store/index.js');
    this.store.initDatabase();
  }

  async teardown(): Promise<void> {
    try {
      this.store?.closeDatabase();
    } catch {
      // Already closed - nothing to do.
    }
    this.store = null;

    if (this.previousDbPath === undefined) {
      delete process.env.GROV_DB_PATH;
    } else {
      process.env.GROV_DB_PATH = this.previousDbPath;
    }

    if (this.tempDir) {
      try {
        rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
      this.tempDir = null;
    }
  }

  private requireStore() {
    if (!this.store) throw new Error('LocalClient.setup() must be called first');
    return this.store;
  }

  databasePath(): string {
    return this.requireStore().getDatabasePath();
  }

  async createTask(input: CreateTaskArgs): Promise<ClientTask> {
    const store = this.requireStore();
    const task = store.createTask({
      project_path: input.project_path,
      original_query: input.original_query,
      goal: input.goal,
      status: (input.status ?? 'complete') as never,
      reasoning_trace: (input.reasoning_trace ?? []) as never,
      files_touched: input.files_touched ?? [],
      tags: input.tags ?? [],
    });
    return normalize(task as unknown as Record<string, unknown>);
  }

  async getTasksForProject(projectPath: string): Promise<ClientTask[]> {
    const rows = this.requireStore().getTasksForProject(projectPath);
    return rows.map(r => normalize(r as unknown as Record<string, unknown>));
  }

  async getTaskCount(projectPath: string): Promise<number> {
    return this.requireStore().getTaskCount(projectPath);
  }
}

/** Drives a deployed Grov API over HTTP. */
class RemoteClient implements TestClient {
  readonly mode = 'remote' as const;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly teamId: string;
  private readonly created: string[] = [];

  constructor() {
    const baseUrl = process.env.GROV_API_URL;
    const token = process.env.GROV_API_TOKEN;
    const teamId = process.env.GROV_TEAM_ID;

    const missing = [
      !baseUrl && 'GROV_API_URL',
      !token && 'GROV_API_TOKEN',
      !teamId && 'GROV_TEAM_ID',
    ].filter(Boolean);

    if (missing.length > 0) {
      throw new Error(
        `TEST_TARGET=remote requires ${missing.join(', ')} to be set in the environment.`
      );
    }

    this.baseUrl = baseUrl!.replace(/\/$/, '');
    this.token = token!;
    this.teamId = teamId!;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; json: any }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await res.text();
    let json: any = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }

    if (!res.ok) {
      throw new Error(`${method} ${path} failed: ${res.status} ${text}`);
    }
    return { status: res.status, json };
  }

  async setup(): Promise<void> {
    // Fail fast with a clear message if the deployment is unreachable.
    await this.request('GET', '/health');
  }

  async teardown(): Promise<void> {
    // Remote state is shared, so remove everything this run created.
    for (const memoryId of this.created.splice(0)) {
      try {
        await this.request('DELETE', `/teams/${this.teamId}/memories/${memoryId}`);
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  databasePath(): string {
    throw new Error('databasePath() is only meaningful for the local backend');
  }

  async createTask(input: CreateTaskArgs): Promise<ClientTask> {
    const payload = {
      project_path: input.project_path,
      original_query: input.original_query,
      goal: input.goal,
      status: input.status ?? 'complete',
      reasoning_trace: input.reasoning_trace ?? [],
      files_touched: input.files_touched ?? [],
      tags: input.tags ?? [],
    };

    const { json } = await this.request('POST', `/teams/${this.teamId}/memories/sync`, {
      memories: [payload],
    });

    const created = json?.memories?.[0] ?? json?.synced_memories?.[0] ?? json;
    const id = created?.id ?? created?.memory_id;
    if (id) this.created.push(String(id));

    // The sync endpoint may not echo the full row back; fall back to what we sent.
    return normalize({ ...payload, ...(created ?? {}), id: id ?? 'unknown' });
  }

  async getTasksForProject(projectPath: string): Promise<ClientTask[]> {
    const query = new URLSearchParams({ project_path: projectPath, limit: '100' });
    const { json } = await this.request(
      'GET',
      `/teams/${this.teamId}/memories?${query.toString()}`
    );
    const memories: Record<string, unknown>[] = json?.memories ?? [];
    return memories
      .filter(m => m.project_path === projectPath)
      .map(normalize);
  }

  async getTaskCount(projectPath: string): Promise<number> {
    return (await this.getTasksForProject(projectPath)).length;
  }
}

/** Build the client for the configured TEST_TARGET (defaults to local). */
export function createClient(): TestClient {
  const target = (process.env.TEST_TARGET ?? 'local').toLowerCase();

  switch (target) {
    case 'local':
      return new LocalClient();
    case 'remote':
      return new RemoteClient();
    default:
      throw new Error(`Unknown TEST_TARGET "${target}" (expected "local" or "remote")`);
  }
}
