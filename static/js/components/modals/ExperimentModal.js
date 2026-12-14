import { formatList, formatTable } from '../../utils/formatters.js';
import { isLongLivedExperiment } from '../LongLivedPanel.js';

/**
 * ExperimentModal — Encapsulates the Experiment Details modal.
 *
 * Replaces the global `openExperimentModal()` from qn.js.
 *
 * Usage:
 *   const experimentModal = new ExperimentModal('ExperimentDetailsModal', { apiClient, ... });
 *   experimentModal.open(experiment);
 */
export class ExperimentModal {
    /**
     * @param {string} modalId - ID of the modal element
     * @param {Object} [options]
     * @param {Object} [options.apiClient] - ApiClient instance for fetching tick history
     * @param {Function} [options.onPause]
     * @param {Function} [options.onPauseYield]
     * @param {Function} [options.onResume]
     * @param {Function} [options.onCancel]
     * @param {Function} [options.onMonitor]
     */
    constructor(modalId, options = {}) {
        this._modalId = modalId;
        this._apiClient = options.apiClient || null;
        this._onPause = options.onPause || null;
        this._onPauseYield = options.onPauseYield || null;
        this._onResume = options.onResume || null;
        this._onCancel = options.onCancel || null;
        this._onMonitor = options.onMonitor || null;
    }

    /**
     * Open the experiment details modal with the given experiment data.
     * @param {Object} experiment - Experiment data object
     */
    open(experiment) {
        const contentEl = document.getElementById('ExperimentDetailsContent');
        contentEl.innerHTML = '';

        // Set Modal Title
        document.getElementById('ExperimentDetailsModalLabel').textContent =
            `Experiment: ${experiment.id}`;

        const isLongLived = isLongLivedExperiment(experiment);
        let contentHTML = '';

        if (isLongLived) {
            contentHTML += this._renderLongLivedSection(experiment);
        }

        contentHTML += '<h4>Basic Information</h4>';
        contentHTML += formatList({
            'Experiment ID': experiment.id,
            'Type': experiment.parameters?.exp_name || experiment.type,
            'State': experiment.status?.value || experiment.phase,
            'Created': new Date(experiment.created_at * 1000).toLocaleString(),
            'Updated': experiment.updated_at
                ? new Date(experiment.updated_at * 1000).toLocaleString()
                : 'N/A'
        });

        // Display error information if present
        const topError = experiment.error;
        const resultError = experiment.result?.error;
        const resultErrors = experiment.result?.errors;

        if (topError || resultError || (resultErrors && resultErrors.length > 0)) {
            contentHTML += '<h4 class="text-danger">⚠ Error Details</h4>';
            contentHTML += '<div class="alert alert-danger">';

            if (topError) {
                contentHTML += `<strong>Error:</strong> ${topError}`;
            }
            if (resultError && resultError !== topError) {
                contentHTML += `<p class="mb-1"><strong>Detail:</strong> ${resultError}</p>`;
            }
            if (resultErrors && resultErrors.length > 0) {
                contentHTML += '<hr class="my-2">';
                contentHTML += '<strong>Error Log:</strong>';
                contentHTML += '<ul class="mb-0 mt-1">';
                resultErrors.forEach(e => {
                    const ts = e.timestamp
                        ? new Date(e.timestamp).toLocaleString()
                        : '';
                    contentHTML += `<li>${ts ? `<small class="text-muted">${ts}</small> — ` : ''}${e.error || JSON.stringify(e)}</li>`;
                });
                contentHTML += '</ul>';
            }

            contentHTML += '</div>';
        }

        // Request Information
        if (experiment.request) {
            contentHTML += '<h4>Request Information</h4>';
            contentHTML += formatList(experiment.request);
        }

        // Parameters
        if (experiment.parameters) {
            contentHTML += '<h4>Parameters</h4>';
            contentHTML += formatList({
                'Name': experiment.parameters.exp_name,
                'Path': Array.isArray(experiment.parameters.path)
                    ? experiment.parameters.path.join(' → ')
                    : experiment.parameters.path,
                ...experiment.parameters.exp_params
            });
        }

        if (isLongLived) {
            contentHTML += '<div id="ExperimentTicksSection" class="mt-3"><h4>Recent Ticks</h4><p class="text-muted small">Loading recent ticks...</p></div>';
        }

        // Agent Results
        contentHTML += this._renderResults(experiment, topError, resultError);

        contentEl.innerHTML = contentHTML;
        if (isLongLived) {
            this._wireLongLivedButtons(contentEl, experiment);
            this._loadRecentTicks(experiment.id);
        }
        if (typeof bootstrap !== 'undefined') {
            new bootstrap.Modal(document.getElementById(this._modalId)).show();
        }
    }

