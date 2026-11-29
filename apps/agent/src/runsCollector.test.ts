import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectRunlogRuns,
  collectRunlogRunsResult,
  extractProjectHint,
  extractSafePrUrl,
  extractTicketKey,
  MAX_LIFECYCLE_FILE_BYTES,
} from './runsCollector.js';

describe('runsCollector', () => {
  it('parses lifecycle jsonl files, skips provider segment files, and never leaks full host paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sonoran-runlogs-'));

    // 1. Live running job (no exit footer, live PID)
    await writeFile(
      join(dir, 'run-live.jsonl'),
      `${JSON.stringify({
        type: 'orchestrator.start',
        run_id: 'run-live',
        executor: 'codex',
        model: 'gpt-5-codex',
        label: 'Implement SON-42 backend',
        parent: 'batch-1',
        project: '/home/dq/Projects/SonoranHub',
        workdir: '/media/dq/Seagate/wt/son-42',
        pid: 4242,
        session_title: 'SON-42 session',
        ts: '2026-11-28T16:00:00.000Z',
        prompt: 'TOP SECRET PROMPT MUST NOT BE EMITTED',
      })}\n`,
      'utf8',
    );

    // 2. Provider segment file — MUST be skipped!
    await writeFile(
      join(dir, 'run-live.0.jsonl'),
      `${JSON.stringify({
        type: 'orchestrator.start',
        run_id: 'should-be-skipped-segment-0',
        executor: 'codex',
        pid: 4242,
        ts: '2026-11-28T16:00:00.000Z',
      })}\n`,
      'utf8',
    );
    await writeFile(
      join(dir, 'run-live.12.jsonl'),
      `${JSON.stringify({
        type: 'orchestrator.start',
        run_id: 'should-be-skipped-segment-12',
        executor: 'codex',
        pid: 4242,
        ts: '2026-11-28T16:00:00.000Z',
      })}\n`,
      'utf8',
    );

    // 3. Dead PID without exit footer -> stopped + process_exited_without_footer
    await writeFile(
      join(dir, 'run-orphan.jsonl'),
      `${JSON.stringify({
        type: 'orchestrator.start',
        run_id: 'run-orphan',
        executor: 'claude',
        workdir: '/home/dq/Projects/OtherRepo/',
        pid: 99999,
        session_title: 'Investigate HUB-7 crash',
        ts: '2026-11-28T15:00:00.000Z',
      })}\n`,
      'utf8',
    );

    // 4. Succeeded run
    await writeFile(
      join(dir, 'run-ok.jsonl'),
      [
        JSON.stringify({
          type: 'orchestrator.start',
          run_id: 'run-ok',
          executor: 'agy',
          label: 'Verify build',
          project: 'SonoranHub',
          pid: 1111,
          ts: '2026-11-28T14:00:00.000Z',
        }),
        JSON.stringify({
          type: 'orchestrator.exit',
          ts: '2026-11-28T14:02:00.000Z',
          exit_code: 0,
          timed_out: false,
          duration_ms: 120_000,
        }),
      ].join('\n'),
      'utf8',
    );

    // 5. Timed out run
    await writeFile(
      join(dir, 'run-timeout.jsonl'),
      [
        JSON.stringify({
          type: 'orchestrator.start',
          run_id: 'run-timeout',
          executor: 'codex',
          label: 'Long test',
          ts: '2026-11-28T13:00:00.000Z',
        }),
        JSON.stringify({
          type: 'orchestrator.exit',
          ts: '2026-11-28T13:10:00.000Z',
          exit_code: 124,
          timed_out: true,
          duration_ms: 600_000,
        }),
      ].join('\n'),
      'utf8',
    );

    // 6. Failed run (non-zero exit code)
    await writeFile(
      join(dir, 'run-fail.jsonl'),
      [
        JSON.stringify({
          type: 'orchestrator.start',
          run_id: 'run-fail',
          executor: 'pi',
          label: 'Lint check',
          ts: '2026-11-28T12:00:00.000Z',
        }),
        JSON.stringify({
          type: 'orchestrator.exit',
          ts: '2026-11-28T12:01:00.000Z',
          exit_code: 2,
          timed_out: false,
          duration_ms: 60_000,
        }),
      ].join('\n'),
      'utf8',
    );

    const runs = await collectRunlogRuns({
      runlogDir: dir,
      isPidAlive: (pid) => pid === 4242,
      now: () => new Date('2026-11-28T16:10:00.000Z'),
    });

    const byId = new Map(runs.map((run) => [run.runId, run]));
    expect([...byId.keys()].sort()).toEqual([
      'run-fail',
      'run-live',
      'run-ok',
      'run-orphan',
      'run-timeout',
    ]);

    expect(byId.get('run-live')).toMatchObject({
      runId: 'run-live',
      runner: 'codex',
      kind: 'agent_run',
      label: 'Implement SON-42 backend',
      projectHint: 'SonoranHub',
      ticketKey: 'SON-42',
      model: 'gpt-5-codex',
      parentRunId: 'batch-1',
      status: 'running',
      startedAt: '2026-11-28T16:00:00.000Z',
    });
    expect(JSON.stringify(byId.get('run-live'))).not.toContain('/home/dq');
    expect(JSON.stringify(byId.get('run-live'))).not.toContain('TOP SECRET');

    expect(byId.get('run-orphan')).toMatchObject({
      runId: 'run-orphan',
      runner: 'claude',
      projectHint: 'OtherRepo',
      ticketKey: 'HUB-7',
      status: 'stopped',
      exitReason: 'process_exited_without_footer',
    });

    expect(byId.get('run-ok')).toMatchObject({
      status: 'succeeded',
      exitCode: 0,
      durationMs: 120_000,
      endedAt: '2026-11-28T14:02:00.000Z',
    });

    expect(byId.get('run-timeout')).toMatchObject({
      status: 'timed_out',
      exitCode: 124,
      exitReason: 'timed_out',
    });

    expect(byId.get('run-fail')).toMatchObject({
      status: 'failed',
      exitCode: 2,
      exitReason: 'exit_code_2',
    });
  });

  it('bounds reads on oversized lifecycle files while still parsing start and exit events', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sonoran-runlogs-big-'));
    const startLine = JSON.stringify({
      type: 'orchestrator.start',
      run_id: 'big-lifecycle',
      executor: 'codex',
      label: 'Huge file',
      ts: '2026-11-28T16:00:00.000Z',
    });
    const filler = `${JSON.stringify({ type: 'noise', data: 'z'.repeat(1024) })}\n`.repeat(
      Math.ceil(MAX_LIFECYCLE_FILE_BYTES / 512),
    );
    const exitLine = JSON.stringify({
      type: 'orchestrator.exit',
      ts: '2026-11-28T16:05:00.000Z',
      exit_code: 0,
      timed_out: false,
      duration_ms: 300_000,
    });
    await writeFile(join(dir, 'big.jsonl'), `${startLine}\n${filler}${exitLine}\n`, 'utf8');

    const runs = await collectRunlogRuns({ runlogDir: dir });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runId: 'big-lifecycle',
      status: 'succeeded',
      exitCode: 0,
      durationMs: 300_000,
    });
  });

  it('returns empty array when runlogDir is missing', async () => {
    await expect(
      collectRunlogRuns({ runlogDir: '/definitely/nonexistent/runlog-dir' }),
    ).resolves.toEqual([]);
  });

  it('extracts safe basenames and ticket keys', () => {
    expect(extractProjectHint('/home/dq/Projects/SonoranHub/')).toBe('SonoranHub');
    expect(extractProjectHint('C:\\Users\\dq\\SonoranHub\\')).toBe('SonoranHub');
    expect(extractProjectHint('/')).toBeUndefined();
    expect(extractProjectHint('..')).toBeUndefined();
    expect(extractTicketKey('Fix bug in SON-108 now')).toBe('SON-108');
    expect(extractTicketKey('no ticket here', 'Review ABC-9')).toBe('ABC-9');
  });

  it('redacts credentials, host paths, raw stream snippets, and strips PR URL credentials/query/hash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sonoran-runlogs-redact-'));

    await writeFile(
      join(dir, 'run-secrets.jsonl'),
      [
        JSON.stringify({
          type: 'orchestrator.start',
          run_id: 'run-secrets',
          executor: 'codex',
          label:
            'Run SON-99 with Bearer supersecrettoken api_key=sk-1234567890abcdef in /home/dq/secret/repo',
          project: '/home/dq/Projects/SonoranHub',
          pr_url:
            'https://alice:topsecret@github.com/acme/SonoranHub/pull/88/?token=ghp_1234567890abcdef#discussion_r1',
          ts: '2026-11-28T16:00:00.000Z',
        }),
        JSON.stringify({
          type: 'orchestrator.exit',
          ts: '2026-11-28T16:01:00.000Z',
          exit_code: 1,
          exit_reason:
            'failed calling https://bob:hunter2@api.example.com/v1 password="mypassword" at ~/private/key',
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      join(dir, 'run-raw-stream.jsonl'),
      [
        JSON.stringify({
          type: 'orchestrator.start',
          run_id: 'run-raw-stream',
          executor: 'claude',
          label: 'stderr: Traceback (most recent call last): secret',
          session_title: 'Clean title',
          ts: '2026-11-28T16:00:00.000Z',
        }),
        JSON.stringify({
          type: 'orchestrator.exit',
          ts: '2026-11-28T16:01:00.000Z',
          exit_code: 1,
          exit_reason: 'stdout: leaked output line',
        }),
      ].join('\n'),
      'utf8',
    );

    const result = await collectRunlogRunsResult({ runlogDir: dir });
    expect(result.complete).toBe(true);
    const byId = new Map(result.runs.map((run) => [run.runId, run]));

    const secretRun = byId.get('run-secrets');
    expect(secretRun).toBeDefined();
    expect(secretRun!.prUrl).toBe('https://github.com/acme/SonoranHub/pull/88');
    expect(secretRun!.label).not.toContain('supersecrettoken');
    expect(secretRun!.label).not.toContain('sk-1234567890abcdef');
    expect(secretRun!.label).not.toContain('/home/dq');
    expect(secretRun!.label).toContain('[REDACTED]');
    expect(secretRun!.label).toContain('[path]');
    expect(secretRun!.exitReason).not.toContain('hunter2');
    expect(secretRun!.exitReason).not.toContain('mypassword');
    expect(secretRun!.exitReason).not.toContain('~/private/key');
    expect(secretRun!.exitReason).toContain('[REDACTED]');
    expect(secretRun!.exitReason).toContain('[path]');

    const rawStreamRun = byId.get('run-raw-stream');
    expect(rawStreamRun).toBeDefined();
    expect(rawStreamRun!.label).toBe('Clean title');
    expect(rawStreamRun!.exitReason).toBe('exit_code_1');

    expect(extractSafePrUrl('https://user:pass@github.com/acme/repo/pull/1?foo=bar#baz')).toBe(
      'https://github.com/acme/repo/pull/1',
    );
    expect(extractSafePrUrl('https://github.com/')).toBeUndefined();
    expect(extractSafePrUrl('https://github.com/acme/../secret')).toBeUndefined();
    expect(extractSafePrUrl('https://github.com/acme/repo/pull/1\u0000')).toBeUndefined();
    expect(extractSafePrUrl('https://github.com/acme/sk-1234567890abcdef')).toBeUndefined();
    expect(extractSafePrUrl('javascript:alert(1)')).toBeUndefined();
  });

  it('marks collectRunlogRunsResult incomplete when candidate files exceed maxFiles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sonoran-runlogs-trunc-'));
    for (let i = 0; i < 3; i += 1) {
      await writeFile(
        join(dir, `run-${i}.jsonl`),
        `${JSON.stringify({
          type: 'orchestrator.start',
          run_id: `run-${i}`,
          executor: 'codex',
          pid: 1234,
          ts: `2026-11-28T16:0${i}:00.000Z`,
        })}\n`,
        'utf8',
      );
    }

    const truncated = await collectRunlogRunsResult({
      runlogDir: dir,
      maxFiles: 2,
      isPidAlive: () => true,
    });
    expect(truncated.complete).toBe(false);
    expect(truncated.runs).toHaveLength(2);
  });
});
