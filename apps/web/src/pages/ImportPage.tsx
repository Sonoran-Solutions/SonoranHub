import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import type {
  ImportCommitResponse,
  ImportPreviewResponse,
  LinearProjectOption,
  LinearStatusMappingEntry,
  ProjectSummary,
} from '@sonoran-hub/contracts';

import {
  commitLinearImport,
  fetchLinearImportStatus,
  fetchLinearProjects,
  fetchProjects,
  previewLinearApiImport,
  previewLinearCsvImport,
} from '../api/client.js';
import type { OnNavigate } from '../components/AppShell.js';
import {
  IMPORT_TARGET_STATUS_OPTIONS,
  buildCommitRequest,
  buildPreviewMetricTiles,
  buildPreviewRequest,
  formatByteSize,
  formatLinearProjectState,
  formatPreviewRows,
  hasStatusMappingChanges,
  measureUtf8Bytes,
  statusMappingsToOverrideRecord,
  updateStatusMappingDraft,
  validateCsvFileSize,
  type ImportSourceMode,
  type ImportTargetDraft,
  type ImportTargetMode,
  type ImportWizardStep,
  type MappedTicketStatus,
  type StatusMappingOverrideRecord,
} from '../importViewModel.js';

export interface ImportPageProps {
  readonly onNavigate: OnNavigate;
}

type ServerKeyState =
  | { readonly status: 'loading'; readonly hasServerApiKey: boolean }
  | { readonly status: 'ready'; readonly hasServerApiKey: boolean }
  | { readonly status: 'error'; readonly hasServerApiKey: boolean; readonly message: string };

const WIZARD_STEPS: readonly { readonly step: ImportWizardStep; readonly label: string }[] = [
  { step: 1, label: 'Source & Target' },
  { step: 2, label: 'Preview & Mapping' },
  { step: 3, label: 'Import Result' },
];

