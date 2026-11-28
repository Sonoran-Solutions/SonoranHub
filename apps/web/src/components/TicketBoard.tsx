import { useCallback, useEffect, useId, useRef, useState, type DragEvent } from 'react';
import type {
  TicketDetail,
  TicketPriority,
  TicketStatus,
  TicketSummary,
  TicketsResponse,
} from '@sonoran-hub/contracts';

import { fetchProjectTickets, updateTicket } from '../api/client.js';
import { createResourcePoller } from '../projectsViewModel.js';
import {
  TICKET_PRIORITY_ORDER,
  TICKET_STATUS_ORDER,
  compareTickets,
  countTicketsByStatus,
  filterTickets,
  groupTicketsByStatus,
  isSafeHttpUrl,
  normalizeBlockedReason,
  ticketPriorityMeta,
  ticketStatusMeta,
} from '../ticketsViewModel.js';
import { ModalDialog, useResponsiveBoardView } from './ModalDialog.js';
import { TicketDetailDrawer } from './TicketDetailDrawer.js';
import { TicketFormModal } from './TicketFormModal.js';

export interface TicketBoardProps {
  readonly projectId: string;
  readonly currentAuthorLabel?: string;
  readonly onTicketsMutated?: () => void;
}

interface TicketsLoadState {
  readonly status: 'loading' | 'success' | 'error';
  readonly data?: TicketsResponse;
  readonly message?: string;
  readonly refreshing: boolean;
  readonly refreshError?: string;
}

