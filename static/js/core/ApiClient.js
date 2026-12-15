/**
 * ApiClient — Centralized REST API wrapper.
 *
 * Encapsulates all fetch() calls to the backend API.
 * Each method returns a Promise resolving to the parsed JSON response.
 *
 * Usage:
 *   const api = new ApiClient('api');
 *   const tasks = await api.getTasks('LBNL-Q');
 */
export class ApiClient {
    /**
     * @param {string} baseUrl - API base path (e.g. 'api')
     */
    constructor(baseUrl = 'api') {
        this.baseUrl = baseUrl;
    }

    /**
     * Internal helper for GET requests.
     * @param {string} path - Relative path after baseUrl
     * @param {Object} [params] - Query parameters as key-value pairs
     * @returns {Promise<*>}
     */
    async _get(path, params = {}) {
        const url = new URL(`${this.baseUrl}/${path}`, window.location.origin);
        Object.entries(params).forEach(([k, v]) => {
            if (v !== undefined && v !== null) {
                url.searchParams.append(k, v);
            }
        });
        const response = await fetch(url.toString());
        if (!response.ok) {
            let message = `GET ${path} failed: ${response.status}`;
            try {
                const body = await response.json();
                message = body.detail || body.error || message;
            } catch (_) { /* ignore parse errors */ }
            throw new Error(message);
        }
        return response.json();
    }

    /**
     * Internal helper for POST requests.
     * @param {string} path - Relative path after baseUrl
     * @param {Object} [params] - Query parameters as key-value pairs
     * @param {Object} [body] - JSON body (optional)
     * @returns {Promise<*>}
     */
    async _post(path, params = {}, body = null) {
        const url = new URL(`${this.baseUrl}/${path}`, window.location.origin);
        Object.entries(params).forEach(([k, v]) => {
            if (v !== undefined && v !== null) {
                if (Array.isArray(v)) {
                    v.forEach(item => url.searchParams.append(k, item));
                } else {
                    url.searchParams.append(k, v);
                }
            }
        });
        const options = { method: 'POST' };
        if (body) {
            options.headers = { 'Content-Type': 'application/json' };
            options.body = JSON.stringify(body);
        }
        const response = await fetch(url.toString(), options);
        if (!response.ok) {
            let message = `POST ${path} failed: ${response.status}`;
            try {
                const errBody = await response.json();
                message = errBody.detail || errBody.error || message;
            } catch (_) { /* ignore parse errors */ }
            throw new Error(message);
        }
        return response.json();
    }

    /**
     * Internal helper for DELETE requests.
     * @param {string} path - Relative path after baseUrl
     * @param {Object} [params] - Query parameters as key-value pairs
     * @returns {Promise<*>}
     */
    async _delete(path, params = {}) {
        const url = new URL(`${this.baseUrl}/${path}`, window.location.origin);
        Object.entries(params).forEach(([k, v]) => {
            if (v !== undefined && v !== null) {
                url.searchParams.append(k, v);
            }
        });
        const response = await fetch(url.toString(), { method: 'DELETE' });
        if (!response.ok) {
            let message = `DELETE ${path} failed: ${response.status}`;
            try {
                const errBody = await response.json();
                message = errBody.detail || errBody.error || message;
            } catch (_) { /* ignore parse errors */ }
            throw new Error(message);
        }
        return response.json();
    }

    // ── Tasks ──────────────────────────────────────────────

    /**
     * Get agent task results (calibrations).
     * @param {string} agentId - Agent ID to filter by
     * @returns {Promise<Array>}
     */
    getTasks(agentId) {
        return this._get('tasks', { agent_id: agentId });
    }

    // ── Experiments ────────────────────────────────────────

    /**
     * Get experiments, optionally filtered.
     * @param {Object} [opts]
     * @param {string} [opts.expId] - Specific experiment ID
     * @param {boolean} [opts.request] - Return original request data
     * @param {boolean} [opts.last] - Return only the latest
     * @param {string} [opts.agentId] - Filter by agent
     * @returns {Promise<Array>}
     */
    getExperiments({ expId, request, last, agentId } = {}) {
        const path = expId ? `experiments/${expId}` : 'experiments';
        return this._get(path, { request, last, agent_id: agentId });
    }

    // ── Calibrations ──────────────────────────────────────

    /**
     * Get calibration records.
     * @param {Object} [opts]
     * @param {string} [opts.calId] - Specific calibration ID
     * @param {boolean} [opts.last] - Return only the latest
     * @returns {Promise<Array>}
     */
    getCalibrations({ calId, last } = {}) {
        const path = calId ? `calibration/${calId}` : 'calibration';
        return this._get(path, { last });
    }