    /** @private */
    _renderLongLivedSection(experiment) {
        const statusUpper = String(experiment.status?.value || experiment.phase || '').toUpperCase();
        const isRunning = statusUpper === 'RUNNING' || statusUpper === 'QUEUED' ||
            experiment.status?.code === 7 || experiment.status?.code === 8;
        const isPaused = statusUpper === 'PAUSED' || experiment.status?.code === 9;
        const lifecycle = experiment.result?.lifecycle || experiment.long_lived_state || {};
        const sched = experiment.parameters?.schedule || {};
        const summary = experiment.result?.summary || {};
        const isYielded = Boolean(lifecycle.yielded);

        let btns = '';
        if (isRunning) {
            btns += '<button type="button" class="btn btn-warning btn-sm me-1 exp-modal-action" data-action="pause">Pause</button>';
            btns += '<button type="button" class="btn btn-info btn-sm me-1 exp-modal-action" data-action="pause-yield">Pause + Yield</button>';
            btns += '<button type="button" class="btn btn-danger btn-sm me-1 exp-modal-action" data-action="cancel">Cancel</button>';
        } else if (isPaused) {
            btns += '<button type="button" class="btn btn-success btn-sm me-1 exp-modal-action" data-action="resume">Resume</button>';
            if (!isYielded) {
                btns += '<button type="button" class="btn btn-info btn-sm me-1 exp-modal-action" data-action="pause-yield">Pause + Yield</button>';
            }
            btns += '<button type="button" class="btn btn-danger btn-sm me-1 exp-modal-action" data-action="cancel">Cancel</button>';
        }
        btns += '<button type="button" class="btn btn-outline-primary btn-sm exp-modal-action" data-action="monitor">Open in Live Monitor</button>';

        return `
            <div class="card mb-3 border-primary">
                <div class="card-header d-flex justify-content-between align-items-center flex-wrap gap-2">
                    <span>Long-Lived Status &amp; Controls</span>
                    <div>${btns}</div>
                </div>
                <div class="card-body p-2">
                    ${formatList({
                        'Execution Mode': lifecycle.execution_mode || sched.execution_mode || '—',
                        'Schedule Interval (s)': sched.interval_sec ?? '—',
                        'Schedule Duration (s)': sched.duration_sec ?? '—',
                        'Paused': lifecycle.paused ?? isPaused,
                        'Yielded': isYielded,
                        'Ticks Completed': summary.ticks_completed ?? 0,
                        'Ticks Paused': summary.ticks_paused ?? 0,
                        'Total Paused (s)': summary.total_paused_sec ?? lifecycle.total_paused_sec ?? 0,
                        'Max Slot Offset (ms)': summary.max_slot_offset_ms ?? '—',
                    })}
                </div>
            </div>
        `;
    }

    /** @private */
    _wireLongLivedButtons(contentEl, experiment) {
        if (typeof contentEl?.querySelectorAll !== 'function') return;
        const handlers = {
            pause: this._onPause,
            'pause-yield': this._onPauseYield,
            resume: this._onResume,
            cancel: this._onCancel,
            monitor: (exp) => {
                if (typeof bootstrap !== 'undefined') {
                    const inst = bootstrap.Modal.getInstance(document.getElementById(this._modalId));
                    if (inst) inst.hide();
                }
                if (this._onMonitor) this._onMonitor(exp);
            },
        };
        contentEl.querySelectorAll('.exp-modal-action').forEach(btn => {
            const action = btn.getAttribute?.('data-action');
            const fn = handlers[action];
            if (fn) {
                btn.onclick = () => fn(experiment);
            }
        });
    }

