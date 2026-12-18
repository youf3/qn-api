import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../../static/js/core/EventBus.js';
import { ApiClient } from '../../static/js/core/ApiClient.js';
import { MqttClient } from '../../static/js/core/MqttClient.js';
import { ExperimentTable } from '../../static/js/components/ExperimentTable.js';
import { ExperimentModal } from '../../static/js/components/modals/ExperimentModal.js';
import { LongLivedModal } from '../../static/js/components/modals/LongLivedModal.js';
import {
    LongLivedPanel,
    LOCAL_CAL_AGENT_PALETTE,
    MAX_STREAM_LINES,
    MAX_TIMELINE_POINTS,
    TIMELINE_WINDOW_SEC,
    formatMetricLabel,
    isLongLivedExperiment,
} from '../../static/js/components/LongLivedPanel.js';

function createMockElement(tag = 'div', id = '') {
    const el = {
        tagName: tag.toUpperCase(),
        id,
        _innerHTML: '',
        get innerHTML() { return this._innerHTML; },
        set innerHTML(val) {
            this._innerHTML = val;
            if (val === '') this.children = [];
            // Parse <button ... data-action="..."> elements lightly when rendered via template literals
            this._parsedButtons = [];
            this._parsedModalButtons = [];
            if (typeof val === 'string' && val.includes('exp-action-btn')) {
                const regex = /data-action="([^"]+)"/g;
                let match;
                while ((match = regex.exec(val)) !== null) {
                    const b = createMockElement('button');
                    b.attributes['data-action'] = match[1];
                    this._parsedButtons.push(b);
                }
            }
            if (typeof val === 'string' && val.includes('exp-modal-action')) {
                const regex = /exp-modal-action[^>]*data-action="([^"]+)"/g;
                let match;
                while ((match = regex.exec(val)) !== null) {
                    const b = createMockElement('button');
                    b.attributes['data-action'] = match[1];
                    this._parsedModalButtons.push(b);
                }
            }
        },
        textContent: '',
        value: '',
        checked: false,
        disabled: false,
        scrollTop: 0,
        scrollHeight: 200,
        style: {},
        className: '',
        attributes: {},
        children: [],
        listeners: {},
        _parsedButtons: [],
        _parsedModalButtons: [],
        classList: {
            _set: new Set(),
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            contains(c) { return this._set.has(c); },
        },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k]; },
        appendChild(child) {
            this.children.push(child);
            if (child.tagName === 'OPTION' && this.tagName === 'SELECT' && !this.value) {
                this.value = child.value;
            }
            return child;
        },
        addEventListener(ev, fn) { this.listeners[ev] = fn; },
        querySelector(sel) {
            if (sel === '.info-icon') {
                if (!this._infoIcon) this._infoIcon = createMockElement('span');
                return this._infoIcon;
            }
            return null;
        },
        querySelectorAll(sel) {
            if (sel === '.exp-action-btn') {
                return this._parsedButtons;
            }
            if (sel === '.exp-modal-action') {
                return this._parsedModalButtons;
            }
            return [];
        },
    };
    return el;
}

function setupMockEnv(ids = []) {
    const registry = {};
    ids.forEach(([id, tag]) => {
        registry[id] = createMockElement(tag || 'div', id);
    });
    const toasts = [];
    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origBootstrap = globalThis.bootstrap;
    const origChart = globalThis.Chart;
    const origFetch = globalThis.fetch;

    globalThis.document = {
        getElementById(id) {
            return registry[id] || null;
        },
        createElement(tag) {
            return createMockElement(tag);
        },
        querySelector() {
            return null;
        },
    };
    globalThis.window = {
        location: { origin: 'http://localhost:8081', hostname: 'localhost' },
        app: { username: 'alice' },
    };
    const modalInstance = {
        shown: false,
        hidden: false,
        show() { this.shown = true; this.hidden = false; },
        hide() { this.hidden = true; this.shown = false; },
    };
    class MockBootstrapModal {
        constructor() { return modalInstance; }
        static getOrCreateInstance() { return modalInstance; }
        static getInstance() { return modalInstance; }
    }
    globalThis.bootstrap = {
        Modal: MockBootstrapModal,
        Toast: {
            getOrCreateInstance(el) {
                return {
                    show() {
                        toasts.push(registry.apiToastBody?.innerHTML || el?.innerHTML || '');
                    },
                };
            },
        },
    };

    const cleanup = () => {
        globalThis.document = origDocument;
        globalThis.window = origWindow;
        globalThis.bootstrap = origBootstrap;
        globalThis.Chart = origChart;
        globalThis.fetch = origFetch;
    };

    return { registry, toasts, modalInstance, cleanup };
}

test('MqttClient routes experimentTick events to mqtt:experiment:tick', () => {
    const bus = new EventBus();
    const mqtt = new MqttClient(bus, 'localhost', 8080);
    const received = [];
    bus.on('mqtt:experiment:tick', (payload) => received.push(payload));

    mqtt._onMessage({
        topic: 'monitor',
        payloadString: JSON.stringify({
            eventType: 'experimentTick',
            rid: 'exp-ll-1',
            ts: 1700000010.5,
            value: { seq: 3, status: 'OK', slot_offset_ms: 1.8, evaluated: { bell_pairs_generated: 1 } },
        }),
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].rid, 'exp-ll-1');
    assert.equal(received[0].ts, 1700000010.5);
    assert.equal(received[0].value.seq, 3);
    assert.equal(received[0].raw.eventType, 'experimentTick');
});

test('ApiClient formats long-lived submit, query, pause/yield, resume, cancel, and ticks calls', async () => {
    const env = setupMockEnv();
    const calls = [];
    globalThis.fetch = async (url, options = {}) => {
        calls.push({ url, options });
        return {
            ok: true,
            status: 200,
            json: async () => ({ status: { code: 0, value: 'OK' }, ticks: [] }),
        };
    };

    try {
        const api = new ApiClient('api');
        await api.postLongLived({
            nodes: ['LBNL-Q', 'UCB-Q'],
            exp_type: 'entanglement',
            owner: 'alice',
            pairs: 1,
            bell_state: '∣Φ+⟩',
            fidelity: 0.9,
            schedule: { duration_sec: 90, interval_sec: 2.0, on_out_of_spec: 'pause' },
        });
        await api.pauseExperiment('exp-1', { yieldNodes: true });
        await api.pauseExperiment('exp-1');
        await api.resumeExperiment('exp-1');
        await api.cancelExperiment('exp-1');
        await api.getExperimentTicks('exp-1', { limit: 25, offset: 5, since_seq: 10 });

        assert.equal(calls.length, 6);

        const u0 = new URL(calls[0].url);
        assert.equal(u0.pathname, '/api/longlived');
        assert.deepEqual(u0.searchParams.getAll('nodes'), ['LBNL-Q', 'UCB-Q']);
        assert.equal(u0.searchParams.get('exp_type'), 'entanglement');
        assert.equal(u0.searchParams.get('owner'), 'alice');
        assert.equal(calls[0].options.method, 'POST');
        assert.deepEqual(JSON.parse(calls[0].options.body), {
            duration_sec: 90,
            interval_sec: 2.0,
            on_out_of_spec: 'pause',
        });

        const u1 = new URL(calls[1].url);
        assert.equal(u1.pathname, '/api/experiments/exp-1/pause');
        assert.equal(u1.searchParams.get('yield_nodes'), 'true');

        const u2 = new URL(calls[2].url);
        assert.equal(u2.pathname, '/api/experiments/exp-1/pause');
        assert.equal(u2.searchParams.has('yield_nodes'), false);

        assert.equal(new URL(calls[3].url).pathname, '/api/experiments/exp-1/resume');
        assert.equal(new URL(calls[4].url).pathname, '/api/experiments/exp-1/cancel');

        const u5 = new URL(calls[5].url);
        assert.equal(u5.pathname, '/api/experiments/exp-1/ticks');
        assert.equal(u5.searchParams.get('limit'), '25');
        assert.equal(u5.searchParams.get('offset'), '5');
        assert.equal(u5.searchParams.get('since_seq'), '10');
    } finally {
        env.cleanup();
    }
});

