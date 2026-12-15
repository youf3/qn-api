import { showToast, getApiError } from '../../utils/formatters.js';

const BELL_STATES = ['∣Φ+⟩', '∣Φ-⟩', '∣Ψ+⟩', '∣Ψ-⟩'];

const EXP_TYPE_HELP = {
    entanglement: 'Requires 2 QNodes (e.g., LBNL-Q and UCB-Q) for periodic entanglement bursts.',
    shared_entanglement: 'Requires 2 QNodes (e.g., LBNL-Q and UCB-Q). Periodic bursts that allow short experiments in inter-tick gaps.',
    shared_resident: 'Requires 1 QNode (e.g., UCB-Q). Runs continuously and yields to local calibrations.',
    shared_monitor: 'Requires 1 QNode. Periodic non-exclusive monitoring ticks.',
    spg: 'Requires 1 or 2 QNodes for periodic single-photon generation.',
    bsm: 'Requires 2 or 3 QNodes/BSMNodes for periodic Bell-state measurement stability.',
};

/**
 * LongLivedModal — Modal form for submitting long-lived periodic or resident experiments.
 */
export class LongLivedModal {
    /**
     * @param {string} modalId - DOM ID of the modal element
     * @param {Object} [options]
     * @param {Object} [options.apiClient] - ApiClient instance
     * @param {Function} [options.getUsername] - Returns current username string
     * @param {Function} [options.getNodes] - Returns merged array of available node objects
     * @param {Function} [options.onSubmitted] - Callback(responseData, payload) on accepted submission
     */
    constructor(modalId, options = {}) {
        this._modalId = modalId;
        this._apiClient = options.apiClient || null;
        this._getUsername = options.getUsername || (() => (typeof window !== 'undefined' && window.app?.username) || null);
        this._getNodes = options.getNodes || null;
        this._onSubmitted = options.onSubmitted || null;
        this._nodes = [];
    }

    /**
     * Return currently populated node IDs.
     * @returns {string[]}
     */
    getNodeIds() {
        return this._nodes.map(n => n.id);
    }

    /**
     * Populate node selectors and Bell-state options from the topology/agent list.
     * @param {Array<Object>} nodes
     */
    populateNodes(nodes = []) {
        const byId = new Map();
        (nodes || []).forEach(n => {
            const id = String(n?.systemSettings?.ID || n?.id || '').trim();
            const type = String(n?.systemSettings?.type || n?.type || '').trim();
            if (!id) return;
            const prev = byId.get(id);
            if (!prev || (!prev.type && type)) {
                byId.set(id, { id, type });
            }
        });
        this._nodes = Array.from(byId.values()).sort((a, b) => {
            const aQ = a.type === 'QNode' ? 0 : 1;
            const bQ = b.type === 'QNode' ? 0 : 1;
            if (aQ !== bQ) return aQ - bQ;
            return a.id.localeCompare(b.id);
        });

        const qNodes = this._nodes.filter(n => n.type === 'QNode').map(n => n.id);
        const allIds = this._nodes.map(n => n.id);
        const defaultNode1 = qNodes.includes('LBNL-Q') ? 'LBNL-Q' : (qNodes[0] || allIds[0] || '');
        const defaultNode2 = qNodes.includes('UCB-Q')
            ? 'UCB-Q'
            : (qNodes.find(id => id !== defaultNode1) || allIds.find(id => id !== defaultNode1) || '');

        this._fillSelect('llNode1', allIds, { allowEmpty: false, defaultValue: defaultNode1 });
        this._fillSelect('llNode2', allIds, { allowEmpty: true, defaultValue: defaultNode2 });
        this._fillSelect('llNode3', allIds, { allowEmpty: true, defaultValue: '' });

        const bellSelect = typeof document !== 'undefined' ? document.getElementById('llBellState') : null;
        if (bellSelect) {
            bellSelect.innerHTML = '';
            BELL_STATES.forEach(bs => {
                const opt = document.createElement('option');
                opt.value = bs;
                opt.textContent = bs;
                bellSelect.appendChild(opt);
            });
            bellSelect.value = BELL_STATES[0];
        }
    }