export function ImportPage({ onNavigate }: ImportPageProps) {
  const baseId = useId();
  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [step, setStep] = useState<ImportWizardStep>(1);

  // Ephemeral personal API key: strictly in React component state, never written to browser storage.
  const [personalApiKey, setPersonalApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);

  const [serverKeyState, setServerKeyState] = useState<ServerKeyState>({
    status: 'loading',
    hasServerApiKey: false,
  });

  const [sourceMode, setSourceMode] = useState<ImportSourceMode>('linear_api');
  const [linearProjects, setLinearProjects] = useState<LinearProjectOption[]>([]);
  const [projectsLoadedOnce, setProjectsLoadedOnce] = useState(false);
  const [loadingLinearProjects, setLoadingLinearProjects] = useState(false);
  const [selectedLinearProjectId, setSelectedLinearProjectId] = useState('');

  const [csvText, setCsvText] = useState('');
  const [csvFileName, setCsvFileName] = useState<string | null>(null);

  const [hubProjects, setHubProjects] = useState<ProjectSummary[]>([]);
  const [loadingHubProjects, setLoadingHubProjects] = useState(true);

  const [targetMode, setTargetMode] = useState<ImportTargetMode>('create');
  const [existingProjectId, setExistingProjectId] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectKeyPrefix, setNewProjectKeyPrefix] = useState('');

  const [preview, setPreview] = useState<ImportPreviewResponse | null>(null);
  const [draftMappings, setDraftMappings] = useState<LinearStatusMappingEntry[]>([]);
  const [explicitBlockedStates, setExplicitBlockedStates] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [idempotencyNotice, setIdempotencyNotice] = useState(false);

  const [commitResult, setCommitResult] = useState<ImportCommitResponse | null>(null);
  const [committedProjectLabel, setCommittedProjectLabel] = useState<string>('');

  const [busyAction, setBusyAction] = useState<'preview' | 'repreview' | 'commit' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Clear ephemeral API key on unmount.
  useEffect(() => {
    return () => {
      setPersonalApiKey('');
    };
  }, []);

  const loadInitialData = useCallback(async (signal?: AbortSignal) => {
    setServerKeyState((prev) => ({ status: 'loading', hasServerApiKey: prev.hasServerApiKey }));
    setLoadingHubProjects(true);

    const [statusOutcome, projectsOutcome] = await Promise.allSettled([
      fetchLinearImportStatus(signal),
      fetchProjects({ includeArchived: false, signal }),
    ]);

    if (signal?.aborted) return;

    if (statusOutcome.status === 'fulfilled') {
      setServerKeyState({
        status: 'ready',
        hasServerApiKey: statusOutcome.value.hasServerApiKey,
      });
    } else {
      const err = statusOutcome.reason;
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setServerKeyState({
          status: 'error',
          hasServerApiKey: false,
          message:
            err instanceof Error ? err.message : 'Could not verify Linear API key status on Hub.',
        });
      }
    }

    if (projectsOutcome.status === 'fulfilled') {
      const list = projectsOutcome.value.projects;
      setHubProjects(list);
      setExistingProjectId((current) => {
        if (current && list.some((p) => p.id === current)) {
          return current;
        }
        return list[0]?.id ?? '';
      });
    }
    setLoadingHubProjects(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadInitialData(controller.signal);
    return () => controller.abort();
  }, [loadInitialData]);

  const focusStepHeading = useCallback(() => {
    requestAnimationFrame(() => {
      stepHeadingRef.current?.focus();
    });
  }, []);

  const showError = useCallback((message: string) => {
    setErrorMessage(message);
    queueMicrotask(() => {
      errorAlertRef.current?.focus();
    });
  }, []);

  const targetDraft: ImportTargetDraft = {
    mode: targetMode,
    existingProjectId,
    newProjectName,
    newProjectKeyPrefix,
  };

  const resetMappingDrafts = useCallback(() => {
    setPreview(null);
    setDraftMappings([]);
    setExplicitBlockedStates(new Set());
    setIdempotencyNotice(false);
  }, []);

  const handleLoadLinearProjects = async () => {
    if (loadingLinearProjects || busyAction !== null) return;

    const trimmedKey = personalApiKey.trim();
    if (!serverKeyState.hasServerApiKey && !trimmedKey) {
      showError(
        'Enter a one-time personal Linear API key first (no server LINEAR_API_KEY is configured).',
      );
      return;
    }

    setLoadingLinearProjects(true);
    setErrorMessage(null);

    try {
      const response = await fetchLinearProjects({ apiKey: trimmedKey || undefined });
      setServerKeyState({ status: 'ready', hasServerApiKey: response.hasServerApiKey });
      setLinearProjects(response.projects);
      setProjectsLoadedOnce(true);
      setSelectedLinearProjectId((current) => {
        if (current && response.projects.some((p) => p.externalId === current)) {
          return current;
        }
        return response.projects[0]?.externalId ?? '';
      });
    } catch (error) {
      showError(error instanceof Error ? error.message : 'Unable to load Linear projects.');
    } finally {
      setLoadingLinearProjects(false);
    }
  };

  const handleCsvFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const sizeCheck = validateCsvFileSize(file.size);
    if (!sizeCheck.valid) {
      event.target.value = '';
      setCsvFileName(null);
      showError(sizeCheck.message);
      return;
    }

    try {
      const text = await file.text();
      const byteCheck = validateCsvFileSize(measureUtf8Bytes(text));
      if (!byteCheck.valid) {
        event.target.value = '';
        setCsvFileName(null);
        showError(byteCheck.message);
        return;
      }
      setCsvFileName(file.name);
      setCsvText(text);
      resetMappingDrafts();
      setErrorMessage(null);
    } catch {
      showError('Selected CSV file could not be read.');
    }
  };

  const handleClearCsv = () => {
    setCsvText('');
    setCsvFileName(null);
    resetMappingDrafts();
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (errorMessage) setErrorMessage(null);
  };

  const runPreview = async (options: {
    readonly kind: 'preview' | 'repreview';
    readonly statusMapping?: StatusMappingOverrideRecord;
    readonly targetOverride?: ImportTargetDraft;
    readonly markIdempotency?: boolean;
  }) => {
    if (busyAction !== null) return;

    const built = buildPreviewRequest({
      sourceMode,
      hasServerApiKey: serverKeyState.hasServerApiKey,
      personalApiKey,
      linearProjectId: selectedLinearProjectId,
      csvText,
      target: options.targetOverride ?? targetDraft,
      statusMapping: options.statusMapping,
    });

    if (!built.ok) {
      showError(built.message);
      return;
    }

    setBusyAction(options.kind);
    setErrorMessage(null);

    try {
      const nextPreview =
        built.value.sourceMode === 'linear_api'
          ? await previewLinearApiImport(built.value.request)
          : await previewLinearCsvImport(built.value.request);

      setPreview(nextPreview);
      setDraftMappings(nextPreview.statusMappings.map((entry) => ({ ...entry })));
      if (!options.statusMapping) {
        setExplicitBlockedStates(new Set());
      }
      setIdempotencyNotice(Boolean(options.markIdempotency));
      setStep(2);
      focusStepHeading();
    } catch (error) {
      showError(error instanceof Error ? error.message : 'Unable to generate import preview.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStep1Submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const activeOverrides =
      preview && draftMappings.length > 0
        ? statusMappingsToOverrideRecord(draftMappings, {
            baseline: preview.statusMappings,
            explicitBlockedStates,
          })
        : undefined;
    void runPreview({ kind: 'preview', statusMapping: activeOverrides });
  };

  const handleRepreviewMappings = () => {
    if (!preview) return;
    const overrides = statusMappingsToOverrideRecord(draftMappings, {
      baseline: preview.statusMappings,
      explicitBlockedStates,
    });
    void runPreview({ kind: 'repreview', statusMapping: overrides });
  };

  const handleCommitSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!preview || busyAction !== null) return;

    const overrides =
      draftMappings.length > 0
        ? statusMappingsToOverrideRecord(draftMappings, {
            baseline: preview.statusMappings,
            explicitBlockedStates,
          })
        : undefined;

    const built = buildCommitRequest({
      sourceMode,
      hasServerApiKey: serverKeyState.hasServerApiKey,
      personalApiKey,
      linearProjectId: selectedLinearProjectId,
      csvText,
      target: targetDraft,
      statusMapping: overrides,
    });

    if (!built.ok) {
      showError(built.message);
      return;
    }

    setBusyAction('commit');
    setErrorMessage(null);

    try {
      const committed = await commitLinearImport(built.request);
      setCommitResult(committed);
      setCommittedProjectLabel(preview.targetProject.name);
      setIdempotencyNotice(false);
      setStep(3);
      focusStepHeading();

      // Refresh Hub projects list in the background so "Merge into existing" includes newly created projects.
      void fetchProjects({ includeArchived: false })
        .then((res) => {
          setHubProjects(res.projects);
          setExistingProjectId((prev) => prev || res.projects[0]?.id || '');
        })
        .catch(() => undefined);
    } catch (error) {
      showError(error instanceof Error ? error.message : 'Linear import commit failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunIdempotencyCheck = () => {
    if (!commitResult || busyAction !== null) return;

    const overrides =
      preview && draftMappings.length > 0
        ? statusMappingsToOverrideRecord(draftMappings, {
            baseline: preview.statusMappings,
            explicitBlockedStates,
          })
        : undefined;

    const idempotentTarget: ImportTargetDraft = {
      mode: 'existing',
      existingProjectId: commitResult.projectId,
      newProjectName: '',
      newProjectKeyPrefix: '',
    };
    setTargetMode('existing');
    setExistingProjectId(commitResult.projectId);

    void runPreview({
      kind: 'preview',
      statusMapping: overrides,
      targetOverride: idempotentTarget,
      markIdempotency: true,
    });
  };

  const handleImportAnother = () => {
    setCommitResult(null);
    setCommittedProjectLabel('');
    resetMappingDrafts();
    setCsvText('');
    setCsvFileName(null);
    setNewProjectName('');
    setNewProjectKeyPrefix('');
    setErrorMessage(null);
    setStep(1);
    focusStepHeading();
  };

  const selectedLinearProject = linearProjects.find(
    (project) => project.externalId === selectedLinearProjectId,
  );
  const csvByteLength = measureUtf8Bytes(csvText);
  const mappingChanged = preview
    ? hasStatusMappingChanges(preview.statusMappings, draftMappings)
    : false;
  const formattedRows = preview ? formatPreviewRows(preview.items) : [];
  const metricTiles = preview ? buildPreviewMetricTiles(preview.counts) : [];

  const step1FormTitleId = `${baseId}-step1-heading`;
  const step2FormTitleId = `${baseId}-step2-heading`;
  const step3TitleId = `${baseId}-step3-heading`;
  const mappingTableCaptionId = `${baseId}-mapping-caption`;
  const itemsTableCaptionId = `${baseId}-items-caption`;

  return (
    <main className="content import-wizard-page">
      <section className="page-heading import-page-heading">
        <div>
          <p className="eyebrow">Migration &amp; Onboarding</p>
          <h2>Linear Import Wizard</h2>
          <p>
            One-way, idempotent import from Linear into Sonoran Hub. Linear issues, states, and
            comments are read-only and never modified upstream.
          </p>
        </div>
        <div className="portfolio-header-actions">
          <a className="button button-muted" href="/projects" onClick={onNavigate}>
            ← Back to Projects
          </a>
        </div>
      </section>

      <nav aria-label="Import wizard progress" className="import-stepper-nav">
        <ol className="import-stepper" role="list">
          {WIZARD_STEPS.map((item) => {
            const isCurrent = step === item.step;
            const isDone = step > item.step;
            const itemClass = [
              'import-step-pill',
              isCurrent ? 'import-step-active' : '',
              isDone ? 'import-step-done' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <li
                aria-current={isCurrent ? 'step' : undefined}
                className={itemClass}
                key={item.step}
              >
                <span aria-hidden="true" className="import-step-num">
                  {isDone ? '✓' : item.step}
                </span>
                <span className="import-step-text">
                  <small>Step {item.step}</small>
                  <strong>{item.label}</strong>
                </span>
              </li>
            );
          })}
        </ol>
      </nav>

      {errorMessage ? (
        <div
          className="form-alert"
          id={`${baseId}-error`}
          ref={errorAlertRef}
          role="alert"
          tabIndex={-1}
        >
          <strong>Import action needs attention</strong>
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {step === 1 ? (
        <section className="import-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Step 1 of 3</p>
              <h3 id={step1FormTitleId} ref={stepHeadingRef} tabIndex={-1}>
                Choose Source &amp; Target
              </h3>
            </div>
          </div>

          <form
            action="/api/imports/linear/preview"
            aria-labelledby={step1FormTitleId}
            className="form-stack import-form-stack"
            method="post"
            noValidate
            onSubmit={handleStep1Submit}
          >
            <fieldset className="import-fieldset">
              <legend>Import Source</legend>
              <div className="import-choice-grid">
                <label
                  className={
                    sourceMode === 'linear_api'
                      ? 'import-choice-card import-choice-selected'
                      : 'import-choice-card'
                  }
                  htmlFor={`${baseId}-src-api`}
                >
                  <div className="import-choice-header">
                    <input
                      checked={sourceMode === 'linear_api'}
                      id={`${baseId}-src-api`}
                      name="sourceMode"
                      onChange={() => {
                        setSourceMode('linear_api');
                        resetMappingDrafts();
                        if (errorMessage) setErrorMessage(null);
                      }}
                      type="radio"
                      value="linear_api"
                    />
                    <strong>Linear API (Recommended)</strong>
                    <span className="state-badge badge-available">Full fidelity</span>
                  </div>
                  <p className="form-hint">
                    Imports issues, parent/sub-issue hierarchy, comments, blocking relations, and
                    attachment Markdown links via GraphQL.
                  </p>
                </label>

                <label
                  className={
                    sourceMode === 'linear_csv'
                      ? 'import-choice-card import-choice-selected'
                      : 'import-choice-card'
                  }
                  htmlFor={`${baseId}-src-csv`}
                >
                  <div className="import-choice-header">
                    <input
                      checked={sourceMode === 'linear_csv'}
                      id={`${baseId}-src-csv`}
                      name="sourceMode"
                      onChange={() => {
                        setSourceMode('linear_csv');
                        resetMappingDrafts();
                        if (errorMessage) setErrorMessage(null);
                      }}
                      type="radio"
                      value="linear_csv"
                    />
                    <strong>Linear CSV Upload (Fallback)</strong>
                    <span className="readonly-pill">Offline CSV</span>
                  </div>
                  <p className="form-hint">
                    Upload or paste a Linear CSV export when API credentials are unavailable.
                  </p>
                </label>
              </div>
            </fieldset>

            {sourceMode === 'linear_api' ? (
              <div className="import-source-panel">
                <div className="import-key-status-bar">
                  <div className="import-key-status-badges">
                    {serverKeyState.status === 'loading' ? (
                      <span className="readonly-pill">Checking server LINEAR_API_KEY…</span>
                    ) : serverKeyState.hasServerApiKey ? (
                      <span className="state-badge badge-available">
                        Server LINEAR_API_KEY configured
                      </span>
                    ) : (
                      <span className="state-badge badge-warning">
                        No server LINEAR_API_KEY configured
                      </span>
                    )}
                    <span className="muted">
                      {serverKeyState.hasServerApiKey
                        ? 'You can load projects directly using the server key or override with a one-time key.'
                        : 'Supply a one-time personal Linear API key below to list and import projects.'}
                    </span>
                  </div>
                </div>

                <div className="form-field">
                  <div className="form-label-row">
                    <label htmlFor={`${baseId}-api-key`}>
                      Personal Linear API key{' '}
                      {serverKeyState.hasServerApiKey ? '(optional override)' : '(required)'}
                    </label>
                    <div className="import-inline-btns">
                      {personalApiKey ? (
                        <button
                          className="password-toggle"
                          onClick={() => setPersonalApiKey('')}
                          type="button"
                        >
                          Clear
                        </button>
                      ) : null}
                      <button
                        aria-describedby={`${baseId}-api-key-toggle-note`}
                        aria-label={
                          showApiKey
                            ? 'Hide personal Linear API key'
                            : 'Show personal Linear API key'
                        }
                        aria-pressed={showApiKey}
                        className="password-toggle"
                        onClick={() => setShowApiKey((prev) => !prev)}
                        type="button"
                      >
                        {showApiKey ? 'Hide' : 'Show'}
                      </button>
                      <span className="visually-hidden" id={`${baseId}-api-key-toggle-note`}>
                        Displays your one-time Linear API key as plain text while pressed.
                      </span>
                    </div>
                  </div>
                  <span className="form-hint" id={`${baseId}-api-key-hint`}>
                    Held strictly in memory for this page view and cleared when you leave — never
                    saved to localStorage, sessionStorage, or the Hub database.
                  </span>
                  <input
                    aria-describedby={`${baseId}-api-key-hint`}
                    autoCapitalize="none"
                    autoComplete="off"
                    autoCorrect="off"
                    enterKeyHint="done"
                    id={`${baseId}-api-key`}
                    maxLength={2048}
                    name="apiKey"
                    onChange={(event) => {
                      setPersonalApiKey(event.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder="lin_api_…"
                    spellCheck={false}
                    type={showApiKey ? 'text' : 'password'}
                    value={personalApiKey}
                  />
                </div>

                <div className="import-load-projects-row">
                  <button
                    className="button"
                    disabled={loadingLinearProjects || busyAction !== null}
                    onClick={() => void handleLoadLinearProjects()}
                    type="button"
                  >
                    {loadingLinearProjects ? 'Loading Linear projects…' : 'Load Linear Projects'}
                  </button>
                  {projectsLoadedOnce ? (
                    <span className="muted" role="status">
                      {linearProjects.length} {linearProjects.length === 1 ? 'project' : 'projects'}{' '}
                      found
                    </span>
                  ) : null}
                </div>

                {projectsLoadedOnce && linearProjects.length === 0 ? (
                  <div className="state-panel state-panel-compact">
                    <strong>No Linear projects returned</strong>
                    <span>
                      Verify that your API key has access to at least one Linear project, or switch
                      to CSV Upload.
                    </span>
                  </div>
                ) : null}

                {linearProjects.length > 0 ? (
                  <fieldset className="import-fieldset">
                    <legend>Select Linear Project ({linearProjects.length})</legend>

                    {linearProjects.length > 5 ? (
                      <div className="form-field">
                        <label htmlFor={`${baseId}-linear-project-select`}>
                          Quick jump to Linear project
                        </label>
                        <select
                          id={`${baseId}-linear-project-select`}
                          name="linearProjectSelect"
                          onChange={(event) => {
                            setSelectedLinearProjectId(event.target.value);
                            resetMappingDrafts();
                            if (errorMessage) setErrorMessage(null);
                          }}
                          value={selectedLinearProjectId}
                        >
                          {linearProjects.map((proj) => (
                            <option key={proj.externalId} value={proj.externalId}>
                              {proj.name} ({proj.slugId}
                              {proj.state ? ` · ${proj.state}` : ''})
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}

                    <div className="linear-project-grid">
                      {linearProjects.map((proj) => {
                        const isSelected = proj.externalId === selectedLinearProjectId;
                        const stateMeta = formatLinearProjectState(proj.state);
                        const radioId = `${baseId}-linproj-${proj.externalId}`;
                        return (
                          <label
                            className={
                              isSelected
                                ? 'linear-project-card linear-project-card-selected'
                                : 'linear-project-card'
                            }
                            htmlFor={radioId}
                            key={proj.externalId}
                          >
                            <div className="linear-project-card-top">
                              <div className="linear-project-title-row">
                                <input
                                  checked={isSelected}
                                  id={radioId}
                                  name="linearProjectId"
                                  onChange={() => {
                                    setSelectedLinearProjectId(proj.externalId);
                                    resetMappingDrafts();
                                    if (errorMessage) setErrorMessage(null);
                                  }}
                                  type="radio"
                                  value={proj.externalId}
                                />
                                <strong>{proj.name}</strong>
                              </div>
                              <span className={stateMeta.className}>{stateMeta.label}</span>
                            </div>
                            <div className="linear-project-meta">
                              <span className="key-prefix-pill">{proj.slugId}</span>
                              {proj.issueCount !== null ? (
                                <span className="muted">{proj.issueCount} issues</span>
                              ) : null}
                            </div>
                            {proj.description ? (
                              <p className="linear-project-desc">{proj.description}</p>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                ) : null}
              </div>
            ) : (
              <div className="import-source-panel">
                <div className="readonly-ops-notice import-csv-scope-note">
                  <strong>CSV fallback scope vs. Linear API</strong>
                  <span>
                    CSV upload covers core ticket fields (ID, title, description, status, priority,
                    labels) and parent issues. Linear API mode also brings comments, blocking links,
                    and attachments.
                  </span>
                </div>

                <div className="form-field">
                  <div className="form-label-row">
                    <label htmlFor={`${baseId}-csv-file`}>Upload Linear CSV file (max 5 MiB)</label>
                    {csvFileName || csvText ? (
                      <button
                        className="button button-muted button-sm"
                        onClick={handleClearCsv}
                        type="button"
                      >
                        Clear CSV
                      </button>
                    ) : null}
                  </div>
                  <input
                    accept=".csv,text/csv"
                    className="import-file-input"
                    id={`${baseId}-csv-file`}
                    name="csvFile"
                    onChange={(event) => void handleCsvFileChange(event)}
                    ref={fileInputRef}
                    type="file"
                  />
                  {csvFileName ? (
                    <span className="form-hint" role="status">
                      Loaded <strong>{csvFileName}</strong> ({formatByteSize(csvByteLength)})
                    </span>
                  ) : null}
                </div>

                <div className="form-field">
                  <div className="form-label-row">
                    <label htmlFor={`${baseId}-csv-text`}>Or paste CSV export rows</label>
                    <span className="muted">{formatByteSize(csvByteLength)} / 5.00 MiB max</span>
                  </div>
                  <span className="form-hint" id={`${baseId}-csv-hint`}>
                    Must include <code>ID</code>, <code>Title</code>, and <code>Status</code> header
                    columns.
                  </span>
                  <textarea
                    aria-describedby={`${baseId}-csv-hint`}
                    className="import-csv-textarea"
                    id={`${baseId}-csv-text`}
                    name="csvText"
                    onChange={(event) => {
                      setCsvText(event.target.value);
                      resetMappingDrafts();
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder={
                      'ID,Title,Status,Priority,Labels\nDYL-1,Ship import wizard,In Progress,High,m3'
                    }
                    rows={7}
                    spellCheck={false}
                    value={csvText}
                  />
                </div>
              </div>
            )}

            <fieldset className="import-fieldset">
              <legend>Target Hub Project</legend>
              <div className="import-choice-grid">
                <label
                  className={
                    targetMode === 'create'
                      ? 'import-choice-card import-choice-selected'
                      : 'import-choice-card'
                  }
                  htmlFor={`${baseId}-target-create`}
                >
                  <div className="import-choice-header">
                    <input
                      checked={targetMode === 'create'}
                      id={`${baseId}-target-create`}
                      name="targetMode"
                      onChange={() => {
                        setTargetMode('create');
                        if (errorMessage) setErrorMessage(null);
                      }}
                      type="radio"
                      value="create"
                    />
                    <strong>Create new Hub project</strong>
                  </div>
                  <p className="form-hint">
                    Creates an active Hub project linked to this Linear project ID (reuses it
                    automatically if already imported).
                  </p>
                </label>

                <label
                  className={
                    targetMode === 'existing'
                      ? 'import-choice-card import-choice-selected'
                      : 'import-choice-card'
                  }
                  htmlFor={`${baseId}-target-existing`}
                >
                  <div className="import-choice-header">
                    <input
                      checked={targetMode === 'existing'}
                      id={`${baseId}-target-existing`}
                      name="targetMode"
                      onChange={() => {
                        setTargetMode('existing');
                        if (errorMessage) setErrorMessage(null);
                      }}
                      type="radio"
                      value="existing"
                    />
                    <strong>Merge into existing Hub project</strong>
                  </div>
                  <p className="form-hint">
                    Imports non-duplicate issues into an existing portfolio project board.
                  </p>
                </label>
              </div>

              {targetMode === 'create' ? (
                <div className="form-row-split import-target-subfields">
                  <div className="form-field">
                    <label htmlFor={`${baseId}-target-name`}>Custom Hub project name</label>
                    <span className="form-hint" id={`${baseId}-target-name-hint`}>
                      Optional — defaults to{' '}
                      {selectedLinearProject
                        ? `"${selectedLinearProject.name}"`
                        : 'the source Linear project name'}
                      .
                    </span>
                    <input
                      aria-describedby={`${baseId}-target-name-hint`}
                      id={`${baseId}-target-name`}
                      maxLength={100}
                      name="targetProjectName"
                      onChange={(event) => {
                        setNewProjectName(event.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder={selectedLinearProject?.name ?? 'Desert Yard'}
                      type="text"
                      value={newProjectName}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor={`${baseId}-target-prefix`}>Custom ticket key prefix</label>
                    <span className="form-hint" id={`${baseId}-target-prefix-hint`}>
                      Optional 2–10 uppercase chars — auto-detected from source keys (e.g. DYL).
                    </span>
                    <input
                      aria-describedby={`${baseId}-target-prefix-hint`}
                      autoCapitalize="characters"
                      autoCorrect="off"
                      id={`${baseId}-target-prefix`}
                      maxLength={10}
                      name="targetProjectKeyPrefix"
                      onChange={(event) => {
                        setNewProjectKeyPrefix(
                          event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''),
                        );
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder="DYL"
                      spellCheck={false}
                      type="text"
                      value={newProjectKeyPrefix}
                    />
                  </div>
                </div>
              ) : (
                <div className="form-field import-target-subfields">
                  <label htmlFor={`${baseId}-existing-project`}>Existing Hub project *</label>
                  {loadingHubProjects ? (
                    <div className="state-panel state-panel-compact">Loading Hub projects…</div>
                  ) : hubProjects.length === 0 ? (
                    <div className="state-panel state-panel-compact">
                      No existing active Hub projects found. Choose &ldquo;Create new Hub
                      project&rdquo; above.
                    </div>
                  ) : (
                    <select
                      id={`${baseId}-existing-project`}
                      name="targetProjectId"
                      onChange={(event) => {
                        setExistingProjectId(event.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      value={existingProjectId}
                    >
                      {hubProjects.map((proj) => (
                        <option key={proj.id} value={proj.id}>
                          {proj.name} ({proj.keyPrefix ? `${proj.keyPrefix} · ` : ''}
                          {proj.id})
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
            </fieldset>

            <footer className="import-step-footer import-step-footer-end">
              <button
                className="button button-primary"
                disabled={busyAction !== null}
                enterKeyHint="next"
                type="submit"
              >
                {busyAction === 'preview' ? 'Generating preview…' : 'Preview Import →'}
              </button>
            </footer>
          </form>
        </section>
      ) : null}

      {step === 2 && preview ? (
        <section className="import-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Step 2 of 3</p>
              <h3 id={step2FormTitleId} ref={stepHeadingRef} tabIndex={-1}>
                Preview &amp; Status Mapping
              </h3>
            </div>
            <div className="import-preview-target-pills">
              <span className="readonly-pill">
                {preview.source === 'linear_api' ? 'Linear GraphQL API' : 'Linear CSV'}
              </span>
              <span
                className={
                  preview.targetProject.mode === 'create'
                    ? 'state-badge badge-available'
                    : 'state-badge pricing-normal'
                }
              >
                {preview.targetProject.mode === 'create' ? 'New project' : 'Merge existing'}:{' '}
                {preview.targetProject.name} ({preview.targetProject.keyPrefix})
              </span>
            </div>
          </div>

          {idempotencyNotice ? (
            <div className="form-status" role="status">
              Idempotency check complete: {preview.counts.toCreate} new tickets will be created and{' '}
              {preview.counts.toSkipDuplicate} already-imported tickets will be skipped safely.
            </div>
          ) : null}

          <div aria-label="Import preview summary metrics" className="import-metrics-strip">
            {metricTiles.map((tile) => (
              <div
                className={`portfolio-stat-tile import-metric-tile import-metric-${tile.tone}`}
                key={tile.id}
              >
                <small className="muted">{tile.label}</small>
                <strong>{tile.value}</strong>
              </div>
            ))}
          </div>

          {preview.warnings.length > 0 ? (
            <div aria-label="Import warnings" className="import-warnings-callout" role="region">
              <strong>Warnings ({preview.warnings.length})</strong>
              <ul>
                {preview.warnings.map((warning, idx) => (
                  <li key={idx}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <form
            action="/api/imports/linear/commit"
            aria-labelledby={step2FormTitleId}
            className="form-stack import-form-stack"
            method="post"
            noValidate
            onSubmit={(event) => void handleCommitSubmit(event)}
          >
            <div className="import-subsection">
              <div className="import-subsection-header">
                <div>
                  <h4>Status Mapping</h4>
                  <p className="muted">
                    Adjust how each Linear workflow state maps onto your Sonoran Hub Kanban board.
                  </p>
                </div>
                <button
                  className={mappingChanged ? 'button' : 'button button-muted'}
                  disabled={!mappingChanged || busyAction !== null}
                  onClick={handleRepreviewMappings}
                  type="button"
                >
                  {busyAction === 'repreview'
                    ? 'Re-previewing…'
                    : 'Re-preview with updated mapping'}
                </button>
              </div>

              {mappingChanged ? (
                <p className="import-dirty-mapping-note" role="status">
                  Mapping overrides have unsaved preview changes. Click{' '}
                  <strong>Re-preview with updated mapping</strong> to recalculate ticket actions and
                  counts.
                </p>
              ) : null}

              <div
                aria-labelledby={mappingTableCaptionId}
                className="import-table-wrapper"
                role="region"
                tabIndex={0}
              >
                <table className="import-table import-mapping-table">
                  <caption className="visually-hidden" id={mappingTableCaptionId}>
                    Linear source state to Hub ticket status mappings
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Source State</th>
                      <th scope="col">Tickets</th>
                      <th scope="col">Target Status</th>
                      <th scope="col">Mark Blocked</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draftMappings.map((entry, idx) => {
                      const selectId = `${baseId}-map-status-${idx}`;
                      const checkId = `${baseId}-map-blocked-${idx}`;
                      const isSkipped = entry.targetStatus === 'skip';
                      return (
                        <tr key={entry.sourceState}>
                          <th scope="row">
                            <span className="import-source-state-name">{entry.sourceState}</span>
                          </th>
                          <td data-label="Tickets">
                            <span className="column-count-pill">{entry.count}</span>
                          </td>
                          <td data-label="Target Status">
                            <label className="visually-hidden" htmlFor={selectId}>
                              Target status for {entry.sourceState}
                            </label>
                            <select
                              className="compact-status-select import-mapping-select"
                              id={selectId}
                              name={`statusMapping-${idx}`}
                              onChange={(event) => {
                                const nextTarget = event.target.value as MappedTicketStatus;
                                setDraftMappings((prev) =>
                                  updateStatusMappingDraft(prev, entry.sourceState, {
                                    targetStatus: nextTarget,
                                  }),
                                );
                              }}
                              value={entry.targetStatus}
                            >
                              {IMPORT_TARGET_STATUS_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td data-label="Mark Blocked">
                            <label className="inline-check-label" htmlFor={checkId}>
                              <input
                                checked={entry.markBlocked}
                                disabled={isSkipped}
                                id={checkId}
                                name={`markBlocked-${idx}`}
                                onChange={(event) => {
                                  const nextBlocked = event.target.checked;
                                  setExplicitBlockedStates((prev) => {
                                    const next = new Set(prev);
                                    next.add(entry.sourceState);
                                    return next;
                                  });
                                  setDraftMappings((prev) =>
                                    updateStatusMappingDraft(prev, entry.sourceState, {
                                      markBlocked: nextBlocked,
                                    }),
                                  );
                                }}
                                type="checkbox"
                              />
                              <span>{entry.markBlocked ? 'Blocked' : 'Not blocked'}</span>
                            </label>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="import-subsection">
              <div className="import-subsection-header">
                <div>
                  <h4>Preview Items ({formattedRows.length})</h4>
                  <p className="muted">
                    Individual ticket resolution for project{' '}
                    <strong>{preview.targetProject.name}</strong> (
                    <code>{preview.targetProject.id}</code>).
                  </p>
                </div>
              </div>

              {formattedRows.length === 0 ? (
                <div className="state-panel state-panel-compact">
                  No issues found in this source.
                </div>
              ) : (
                <div
                  aria-labelledby={itemsTableCaptionId}
                  className="import-table-wrapper import-items-table-wrapper"
                  role="region"
                  tabIndex={0}
                >
                  <table className="import-table import-items-table">
                    <caption className="visually-hidden" id={itemsTableCaptionId}>
                      Preview of Linear issues and planned import actions
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Key</th>
                        <th scope="col">Title</th>
                        <th scope="col">State → Mapped</th>
                        <th scope="col">Priority</th>
                        <th scope="col">Comments / Blockers</th>
                        <th scope="col">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {formattedRows.map((row) => (
                        <tr key={row.externalId}>
                          <th scope="row">
                            <div className="import-key-cell">
                              <span className="ticket-key-badge">{row.keyLabel}</span>
                              {row.safeExternalUrl ? (
                                <a
                                  aria-label={`Open ${row.keyLabel} in Linear (opens in new tab)`}
                                  className="ticket-external-icon"
                                  href={row.safeExternalUrl}
                                  rel="noreferrer noopener"
                                  target="_blank"
                                >
                                  ↗
                                </a>
                              ) : null}
                            </div>
                          </th>
                          <td data-label="Title">
                            <div className="import-title-cell">
                              <span className="import-item-title">{row.title}</span>
                              {row.hasParent || row.labels.length > 0 ? (
                                <div className="import-item-submeta">
                                  {row.hasParent ? (
                                    <span className="no-repo-pill">Sub-issue</span>
                                  ) : null}
                                  {row.labels.slice(0, 3).map((label) => (
                                    <span className="ticket-label-chip" key={label}>
                                      {label}
                                    </span>
                                  ))}
                                  {row.labels.length > 3 ? (
                                    <span className="muted">+{row.labels.length - 3}</span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          </td>
                          <td data-label="State → Mapped">
                            <div className="import-state-cell">
                              <span className="muted">{row.sourceState}</span>
                              <span aria-hidden="true" className="muted">
                                →
                              </span>
                              <span className={row.mappedStatusClassName}>
                                {row.mappedStatusLabel}
                              </span>
                              {row.blocked ? <span className="blocked-pill">Blocked</span> : null}
                            </div>
                          </td>
                          <td data-label="Priority">
                            <span className={row.priorityClassName}>
                              <span aria-hidden="true" className={row.priorityDotClassName} />
                              {row.priorityLabel}
                            </span>
                          </td>
                          <td data-label="Comments / Blockers">
                            <span className="import-counts-cell">
                              {row.commentCount} {row.commentCount === 1 ? 'comment' : 'comments'} ·{' '}
                              {row.blockingCount} {row.blockingCount === 1 ? 'blocker' : 'blockers'}
                            </span>
                          </td>
                          <td data-label="Action">
                            <span className={row.actionClassName}>{row.actionLabel}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="readonly-ops-notice import-confirm-summary">
              <strong>Confirmation Summary — Linear will not be modified</strong>
              <span>
                Committing writes exclusively to Sonoran Hub Postgres (
                {preview.targetProject.mode === 'create'
                  ? `creating Hub project "${preview.targetProject.name}" with prefix ${preview.targetProject.keyPrefix}`
                  : `merging into Hub project "${preview.targetProject.name}" (${preview.targetProject.id})`}
                ): <strong>{preview.counts.toCreate}</strong> tickets to create,{' '}
                <strong>{preview.counts.commentsToCreate}</strong> comments,{' '}
                <strong>{preview.counts.linksToCreate}</strong> blocking links, and{' '}
                <strong>{preview.counts.toSkipDuplicate + preview.counts.toSkipState}</strong>{' '}
                skipped. Re-running later is safe and idempotent.
              </span>
            </div>

            <footer className="import-step-footer">
              <button
                className="button button-muted"
                disabled={busyAction !== null}
                onClick={() => {
                  setErrorMessage(null);
                  setStep(1);
                  focusStepHeading();
                }}
                type="button"
              >
                ← Back
              </button>
              <button
                className="button button-primary"
                disabled={busyAction !== null}
                type="submit"
              >
                {busyAction === 'commit' ? 'Committing import…' : 'Commit Import'}
              </button>
            </footer>
          </form>
        </section>
      ) : null}

      {step === 3 && commitResult ? (
        <section className="import-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Step 3 of 3 · Complete</p>
              <h3 id={step3TitleId} ref={stepHeadingRef} tabIndex={-1}>
                Import Committed Successfully
              </h3>
            </div>
            <span className="state-badge badge-available">
              {commitResult.projectCreated ? 'Created new Hub project' : 'Merged into Hub project'}
            </span>
          </div>

          <div className="form-status">
            Imported into <strong>{committedProjectLabel || commitResult.projectId}</strong> (
            <code>{commitResult.projectId}</code>). Linear was not modified.
          </div>

          <div aria-label="Committed import results" className="import-metrics-strip">
            <div className="portfolio-stat-tile import-metric-tile import-metric-accent">
              <small className="muted">Created tickets</small>
              <strong>{commitResult.createdTickets}</strong>
            </div>
            <div className="portfolio-stat-tile import-metric-tile import-metric-muted">
              <small className="muted">Skipped duplicate</small>
              <strong>{commitResult.skippedDuplicateTickets}</strong>
            </div>
            <div className="portfolio-stat-tile import-metric-tile import-metric-muted">
              <small className="muted">Skipped state</small>
              <strong>{commitResult.skippedStateTickets}</strong>
            </div>
            <div className="portfolio-stat-tile import-metric-tile">
              <small className="muted">Created comments</small>
              <strong>{commitResult.createdComments}</strong>
            </div>
            <div className="portfolio-stat-tile import-metric-tile">
              <small className="muted">Blocking links</small>
              <strong>{commitResult.createdLinks}</strong>
            </div>
            <div className="portfolio-stat-tile import-metric-tile import-metric-muted">
              <small className="muted">Duplicate comments skipped</small>
              <strong>{commitResult.skippedDuplicateComments}</strong>
            </div>
          </div>

          {commitResult.warnings.length > 0 ? (
            <div aria-label="Commit warnings" className="import-warnings-callout" role="region">
              <strong>Warnings ({commitResult.warnings.length})</strong>
              <ul>
                {commitResult.warnings.map((warning, idx) => (
                  <li key={idx}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <footer className="import-result-actions">
            <a
              className="button button-primary"
              href={`/projects/${encodeURIComponent(commitResult.projectId)}`}
              onClick={onNavigate}
            >
              Open Imported Project Board →
            </a>
            <div className="import-result-secondary">
              <button
                className="button"
                disabled={busyAction !== null}
                onClick={handleRunIdempotencyCheck}
                type="button"
              >
                {busyAction === 'preview' ? 'Checking idempotency…' : 'Run Idempotency Check'}
              </button>
              <button
                className="button button-muted"
                disabled={busyAction !== null}
                onClick={handleImportAnother}
                type="button"
              >
                Import Another
              </button>
            </div>
          </footer>
        </section>
      ) : null}
    </main>
  );
}