    /**
     * Submit a calibration request.
     * @param {Object} params - { type, src, dst, power, light }
     * @returns {Promise<Object>}
     */
    postCalibration({ type, src, dst, power, light }) {
        return this._post('calibrate', { type, src, dst, power, light });
    }

    /**
     * List active periodic link calibration policies.
     * @param {Object} [opts]
     * @param {string} [opts.src]
     * @param {string} [opts.dst]
     * @returns {Promise<Object|Array>}
     */
    getPeriodicCalibrations({ src, dst } = {}) {
        return this._get('calibration/periodic', { src, dst });
    }

    /**
     * Start a periodic link calibration policy.
     * @param {Object} params
     * @returns {Promise<Object>}
     */
    startPeriodicCalibration({
        type, src, dst, power, light, periodicity_sec,
        duration_sec, early_shift_sec, max_delay_sec, in_band
    }) {
        return this._post('calibration/periodic', {
            type, src, dst, power, light, periodicity_sec,
            duration_sec, early_shift_sec, max_delay_sec, in_band
        });
    }

    /**
     * Stop an active periodic link calibration policy by ID.
     * @param {string} policyId
     * @returns {Promise<Object>}
     */
    stopPeriodicCalibration(policyId) {
        return this._delete(`calibration/periodic/${encodeURIComponent(policyId)}`);
    }

    // ── Ping ──────────────────────────────────────────────

    /**
     * Send ping requests to remote agents.
     * @param {string[]} remotes - List of agent IDs
     * @param {number} iterations - Number of ping iterations
     * @returns {Promise<Object>}
     */
    postPing(remotes, iterations) {
        return this._post('pingpong', { remotes, iterations });
    }

    // ── Single Photon Generation / BSM ────────────────────

    /**
     * Submit a single photon generation or BSM request.
     * @param {string} endpoint - 'spg' or 'bsm'
     * @param {string[]} src - Source agent IDs
     * @param {number} rate - Rate in Hz
     * @param {number} duration - Duration in seconds
     * @returns {Promise<Object>}
     */
    postSpg(endpoint, { src, rate, duration }) {
        return this._post(endpoint, { src, rate, duration });
    }

    // ── Entanglement Generation ───────────────────────────

    /**
     * Submit an entanglement generation request.
     * @param {Object} params - { src, dst, pairs, bellState, fidelity, owner }
     * @returns {Promise<Object>}
     */
    postEgp({ src, dst, pairs, bellState, fidelity, owner }) {
        return this._post('egp', { src, dst, pairs, bellState, fidelity, owner });
    }

    // ── Long-Lived Experiments ────────────────────────────

    /**
     * Submit a long-lived experiment request.
     * @param {Object} params
     * @returns {Promise<Object>}
     */
    postLongLived({
        nodes, exp_type, schedule, owner, pairs, bell_state, fidelity, rate
    }) {
        return this._post(
            'longlived',
            { nodes, exp_type, owner, pairs, bell_state, fidelity, rate },
            schedule
        );
    }

    /**
     * Query a long-lived experiment via longlivedQuery.
     * @param {string} rid
     * @param {Object} [opts]
     * @returns {Promise<Object>}
     */
    getLongLived(rid, { action = 'status', limit, offset, since_seq, yield_nodes } = {}) {
        return this._get(`longlived/${rid}`, { action, limit, offset, since_seq, yield_nodes });
    }

    /**
     * Pause a running long-lived experiment.
     * @param {string} expId
     * @param {Object} [opts]
     * @param {boolean} [opts.yieldNodes]
     * @returns {Promise<Object>}
     */
    pauseExperiment(expId, { yieldNodes } = {}) {
        const params = (yieldNodes !== undefined && yieldNodes !== null) ? { yield_nodes: yieldNodes } : {};
        return this._post(`experiments/${expId}/pause`, params);
    }

    /**
     * Resume a paused long-lived experiment.
     * @param {string} expId
     * @returns {Promise<Object>}
     */
    resumeExperiment(expId) {
        return this._post(`experiments/${expId}/resume`);
    }

    /**
     * Cancel a long-lived experiment.
     * @param {string} expId
     * @returns {Promise<Object>}
     */
    cancelExperiment(expId) {
        return this._post(`experiments/${expId}/cancel`);
    }

    /**
     * Fetch tick history for a long-lived experiment.
     * @param {string} expId
     * @param {Object} [opts]
     * @returns {Promise<Object>}
     */
    getExperimentTicks(expId, { limit = 100, offset = 0, since_seq } = {}) {
        return this._get(`experiments/${expId}/ticks`, { limit, offset, since_seq });
    }
}
