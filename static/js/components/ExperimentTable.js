import { isLongLivedExperiment } from './LongLivedPanel.js';

/**
 * ExperimentTable — Encapsulates experiment table rendering.
 *
 * Replaces the global `populateExperimentTable()` from qn.js.
 *
 * Usage:
 *   const expTable = new ExperimentTable('exp-table-body', {
 *       cardSelector: '#exp-card',
 *       onOpenModal: (experiment) => openExperimentModal(experiment)
 *   });
 *   expTable.render(experiments, sortDescending);
 */
export class ExperimentTable {
    /**
     * @param {string} tableBodyId - ID of the <tbody> element
     * @param {Object} [options]
     * @param {string} [options.cardSelector='#exp-card'] - Selector for the card wrapper (highlight animation)
     * @param {Function} [options.onOpenModal] - Callback when info icon is clicked
     * @param {Function} [options.onPause] - Callback(experiment) for exclusive pause
     * @param {Function} [options.onPauseYield] - Callback(experiment) for pause + yield nodes
     * @param {Function} [options.onResume] - Callback(experiment) for resume
     * @param {Function} [options.onCancel] - Callback(experiment) for cancel
     * @param {Function} [options.onMonitor] - Callback(experiment) to focus in live monitor
     */
    constructor(tableBodyId, options = {}) {
        this._tableBodyId = tableBodyId;
        this._cardSelector = options.cardSelector || '#exp-card';
        this._onOpenModal = options.onOpenModal || null;
        this._onPause = options.onPause || null;
        this._onPauseYield = options.onPauseYield || null;
        this._onResume = options.onResume || null;
        this._onCancel = options.onCancel || null;
        this._onMonitor = options.onMonitor || null;
    }

    /**
     * Render the full experiment table.
     * @param {Array} experiments - Array of experiment objects
     * @param {boolean} sortDescending - Sort by created_at descending
     */
    render(experiments, sortDescending) {
        const tableBody = document.getElementById(this._tableBodyId);
        if (!tableBody) return;
        tableBody.innerHTML = '';

        experiments.sort((a, b) => {
            return sortDescending
                ? b.created_at - a.created_at
                : a.created_at - b.created_at;
        });

        experiments.forEach(experiment => {
            if (!experiment.id) return;
            if (experiment.type !== 'experiment') return;

            const expname = experiment.parameters.exp_name;
            const resources = experiment.parameters.path;
            const startTime = new Date(experiment.created_at * 1000).toLocaleString();

            // Determine status display
            const statusValue = experiment.status?.value || experiment.phase || 'Unknown';
            const statusUpper = String(statusValue).toUpperCase();
            const isRunning = statusUpper === 'RUNNING' || statusUpper === 'QUEUED' ||
                experiment.status?.code === 7 || experiment.status?.code === 8;
            const isPaused = statusUpper === 'PAUSED' || experiment.status?.code === 9;
            const isCancelled = statusUpper === 'CANCELLED' || experiment.status?.code === 1;
            const isFailed = !isRunning && !isPaused && !isCancelled &&
                experiment.status?.code !== 0 &&
                experiment.status?.code !== undefined;
            const statusClass = isFailed
                ? 'text-danger fw-bold'
                : (isPaused
                    ? 'text-warning fw-bold'
                    : (isCancelled
                        ? 'text-secondary'
                        : (isRunning ? 'text-primary fw-bold' : '')));

            const isLongLived = isLongLivedExperiment(experiment);
            const isYielded = Boolean(
                experiment.long_lived_state?.yielded || experiment.result?.lifecycle?.yielded
            );
            let controlsHtml = '';
            if (isLongLived) {
                const btns = [];
                if (isRunning) {
                    btns.push('<button type="button" class="btn btn-outline-warning btn-sm py-0 px-1 exp-action-btn" data-action="pause" title="Pause (hold slots)">Pause</button>');
                    btns.push('<button type="button" class="btn btn-outline-info btn-sm py-0 px-1 exp-action-btn" data-action="pause-yield" title="Pause and yield nodes">Yield</button>');
                    btns.push('<button type="button" class="btn btn-outline-danger btn-sm py-0 px-1 exp-action-btn" data-action="cancel" title="Cancel experiment">Cancel</button>');
                } else if (isPaused) {
                    btns.push('<button type="button" class="btn btn-outline-success btn-sm py-0 px-1 exp-action-btn" data-action="resume" title="Resume experiment">Resume</button>');
                    if (!isYielded) {
                        btns.push('<button type="button" class="btn btn-outline-info btn-sm py-0 px-1 exp-action-btn" data-action="pause-yield" title="Yield reserved nodes">Yield</button>');
                    }
                    btns.push('<button type="button" class="btn btn-outline-danger btn-sm py-0 px-1 exp-action-btn" data-action="cancel" title="Cancel experiment">Cancel</button>');
                }
                btns.push('<button type="button" class="btn btn-outline-primary btn-sm py-0 px-1 exp-action-btn" data-action="monitor" title="Open in live monitor">Monitor</button>');
                controlsHtml = btns.join('');
            }

            // Create Table Row
            const row = document.createElement('tr');
            if (isFailed) row.classList.add('table-danger');
            row.innerHTML = `
                <td>${experiment.id.slice(-8)}</td>
                <td>${expname || 'N/A'}</td>
                <td>${startTime}</td>
                <td>${resources}</td>
                <td class="${statusClass}">${statusValue}</td>
                <td class="text-center">
                    <div class="d-flex justify-content-center align-items-center gap-1 flex-wrap">
                        ${controlsHtml}
                        <span class="info-icon" style="cursor:pointer;">
                            ℹ️
                        </span>
                    </div>
                </td>
            `;

            // Assign the onclick function to open the modal
            if (this._onOpenModal) {
                const openModal = this._onOpenModal;
                const infoIcon = row.querySelector('.info-icon');
                if (infoIcon) {
                    infoIcon.onclick = function () {
                        openModal(experiment);
                    };
                }
            }

            if (isLongLived && typeof row.querySelectorAll === 'function') {
                const actionHandlers = {
                    pause: this._onPause,
                    'pause-yield': this._onPauseYield,
                    resume: this._onResume,
                    cancel: this._onCancel,
                    monitor: this._onMonitor,
                };
                row.querySelectorAll('.exp-action-btn').forEach(btn => {
                    const action = btn.getAttribute?.('data-action');
                    const handler = actionHandlers[action];
                    if (handler) {
                        btn.onclick = (e) => {
                            e?.stopPropagation?.();
                            handler(experiment);
                        };
                    }
                });
            }

            tableBody.appendChild(row);
        });

        this._highlightCard();
    }

    /**
     * Flash the card header to indicate an update.
     */
    _highlightCard() {
        const header = document.querySelector(`${this._cardSelector} .card-header`);
        if (!header) return;
        header.classList.add('table-update-highlight');
        setTimeout(() => {
            header.classList.remove('table-update-highlight');
        }, 1000);
    }
}