test('ExperimentTable renders inline controls only for long-lived rows and keeps exact status markup', () => {
    const env = setupMockEnv([['exp-table-body', 'tbody']]);
    try {
        const actions = [];
        const table = new ExperimentTable('exp-table-body', {
            onPause: (e) => actions.push(['pause', e.id]),
            onPauseYield: (e) => actions.push(['yield', e.id]),
            onResume: (e) => actions.push(['resume', e.id]),
            onCancel: (e) => actions.push(['cancel', e.id]),
            onMonitor: (e) => actions.push(['monitor', e.id]),
        });

        const llRunning = {
            id: 'll-run-0001',
            type: 'experiment',
            created_at: 1700000200,
            parameters: {
                exp_name: 'Long-Lived Entanglement',
                path: ['LBNL-Q', 'UCB-Q'],
                schedule: { duration_sec: 90, interval_sec: 2 },
            },
            status: { code: 8, value: 'RUNNING' },
        };
        const llPaused = {
            id: 'll-pause-0002',
            type: 'experiment',
            created_at: 1700000150,
            parameters: { exp_name: 'Long-Lived Shared Resident', path: ['UCB-Q'] },
            long_lived_state: { active: true, yielded: false },
            status: { code: 9, value: 'PAUSED' },
        };
        const regularEgp = {
            id: 'egp-0003',
            type: 'experiment',
            created_at: 1700000100,
            parameters: { exp_name: 'Entanglement Generation', path: ['LBNL-Q', 'UCB-Q'] },
            status: { code: 0, value: 'OK' },
        };

        assert.equal(isLongLivedExperiment(llRunning), true);
        assert.equal(isLongLivedExperiment(llPaused), true);
        assert.equal(isLongLivedExperiment(regularEgp), false);

        table.render([llRunning, llPaused, regularEgp], true);
        const rows = env.registry['exp-table-body'].children;
        assert.equal(rows.length, 3);

        // Preserve exact status <td> markup required by regression checks
        assert.match(rows[0].innerHTML, /<td class="text-primary fw-bold">RUNNING<\/td>/);
        assert.match(rows[1].innerHTML, /<td class="text-warning fw-bold">PAUSED<\/td>/);
        assert.match(rows[2].innerHTML, /<td class="">OK<\/td>/);

        // Running long-lived has Pause, Yield, Cancel, Monitor
        const runBtns = rows[0].querySelectorAll('.exp-action-btn').map(b => b.getAttribute('data-action'));
        assert.deepEqual(runBtns, ['pause', 'pause-yield', 'cancel', 'monitor']);

        // Paused (unyielded) long-lived has Resume, Yield, Cancel, Monitor
        const pauseBtns = rows[1].querySelectorAll('.exp-action-btn').map(b => b.getAttribute('data-action'));
        assert.deepEqual(pauseBtns, ['resume', 'pause-yield', 'cancel', 'monitor']);

        // Regular EGP has no long-lived action buttons
        assert.equal(rows[2].querySelectorAll('.exp-action-btn').length, 0);

        // Click handlers invoke the right callbacks
        rows[0].querySelectorAll('.exp-action-btn')[1].onclick({});
        rows[1].querySelectorAll('.exp-action-btn')[0].onclick({});
        assert.deepEqual(actions, [['yield', 'll-run-0001'], ['resume', 'll-pause-0002']]);
    } finally {
        env.cleanup();
    }
});

