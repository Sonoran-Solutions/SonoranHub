import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  ProjectDetail,
  ProjectRepositoryConfig,
  ProjectStatus,
  ProjectSummary,
} from '@sonoran-hub/contracts';

import { createProject, deleteProject, updateProject } from '../api/client.js';
import {
  ALL_PROJECT_STATUSES,
  isValidKeyPrefix,
  isValidProjectSlug,
  parseOptionalKeyPrefix,
  projectStatusMeta,
  slugifyProjectName,
  suggestKeyPrefix,
  validateProjectRepositories,
} from '../ticketsViewModel.js';
import { ModalDialog } from './ModalDialog.js';

export interface ProjectFormModalProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly initialProject?: ProjectSummary | ProjectDetail;
  readonly defaultStatus?: ProjectStatus;
  readonly onClose: () => void;
  readonly onSaved: (project: ProjectDetail) => void;
  readonly onDeleted?: (projectId: string) => void;
}

export function ProjectFormModal({
  open,
  mode,
  initialProject,
  defaultStatus = 'idea',
  onClose,
  onSaved,
  onDeleted,
}: ProjectFormModalProps) {
  const formId = useId();
  const titleId = `${formId}-title`;
  const errorAlertRef = useRef<HTMLDivElement | null>(null);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [status, setStatus] = useState<ProjectStatus>(defaultStatus);
  const [keyPrefix, setKeyPrefix] = useState('');
  const [description, setDescription] = useState('');
  const [repositories, setRepositories] = useState<ProjectRepositoryConfig[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (mode === 'edit' && initialProject) {
      setName(initialProject.name);
      setSlug(initialProject.id);
      setSlugTouched(true);
      setStatus(initialProject.status);
      setKeyPrefix(initialProject.keyPrefix ?? '');
      setDescription(initialProject.description ?? '');
      setRepositories(
        initialProject.repositories.map((repo) => ({
          owner: repo.owner,
          name: repo.name,
          primary: repo.primary,
        })),
      );
    } else {
      setName('');
      setSlug('');
      setSlugTouched(false);
      setStatus(defaultStatus);
      setKeyPrefix('');
      setDescription('');
      setRepositories([]);
    }
    setError(null);
    setSubmitting(false);
    setConfirmDelete(false);
  }, [open, mode, initialProject, defaultStatus]);

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (mode === 'create' && !slugTouched) {
      setSlug(slugifyProjectName(nextName));
    }
    if (error) setError(null);
  };

  const addRepositoryRow = () => {
    if (repositories.length >= 10) return;
    setRepositories((prev) => [...prev, { owner: '', name: '', primary: prev.length === 0 }]);
    if (error) setError(null);
  };

  const updateRepositoryRow = (index: number, patch: Partial<ProjectRepositoryConfig>) => {
    setRepositories((prev) =>
      prev.map((row, i) => {
        if (i !== index) return row;
        if (patch.owner !== undefined && patch.owner.includes('/')) {
          const [rawOwner, ...rest] = patch.owner.split('/');
          const nextRepoName = rest.join('/').trim();
          return {
            ...row,
            owner: (rawOwner ?? '').trim(),
            name: nextRepoName || row.name,
          };
        }
        return { ...row, ...patch };
      }),
    );
    if (error) setError(null);
  };

  const selectPrimaryRepository = (index: number) => {
    setRepositories((prev) =>
      prev.map((row, i) => ({
        ...row,
        primary: i === index,
      })),
    );
  };

  const removeRepositoryRow = (index: number) => {
    setRepositories((prev) => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length > 0 && !next.some((r) => r.primary)) {
        return next.map((r, i) => ({ ...r, primary: i === 0 }));
      }
      return next;
    });
    if (error) setError(null);
  };

  const showValidationError = (message: string) => {
    setError(message);
    queueMicrotask(() => errorAlertRef.current?.focus());
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 100) {
      showValidationError('Project name is required (1–100 characters).');
      return;
    }

    const trimmedSlug = slug.trim();
    if (mode === 'create' && !isValidProjectSlug(trimmedSlug)) {
      showValidationError(
        'Project ID must be 2–64 lowercase letters, numbers, and single hyphens (e.g. sonoran-hub).',
      );
      return;
    }

    const normalizedPrefix = parseOptionalKeyPrefix(keyPrefix);
    if (normalizedPrefix !== null && !isValidKeyPrefix(normalizedPrefix)) {
      showValidationError(
        'Key prefix must be 2–10 uppercase alphanumeric characters starting with a letter (e.g. HUB).',
      );
      return;
    }

    const trimmedDescription = description.trim();
    if (trimmedDescription.length > 500) {
      showValidationError('Description must be 500 characters or fewer.');
      return;
    }

    const cleanedRepos: ProjectRepositoryConfig[] = repositories.map((repo) => ({
      owner: repo.owner.trim(),
      name: repo.name.trim(),
      primary: repo.primary,
    }));

    const repoValidationError = validateProjectRepositories(cleanedRepos);
    if (repoValidationError) {
      showValidationError(repoValidationError);
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      if (mode === 'create') {
        const response = await createProject({
          id: trimmedSlug,
          name: trimmedName,
          description: trimmedDescription || null,
          status,
          keyPrefix: normalizedPrefix,
          sortOrder: 0,
          attentionLabels: [],
          repositories: cleanedRepos,
        });
        onSaved(response.project);
        onClose();
      } else if (initialProject) {
        const response = await updateProject(initialProject.id, {
          name: trimmedName,
          description: trimmedDescription || null,
          status,
          keyPrefix: normalizedPrefix,
          repositories: cleanedRepos,
        });
        onSaved(response.project);
        onClose();
      }
    } catch (err) {
      showValidationError(err instanceof Error ? err.message : 'Unable to save project.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!initialProject || !onDeleted || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await deleteProject(initialProject.id);
      onDeleted(initialProject.id);
      onClose();
    } catch (err) {
      showValidationError(err instanceof Error ? err.message : 'Unable to delete project.');
      setSubmitting(false);
    }
  };

  const prefixSuggestion = suggestKeyPrefix(name || slug) || 'HUB';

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
            <p className="eyebrow">{mode === 'create' ? 'Portfolio' : 'Project settings'}</p>
            <h1 className="modal-title" id={titleId}>
              {mode === 'create' ? 'New Project' : `Edit ${initialProject?.name ?? 'Project'}`}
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
            <strong>Could not save project</strong>
            <span>{error}</span>
          </div>
        ) : null}

        <form
          aria-labelledby={titleId}
          className="form-stack"
          onSubmit={(e) => void handleSubmit(e)}
        >
          <div className="form-field">
            <label htmlFor={`${formId}-name`}>Project name *</label>
            <input
              autoFocus
              id={`${formId}-name`}
              maxLength={100}
              name="name"
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder="Desert Telemetry"
              required
              type="text"
              value={name}
            />
          </div>

          <div className="form-row-split">
            <div className="form-field">
              <label htmlFor={`${formId}-slug`}>
                Project ID (slug) {mode === 'create' ? '*' : ''}
              </label>
              <input
                autoCapitalize="none"
                autoCorrect="off"
                disabled={mode === 'edit'}
                id={`${formId}-slug`}
                maxLength={64}
                name="id"
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value.toLowerCase());
                  if (error) setError(null);
                }}
                placeholder="desert-telemetry"
                required={mode === 'create'}
                spellCheck={false}
                type="text"
                value={slug}
              />
              <span className="form-hint">
                {mode === 'create'
                  ? 'Lowercase letters, numbers, and hyphens.'
                  : 'Project slug cannot be changed after creation.'}
              </span>
            </div>

            <div className="form-field">
              <label htmlFor={`${formId}-prefix`}>Ticket key prefix</label>
              <input
                autoCapitalize="characters"
                autoCorrect="off"
                id={`${formId}-prefix`}
                maxLength={10}
                name="keyPrefix"
                onChange={(e) => {
                  setKeyPrefix(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''));
                  if (error) setError(null);
                }}
                placeholder={prefixSuggestion}
                spellCheck={false}
                type="text"
                value={keyPrefix}
              />
              <span className="form-hint">
                Optional 2–10 uppercase chars (e.g. {prefixSuggestion}).
              </span>
            </div>
          </div>

          <div className="form-field">
            <label htmlFor={`${formId}-status`}>Portfolio status</label>
            <select
              id={`${formId}-status`}
              name="status"
              onChange={(e) => setStatus(e.target.value as ProjectStatus)}
              value={status}
            >
              {ALL_PROJECT_STATUSES.map((option) => (
                <option key={option} value={option}>
                  {projectStatusMeta(option).label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label htmlFor={`${formId}-desc`}>Description</label>
            <textarea
              id={`${formId}-desc`}
              maxLength={500}
              name="description"
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short summary of goals, scope, or architecture."
              rows={3}
              value={description}
            />
            <span className="form-hint">{description.length}/500 characters</span>
          </div>

          <fieldset className="repo-editor-fieldset">
            <legend>GitHub Repositories ({repositories.length}/10)</legend>
            <p className="form-hint">
              Optional — 0 repositories allowed for Ideas and early planning. Paste{' '}
              <code>owner/repo</code> or fill in each field.
            </p>

            {repositories.length === 0 ? (
              <div className="repo-empty-box">
                Idea / No repo linked. You can track tickets immediately and attach repositories
                later.
              </div>
            ) : (
              <div className="repo-editor-list">
                {repositories.map((repo, index) => (
                  <div className="repo-editor-row" key={index}>
                    <div className="repo-editor-inputs">
                      <div className="form-field">
                        <label htmlFor={`${formId}-owner-${index}`}>Owner</label>
                        <input
                          autoCapitalize="none"
                          autoCorrect="off"
                          id={`${formId}-owner-${index}`}
                          maxLength={140}
                          name={`repo-owner-${index}`}
                          onChange={(e) => updateRepositoryRow(index, { owner: e.target.value })}
                          placeholder="Sonoran-Solutions"
                          required
                          spellCheck={false}
                          type="text"
                          value={repo.owner}
                        />
                      </div>
                      <div className="form-field">
                        <label htmlFor={`${formId}-repo-${index}`}>Repository</label>
                        <input
                          autoCapitalize="none"
                          autoCorrect="off"
                          id={`${formId}-repo-${index}`}
                          maxLength={100}
                          name={`repo-name-${index}`}
                          onChange={(e) => updateRepositoryRow(index, { name: e.target.value })}
                          placeholder="SonoranHub"
                          required
                          spellCheck={false}
                          type="text"
                          value={repo.name}
                        />
                      </div>
                    </div>
                    <div className="repo-editor-controls">
                      <label className="inline-check-label">
                        <input
                          checked={repo.primary}
                          name="primaryRepository"
                          onChange={() => selectPrimaryRepository(index)}
                          type="radio"
                        />
                        <span>Primary</span>
                      </label>
                      <button
                        aria-label={`Remove repository ${index + 1}`}
                        className="button button-muted button-sm"
                        onClick={() => removeRepositoryRow(index)}
                        type="button"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {repositories.length < 10 ? (
              <div>
                <button
                  className="button button-muted button-sm"
                  onClick={addRepositoryRow}
                  type="button"
                >
                  + Add repository
                </button>
              </div>
            ) : null}
          </fieldset>

          <footer className="modal-footer">
            {mode === 'edit' && initialProject && onDeleted ? (
              <div className="modal-danger-zone">
                {confirmDelete ? (
                  <div className="inline-confirm-row">
                    <span className="text-danger-note">Delete project and all its tickets?</span>
                    <button
                      className="button button-muted button-sm"
                      disabled={submitting}
                      onClick={() => setConfirmDelete(false)}
                      type="button"
                    >
                      Cancel
                    </button>
                    <button
                      className="button button-danger button-sm"
                      disabled={submitting}
                      onClick={() => void handleDelete()}
                      type="button"
                    >
                      Confirm delete
                    </button>
                  </div>
                ) : (
                  <button
                    className="button button-danger button-sm"
                    disabled={submitting}
                    onClick={() => setConfirmDelete(true)}
                    type="button"
                  >
                    Delete project
                  </button>
                )}
              </div>
            ) : (
              <span />
            )}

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
                {submitting ? 'Saving…' : mode === 'create' ? 'Create project' : 'Save changes'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </ModalDialog>
  );
}
