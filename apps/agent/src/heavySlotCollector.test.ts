import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectOrchestratorJobs,
  linuxDevMajorMinor,
  probeHeavySlots,
} from './heavySlotCollector.js';

function encodeLinuxDev(major: number, minor: number): bigint {
  const maj = BigInt(major);
  const min = BigInt(minor);
  return (
    ((maj & 0xfffn) << 8n) | ((maj & ~0xfffn) << 32n) | (min & 0xffn) | ((min & ~0xffn) << 12n)
  );
}

describe('heavySlotCollector', () => {
  it('decodes Linux dev major/minor and probes active FLOCK locks without taking any lock', async () => {
    const dev = encodeLinuxDev(0x103, 0x02);
    expect(linuxDevMajorMinor(dev)).toEqual({ major: 0x103, minor: 0x02 });

    const lockPath = '/home/dq/.local/state/orchestrator/heavy.lock';
    const statMap = new Map<string, { dev: bigint; ino: bigint }>([
      [lockPath, { dev, ino: 1000n }],
      [`${lockPath}.gate`, { dev, ino: 1001n }],
      [`${lockPath}.slot0`, { dev, ino: 1010n }],
      [`${lockPath}.slot1`, { dev, ino: 1011n }],
      [`${lockPath}.slot2`, { dev, ino: 1012n }],
    ]);

    // 2 active shared slots + exclusive waiter holding gate WRITE + blocked waiter on main lock
    const procLocksSharedAndWaiting = [
      '1: POSIX  ADVISORY  WRITE 999 103:02:1012 0 EOF',
      '2: FLOCK  ADVISORY  READ  101 103:02:1000 0 EOF',
      '3: FLOCK  ADVISORY  WRITE 101 103:02:1010 0 EOF',
      '4: FLOCK  ADVISORY  WRITE 102 103:02:1011 0 EOF',
      '5: FLOCK  ADVISORY  WRITE 103 103:02:1001 0 EOF',
      '5: -> FLOCK  ADVISORY  WRITE 103 103:02:1000 0 EOF',
    ].join('\n');

    const sharedResult = await probeHeavySlots({
      heavyLockPath: lockPath,
      heavySlotsCount: 3,
      statFile: async (path) => statMap.get(path) ?? null,
      readProcLocks: async () => procLocksSharedAndWaiting,
      now: () => new Date('2026-11-28T16:00:00.000Z'),
    });

    expect(sharedResult).toEqual({
      totalSlots: 3,
      usedSlots: 2,
      exclusiveActive: false,
      exclusiveWaiting: true,
      capturedAt: '2026-11-28T16:00:00.000Z',
    });

    // Exclusive lock active on heavy.lock -> exclusiveActive = true, exclusiveWaiting = false
    const procLocksExclusive = [
      '1: FLOCK  ADVISORY  WRITE 103 103:02:1001 0 EOF',
      '2: FLOCK  ADVISORY  WRITE 103 103:02:1000 0 EOF',
    ].join('\n');

    const exclusiveResult = await probeHeavySlots({
      heavyLockPath: lockPath,
      heavySlotsCount: 3,
      statFile: async (path) => statMap.get(path) ?? null,
      readProcLocks: async () => procLocksExclusive,
      now: () => new Date('2026-11-28T16:01:00.000Z'),
    });

    expect(exclusiveResult).toEqual({
      totalSlots: 3,
      usedSlots: 0,
      exclusiveActive: true,
      exclusiveWaiting: false,
      capturedAt: '2026-11-28T16:01:00.000Z',
    });

    // Unreadable /proc/locks returns undefined
    await expect(
      probeHeavySlots({
        heavyLockPath: lockPath,
        readProcLocks: async () => null,
      }),
    ).resolves.toBeUndefined();
  });

  it('scans up to newest 10 run dirs within 24h for active PIDs and attempt results without inventing queued', async () => {
    const runsDir = await mkdtemp(join(tmpdir(), 'sonoran-orch-runs-'));
    const now = new Date('2026-11-28T16:00:00.000Z');

    // Old run dir (> 24h old) should be ignored
    const oldDir = join(runsDir, '20261126T000000Z-old');
    await mkdir(join(oldDir, 'active'), { recursive: true });
    await writeFile(join(oldDir, 'active', 'old-job'), '5001\n', 'utf8');
    const oldTime = new Date(now.getTime() - 48 * 60 * 60 * 1_000);
    await utimes(oldDir, oldTime, oldTime);

    // Recent run dir with active live PID, dead PID, attempt results, and explicit queued
    const recentDir = join(runsDir, '20261128T150000Z-abc123');
    await mkdir(join(recentDir, 'active'), { recursive: true });
    await writeFile(
      join(recentDir, 'active', 'worker-a.pid'),
      JSON.stringify({
        pid: 5001,
        executor: 'codex',
        label: 'Build SON-77 feature',
        project: '/home/dq/Projects/SonoranHub',
        slot_mode: 'shared',
      }),
      'utf8',
    );
    await writeFile(join(recentDir, 'active', 'dead-worker.pid'), '9999\n', 'utf8');

    // Completed attempt with result.json + sup.json
    const attempt1 = join(recentDir, 'backend-task', 'attempt-1');
    await mkdir(attempt1, { recursive: true });
    await writeFile(
      join(attempt1, 'sup.json'),
      JSON.stringify({
        executor: 'claude',
        model: 'claude-sonnet-4-6',
        slotMode: 'exclusive',
        project: '/home/dq/Projects/SonoranHub',
      }),
      'utf8',
    );
    await writeFile(
      join(attempt1, 'result.json'),
      JSON.stringify({
        status: 'failed',
        rc: 1,
        failure_class: 'test_failure',
        duration_s: 42.5,
        label: 'Backend tests SON-77',
      }),
      'utf8',
    );

    // Attempt with missing status and no rc -> must NOT invent 'queued'
    const attemptNoStatus = join(recentDir, 'mystery-task', 'attempt-1');
    await mkdir(attemptNoStatus, { recursive: true });
    await writeFile(
      join(attemptNoStatus, 'sup.json'),
      JSON.stringify({ executor: 'codex', label: 'No status yet' }),
      'utf8',
    );

    // Attempt explicitly marked queued
    const attemptQueued = join(recentDir, 'queued-task', 'attempt-1');
    await mkdir(attemptQueued, { recursive: true });
    await writeFile(
      join(attemptQueued, 'sup.json'),
      JSON.stringify({ executor: 'codex', status: 'queued', label: 'Waiting for slot' }),
      'utf8',
    );

    const jobs = await collectOrchestratorJobs({
      orchestratorRunsDir: runsDir,
      isPidAlive: (pid) => pid === 5001,
      now: () => now,
    });

    const byId = new Map(jobs.map((job) => [job.runId, job]));
    expect(byId.has('20261126T000000Z-old:old-job')).toBe(false);
    expect(byId.has('20261128T150000Z-abc123:dead-worker')).toBe(false);
    expect(byId.has('20261128T150000Z-abc123:mystery-task:attempt-1')).toBe(false);

    expect(byId.get('20261128T150000Z-abc123:worker-a')).toMatchObject({
      runner: 'codex',
      kind: 'orchestrator_job',
      label: 'Build SON-77 feature',
      projectHint: 'SonoranHub',
      ticketKey: 'SON-77',
      slotMode: 'shared',
      status: 'running',
      parentRunId: '20261128T150000Z-abc123',
    });

    expect(byId.get('20261128T150000Z-abc123:backend-task:attempt-1')).toMatchObject({
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      slotMode: 'exclusive',
      projectHint: 'SonoranHub',
      ticketKey: 'SON-77',
      status: 'failed',
      exitCode: 1,
      exitReason: 'test_failure',
      durationMs: 42_500,
    });

    expect(byId.get('20261128T150000Z-abc123:queued-task:attempt-1')).toMatchObject({
      runner: 'codex',
      status: 'queued',
      label: 'Waiting for slot',
    });
  });
});
