import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  TicketDetail,
  TicketPriority,
  TicketStatus,
  TicketSummary,
} from '@sonoran-hub/contracts';

import { createTicket } from '../api/client.js';
import {
  TICKET_PRIORITY_ORDER,
  TICKET_STATUS_ORDER,
  normalizeBlockedReason,
  parseLabelsInput,
  ticketPriorityMeta,
  ticketStatusMeta,
} from '../ticketsViewModel.js';
import { ModalDialog, SafeMarkdownView } from './ModalDialog.js';

export interface TicketFormModalProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly defaultStatus?: TicketStatus;
  readonly defaultParentTicketId?: string | null;
  readonly projectTickets: readonly TicketSummary[];
  readonly onClose: () => void;
  readonly onCreated: (ticket: TicketDetail) => void;
}

export function TicketFormModal({
  open,
  projectId,
  defaultStatus = 'backlog',
  defaultParentTicketId = null,
  projectTickets,
  onClose,
  onCreated,
}: TicketFormModalProps) {
  const formId = useId();
  const titleId = `${formId}-title`;
  const errorAlertRef = useRef<HTMLDivElement | null>(null);

  const [title, setTitle] = useState('');
  const [status, setStatus] = useState<TicketStatus>(defaultStatus);
  const [priority, setPriority] = useState<TicketPriority>('medium');
  const [parentTicketId, setParentTicketId] = useState<string>('');
  const [labelsInput, setLabelsInput] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [blockedReason, setBlockedReason] = useState('');
  const [description, setDescription] = useState('');
  const [descMode, setDescMode] = useState<'edit' | 'preview'>('edit');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setStatus(defaultStatus);
    setPriority('medium');
    setParentTicketId(defaultParentTicketId ?? '');
    setLabelsInput('');
    setBlocked(false);
    setBlockedReason('');
    setDescription('');
    setDescMode('edit');
    setError(null);
    setSubmitting(false);
  }, [open, defaultStatus, defaultParentTicketId]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    const trimmedTitle = title.trim();
    if (!trimmedTitle || trimmedTitle.length > 300) {
      setError('Ticket title is required (1–300 characters).');
      queueMicrotask(() => errorAlertRef.current?.focus());
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const response = await createTicket(projectId, {
        title: trimmedTitle,
        description,
        status,
        priority,
        labels: parseLabelsInput(labelsInput),
        blocked,
        blockedReason: normalizeBlockedReason(blocked, blockedReason),
        sortOrder: 0,
        parentTicketId: parentTicketId || null,
      });
      onCreated(response.ticket);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create ticket.');
      queueMicrotask(() => errorAlertRef.current?.focus());
    } finally {
      setSubmitting(false);
    }
  };

  const parsedLabelsPreview = parseLabelsInput(labelsInput);

  return (
    <ModalDialog
      className="hub-dialog hub-dialog-md"
      lightDismiss={!submitting}
      onClose={onClose}
      open={open}
      titleId={titleId}
    >
      <div className="modal-shell">
        <header className="modal-header">
          <div>
            <p className="eyebrow">Project ticket</p>
            <h1 className="modal-title" id={titleId}>
              New Ticket
            </h1>
          </div>
          <button
            aria-label="Close dialog"
            className="button button-muted modal-close-btn"
            disabled={submitting}
            onClick={onClose}
            type="button"
          >
            Close
          </button>
        </header>

        {error ? (
          <div className="form-alert" ref={errorAlertRef} role="alert" tabIndex={-1}>
            <strong>Could not create ticket</strong>
            <span>{error}</span>
          </div>
        ) : null}

        <form
          aria-labelledby={titleId}
          className="form-stack"
          onSubmit={(e) => void handleSubmit(e)}
        >
          <div className="form-field">
            <label htmlFor={`${formId}-ticket-title`}>Title *</label>
            <input
              autoFocus
              id={`${formId}-ticket-title`}
              maxLength={300}
              name="title"
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
              placeholder="Implement webhook retry backoff"
              required
              type="text"
              value={title}
            />
          </div>

          <div className="form-row-split">
            <div className="form-field">
              <label htmlFor={`${formId}-status`}>Status</label>
              <select
                id={`${formId}-status`}
                name="status"
                onChange={(e) => setStatus(e.target.value as TicketStatus)}
                value={status}
              >
                {TICKET_STATUS_ORDER.map((option) => (
                  <option key={option} value={option}>
                    {ticketStatusMeta(option).label}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor={`${formId}-priority`}>Priority</label>
              <select
                id={`${formId}-priority`}
                name="priority"
                onChange={(e) => setPriority(e.target.value as TicketPriority)}
                value={priority}
              >
                {TICKET_PRIORITY_ORDER.map((option) => (
                  <option key={option} value={option}>
                    {ticketPriorityMeta(option).label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-row-split">
            <div className="form-field">
              <label htmlFor={`${formId}-parent`}>Parent ticket</label>
              <select
                id={`${formId}-parent`}
                name="parentTicketId"
                onChange={(e) => setParentTicketId(e.target.value)}
                value={parentTicketId}
              >
                <option value="">None (top-level ticket)</option>
                {projectTickets.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.ticketKey} — {candidate.title}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor={`${formId}-labels`}>Labels (comma-separated)</label>
              <input
                id={`${formId}-labels`}
                name="labels"
                onChange={(e) => setLabelsInput(e.target.value)}
                placeholder="backend, ui, m2"
                type="text"
                value={labelsInput}
              />
              {parsedLabelsPreview.length > 0 ? (
                <div className="ticket-labels-row">
                  {parsedLabelsPreview.map((lbl) => (
                    <span className="ticket-label-chip" key={lbl}>
                      {lbl}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </div>

          <div className="blocked-toggle-box">
            <label className="inline-check-label">
              <input
                checked={blocked}
                name="blocked"
                onChange={(e) => setBlocked(e.target.checked)}
                type="checkbox"
              />
              <span>Mark as blocked</span>
            </label>
            {blocked ? (
              <div className="form-field">
                <label htmlFor={`${formId}-blocked-reason`}>Blocked reason</label>
                <input
                  id={`${formId}-blocked-reason`}
                  maxLength={2000}
                  name="blockedReason"
                  onChange={(e) => setBlockedReason(e.target.value)}
                  placeholder="Waiting on upstream schema migration or credentials"
                  type="text"
                  value={blockedReason}
                />
              </div>
            ) : null}
          </div>

          <div className="form-field">
            <div className="form-label-row">
              <label htmlFor={`${formId}-desc`}>Description (Markdown)</label>
              <div
                aria-label="Description mode"
                className="segmented-control segmented-control-sm"
                role="group"
              >
                <button
                  aria-pressed={descMode === 'edit'}
                  className={descMode === 'edit' ? 'segment-btn active' : 'segment-btn'}
                  onClick={() => setDescMode('edit')}
                  type="button"
                >
                  Edit
                </button>
                <button
                  aria-pressed={descMode === 'preview'}
                  className={descMode === 'preview' ? 'segment-btn active' : 'segment-btn'}
                  onClick={() => setDescMode('preview')}
                  type="button"
                >
                  Preview
                </button>
              </div>
            </div>

            {descMode === 'edit' ? (
              <textarea
                id={`${formId}-desc`}
                maxLength={50000}
                name="description"
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Context, acceptance criteria, or implementation notes…"
                rows={5}
                value={description}
              />
            ) : (
              <div className="markdown-preview-box">
                <SafeMarkdownView content={description} />
              </div>
            )}
          </div>

          <footer className="modal-footer">
            <span />
            <div className="modal-footer-actions">
              <button
                className="button button-muted"
                disabled={submitting}
                onClick={onClose}
                type="button"
              >
                Cancel
              </button>
              <button className="button button-primary" disabled={submitting} type="submit">
                {submitting ? 'Creating…' : 'Create ticket'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </ModalDialog>
  );
}
