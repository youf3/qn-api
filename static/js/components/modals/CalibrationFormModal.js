import { showToast, getApiError } from '../../utils/formatters.js';

/**
 * CalibrationFormModal — Encapsulates the calibration submission form modal,
 * including dropdown population for calibration type, source/destination agents,
 * and bell state type.
 *
 * Replaces the global functions `submitCalibration()`, `populateCalibrationTypeDropdown()`,
 * `populateAgentDropdowns()`, and `populatebellStateTypeDropdown()` from qn.js.
 *
 * Usage:
 *   const calibFormModal = new CalibrationFormModal('CalibrationModal');
 *   calibFormModal.populateDropdowns(calTypeMap, nodeList);
 */
export class CalibrationFormModal {
    /**
     * @param {string} modalId - ID of the modal element
     * @param {Object} [options]
     * @param {Function} [options.onPeriodicStarted] - Callback invoked after periodic calibration starts
     * @param {Object} [options.apiClient] - Optional ApiClient instance
     */
    constructor(modalId, options = {}) {
        this._modalId = modalId;
        this._onPeriodicStarted = options.onPeriodicStarted || null;
        this._apiClient = options.apiClient || null;
    }

    /**
     * Bind DOM event listeners for periodic toggle visibility.
     */
    bindEvents() {
        const toggle = document.getElementById('calPeriodicToggle');
        if (toggle && typeof toggle.addEventListener === 'function') {
            toggle.addEventListener('change', () => this._syncPeriodicFields());
        }
        this._syncPeriodicFields();
    }

    /**
     * Open the calibration modal, optionally pre-selecting periodic schedule mode.
     * @param {Object} [opts]
     * @param {boolean} [opts.periodic=false]
     */
    open({ periodic = false } = {}) {
        const toggle = document.getElementById('calPeriodicToggle');
        if (toggle) {
            toggle.checked = Boolean(periodic);
        }
        this._syncPeriodicFields();
        const modalEl = document.getElementById(this._modalId);
        if (modalEl && typeof bootstrap !== 'undefined' && bootstrap.Modal) {
            const modal = typeof bootstrap.Modal.getOrCreateInstance === 'function'
                ? bootstrap.Modal.getOrCreateInstance(modalEl)
                : new bootstrap.Modal(modalEl);
            modal.show();
        }
    }

    /** @private */
    _syncPeriodicFields() {
        const toggle = document.getElementById('calPeriodicToggle');
        const fields = document.getElementById('calPeriodicFields');
        if (!fields || !fields.classList) return;
        if (toggle && toggle.checked) {
            fields.classList.remove('d-none');
        } else {
            fields.classList.add('d-none');
        }
    }

    /**
     * Populate all dropdowns needed by the calibration and EGP forms.
     * @param {Object} calTypeMap - Map of calibration type ID → label
     * @param {Array} nodeList - Array of node objects with systemSettings.ID
     */
    populateDropdowns(calTypeMap, nodeList) {
        this._populateCalibrationTypeDropdown(calTypeMap);
        this._populateAgentDropdowns(nodeList);
        this._populateBellStateTypeDropdown();
    }

    /**
     * Submit the calibration form (one-shot or periodic).
     * @returns {Promise<Object|null>}
     */
    submit() {
        const type = document.getElementById('calibrationType')?.value;
        const src = document.getElementById('source')?.value;
        const dst = document.getElementById('destination')?.value;
        const power = document.getElementById('power')?.value;
        const light = document.getElementById('light')?.value;
        const isPeriodic = Boolean(document.getElementById('calPeriodicToggle')?.checked);

        if (!isPeriodic) {
            const params = new URLSearchParams({ type, src, dst, power, light });
            return this._submitRequest(
                `api/calibrate?${params.toString()}`,
                'Calibration submitted successfully',
                'Calibration'
            );
        }

        const periodicityRaw = document.getElementById('calPeriodicitySec')?.value;
        const durationRaw = document.getElementById('calDurationSec')?.value;
        const earlyShiftRaw = document.getElementById('calEarlyShiftSec')?.value;
        const maxDelayRaw = document.getElementById('calMaxDelaySec')?.value;
        const inBandEl = document.getElementById('calInBand');
        const inBand = inBandEl ? Boolean(inBandEl.checked) : true;

        const periodicitySec = parseFloat(periodicityRaw);
        if (!Number.isFinite(periodicitySec) || periodicitySec <= 0) {
            showToast('Periodicity must be a positive number of seconds.', 'danger');
            return Promise.resolve(null);
        }

        const queryObj = {
            type,
            src,
            dst,
            power,
            light,
            periodicity_sec: periodicitySec,
            in_band: inBand,
        };

        if (durationRaw !== undefined && String(durationRaw).trim() !== '') {
            const durationSec = parseFloat(durationRaw);
            if (!Number.isFinite(durationSec) || durationSec <= 0) {
                showToast('Duration must be a positive number of seconds.', 'danger');
                return Promise.resolve(null);
            }
            if (periodicitySec <= durationSec) {
                showToast('Periodicity (s) must be greater than Duration (s).', 'danger');
                return Promise.resolve(null);
            }
            queryObj.duration_sec = durationSec;
        }

        const parseOptionalNonNeg = (raw) => {
            if (raw === undefined || raw === null || String(raw).trim() === '') return null;
            const num = parseFloat(raw);
            return Number.isFinite(num) && num >= 0 ? num : NaN;
        };

        const earlyShiftSec = parseOptionalNonNeg(earlyShiftRaw);
        if (Number.isNaN(earlyShiftSec)) {
            showToast('Early Shift (s) must be non-negative.', 'danger');
            return Promise.resolve(null);
        }
        if (earlyShiftSec !== null) queryObj.early_shift_sec = earlyShiftSec;

        const maxDelaySec = parseOptionalNonNeg(maxDelayRaw);
        if (Number.isNaN(maxDelaySec)) {
            showToast('Max Delay (s) must be non-negative.', 'danger');
            return Promise.resolve(null);
        }
        if (maxDelaySec !== null) queryObj.max_delay_sec = maxDelaySec;

        const params = new URLSearchParams(queryObj);
        return this._submitRequest(
            `api/calibration/periodic?${params.toString()}`,
            `Periodic calibration started: ${src} → ${dst} (every ${periodicitySec}s)`,
            'Periodic calibration',
            (data) => {
                if (this._onPeriodicStarted) {
                    this._onPeriodicStarted(data);
                }
            }
        );
    }

