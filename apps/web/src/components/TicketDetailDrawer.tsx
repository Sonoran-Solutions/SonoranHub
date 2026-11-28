import { useEffect, useId, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import type {
  MachineRunRecord,
  TicketDetail,
  TicketPriority,
  TicketStatus,
  TicketSummary,
} from '@sonoran-hub/contracts';

import {
  createTicketComment,
  createTicketLink,
  deleteTicket,
  deleteTicketComment,
  deleteTicketLink,
  fetchTicketDetail,
  fetchTicketRuns,
  updateTicket,
} from '../api/client.js';
import { formatRelativeTime } from '../projectsViewModel.js';
import {
  formatPrLinkLabel,
  formatRunDuration,
  formatRunExitSummary,
  formatRunRelativeAge,
  isSafePrUrl,
  runStatusMeta,
  runnerBadge,
  slotModeBadge,
  staleReasonCopy,
} from '../runsViewModel.js';
import {
  TICKET_PRIORITY_ORDER,
  TICKET_STATUS_ORDER,
  classifyTicketLink,
  isSafeHttpUrl,
  normalizeBlockedReason,
  parseLabelsInput,
  resolveTicketLinkRequest,
  ticketPriorityMeta,
  ticketStatusMeta,
  type TicketUiRelation,
} from '../ticketsViewModel.js';
import { ModalDialog, SafeMarkdownView } from './ModalDialog.js';
import { useLiveNow } from './RunsList.js';

export interface TicketDetailDrawerProps {
  readonly open: boolean;
  readonly ticketId: string | null;
  readonly initialSummary?: TicketSummary;
  readonly projectTickets: readonly TicketSummary[];
  readonly currentAuthorLabel?: string;
  readonly onClose: () => void;
  readonly onSelectTicket: (ticketId: string) => void;
  readonly onTicketUpdated: (ticket: TicketDetail) => void;
  readonly onTicketDeleted: (ticketId: string) => void;
  readonly onOpenCreateSubTicket?: (parentTicketId: string) => void;
}

export function TicketDetailDrawer({
  open,
  ticketId,
  initialSummary,
  projectTickets,
  currentAuthorLabel = 'Owner',
  onClose,
  onSelectTicket,
  onTicketUpdated,
  onTicketDeleted,
  onOpenCreateSubTicket,
}: TicketDetailDrawerProps) {
  const drawerId = useId();
  const titleId = `${drawerId}-title`;

  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [status, setStatus] = useState<TicketStatus>('backlog');
  const [priority, setPriority] = useState<TicketPriority>('medium');
  const [parentTicketId, setParentTicketId] = useState<string>('');
  const [labels, setLabels] = useState<string[]>([]);
  const [labelDraft, setLabelDraft] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [blockedReason, setBlockedReason] = useState('');
  const [description, setDescription] = useState('');
  const [descMode, setDescMode] = useState<'edit' | 'preview'>('preview');

  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [linkRelation, setLinkRelation] = useState<TicketUiRelation>('blocks');
  const [linkTargetId, setLinkTargetId] = useState('');
  const [addingLink, setAddingLink] = useState(false);

  const [commentAuthor, setCommentAuthor] = useState(currentAuthorLabel);
  const [commentBody, setCommentBody] = useState('');
  const [postingComment, setPostingComment] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [linkedRuns, setLinkedRuns] = useState<MachineRunRecord[]>([]);
  const [linkedRunsLoading, setLinkedRunsLoading] = useState(false);
  const [linkedRunsError, setLinkedRunsError] = useState<string | null>(null);

  const hasRunningLinkedRun = useMemo(
    () => linkedRuns.some((run) => run.status === 'running'),
    [linkedRuns],
  );
  const runsNowMs = useLiveNow(open && hasRunningLinkedRun);

  const hydrateFields = (source: TicketSummary | TicketDetail) => {
    setTitle(source.title);
    setStatus(source.status);
    setPriority(source.priority);
    setParentTicketId(source.parentTicketId ?? '');
    setLabels([...source.labels]);
    setLabelDraft('');
    setBlocked(source.blocked);
    setBlockedReason(source.blockedReason ?? '');
    setDescription(source.description);
    setDescMode(source.description.trim() ? 'preview' : 'edit');
  };

  useEffect(() => {
    setCommentAuthor(currentAuthorLabel || 'Owner');
  }, [currentAuthorLabel]);

  useEffect(() => {
    if (!open || !ticketId) {
      setDetail(null);
      setLoadError(null);
      setActionError(null);
      setSaveMessage(null);
      setConfirmDelete(false);
      return;
    }

    if (initialSummary && initialSummary.id === ticketId) {
      hydrateFields(initialSummary);
    }

    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setSaveMessage(null);
    setConfirmDelete(false);
    setLinkTargetId('');

    void fetchTicketDetail(ticketId, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setDetail(response.ticket);
        hydrateFields(response.ticket);
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        setLoadError(err instanceof Error ? err.message : 'Unable to load ticket details.');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [open, ticketId]);

  useEffect(() => {
    if (!open || !ticketId) {
      setLinkedRuns([]);
      setLinkedRunsError(null);
      setLinkedRunsLoading(false);
      return;
    }

    const controller = new AbortController();
    setLinkedRunsLoading(true);
    setLinkedRunsError(null);

    void fetchTicketRuns(ticketId, { limit: 10 }, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setLinkedRuns(response.runs);
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        setLinkedRunsError(err instanceof Error ? err.message : 'Unable to load linked runs.');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLinkedRunsLoading(false);
        }
      });

    return () => controller.abort();
  }, [open, ticketId]);

  const reloadDetail = async (id: string) => {
    const response = await fetchTicketDetail(id);
    setDetail(response.ticket);
    onTicketUpdated(response.ticket);
    return response.ticket;
  };

  const commitDraftLabels = (): string[] => {
    if (!labelDraft.trim()) return labels;
    const extra = parseLabelsInput(labelDraft);
    const merged = parseLabelsInput([...labels, ...extra].join(','));
    setLabels(merged);
    setLabelDraft('');
    return merged;
  };

  const handleLabelKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commitDraftLabels();
    }
  };

  const removeLabel = (target: string) => {
    setLabels((prev) => prev.filter((item) => item !== target));
  };

  const handleSaveTicket = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ticketId || saving) return;

    const trimmedTitle = title.trim();
    if (!trimmedTitle || trimmedTitle.length > 300) {
      setActionError('Title must be between 1 and 300 characters.');
      return;
    }

    const finalLabels = commitDraftLabels();
    setSaving(true);
    setActionError(null);
    setSaveMessage(null);

    try {
      const response = await updateTicket(ticketId, {
        title: trimmedTitle,
        status,
        priority,
        parentTicketId: parentTicketId || null,
        labels: finalLabels,
        blocked,
        blockedReason: normalizeBlockedReason(blocked, blockedReason),
        description,
      });
      setDetail(response.ticket);
      onTicketUpdated(response.ticket);
      setSaveMessage('Saved changes.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to save ticket.');
    } finally {
      setSaving(false);
    }
  };

  const handleAddLink = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ticketId || !linkTargetId || addingLink) return;

    setAddingLink(true);
    setActionError(null);
    try {
      const { endpointTicketId, input } = resolveTicketLinkRequest(
        ticketId,
        linkTargetId,
        linkRelation,
      );
      await createTicketLink(endpointTicketId, input);
      setLinkTargetId('');
      await reloadDetail(ticketId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to create ticket link.');
    } finally {
      setAddingLink(false);
    }
  };

  const handleRemoveLink = async (linkId: string) => {
    if (!ticketId) return;
    setActionError(null);
    try {
      await deleteTicketLink(ticketId, linkId);
      await reloadDetail(ticketId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to remove link.');
    }
  };

  const handleAddComment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!ticketId || postingComment) return;

    const author = commentAuthor.trim() || 'Owner';
    const body = commentBody.trim();
    if (!body) {
      setActionError('Comment body cannot be empty.');
      return;
    }

    setPostingComment(true);
    setActionError(null);
    try {
      const { comment } = await createTicketComment(ticketId, {
        authorLabel: author,
        body: commentBody,
      });
      setCommentBody('');
      setDetail((prev) => (prev ? { ...prev, comments: [...prev.comments, comment] } : prev));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to post comment.');
    } finally {
      setPostingComment(false);
    }
  };

  const handleRemoveComment = async (commentId: string) => {
    if (!ticketId) return;
    setActionError(null);
    try {
      await deleteTicketComment(ticketId, commentId);
      setDetail((prev) =>
        prev ? { ...prev, comments: prev.comments.filter((c) => c.id !== commentId) } : prev,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to delete comment.');
    }
  };

  const handleConfirmDelete = async () => {
    if (!ticketId || deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteTicket(ticketId);
      onTicketDeleted(ticketId);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to delete ticket.');
      setDeleting(false);
    }
  };

  const activeTicket = detail ?? initialSummary;
  const otherProjectTickets = projectTickets.filter((t) => t.id !== ticketId);
  const ticketById = new Map(projectTickets.map((t) => [t.id, t]));
  const classifiedLinks = detail
    ? detail.links.map((link) => classifyTicketLink(link, detail.id))
    : [];

  return (
    <ModalDialog
      className="hub-dialog hub-drawer-dialog"
      lightDismiss={!saving && !deleting}
      onClose={onClose}
      open={open && Boolean(ticketId)}
      titleId={titleId}
    >
      <div className="drawer-shell">
        <header className="drawer-header">
          <div className="drawer-header-meta">
            {activeTicket ? (
              <span className="ticket-key-badge ticket-key-badge-lg">{activeTicket.ticketKey}</span>
            ) : null}
            {activeTicket?.externalUrl && isSafeHttpUrl(activeTicket.externalUrl) ? (
              <a
                className="external-ticket-badge"
                href={activeTicket.externalUrl}
                rel="noreferrer noopener"
                target="_blank"
              >
                {activeTicket.externalSource === 'linear' ? 'Linear · ' : ''}
                {activeTicket.externalKey ?? 'External'} ↗
              </a>
            ) : activeTicket?.externalKey ? (
              <span className="external-ticket-badge">{activeTicket.externalKey}</span>
            ) : null}
            {blocked ? <span className="blocked-pill">Blocked</span> : null}
          </div>

          <button
            aria-label="Close ticket drawer"
            className="button button-muted modal-close-btn"
            onClick={onClose}
            type="button"
          >
            Close
          </button>
        </header>

        <h1 className="visually-hidden" id={titleId}>
          {activeTicket ? `${activeTicket.ticketKey}: ${activeTicket.title}` : 'Ticket details'}
        </h1>

        {loadError ? (
          <div className="form-alert" role="alert">
            <strong>Failed to load ticket</strong>
            <span>{loadError}</span>
          </div>
        ) : null}

        {actionError ? (
          <div className="form-alert" role="alert">
            <strong>Action failed</strong>
            <span>{actionError}</span>
          </div>
        ) : null}

        {saveMessage ? (
          <div className="form-status" role="status">
            {saveMessage}
          </div>
        ) : null}

        {loading && !activeTicket ? (
          <div className="state-panel">Loading ticket…</div>
        ) : activeTicket ? (
          <div className="drawer-body">
            <form className="form-stack" onSubmit={(e) => void handleSaveTicket(e)}>
              <div className="form-field">
                <label htmlFor={`${drawerId}-title-input`}>Title</label>
                <input
                  id={`${drawerId}-title-input`}
                  maxLength={300}
                  name="title"
                  onChange={(e) => {
                    setTitle(e.target.value);
                    setSaveMessage(null);
                  }}
                  required
                  type="text"
                  value={title}
                />
              </div>

              <div className="form-row-split">
                <div className="form-field">
                  <label htmlFor={`${drawerId}-status`}>Status</label>
                  <select
                    id={`${drawerId}-status`}
                    name="status"
                    onChange={(e) => {
                      setStatus(e.target.value as TicketStatus);
                      setSaveMessage(null);
                    }}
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
                  <label htmlFor={`${drawerId}-priority`}>Priority</label>
                  <select
                    id={`${drawerId}-priority`}
                    name="priority"
                    onChange={(e) => {
                      setPriority(e.target.value as TicketPriority);
                      setSaveMessage(null);
                    }}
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

              <div className="form-field">
                <label htmlFor={`${drawerId}-parent`}>Parent ticket</label>
                <select
                  id={`${drawerId}-parent`}
                  name="parentTicketId"
                  onChange={(e) => {
                    setParentTicketId(e.target.value);
                    setSaveMessage(null);
                  }}
                  value={parentTicketId}
                >
                  <option value="">None (top-level ticket)</option>
                  {otherProjectTickets.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.ticketKey} — {candidate.title}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor={`${drawerId}-labels`}>Labels</label>
                {labels.length > 0 ? (
                  <div className="ticket-labels-row">
                    {labels.map((lbl) => (
                      <span className="ticket-label-chip ticket-label-chip-editable" key={lbl}>
                        <span>{lbl}</span>
                        <button
                          aria-label={`Remove label ${lbl}`}
                          className="chip-remove-btn"
                          onClick={() => {
                            removeLabel(lbl);
                            setSaveMessage(null);
                          }}
                          type="button"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="inline-input-action">
                  <input
                    id={`${drawerId}-labels`}
                    name="labelDraft"
                    onBlur={() => commitDraftLabels()}
                    onChange={(e) => setLabelDraft(e.target.value)}
                    onKeyDown={handleLabelKeyDown}
                    placeholder="Add labels (comma or Enter)…"
                    type="text"
                    value={labelDraft}
                  />
                  {labelDraft.trim() ? (
                    <button
                      className="button button-muted button-sm"
                      onClick={() => commitDraftLabels()}
                      type="button"
                    >
                      Add
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="blocked-toggle-box">
                <label className="inline-check-label">
                  <input
                    checked={blocked}
                    name="blocked"
                    onChange={(e) => {
                      setBlocked(e.target.checked);
                      setSaveMessage(null);
                    }}
                    type="checkbox"
                  />
                  <span>Blocked</span>
                </label>
                {blocked ? (
                  <div className="form-field">
                    <label htmlFor={`${drawerId}-blocked-reason`}>Blocked reason</label>
                    <input
                      id={`${drawerId}-blocked-reason`}
                      maxLength={2000}
                      name="blockedReason"
                      onChange={(e) => {
                        setBlockedReason(e.target.value);
                        setSaveMessage(null);
                      }}
                      placeholder="What is blocking this ticket?"
                      type="text"
                      value={blockedReason}
                    />
                  </div>
                ) : null}
              </div>

              <div className="form-field">
                <div className="form-label-row">
                  <label htmlFor={`${drawerId}-desc`}>Description</label>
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
                    id={`${drawerId}-desc`}
                    maxLength={50000}
                    name="description"
                    onChange={(e) => {
                      setDescription(e.target.value);
                      setSaveMessage(null);
                    }}
                    placeholder="Markdown supported (headings, lists, inline code, safe links)…"
                    rows={6}
                    value={description}
                  />
                ) : (
                  <div className="markdown-preview-box">
                    <SafeMarkdownView content={description} />
                  </div>
                )}
              </div>

              <div className="drawer-save-row">
                <small className="muted">
                  Updated {formatRelativeTime(activeTicket.updatedAt)}
                </small>
                <button className="button button-primary" disabled={saving} type="submit">
                  {saving ? 'Saving…' : 'Save ticket'}
                </button>
              </div>
            </form>

            <section className="drawer-section">
              <div className="section-heading">
                <h3>Linked Runs ({linkedRuns.length})</h3>
                <span className="readonly-pill">Read-only</span>
              </div>
              <p className="muted drawer-runs-note">
                Read-only run telemetry — completed runs never auto-close tickets.
              </p>

              {linkedRunsLoading ? (
                <p className="muted">Loading linked runs…</p>
              ) : linkedRunsError ? (
                <p className="text-danger-note" role="alert">
                  {linkedRunsError}
                </p>
              ) : linkedRuns.length === 0 ? (
                <p className="muted">No runs linked to this ticket yet.</p>
              ) : (
                <ul className="drawer-runs-list" role="list">
                  {linkedRuns.map((run) => {
                    const runStatus = runStatusMeta(run.status);
                    const runner = runnerBadge(run.runner);
                    const slotBadge = slotModeBadge(run.slotMode);
                    const exitSummary = formatRunExitSummary(run);
                    const safePrUrl = isSafePrUrl(run.prUrl) ? run.prUrl!.trim() : null;
                    return (
                      <li className="drawer-run-item" key={run.id}>
                        <div className="drawer-run-header">
                          <span className={runStatus.className}>{runStatus.label}</span>
                          <span className={runner.className}>{runner.label}</span>
                          {slotBadge ? (
                            <span className={slotBadge.className}>{slotBadge.label}</span>
                          ) : null}
                          <strong className="drawer-run-label">{run.label}</strong>
                        </div>
                        <div className="drawer-run-meta">
                          <span>{run.machineName}</span>
                          {run.model ? <span>· {run.model}</span> : null}
                          <span>· {formatRunDuration(run, runsNowMs)}</span>
                          <span>· {formatRunRelativeAge(run.updatedAt, runsNowMs)}</span>
                          {safePrUrl ? (
                            <a
                              aria-label={`Open ${formatPrLinkLabel(safePrUrl)} for ${run.label} on GitHub`}
                              className="text-link"
                              href={safePrUrl}
                              rel="noreferrer noopener"
                              target="_blank"
                            >
                              {formatPrLinkLabel(safePrUrl)} ↗
                            </a>
                          ) : null}
                        </div>
                        {run.status === 'stale' ? (
                          <p className="run-stale-note">
                            {staleReasonCopy(run.staleReason, run.machineStatus)}
                          </p>
                        ) : null}
                        {exitSummary && run.status !== 'running' && run.status !== 'queued' ? (
                          <p
                            className={
                              run.status === 'failed' || run.status === 'timed_out'
                                ? 'run-exit-summary run-exit-summary-error'
                                : 'run-exit-summary'
                            }
                          >
                            {exitSummary}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="drawer-section">
              <div className="section-heading">
                <h3>Sub-tickets ({detail?.subTickets.length ?? 0})</h3>
                {onOpenCreateSubTicket ? (
                  <button
                    className="button button-muted button-sm"
                    onClick={() => onOpenCreateSubTicket(activeTicket.id)}
                    type="button"
                  >
                    + Sub-ticket
                  </button>
                ) : null}
              </div>

              {!detail || detail.subTickets.length === 0 ? (
                <p className="muted">No sub-tickets.</p>
              ) : (
                <div className="drawer-linked-list">
                  {detail.subTickets.map((sub) => {
                    const subStatus = ticketStatusMeta(sub.status);
                    return (
                      <button
                        className="linked-ticket-btn"
                        key={sub.id}
                        onClick={() => onSelectTicket(sub.id)}
                        type="button"
                      >
                        <span className="ticket-key-badge">{sub.ticketKey}</span>
                        <span className="linked-ticket-title">{sub.title}</span>
                        {sub.blocked ? <span className="blocked-pill">Blocked</span> : null}
                        <span className={subStatus.className}>{subStatus.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="drawer-section">
              <h3>Blocking &amp; Related Links ({classifiedLinks.length})</h3>
              {classifiedLinks.length === 0 ? (
                <p className="muted">No blocking or related ticket links.</p>
              ) : (
                <div className="drawer-linked-list">
                  {classifiedLinks.map((item) => {
                    const other = ticketById.get(item.otherTicketId);
                    const relationBadgeClass =
                      item.relation === 'blocked_by'
                        ? 'link-kind-pill link-kind-blocked-by'
                        : item.relation === 'blocks'
                          ? 'link-kind-pill link-kind-blocks'
                          : 'link-kind-pill';
                    return (
                      <div className="linked-ticket-row" key={item.id}>
                        <span className={relationBadgeClass}>{item.label}</span>
                        {other ? (
                          <button
                            className="linked-ticket-jump"
                            onClick={() => onSelectTicket(other.id)}
                            type="button"
                          >
                            <span className="ticket-key-badge">{other.ticketKey}</span>
                            <span>{other.title}</span>
                          </button>
                        ) : (
                          <span className="muted">Ticket {item.otherTicketId.slice(0, 8)}</span>
                        )}
                        <button
                          aria-label={`Remove ${item.label} link`}
                          className="button button-muted button-sm"
                          onClick={() => void handleRemoveLink(item.id)}
                          type="button"
                        >
                          Remove
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {otherProjectTickets.length > 0 ? (
                <form className="link-add-form" onSubmit={(e) => void handleAddLink(e)}>
                  <div className="form-field">
                    <label htmlFor={`${drawerId}-link-rel`}>Relation</label>
                    <select
                      id={`${drawerId}-link-rel`}
                      name="relation"
                      onChange={(e) => setLinkRelation(e.target.value as TicketUiRelation)}
                      value={linkRelation}
                    >
                      <option value="blocks">Blocks</option>
                      <option value="blocked_by">Blocked by</option>
                      <option value="relates_to">Relates to</option>
                    </select>
                  </div>
                  <div className="form-field link-target-field">
                    <label htmlFor={`${drawerId}-link-target`}>Ticket</label>
                    <select
                      id={`${drawerId}-link-target`}
                      name="targetTicketId"
                      onChange={(e) => setLinkTargetId(e.target.value)}
                      value={linkTargetId}
                    >
                      <option value="">Select a ticket…</option>
                      {otherProjectTickets.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidate.ticketKey} — {candidate.title}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    className="button button-muted"
                    disabled={!linkTargetId || addingLink}
                    type="submit"
                  >
                    {addingLink ? 'Linking…' : 'Add link'}
                  </button>
                </form>
              ) : null}
            </section>

            <section className="drawer-section">
              <h3>Comments ({detail?.comments.length ?? 0})</h3>
              {!detail || detail.comments.length === 0 ? (
                <p className="muted">No comments yet.</p>
              ) : (
                <div className="comment-list">
                  {detail.comments.map((comment) => (
                    <article className="comment-card" key={comment.id}>
                      <header className="comment-card-header">
                        <div>
                          <strong>{comment.authorLabel}</strong>
                          <span className="muted" title={comment.createdAt}>
                            {' · '}
                            {formatRelativeTime(comment.createdAt)}
                          </span>
                        </div>
                        <button
                          aria-label={`Delete comment by ${comment.authorLabel}`}
                          className="button button-muted button-sm"
                          onClick={() => void handleRemoveComment(comment.id)}
                          type="button"
                        >
                          Delete
                        </button>
                      </header>
                      <p className="comment-body">{comment.body}</p>
                    </article>
                  ))}
                </div>
              )}

              <form className="comment-form" onSubmit={(e) => void handleAddComment(e)}>
                <div className="form-field">
                  <label htmlFor={`${drawerId}-comment-author`}>Author</label>
                  <input
                    id={`${drawerId}-comment-author`}
                    maxLength={100}
                    name="authorLabel"
                    onChange={(e) => setCommentAuthor(e.target.value)}
                    required
                    type="text"
                    value={commentAuthor}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor={`${drawerId}-comment-body`}>Add a comment</label>
                  <textarea
                    id={`${drawerId}-comment-body`}
                    maxLength={50000}
                    name="body"
                    onChange={(e) => setCommentBody(e.target.value)}
                    placeholder="Write an update, decision, or handoff note…"
                    rows={3}
                    value={commentBody}
                  />
                </div>
                <div className="comment-form-actions">
                  <button
                    className="button"
                    disabled={postingComment || !commentBody.trim()}
                    type="submit"
                  >
                    {postingComment ? 'Posting…' : 'Post comment'}
                  </button>
                </div>
              </form>
            </section>

            <section className="drawer-section drawer-danger-section">
              {confirmDelete ? (
                <div className="inline-confirm-row">
                  <span className="text-danger-note">
                    Permanently delete {activeTicket.ticketKey}?
                  </span>
                  <button
                    className="button button-muted button-sm"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                    type="button"
                  >
                    Cancel
                  </button>
                  <button
                    className="button button-danger button-sm"
                    disabled={deleting}
                    onClick={() => void handleConfirmDelete()}
                    type="button"
                  >
                    {deleting ? 'Deleting…' : 'Confirm delete'}
                  </button>
                </div>
              ) : (
                <button
                  className="button button-danger button-sm"
                  onClick={() => setConfirmDelete(true)}
                  type="button"
                >
                  Delete ticket
                </button>
              )}
            </section>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