test('LongLivedModal applies presets, validates inputs, shows inline errors on rejection, and calls onSubmitted on RUNNING', async () => {
    const env = setupMockEnv([
        ['LongLivedModal', 'div'],
        ['llModalError', 'div'],
        ['llExpType', 'select'],
        ['llExpTypeHelp', 'div'],
        ['llNode1', 'select'],
        ['llNode2', 'select'],
        ['llNode2Group', 'div'],
        ['llNode3', 'select'],
        ['llNode3Group', 'div'],
        ['llEntanglementFields', 'div'],
        ['llPairs', 'input'],
        ['llBellState', 'select'],
        ['llFidelity', 'input'],
        ['llRate', 'input'],
        ['llRateGroup', 'div'],
        ['llDuration', 'input'],
        ['llInterval', 'input'],
        ['llMaxIter', 'input'],
        ['llOnOutOfSpec', 'select'],
        ['llPauseExtends', 'input'],
        ['llYieldOnPause', 'input'],
        ['llTickTtl', 'input'],
        ['apiToast', 'div'],
        ['apiToastBody', 'div'],
    ]);

    try {
        const calls = [];
        const submitted = [];
        let nextResp = {
            status: { code: 4, value: 'RESOURCE_BUSY', message: 'Mutual gap violation: cal=1.0s > exp_gap=0.5s' },
        };
        const mockApi = {
            async postLongLived(payload) {
                calls.push(payload);
                return nextResp;
            },
        };

        const modal = new LongLivedModal('LongLivedModal', {
            apiClient: mockApi,
            getUsername: () => 'alice',
            onSubmitted: (data, payload) => submitted.push({ data, payload }),
        });

        modal.populateNodes([
            { systemSettings: { ID: 'LBNL-Q', type: 'QNode' } },
            { systemSettings: { ID: 'UCB-Q', type: 'QNode' } },
            { systemSettings: { ID: 'LBNL-BSM', type: 'BSMNode' } },
        ]);

        // Test burst preset payload
        modal.open('burst');
        const burstPayload = modal.buildRequestPayload();
        assert.equal(burstPayload.exp_type, 'entanglement');
        assert.deepEqual(burstPayload.nodes, ['LBNL-Q', 'UCB-Q']);
        assert.equal(burstPayload.pairs, 1);
        assert.equal(burstPayload.bell_state, '∣Φ+⟩');
        assert.equal(burstPayload.fidelity, 0.9);
        assert.equal(burstPayload.schedule.duration_sec, 90);
        assert.equal(burstPayload.schedule.interval_sec, 2);
        assert.equal('sequence_duration_sec' in burstPayload, false);

        // Selecting shared_entanglement shows Node 2 & entanglement fields and builds valid payload
        env.registry.llExpType.value = 'shared_entanglement';
        modal.onExpTypeChange();
        assert.equal(env.registry.llNode2Group.classList.contains('d-none'), false);
        assert.equal(env.registry.llEntanglementFields.classList.contains('d-none'), false);
        const sharedEgpPayload = modal.buildRequestPayload();
        assert.equal(sharedEgpPayload.exp_type, 'shared_entanglement');
        assert.deepEqual(sharedEgpPayload.nodes, ['LBNL-Q', 'UCB-Q']);
        assert.equal(sharedEgpPayload.pairs, 1);
        assert.equal(sharedEgpPayload.bell_state, '∣Φ+⟩');
        assert.equal(sharedEgpPayload.fidelity, 0.9);
        modal.open('burst');

        // Rejection stays open and sets inline #llModalError
        await modal.submit();
        assert.equal(calls.length, 1);
        assert.equal(submitted.length, 0);
        assert.match(env.registry.llModalError.textContent, /RESOURCE_BUSY/);
        assert.equal(env.registry.llModalError.classList.contains('d-none'), false);

        // Test resident preset + acceptance
        modal.applyPreset('resident');
        assert.equal(env.registry.llEntanglementFields.classList.contains('d-none'), true);
        assert.equal(env.registry.llRateGroup.classList.contains('d-none'), false);
        const resPayload = modal.buildRequestPayload();
        assert.equal(resPayload.exp_type, 'shared_resident');
        assert.deepEqual(resPayload.nodes, ['UCB-Q']);
        assert.equal(resPayload.rate, 10);

        nextResp = { status: { code: 8, value: 'RUNNING' }, rid: 'll-resident-99' };
        await modal.submit();
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].data.rid, 'll-resident-99');
        assert.equal(env.modalInstance.hidden, true);
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel ingests interleaved ticks and local calibrations, enforces bounds, and drives control actions', async () => {
    const env = setupMockEnv([
        ['ll-exp-select', 'select'],
        ['ll-status-badge', 'span'],
        ['ll-mode-badge', 'span'],
        ['ll-nodes-badge', 'span'],
        ['ll-btn-pause', 'button'],
        ['ll-btn-yield', 'button'],
        ['ll-btn-resume', 'button'],
        ['ll-btn-cancel', 'button'],
        ['ll-btn-egp', 'button'],
        ['ll-kpi-ticks', 'span'],
        ['ll-kpi-paused', 'span'],
        ['ll-kpi-jitter', 'span'],
        ['ll-kpi-paused-sec', 'span'],
        ['ll-kpi-metric', 'span'],
        ['ll-left-stream', 'pre'],
        ['ll-right-stream', 'pre'],
        ['ll-timeline-chart', 'canvas'],
        ['apiToast', 'div'],
        ['apiToastBody', 'div'],
    ]);

    // Attach lightweight 2d context + Mock Chart
    env.registry['ll-timeline-chart'].getContext = () => ({});
    let chartUpdates = 0;
    globalThis.Chart = class MockChart {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.data = cfg.data;
            this.options = cfg.options;
        }
        update() { chartUpdates += 1; }
        resize() {}
    };

    try {
        const apiLog = [];
        let egpCode = 4;
        let egpValue = 'RESOURCE_BUSY';
        const mockApi = {
            async getExperimentTicks(expId) {
                apiLog.push(['ticks', expId]);
                return { ticks: [] };
            },
            async pauseExperiment(expId, opts) {
                apiLog.push(['pause', expId, opts]);
                return { status: { code: 9, value: 'PAUSED' } };
            },
            async resumeExperiment(expId) {
                apiLog.push(['resume', expId]);
                return { status: { code: 8, value: 'RUNNING' } };
            },
            async cancelExperiment(expId) {
                apiLog.push(['cancel', expId]);
                return { status: { code: 1, value: 'CANCELLED' } };
            },
            async postEgp(params) {
                apiLog.push(['egp', params]);
                return egpCode === 0
                    ? { status: { code: egpCode, value: egpValue } }
                    : { status: { code: egpCode, value: egpValue, reason: 'slot locked by long-lived' } };
            },
        };

        const refreshed = [];
        const panel = new LongLivedPanel({
            apiClient: mockApi,
            getUsername: () => 'alice',
            onExperimentAction: (id) => refreshed.push(id),
        });
        panel.onPageShown();

        panel.syncExperiments([{
            id: 'exp-demo-12345678',
            type: 'experiment',
            created_at: 1700000000,
            parameters: {
                exp_name: 'Long-Lived Entanglement',
                path: ['LBNL-Q', 'LBNL-SWITCH', 'UCB-Q'],
                schedule: { duration_sec: 90, interval_sec: 2.0 },
            },
            long_lived_state: { execution_mode: 'periodic_burst' },
            status: { code: 8, value: 'RUNNING' },
        }]);

        // Live tick arrives
        panel.handleTick({
            rid: 'exp-demo-12345678',
            ts: 1700000002,
            value: {
                seq: 0,
                status: 'OK',
                slot_offset_ms: 1.5,
                evaluated: { bell_pairs_generated: 1, fidelity: 0.94 },
                summary: {
                    ticks_completed: 1,
                    ticks_paused: 0,
                    max_slot_offset_ms: 1.5,
                    total_paused_sec: 0,
                    total_bell_pairs: 1,
                    mean_fidelity: 0.94,
                },
            },
        });
        assert.match(env.registry['ll-left-stream'].textContent, /#000 OK\s+jit=\+2ms\s+pairs=1 fid=0\.94/);
        assert.equal(env.registry['ll-kpi-ticks'].textContent, '1');
        assert.equal(env.registry['ll-kpi-metric'].textContent, 'pairs=1 · mean fid=0.940');

        // Interleaved local calibration + resident preempt + state change events
        panel.handleTaskUpdate({ rid: 'LBNL-Q', value: 'Cal397Freq', ts: 1700000003 });
        panel.handleTaskPhase({ rid: 'UCB-Q', value: { phase: 'preempt_enter', reason: 'Cal397Freq' }, ts: 1700000003.2 });
        panel.handleTaskResult({
            data: { rid: 'LBNL-Q', ts: 1700000004, value: { task_name: 'Cal397Freq', result: { fitted_peak_mhz: 12.3, fwhm_mhz: 2.1 } } },
        });
        panel.handleAgentState({ rid: 'LBNL-Q', value: 'IN_SPEC', ts: 1700000004.1 });

        const rightText = env.registry['ll-right-stream'].textContent;
        assert.match(rightText, /\[LBNL-Q\] START Cal397Freq/);
        assert.match(rightText, /\[UCB-Q\] RESIDENT preempt_enter \(Cal397Freq\)/);
        assert.match(rightText, /\[LBNL-Q\] DONE  Cal397Freq peak=12\.3MHz fwhm=2\.1MHz/);
        assert.match(rightText, /\[LBNL-Q\] agentState -> IN_SPEC/);

        // Exclusive pause -> short EGP blocked -> Yield pause -> short EGP OK -> Resume -> Cancel
        await panel.pause(false);
        assert.equal(env.registry['ll-status-badge'].textContent, 'PAUSED');
        await panel.injectShortEgp();
        assert.match(env.registry['ll-right-stream'].textContent, /RESOURCE_BUSY \(slot locked by long-lived\)/);

        await panel.pause(true);
        egpCode = 0;
        egpValue = 'OK';
        await panel.injectShortEgp();
        assert.match(env.registry['ll-right-stream'].textContent, /-> OK/);

        await panel.resume();
        assert.equal(env.registry['ll-status-badge'].textContent, 'RUNNING');
        await panel.cancel();
        assert.equal(env.registry['ll-status-badge'].textContent, 'CANCELLED');
        assert.equal(refreshed.length, 4);
        assert.ok(chartUpdates > 0);

        // Buffer bounds verification under high-rate event bursts
        for (let i = 1; i <= 200; i++) {
            panel.handleTick({
                rid: 'exp-demo-12345678',
                ts: 1700000010 + i,
                value: { seq: i, status: 'OK', slot_offset_ms: 0.5, evaluated: { bell_pairs_generated: 1, fidelity: 0.9 } },
            });
        }
        assert.equal(panel._leftLines.length, MAX_STREAM_LINES);
        assert.equal(panel._timelineSeries.ticksOk.length, MAX_TIMELINE_POINTS);
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel renders nested summary.metrics KPIs, preserves ticks on re-select, and deduplicates polled ticks', async () => {
    const env = setupMockEnv([
        ['ll-exp-select', 'select'],
        ['ll-status-badge', 'span'],
        ['ll-mode-badge', 'span'],
        ['ll-nodes-badge', 'span'],
        ['ll-btn-pause', 'button'],
        ['ll-btn-yield', 'button'],
        ['ll-btn-resume', 'button'],
        ['ll-btn-cancel', 'button'],
        ['ll-kpi-ticks', 'span'],
        ['ll-kpi-paused', 'span'],
        ['ll-kpi-jitter', 'span'],
        ['ll-kpi-paused-sec', 'span'],
        ['ll-kpi-metric', 'span'],
        ['ll-left-stream', 'pre'],
    ]);

    try {
        const polledCalls = [];
        let polledTicks = [];
        const extraTick = {
            seq: 1,
            ts: 1700000102,
            status: 'OK',
            slot_offset_ms: 1.4,
            evaluated: { bell_pairs_generated: 10, fidelity: 0.935 },
        };
        const mockApi = {
            async getExperimentTicks(expId, opts) {
                polledCalls.push({ expId, opts });
                return { ticks: polledTicks };
            },
        };

        const panel = new LongLivedPanel({ apiClient: mockApi });
        panel.syncExperiments([{
            id: 'exp-nested-1',
            type: 'experiment',
            created_at: 1700000100,
            parameters: { exp_name: 'Long-Lived Entanglement', path: ['LBNL-Q', 'UCB-Q'] },
            status: { code: 8, value: 'RUNNING' },
        }]);
        await new Promise(r => setTimeout(r, 0));

        // Live tick with qn-server nested summary.metrics schema
        panel.handleTick({
            rid: 'exp-nested-1',
            ts: 1700000100,
            value: {
                seq: 0,
                status: 'OK',
                slot_offset_ms: 1.2,
                evaluated: { bell_pairs_generated: 10, fidelity: 0.935 },
                summary: {
                    ticks_completed: 1,
                    ticks_paused: 0,
                    max_slot_offset_ms: 1.2,
                    total_paused_sec: 0,
                    metrics: {
                        bell_pairs_generated: { count: 1, sum: 10 },
                        fidelity: { count: 1, mean: 0.935 },
                    },
                },
            },
        });
        assert.equal(env.registry['ll-kpi-metric'].textContent, 'pairs=10 · mean fid=0.935');

        // Re-selecting same experiment without force preserves existing line and does not duplicate seq 0
        await panel.selectExperiment('exp-nested-1', { fetchHistory: false, pinned: false });
        assert.equal(panel._leftLines.length, 1);

        // Fallback poll while MQTT disconnected fetches unseen seq 1 without duplicating seq 0
        polledTicks = [
            {
                seq: 0,
                ts: 1700000100,
                status: 'OK',
                slot_offset_ms: 1.2,
                evaluated: { bell_pairs_generated: 10, fidelity: 0.935 },
            },
            extraTick,
        ];
        panel.setMqttConnected(false);
        await panel.pollActiveTicks();
        assert.equal(panel._leftLines.length, 2);
        assert.match(env.registry['ll-left-stream'].textContent, /#000 OK/);
        assert.match(env.registry['ll-left-stream'].textContent, /#001 OK/);
        assert.equal(polledCalls[polledCalls.length - 1].opts.since_seq, 0);

        // Duplicate live arrival for seq 1 is ignored
        panel.handleTick({
            rid: 'exp-nested-1',
            ts: 1700000102,
            value: extraTick,
        });
        assert.equal(panel._leftLines.length, 2);
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel timeline x-axis flows as a fixed sliding window and filters out older points', () => {
    const env = setupMockEnv([
        ['ll-timeline-chart', 'canvas'],
        ['ll-left-stream', 'pre'],
    ]);
    env.registry['ll-timeline-chart'].getContext = () => ({});
    globalThis.Chart = class MockChart {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.data = cfg.data;
            this.options = cfg.options;
        }
        update() {}
        resize() {}
    };

    try {
        const panel = new LongLivedPanel();
        panel.onPageShown();

        assert.equal(panel._chart.options.plugins.legend.labels.usePointStyle, true);
        const barLabels = new Set(['Tick OK', 'Tick Degraded', 'Tick Paused', 'Tick Failed', 'Local Cal Task', 'Resident Preempt']);
        for (const ds of panel._chart.data.datasets) {
            assert.ok(ds.pointStyle, `dataset ${ds.label} must define pointStyle`);
            assert.ok(ds.borderColor, `dataset ${ds.label} must define borderColor`);
            if (barLabels.has(ds.label)) {
                assert.equal(ds.pointRadius, 0, `bar dataset ${ds.label} should hide scatter point`);
                assert.equal(ds.pointHoverRadius, 0, `bar dataset ${ds.label} should disable scatter hover point`);
                assert.equal(ds.pointHitRadius, 0, `bar dataset ${ds.label} should disable scatter point hitbox`);
                assert.equal(ds.pointStyle, 'rect', `bar dataset ${ds.label} legend should use rect`);
            } else {
                assert.ok(ds.pointRadius > 0, `point dataset ${ds.label} should render scatter marker`);
                if (ds.pointStyle === 'star') {
                    assert.equal(ds.borderColor, ds.backgroundColor);
                    assert.ok(ds.borderWidth >= 2, `stroked pointStyle ${ds.pointStyle} needs borderWidth >= 2`);
                }
            }
        }
        const otherColors = new Set(
            panel._chart.data.datasets
                .filter(ds => ds.label !== 'Local Cal Task')
                .flatMap(ds => [ds.backgroundColor, ds.borderColor])
                .filter(Boolean)
        );
        for (const c of LOCAL_CAL_AGENT_PALETTE) {
            assert.equal(otherColors.has(c), false, `local cal palette color ${c} collides with another legend series`);
        }
        assert.equal(LOCAL_CAL_AGENT_PALETTE.includes('#20c997'), false);
        assert.equal(LOCAL_CAL_AGENT_PALETTE.includes('#0dcaf0'), false);
        assert.equal(LOCAL_CAL_AGENT_PALETTE.includes('#fd7e14'), false);
        panel.syncExperiments([{
            id: 'exp-flow-1',
            type: 'experiment',
            created_at: 1700000000,
            parameters: { exp_name: 'Long-Lived Entanglement', path: ['LBNL-Q', 'UCB-Q'] },
            status: { code: 8, value: 'RUNNING' },
        }]);

        // Add ticks spanning 80 seconds (beyond TIMELINE_WINDOW_SEC = 30)
        for (let i = 0; i <= 40; i++) {
            const ts = 1700000000 + i * 2;
            panel.handleTick({
                rid: 'exp-flow-1',
                ts,
                value: { seq: i, status: 'OK', slot_offset_ms: 1.0 },
            });
        }

        const xScale = panel._chart.options.scales.x;
        assert.equal(xScale.max - xScale.min, TIMELINE_WINDOW_SEC);
        assert.equal(xScale.max, 1700000081);
        assert.equal(xScale.min, 1700000081 - TIMELINE_WINDOW_SEC);

        const plottedOk = panel._chart.data.datasets[0].data;
        assert.ok(plottedOk.length > 0 && plottedOk.length < 41);
        assert.ok(plottedOk.every(pt => pt.x >= xScale.min && pt.x <= xScale.max));
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel pairs interleaved spans (calBars, preemptBars, pauseBands, expBars) and supports window/endpoint filters', async () => {
    const env = setupMockEnv([
        ['ll-timeline-chart', 'canvas'],
        ['ll-left-stream', 'pre'],
        ['ll-right-stream', 'pre'],
        ['ll-status-badge', 'span'],
        ['ll-mode-badge', 'span'],
        ['ll-nodes-badge', 'span'],
        ['ll-btn-pause', 'button'],
        ['ll-btn-yield', 'button'],
        ['ll-btn-resume', 'button'],
        ['ll-btn-cancel', 'button'],
        ['apiToast', 'div'],
        ['apiToastBody', 'div'],
    ]);
    env.registry['ll-timeline-chart'].getContext = () => ({});
    globalThis.Chart = class MockChart {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.data = cfg.data;
            this.options = cfg.options;
            this.plugins = cfg.plugins || [];
        }
        update() {}
        resize() {}
    };

    try {
        const mockApi = {
            async pauseExperiment() { return { status: { code: 9, value: 'PAUSED' } }; },
            async resumeExperiment() { return { status: { code: 8, value: 'RUNNING' } }; },
        };
        const panel = new LongLivedPanel({ apiClient: mockApi });
        panel.onPageShown();
        assert.equal(panel._chart.plugins.length, 1);

        panel.syncExperiments([{
            id: 'exp-gantt-1',
            type: 'experiment',
            created_at: 1700000000,
            parameters: {
                exp_name: 'Long-Lived Entanglement',
                path: ['LBNL-Q', 'LBNL-SWITCH', 'UCB-Q'],
            },
            long_lived_state: { execution_mode: 'periodic_burst' },
            result: { lifecycle: { execution_mode: 'periodic_burst', seq_dur_sec: 0.4 } },
            status: { code: 8, value: 'RUNNING' },
        }]);

        // Tick 0 and 1 create expBars & cadenceLines
        panel.handleTick({ rid: 'exp-gantt-1', ts: 1700000010, value: { seq: 0, status: 'OK' } });
        panel.handleTick({ rid: 'exp-gantt-1', ts: 1700000012, value: { seq: 1, status: 'OK' } });

        // Interleaved endpoint calibrations on LBNL-Q and UCB-Q, plus a switch calibration on LBNL-SWITCH
        panel.handleTaskUpdate({ rid: 'LBNL-Q', value: 'Running task Cal397Freq', ts: 1700000010.3 });
        panel.handleTaskResult({
            data: { rid: 'LBNL-Q', ts: 1700000011.2, value: { task_name: 'Cal397Freq', result: { fitted_peak_mhz: 11.1 } } },
        });
        panel.handleTaskUpdate({ rid: 'UCB-Q', value: 'Running task Cal397Freq', ts: 1700000010.5 });
        panel.handleTaskResult({
            data: { rid: 'UCB-Q', ts: 1700000011.4, value: { task_name: 'Cal397Freq', result: { fitted_peak_mhz: 12.2 } } },
        });
        panel.handleTaskUpdate({ rid: 'LBNL-SWITCH', value: 'Running task CalSwitch', ts: 1700000010.6 });
        panel.handleTaskResult({
            data: { rid: 'LBNL-SWITCH', ts: 1700000011.1, value: { task_name: 'CalSwitch', result: {} } },
        });

        // Preemption span on UCB-Q
        panel.handleTaskPhase({ rid: 'UCB-Q', value: { phase: 'preempt_enter', reason: 'Cal397Freq' }, ts: 1700000012.2 });
        panel.handleTaskPhase({ rid: 'UCB-Q', value: { phase: 'preempt_exit', reason: 'Cal397Freq' }, ts: 1700000012.8 });

        // Pause and resume track pauseBands
        await panel.pause(true);
        await panel.resume();

        // With endpointsOnly=true (default), LBNL-SWITCH is filtered out and LBNL-Q + UCB-Q get distinct sub-lanes
        const spansFiltered = panel.getInterleavingSpans(1700000000, 1700000030);
        assert.equal(spansFiltered.expBars.length, 2);
        assert.equal(spansFiltered.cadenceLines.length, 2);
        assert.ok(Math.abs((spansFiltered.expBars[0].end - spansFiltered.expBars[0].start) - 0.4) < 1e-6);
        assert.equal(panel._pauseSpans.length, 1);
        assert.equal(panel._pauseSpans[0].yielded, true);
        assert.ok(typeof panel._pauseSpans[0].end === 'number');
        assert.equal(spansFiltered.calBars.length, 2);
        assert.deepEqual(spansFiltered.calBars.map(c => c.agent), ['LBNL-Q', 'UCB-Q']);
        assert.equal(spansFiltered.calBars[0].subIndex, 0);
        assert.equal(spansFiltered.calBars[1].subIndex, 1);
        assert.equal(spansFiltered.calBars[0].subCount, 2);
        assert.equal(spansFiltered.preemptBars.length, 1);

        // With endpointsOnly=false, LBNL-SWITCH calibration appears as a third sub-lane
        panel.setEndpointsOnly(false);
        const spansAll = panel.getInterleavingSpans(1700000000, 1700000030);
        assert.equal(spansAll.calBars.length, 3);
        assert.equal(spansAll.calBars[0].subCount, 3);

        // setWindowSec adjusts sliding chart window width cleanly
        panel.setWindowSec(15);
        const xScale = panel._chart.options.scales.x;
        assert.equal(xScale.max - xScale.min, 15);
    } finally {
        env.cleanup();
    }
});

test('LongLivedModal populates Node 1 and Node 2 from topology nodes and async /api/topology fallback when /api/node is empty', async () => {
    const env = setupMockEnv([
        ['LongLivedModal', 'div'],
        ['llModalError', 'div'],
        ['llExpType', 'select'],
        ['llExpTypeHelp', 'div'],
        ['llNode1', 'select'],
        ['llNode2', 'select'],
        ['llNode2Group', 'div'],
        ['llNode3', 'select'],
        ['llNode3Group', 'div'],
        ['llEntanglementFields', 'div'],
        ['llPairs', 'input'],
        ['llBellState', 'select'],
        ['llFidelity', 'input'],
        ['llRate', 'input'],
        ['llRateGroup', 'div'],
        ['llDuration', 'input'],
        ['llInterval', 'input'],
        ['llMaxIter', 'input'],
        ['llOnOutOfSpec', 'select'],
        ['llPauseExtends', 'input'],
        ['llYieldOnPause', 'input'],
        ['llTickTtl', 'input'],
    ]);

    try {
        // 1. Topology-shaped nodes via getNodes callback (when initially empty on load)
        let dynamicNodes = [];
        const modal = new LongLivedModal('LongLivedModal', {
            getNodes: () => dynamicNodes,
        });
        modal.populateNodes([]);
        dynamicNodes = [
            { id: 'LBNL-SWITCH', type: 'OpticalSwitch' },
            { id: 'UCB-Q', type: 'QNode' },
            { id: 'LBNL-Q', type: 'QNode' },
            { id: 'LBNL-Q', type: 'QNode' },
        ];
        modal.open('burst');

        assert.deepEqual(
            env.registry.llNode1.children.map(o => o.value),
            ['LBNL-Q', 'UCB-Q', 'LBNL-SWITCH']
        );
        assert.equal(env.registry.llNode1.value, 'LBNL-Q');
        assert.equal(env.registry.llNode2.value, 'UCB-Q');
        assert.deepEqual(modal.getNodeIds(), ['LBNL-Q', 'UCB-Q', 'LBNL-SWITCH']);

        // 2. Async /api/topology fallback when getNodes returns [] and /api/node is empty
        globalThis.fetch = async (url) => {
            if (url === 'api/node') {
                return { ok: true, json: async () => [] };
            }
            if (url === 'api/topology') {
                return {
                    ok: true,
                    json: async () => [{ nodes: [{ id: 'LBNL-Q', type: 'QNode' }, { id: 'UCB-Q', type: 'QNode' }] }],
                };
            }
            return { ok: false, json: async () => ({}) };
        };
        const modalFallback = new LongLivedModal('LongLivedModal', { getNodes: () => [] });
        modalFallback.open('burst');
        await new Promise(r => setTimeout(r, 0));

        assert.deepEqual(env.registry.llNode1.children.map(o => o.value), ['LBNL-Q', 'UCB-Q']);
        assert.equal(env.registry.llNode1.value, 'LBNL-Q');
        assert.equal(env.registry.llNode2.value, 'UCB-Q');
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel renders live measurement chart with pause breaks, synced x-axis, and auto-pause bands', async () => {
    const env = setupMockEnv([
        ['ll-timeline-chart', 'canvas'],
        ['ll-measurement-chart', 'canvas'],
        ['ll-meas-live-badge', 'span'],
        ['ll-left-stream', 'pre'],
        ['ll-right-stream', 'pre'],
        ['ll-status-badge', 'span'],
        ['ll-mode-badge', 'span'],
        ['ll-nodes-badge', 'span'],
        ['ll-btn-pause', 'button'],
        ['ll-btn-yield', 'button'],
        ['ll-btn-resume', 'button'],
        ['ll-btn-cancel', 'button'],
        ['apiToast', 'div'],
        ['apiToastBody', 'div'],
    ]);
    env.registry['ll-timeline-chart'].getContext = () => ({ id: 'timeline' });
    env.registry['ll-measurement-chart'].getContext = () => ({ id: 'measurement' });

    const createdCharts = [];
    globalThis.Chart = class MockChart {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.type = cfg.type;
            this.data = cfg.data;
            this.options = cfg.options;
            this.plugins = cfg.plugins || [];
            createdCharts.push(this);
        }
        update() {}
        resize() {}
    };

    try {
        const mockApi = {
            async pauseExperiment() { return { status: { code: 9, value: 'PAUSED' } }; },
            async resumeExperiment() { return { status: { code: 8, value: 'RUNNING' } }; },
        };
        const panel = new LongLivedPanel({ apiClient: mockApi });
        panel.onPageShown();

        assert.equal(createdCharts.length, 2);
        assert.equal(panel._measChart.type, 'line');
        assert.equal(panel._measChart.plugins.length, 1);

        const baseExp = {
            id: 'exp-meas-1',
            type: 'experiment',
            created_at: 1700000000,
            parameters: {
                exp_name: 'Long-Lived Entanglement',
                path: ['LBNL-Q', 'UCB-Q'],
                schedule: { interval_sec: 2.0 },
            },
            long_lived_state: { execution_mode: 'periodic_burst', interval_sec: 2.0 },
            status: { code: 8, value: 'RUNNING' },
        };
        panel.syncExperiments([baseExp]);

        // 1. Live entanglement ticks populate fidelity + bell pairs and update badge
        panel.handleTick({
            rid: 'exp-meas-1',
            ts: 1700000010,
            value: {
                seq: 0,
                status: 'OK',
                evaluated: { fidelity: 0.935, bell_pairs_generated: 10, heralding_rate_hz: 125.0 },
            },
        });
        panel.handleTick({
            rid: 'exp-meas-1',
            ts: 1700000012,
            value: {
                seq: 1,
                status: 'OK',
                evaluated: { fidelity: 0.942, bell_pairs_generated: 10, heralding_rate_hz: 126.0 },
            },
        });

        assert.equal(panel._measChart.data.datasets[0].label, 'Fidelity');
        assert.equal(panel._measChart.data.datasets[1].label, 'Bell Pairs / Tick');
        assert.equal(panel._measChart.data.datasets[0].data.length, 2);
        assert.equal(panel._measChart.data.datasets[0].data[1].y, 0.942);
        assert.equal(panel._measChart.data.datasets[1].data[1].y, 10);
        assert.match(env.registry['ll-meas-live-badge'].textContent, /fid=0\.942/);
        assert.equal(panel._measChart.options.scales.x.min, panel._chart.options.scales.x.min);
        assert.equal(panel._measChart.options.scales.x.max, panel._chart.options.scales.x.max);

        // 2. Manual pause breaks the line & updates live badge
        await panel.pause(false);
        assert.equal(env.registry['ll-meas-live-badge'].textContent, 'PAUSED — measurement halted');
        assert.equal(panel._measSeries.primary[panel._measSeries.primary.length - 1].y, null);

        // 3. Explicit PAUSED tick or >3.5s gap inserts y: null line breaks in getMeasurementPlotData
        await panel.resume();
        panel.handleTick({
            rid: 'exp-meas-1',
            ts: 1700000020,
            value: {
                seq: 2,
                status: 'OK',
                evaluated: { fidelity: 0.950, bell_pairs_generated: 10 },
            },
        });
        const plot = panel.getMeasurementPlotData(1700000000, 1700000025);
        assert.ok(plot.primary.some(pt => pt.y === null), 'Expected null break across paused gap');

        // 4. Policy 1b auto-pause via syncExperiments opens/closes _openPauseSpan
        panel.syncExperiments([{ ...baseExp, status: { code: 9, value: 'PAUSED' } }]);
        assert.ok(panel._openPauseSpan !== null);
        assert.equal(env.registry['ll-meas-live-badge'].textContent, 'PAUSED — measurement halted');
        panel.syncExperiments([{ ...baseExp, status: { code: 8, value: 'RUNNING' } }]);
        assert.equal(panel._openPauseSpan, null);

        // 5. Photon measurement mode switches Y-axis & dataset labels cleanly
        panel.syncExperiments([{
            id: 'exp-photons-2',
            type: 'experiment',
            created_at: 1700000100,
            parameters: { exp_name: 'Long-Lived Shared Resident', path: ['UCB-Q'] },
            long_lived_state: { execution_mode: 'continuous_resident' },
            status: { code: 8, value: 'RUNNING' },
        }]);
        panel.handleTick({
            rid: 'exp-photons-2',
            ts: 1700000105,
            value: {
                seq: 0,
                status: 'OK',
                evaluated: { photons_detected: 42, mean_count_rate_hz: 210.5 },
            },
        });
        assert.equal(panel._measChart.data.datasets[0].label, 'Photons / Tick');
        assert.equal(panel._measChart.data.datasets[0].data[0].y, 42);
        assert.equal(panel._measChart.data.datasets[1].data[0].y, 210.5);
        assert.match(env.registry['ll-meas-live-badge'].textContent, /photons=42/);
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel falls back generically for custom/unknown long-lived experiment metrics', async () => {
    assert.equal(formatMetricLabel('gate_fidelity'), 'Gate Fidelity');
    assert.equal(formatMetricLabel('coherence_us'), 'Coherence Us');
    assert.equal(formatMetricLabel('qber'), 'QBER');

    const env = setupMockEnv([
        ['ll-timeline-chart', 'canvas'],
        ['ll-measurement-chart', 'canvas'],
        ['ll-meas-live-badge', 'span'],
        ['ll-kpi-metric', 'span'],
        ['ll-left-stream', 'pre'],
    ]);
    env.registry['ll-timeline-chart'].getContext = () => ({ id: 'timeline' });
    env.registry['ll-measurement-chart'].getContext = () => ({ id: 'measurement' });

    globalThis.Chart = class MockChart {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.type = cfg.type;
            this.data = cfg.data;
            this.options = cfg.options;
            this.plugins = cfg.plugins || [];
        }
        update() {}
        resize() {}
    };

    try {
        const panel = new LongLivedPanel();
        panel.onPageShown();

        assert.equal(panel._chart.options.plugins.legend.labels.usePointStyle, true);
        const barLabels = new Set(['Tick OK', 'Tick Degraded', 'Tick Paused', 'Tick Failed', 'Local Cal Task', 'Resident Preempt']);
        for (const ds of panel._chart.data.datasets) {
            assert.ok(ds.pointStyle, `dataset ${ds.label} must define pointStyle`);
            assert.ok(ds.borderColor, `dataset ${ds.label} must define borderColor`);
            if (barLabels.has(ds.label)) {
                assert.equal(ds.pointRadius, 0, `bar dataset ${ds.label} should hide scatter point`);
                assert.equal(ds.pointHoverRadius, 0, `bar dataset ${ds.label} should disable scatter hover point`);
                assert.equal(ds.pointHitRadius, 0, `bar dataset ${ds.label} should disable scatter point hitbox`);
                assert.equal(ds.pointStyle, 'rect', `bar dataset ${ds.label} legend should use rect`);
            } else {
                assert.ok(ds.pointRadius > 0, `point dataset ${ds.label} should render scatter marker`);
                if (ds.pointStyle === 'star') {
                    assert.equal(ds.borderColor, ds.backgroundColor);
                    assert.ok(ds.borderWidth >= 2, `stroked pointStyle ${ds.pointStyle} needs borderWidth >= 2`);
                }
            }
        }
        const otherColors = new Set(
            panel._chart.data.datasets
                .filter(ds => ds.label !== 'Local Cal Task')
                .flatMap(ds => [ds.backgroundColor, ds.borderColor])
                .filter(Boolean)
        );
        for (const c of LOCAL_CAL_AGENT_PALETTE) {
            assert.equal(otherColors.has(c), false, `local cal palette color ${c} collides with another legend series`);
        }
        assert.equal(LOCAL_CAL_AGENT_PALETTE.includes('#20c997'), false);
        assert.equal(LOCAL_CAL_AGENT_PALETTE.includes('#0dcaf0'), false);
        assert.equal(LOCAL_CAL_AGENT_PALETTE.includes('#fd7e14'), false);

        // 1. Two-metric custom QKD experiment (qber bounded [0,1], key_rate_bps secondary)
        panel.syncExperiments([{
            id: 'exp-qkd-1',
            type: 'experiment',
            created_at: 1700000200,
            parameters: { exp_name: 'Long-Lived QKD', path: ['LBNL-Q', 'UCB-Q'] },
            long_lived_state: { execution_mode: 'periodic_burst', interval_sec: 2.0 },
            status: { code: 8, value: 'RUNNING' },
        }]);
        panel.handleTick({
            rid: 'exp-qkd-1',
            ts: 1700000202,
            value: {
                seq: 0,
                status: 'OK',
                evaluated: { qber: 0.024, key_rate_bps: 4200 },
                summary: {
                    ticks_completed: 1,
                    metrics: {
                        qber: { count: 1, mean: 0.024 },
                        key_rate_bps: { count: 1, mean: 4200 },
                    },
                },
            },
        });

        assert.equal(panel._measChart.data.datasets[0].label, 'QBER');
        assert.equal(panel._measChart.data.datasets[1].label, 'Key Rate Bps');
        assert.equal(panel._measChart.data.datasets[1].hidden, false);
        assert.equal(panel._measChart.options.scales.y.max, 1.05);
        assert.equal(panel._measChart.options.scales.y1.display, true);
        assert.equal(panel._measChart.data.datasets[0].data[0].y, 0.024);
        assert.equal(panel._measChart.data.datasets[1].data[0].y, 4200);
        assert.equal(env.registry['ll-kpi-metric'].textContent, 'qber=0.024 · key_rate_bps=4200');
        assert.match(env.registry['ll-left-stream'].textContent, /qber=0\.024 key_rate_bps=4200/);

        // Pause inserts null break even in generic mode
        panel.handleTick({
            rid: 'exp-qkd-1',
            ts: 1700000204,
            value: { seq: 1, status: 'PAUSED', pause_reason: 'manual_pause' },
        });
        assert.equal(panel._measSeries.primary[panel._measSeries.primary.length - 1].y, null);

        // 2. Single-metric unbounded custom experiment (coherence_us)
        panel.syncExperiments([{
            id: 'exp-t2-1',
            type: 'experiment',
            created_at: 1700000300,
            parameters: { exp_name: 'Long-Lived T2 Drift', path: ['UCB-Q'] },
            long_lived_state: { execution_mode: 'periodic_burst', interval_sec: 2.0 },
            status: { code: 8, value: 'RUNNING' },
        }]);
        panel.handleTick({
            rid: 'exp-t2-1',
            ts: 1700000302,
            value: {
                seq: 0,
                status: 'OK',
                evaluated: { coherence_us: 185.5 },
            },
        });

        assert.equal(panel._measChart.data.datasets[0].label, 'Coherence Us');
        assert.equal(panel._measChart.options.scales.y.max, undefined);
        assert.equal(panel._measChart.data.datasets[1].hidden, true);
        assert.equal(panel._measChart.options.scales.y1.display, false);
        assert.equal(panel._measChart.data.datasets[0].data[0].y, 185.5);
        assert.equal(env.registry['ll-meas-live-badge'].textContent, 'coherence_us=185.5');
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel hits full Gantt lane bars cleanly and renders hover tooltip overlay', () => {
    const env = setupMockEnv([
        ['ll-timeline-chart', 'canvas'],
        ['ll-left-stream', 'pre'],
        ['ll-right-stream', 'pre'],
    ]);
    const drawnTexts = [];
    const mockCtx = {
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        fillRect() {},
        strokeRect() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        setLineDash() {},
        roundRect() {},
        fill() {},
        measureText(t) { return { width: String(t).length * 6 }; },
        fillText(t) { drawnTexts.push(String(t)); },
    };
    const mockCanvas = env.registry['ll-timeline-chart'];
    mockCanvas.style = {};
    mockCanvas.getContext = () => mockCtx;

    globalThis.Chart = class MockChart {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.canvas = mockCanvas;
            this.width = 600;
            this.height = 240;
            this.chartArea = { left: 40, top: 20, right: 580, bottom: 210 };
            this.data = cfg.data;
            this.options = cfg.options;
            this.plugins = cfg.plugins || [];
            this.scales = {
                x: {
                    min: 1700000000,
                    max: 1700000030,
                    getPixelForValue: (v) => 40 + ((v - 1700000000) / 30) * 540,
                },
                y: {
                    getPixelForValue: (v) => 20 + ((2.5 - v) / 3.0) * 190,
                },
            };
        }
        getActiveElements() { return []; }
        update() {}
        resize() {}
    };

    try {
        const panel = new LongLivedPanel();
        panel.onPageShown();

        panel.syncExperiments([{
            id: 'exp-hover-1',
            type: 'experiment',
            created_at: 1700000000,
            parameters: { exp_name: 'Long-Lived Entanglement', path: ['LBNL-Q', 'UCB-Q'] },
            result: { lifecycle: { execution_mode: 'periodic_burst', seq_dur_sec: 2.0 } },
            status: { code: 8, value: 'RUNNING' },
        }]);

        panel.handleTick({
            rid: 'exp-hover-1',
            ts: 1700000012,
            value: { seq: 4, status: 'OK', slot_offset_ms: 0.4, evaluated: { bell_pairs_generated: 1, fidelity: 0.94 } },
        });
        panel.handleTaskUpdate({ rid: 'LBNL-Q', value: 'Running task Cal397Freq', ts: 1700000012.5 });
        panel.handleTaskResult({
            data: { rid: 'LBNL-Q', ts: 1700000014.5, value: { task_name: 'Cal397Freq', result: { fitted_peak_mhz: 11.1 } } },
        });
        panel.handleTaskUpdate({ rid: 'UCB-Q', value: 'Running task Cal397Freq', ts: 1700000012.8 });
        panel.handleTaskResult({
            data: { rid: 'UCB-Q', ts: 1700000014.8, value: { task_name: 'Cal397Freq', result: { fitted_peak_mhz: 12.2 } } },
        });

        const plugin = panel._chart.plugins[0];
        // Synchronize x scale min/max as Chart would before draw
        panel._chart.scales.x.min = panel._chart.options.scales.x.min;
        panel._chart.scales.x.max = panel._chart.options.scales.x.max;
        const wMin = panel._chart.scales.x.min;
        panel._chart.scales.x.getPixelForValue = (v) => 40 + ((v - wMin) / 30) * 540;

        plugin.beforeDatasetsDraw(panel._chart);

        const expHit = panel._barHitboxes.find(b => b.kind === 'exp');
        const calLbnl = panel._barHitboxes.find(b => b.kind === 'cal' && b.title.includes('LBNL-Q'));
        const calUcb = panel._barHitboxes.find(b => b.kind === 'cal' && b.title.includes('UCB-Q'));
        assert.ok(expHit);
        assert.ok(calLbnl);
        assert.ok(calUcb);

        // Hitting horizontal center of exp bar resolves to the exp bar
        const expCenterMatch = panel.findBarAtPixel((expHit.x1 + expHit.x2) / 2, (expHit.y1 + expHit.y2) / 2);
        assert.equal(expCenterMatch?.id, expHit.id);

        // Hitting each agent sub-lane resolves distinctly without bleeding across sub-lanes
        const lbnlMatch = panel.findBarAtPixel((calLbnl.x1 + calLbnl.x2) / 2, (calLbnl.y1 + calLbnl.y2) / 2);
        const ucbMatch = panel.findBarAtPixel((calUcb.x1 + calUcb.x2) / 2, (calUcb.y1 + calUcb.y2) / 2);
        assert.equal(lbnlMatch?.id, calLbnl.id);
        assert.equal(ucbMatch?.id, calUcb.id);
        assert.equal(panel.findBarAtPixel(45, 200), null);

        // afterEvent triggers redraw & cursor update on mousemove, clears on mouseout
        const moveArgs = {
            event: { type: 'mousemove', x: (calLbnl.x1 + calLbnl.x2) / 2, y: (calLbnl.y1 + calLbnl.y2) / 2 },
            inChartArea: true,
            changed: false,
        };
        plugin.afterEvent(panel._chart, moveArgs);
        assert.equal(moveArgs.changed, true);
        assert.equal(panel._hoveredBar?.id, calLbnl.id);
        assert.equal(mockCanvas.style.cursor, 'pointer');

        drawnTexts.length = 0;
        plugin.afterDraw(panel._chart);
        assert.ok(drawnTexts.some(t => t.includes('LBNL-Q')));
        assert.ok(drawnTexts.some(t => t.includes('2.00s')));

        const outArgs = { event: { type: 'mouseout', x: 0, y: 0 }, inChartArea: false, changed: false };
        plugin.afterEvent(panel._chart, outArgs);
        assert.equal(outArgs.changed, true);
        assert.equal(panel._hoveredBar, null);
        assert.equal(mockCanvas.style.cursor, '');
    } finally {
        env.cleanup();
    }
});

test('ExperimentModal renders long-lived card, action buttons, sorted recent ticks, and omits card for regular EGP', async () => {
    const env = setupMockEnv([
        ['ExperimentDetailsModal', 'div'],
        ['ExperimentDetailsModalLabel', 'h5'],
        ['ExperimentDetailsContent', 'div'],
        ['ExperimentTicksSection', 'div'],
    ]);

    try {
        const actions = [];
        let tickFetchCount = 0;
        const mockApi = {
            async getExperimentTicks(expId, opts) {
                tickFetchCount += 1;
                assert.equal(expId, 'll-modal-1');
                assert.equal(opts.limit, 25);
                return {
                    ticks: [
                        { seq: 1, ts: 1700000010, status: 'OK', slot_offset_ms: 0.4, evaluated: { fidelity: 0.94 } },
                        { seq: 3, ts: 1700000014, status: 'PAUSED', pause_reason: 'manual_pause' },
                    ],
                };
            },
        };
        const modal = new ExperimentModal('ExperimentDetailsModal', {
            apiClient: mockApi,
            onPause: (e) => actions.push(['pause', e.id]),
            onPauseYield: (e) => actions.push(['yield', e.id]),
            onResume: (e) => actions.push(['resume', e.id]),
            onCancel: (e) => actions.push(['cancel', e.id]),
            onMonitor: (e) => actions.push(['monitor', e.id]),
        });

        const llRunning = {
            id: 'll-modal-1',
            type: 'longlivedRequest',
            created_at: 1700000000,
            parameters: {
                exp_name: 'Long-Lived Entanglement',
                path: ['LBNL-Q', 'UCB-Q'],
                schedule: { duration_sec: 60, interval_sec: 2.0 },
            },
            result: { lifecycle: { execution_mode: 'periodic_burst', yielded: false }, summary: { ticks_completed: 2 } },
            status: { code: 8, value: 'RUNNING' },
        };

        modal.open(llRunning);
        await new Promise(r => setTimeout(r, 0));

        const content = env.registry['ExperimentDetailsContent'];
        assert.match(content.innerHTML, /Long-Lived Status &amp; Controls/);
        const runBtns = content.querySelectorAll('.exp-modal-action');
        assert.deepEqual(
            runBtns.map(b => b.getAttribute('data-action')),
            ['pause', 'pause-yield', 'cancel', 'monitor']
        );
        runBtns[0].onclick({});
        runBtns[1].onclick({});
        runBtns[2].onclick({});
        runBtns[3].onclick({});
        assert.deepEqual(actions, [
            ['pause', 'll-modal-1'],
            ['yield', 'll-modal-1'],
            ['cancel', 'll-modal-1'],
            ['monitor', 'll-modal-1'],
        ]);

        const ticksHtml = env.registry['ExperimentTicksSection'].innerHTML;
        assert.match(ticksHtml, /Recent Ticks \(Latest 2\)/);
        assert.ok(ticksHtml.indexOf('>3<') < ticksHtml.indexOf('>1<'));
        assert.match(ticksHtml, /manual_pause/);

        // Paused unyielded includes resume + pause-yield; paused yielded omits pause-yield
        modal.open({
            ...llRunning,
            status: { code: 9, value: 'PAUSED' },
            result: { lifecycle: { execution_mode: 'periodic_burst', yielded: false }, summary: {} },
        });
        assert.deepEqual(
            content.querySelectorAll('.exp-modal-action').map(b => b.getAttribute('data-action')),
            ['resume', 'pause-yield', 'cancel', 'monitor']
        );

        modal.open({
            ...llRunning,
            status: { code: 9, value: 'PAUSED' },
            result: { lifecycle: { execution_mode: 'periodic_burst', yielded: true }, summary: {} },
        });
        assert.deepEqual(
            content.querySelectorAll('.exp-modal-action').map(b => b.getAttribute('data-action')),
            ['resume', 'cancel', 'monitor']
        );

        // Regular EGP omits long-lived card & recent ticks and does not fetch ticks
        const beforeCount = tickFetchCount;
        modal.open({
            id: 'egp-plain-1',
            type: 'egpRequest',
            created_at: 1700000000,
            parameters: { exp_name: 'Entanglement Generation', path: ['LBNL-Q', 'UCB-Q'] },
            status: { code: 0, value: 'OK' },
        });
        assert.doesNotMatch(content.innerHTML, /Long-Lived Status &amp; Controls/);
        assert.doesNotMatch(content.innerHTML, /Recent Ticks/);
        assert.equal(tickFetchCount, beforeCount);
    } finally {
        env.cleanup();
    }
});

test('LongLivedModal accepts sub-100ms intervals >= 0.005s and rejects < 0.005s', () => {
    const env = setupMockEnv([
        ['LongLivedModal', 'div'],
        ['llModalError', 'div'],
        ['llExpType', 'select'],
        ['llExpTypeHelp', 'div'],
        ['llNode1', 'select'],
        ['llNode2', 'select'],
        ['llNode2Group', 'div'],
        ['llNode3', 'select'],
        ['llNode3Group', 'div'],
        ['llEntanglementFields', 'div'],
        ['llPairs', 'input'],
        ['llBellState', 'select'],
        ['llFidelity', 'input'],
        ['llRate', 'input'],
        ['llRateGroup', 'div'],
        ['llDuration', 'input'],
        ['llInterval', 'input'],
        ['llMaxIter', 'input'],
        ['llOnOutOfSpec', 'select'],
        ['llPauseExtends', 'input'],
        ['llYieldOnPause', 'input'],
        ['llTickTtl', 'input'],
    ]);

    try {
        const modal = new LongLivedModal('LongLivedModal', {
            getNodes: () => [
                { id: 'LBNL-Q', type: 'QNode' },
                { id: 'UCB-Q', type: 'QNode' },
            ],
        });
        modal.populateNodes([]);
        modal.open('burst');

        env.registry.llInterval.value = '0.01';
        env.registry.llDuration.value = '5';
        const fastPayload = modal.buildRequestPayload();
        assert.equal(fastPayload.schedule.interval_sec, 0.01);

        env.registry.llInterval.value = '0.002';
        assert.throws(() => modal.buildRequestPayload(), /0\.005s/);
    } finally {
        env.cleanup();
    }
});

test('LongLivedPanel resolves dynamic QNode pairs for Inject Short EGP on FABRIC topologies', () => {
    const panel = new LongLivedPanel({
        getNodes: () => [
            { systemSettings: { ID: 'BSM-1_2', type: 'BSMNode' } },
            { systemSettings: { ID: 'QPU-1', type: 'QNode' } },
            { systemSettings: { ID: 'QPU-2', type: 'QNode' } },
        ],
    });

    // No selected experiment -> uses live QNode pair instead of LBNL-Q/UCB-Q
    assert.deepEqual(panel._resolveShortEgpPair(), ['QPU-1', 'QPU-2']);

    // Selected 1-node shared_resident on QPU-1 -> pairs with QPU-2
    panel._experimentsById.set('res-1', {
        id: 'res-1',
        parameters: { path: ['QPU-1'] },
    });
    panel._selectedExpId = 'res-1';
    assert.deepEqual(panel._resolveShortEgpPair(), ['QPU-2', 'QPU-1']);
});
