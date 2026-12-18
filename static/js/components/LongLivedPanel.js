import { showToast, getApiError } from '../utils/formatters.js';

export const MAX_STREAM_LINES = 80;
export const MAX_TIMELINE_POINTS = 150;
export const TIMELINE_WINDOW_SEC = 30;
export const LOCAL_CAL_AGENT_PALETTE = ['#0d6efd', '#084298', '#3d8bfd', '#0a58ca', '#1d4ed8'];

const METRIC_ACRONYMS = new Set(['qber', 'bsm', 'spg', 'egp', 'dqc', 'hz']);

/**
 * Convert a snake_case or camelCase metric key into a readable title.
 * @param {string} key
 * @returns {string}
 */
export function formatMetricLabel(key) {
    return String(key || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[_\s]+/)
        .filter(Boolean)
        .map(w => (METRIC_ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
        .join(' ');
}

function formatScalarMetric(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return String(val ?? '');
    if (Number.isInteger(val)) return String(val);
    return Math.abs(val) < 10 ? val.toFixed(3) : val.toFixed(1);
}

/**
 * Determine whether an experiment object represents a long-lived experiment.
 * @param {Object} exp
 * @returns {boolean}
 */
export function isLongLivedExperiment(exp) {
    return Boolean(
        exp && (
            exp.long_lived_state ||
            exp.parameters?.schedule ||
            String(exp.parameters?.exp_name || '').startsWith('Long-Lived')
        )
    );
}

/**
 * Format a Unix epoch timestamp (seconds) as HH:MM:SS.mmm.
 * @param {number} [ts]
 * @returns {string}
 */
function formatTimestampMs(ts) {
    const d = new Date((typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now() / 1000) * 1000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * LongLivedPanel — Live dual-stream & interleaved timeline monitor + control bar
 * for long-lived experiments running alongside agent local calibrations.
 */
export class LongLivedPanel {
    /**
     * @param {Object} [options]
     * @param {Object} [options.apiClient]
     * @param {Function} [options.getUsername]
     * @param {Function} [options.getNodes]
     * @param {Function} [options.onExperimentAction]
     * @param {Function} [options.onUnknownExperiment]
     */
    constructor(options = {}) {
        this._apiClient = options.apiClient || null;
        this._getUsername = options.getUsername || (() => (typeof window !== 'undefined' && window.app?.username) || null);
        this._getNodes = options.getNodes || null;
        this._onExperimentAction = options.onExperimentAction || null;
        this._onUnknownExperiment = options.onUnknownExperiment || null;

        this._experimentsById = new Map();
        this._selectedExpId = null;
        this._userPinnedSelection = false;
        this._lastSummary = {};
        this._lastTick = null;
        this._statusOverride = null;
        this._unknownFetched = new Set();

        this._seenSeqs = new Set();
        this._lastSeq = -1;
        this._lastLiveTickAt = 0;
        this._mqttConnected = false;
        this._isPollingTicks = false;

        this._leftLines = [];
        this._rightLines = [];
        this._timelineSeries = this._emptyTimelineSeries();
        this._expBars = [];
        this._calSpans = [];
        this._openCalByAgent = new Map();
        this._preemptSpans = [];
        this._openPreemptByAgent = new Map();
        this._pauseSpans = [];
        this._openPauseSpan = null;
        this._barHitboxes = [];
        this._hoveredBar = null;
        this._hoverPos = null;
        this._windowSec = options.windowSec || TIMELINE_WINDOW_SEC;
        this._endpointsOnly = options.endpointsOnly !== undefined ? Boolean(options.endpointsOnly) : true;
        this._measSeries = { primary: [], secondary: [] };
        this._measMode = null;
        this._measMeta = null;
        this._latestMeasText = null;
        this._chart = null;
        this._measChart = null;
    }

    /**
     * Record whether MQTT WebSocket is currently connected.
     * @param {boolean} connected
     */
    setMqttConnected(connected) {
        this._mqttConnected = Boolean(connected);
    }

    /**
     * Set the sliding timeline window size in seconds and redraw immediately.
     * @param {number} sec
     */
    setWindowSec(sec) {
        const val = Number(sec);
        if (Number.isFinite(val) && val > 0) {
            this._windowSec = val;
            this._syncChart();
        }
    }

    /**
     * Toggle whether local calibration events are filtered to endpoint QNodes.
     * @param {boolean} enabled
     */
    setEndpointsOnly(enabled) {
        this._endpointsOnly = Boolean(enabled);
        this._syncChart();
    }

    /** @private */
    _emptyTimelineSeries() {
        return {
            ticksOk: [],
            ticksDegraded: [],
            ticksPaused: [],
            ticksFailed: [],
            calEvents: [],
            calPreempt: [],
            opsSuccess: [],
            opsBlocked: [],
            agentStateChange: [],
        };
    }

    /**
     * Synchronize panel selector, metadata badges, and controls with the current experiment store.
     * @param {Array<Object>} experiments
     */
    syncExperiments(experiments = []) {
        const llList = (experiments || [])
            .filter(exp => exp && exp.id && isLongLivedExperiment(exp))
            .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

        this._experimentsById.clear();
        llList.forEach(exp => this._experimentsById.set(exp.id, exp));

        const selectEl = typeof document !== 'undefined' ? document.getElementById('ll-exp-select') : null;
        if (selectEl) {
            selectEl.innerHTML = '';
            if (llList.length === 0) {
                const opt = document.createElement('option');
                opt.value = '';
                opt.textContent = 'No long-lived experiments yet';
                selectEl.appendChild(opt);
            } else {
                llList.forEach(exp => {
                    const opt = document.createElement('option');
                    const statusVal = this._getExpStatusValue(exp);
                    const name = exp.parameters?.exp_name || 'Long-Lived';
                    opt.value = exp.id;
                    opt.textContent = `${exp.id.slice(-8)} · ${name} [${statusVal}]`;
                    selectEl.appendChild(opt);
                });
            }
        }

        const activeExp = llList.find(exp => this._isExpActive(exp));
        const currentExp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        let nextSelected = this._selectedExpId;

        if (!currentExp) {
            nextSelected = (activeExp || llList[0] || {}).id || null;
            this._userPinnedSelection = false;
        } else if (activeExp && !this._isExpActive(currentExp) && !this._userPinnedSelection) {
            nextSelected = activeExp.id;
        }

        if (nextSelected && nextSelected !== this._selectedExpId) {
            this.selectExperiment(nextSelected, { fetchHistory: true, pinned: false });
        } else {
            if (selectEl && this._selectedExpId) {
                selectEl.value = this._selectedExpId;
            }
            if (currentExp) {
                const rawStatus = String(currentExp.status?.value || currentExp.phase || '').toUpperCase();
                if (rawStatus) {
                    this._statusOverride = null;
                }
                if (rawStatus === 'PAUSED') {
                    const yielded = Boolean(currentExp.long_lived_state?.yielded || currentExp.result?.lifecycle?.yielded);
                    if (!this._openPauseSpan) {
                        const nowSec = Date.now() / 1000;
                        this._openPauseSpan = { start: nowSec, end: null, yielded };
                        this._pushSpan(this._pauseSpans, this._openPauseSpan);
                        this._pushMeasurementBreak(nowSec);
                    } else {
                        this._openPauseSpan.yielded = yielded;
                    }
                } else if (this._openPauseSpan && (rawStatus === 'RUNNING' || rawStatus === 'OK' || rawStatus === 'CANCELLED' || rawStatus === 'FAILED')) {
                    const nowSec = Date.now() / 1000;
                    this._openPauseSpan.end = Math.max(nowSec, this._openPauseSpan.start + 0.05);
                    this._openPauseSpan = null;
                }
            }
            this._renderHeaderAndControls();
            this._syncChart();
        }
    }

    /**
     * Select an experiment to inspect and optionally hydrate historical ticks.
     * @param {string} expId
     * @param {Object} [options]
     * @returns {Promise<void>}
     */
    async selectExperiment(expId, { fetchHistory = true, pinned = false, force = false } = {}) {
        if (!expId) {
            this._selectedExpId = null;
            this._renderHeaderAndControls();
            return;
        }

        const isSameExperiment = expId === this._selectedExpId && !force;
        this._selectedExpId = expId;
        if (pinned || !isSameExperiment) {
            this._userPinnedSelection = Boolean(pinned);
        }

        const exp = this._experimentsById.get(expId);
        if (!isSameExperiment) {
            this._statusOverride = null;
            this._lastTick = null;
            this._lastSummary = { ...(exp?.result?.summary || {}) };
            this._seenSeqs.clear();
            this._lastSeq = -1;
            this._lastLiveTickAt = 0;
            this._leftLines = [];
            this._expBars = [];
            this._pauseSpans = [];
            this._openPauseSpan = null;
            this._barHitboxes = [];
            this._hoveredBar = null;
            this._hoverPos = null;
            this._timelineSeries.ticksOk = [];
            this._timelineSeries.ticksDegraded = [];
            this._timelineSeries.ticksPaused = [];
            this._timelineSeries.ticksFailed = [];
            this._measSeries = { primary: [], secondary: [] };
            this._measMode = null;
            this._measMeta = null;
            this._latestMeasText = null;

            const selectEl = typeof document !== 'undefined' ? document.getElementById('ll-exp-select') : null;
            if (selectEl) selectEl.value = expId;

            this._renderHeaderAndControls();
            this._renderKpis();
            this._renderStream('ll-left-stream', this._leftLines);
            this._syncChart();
        } else {
            if (exp?.result?.summary && Object.keys(exp.result.summary).length > 0) {
                this._lastSummary = { ...this._lastSummary, ...exp.result.summary };
            }
            const selectEl = typeof document !== 'undefined' ? document.getElementById('ll-exp-select') : null;
            if (selectEl) selectEl.value = expId;
            this._renderHeaderAndControls();
            this._renderKpis();
        }

        if (fetchHistory && this._apiClient && typeof this._apiClient.getExperimentTicks === 'function') {
            try {
                const resp = await this._apiClient.getExperimentTicks(expId, {
                    limit: 100,
                    offset: 0,
                    since_seq: isSameExperiment && this._lastSeq >= 0 ? this._lastSeq : undefined,
                });
                if (this._selectedExpId !== expId) return;
                const ticks = Array.isArray(resp?.ticks) ? [...resp.ticks] : [];
                ticks.sort((a, b) => (a.seq || 0) - (b.seq || 0));
                let added = false;
                ticks.forEach(tick => {
                    if (this._ingestTick(tick, { ts: tick.ts, fromHistory: true })) {
                        added = true;
                    }
                });
                if (added || !isSameExperiment) {
                    this._renderKpis();
                    this._renderStream('ll-left-stream', this._leftLines);
                    this._syncChart();
                }
            } catch (err) {
                console.warn(`Failed to fetch ticks for ${expId}:`, err?.message || err);
            }
        }
    }

    /**
     * Fallback tick poller when MQTT WebSocket is disconnected or no live tick arrived recently.
     * @returns {Promise<void>}
     */
    async pollActiveTicks() {
        const expId = this._selectedExpId;
        if (!expId || this._isPollingTicks || !this._apiClient?.getExperimentTicks) return;
        const exp = this._experimentsById.get(expId);
        if (!exp || !this._isExpActive(exp)) return;
        if (this._mqttConnected && this._lastLiveTickAt > 0 && (Date.now() - this._lastLiveTickAt) < 3000) {
            return;
        }

        this._isPollingTicks = true;
        try {
            const resp = await this._apiClient.getExperimentTicks(expId, {
                limit: 100,
                offset: 0,
                since_seq: this._lastSeq >= 0 ? this._lastSeq : undefined,
            });
            if (this._selectedExpId !== expId) return;
            const ticks = Array.isArray(resp?.ticks) ? [...resp.ticks] : [];
            ticks.sort((a, b) => (a.seq || 0) - (b.seq || 0));
            let added = false;
            ticks.forEach(tick => {
                if (this._ingestTick(tick, { ts: tick.ts, fromHistory: true })) {
                    added = true;
                }
            });
            if (added) {
                this._renderHeaderAndControls();
                this._renderKpis();
                this._renderStream('ll-left-stream', this._leftLines);
                this._syncChart();
            }
        } catch (_) {
            // Silently ignore transient polling errors
        } finally {
            this._isPollingTicks = false;
        }
    }

    /**
     * Handle live `experimentTick` MQTT events.
     * @param {{ rid: string, ts?: number, value: Object }} payload
     */
    handleTick({ rid, ts, value }) {
        if (!rid || !value || typeof value !== 'object') return;

        if (!this._experimentsById.has(rid) && this._onUnknownExperiment && !this._unknownFetched.has(rid)) {
            this._unknownFetched.add(rid);
            Promise.resolve(this._onUnknownExperiment(rid)).catch(() => {});
        }

        const currentExp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        if (!this._selectedExpId) {
            this._selectedExpId = rid;
            const selectEl = typeof document !== 'undefined' ? document.getElementById('ll-exp-select') : null;
            if (selectEl) selectEl.value = rid;
        } else if (
            rid !== this._selectedExpId &&
            currentExp &&
            !this._isExpActive(currentExp) &&
            !this._userPinnedSelection
        ) {
            this.selectExperiment(rid, { fetchHistory: false, pinned: false });
        }

        if (rid !== this._selectedExpId) return;

        if (!this._ingestTick(value, { ts: ts ?? value.ts, fromHistory: false })) return;
        this._renderHeaderAndControls();
        this._renderKpis();
        this._renderStream('ll-left-stream', this._leftLines);
        this._syncChart();
    }

    /**
     * Handle `agentTaskSchedulerTask` MQTT events (start of local agent task).
     * @param {{ rid: string, value: *, ts?: number }} payload
     */
    handleTaskUpdate({ rid, value, ts }) {
        if (!rid || !this._isAgentInExperiment(rid)) return;
        const label = typeof value === 'string'
            ? value
            : (value?.task_name || value?.name || JSON.stringify(value));
        if (!label) return;
        const eventTs = typeof ts === 'number' ? ts : Date.now() / 1000;
        const match = String(label).match(/Running task (\S+)/);
        const taskName = match ? match[1] : String(label);

        const prevOpen = this._openCalByAgent.get(rid);
        if (prevOpen && prevOpen.end === null) {
            prevOpen.end = Math.max(eventTs, prevOpen.start + 0.15);
        }
        const span = {
            agent: rid,
            task: taskName,
            start: eventTs,
            end: null,
            label: `[${rid}] ${taskName} (running)`,
        };
        this._pushSpan(this._calSpans, span);
        this._openCalByAgent.set(rid, span);

        this._pushLine(this._rightLines, `${formatTimestampMs(eventTs)}  [${rid}] START ${label}`);
        this._pushTimelinePoint('calEvents', {
            x: eventTs,
            y: 1,
            agent: rid,
            label: `[${rid}] START ${label}`,
        });
        this._renderStream('ll-right-stream', this._rightLines);
        this._syncChart();
    }

    /**
     * Handle `agentTaskSchedulerPhase` MQTT events (including resident preempt_enter / preempt_exit).
     * @param {{ rid: string, value: Object, ts?: number }} payload
     */
    handleTaskPhase({ rid, value, ts }) {
        if (!rid || !value || typeof value !== 'object') return;
        if (!this._isAgentInExperiment(rid)) return;
        if (value.phase === 'preempt_enter' || value.phase === 'preempt_exit') {
            const eventTs = typeof ts === 'number' ? ts : Date.now() / 1000;
            const reason = value.reason || 'cal';
            if (value.phase === 'preempt_enter') {
                const prev = this._openPreemptByAgent.get(rid);
                if (prev && prev.end === null) {
                    prev.end = Math.max(eventTs, prev.start + 0.1);
                }
                const span = {
                    agent: rid,
                    reason,
                    start: eventTs,
                    end: null,
                    label: `[${rid}] PREEMPT (${reason})`,
                };
                this._pushSpan(this._preemptSpans, span);
                this._openPreemptByAgent.set(rid, span);
            } else {
                const open = this._openPreemptByAgent.get(rid);
                if (open && open.end === null) {
                    open.end = Math.max(eventTs, open.start + 0.1);
                    open.label = `[${rid}] PREEMPT (${(open.end - open.start).toFixed(2)}s, ${reason})`;
                    this._openPreemptByAgent.delete(rid);
                } else {
                    this._pushSpan(this._preemptSpans, {
                        agent: rid,
                        reason,
                        start: eventTs - 0.25,
                        end: eventTs,
                        label: `[${rid}] PREEMPT (${reason})`,
                    });
                }
            }
            this._pushLine(
                this._rightLines,
                `${formatTimestampMs(eventTs)}  [${rid}] RESIDENT ${value.phase} (${reason})`
            );
            this._pushTimelinePoint('calPreempt', {
                x: eventTs,
                y: 1,
                agent: rid,
                label: `[${rid}] RESIDENT ${value.phase} (${reason})`,
            });
            this._renderStream('ll-right-stream', this._rightLines);
            this._syncChart();
        }
    }

    /**
     * Handle `agentTaskResult` MQTT events (completion & fit metrics of local calibration).
     * @param {{ data: Object }} payload
     */
    handleTaskResult({ data }) {
        if (!data || typeof data !== 'object') return;
        const rid = data.rid;
        if (!rid || !this._isAgentInExperiment(rid)) return;
        const val = data.value || {};
        const taskName = val.task_name || val.name || 'LocalTask';
        const res = val.result || {};
        const peak = res.fitted_peak_mhz;
        const fwhm = res.fwhm_mhz;
        const fitSummary = peak !== undefined && peak !== null
            ? `peak=${peak}MHz fwhm=${fwhm ?? '?'}MHz`
            : 'done';
        const eventTs = typeof data.ts === 'number' ? data.ts : Date.now() / 1000;

        const openSpan = this._openCalByAgent.get(rid);
        if (openSpan && openSpan.end === null) {
            openSpan.end = Math.max(eventTs, openSpan.start + 0.15);
            openSpan.label = `[${rid}] ${taskName} (${(openSpan.end - openSpan.start).toFixed(2)}s) ${fitSummary}`;
            this._openCalByAgent.delete(rid);
        } else {
            this._pushSpan(this._calSpans, {
                agent: rid,
                task: taskName,
                start: eventTs - 0.8,
                end: eventTs,
                label: `[${rid}] DONE ${taskName} ${fitSummary}`,
            });
        }

        this._pushLine(this._rightLines, `${formatTimestampMs(eventTs)}  [${rid}] DONE  ${taskName} ${fitSummary}`);
        this._pushTimelinePoint('calEvents', {
            x: eventTs,
            y: 1,
            agent: rid,
            label: `[${rid}] DONE ${taskName} ${fitSummary}`,
        });
        this._renderStream('ll-right-stream', this._rightLines);
        this._syncChart();
    }

    /**
     * Handle `agentState` MQTT events (IN_SPEC / OUT_OF_SPEC transitions).
     * @param {{ rid: string, value: string, ts?: number }} payload
     */
    handleAgentState({ rid, value, ts }) {
        if (!rid || !this._isAgentInExperiment(rid)) return;
        const eventTs = typeof ts === 'number' ? ts : Date.now() / 1000;
        this._pushLine(this._rightLines, `${formatTimestampMs(eventTs)}  [${rid}] agentState -> ${value}`);
        this._pushTimelinePoint('agentStateChange', {
            x: eventTs,
            y: 0,
            label: `[${rid}] agentState -> ${value}`,
            state: value,
        });
        this._renderStream('ll-right-stream', this._rightLines);
        this._syncChart();
    }

    /**
     * Pause the currently selected (or specified) long-lived experiment.
     * @param {boolean} [yieldNodes=false]
     * @param {string|null} [expId=null]
     * @returns {Promise<Object|null>}
     */
    async pause(yieldNodes = false, expId = null) {
        const targetId = expId || this._selectedExpId;
        if (!targetId || !this._apiClient?.pauseExperiment) return null;

        try {
            const resp = await this._apiClient.pauseExperiment(targetId, { yieldNodes });
            const apiErr = getApiError(resp);
            if (apiErr) {
                showToast(`Pause failed: ${apiErr}`, 'danger');
                return resp;
            }
            const label = yieldNodes ? 'Pause + Yield' : 'Pause (exclusive)';
            if (targetId === this._selectedExpId) {
                const nowSec = Date.now() / 1000;
                this._statusOverride = 'PAUSED';
                if (!this._openPauseSpan) {
                    this._openPauseSpan = { start: nowSec, end: null, yielded: Boolean(yieldNodes) };
                    this._pushSpan(this._pauseSpans, this._openPauseSpan);
                } else {
                    this._openPauseSpan.yielded = Boolean(yieldNodes);
                }
                this._pushMeasurementBreak(nowSec);
                this._pushLine(this._leftLines, `${formatTimestampMs()}  >>> MANUAL PAUSE (${yieldNodes ? 'nodes yielded' : 'exclusive slots retained'})`);
                this._renderStream('ll-left-stream', this._leftLines);
                this._renderHeaderAndControls();
                this._syncChart();
            }
            showToast(`Experiment ${targetId.slice(-8)}: ${label}`, 'warning');
            if (this._onExperimentAction) {
                await this._onExperimentAction(targetId);
            }
            return resp;
        } catch (err) {
            showToast(`Pause failed: ${err?.message || err}`, 'danger');
            return null;
        }
    }

    /**
     * Resume the currently selected (or specified) long-lived experiment.
     * @param {string|null} [expId=null]
     * @returns {Promise<Object|null>}
     */
    async resume(expId = null) {
        const targetId = expId || this._selectedExpId;
        if (!targetId || !this._apiClient?.resumeExperiment) return null;

        try {
            const resp = await this._apiClient.resumeExperiment(targetId);
            const apiErr = getApiError(resp);
            if (apiErr) {
                showToast(`Resume failed: ${apiErr}`, 'danger');
                return resp;
            }
            const statusVal = resp?.status?.value || 'RUNNING';
            const statusMsg = resp?.status?.message || '';
            if (targetId === this._selectedExpId) {
                const nowSec = Date.now() / 1000;
                this._statusOverride = statusVal;
                if (statusVal === 'RUNNING' && this._openPauseSpan) {
                    this._openPauseSpan.end = Math.max(nowSec, this._openPauseSpan.start + 0.05);
                    this._openPauseSpan = null;
                }
                const detail = statusMsg ? ` (${statusMsg})` : '';
                this._pushLine(this._leftLines, `${formatTimestampMs()}  >>> MANUAL RESUME -> ${statusVal}${detail}`);
                this._renderStream('ll-left-stream', this._leftLines);
                this._renderHeaderAndControls();
                this._syncChart();
            }
            showToast(
                statusVal === 'PAUSED'
                    ? `Resume requested (${statusMsg || 'waiting for health recovery'})`
                    : `Experiment ${targetId.slice(-8)} resumed`,
                'success'
            );
            if (this._onExperimentAction) {
                await this._onExperimentAction(targetId);
            }
            return resp;
        } catch (err) {
            showToast(`Resume failed: ${err?.message || err}`, 'danger');
            return null;
        }
    }

    /**
     * Cancel the currently selected (or specified) long-lived experiment.
     * @param {string|null} [expId=null]
     * @returns {Promise<Object|null>}
     */
    async cancel(expId = null) {
        const targetId = expId || this._selectedExpId;
        if (!targetId || !this._apiClient?.cancelExperiment) return null;

        try {
            const resp = await this._apiClient.cancelExperiment(targetId);
            const code = resp?.status?.code;
            const val = String(resp?.status?.value || '').toUpperCase();
            if (code !== 1 && val !== 'CANCELLED') {
                const apiErr = getApiError(resp);
                if (apiErr) {
                    showToast(`Cancel failed: ${apiErr}`, 'danger');
                    return resp;
                }
            }
            if (targetId === this._selectedExpId) {
                const nowSec = Date.now() / 1000;
                this._statusOverride = 'CANCELLED';
                if (this._openPauseSpan) {
                    this._openPauseSpan.end = Math.max(nowSec, this._openPauseSpan.start + 0.05);
                    this._openPauseSpan = null;
                }
                this._pushLine(this._leftLines, `${formatTimestampMs()}  >>> EXPERIMENT CANCELLED`);
                this._renderStream('ll-left-stream', this._leftLines);
                this._renderHeaderAndControls();
                this._syncChart();
            }
            showToast(`Experiment ${targetId.slice(-8)} cancelled`, 'info');
            if (this._onExperimentAction) {
                await this._onExperimentAction(targetId);
            }
            return resp;
        } catch (err) {
            showToast(`Cancel failed: ${err?.message || err}`, 'danger');
            return null;
        }
    }

    /**
     * Inject a short one-shot EGP request to demonstrate exclusive reservation vs yielded pass-through.
     * @returns {Promise<Object|null>}
     */
    async injectShortEgp() {
        if (!this._apiClient?.postEgp) return null;
        const [src, dst] = this._resolveShortEgpPair();
        const eventTs = Date.now() / 1000;
        this._pushLine(this._rightLines, `${formatTimestampMs(eventTs)}  >>> Inject Short EGP (${src} -> ${dst})`);
        this._renderStream('ll-right-stream', this._rightLines);

        try {
            const resp = await this._apiClient.postEgp({
                src,
                dst,
                pairs: 1,
                bellState: '∣Φ+⟩',
                fidelity: 0.9,
                owner: this._getUsername() || undefined,
            });
            const statusVal = resp?.status?.value || 'UNKNOWN';
            const statusMsg = resp?.status?.message || resp?.status?.reason || resp?.reason || '';
            const doneTs = Date.now() / 1000;
            const detail = statusMsg ? ` (${statusMsg})` : '';
            this._pushLine(this._rightLines, `${formatTimestampMs(doneTs)}  Short EGP(${src}->${dst}) -> ${statusVal}${detail}`);

            const isOk = resp?.status?.code === 0 || statusVal === 'OK';
            this._pushTimelinePoint(isOk ? 'opsSuccess' : 'opsBlocked', {
                x: doneTs,
                y: 0,
                label: `Short EGP(${src}->${dst}) -> ${statusVal}${detail}`,
            });
            this._renderStream('ll-right-stream', this._rightLines);
            this._syncChart();

            if (isOk) {
                showToast(`Short EGP (${src} → ${dst}) succeeded: OK`, 'success');
            } else if (statusVal === 'RESOURCE_BUSY') {
                showToast(`Short EGP (${src} → ${dst}) blocked: RESOURCE_BUSY${detail}`, 'warning');
            } else {
                showToast(`Short EGP (${src} → ${dst}): ${statusVal}${detail}`, 'danger');
            }
            return resp;
        } catch (err) {
            const failTs = Date.now() / 1000;
            const msg = err?.message || String(err);
            this._pushLine(this._rightLines, `${formatTimestampMs(failTs)}  Short EGP(${src}->${dst}) -> ERROR (${msg})`);
            this._pushTimelinePoint('opsBlocked', {
                x: failTs,
                y: 0,
                label: `Short EGP(${src}->${dst}) -> ERROR (${msg})`,
            });
            this._renderStream('ll-right-stream', this._rightLines);
            this._syncChart();
            showToast(`Short EGP failed: ${msg}`, 'danger');
            return null;
        }
    }

    /**
     * Clear both live stream panes and timeline datasets.
     */
    clearStreams() {
        this._leftLines = [];
        this._rightLines = [];
        this._timelineSeries = this._emptyTimelineSeries();
        this._expBars = [];
        this._calSpans = [];
        this._openCalByAgent.clear();
        this._preemptSpans = [];
        this._openPreemptByAgent.clear();
        this._pauseSpans = [];
        this._openPauseSpan = null;
        this._barHitboxes = [];
        this._hoveredBar = null;
        this._hoverPos = null;
        this._measSeries = { primary: [], secondary: [] };
        this._measMode = null;
        this._measMeta = null;
        this._latestMeasText = null;
        this._renderStream('ll-left-stream', this._leftLines);
        this._renderStream('ll-right-stream', this._rightLines);
        this._syncChart();
    }

    /**
     * Initialize or resize the Chart.js timeline when the Experiments page becomes visible.
     */
    onPageShown() {
        if (this._chart) {
            if (typeof this._chart.resize === 'function') this._chart.resize();
        } else {
            this._initChart();
        }
        if (this._measChart) {
            if (typeof this._measChart.resize === 'function') this._measChart.resize();
        } else {
            this._initMeasurementChart();
        }
        this._syncChart();
    }

    /** @private */
    _ingestTick(tick, { ts, fromHistory = false } = {}) {
        const hasSeq = typeof tick.seq === 'number' && Number.isFinite(tick.seq);
        if (hasSeq) {
            if (this._seenSeqs.has(tick.seq)) return false;
            this._seenSeqs.add(tick.seq);
            this._lastSeq = Math.max(this._lastSeq, tick.seq);
        }

        const seq = tick.seq ?? '?';
        const status = String(tick.status || 'OK').toUpperCase();
        const eventTs = typeof ts === 'number' && Number.isFinite(ts)
            ? ts
            : (typeof tick.ts === 'number' ? tick.ts : Date.now() / 1000);

        this._lastTick = tick;
        if (!fromHistory) {
            this._lastLiveTickAt = Date.now();
            this._statusOverride = status === 'PAUSED' ? 'PAUSED' : 'RUNNING';
        }

        const ev = tick.evaluated || {};
        if (tick.summary && typeof tick.summary === 'object') {
            this._lastSummary = tick.summary;
        } else {
            const s = { ...this._lastSummary };
            if (status === 'OK' || status === 'DEGRADED') {
                s.ticks_completed = (s.ticks_completed || 0) + 1;
            } else if (status === 'PAUSED') {
                s.ticks_paused = (s.ticks_paused || 0) + 1;
            }
            if (typeof tick.slot_offset_ms === 'number') {
                s.max_slot_offset_ms = typeof s.max_slot_offset_ms === 'number'
                    ? Math.max(s.max_slot_offset_ms, tick.slot_offset_ms)
                    : tick.slot_offset_ms;
            }
            if (typeof ev.bell_pairs_generated === 'number') {
                s.total_bell_pairs = (s.total_bell_pairs || 0) + ev.bell_pairs_generated;
            }
            if (typeof ev.fidelity === 'number') {
                const count = (s._fidCount || 0) + 1;
                const sum = (s._fidSum || 0) + ev.fidelity;
                s._fidCount = count;
                s._fidSum = sum;
                s.mean_fidelity = sum / count;
            }
            if (typeof ev.photons_detected === 'number') {
                s.total_photons_detected = (s.total_photons_detected || 0) + ev.photons_detected;
            }
            this._lastSummary = s;
        }

        const jit = tick.slot_offset_ms;
        const jitStr = typeof jit === 'number' ? `jit=+${jit.toFixed(0)}ms` : '';
        let metricStr = '';
        if (
            'bell_pairs_generated' in ev ||
            'total_bell_pairs' in this._lastSummary ||
            this._lastSummary?.metrics?.bell_pairs_generated
        ) {
            const fid = typeof ev.fidelity === 'number' ? ev.fidelity.toFixed(2) : '0.00';
            metricStr = `pairs=${ev.bell_pairs_generated ?? 0} fid=${fid}`;
        } else if (
            'photons_detected' in ev ||
            'total_photons_detected' in this._lastSummary ||
            this._lastSummary?.metrics?.photons_detected
        ) {
            metricStr = `photons=${ev.photons_detected ?? 0}`;
        } else {
            const numEntries = Object.entries(ev).filter(
                ([, v]) => typeof v === 'number' && !Number.isNaN(v) && Number.isFinite(v)
            );
            if (numEntries.length > 0) {
                metricStr = numEntries
                    .slice(0, 2)
                    .map(([k, v]) => `${k}=${formatScalarMetric(v)}`)
                    .join(' ');
            }
        }

        const lineText = status === 'PAUSED'
            ? `#${String(seq).padStart(3, '0')} PAUSED (${tick.pause_reason || 'paused'})`
            : status === 'FAILED'
                ? `#${String(seq).padStart(3, '0')} FAILED (${tick.error || 'error'})`
                : `#${String(seq).padStart(3, '0')} ${status.padEnd(2, ' ')} ${jitStr.padEnd(10, ' ')} ${metricStr}`.trim();

        this._pushLine(this._leftLines, `${formatTimestampMs(eventTs)}  ${lineText}`);

        const seriesKey = status === 'PAUSED'
            ? 'ticksPaused'
            : (status === 'FAILED' ? 'ticksFailed' : (status === 'DEGRADED' ? 'ticksDegraded' : 'ticksOk'));
        this._pushTimelinePoint(seriesKey, {
            x: eventTs,
            y: 2,
            label: lineText,
        });

        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const rawSeqDur = exp?.long_lived_state?.seq_dur_sec ?? exp?.result?.lifecycle?.seq_dur_sec;
        const seqDur = (typeof rawSeqDur === 'number' && rawSeqDur > 0) ? rawSeqDur : 0.35;
        this._pushSpan(this._expBars, {
            seq,
            status,
            start: eventTs - seqDur,
            end: eventTs,
            label: lineText,
        });

        if (status === 'OK' || status === 'DEGRADED') {
            const meas = this._extractMeasurement(tick);
            if (meas) {
                this._measMode = meas.mode;
                this._measMeta = meas.mode === 'generic'
                    ? {
                        mode: meas.mode,
                        primaryKey: meas.primaryKey,
                        secondaryKey: meas.secondaryKey,
                        primaryLabel: meas.primaryLabel,
                        secondaryLabel: meas.secondaryLabel,
                        primaryBounded01: meas.primaryBounded01,
                    }
                    : { mode: meas.mode };
                this._latestMeasText = meas.summaryText;
                if (meas.primary !== null) {
                    this._pushSpan(this._measSeries.primary, {
                        x: eventTs,
                        y: meas.primary,
                        label: `#${seq} ${meas.summaryText}`,
                    });
                }
                if (meas.secondary !== null) {
                    this._pushSpan(this._measSeries.secondary, {
                        x: eventTs,
                        y: meas.secondary,
                        label: `#${seq} ${meas.summaryText}`,
                    });
                }
            }
        } else {
            this._pushMeasurementBreak(eventTs);
        }

        if (!fromHistory) {
            if (status === 'PAUSED' && !this._openPauseSpan) {
                const yielded = Boolean(exp?.long_lived_state?.yielded || exp?.result?.lifecycle?.yielded);
                this._openPauseSpan = { start: eventTs, end: null, yielded };
                this._pushSpan(this._pauseSpans, this._openPauseSpan);
            } else if ((status === 'OK' || status === 'DEGRADED') && this._openPauseSpan) {
                this._openPauseSpan.end = Math.max(eventTs, this._openPauseSpan.start + 0.05);
                this._openPauseSpan = null;
            }
        }
        return true;
    }

    /** @private */
    _isAgentInExperiment(agentId) {
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        if (!exp) return true;
        const nodes = new Set();
        const path = exp.parameters?.path;
        if (Array.isArray(path)) path.forEach(n => nodes.add(String(n)));
        const llAgents = exp.long_lived_state?.agents;
        if (Array.isArray(llAgents)) llAgents.forEach(n => nodes.add(String(n)));
        const reqNodes = exp.request?.payload?.nodes;
        if (Array.isArray(reqNodes)) reqNodes.forEach(n => nodes.add(String(n)));
        if (nodes.size === 0) return true;
        return nodes.has(String(agentId || ''));
    }

    /** @private */
    _isRelevantAgent(agentId) {
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const idStr = String(agentId || '');
        if (!exp) {
            if (this._endpointsOnly) {
                return !idStr.includes('SWITCH') && !idStr.includes('BSM') && !idStr.endsWith('-M');
            }
            return true;
        }
        if (this._endpointsOnly) {
            const reqNodes = Array.isArray(exp.request?.payload?.nodes) ? exp.request.payload.nodes.map(String) : [];
            if (reqNodes.length > 0) return reqNodes.includes(idStr);
            const llAgents = Array.isArray(exp.long_lived_state?.agents) ? exp.long_lived_state.agents.map(String) : [];
            if (llAgents.length > 0) return llAgents.includes(idStr);
            const pathEndpoints = (Array.isArray(exp.parameters?.path) ? exp.parameters.path : [])
                .map(String)
                .filter(n => !n.includes('SWITCH') && !n.includes('BSM') && !n.endsWith('-M'));
            if (pathEndpoints.length > 0) return pathEndpoints.includes(idStr);
        }
        const nodes = new Set();
        const path = exp.parameters?.path;
        if (Array.isArray(path)) path.forEach(n => nodes.add(String(n)));
        const llAgents = exp.long_lived_state?.agents;
        if (Array.isArray(llAgents)) llAgents.forEach(n => nodes.add(String(n)));
        const reqNodes = exp.request?.payload?.nodes;
        if (Array.isArray(reqNodes)) reqNodes.forEach(n => nodes.add(String(n)));
        if (nodes.size === 0) return true;
        return nodes.has(idStr);
    }

    /** @private */
    _resolveShortEgpPair() {
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const candidates = [];
        const addNode = (n) => {
            const id = String(n || '');
            if (!id || candidates.includes(id)) return;
            if (id.includes('SWITCH') || id.includes('BSM') || id.endsWith('-M')) return;
            candidates.push(id);
        };
        if (Array.isArray(exp?.request?.payload?.nodes)) {
            exp.request.payload.nodes.forEach(addNode);
        }
        if (Array.isArray(exp?.parameters?.path)) {
            exp.parameters.path.forEach(addNode);
        }
        if (candidates.length >= 2) {
            return [candidates[0], candidates[1]];
        }
        const liveNodes = this._getNodes ? (this._getNodes() || []) : [];
        const liveQNodes = [];
        const liveFallback = [];
        liveNodes.forEach(n => {
            const id = String(n?.systemSettings?.ID || n?.id || '').trim();
            const type = String(n?.systemSettings?.type || n?.type || '').trim();
            if (!id) return;
            if (type === 'QNode') {
                if (!liveQNodes.includes(id)) liveQNodes.push(id);
            } else if (!type && !id.includes('SWITCH') && !id.includes('BSM') && !id.endsWith('-M')) {
                if (!liveFallback.includes(id)) liveFallback.push(id);
            }
        });
        const pool = liveQNodes.length > 0 ? liveQNodes : liveFallback;
        if (candidates.length === 1) {
            const other = pool.find(id => id !== candidates[0])
                || (candidates[0] === 'LBNL-Q' ? 'UCB-Q' : 'LBNL-Q');
            return [other, candidates[0]];
        }
        if (pool.length >= 2) {
            return [pool[0], pool[1]];
        }
        return ['LBNL-Q', 'UCB-Q'];
    }

    /** @private */
    _getExpStatusValue(exp) {
        if (!exp) return 'IDLE';
        const base = String(exp.status?.value || exp.phase || 'UNKNOWN').toUpperCase();
        if (exp.id === this._selectedExpId && this._statusOverride && (base === 'RUNNING' || base === 'PAUSED')) {
            return this._statusOverride;
        }
        return base;
    }

    /** @private */
    _isExpActive(exp) {
        const s = this._getExpStatusValue(exp);
        return s === 'RUNNING' || s === 'PAUSED' || s === 'QUEUED';
    }

    /** @private */
    _pushSpan(buf, span) {
        buf.push(span);
        while (buf.length > MAX_TIMELINE_POINTS) {
            buf.shift();
        }
    }

    /** @private */
    _pushLine(buf, line) {
        buf.push(line);
        while (buf.length > MAX_STREAM_LINES) {
            buf.shift();
        }
    }

    /** @private */
    _pushTimelinePoint(seriesKey, pt) {
        const arr = this._timelineSeries[seriesKey];
        if (!arr) return;
        arr.push(pt);
        while (arr.length > MAX_TIMELINE_POINTS) {
            arr.shift();
        }
    }

    /** @private */
    _renderStream(elId, lines) {
        const el = typeof document !== 'undefined' ? document.getElementById(elId) : null;
        if (!el) return;
        el.textContent = lines.join('\n');
        el.scrollTop = el.scrollHeight;
    }

    /** @private */
    _renderHeaderAndControls() {
        if (typeof document === 'undefined') return;
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const status = exp ? this._getExpStatusValue(exp) : 'IDLE';
        const isRunning = status === 'RUNNING' || status === 'QUEUED';
        const isPaused = status === 'PAUSED';
        const isActive = isRunning || isPaused;

        const statusBadge = document.getElementById('ll-status-badge');
        if (statusBadge) {
            statusBadge.textContent = status;
            const bgClass = status === 'RUNNING'
                ? 'bg-primary'
                : (status === 'PAUSED'
                    ? 'bg-warning text-dark'
                    : (status === 'OK'
                        ? 'bg-success'
                        : (status === 'FAILED' ? 'bg-danger' : 'bg-secondary')));
            statusBadge.className = `badge ${bgClass}`;
        }

        const modeBadge = document.getElementById('ll-mode-badge');
        if (modeBadge) {
            const sched = exp?.parameters?.schedule;
            const mode = exp?.long_lived_state?.execution_mode || exp?.result?.lifecycle?.execution_mode || sched?.execution_mode || exp?.request?.payload?.expType || '—';
            const dt = sched?.interval_sec ? ` · Δt=${sched.interval_sec}s` : '';
            modeBadge.textContent = exp ? `${mode}${dt}` : 'no active selection';
        }

        const nodesBadge = document.getElementById('ll-nodes-badge');
        if (nodesBadge) {
            const path = exp?.parameters?.path;
            nodesBadge.textContent = Array.isArray(path) && path.length > 0 ? path.join(' → ') : '—';
        }

        const setDisabled = (id, disabled) => {
            const btn = document.getElementById(id);
            if (btn) btn.disabled = Boolean(disabled);
        };
        setDisabled('ll-btn-pause', !exp || !isRunning);
        setDisabled('ll-btn-yield', !exp || !isActive);
        setDisabled('ll-btn-resume', !exp || !isPaused);
        setDisabled('ll-btn-cancel', !exp || !isActive);
    }

    /** @private */
    _renderKpis() {
        if (typeof document === 'undefined') return;
        const s = this._lastSummary || {};
        const setTxt = (id, txt) => {
            const el = document.getElementById(id);
            if (el) el.textContent = txt;
        };

        setTxt('ll-kpi-ticks', String(s.ticks_completed ?? 0));
        setTxt('ll-kpi-paused', String(s.ticks_paused ?? 0));
        const maxJit = typeof s.max_slot_offset_ms === 'number' ? `${s.max_slot_offset_ms.toFixed(1)} ms` : '—';
        setTxt('ll-kpi-jitter', maxJit);
        const pausedSec = typeof s.total_paused_sec === 'number' ? `${s.total_paused_sec.toFixed(1)} s` : '0.0 s';
        setTxt('ll-kpi-paused-sec', pausedSec);

        const metrics = s.metrics || {};
        const totalPairs = s.total_bell_pairs ?? metrics.bell_pairs_generated?.sum;
        const meanFid = s.mean_fidelity ?? metrics.fidelity?.mean;
        const totalPhotons = s.total_photons_detected ?? metrics.photons_detected?.sum;

        if (totalPairs !== undefined && totalPairs !== null) {
            const fid = typeof meanFid === 'number' ? meanFid.toFixed(3) : '0.000';
            setTxt('ll-kpi-metric', `pairs=${totalPairs} · mean fid=${fid}`);
        } else if (totalPhotons !== undefined && totalPhotons !== null) {
            setTxt('ll-kpi-metric', `photons=${totalPhotons}`);
        } else {
            const fallbackEntries = Object.entries(metrics)
                .filter(([, m]) => m && typeof m === 'object' && ('mean' in m || 'sum' in m))
                .slice(0, 2);
            if (fallbackEntries.length > 0) {
                const text = fallbackEntries
                    .map(([k, m]) => {
                        const raw = typeof m.mean === 'number' ? m.mean : m.sum;
                        return `${k}=${formatScalarMetric(raw)}`;
                    })
                    .join(' · ');
                setTxt('ll-kpi-metric', text);
            } else if (this._latestMeasText) {
                setTxt('ll-kpi-metric', this._latestMeasText);
            } else {
                setTxt('ll-kpi-metric', '—');
            }
        }
    }

    /** @private */
    _initChart() {
        if (typeof Chart === 'undefined' || typeof document === 'undefined') return;
        const canvas = document.getElementById('ll-timeline-chart');
        const ctx = canvas?.getContext?.('2d');
        if (!ctx) return;

        const panel = this;
        const interleavingOverlayPlugin = {
            id: 'longLivedInterleavingOverlay',
            beforeDatasetsDraw(chart) {
                panel._drawInterleavingOverlay(chart);
            },
            afterEvent(chart, args) {
                const evt = args?.event;
                if (!evt) return;
                if (evt.type === 'mouseout' || !args.inChartArea) {
                    panel._hoverPos = null;
                    if (panel._hoveredBar) {
                        panel._hoveredBar = null;
                        if (chart.canvas?.style) chart.canvas.style.cursor = '';
                        args.changed = true;
                    }
                    return;
                }
                if (evt.type === 'mousemove' || evt.type === 'click') {
                    panel._hoverPos = { x: evt.x, y: evt.y };
                    const activeEls = typeof chart.getActiveElements === 'function' ? chart.getActiveElements() : [];
                    const prevId = panel._hoveredBar?.id || null;
                    const nextHover = activeEls.length > 0 ? null : panel.findBarAtPixel(evt.x, evt.y);
                    panel._hoveredBar = nextHover;
                    if (chart.canvas?.style) {
                        chart.canvas.style.cursor = nextHover ? 'pointer' : '';
                    }
                    if ((nextHover?.id || null) !== prevId || nextHover) {
                        args.changed = true;
                    }
                }
            },
            afterDraw(chart) {
                panel._drawBarTooltip(chart);
            },
        };

        this._chart = new Chart(ctx, {
            type: 'scatter',
            data: {
                datasets: [
                    { label: 'Tick OK', data: [], backgroundColor: '#198754', borderColor: '#198754', borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, pointStyle: 'rect' },
                    { label: 'Tick Degraded', data: [], backgroundColor: '#fd7e14', borderColor: '#fd7e14', borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, pointStyle: 'rect' },
                    { label: 'Tick Paused', data: [], backgroundColor: '#ffc107', borderColor: '#856404', borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, pointStyle: 'rect' },
                    { label: 'Tick Failed', data: [], backgroundColor: '#dc3545', borderColor: '#dc3545', borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, pointStyle: 'rect' },
                    { label: 'Local Cal Task', data: [], backgroundColor: '#0d6efd', borderColor: '#0d6efd', borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, pointStyle: 'rect' },
                    { label: 'Resident Preempt', data: [], backgroundColor: '#6f42c1', borderColor: '#6f42c1', borderWidth: 1, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, pointStyle: 'rect' },
                    { label: 'Short Op OK', data: [], backgroundColor: '#20c997', borderColor: '#20c997', borderWidth: 2, pointRadius: 7, pointStyle: 'star' },
                    { label: 'Short Op Busy', data: [], backgroundColor: '#dc3545', borderColor: '#dc3545', borderWidth: 1, pointRadius: 6, pointStyle: 'rectRot' },
                    { label: 'Agent State', data: [], backgroundColor: '#6c757d', borderColor: '#6c757d', borderWidth: 1, pointRadius: 4, pointStyle: 'circle' },
                ],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                scales: {
                    x: {
                        type: 'linear',
                        ticks: {
                            maxTicksLimit: 8,
                            callback: (val) => {
                                const d = new Date(Number(val) * 1000);
                                return d.toLocaleTimeString([], { hour12: false });
                            },
                        },
                    },
                    y: {
                        min: -0.5,
                        max: 2.5,
                        ticks: {
                            stepSize: 1,
                            callback: (val) => ({ 2: 'Exp Ticks', 1: 'Local Cal', 0: 'Ops / State' }[val] ?? ''),
                        },
                    },
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        labels: { usePointStyle: true, boxWidth: 10, boxHeight: 10, pointStyleWidth: 14, padding: 10, font: { size: 11 } },
                    },
                    tooltip: {
                        callbacks: {
                            label: (ctxItem) => ctxItem.raw?.label || ctxItem.dataset.label,
                        },
                    },
                },
            },
            plugins: [interleavingOverlayPlugin],
        });
    }

    /**
     * Compute clamped swimlane bars, pause bands, preemption bridges, and cadence guidelines
     * within `[windowStart, windowEnd]`.
     * @param {number} windowStart
     * @param {number} windowEnd
     * @returns {Object}
     */
    getInterleavingSpans(windowStart, windowEnd) {
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const isActive = Boolean(exp && this._isExpActive(exp));
        const modeStr = String(
            exp?.long_lived_state?.execution_mode ||
            exp?.result?.lifecycle?.execution_mode ||
            exp?.parameters?.schedule?.execution_mode ||
            exp?.request?.payload?.expType ||
            ''
        ).toLowerCase();
        const expName = String(exp?.parameters?.exp_name || '').toLowerCase();
        const isResident = modeStr.includes('resident') || expName.includes('resident');

        const nowSec = Date.now() / 1000;
        const maxTickEnd = this._expBars.length > 0 ? this._expBars[this._expBars.length - 1].end : windowEnd;
        const activeNow = (isActive && Math.abs(nowSec - windowEnd) < 300) ? Math.min(windowEnd, nowSec) : Math.min(windowEnd, maxTickEnd);

        const clampOverlapping = (list, defaultEnd) => {
            const out = [];
            list.forEach((item) => {
                const rawEnd = item.end !== null && item.end !== undefined ? item.end : defaultEnd;
                if (rawEnd < windowStart || item.start > windowEnd) return;
                out.push({
                    ...item,
                    inProgress: item.end === null || item.end === undefined,
                    visStart: Math.max(windowStart, item.start),
                    visEnd: Math.min(windowEnd, Math.max(item.start, rawEnd)),
                });
            });
            return out;
        };

        const expBars = clampOverlapping(this._expBars, activeNow);
        const cadenceLines = expBars.map((b) => ({ ts: b.end, seq: b.seq, status: b.status }));

        const filteredCals = this._calSpans.filter((s) => this._isRelevantAgent(s.agent));
        const calDefaultEnd = (Math.abs(nowSec - windowEnd) < 300) ? Math.min(windowEnd, nowSec) : windowEnd;
        const calBarsRaw = clampOverlapping(filteredCals, calDefaultEnd);
        const agentNames = Array.from(new Set(calBarsRaw.map((c) => c.agent))).sort();
        const subCount = Math.max(1, agentNames.length);
        const calBars = calBarsRaw.map((c) => ({
            ...c,
            subIndex: agentNames.indexOf(c.agent),
            subCount,
        }));

        const filteredPreempts = this._preemptSpans.filter((s) => this._isRelevantAgent(s.agent));
        const preemptBars = clampOverlapping(filteredPreempts, calDefaultEnd);
        const pauseBands = clampOverlapping(this._pauseSpans, activeNow);

        return {
            expBars,
            calBars,
            preemptBars,
            pauseBands,
            cadenceLines,
            isResident,
            activeEnd: activeNow,
        };
    }

    /** @private */
    _drawInterleavingOverlay(chart) {
        const ctx = chart?.ctx;
        const area = chart?.chartArea;
        const xScale = chart?.scales?.x;
        const yScale = chart?.scales?.y;
        if (!ctx || !area || !xScale || !yScale) return;

        const wStart = Number(xScale.min);
        const wEnd = Number(xScale.max);
        if (!Number.isFinite(wStart) || !Number.isFinite(wEnd) || wEnd <= wStart) return;

        const spans = this.getInterleavingSpans(wStart, wEnd);
        const yExpTop = yScale.getPixelForValue(2.45);
        const yExpMid = yScale.getPixelForValue(2);
        const yDiv1 = yScale.getPixelForValue(1.5);
        const yCalTop = yScale.getPixelForValue(1.42);
        const yCalBot = yScale.getPixelForValue(0.58);
        const yDiv2 = yScale.getPixelForValue(0.5);
        const yOpsBot = yScale.getPixelForValue(-0.45);
        const hitboxes = [];
        const fmtSpanDetail = (start, end, inProgress) => {
            if (inProgress || end === null || end === undefined) {
                return `${formatTimestampMs(start)} · in progress`;
            }
            const dur = Math.max(0, end - start);
            return `${formatTimestampMs(start)} → ${formatTimestampMs(end)} (${dur.toFixed(2)}s)`;
        };

        ctx.save();
        ctx.beginPath();
        ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
        ctx.clip();

        // 1. Alternating swimlane backgrounds & dividers
        ctx.fillStyle = 'rgba(25, 135, 84, 0.05)';
        ctx.fillRect(area.left, yExpTop, area.right - area.left, yDiv1 - yExpTop);
        ctx.fillStyle = 'rgba(13, 110, 253, 0.05)';
        ctx.fillRect(area.left, yDiv1, area.right - area.left, yDiv2 - yDiv1);
        ctx.fillStyle = 'rgba(108, 117, 125, 0.04)';
        ctx.fillRect(area.left, yDiv2, area.right - area.left, yOpsBot - yDiv2);

        ctx.strokeStyle = 'rgba(0, 0, 0, 0.12)';
        ctx.lineWidth = 1;
        [yDiv1, yDiv2].forEach((yLine) => {
            ctx.beginPath();
            ctx.moveTo(area.left, yLine);
            ctx.lineTo(area.right, yLine);
            ctx.stroke();
        });

        // 2. Vertical cadence guidelines across Exp Ticks and Local Cal lanes
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        spans.cadenceLines.forEach((line) => {
            const px = xScale.getPixelForValue(line.ts);
            ctx.strokeStyle = line.status === 'PAUSED'
                ? 'rgba(255, 193, 7, 0.38)'
                : (line.status === 'FAILED' ? 'rgba(220, 53, 69, 0.35)' : 'rgba(25, 135, 84, 0.25)');
            ctx.beginPath();
            ctx.moveTo(px, yExpTop);
            ctx.lineTo(px, yDiv2);
            ctx.stroke();
        });
        ctx.restore();

        // 3. Paused bands on Exp Ticks lane
        spans.pauseBands.forEach((band, idx) => {
            const x1 = xScale.getPixelForValue(band.visStart);
            const x2 = Math.max(x1 + 4, xScale.getPixelForValue(band.visEnd));
            ctx.fillStyle = band.yielded ? 'rgba(13, 202, 240, 0.16)' : 'rgba(255, 193, 7, 0.20)';
            ctx.fillRect(x1, yExpTop, x2 - x1, yDiv1 - yExpTop);
            if (x2 - x1 >= 34) {
                ctx.fillStyle = band.yielded ? '#055160' : '#664d03';
                ctx.font = 'bold 10px sans-serif';
                ctx.fillText(band.yielded ? 'PAUSED · YIELDED' : 'PAUSED', x1 + 4, yExpTop + 12);
            }
            hitboxes.push({
                kind: 'pause',
                id: `pause:${band.start}:${idx}`,
                x1,
                y1: yExpTop,
                x2,
                y2: yDiv1,
                color: band.yielded ? '#0dcaf0' : '#ffc107',
                title: band.yielded ? 'Experiment PAUSED · Nodes Yielded' : 'Experiment PAUSED',
                detail: fmtSpanDetail(band.start, band.end, band.inProgress),
            });
        });

        // 4. Local Calibration gap highlights + per-agent sub-lane bars
        const agentPalette = LOCAL_CAL_AGENT_PALETTE;
        const totalCalH = Math.max(12, yCalBot - yCalTop);
        spans.calBars.forEach((bar, idx) => {
            const x1 = xScale.getPixelForValue(bar.visStart);
            const x2 = Math.max(x1 + 6, xScale.getPixelForValue(bar.visEnd));
            // Subtle vertical column bridging into Exp Ticks to show gap fit
            ctx.fillStyle = 'rgba(13, 110, 253, 0.08)';
            ctx.fillRect(x1, yExpTop, x2 - x1, yDiv2 - yExpTop);

            const rowH = totalCalH / Math.max(1, bar.subCount);
            const pad = Math.min(3, rowH * 0.15);
            const topY = yCalTop + bar.subIndex * rowH + pad;
            const rectH = Math.max(6, rowH - pad * 2);
            const color = agentPalette[bar.subIndex % agentPalette.length];

            ctx.fillStyle = bar.inProgress ? 'rgba(13, 110, 253, 0.45)' : color;
            ctx.fillRect(x1, topY, x2 - x1, rectH);
            if (bar.inProgress) {
                ctx.save();
                ctx.setLineDash([3, 2]);
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.5;
                ctx.strokeRect(x1, topY, x2 - x1, rectH);
                ctx.restore();
            }
            if (x2 - x1 >= 26 && rectH >= 10) {
                ctx.fillStyle = bar.inProgress ? '#084298' : '#ffffff';
                ctx.font = 'bold 9px sans-serif';
                ctx.fillText(bar.agent, x1 + 3, topY + rectH * 0.72);
            }
            hitboxes.push({
                kind: 'cal',
                id: `cal:${bar.agent}:${bar.start}:${idx}`,
                x1,
                y1: topY,
                x2,
                y2: topY + rectH,
                color,
                title: bar.label || `[${bar.agent}] ${bar.task || 'LocalTask'}`,
                detail: fmtSpanDetail(bar.start, bar.end, bar.inProgress),
            });
        });

        // 5. Resident preemption bridges connecting Local Cal and Exp Ticks
        spans.preemptBars.forEach((p, idx) => {
            const x1 = xScale.getPixelForValue(p.visStart);
            const x2 = Math.max(x1 + 5, xScale.getPixelForValue(p.visEnd));
            ctx.fillStyle = 'rgba(111, 66, 193, 0.24)';
            ctx.fillRect(x1, yExpTop, x2 - x1, yCalBot - yExpTop);
            ctx.strokeStyle = '#6f42c1';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x1, yExpTop + 1, x2 - x1, yCalBot - yExpTop - 2);
            hitboxes.push({
                kind: 'preempt',
                id: `preempt:${p.agent}:${p.start}:${idx}`,
                x1,
                y1: yExpTop,
                x2,
                y2: yCalBot,
                color: '#6f42c1',
                title: p.label || `[${p.agent}] PREEMPT (${p.reason || 'cal'})`,
                detail: fmtSpanDetail(p.start, p.end, p.inProgress),
            });
        });

        // 6. Experiment execution blocks / resident active ribbon
        if (spans.isResident && spans.expBars.length > 0) {
            const rStart = xScale.getPixelForValue(Math.max(wStart, spans.expBars[0].visStart));
            const rEnd = Math.max(rStart + 6, xScale.getPixelForValue(spans.activeEnd));
            ctx.fillStyle = 'rgba(25, 135, 84, 0.26)';
            ctx.fillRect(rStart, yExpMid - 8, rEnd - rStart, 16);
        }
        spans.expBars.forEach((bar, idx) => {
            const x2 = xScale.getPixelForValue(bar.visEnd);
            const x1 = Math.min(x2 - 7, xScale.getPixelForValue(bar.visStart));
            const w = Math.max(7, x2 - x1);
            const barH = 16;
            const topY = yExpMid - barH / 2;
            const color = bar.status === 'PAUSED'
                ? '#ffc107'
                : (bar.status === 'FAILED'
                    ? '#dc3545'
                    : (bar.status === 'DEGRADED' ? '#fd7e14' : '#198754'));
            ctx.fillStyle = bar.status === 'PAUSED'
                ? 'rgba(255, 193, 7, 0.85)'
                : (bar.status === 'FAILED'
                    ? 'rgba(220, 53, 69, 0.88)'
                    : (bar.status === 'DEGRADED' ? 'rgba(253, 126, 20, 0.88)' : 'rgba(25, 135, 84, 0.82)'));
            ctx.fillRect(x1, topY, w, barH);
            if (w >= 20) {
                ctx.fillStyle = bar.status === 'PAUSED' ? '#212529' : '#ffffff';
                ctx.font = 'bold 9px sans-serif';
                ctx.fillText(`#${bar.seq}`, x1 + 3, topY + 11);
            }
            hitboxes.push({
                kind: 'exp',
                id: `exp:${bar.seq}:${bar.start}:${idx}`,
                x1,
                y1: topY,
                x2: x1 + w,
                y2: topY + barH,
                color,
                title: bar.label || `Tick #${bar.seq} ${bar.status}`,
                detail: fmtSpanDetail(bar.start, bar.end, bar.inProgress),
            });
        });

        this._barHitboxes = hitboxes;
        this._hoveredBar = this._hoverPos ? this.findBarAtPixel(this._hoverPos.x, this._hoverPos.y) : null;

        ctx.restore();
    }

    /**
     * Find the topmost Gantt lane bar containing pixel coordinates `(px, py)`.
     * @param {number} px
     * @param {number} py
     * @returns {Object|null}
     */
    findBarAtPixel(px, py) {
        if (!Number.isFinite(px) || !Number.isFinite(py) || !Array.isArray(this._barHitboxes)) {
            return null;
        }
        for (let i = this._barHitboxes.length - 1; i >= 0; i--) {
            const b = this._barHitboxes[i];
            const padY = b.kind === 'exp' ? 2 : 0;
            if (px >= b.x1 - 1 && px <= b.x2 + 1 && py >= b.y1 - padY && py <= b.y2 + padY) {
                return b;
            }
        }
        return null;
    }

    /** @private */
    _drawBarTooltip(chart) {
        const bar = this._hoveredBar;
        const ctx = chart?.ctx;
        const area = chart?.chartArea;
        if (!bar || !ctx) return;

        ctx.save();
        if (bar.kind !== 'pause' && area) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
            ctx.clip();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 2;
            ctx.strokeRect(bar.x1, bar.y1, Math.max(1, bar.x2 - bar.x1), Math.max(1, bar.y2 - bar.y1));
            ctx.strokeStyle = bar.color || '#212529';
            ctx.lineWidth = 1;
            ctx.strokeRect(bar.x1 - 1, bar.y1 - 1, Math.max(3, bar.x2 - bar.x1 + 2), Math.max(3, bar.y2 - bar.y1 + 2));
            ctx.restore();
        }

        const title = String(bar.title || '');
        const detail = String(bar.detail || '');
        const padX = 8;
        const padY = 6;
        const swatchSize = 8;
        const gapX = 6;
        const measure = (text, font) => {
            ctx.font = font;
            return typeof ctx.measureText === 'function' ? ctx.measureText(text).width : text.length * 6;
        };
        const titleW = measure(title, 'bold 11px sans-serif');
        const detailW = detail ? measure(detail, '10px sans-serif') : 0;
        const boxW = Math.ceil(Math.max(titleW + swatchSize + gapX, detailW) + padX * 2);
        const boxH = detail ? 38 : 24;

        const chartW = chart.width || area?.right || 600;
        const chartH = chart.height || area?.bottom || 260;
        const anchorX = (bar.x1 + bar.x2) / 2;
        let boxX = Math.round(anchorX - boxW / 2);
        boxX = Math.max(6, Math.min(chartW - boxW - 6, boxX));

        let boxY = Math.round(bar.y1 - boxH - 8);
        if (boxY < 6) {
            boxY = Math.round(bar.y2 + 8);
        }
        boxY = Math.max(6, Math.min(chartH - boxH - 6, boxY));

        ctx.fillStyle = 'rgba(24, 28, 36, 0.92)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
        ctx.lineWidth = 1;
        if (typeof ctx.roundRect === 'function') {
            ctx.beginPath();
            ctx.roundRect(boxX, boxY, boxW, boxH, 4);
            ctx.fill();
            ctx.stroke();
        } else {
            ctx.fillRect(boxX, boxY, boxW, boxH);
            ctx.strokeRect(boxX, boxY, boxW, boxH);
        }

        ctx.fillStyle = bar.color || '#0d6efd';
        ctx.fillRect(boxX + padX, boxY + padY + 2, swatchSize, swatchSize);

        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px sans-serif';
        ctx.fillText(title, boxX + padX + swatchSize + gapX, boxY + padY + 10);

        if (detail) {
            ctx.fillStyle = '#ced4da';
            ctx.font = '10px sans-serif';
            ctx.fillText(detail, boxX + padX, boxY + padY + 24);
        }
        ctx.restore();
    }

    /**
     * Advance the Chart.js sliding x-axis window while active or local events are flowing.
     */
    refreshTimelineWindow() {
        if (!this._chart) return;
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        if ((exp && this._isExpActive(exp)) || this._hasRecentLocalEvents()) {
            this._syncChart();
        }
    }

    /** @private */
    _hasRecentLocalEvents() {
        const nowSec = Date.now() / 1000;
        for (const key of ['calEvents', 'calPreempt', 'opsSuccess', 'opsBlocked', 'agentStateChange']) {
            const arr = this._timelineSeries[key];
            if (arr && arr.length > 0 && (nowSec - arr[arr.length - 1].x) <= this._windowSec) {
                return true;
            }
        }
        return false;
    }

    /** @private */
    _syncChart() {
        if (!this._chart || !this._chart.data?.datasets) return;
        const ds = this._chart.data.datasets;
        const order = [
            'ticksOk', 'ticksDegraded', 'ticksPaused', 'ticksFailed',
            'calEvents', 'calPreempt', 'opsSuccess', 'opsBlocked', 'agentStateChange',
        ];

        let maxTs = null;
        order.forEach((key) => {
            const arr = this._timelineSeries[key] || [];
            if (arr.length > 0) {
                const tailX = arr[arr.length - 1].x;
                if (typeof tailX === 'number' && Number.isFinite(tailX)) {
                    maxTs = maxTs === null ? tailX : Math.max(maxTs, tailX);
                }
            }
        });

        const nowSec = Date.now() / 1000;
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const isActive = Boolean(exp && this._isExpActive(exp));

        let windowEnd;
        if (maxTs === null) {
            windowEnd = nowSec + 1;
        } else if ((isActive || !exp) && Math.abs(nowSec - maxTs) < 300) {
            windowEnd = Math.max(maxTs, nowSec) + 1;
        } else {
            windowEnd = maxTs + 1;
        }
        const windowStart = windowEnd - this._windowSec;

        if (this._chart.options?.scales?.x) {
            this._chart.options.scales.x.min = windowStart;
            this._chart.options.scales.x.max = windowEnd;
        }

        order.forEach((key, idx) => {
            if (ds[idx]) {
                let arr = this._timelineSeries[key] || [];
                if (key === 'calEvents' || key === 'calPreempt' || key === 'agentStateChange') {
                    arr = arr.filter(pt => !pt.agent || this._isRelevantAgent(pt.agent));
                }
                ds[idx].data = arr.filter(pt => pt.x >= windowStart && pt.x <= windowEnd);
            }
        });
        if (typeof this._chart.update === 'function') {
            this._chart.update('none');
        }
        this._syncMeasurementChart(windowStart, windowEnd);
    }

    /** @private */
    _extractMeasurement(tick) {
        const ev = tick?.evaluated || {};
        const s = this._lastSummary || {};
        if ('fidelity' in ev || 'bell_pairs_generated' in ev || s.metrics?.bell_pairs_generated || 'total_bell_pairs' in s) {
            const fid = typeof ev.fidelity === 'number' ? ev.fidelity : null;
            const pairs = typeof ev.bell_pairs_generated === 'number' ? ev.bell_pairs_generated : null;
            const rate = typeof ev.heralding_rate_hz === 'number' ? ev.heralding_rate_hz : null;
            const parts = [];
            if (fid !== null) parts.push(`fid=${fid.toFixed(3)}`);
            if (pairs !== null) parts.push(`${pairs} pairs/tick`);
            if (rate !== null) parts.push(`${rate.toFixed(1)} Hz`);
            return {
                mode: 'entanglement',
                primary: fid,
                secondary: pairs,
                summaryText: parts.join(' · ') || 'entanglement',
            };
        }
        if ('visibility' in ev || 'total_coincidences' in ev || s.metrics?.visibility || 'mean_visibility' in s) {
            const vis = typeof ev.visibility === 'number' ? ev.visibility : null;
            const coinc = typeof ev.total_coincidences === 'number'
                ? ev.total_coincidences
                : (typeof ev.coincidence_rate_hz === 'number' ? ev.coincidence_rate_hz : null);
            const parts = [];
            if (vis !== null) parts.push(`vis=${vis.toFixed(3)}`);
            if (coinc !== null) parts.push(`${coinc} coinc`);
            return {
                mode: 'bsm',
                primary: vis,
                secondary: coinc,
                summaryText: parts.join(' · ') || 'bsm',
            };
        }
        if (
            'photons_detected' in ev ||
            'mean_count_rate_hz' in ev ||
            'collection_efficiency' in ev ||
            s.metrics?.photons_detected ||
            'total_photons_detected' in s
        ) {
            const photons = typeof ev.photons_detected === 'number' ? ev.photons_detected : null;
            const rate = typeof ev.mean_count_rate_hz === 'number'
                ? ev.mean_count_rate_hz
                : (typeof ev.collection_efficiency === 'number' ? ev.collection_efficiency : null);
            const parts = [];
            if (photons !== null) parts.push(`photons=${photons}`);
            if (typeof ev.mean_count_rate_hz === 'number') parts.push(`${ev.mean_count_rate_hz.toFixed(1)} Hz`);
            else if (typeof ev.collection_efficiency === 'number') parts.push(`eff=${ev.collection_efficiency.toFixed(3)}`);
            return {
                mode: 'photons',
                primary: photons,
                secondary: rate,
                summaryText: parts.join(' · ') || 'photons',
            };
        }

        const numericEntries = Object.entries(ev).filter(
            ([, v]) => typeof v === 'number' && Number.isFinite(v)
        );
        if (numericEntries.length === 0) {
            return null;
        }

        let primaryKey = this._measMeta?.mode === 'generic' ? this._measMeta.primaryKey : null;
        let secondaryKey = this._measMeta?.mode === 'generic' ? this._measMeta.secondaryKey : null;
        if (!primaryKey || !(primaryKey in ev) || typeof ev[primaryKey] !== 'number') {
            primaryKey = numericEntries[0][0];
        }
        if (secondaryKey && (!(secondaryKey in ev) || typeof ev[secondaryKey] !== 'number')) {
            secondaryKey = null;
        }
        if (!secondaryKey) {
            const second = numericEntries.find(([k]) => k !== primaryKey);
            secondaryKey = second ? second[0] : null;
        }

        const primary = typeof ev[primaryKey] === 'number' ? ev[primaryKey] : null;
        const secondary = secondaryKey && typeof ev[secondaryKey] === 'number' ? ev[secondaryKey] : null;
        const primaryLabel = formatMetricLabel(primaryKey);
        const secondaryLabel = secondaryKey ? formatMetricLabel(secondaryKey) : null;
        const prevBounded = this._measMeta?.mode === 'generic' && this._measMeta.primaryKey === primaryKey
            ? this._measMeta.primaryBounded01
            : false;
        const primaryBounded01 = Boolean(
            prevBounded || (
                primary !== null &&
                primary >= 0 &&
                primary <= 1 &&
                /fidelity|visibility|efficiency|qber|ratio|prob/i.test(primaryKey)
            )
        );

        const parts = [];
        if (primary !== null) parts.push(`${primaryKey}=${formatScalarMetric(primary)}`);
        if (secondaryKey && secondary !== null) parts.push(`${secondaryKey}=${formatScalarMetric(secondary)}`);

        return {
            mode: 'generic',
            primary,
            secondary,
            primaryKey,
            secondaryKey,
            primaryLabel,
            secondaryLabel,
            primaryBounded01,
            summaryText: parts.join(' · ') || 'custom',
        };
    }

    /** @private */
    _pushMeasurementBreak(ts) {
        const eventTs = typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now() / 1000;
        const pTail = this._measSeries.primary[this._measSeries.primary.length - 1];
        if (!pTail || pTail.y !== null) {
            this._pushSpan(this._measSeries.primary, { x: eventTs, y: null });
        }
        const sTail = this._measSeries.secondary[this._measSeries.secondary.length - 1];
        if (!sTail || sTail.y !== null) {
            this._pushSpan(this._measSeries.secondary, { x: eventTs, y: null });
        }
    }

    /**
     * Compute visible measurement chart series with automatic gap breaks across pauses.
     * @param {number} windowStart
     * @param {number} windowEnd
     * @returns {Object}
     */
    getMeasurementPlotData(windowStart, windowEnd) {
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const intervalSec = Number(exp?.long_lived_state?.interval_sec ?? exp?.parameters?.schedule?.interval_sec ?? 2.0);
        const gapThreshold = Math.max((Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec : 2.0) * 1.75, 3.5);

        const buildSeries = (raw) => {
            const visible = (raw || []).filter(pt => pt.x >= windowStart && pt.x <= windowEnd);
            const out = [];
            let prevValid = null;
            visible.forEach((pt) => {
                if (pt.y === null || pt.y === undefined) {
                    if (out.length > 0 && out[out.length - 1].y !== null) {
                        out.push({ x: pt.x, y: null });
                    }
                    prevValid = null;
                    return;
                }
                if (prevValid && (pt.x - prevValid.x) > gapThreshold) {
                    out.push({ x: prevValid.x + 0.01, y: null });
                }
                out.push(pt);
                prevValid = pt;
            });
            return out;
        };

        const mode = this._measMode || 'entanglement';
        let primaryLabel = 'Fidelity';
        let secondaryLabel = 'Bell Pairs / Tick';
        let primaryMin = 0;
        let primaryMax = 1.05;
        if (mode === 'photons') {
            primaryLabel = 'Photons / Tick';
            secondaryLabel = 'Count Rate / Eff.';
            primaryMin = 0;
            primaryMax = undefined;
        } else if (mode === 'bsm') {
            primaryLabel = 'Visibility';
            secondaryLabel = 'Coincidences';
            primaryMin = 0;
            primaryMax = 1.05;
        } else if (mode === 'generic' && this._measMeta) {
            primaryLabel = this._measMeta.primaryLabel || 'Measurement';
            secondaryLabel = this._measMeta.secondaryLabel || 'Secondary';
            primaryMin = 0;
            primaryMax = this._measMeta.primaryBounded01 ? 1.05 : undefined;
        }

        return {
            mode,
            primaryLabel,
            secondaryLabel,
            primaryMin,
            primaryMax,
            primary: buildSeries(this._measSeries.primary),
            secondary: buildSeries(this._measSeries.secondary),
        };
    }

    /** @private */
    _initMeasurementChart() {
        if (typeof Chart === 'undefined' || typeof document === 'undefined') return;
        const canvas = document.getElementById('ll-measurement-chart');
        const ctx = canvas?.getContext?.('2d');
        if (!ctx) return;

        const panel = this;
        const measOverlayPlugin = {
            id: 'longLivedMeasurementOverlay',
            beforeDatasetsDraw(chart) {
                panel._drawMeasurementOverlay(chart);
            },
        };

        this._measChart = new Chart(ctx, {
            type: 'line',
            data: {
                datasets: [
                    {
                        label: 'Fidelity',
                        data: [],
                        yAxisID: 'y',
                        borderColor: '#198754',
                        backgroundColor: 'rgba(25, 135, 84, 0.14)',
                        borderWidth: 2,
                        pointRadius: 3.5,
                        tension: 0.15,
                        spanGaps: false,
                    },
                    {
                        label: 'Bell Pairs / Tick',
                        data: [],
                        yAxisID: 'y1',
                        borderColor: '#0d6efd',
                        backgroundColor: 'rgba(13, 110, 253, 0.12)',
                        borderWidth: 1.5,
                        pointRadius: 3,
                        tension: 0.15,
                        spanGaps: false,
                    },
                ],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: false,
                scales: {
                    x: {
                        type: 'linear',
                        ticks: {
                            maxTicksLimit: 8,
                            callback: (val) => {
                                const d = new Date(Number(val) * 1000);
                                return d.toLocaleTimeString([], { hour12: false });
                            },
                        },
                    },
                    y: {
                        type: 'linear',
                        position: 'left',
                        min: 0,
                        max: 1.05,
                        title: { display: true, text: 'Fidelity' },
                    },
                    y1: {
                        type: 'linear',
                        position: 'right',
                        min: 0,
                        grid: { drawOnChartArea: false },
                        title: { display: true, text: 'Bell Pairs / Tick' },
                    },
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        labels: { boxWidth: 12, padding: 8, font: { size: 11 } },
                    },
                    tooltip: {
                        callbacks: {
                            label: (ctxItem) => ctxItem.raw?.label || `${ctxItem.dataset.label}: ${ctxItem.parsed?.y}`,
                        },
                    },
                },
            },
            plugins: [measOverlayPlugin],
        });
    }

    /** @private */
    _drawMeasurementOverlay(chart) {
        const ctx = chart?.ctx;
        const area = chart?.chartArea;
        const xScale = chart?.scales?.x;
        if (!ctx || !area || !xScale) return;

        const wStart = Number(xScale.min);
        const wEnd = Number(xScale.max);
        if (!Number.isFinite(wStart) || !Number.isFinite(wEnd) || wEnd <= wStart) return;

        const spans = this.getInterleavingSpans(wStart, wEnd);
        ctx.save();
        ctx.beginPath();
        ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
        ctx.clip();

        spans.pauseBands.forEach((band) => {
            const x1 = xScale.getPixelForValue(band.visStart);
            const x2 = Math.max(x1 + 4, xScale.getPixelForValue(band.visEnd));
            ctx.fillStyle = band.yielded ? 'rgba(13, 202, 240, 0.16)' : 'rgba(255, 193, 7, 0.22)';
            ctx.fillRect(x1, area.top, x2 - x1, area.bottom - area.top);
            if (x2 - x1 >= 34) {
                ctx.fillStyle = band.yielded ? '#055160' : '#664d03';
                ctx.font = 'bold 10px sans-serif';
                ctx.fillText(band.yielded ? 'PAUSED · YIELDED' : 'PAUSED', x1 + 4, area.top + 13);
            }
        });

        spans.preemptBars.forEach((p) => {
            const x1 = xScale.getPixelForValue(p.visStart);
            const x2 = Math.max(x1 + 4, xScale.getPixelForValue(p.visEnd));
            ctx.fillStyle = 'rgba(111, 66, 193, 0.16)';
            ctx.fillRect(x1, area.top, x2 - x1, area.bottom - area.top);
            if (x2 - x1 >= 38) {
                ctx.fillStyle = '#432874';
                ctx.font = 'bold 9px sans-serif';
                ctx.fillText('PREEMPTED', x1 + 3, area.top + 13);
            }
        });

        ctx.restore();
    }

    /** @private */
    _syncMeasurementChart(windowStart, windowEnd) {
        const exp = this._selectedExpId ? this._experimentsById.get(this._selectedExpId) : null;
        const status = exp ? this._getExpStatusValue(exp) : 'IDLE';
        const badge = typeof document !== 'undefined' ? document.getElementById('ll-meas-live-badge') : null;
        if (badge) {
            if (status === 'PAUSED') {
                badge.textContent = 'PAUSED — measurement halted';
                badge.className = 'badge bg-warning text-dark';
            } else if (this._latestMeasText) {
                badge.textContent = this._latestMeasText;
                badge.className = status === 'RUNNING' ? 'badge bg-success' : 'badge bg-secondary';
            } else {
                badge.textContent = 'Waiting for measurements...';
                badge.className = 'badge bg-secondary';
            }
        }

        if (!this._measChart || !this._measChart.data?.datasets) return;
        const plot = this.getMeasurementPlotData(windowStart, windowEnd);
        const hasSecondary = plot.secondary.some(pt => pt.y !== null && pt.y !== undefined);
        const ds = this._measChart.data.datasets;
        if (ds[0]) {
            ds[0].label = plot.primaryLabel;
            ds[0].data = plot.primary;
        }
        if (ds[1]) {
            ds[1].label = plot.secondaryLabel;
            ds[1].data = plot.secondary;
            ds[1].hidden = !hasSecondary;
        }

        const scales = this._measChart.options?.scales;
        if (scales?.x) {
            scales.x.min = windowStart;
            scales.x.max = windowEnd;
        }
        if (scales?.y) {
            scales.y.min = plot.primaryMin;
            scales.y.max = plot.primaryMax;
            if (scales.y.title) scales.y.title.text = plot.primaryLabel;
        }
        if (scales?.y1) {
            scales.y1.display = hasSecondary;
            if (scales.y1.title) {
                scales.y1.title.text = plot.secondaryLabel;
            }
        }

        if (typeof this._measChart.update === 'function') {
            this._measChart.update('none');
        }
    }
}