export function TicketBoard({ projectId, currentAuthorLabel, onTicketsMutated }: TicketBoardProps) {
  const filterBarId = useId();
  const { viewMode, setViewMode } = useResponsiveBoardView();

  const [loadState, setLoadState] = useState<TicketsLoadState>({
    status: 'loading',
    refreshing: false,
  });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [tickets, setTickets] = useState<TicketSummary[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [priorityFilter, setPriorityFilter] = useState<TicketPriority | 'all'>('all');
  const [mobileStatusTab, setMobileStatusTab] = useState<TicketStatus | 'all'>('all');

  const [draggedTicketId, setDraggedTicketId] = useState<string | null>(null);
  const [dropTargetStatus, setDropTargetStatus] = useState<TicketStatus | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createDefaultStatus, setCreateDefaultStatus] = useState<TicketStatus>('backlog');
  const [createParentTicketId, setCreateParentTicketId] = useState<string | null>(null);

  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [moveSheetTicketId, setMoveSheetTicketId] = useState<string | null>(null);

  useEffect(() => {
    const poller = createResourcePoller<TicketsResponse>({
      fetchData: (signal) => fetchProjectTickets(projectId, undefined, signal),
      onState: setLoadState,
    });
    poller.start();
    return () => poller.stop();
  }, [projectId, reloadNonce]);

  useEffect(() => {
    if (loadState.data) {
      setTickets(loadState.data.tickets);
    }
  }, [loadState.data]);

  const reloadTickets = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const notifyParentAndReload = useCallback(() => {
    reloadTickets();
    onTicketsMutated?.();
  }, [reloadTickets, onTicketsMutated]);

  const openCreateTicket = (
    defaultStatus: TicketStatus = 'backlog',
    parentId: string | null = null,
  ) => {
    setCreateDefaultStatus(defaultStatus);
    setCreateParentTicketId(parentId);
    setCreateModalOpen(true);
  };

  const handleMoveTicketStatus = async (ticketId: string, nextStatus: TicketStatus) => {
    const existing = tickets.find((t) => t.id === ticketId);
    if (!existing || existing.status === nextStatus) {
      return;
    }

    const previous = tickets;
    setBoardError(null);
    setTickets((prev) => prev.map((t) => (t.id === ticketId ? { ...t, status: nextStatus } : t)));

    try {
      const response = await updateTicket(ticketId, { status: nextStatus });
      setTickets((prev) => prev.map((t) => (t.id === ticketId ? response.ticket : t)));
      onTicketsMutated?.();
    } catch (err) {
      setTickets(previous);
      setBoardError(err instanceof Error ? err.message : 'Unable to move ticket.');
    }
  };

  const handleToggleTicketBlocked = async (
    ticketId: string,
    nextBlocked: boolean,
    reasonText: string,
  ) => {
    const existing = tickets.find((t) => t.id === ticketId);
    if (!existing) return;

    const normalizedReason = normalizeBlockedReason(nextBlocked, reasonText);
    const previous = tickets;
    setBoardError(null);
    setTickets((prev) =>
      prev.map((t) =>
        t.id === ticketId ? { ...t, blocked: nextBlocked, blockedReason: normalizedReason } : t,
      ),
    );

    try {
      const response = await updateTicket(ticketId, {
        blocked: nextBlocked,
        blockedReason: normalizedReason,
      });
      setTickets((prev) => prev.map((t) => (t.id === ticketId ? response.ticket : t)));
      onTicketsMutated?.();
    } catch (err) {
      setTickets(previous);
      setBoardError(err instanceof Error ? err.message : 'Unable to update blocked status.');
    }
  };

  const handleTicketCreated = (created: TicketDetail) => {
    setTickets((prev) => [...prev, created].sort(compareTickets));
    notifyParentAndReload();
  };

  const handleTicketUpdated = (updated: TicketDetail) => {
    setTickets((prev) => {
      const exists = prev.some((t) => t.id === updated.id);
      const next = exists
        ? prev.map((t) => (t.id === updated.id ? updated : t))
        : [...prev, updated];
      return next.sort(compareTickets);
    });
    onTicketsMutated?.();
  };

  const handleTicketDeleted = (deletedId: string) => {
    setTickets((prev) => prev.filter((t) => t.id !== deletedId));
    notifyParentAndReload();
  };

  const handleColumnDragOver = (event: DragEvent<HTMLElement>, status: TicketStatus) => {
    if (!draggedTicketId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTargetStatus !== status) {
      setDropTargetStatus(status);
    }
  };

  const handleColumnDragLeave = (event: DragEvent<HTMLElement>, status: TicketStatus) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      if (dropTargetStatus === status) {
        setDropTargetStatus(null);
      }
    }
  };

  const handleColumnDrop = (event: DragEvent<HTMLElement>, status: TicketStatus) => {
    event.preventDefault();
    const ticketId = event.dataTransfer.getData('text/plain') || draggedTicketId;
    setDraggedTicketId(null);
    setDropTargetStatus(null);
    if (ticketId) {
      void handleMoveTicketStatus(ticketId, status);
    }
  };

  const baseFilteredTickets = filterTickets(tickets, {
    q: searchQuery,
    blockedOnly,
    priority: priorityFilter,
  });
  const tabCounts = countTicketsByStatus(baseFilteredTickets);
  const totalBlockedCount = tickets.filter((t) => t.blocked).length;

  const listFilteredTickets =
    mobileStatusTab === 'all'
      ? baseFilteredTickets
      : baseFilteredTickets.filter((t) => t.status === mobileStatusTab);

  const kanbanColumns = groupTicketsByStatus(baseFilteredTickets);
  const hasActiveFilters = Boolean(searchQuery.trim()) || blockedOnly || priorityFilter !== 'all';

  const selectedSummary = selectedTicketId
    ? tickets.find((t) => t.id === selectedTicketId)
    : undefined;
  const moveSheetTicket = moveSheetTicketId
    ? (tickets.find((t) => t.id === moveSheetTicketId) ?? null)
    : null;

  return (
    <div className="ticket-board-wrapper">
      <search aria-label="Filter project tickets" className="ticket-filter-bar">
        <div className="ticket-filter-inputs">
          <div className="ticket-search-box">
            <label className="visually-hidden" htmlFor={`${filterBarId}-q`}>
              Search tickets
            </label>
            <input
              autoCapitalize="none"
              autoCorrect="off"
              id={`${filterBarId}-q`}
              name="q"
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search key, title, labels…"
              spellCheck={false}
              type="search"
              value={searchQuery}
            />
          </div>

          <button
            aria-pressed={blockedOnly}
            className={blockedOnly ? 'filter-pill filter-pill-blocked-active' : 'filter-pill'}
            onClick={() => setBlockedOnly((prev) => !prev)}
            type="button"
          >
            Blocked only{totalBlockedCount > 0 ? ` (${totalBlockedCount})` : ''}
          </button>

          <div className="ticket-priority-filter">
            <label className="visually-hidden" htmlFor={`${filterBarId}-priority`}>
              Filter by priority
            </label>
            <select
              aria-label="Filter by priority"
              id={`${filterBarId}-priority`}
              name="priority"
              onChange={(e) => setPriorityFilter(e.target.value as TicketPriority | 'all')}
              value={priorityFilter}
            >
              <option value="all">All priorities</option>
              {TICKET_PRIORITY_ORDER.map((option) => (
                <option key={option} value={option}>
                  {ticketPriorityMeta(option).label}
                </option>
              ))}
            </select>
          </div>

          {hasActiveFilters ? (
            <button
              className="button button-muted button-sm"
              onClick={() => {
                setSearchQuery('');
                setBlockedOnly(false);
                setPriorityFilter('all');
              }}
              type="button"
            >
              Clear
            </button>
          ) : null}
        </div>

        <div className="ticket-filter-actions">
          <div aria-label="Ticket layout" className="segmented-control" role="group">
            <button
              aria-pressed={viewMode === 'board'}
              className={viewMode === 'board' ? 'segment-btn active' : 'segment-btn'}
              onClick={() => setViewMode('board')}
              type="button"
            >
              Kanban
            </button>
            <button
              aria-pressed={viewMode === 'list'}
              className={viewMode === 'list' ? 'segment-btn active' : 'segment-btn'}
              onClick={() => setViewMode('list')}
              type="button"
            >
              List
            </button>
          </div>

          <button
            className="button button-primary"
            onClick={() =>
              openCreateTicket(
                viewMode === 'list' && mobileStatusTab !== 'all' ? mobileStatusTab : 'backlog',
              )
            }
            type="button"
          >
            + New Ticket
          </button>
        </div>
      </search>

      {boardError ? (
        <div className="form-alert" role="alert">
          <strong>Ticket update failed</strong>
          <span>{boardError}</span>
        </div>
      ) : null}

      {loadState.status === 'loading' && tickets.length === 0 ? (
        <div className="state-panel">Loading tickets…</div>
      ) : null}

      {loadState.status === 'error' && tickets.length === 0 ? (
        <div className="state-panel state-error" role="alert">
          <strong>Tickets unavailable</strong>
          <span>{loadState.message}</span>
        </div>
      ) : null}

      {loadState.status === 'success' || tickets.length > 0 ? (
        viewMode === 'board' ? (
          <div aria-label="Project ticket Kanban board" className="ticket-kanban-grid">
            {kanbanColumns.map((column) => {
              const isDropTarget = dropTargetStatus === column.status;
              return (
                <section
                  aria-label={`${column.label} tickets`}
                  className={
                    isDropTarget ? 'kanban-column kanban-column-drop-active' : 'kanban-column'
                  }
                  key={column.status}
                  onDragLeave={(e) => handleColumnDragLeave(e, column.status)}
                  onDragOver={(e) => handleColumnDragOver(e, column.status)}
                  onDrop={(e) => handleColumnDrop(e, column.status)}
                >
                  <header className="kanban-column-header">
                    <div className="kanban-column-title-group">
                      <h3>{column.label}</h3>
                      <span className="column-count-pill">{column.tickets.length}</span>
                    </div>
                    <button
                      aria-label={`Add ticket to ${column.label}`}
                      className="icon-add-btn"
                      onClick={() => openCreateTicket(column.status)}
                      title={`New ${column.label} ticket`}
                      type="button"
                    >
                      +
                    </button>
                  </header>

                  <div className="kanban-column-cards">
                    {column.tickets.length === 0 ? (
                      <div className="kanban-empty-slot">No tickets</div>
                    ) : (
                      column.tickets.map((ticket) => (
                        <TicketCard
                          draggableCard
                          isDragging={draggedTicketId === ticket.id}
                          key={ticket.id}
                          onDragEnd={() => {
                            setDraggedTicketId(null);
                            setDropTargetStatus(null);
                          }}
                          onDragStart={(id) => setDraggedTicketId(id)}
                          onOpenDetail={(id) => setSelectedTicketId(id)}
                          onOpenMove={(id) => setMoveSheetTicketId(id)}
                          showStatusPill={false}
                          ticket={ticket}
                        />
                      ))
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        ) : (
          <div className="ticket-mobile-list-shell">
            <MobileStatusTabs
              activeTab={mobileStatusTab}
              counts={tabCounts}
              onSelectTab={setMobileStatusTab}
            />

            <div className="ticket-list-stack" role="region" aria-label="Filtered tickets">
              {listFilteredTickets.length === 0 ? (
                <div className="state-panel">
                  <strong>No matching tickets</strong>
                  <span>
                    {tickets.length === 0
                      ? 'Create your first ticket to start tracking execution.'
                      : 'Adjust status tab or search filters to see more tickets.'}
                  </span>
                </div>
              ) : (
                listFilteredTickets.map((ticket) => (
                  <TicketCard
                    draggableCard={false}
                    isDragging={false}
                    key={ticket.id}
                    onOpenDetail={(id) => setSelectedTicketId(id)}
                    onOpenMove={(id) => setMoveSheetTicketId(id)}
                    showStatusPill={mobileStatusTab === 'all'}
                    ticket={ticket}
                  />
                ))
              )}
            </div>
          </div>
        )
      ) : null}

      <TicketFormModal
        defaultParentTicketId={createParentTicketId}
        defaultStatus={createDefaultStatus}
        onClose={() => {
          setCreateModalOpen(false);
          setCreateParentTicketId(null);
        }}
        onCreated={handleTicketCreated}
        open={createModalOpen}
        projectId={projectId}
        projectTickets={tickets}
      />

      <TicketDetailDrawer
        currentAuthorLabel={currentAuthorLabel}
        initialSummary={selectedSummary}
        onClose={() => setSelectedTicketId(null)}
        onOpenCreateSubTicket={(parentId) => {
          setSelectedTicketId(null);
          openCreateTicket('backlog', parentId);
        }}
        onSelectTicket={(id) => setSelectedTicketId(id)}
        onTicketDeleted={handleTicketDeleted}
        onTicketUpdated={handleTicketUpdated}
        open={Boolean(selectedTicketId)}
        projectTickets={tickets}
        ticketId={selectedTicketId}
      />

      <TicketMoveSheet
        onClose={() => setMoveSheetTicketId(null)}
        onSelectStatus={(nextStatus) => {
          if (moveSheetTicket) {
            void handleMoveTicketStatus(moveSheetTicket.id, nextStatus);
          }
          setMoveSheetTicketId(null);
        }}
        onToggleBlocked={(nextBlocked, reason) => {
          if (moveSheetTicket) {
            void handleToggleTicketBlocked(moveSheetTicket.id, nextBlocked, reason);
          }
          setMoveSheetTicketId(null);
        }}
        ticket={moveSheetTicket}
      />
    </div>
  );
}

function MobileStatusTabs({
  activeTab,
  counts,
  onSelectTab,
}: {
  readonly activeTab: TicketStatus | 'all';
  readonly counts: ReturnType<typeof countTicketsByStatus>;
  readonly onSelectTab: (tab: TicketStatus | 'all') => void;
}) {
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const tabs: Array<{ id: TicketStatus | 'all'; label: string; count: number }> = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'backlog', label: 'Backlog', count: counts.backlog },
    { id: 'ready', label: 'Ready', count: counts.ready },
    { id: 'in_progress', label: 'In Progress', count: counts.in_progress },
    { id: 'review', label: 'Review', count: counts.review },
    { id: 'done', label: 'Done', count: counts.done },
  ];

  const handleSelect = (id: TicketStatus | 'all') => {
    onSelectTab(id);
    const el = tabRefs.current.get(id);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  return (
    <div aria-label="Ticket status filter" className="mobile-status-tabs" role="tablist">
      {tabs.map((tab) => {
        const selected = activeTab === tab.id;
        return (
          <button
            aria-selected={selected}
            className={selected ? 'mobile-status-tab active' : 'mobile-status-tab'}
            key={tab.id}
            onClick={() => handleSelect(tab.id)}
            ref={(el) => {
              if (el) {
                tabRefs.current.set(tab.id, el);
              } else {
                tabRefs.current.delete(tab.id);
              }
            }}
            role="tab"
            type="button"
          >
            <span>{tab.label}</span>
            <span className="tab-count">{tab.count}</span>
          </button>
        );
      })}
    </div>
  );
}

interface TicketCardProps {
  readonly ticket: TicketSummary;
  readonly draggableCard: boolean;
  readonly isDragging: boolean;
  readonly showStatusPill: boolean;
  readonly onOpenDetail: (ticketId: string) => void;
  readonly onOpenMove: (ticketId: string) => void;
  readonly onDragStart?: (ticketId: string) => void;
  readonly onDragEnd?: () => void;
}

function TicketCard({
  ticket,
  draggableCard,
  isDragging,
  showStatusPill,
  onOpenDetail,
  onOpenMove,
  onDragStart,
  onDragEnd,
}: TicketCardProps) {
  const priorityMeta = ticketPriorityMeta(ticket.priority);
  const statusMeta = ticketStatusMeta(ticket.status);
  const hasSafeExternalUrl = isSafeHttpUrl(ticket.externalUrl);

  return (
    <article
      className={[
        'ticket-card',
        ticket.blocked ? 'ticket-card-blocked' : '',
        isDragging ? 'card-dragging' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      draggable={draggableCard}
      onDragEnd={onDragEnd}
      onDragStart={(event) => {
        event.dataTransfer.setData('text/plain', ticket.id);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart?.(ticket.id);
      }}
    >
      <div className="ticket-card-top">
        <div className="ticket-card-key-group">
          <span className="ticket-key-badge">{ticket.ticketKey}</span>
          <span className={priorityMeta.className} title={`Priority: ${priorityMeta.label}`}>
            <span aria-hidden="true" className={priorityMeta.dotClassName} />
            <span>{priorityMeta.shortLabel}</span>
          </span>
          {showStatusPill ? <span className={statusMeta.className}>{statusMeta.label}</span> : null}
        </div>

        <div className="ticket-card-actions">
          {hasSafeExternalUrl && ticket.externalUrl ? (
            <a
              aria-label={`Open ${ticket.externalKey ?? ticket.ticketKey} in external tracker`}
              className="ticket-external-icon"
              href={ticket.externalUrl}
              onClick={(e) => e.stopPropagation()}
              rel="noreferrer noopener"
              target="_blank"
              title={ticket.externalKey ? `External: ${ticket.externalKey}` : 'Open external link'}
            >
              {ticket.externalKey ?? '↗'}
              {ticket.externalKey ? ' ↗' : ''}
            </a>
          ) : null}

          <button
            aria-label={`Move or toggle blocked for ${ticket.ticketKey}`}
            className="ticket-move-btn"
            onClick={() => onOpenMove(ticket.id)}
            type="button"
          >
            Move
          </button>
        </div>
      </div>

      <button
        className="ticket-card-title-btn"
        onClick={() => onOpenDetail(ticket.id)}
        type="button"
      >
        {ticket.title}
      </button>

      {ticket.blocked ? (
        <div className="ticket-blocked-callout">
          <span className="blocked-pill">Blocked</span>
          {ticket.blockedReason ? (
            <span className="blocked-reason-preview">{ticket.blockedReason}</span>
          ) : null}
        </div>
      ) : null}

      {ticket.labels.length > 0 ? (
        <div className="ticket-labels-row">
          {ticket.labels.map((label) => (
            <span className="ticket-label-chip" key={label}>
              {label}
            </span>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function TicketMoveSheet({
  ticket,
  onClose,
  onSelectStatus,
  onToggleBlocked,
}: {
  readonly ticket: TicketSummary | null;
  readonly onClose: () => void;
  readonly onSelectStatus: (status: TicketStatus) => void;
  readonly onToggleBlocked: (blocked: boolean, reason: string) => void;
}) {
  const sheetId = useId();
  const titleId = `${sheetId}-title`;
  const [reasonDraft, setReasonDraft] = useState('');

  useEffect(() => {
    setReasonDraft(ticket?.blockedReason ?? '');
  }, [ticket]);

  return (
    <ModalDialog
      className="hub-dialog hub-bottom-sheet"
      lightDismiss
      onClose={onClose}
      open={Boolean(ticket)}
      titleId={titleId}
    >
      {ticket ? (
        <div className="move-sheet-shell">
          <header className="modal-header">
            <div>
              <p className="eyebrow">{ticket.ticketKey}</p>
              <h1 className="modal-title move-sheet-title" id={titleId}>
                Move Ticket
              </h1>
              <p className="muted move-sheet-subtitle">{ticket.title}</p>
            </div>
            <button
              aria-label="Close move sheet"
              className="button button-muted modal-close-btn"
              onClick={onClose}
              type="button"
            >
              Close
            </button>
          </header>

          <div className="move-sheet-statuses" role="group" aria-label="Select ticket status">
            {TICKET_STATUS_ORDER.map((statusOption) => {
              const meta = ticketStatusMeta(statusOption);
              const isCurrent = ticket.status === statusOption;
              return (
                <button
                  aria-pressed={isCurrent}
                  className={isCurrent ? 'move-status-option current' : 'move-status-option'}
                  key={statusOption}
                  onClick={() => onSelectStatus(statusOption)}
                  type="button"
                >
                  <span>{meta.label}</span>
                  {isCurrent ? <span className="move-current-tag">Current</span> : <span>→</span>}
                </button>
              );
            })}
          </div>

          <div className="move-sheet-blocked-box">
            <div className="form-field">
              <label htmlFor={`${sheetId}-reason`}>Blocked reason (optional)</label>
              <input
                id={`${sheetId}-reason`}
                maxLength={2000}
                name="blockedReason"
                onChange={(e) => setReasonDraft(e.target.value)}
                placeholder="Waiting on review, credentials, or dependency…"
                type="text"
                value={reasonDraft}
              />
            </div>

            <div className="move-sheet-blocked-actions">
              {ticket.blocked ? (
                <>
                  <button
                    className="button button-muted"
                    onClick={() => onToggleBlocked(false, '')}
                    type="button"
                  >
                    Unblock ticket
                  </button>
                  <button
                    className="button button-danger"
                    onClick={() => onToggleBlocked(true, reasonDraft)}
                    type="button"
                  >
                    Update blocked reason
                  </button>
                </>
              ) : (
                <button
                  className="button button-danger"
                  onClick={() => onToggleBlocked(true, reasonDraft)}
                  type="button"
                >
                  Mark ticket blocked
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </ModalDialog>
  );
}