    /** @private */
    _submitRequest(url, successMessage, errorPrefix, onSuccess = null) {
        return fetch(url, { method: 'POST' })
            .then(response => {
                if (!response.ok) {
                    return response.json().then(body => {
                        throw new Error(body.detail || body.error || `Request failed (${response.status})`);
                    }).catch(parseErr => {
                        if (parseErr.message && parseErr.message !== 'Request failed') throw parseErr;
                        throw new Error(`Request failed with status ${response.status}`);
                    });
                }
                return response.json();
            })
            .then(data => {
                console.log(`${errorPrefix} Submitted:`, data);
                const apiErr = getApiError(data);
                if (apiErr) {
                    showToast(`${errorPrefix} failed: ${apiErr}`, 'danger');
                    return data;
                }
                const modalEl = document.getElementById(this._modalId);
                if (modalEl && typeof bootstrap !== 'undefined' && bootstrap.Modal) {
                    bootstrap.Modal.getInstance(modalEl)?.hide();
                }
                showToast(successMessage, 'success');
                if (onSuccess) onSuccess(data);
                return data;
            })
            .catch(error => {
                console.error(`${errorPrefix} Submission Failed:`, error);
                showToast(`${errorPrefix} request failed: ` + error.message, 'danger');
                return null;
            });
    }

    /** @private */
    _populateCalibrationTypeDropdown(calibrationTypeMap) {
        const select = document.getElementById('calibrationType');
        if (!select) return;
        select.innerHTML = '';

        Object.entries(calibrationTypeMap).forEach(([value, label]) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            select.appendChild(option);
        });
    }

    /** @private */
    _populateAgentDropdowns(nodes) {
        const sourceSelect = document.getElementById('source');
        const destinationSelect = document.getElementById('destination');
        const egpSource = document.getElementById('egpSource');
        const egpDestination = document.getElementById('egpDestination');

        if (sourceSelect) sourceSelect.innerHTML = '';
        if (destinationSelect) destinationSelect.innerHTML = '';

        const qNodes = nodes.filter(n => n?.systemSettings?.type === 'QNode');
        const bsmNodes = nodes.filter(n => n?.systemSettings?.type === 'BSMNode');
        const calSources = qNodes.length > 0 ? qNodes : nodes;
        const calDests = bsmNodes.length > 0 ? bsmNodes : nodes;

        const appendOpt = (select, node) => {
            if (!select) return;
            const option = document.createElement('option');
            option.value = node.systemSettings.ID;
            option.textContent = node.systemSettings.ID;
            select.appendChild(option);
        };

        calSources.forEach(node => appendOpt(sourceSelect, node));
        calDests.forEach(node => appendOpt(destinationSelect, node));
        nodes.forEach(node => {
            appendOpt(egpSource, node);
            appendOpt(egpDestination, node);
        });

        const srcIds = calSources.map(n => n?.systemSettings?.ID).filter(Boolean);
        const dstIds = calDests.map(n => n?.systemSettings?.ID).filter(Boolean);
        const defaultSrc = srcIds.includes('LBNL-Q') ? 'LBNL-Q' : (srcIds[0] || '');
        const defaultDst = dstIds.includes('LBNL-BSM') ? 'LBNL-BSM' : (dstIds[0] || '');

        if (sourceSelect && defaultSrc) sourceSelect.value = defaultSrc;
        if (destinationSelect && defaultDst) destinationSelect.value = defaultDst;
    }

    /** @private */
    _populateBellStateTypeDropdown() {
        const bellStateSelect = document.getElementById('bellState');
        if (!bellStateSelect) return;
        bellStateSelect.innerHTML = '';

        const bellMap = { '00': '00', '01': '01', '10': '10', '11': '11' };

        Object.entries(bellMap).forEach(([value, label]) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            bellStateSelect.appendChild(option);
        });
    }
}