    /** @private */
    _fillSelect(id, values, { allowEmpty = false, defaultValue = '' } = {}) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        if (!el) return;
        el.innerHTML = '';
        if (allowEmpty) {
            const emptyOpt = document.createElement('option');
            emptyOpt.value = '';
            emptyOpt.textContent = '(none)';
            el.appendChild(emptyOpt);
        }
        values.forEach(val => {
            const opt = document.createElement('option');
            opt.value = val;
            opt.textContent = val;
            el.appendChild(opt);
        });
        if (defaultValue && values.includes(defaultValue)) {
            el.value = defaultValue;
        } else if (!allowEmpty && values.length > 0) {
            el.value = values[0];
        } else {
            el.value = '';
        }
    }

    /**
     * Open the modal, optionally applying a demo preset ('burst' or 'resident').
     * @param {'burst'|'resident'|null} [preset=null]
     */
    open(preset = null) {
        this._setError(null);
        if (this._getNodes) {
            const candidate = this._getNodes() || [];
            const node1El = typeof document !== 'undefined' ? document.getElementById('llNode1') : null;
            const selectEmpty = node1El && ((node1El.options?.length ?? node1El.children?.length ?? 0) === 0);
            if (candidate.length > 0 && (this._nodes.length === 0 || candidate.length > this._nodes.length || selectEmpty)) {
                this.populateNodes(candidate);
            }
        }
        if (preset) {
            this.applyPreset(preset);
        } else {
            this.onExpTypeChange();
        }
        if (this._nodes.length === 0 && typeof fetch === 'function') {
            this._fetchAndPopulateNodes(preset);
        }
        if (typeof bootstrap !== 'undefined' && typeof document !== 'undefined') {
            const modalEl = document.getElementById(this._modalId);
            if (modalEl) {
                bootstrap.Modal.getOrCreateInstance(modalEl).show();
            }
        }
    }

    /** @private */
    async _fetchAndPopulateNodes(preset = null) {
        try {
            const [nodeResp, topoResp] = await Promise.all([
                fetch('api/node').then(r => (r.ok ? r.json() : [])).catch(() => []),
                fetch('api/topology').then(r => (r.ok ? r.json() : null)).catch(() => null),
            ]);
            const nodeList = Array.isArray(nodeResp) ? nodeResp : [];
            const topoObj = Array.isArray(topoResp) ? topoResp[0] : topoResp;
            const topoNodes = Array.isArray(topoObj?.nodes) ? topoObj.nodes : [];
            const merged = [...nodeList, ...topoNodes];
            if (merged.length > 0) {
                this.populateNodes(merged);
                if (preset) {
                    this.applyPreset(preset);
                } else {
                    this.onExpTypeChange();
                }
            }
        } catch (_) {
            // Ignore fallback fetch errors
        }
    }

    /**
     * Apply one of the built-in demo presets to form controls.
     * @param {'burst'|'resident'} preset
     */
    applyPreset(preset) {
        this._setError(null);
        const ids = this._nodes.map(n => n.id);
        if (preset === 'resident') {
            const ucb = ids.includes('UCB-Q') ? 'UCB-Q' : (ids[0] || 'UCB-Q');
            this._setVal('llExpType', 'shared_resident');
            this._setSelectVal('llNode1', ucb);
            this._setSelectVal('llNode2', '');
            this._setSelectVal('llNode3', '');
            this._setVal('llRate', '10');
            this._setVal('llDuration', '90');
            this._setVal('llInterval', '2.0');
            this._setVal('llMaxIter', '');
            this._setVal('llOnOutOfSpec', 'pause');
            this._setChecked('llPauseExtends', true);
            this._setChecked('llYieldOnPause', false);
        } else {
            const n1 = ids.includes('LBNL-Q') ? 'LBNL-Q' : (ids[0] || 'LBNL-Q');
            const n2 = ids.includes('UCB-Q') ? 'UCB-Q' : (ids.find(x => x !== n1) || 'UCB-Q');
            this._setVal('llExpType', 'entanglement');
            this._setSelectVal('llNode1', n1);
            this._setSelectVal('llNode2', n2);
            this._setSelectVal('llNode3', '');
            this._setVal('llPairs', '1');
            this._setVal('llBellState', '∣Φ+⟩');
            this._setVal('llFidelity', '0.9');
            this._setVal('llDuration', '90');
            this._setVal('llInterval', '2.0');
            this._setVal('llMaxIter', '');
            this._setVal('llOnOutOfSpec', 'pause');
            this._setChecked('llPauseExtends', true);
            this._setChecked('llYieldOnPause', false);
        }
        this.onExpTypeChange();
    }

    /**
     * Toggle visible node and experiment-parameter sections when expType changes.
     */
    onExpTypeChange() {
        const expType = this._getVal('llExpType') || 'entanglement';
        const showNode2 = ['entanglement', 'shared_entanglement', 'spg', 'bsm'].includes(expType);
        const showNode3 = expType === 'bsm';
        const showEnt = ['entanglement', 'shared_entanglement'].includes(expType);
        const showRate = ['shared_resident', 'shared_monitor', 'spg', 'bsm'].includes(expType);

        this._setVisible('llNode2Group', showNode2);
        this._setVisible('llNode3Group', showNode3);
        this._setVisible('llEntanglementFields', showEnt);
        this._setVisible('llRateGroup', showRate);

        const helpEl = typeof document !== 'undefined' ? document.getElementById('llExpTypeHelp') : null;
        if (helpEl) {
            helpEl.textContent = EXP_TYPE_HELP[expType] || '';
        }
    }

    /**
     * Validate form values and construct the API payload for `postLongLived()`.
     * @returns {Object}
     */
    buildRequestPayload() {
        const expType = (this._getVal('llExpType') || 'entanglement').trim();
        const node1 = (this._getVal('llNode1') || '').trim();
        const node2 = (this._getVal('llNode2') || '').trim();
        const node3 = (this._getVal('llNode3') || '').trim();

        if (!node1) {
            throw new Error('Node 1 is required.');
        }

        let nodes = [node1];
        if (['entanglement', 'shared_entanglement'].includes(expType)) {
            if (!node2) throw new Error('Entanglement requires both Node 1 and Node 2.');
            nodes = [node1, node2];
        } else if (expType === 'spg') {
            if (node2) nodes.push(node2);
        } else if (expType === 'bsm') {
            if (!node2) throw new Error('BSM requires at least 2 nodes (Node 1 and Node 2).');
            nodes.push(node2);
            if (node3) nodes.push(node3);
        }

        if (new Set(nodes).size !== nodes.length) {
            throw new Error('Selected nodes must be distinct.');
        }

        const durationSec = Number(this._getVal('llDuration'));
        const intervalSec = Number(this._getVal('llInterval'));
        if (!Number.isFinite(durationSec) || durationSec <= 0) {
            throw new Error('Duration (s) must be greater than 0.');
        }
        if (!Number.isFinite(intervalSec) || intervalSec < 0.005) {
            throw new Error('Interval (s) must be at least 0.005s (5 ms).');
        }

        const schedule = {
            duration_sec: durationSec,
            interval_sec: intervalSec,
            on_out_of_spec: this._getVal('llOnOutOfSpec') || 'pause',
            pause_extends_duration: this._getChecked('llPauseExtends', true),
            yield_nodes_on_pause: this._getChecked('llYieldOnPause', false),
        };

        const rawMaxIter = (this._getVal('llMaxIter') || '').trim();
        if (rawMaxIter !== '') {
            const maxIter = Number(rawMaxIter);
            if (!Number.isInteger(maxIter) || maxIter <= 0) {
                throw new Error('Max iterations must be a positive integer.');
            }
            schedule.max_iterations = maxIter;
        }

        const rawTtl = (this._getVal('llTickTtl') || '').trim();
        if (rawTtl !== '') {
            const ttl = Number(rawTtl);
            if (!Number.isInteger(ttl) || ttl <= 0) {
                throw new Error('Tick TTL (s) must be a positive integer.');
            }
            schedule.tick_ttl_sec = ttl;
        }

        const payload = {
            nodes,
            exp_type: expType,
            schedule,
            owner: this._getUsername() || undefined,
        };

        if (['entanglement', 'shared_entanglement'].includes(expType)) {
            const pairs = Number(this._getVal('llPairs'));
            const fidelity = Number(this._getVal('llFidelity'));
            if (!Number.isInteger(pairs) || pairs <= 0) {
                throw new Error('Pairs must be a positive integer.');
            }
            if (!Number.isFinite(fidelity) || fidelity <= 0 || fidelity > 1) {
                throw new Error('Fidelity must be between 0 and 1.');
            }
            payload.pairs = pairs;
            payload.bell_state = this._getVal('llBellState') || '∣Φ+⟩';
            payload.fidelity = fidelity;
        }

        if (['shared_resident', 'shared_monitor', 'spg', 'bsm'].includes(expType)) {
            const rawRate = (this._getVal('llRate') || '').trim();
            if (rawRate !== '') {
                const rate = Number(rawRate);
                if (!Number.isFinite(rate) || rate <= 0) {
                    throw new Error('Rate (Hz) must be greater than 0.');
                }
                payload.rate = rate;
            }
        }

        return payload;
    }

    /**
     * Validate inputs, submit via ApiClient, show inline diagnostic errors on rejection,
     * and invoke onSubmitted(data, payload) on success.
     * @returns {Promise<Object|null>}
     */
    async submit() {
        this._setError(null);
        let payload;
        try {
            payload = this.buildRequestPayload();
        } catch (err) {
            this._setError(err.message);
            return null;
        }

        if (!this._apiClient || typeof this._apiClient.postLongLived !== 'function') {
            this._setError('API client is unavailable.');
            return null;
        }

        try {
            const data = await this._apiClient.postLongLived(payload);
            const apiErr = getApiError(data);
            if (apiErr) {
                this._setError(apiErr);
                showToast(`Long-lived experiment rejected: ${apiErr}`, 'danger');
                return data;
            }

            if (typeof bootstrap !== 'undefined' && typeof document !== 'undefined') {
                const modalEl = document.getElementById(this._modalId);
                const instance = modalEl ? bootstrap.Modal.getInstance(modalEl) : null;
                if (instance) instance.hide();
            }

            const shortRid = data?.rid ? ` (${String(data.rid).slice(-8)})` : '';
            showToast(`Long-lived experiment started${shortRid}`, 'success');
            if (this._onSubmitted) {
                await this._onSubmitted(data, payload);
            }
            return data;
        } catch (err) {
            const msg = err?.message || 'Submission failed';
            this._setError(msg);
            showToast(`Long-lived experiment failed: ${msg}`, 'danger');
            return null;
        }
    }

    /** @private */
    _setError(message) {
        const el = typeof document !== 'undefined' ? document.getElementById('llModalError') : null;
        if (!el) return;
        if (!message) {
            el.textContent = '';
            el.classList?.add('d-none');
        } else {
            el.textContent = message;
            el.classList?.remove('d-none');
        }
    }

    /** @private */
    _getVal(id) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        return el ? el.value : '';
    }

    /** @private */
    _setVal(id, value) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        if (el) el.value = value;
    }

    /** @private */
    _setSelectVal(id, value) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        if (!el) return;
        el.value = value;
    }

    /** @private */
    _getChecked(id, fallback = false) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        return el ? Boolean(el.checked) : fallback;
    }

    /** @private */
    _setChecked(id, value) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        if (el) el.checked = Boolean(value);
    }

    /** @private */
    _setVisible(id, visible) {
        const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
        if (!el || !el.classList) return;
        if (visible) {
            el.classList.remove('d-none');
        } else {
            el.classList.add('d-none');
        }
    }
}
