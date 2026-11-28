import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type {
  MachineActionInput,
  MachineActionRecord,
  MachineSummary,
  MachinesResponse,
} from '@sonoran-hub/contracts';

import {
  fetchAction,
  fetchMachineActions,
  fetchMachines,
  requestMachineAction,
} from '../api/client.js';

export type MachinesState =
  | { status: 'loading' }
  | { status: 'error'; message: string; data?: undefined }
  | { status: 'success'; data: MachinesResponse; refreshing: boolean; refreshError?: string };

export function useMachines(): MachinesState {
  const [state, setState] = useState<MachinesState>({ status: 'loading' });

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let controller: AbortController | undefined;
    let previousData: MachinesResponse | undefined;

    const load = async () => {
      if (stopped) return;
      controller?.abort();
      controller = new AbortController();
      if (previousData) {
        setState({ status: 'success', data: previousData, refreshing: true });
      }
      try {
        const data = await fetchMachines(controller.signal);
        previousData = data;
        if (!stopped) {
          setState({ status: 'success', data, refreshing: false });
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return;
        }
        if (!stopped && previousData) {
          setState({
            status: 'success',
            data: previousData,
            refreshing: false,
            refreshError: error instanceof Error ? error.message : 'Request failed',
          });
        } else if (!stopped) {
          setState({
            status: 'error',
            message: error instanceof Error ? error.message : 'Request failed',
          });
        }
      } finally {
        if (!stopped) {
          timer = window.setTimeout(() => void load(), 5_000);
        }
      }
    };

    void load();
    return () => {
      stopped = true;
      controller?.abort();
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  return state;
}

export function MachinesPage() {
  const state = useMachines();
  return (
    <main className="content">
      <section className="page-heading">
        <div>
          <p className="eyebrow">Trusted hosts</p>
          <h2>Machines</h2>
          <p>Live state and bounded telemetry from outbound Sonoran Agents.</p>
        </div>
        <span className="updated">Refreshes every 5s</span>
      </section>

      <div className="readonly-ops-notice" role="note">
        <strong>Read-only Operations mode (v1)</strong>
        <span>
          Host telemetry and read-only repository status checks are enabled. Mutating host actions
          such as remote service restarts are disabled in the v1 web shell.
        </span>
      </div>

      {state.status === 'loading' ? <div className="state-panel">Loading machines…</div> : null}
      {state.status === 'error' ? (
        <div className="state-panel state-error" role="alert">
          <strong>Machine API unavailable</strong>
          <span>{state.message}</span>
        </div>
      ) : null}
      {state.status === 'success' && state.data.machines.length === 0 ? (
        <div className="state-panel">
          No Agent is connected yet. Start the Agent with SONORAN_HUB_URL and SONORAN_AGENT_TOKEN
          configured.
        </div>
      ) : null}
      {state.status === 'success' && state.refreshError ? (
        <p className="refresh-status" role="status">
          Showing the last successful machine update. Refresh failed: {state.refreshError}
        </p>
      ) : null}
      {state.status === 'success' ? (
        <section className="machine-grid">
          {state.data.machines.map((machine) => (
            <MachineCard key={machine.identity.id} machine={machine} />
          ))}
        </section>
      ) : null}
    </main>
  );
}

function MachineCard({ machine }: { machine: MachineSummary }) {
  const [actions, setActions] = useState<Record<string, MachineActionRecord>>({});
  const disposedRef = useRef(false);

  useEffect(() => {
    disposedRef.current = false;
    let controller: AbortController | undefined;

    const loadActions = async () => {
      controller?.abort();
      controller = new AbortController();
      try {
        const body = await fetchMachineActions(machine.identity.id, controller.signal);
        if (disposedRef.current || !Array.isArray(body.actions)) return;
        setActions((previous) => {
          const next = { ...previous };
          for (const action of body.actions) {
            next[`${action.kind}:${action.targetId}`] = action;
          }
          return next;
        });
      } catch {
        // Keep last known action result during transient polling gaps.
      }
    };

    void loadActions();
    const timer = window.setInterval(() => void loadActions(), 2_000);
    return () => {
      disposedRef.current = true;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, [machine.identity.id]);

  const memory =
    machine.telemetry?.memoryTotalBytes !== undefined
      ? `${formatBytes(machine.telemetry.memoryUsedBytes ?? 0)} / ${formatBytes(machine.telemetry.memoryTotalBytes)}`
      : 'Unavailable';
  const rootDisk =
    machine.telemetry?.disks.find((disk) => disk.id === '/') ?? machine.telemetry?.disks[0];

  return (
    <article className="machine-card">
      <div className="machine-heading">
        <div>
          <p className="eyebrow">Machine</p>
          <h3>{machine.identity.name}</h3>
          <span className="machine-platform">
            {machine.identity.platform} · {machine.identity.arch}
          </span>
        </div>
        <span className={`machine-status machine-status-${machine.status.toLowerCase()}`}>
          {machine.status}
        </span>
      </div>

      <div className="machine-meta">
        <div>
          <span>Agent</span>
          <strong>{machine.agentVersion}</strong>
        </div>
        <div>
          <span>Last seen</span>
          <strong>{formatMachineAge(machine.lastSeenAt)}</strong>
        </div>
        <div>
          <span>CPU</span>
          <strong>{formatPercentValue(machine.telemetry?.cpuPercent)}</strong>
        </div>
        <div>
          <span>RAM</span>
          <strong>{memory}</strong>
        </div>
        <div>
          <span>Disk {rootDisk?.id ?? '/'}</span>
          <strong>
            {rootDisk
              ? `${formatBytes(rootDisk.usedBytes)} / ${formatBytes(rootDisk.totalBytes)}`
              : 'Unavailable'}
          </strong>
        </div>
        <div>
          <span>Uptime</span>
          <strong>{formatUptime(machine.telemetry?.uptimeSeconds)}</strong>
        </div>
      </div>

      <div className="machine-footer">
        <span>
          {machine.capabilities.length} capability{machine.capabilities.length === 1 ? '' : 'ies'}
        </span>
        <span>Protocol v{machine.protocolVersion}</span>
        <span>{machine.identity.id}</span>
      </div>

      <section aria-labelledby={`${machine.identity.id}-actions`} className="machine-actions">
        <div className="action-section-heading">
          <div>
            <p className="eyebrow">Operations</p>
            <h4 id={`${machine.identity.id}-actions`}>Local policy targets</h4>
          </div>
          <span className="muted">Read-only v1 surface</span>
        </div>

        {machine.actionCatalog.repositories.length === 0 &&
        machine.actionCatalog.services.length === 0 ? (
          <p className="muted">No remote targets are advertised by this Agent.</p>
        ) : null}

        <div className="action-target-list">
          {machine.actionCatalog.repositories.map((target) => (
            <ActionTargetRow
              action={actions[`repo.status:${target.id}`]}
              actionLabel="Check status"
              disabled={machine.status !== 'ONLINE'}
              key={`repo.status:${target.id}`}
              label={target.label}
              onAction={() =>
                void submitMachineAction(
                  machine.identity.id,
                  { kind: 'repo.status', targetId: target.id },
                  setActions,
                  disposedRef,
                )
              }
              resultLabel={repoStatusLabel(actions[`repo.status:${target.id}`])}
              title="Repository"
            />
          ))}

          {machine.actionCatalog.services.map((target) => {
            const key = `service.restart:${target.id}`;
            return (
              <div className="action-target" key={key}>
                <div>
                  <span className="action-target-kind">Service</span>
                  <strong>{target.label}</strong>
                </div>
                <div className="action-control">
                  <span className="readonly-pill">Read-only in v1 · Restart disabled</span>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </article>
  );
}

function ActionTargetRow({
  action,
  actionLabel,
  disabled,
  label,
  onAction,
  resultLabel,
  title,
}: {
  action: MachineActionRecord | undefined;
  actionLabel: string;
  disabled: boolean;
  label: string;
  onAction: () => void;
  resultLabel: string | undefined;
  title: string;
}) {
  return (
    <div className="action-target">
      <div>
        <span className="action-target-kind">{title}</span>
        <strong>{label}</strong>
      </div>
      <div className="action-control">
        <button
          className="button"
          disabled={disabled || actionIsActive(action)}
          onClick={onAction}
          type="button"
        >
          {actionIsActive(action) ? actionStatusLabel(action?.status ?? 'PENDING') : actionLabel}
        </button>
        {action ? <ActionResult action={action} resultLabel={resultLabel} /> : null}
      </div>
    </div>
  );
}

function ActionResult({
  action,
  resultLabel,
}: {
  action: MachineActionRecord;
  resultLabel?: string;
}) {
  return (
    <div className={`action-result action-result-${action.status.toLowerCase()}`} role="status">
      <span>{actionStatusLabel(action.status)}</span>
      {resultLabel ? <strong>{resultLabel}</strong> : null}
      {action.error ? <small>{action.error.message}</small> : null}
    </div>
  );
}

async function submitMachineAction(
  machineId: string,
  input: MachineActionInput,
  setActions: Dispatch<SetStateAction<Record<string, MachineActionRecord>>>,
  disposedRef: MutableRefObject<boolean>,
): Promise<void> {
  const key = `${input.kind}:${input.targetId}`;
  try {
    const action = await requestMachineAction(machineId, input);
    if (disposedRef.current) return;
    setActions((previous) => ({ ...previous, [key]: action }));
    await watchMachineAction(action.actionId, key, setActions, disposedRef);
  } catch (error) {
    if (disposedRef.current) return;
    const fallback: MachineActionRecord = {
      actionId: crypto.randomUUID(),
      machineId,
      kind: input.kind,
      targetId: input.targetId,
      status: 'FAILED',
      policyRevision: 'sha256:' + '0'.repeat(64),
      requestedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      error: {
        code: 'process_start_failed',
        message: error instanceof Error ? error.message : 'Action dispatch failed',
      },
    };
    setActions((previous) => ({ ...previous, [key]: fallback }));
  }
}

async function watchMachineAction(
  actionId: string,
  key: string,
  setActions: Dispatch<SetStateAction<Record<string, MachineActionRecord>>>,
  disposedRef: MutableRefObject<boolean>,
): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 1_000));
    if (disposedRef.current) return;
    try {
      const action = await fetchAction(actionId);
      if (disposedRef.current) return;
      setActions((previous) => ({ ...previous, [key]: action }));
      if (['SUCCEEDED', 'DENIED', 'FAILED', 'TIMED_OUT', 'INTERRUPTED'].includes(action.status)) {
        return;
      }
    } catch {
      // Keep polling; transient API/network loss must not become a false failure.
    }
  }
}

function actionIsActive(action: MachineActionRecord | undefined): boolean {
  return action?.status === 'PENDING' || action?.status === 'RUNNING';
}

function actionStatusLabel(status: MachineActionRecord['status']): string {
  return status === 'TIMED_OUT' ? 'Timed out' : status[0] + status.slice(1).toLowerCase();
}

function repoStatusLabel(action: MachineActionRecord | undefined): string | undefined {
  const result = action?.result;
  if (!result || result.kind !== 'repo.status') return undefined;
  return `${result.branch ?? (result.detached ? 'detached HEAD' : 'unknown branch')} · ${result.dirty ? `${result.staged + result.unstaged + result.untracked} changes` : 'clean'}${result.ahead ? ` · ahead ${result.ahead}` : ''}`;
}

export function formatBytes(value: number): string {
  const gigabytes = value / 1_000_000_000;
  return `${gigabytes >= 10 ? gigabytes.toFixed(1) : gigabytes.toFixed(2)} GB`;
}

export function formatPercentValue(value: number | undefined): string {
  return value === undefined ? 'Unavailable' : `${value.toFixed(0)}%`;
}

function formatUptime(seconds: number | undefined): string {
  if (seconds === undefined) return 'Unavailable';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3_600) / 60)}m`;
}

export function formatMachineAge(value: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1_000));
  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.floor(seconds / 60)}m ago`;
}