    /** @private */
    async _loadRecentTicks(expId) {
        const container = document.getElementById('ExperimentTicksSection');
        if (!container) return;
        if (!this._apiClient || typeof this._apiClient.getExperimentTicks !== 'function') {
            container.innerHTML = '<h4>Recent Ticks</h4><p class="text-muted small">Tick history unavailable.</p>';
            return;
        }
        try {
            const resp = await this._apiClient.getExperimentTicks(expId, { limit: 25, offset: 0 });
            const ticks = Array.isArray(resp?.ticks) ? [...resp.ticks] : [];
            if (ticks.length === 0) {
                container.innerHTML = '<h4>Recent Ticks</h4><p class="text-muted small">No ticks recorded yet.</p>';
                return;
            }
            ticks.sort((a, b) => (b.seq || 0) - (a.seq || 0));
            const rows = ticks.slice(0, 25).map(t => {
                const ts = typeof t.ts === 'number' ? new Date(t.ts * 1000).toLocaleTimeString() : '—';
                const offset = typeof t.slot_offset_ms === 'number' ? t.slot_offset_ms.toFixed(1) : '—';
                const ev = t.evaluated && Object.keys(t.evaluated).length > 0 ? JSON.stringify(t.evaluated) : '';
                const info = t.pause_reason || t.error || ev || '—';
                return [String(t.seq ?? '?'), ts, String(t.status || 'OK'), offset, info];
            });
            container.innerHTML = `<h4>Recent Ticks (Latest ${rows.length})</h4>` +
                formatTable(['Seq', 'Time', 'Status', 'Offset (ms)', 'Metrics / Reason'], rows);
        } catch (err) {
            container.innerHTML = `<h4>Recent Ticks</h4><p class="text-danger small">Failed to load ticks: ${err?.message || err}</p>`;
        }
    }

    /**
     * Render result data — supports both array and dictionary (keyed by agentId) formats.
     * @private
     */
    _renderResults(experiment, topError, resultError) {
        let html = '';

        if (experiment.result && typeof experiment.result === 'object' && !experiment.result.error) {
            const agentResults = Array.isArray(experiment.result)
                ? experiment.result
                : Object.values(experiment.result).filter(v => v && typeof v === 'object' && v.agentId);

            if (agentResults.length > 0) {
                html += '<h4>Agent Results</h4>';
                agentResults.forEach(agent => {
                    html += this._renderAgentResult(agent);
                });
            } else if (!topError && !resultError) {
                html += '<h4>Results</h4>';
                html += '<p>No result data available for this experiment.</p>';
            }
        } else if (!topError && !resultError) {
            html += '<h4>Results</h4>';
            html += '<p>No result data available for this experiment.</p>';
        }

        return html;
    }

    /**
     * Render a single agent result card.
     * @private
     */
    _renderAgentResult(agent) {
        const agentStatus = agent.status?.value || 'Unknown';
        const agentCode = agent.status?.code ?? '?';
        const statusBadge = agentCode === 0
            ? '<span class="badge bg-success">OK</span>'
            : `<span class="badge bg-danger">${agentStatus}</span>`;

        let html = `<div class="card mb-2">`;
        html += `<div class="card-header d-flex justify-content-between align-items-center">`;
        html += `<strong>${agent.agentId}</strong> ${statusBadge}`;
        html += `</div>`;
        html += `<div class="card-body p-2">`;

        if (agent.result) {
            const summaryItems = {};
            Object.entries(agent.result).forEach(([key, value]) => {
                if (key === 'results' && typeof value === 'object' && value !== null) {
                    Object.entries(value).forEach(([plotKey, plotVal]) => {
                        summaryItems[plotKey] = Array.isArray(plotVal)
                            ? `[${plotVal.length} data points]`
                            : plotVal;
                    });
                } else if (Array.isArray(value)) {
                    const isPrimitiveShort = value.length <= 10 && value.every(v => typeof v !== 'object' || v === null);
                    summaryItems[key] = isPrimitiveShort ? value.join(', ') : `[${value.length} items]`;
                } else if (typeof value === 'object' && value !== null && Object.keys(value).length === 0) {
                    // Omit empty objects (e.g., empty parameters dict)
                } else {
                    summaryItems[key] = value;
                }
            });
            html += formatList(summaryItems);
        } else {
            html += '<p class="text-muted mb-0">No result data</p>';
        }

        html += `</div></div>`;
        return html;
    }
}
