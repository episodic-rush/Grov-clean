import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'fs';
import { createClient, uniqueProjectPath, type TestClient } from './helpers/client.js';

// Runs against the local SQLite store by default, or a deployed API with
// TEST_TARGET=remote. See tests/helpers/client.ts.
describe('Store', () => {
  let client: TestClient;

  beforeEach(async () => {
    client = createClient();
    await client.setup();
  });

  afterEach(async () => {
    await client.teardown();
  });

  describe('Database initialization', () => {
    it.runIf(process.env.TEST_TARGET !== 'remote')(
      'should create the database file on init',
      () => {
        expect(existsSync(client.databasePath())).toBe(true);
      }
    );
  });

  describe('Task operations', () => {
    it('should create a task', async () => {
      const task = await client.createTask({
        project_path: uniqueProjectPath('create'),
        original_query: 'Fix the bug',
        goal: 'Fix authentication bug',
        reasoning_trace: ['Investigated auth flow', 'Found issue in token refresh'],
        files_touched: ['src/auth.ts', 'src/token.ts'],
        status: 'complete',
        tags: ['auth', 'bug'],
      });

      expect(task.id).toBeDefined();
      expect(task.original_query).toBe('Fix the bug');
      expect(task.status).toBe('complete');
      expect(task.reasoning_trace).toHaveLength(2);
      expect(task.files_touched).toHaveLength(2);
      expect(task.tags).toContain('auth');
      expect(task.goal).toBe('Fix authentication bug');
    });

    it('should filter tasks by project path', async () => {
      const projectA = uniqueProjectPath('project-a');
      const projectB = uniqueProjectPath('project-b');

      await client.createTask({
        project_path: projectA,
        original_query: 'Task A',
        status: 'complete',
      });

      await client.createTask({
        project_path: projectB,
        original_query: 'Task B',
        status: 'complete',
      });

      const tasksA = await client.getTasksForProject(projectA);
      expect(tasksA).toHaveLength(1);
      expect(tasksA[0].original_query).toBe('Task A');

      const tasksB = await client.getTasksForProject(projectB);
      expect(tasksB).toHaveLength(1);
      expect(tasksB[0].original_query).toBe('Task B');
    });

    it('should return empty array for non-existent project', async () => {
      const tasks = await client.getTasksForProject(uniqueProjectPath('missing'));
      expect(tasks).toHaveLength(0);
    });

    it('should handle special characters in project paths', async () => {
      const specialPath = `${uniqueProjectPath('special')}/my-project_with.special/chars`;

      await client.createTask({
        project_path: specialPath,
        original_query: 'Special task',
        status: 'complete',
      });

      const tasks = await client.getTasksForProject(specialPath);
      expect(tasks).toHaveLength(1);
    });
  });

  describe('Task count', () => {
    it('should return correct task count delta after adding tasks', async () => {
      const project = uniqueProjectPath('count');

      const initialCount = await client.getTaskCount(project);
      expect(initialCount).toBe(0);

      await client.createTask({
        project_path: project,
        original_query: 'Task 1',
        status: 'complete',
      });

      await client.createTask({
        project_path: project,
        original_query: 'Task 2',
        status: 'partial',
      });

      expect(await client.getTaskCount(project)).toBe(initialCount + 2);
    });
  });
});
