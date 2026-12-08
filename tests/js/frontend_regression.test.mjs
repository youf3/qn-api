import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../../static/js/core/EventBus.js';
import { MqttClient } from '../../static/js/core/MqttClient.js';
import { AgentStore } from '../../static/js/models/AgentStore.js';
import { TopologyGraph } from '../../static/js/components/TopologyGraph.js';
import { AgentTable } from '../../static/js/components/AgentTable.js';
import { ProbeTable } from '../../static/js/components/ProbeTable.js';
import { DebugPanel } from '../../static/js/components/DebugPanel.js';
import { PageNavigator } from '../../static/js/components/PageNavigator.js';
import { CalibrationChart } from '../../static/js/components/charts/CalibrationChart.js';
import { PolTrackingChart } from '../../static/js/components/charts/PolTrackingChart.js';
import { ExperimentTable } from '../../static/js/components/ExperimentTable.js';
import { CalibrationTable } from '../../static/js/components/CalibrationTable.js';
import { CalibrationFormModal } from '../../static/js/components/modals/CalibrationFormModal.js';
import { ExperimentStore } from '../../static/js/models/ExperimentStore.js';
import { stateToIconColor, getApiError, phaseToColorClass } from '../../static/js/utils/formatters.js';

/**
 * Minimal in-memory vis.DataSet mock matching the subset used by TopologyGraph, AgentTable, and ProbeTable.
 */
class MockDataSet {
    constructor(items = []) {
        this._items = new Map();
        this.updateCallCount = 0;
        items.forEach((item, idx) => {
            const id = item.id !== undefined ? item.id : `edge-${idx}`;
            this._items.set(id, { ...item, id });
        });
    }

    get(id) {
        if (id === undefined) {
            return Array.from(this._items.values());
        }
        return this._items.get(id) || null;
    }

    forEach(fn) {
        this._items.forEach(val => fn(val));
    }

    add(items) {
        const list = Array.isArray(items) ? items : [items];
        list.forEach((item, idx) => {
            const id = item.id !== undefined ? item.id : `edge-added-${this._items.size}-${idx}`;
            this._items.set(id, { ...item, id });
        });
    }

    update(updates) {
        this.updateCallCount += 1;
        const list = Array.isArray(updates) ? updates : [updates];
        list.forEach(u => {
            const prev = this._items.get(u.id) || {};
            this._items.set(u.id, { ...prev, ...u });
        });
    }
}

class MockNetwork {
    constructor(container, data, options) {
        this.container = container;
        this.data = data;
        this.options = options;
        this._handlers = {};
    }

    on(event, fn) {
        this._handlers[event] = fn;
    }
}

/**
 * Minimal DOM environment for testing TopologyGraph, AgentTable, and ProbeTable without a browser.
 */
function setupMockDom(elementsById = {}) {
    const createEl = (tag = 'div') => ({
        tagName: tag.toUpperCase(),
        _innerHTML: '',
        get innerHTML() { return this._innerHTML; },
        set innerHTML(val) {
            this._innerHTML = val;
            if (val === '') this.children = [];
        },
        textContent: '',
        style: {},
        className: '',
        attributes: {},
        children: [],
        listeners: {},
        classList: {
            _set: new Set(),
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            contains(c) { return this._set.has(c); }
        },
        setAttribute(k, v) { this.attributes[k] = v; },
        getAttribute(k) { return this.attributes[k]; },
        appendChild(child) { this.children.push(child); return child; },
        addEventListener(ev, fn) { this.listeners[ev] = fn; },
        querySelector(sel) {
            if (sel === '.info-icon') {
                if (!this._infoIcon) this._infoIcon = createEl('span');
                return this._infoIcon;
            }
            const ageMatch = sel.match(/^\[data-age-key="(.+)"\]$/);
            if (ageMatch) {
                const key = ageMatch[1];
                for (const tr of this.children) {
                    if (tr._ageCells && tr._ageCells[key]) {
                        return tr._ageCells[key];
                    }
                }
            }
            return null;
        }
    });

    const registry = {};
    for (const [id, el] of Object.entries(elementsById)) {
        registry[id] = el || createEl('div');
    }

    globalThis.CSS = { escape: (s) => s };
    globalThis.vis = {
        DataSet: MockDataSet,
        Network: MockNetwork
    };
    globalThis.document = {
        getElementById(id) {
            return registry[id] || null;
        },
        createElement(tag) {
            return createEl(tag);
        },
        querySelectorAll(sel) {
            if (sel === '.last-seen') {
                return registry._lastSeenCells || [];
            }
            return [];
        },
        querySelector(sel) {
            const iconMatch = sel.match(/^\.status-icon\[data-id="(.+)"\]$/);
            if (iconMatch && registry._statusIcons) {
                return registry._statusIcons[iconMatch[1]] || null;
            }
            const stateMatch = sel.match(/^\.agent-state\[data-id="(.+)"\]$/);
            if (stateMatch && registry._stateCells) {
                return registry._stateCells[stateMatch[1]] || null;
            }
            return null;
        }
    };

    return { registry, createEl };
}

test('stateToIconColor maps IN_SPEC, OUT_OF_SPEC, and fallback states consistently', () => {
    assert.equal(stateToIconColor({ value: 'IN_SPEC' }), '#32CD32');
    assert.equal(stateToIconColor({ value: 'OUT_OF_SPEC' }), 'orange');
    assert.equal(stateToIconColor({ value: 'PARTIAL_OUT_OF_SPEC' }), 'orange');
    assert.equal(stateToIconColor({ value: 'UNKNOWN' }), 'grey');
    assert.equal(stateToIconColor({ value: 'dead' }), 'grey');
    assert.equal(stateToIconColor(null), 'grey');
});

test('MqttClient resolves loopback broker host to window.location.hostname and routes events', () => {
    globalThis.window = { location: { hostname: 'controller.fabric.local' } };
    const bus = new EventBus();
    const client = new MqttClient(bus, '127.0.0.1', 8080);
    assert.equal(client._broker, 'controller.fabric.local');
    assert.equal(client._port, 8080);

    const received = {};
    bus.on('mqtt:agent:heartbeat', (p) => { received.heartbeat = p; });
    bus.on('mqtt:agent:state', (p) => { received.state = p; });
    bus.on('mqtt:link:stateUpdate', (p) => { received.link = p; });

    client._onMessage({
        topic: 'monitor',
        payloadString: JSON.stringify({ eventType: 'agentHeartbeat', rid: 'QPU-1' })
    });
    client._onMessage({
        topic: 'monitor',
        payloadString: JSON.stringify({ eventType: 'agentState', rid: 'QPU-1', value: 'IN_SPEC' })
    });
    client._onMessage({
        topic: 'monitor',
        payloadString: JSON.stringify({
            eventType: 'linkStateUpdate',
            value: {
                src_cid: 'QPU-1',
                dst_cid: 'BSM-1',
                channel_id: '2',
                is_quantum: true,
                state: 'QUANTUM_UP'
            }
        })
    });

    assert.equal(received.heartbeat.rid, 'QPU-1');
    assert.equal(received.state.rid, 'QPU-1');
    assert.equal(received.state.value, 'IN_SPEC');
    assert.equal(received.link.src_cid, 'QPU-1');
    assert.equal(received.link.dst_cid, 'BSM-1');
    assert.equal(received.link.state, 'QUANTUM_UP');
    assert.equal(received.link.value.is_quantum, true);
});

test('TopologyGraph disambiguates quantum vs classical parallel edges and styles all states', () => {
    setupMockDom({ 'topo-container': null });
    const bus = new EventBus();
    const graph = new TopologyGraph('topo-container', bus);

    graph.draw({
        nodes: [
            { id: 'QPU-1', label: 'QPU-1', color: 'grey' },
            { id: 'BSM-1', label: 'BSM-1', color: 'grey' }
        ],
        edges: [
            {
                id: 'e-quantum',
                from: 'QPU-1',
                to: 'BSM-1',
                channel_type: 'quantum',
                base_color: 'blue',
                color: '#cccccc',
                width: 1,
                dashes: [2, 4]
            },
            {
                id: 'e-classical',
                from: 'QPU-1',
                to: 'BSM-1',
                channel_type: 'classical',
                base_color: 'purple',
                color: '#cccccc',
                width: 1,
                dashes: [2, 4]
            }
        ]
    });

    // Classical CONTROL_UP update must ONLY update the classical edge
    bus.emit('mqtt:link:stateUpdate', {
        src_cid: 'QPU-1',
        dst_cid: 'BSM-1',
        state: 'CONTROL_UP',
        value: {
            src_cid: 'QPU-1',
            dst_cid: 'BSM-1',
            channel_id: '1',
            is_quantum: false,
            state: 'CONTROL_UP'
        }
    });

    let qEdge = graph.getEdges().get('e-quantum');
    let cEdge = graph.getEdges().get('e-classical');
    assert.equal(cEdge.color, 'purple');
    assert.equal(cEdge.width, 2);
    assert.equal(cEdge.dashes, false);
    assert.equal(cEdge.title, 'classical (CONTROL_UP)');
    // Quantum edge remains untouched (DOWN)
    assert.equal(qEdge.color, '#cccccc');
    assert.equal(qEdge.width, 1);
    assert.deepEqual(qEdge.dashes, [2, 4]);

    // Quantum QUANTUM_UP update must ONLY update the quantum edge
    bus.emit('mqtt:link:stateUpdate', {
        src_cid: 'QPU-1',
        dst_cid: 'BSM-1',
        state: 'QUANTUM_UP',
        value: {
            src_cid: 'QPU-1',
            dst_cid: 'BSM-1',
            channel_id: '2',
            is_quantum: true,
            state: 'QUANTUM_UP',
            probe_tx_count: 4,
            last_probe_info: { tof: 0.0153, vlink: 'QPU-1:2->BSM-1:1' }
        }
    });

    qEdge = graph.getEdges().get('e-quantum');
    cEdge = graph.getEdges().get('e-classical');
    assert.equal(qEdge.color, 'blue');
    assert.equal(qEdge.width, 3);
    assert.equal(qEdge.dashes, false);
    assert.equal(qEdge.title, 'quantum (QUANTUM_UP) | Probes: 4 | ToF: 15.30ms | QPU-1:2->BSM-1:1');
    // Classical edge remains purple width 2
    assert.equal(cEdge.color, 'purple');
    assert.equal(cEdge.width, 2);

    // INIT state uses [5, 5] dashes and baseColor
    graph.updateLinkState('QPU-1', 'BSM-1', 'INIT', { is_quantum: true });
    qEdge = graph.getEdges().get('e-quantum');
    assert.equal(qEdge.color, 'blue');
    assert.equal(qEdge.width, 1);
    assert.deepEqual(qEdge.dashes, [5, 5]);
});

test('TopologyGraph and AgentTable coordinate node fill and border colors accurately', () => {
    const { registry, createEl } = setupMockDom({
        'topo-container': null,
        'agent-tbody': null
    });
    const bus = new EventBus();
    const graph = new TopologyGraph('topo-container', bus);
    graph.draw({
        nodes: [{ id: 'QPU-1', label: 'QPU-1', type: 'MNode', color: 'grey' }],
        edges: []
    });

    // Update node state via EventBus: IN_SPEC -> #32CD32 fill, #666666 border
    bus.emit('mqtt:agent:state', { rid: 'QPU-1', value: 'IN_SPEC' });
    let node = graph.getNodes().get('QPU-1');
    assert.equal(node.color.background, '#32CD32');
    assert.equal(node.color.border, '#666666');

    // Hover in AgentTable highlights border to #FF0000 and borderWidth: 4 while preserving #32CD32 fill
    const agentTable = new AgentTable('agent-tbody', {
        getTopoNodes: () => graph.getNodes(),
        onStateChange: (agentId, newState) => graph.updateNodeState(agentId, newState)
    });
    agentTable.highlightNode('QPU-1', true);
    node = graph.getNodes().get('QPU-1');
    assert.equal(node.borderWidth, 4);
    assert.equal(node.color.background, '#32CD32');
    assert.equal(node.color.border, '#FF0000');

    // If agent state changes to OUT_OF_SPEC while hovered, fill becomes orange and hover border stays #FF0000
    graph.updateNodeState('QPU-1', 'OUT_OF_SPEC');
    node = graph.getNodes().get('QPU-1');
    assert.equal(node.color.background, 'orange');
    assert.equal(node.color.border, '#FF0000');

    // Unhover restores border to #666666 and borderWidth: 1 while keeping the updated orange fill
    agentTable.highlightNode('QPU-1', false);
    node = graph.getNodes().get('QPU-1');
    assert.equal(node.borderWidth, 1);
    assert.equal(node.color.background, 'orange');
    assert.equal(node.color.border, '#666666');

    // Simulate UNKNOWN transition (>20s without heartbeat) and recovery
    const lastSeenCell = createEl('td');
    lastSeenCell.setAttribute('data-id', 'QPU-1');
    const iconEl = createEl('span');
    const stateCell = createEl('td');
    registry._lastSeenCells = [lastSeenCell];
    registry._statusIcons = { 'QPU-1': iconEl };
    registry._stateCells = { 'QPU-1': stateCell };

    const nodesMap = {
        'QPU-1': { lastSeen: 20, state: 'IN_SPEC', iconColor: '#32CD32' }
    };
    agentTable.incrementLastSeen(nodesMap);
    assert.equal(nodesMap['QPU-1'].lastSeen, 21);
    assert.equal(nodesMap['QPU-1'].state, 'UNKNOWN');
    node = graph.getNodes().get('QPU-1');
    assert.equal(node.color.background, 'grey');
    assert.equal(iconEl.style.backgroundColor, 'grey');
    assert.equal(stateCell.textContent, 'UNKNOWN');

    // Heartbeat arrives -> lastSeen reset to 0 -> restores IN_SPEC and #32CD32
    nodesMap['QPU-1'].lastSeen = 0;
    agentTable.updateLastSeenDisplay(nodesMap);
    assert.equal(nodesMap['QPU-1'].state, 'IN_SPEC');
    node = graph.getNodes().get('QPU-1');
    assert.equal(node.color.background, '#32CD32');
    assert.equal(iconEl.style.backgroundColor, '#32CD32');

    // Passing stateToIconColor function directly (as app.js does on mqtt:agent:state)
    // must resolve nodes[rid].state rather than passing the raw node wrapper
    agentTable.updateStatusIcon(nodesMap, 'QPU-1', stateToIconColor);
    assert.equal(iconEl.style.backgroundColor, '#32CD32');
    node = graph.getNodes().get('QPU-1');
    assert.equal(node.color.background, '#32CD32');
});

test('TopologyGraph strips group property and ProbeTable highlight preserves IN_SPEC node color', () => {
    setupMockDom({ 'topo-canvas': null, 'probe-tbody': null });

    const graph = new TopologyGraph('topo-canvas');
    graph.draw({
        nodes: [
            { id: 'QPU-1', label: 'QPU-1', group: 1, color: 'grey' },
            { id: 'BSM-1_2', label: 'BSM-1_2', group: 2, color: 'grey' }
        ],
        edges: []
    });

    // `group` must be stripped so vis-network never applies Group 1 blue (#97C2FC)
    assert.equal(graph.getNodes().get('QPU-1').group, undefined);
    assert.equal(graph.getNodes().get('BSM-1_2').group, undefined);

    graph.updateNodeState('QPU-1', 'IN_SPEC');
    graph.updateNodeState('BSM-1_2', 'IN_SPEC');
    assert.equal(graph.getNodes().get('QPU-1').color.background, '#32CD32');

    const probeTable = new ProbeTable('probe-tbody', {
        getTopoNodes: () => graph.getNodes()
    });
    probeTable._highlightTopology('QPU-1', 'BSM-1_2', true);
    assert.equal(graph.getNodes().get('QPU-1').size, 35);
    assert.equal(graph.getNodes().get('QPU-1').color.background, '#32CD32');

    probeTable._highlightTopology('QPU-1', 'BSM-1_2', false);
    assert.equal(graph.getNodes().get('QPU-1').size, 25);
    assert.equal(graph.getNodes().get('QPU-1').color.background, '#32CD32');
});

test('ProbeTable displays ToF (and never RTT) for quantum links, and RTT for classical links', () => {
    const { registry } = setupMockDom({
        'probe-tbody': null,
        'probe-summary-badges': null,
        'probe-history-table-body': null,
        'probe-stream-counter': null
    });

    const probeTable = new ProbeTable('probe-tbody');
    probeTable.loadFromServer([
        {
            src_cid: 'QPU-1',
            dst_cid: 'BSM-1',
            channel_id: '2',
            is_quantum: true,
            state: 'QUANTUM_UP',
            probe_tx_count: 3,
            probe_rx_count: 3,
            probe_ok_count: 3,
            probe_fail_count: 0,
            last_probe_status: 'ok',
            last_probe_info: {
                probe_id: 'q-probe-1',
                tof: 0.0254,
                counts: 1,
                rtt_ms: 999.99, // even if present, quantum link must NOT show rtt_ms
                vlink: 'QPU-1:2->BSM-1:1'
            },
            probe_history: [
                {
                    ts: '2026-10-29T20:00:00.000000',
                    seq: 3,
                    probe_id: 'q-probe-1',
                    tof: 0.0254,
                    counts: 1,
                    rtt_ms: 999.99,
                    vlink: 'QPU-1:2->BSM-1:1',
                    status: 'ok',
                    state: 'QUANTUM_UP'
                }
            ]
        },
        {
            src_cid: 'BSM-1',
            dst_cid: 'QPU-1',
            channel_id: '1',
            is_quantum: false,
            state: 'CONTROL_UP',
            probe_tx_count: 5,
            probe_rx_count: 5,
            probe_ok_count: 5,
            probe_fail_count: 0,
            last_probe_status: 'ok',
            last_probe_info: {
                probe_id: 'c-hello-1',
                kind: 'hello',
                rtt_ms: 42.15,
                vlink: 'BSM-1:1->QPU-1:1'
            },
            probe_history: [
                {
                    ts: '2026-10-29T20:00:01.000000',
                    seq: 5,
                    probe_id: 'c-hello-1',
                    kind: 'hello',
                    rtt_ms: 42.15,
                    vlink: 'BSM-1:1->QPU-1:1',
                    status: 'ok',
                    state: 'CONTROL_UP'
                }
            ]
        }
    ]);

    const mainRows = registry['probe-tbody'].children;
    assert.equal(mainRows.length, 2);

    // Row 0 is sorted to Quantum first
    const quantumRowHtml = mainRows[0].innerHTML;
    assert.match(quantumRowHtml, /Quantum/);
    assert.match(quantumRowHtml, /25\.40 ms \(1 ph\)/);
    assert.doesNotMatch(quantumRowHtml, /999\.99/);

    // Row 1 is Classical
    const classicalRowHtml = mainRows[1].innerHTML;
    assert.match(classicalRowHtml, /Classical/);
    assert.match(classicalRowHtml, /42\.15 ms/);
    assert.match(classicalRowHtml, /HELLO OK/);

    // Stream table also shows ToF (never RTT) for quantum, and RTT for classical
    const streamRows = registry['probe-history-table-body'].children;
    assert.equal(streamRows.length, 2);
    const allStreamHtml = streamRows.map(r => r.innerHTML).join('\n');
    assert.match(allStreamHtml, /25\.40 ms \(1 ph\)/);
    assert.match(allStreamHtml, /42\.15 ms/);
    assert.doesNotMatch(allStreamHtml, /999\.99/);
});

test('Long-running dashboard stability: skips redundant DataSet updates, prevents probe_history re-ingestion, and bounds memory', () => {
    const { registry } = setupMockDom({
        'topo-container': null,
        'probe-tbody': null,
        'probe-summary-badges': null,
        'probe-history-table-body': null,
        'probe-stream-counter': null,
        'debug-panel': null
    });

    // 1. TopologyGraph skips DataSet.update() when visual state/color has not changed
    const bus = new EventBus();
    const graph = new TopologyGraph('topo-container', bus);
    graph.draw({
        nodes: [{ id: 'QPU-1', label: 'QPU-1', color: 'grey' }],
        edges: [{
            id: 'e-quantum',
            from: 'QPU-1',
            to: 'BSM-1',
            channel_type: 'quantum',
            base_color: 'blue',
            color: '#cccccc',
            width: 1,
            dashes: [2, 4]
        }]
    });

    graph.updateNodeState('QPU-1', 'IN_SPEC');
    assert.equal(graph.getNodes().updateCallCount, 1);
    // Repeated identical state updates must NOT trigger vis.DataSet.update
    graph.updateNodeState('QPU-1', 'IN_SPEC');
    graph.updateNodeState('QPU-1', 'IN_SPEC');
    assert.equal(graph.getNodes().updateCallCount, 1);

    graph.updateLinkState('QPU-1', 'BSM-1', 'QUANTUM_UP', {
        is_quantum: true,
        probe_tx_count: 1,
        last_probe_info: { tof: 0.01, vlink: 'QPU-1:2->BSM-1:1' }
    });
    assert.equal(graph.getEdges().updateCallCount, 1);

    // Subsequent periodic probes in the same QUANTUM_UP state update tooltip in-place without calling DataSet.update
    graph.updateLinkState('QPU-1', 'BSM-1', 'QUANTUM_UP', {
        is_quantum: true,
        probe_tx_count: 2,
        last_probe_info: { tof: 0.012, vlink: 'QPU-1:2->BSM-1:1' }
    });
    assert.equal(graph.getEdges().updateCallCount, 1);
    assert.match(graph.getEdges().get('e-quantum').title, /Probes: 2/);

    // 2. ProbeTable does not re-ingest evicted probe_history entries once >40 events have been seen
    const probeTable = new ProbeTable('probe-tbody');
    const history50 = Array.from({ length: 50 }, (_, idx) => ({
        ts: new Date((1700000000 + idx) * 1000).toISOString(),
        seq: idx + 1,
        probe_id: `probe-${idx + 1}`,
        tof: 0.01,
        counts: 1,
        status: 'ok',
        state: 'QUANTUM_UP'
    }));
    const payload = [{
        src_cid: 'QPU-1',
        dst_cid: 'BSM-1',
        channel_id: '2',
        is_quantum: true,
        state: 'QUANTUM_UP',
        probe_tx_count: 50,
        last_probe_id: 'probe-50',
        probe_history: history50
    }];
    probeTable.loadFromServer(payload, { isPoll: false });
    assert.equal(probeTable._probeEvents.size, 40);

    // Polling again with the exact same 50-entry history must detect 0 new events and NOT re-render
    let renderCount = 0;
    const origRender = probeTable.render.bind(probeTable);
    probeTable.render = (...args) => { renderCount += 1; return origRender(...args); };
    probeTable.loadFromServer(payload, { isPoll: true });
    assert.equal(renderCount, 0);

    // 3. DebugPanel bounds messages and truncates oversized payloads
    const debug = new DebugPanel('debug-panel', { maxMessages: 5, maxMessageLength: 20 });
    for (let i = 0; i < 10; i++) {
        debug.addMessage(`msg-${i}-abcdefghijklmnopqrstuvwxyz`);
    }
    assert.equal(debug._messages.length, 5);
    assert.ok(debug._messages.every(m => m.length <= 23));
    assert.match(registry['debug-panel'].value, /msg-9/);

    // 4. CalibrationChart initializes missing agent data and caps resultHistory at 50
    const agentCalibrationData = {};
    const calibChart = new CalibrationChart({ agentCalibrationData, chartCache: {} });
    for (let i = 0; i < 65; i++) {
        calibChart.handleTaskResult({
            rid: 'QPU-1',
            value: {
                name: 'Rabi Frequency',
                result: { idx: i },
                created_at: 1700000000 + i
            }
        });
    }
    const hist = agentCalibrationData['QPU-1'].resultHistory.get('QPU-1-RabiFrequency');
    assert.equal(hist.length, 50);
    assert.deepEqual(hist[0].result, { idx: 64 });
});

test('Bringing down QPU-1 and BSM-1_2 transitions both to UNKNOWN (grey) and marks classical/quantum links DOWN while keeping QPU-2 IN_SPEC', () => {
    const { registry, createEl } = setupMockDom({
        'topo-container': null,
        'agent-tbody': null,
        'probe-tbody': null,
        'probe-summary-badges': null,
        'probe-history-table-body': null,
        'probe-stream-counter': null
    });

    const bus = new EventBus();
    const store = new AgentStore(bus);
    const nowSec = Date.now() / 1000;
    store.loadFromServer([
        { systemSettings: { ID: 'QPU-1', type: 'MNode' }, state: { value: 'IN_SPEC' }, last_seen: nowSec - 2 },
        { systemSettings: { ID: 'BSM-1_2', type: 'BSMNode' }, state: { value: 'IN_SPEC' } }, // lastSeen: 'never'
        { systemSettings: { ID: 'QPU-2', type: 'MNode' }, state: { value: 'IN_SPEC' }, last_seen: nowSec - 1 }
    ]);
    const nodes = store.getAll();

    const graph = new TopologyGraph('topo-container', bus);
    graph.draw({
        nodes: [
            { id: 'QPU-1', label: 'QPU-1', color: '#32CD32' },
            { id: 'BSM-1_2', label: 'BSM-1_2', color: '#32CD32' },
            { id: 'QPU-2', label: 'QPU-2', color: '#32CD32' }
        ],
        edges: [
            {
                id: 'e-c-bsm-qpu1',
                from: 'BSM-1_2',
                to: 'QPU-1',
                channel_type: 'classical',
                base_color: 'purple',
                color: 'purple',
                width: 2,
                opacity: 0.9,
                dashes: false,
                title: 'classical (CONTROL_UP)'
            },
            {
                id: 'e-q-qpu1-bsm',
                from: 'QPU-1',
                to: 'BSM-1_2',
                channel_type: 'quantum',
                base_color: 'blue',
                color: 'blue',
                width: 3,
                opacity: 1.0,
                dashes: false,
                title: 'quantum (QUANTUM_UP)'
            },
            {
                id: 'e-c-qpu1-qpu2',
                from: 'QPU-1',
                to: 'QPU-2',
                channel_type: 'classical',
                base_color: 'purple',
                color: 'purple',
                width: 2,
                opacity: 0.9,
                dashes: false,
                title: 'classical (CONTROL_UP)'
            }
        ]
    });

    const probeTable = new ProbeTable('probe-tbody', {
        getTopoNodes: () => graph.getNodes(),
        getTopoEdges: () => graph.getEdges(),
        isAgentUnknown: (agentId) => {
            const n = nodes[agentId];
            return Boolean(n && (n.state === 'UNKNOWN' || (typeof n.lastSeen === 'number' && n.lastSeen > 20)));
        },
        onLinkUpdated: (ls) => {
            graph.updateLinkState(ls.src_cid, ls.dst_cid, ls.state, ls);
        }
    });

    probeTable.loadFromServer([
        { src_cid: 'BSM-1_2', dst_cid: 'QPU-1', channel_id: '1', is_quantum: false, state: 'CONTROL_UP' },
        { src_cid: 'QPU-1', dst_cid: 'BSM-1_2', channel_id: '2', is_quantum: true, state: 'QUANTUM_UP' },
        { src_cid: 'QPU-1', dst_cid: 'QPU-2', channel_id: '1', is_quantum: false, state: 'CONTROL_UP' }
    ]);

    const agentTable = new AgentTable('agent-tbody', {
        getTopoNodes: () => graph.getNodes(),
        onStateChange: (agentId, state) => {
            graph.updateNodeState(agentId, state);
            if (state === 'UNKNOWN' || state === 'grey') {
                graph.markNodeLinksDown(agentId);
                probeTable.markAgentLinksDown(agentId);
            }
        }
    });

    // Setup DOM cells for all 3 agents
    const cells = [];
    registry._statusIcons = {};
    registry._stateCells = {};
    ['QPU-1', 'BSM-1_2', 'QPU-2'].forEach(id => {
        const lsCell = createEl('td');
        lsCell.setAttribute('data-id', id);
        cells.push(lsCell);
        registry._statusIcons[id] = createEl('span');
        registry._stateCells[id] = createEl('td');
    });
    registry._lastSeenCells = cells;

    // Advance 21 ticks: QPU-2 keeps sending heartbeats (lastSeen reset to 0),
    // while QPU-1 (numeric lastSeen) and BSM-1_2 (started at 'never') are down
    for (let tick = 0; tick < 21; tick++) {
        nodes['QPU-2'].lastSeen = 0;
        agentTable.incrementLastSeen(nodes);
    }

    // Both QPU-1 and BSM-1_2 must be UNKNOWN (grey) in AgentTable and TopologyGraph
    assert.equal(nodes['QPU-1'].state, 'UNKNOWN');
    assert.equal(nodes['BSM-1_2'].state, 'UNKNOWN');
    assert.equal(registry._stateCells['QPU-1'].textContent, 'UNKNOWN');
    assert.equal(registry._stateCells['BSM-1_2'].textContent, 'UNKNOWN');
    assert.equal(registry._statusIcons['QPU-1'].style.backgroundColor, 'grey');
    assert.equal(registry._statusIcons['BSM-1_2'].style.backgroundColor, 'grey');
    assert.equal(graph.getNodes().get('QPU-1').color.background, 'grey');
    assert.equal(graph.getNodes().get('BSM-1_2').color.background, 'grey');

    // QPU-2 must remain IN_SPEC (#32CD32 green)
    assert.equal(nodes['QPU-2'].state, 'IN_SPEC');
    assert.equal(registry._stateCells['QPU-2'].textContent, 'IN_SPEC');
    assert.equal(registry._statusIcons['QPU-2'].style.backgroundColor, '#32CD32');
    assert.equal(graph.getNodes().get('QPU-2').color.background, '#32CD32');

    // Classical and quantum links touching QPU-1 or BSM-1_2 must be DOWN in both TopologyGraph and ProbeTable
    for (const edgeId of ['e-c-bsm-qpu1', 'e-q-qpu1-bsm', 'e-c-qpu1-qpu2']) {
        const edge = graph.getEdges().get(edgeId);
        assert.equal(edge.color, '#cccccc');
        assert.equal(edge.width, 1);
        assert.deepEqual(edge.dashes, [2, 4]);
        assert.match(edge.title, /\(DOWN\)/);
    }
    probeTable._links.forEach(entry => {
        assert.equal(entry.state, 'DOWN');
    });
});

test('Bringing downed agents QPU-1 and BSM-1_2 back up dynamically adds missing links and restores DOWN links in TopologyGraph', () => {
    const { registry, createEl } = setupMockDom({
        'topo-container': null,
        'agent-tbody': null,
        'probe-tbody': null,
        'probe-summary-badges': null,
        'probe-history-table-body': null,
        'probe-stream-counter': null
    });

    const bus = new EventBus();
    const store = new AgentStore(bus);
    const nowSec = Date.now() / 1000;
    // Initially QPU-1 and BSM-1_2 are down (UNKNOWN), only QPU-2 is up (IN_SPEC)
    store.loadFromServer([
        { systemSettings: { ID: 'QPU-1', type: 'MNode' }, state: { value: 'UNKNOWN' }, last_seen: 0 },
        { systemSettings: { ID: 'BSM-1_2', type: 'BSMNode' }, state: { value: 'UNKNOWN' }, last_seen: 0 },
        { systemSettings: { ID: 'QPU-2', type: 'MNode' }, state: { value: 'IN_SPEC' }, last_seen: nowSec - 1 }
    ]);
    const nodes = store.getAll();

    // Simulate dashboard loaded while QPU-1 and BSM-1_2 were down:
    // initial topology has NO edges for QPU-1 or BSM-1_2
    const graph = new TopologyGraph('topo-container', bus);
    graph.draw({
        nodes: [
            { id: 'QPU-1', label: 'QPU-1', color: 'grey' },
            { id: 'BSM-1_2', label: 'BSM-1_2', color: 'grey' },
            { id: 'QPU-2', label: 'QPU-2', color: '#32CD32' }
        ],
        edges: []
    });
    assert.equal(graph.getEdges().get().length, 0);

    const probeTable = new ProbeTable('probe-tbody', {
        getTopoNodes: () => graph.getNodes(),
        getTopoEdges: () => graph.getEdges(),
        isAgentUnknown: (agentId) => {
            const n = nodes[agentId];
            return Boolean(n && (n.state === 'UNKNOWN' || (typeof n.lastSeen === 'number' && n.lastSeen > 20)));
        },
        onLinkUpdated: (ls) => {
            graph.updateLinkState(ls.src_cid, ls.dst_cid, ls.state, ls);
        }
    });

    const agentTable = new AgentTable('agent-tbody', {
        getTopoNodes: () => graph.getNodes(),
        onStateChange: (agentId, state) => {
            graph.updateNodeState(agentId, state);
            if (state === 'UNKNOWN' || state === 'grey') {
                graph.markNodeLinksDown(agentId);
                probeTable.markAgentLinksDown(agentId);
            }
        }
    });

    const cells = [];
    registry._statusIcons = {};
    registry._stateCells = {};
    ['QPU-1', 'BSM-1_2', 'QPU-2'].forEach(id => {
        const lsCell = createEl('td');
        lsCell.setAttribute('data-id', id);
        cells.push(lsCell);
        registry._statusIcons[id] = createEl('span');
        registry._stateCells[id] = createEl('td');
    });
    registry._lastSeenCells = cells;

    // Now bring QPU-1 and BSM-1_2 back up
    nodes['QPU-1'].lastSeen = 0;
    nodes['QPU-1'].state = 'IN_SPEC';
    nodes['BSM-1_2'].lastSeen = 0;
    nodes['BSM-1_2'].state = 'IN_SPEC';
    agentTable.updateLastSeenDisplay(nodes);

    assert.equal(graph.getNodes().get('QPU-1').color.background, '#32CD32');
    assert.equal(graph.getNodes().get('BSM-1_2').color.background, '#32CD32');

    // 1. Live MQTT linkStateUpdate dynamically adds missing quantum and classical edges to TopologyGraph
    bus.emit('mqtt:link:stateUpdate', {
        src_cid: 'QPU-1',
        dst_cid: 'BSM-1_2',
        state: 'QUANTUM_UP',
        value: {
            src_cid: 'QPU-1',
            dst_cid: 'BSM-1_2',
            channel_id: '3',
            is_quantum: true,
            state: 'QUANTUM_UP',
            probe_tx_count: 2,
            last_probe_info: { tof: 0.0085, vlink: 'QPU-1:3->BSM-1_2:3' }
        }
    });
    bus.emit('mqtt:link:stateUpdate', {
        src_cid: 'BSM-1_2',
        dst_cid: 'QPU-1',
        state: 'CONTROL_UP',
        value: {
            src_cid: 'BSM-1_2',
            dst_cid: 'QPU-1',
            channel_id: '3',
            is_quantum: false,
            state: 'CONTROL_UP'
        }
    });

    const qEdge = graph.getEdges().get('QPU-1->BSM-1_2:quantum');
    const cEdge = graph.getEdges().get('BSM-1_2->QPU-1:classical');
    assert.ok(qEdge, 'Quantum edge QPU-1->BSM-1_2 should be dynamically added');
    assert.equal(qEdge.color, 'blue');
    assert.equal(qEdge.width, 3);
    assert.equal(qEdge.dashes, false);
    assert.match(qEdge.title, /quantum \(QUANTUM_UP\)/);

    assert.ok(cEdge, 'Classical edge BSM-1_2->QPU-1 should be dynamically added');
    assert.equal(cEdge.color, 'purple');
    assert.equal(cEdge.width, 2);
    assert.equal(cEdge.dashes, false);
    assert.equal(cEdge.title, 'classical (CONTROL_UP)');

    // 2. Polling /api/link_states via ProbeTable.loadFromServer also adds any remaining recovered links (e.g. QPU-2 <-> BSM-1_2)
    probeTable.loadFromServer([
        { src_cid: 'QPU-2', dst_cid: 'BSM-1_2', channel_id: '3', is_quantum: true, state: 'QUANTUM_UP' },
        { src_cid: 'BSM-1_2', dst_cid: 'QPU-2', channel_id: '4', is_quantum: false, state: 'CONTROL_UP' }
    ], { isPoll: true });

    const qEdge2 = graph.getEdges().get('QPU-2->BSM-1_2:quantum');
    const cEdge2 = graph.getEdges().get('BSM-1_2->QPU-2:classical');
    assert.ok(qEdge2, 'Quantum edge QPU-2->BSM-1_2 should be added on poll');
    assert.equal(qEdge2.color, 'blue');
    assert.equal(qEdge2.width, 3);
    assert.ok(cEdge2, 'Classical edge BSM-1_2->QPU-2 should be added on poll');
    assert.equal(cEdge2.color, 'purple');
    assert.equal(cEdge2.width, 2);
    assert.equal(graph.getEdges().get().length, 4);
});


test('PageNavigator switches dashboard pages, updates active nav/tab states, and refreshes topology view', () => {
    const { createEl, registry } = setupMockDom({
        'topology-container': null,
        'page-topology': null,
        'page-links': null,
        'page-experiments': null,
        'page-debug': null,
        'debug-panel': null
    });

    const navTopology = createEl('a');
    navTopology.setAttribute('data-page-nav', 'topology');
    const navLinks = createEl('a');
    navLinks.setAttribute('data-page-nav', 'links');
    const tabExperiments = createEl('button');
    tabExperiments.setAttribute('data-page-target', 'experiments');
    const tabDebug = createEl('button');
    tabDebug.setAttribute('data-page-target', 'debug');

    const origQuerySelectorAll = globalThis.document.querySelectorAll;
    globalThis.document.querySelectorAll = (sel) => {
        if (sel === '[data-page-nav], [data-page-target]') {
            return [navTopology, navLinks, tabExperiments, tabDebug];
        }
        return origQuerySelectorAll(sel);
    };

    const bus = new EventBus();
    const graph = new TopologyGraph('topology-container', bus);
    graph.draw({ nodes: [{ id: 'QPU-1', color: '#32CD32' }], edges: [] });
    let redrawCount = 0;
    let fitCount = 0;
    graph.getNetwork().redraw = () => { redrawCount += 1; };
    graph.getNetwork().fit = () => { fitCount += 1; };

    const debugPanel = new DebugPanel('debug-panel');
    debugPanel.addMessage('{"topic":"monitor"}');
    assert.equal(registry['debug-panel'].value, '{"topic":"monitor"}');

    const nav = new PageNavigator({
        defaultPage: 'topology',
        onPageChange: (page) => {
            if (page === 'topology') graph.refreshView();
            if (page === 'debug') debugPanel.flush();
        }
    });

    // 1. Resolve initial page from hash and query string aliases
    assert.equal(nav.resolveInitialPage('#links', ''), 'links');
    assert.equal(nav.resolveInitialPage('#calibrations', ''), 'experiments');
    assert.equal(nav.resolveInitialPage('', '?page=debug'), 'debug');
    assert.equal(nav.resolveInitialPage('#unknown-section', ''), 'topology');

    // 2. Switch to Links page: #page-links becomes visible/active, others get d-none
    nav.switchPage('links');
    assert.equal(nav.activePage, 'links');
    assert.equal(registry['page-links'].classList.contains('d-none'), false);
    assert.equal(registry['page-links'].classList.contains('active'), true);
    assert.equal(registry['page-topology'].classList.contains('d-none'), true);
    assert.equal(registry['page-experiments'].classList.contains('d-none'), true);
    assert.equal(registry['page-debug'].classList.contains('d-none'), true);
    assert.equal(navLinks.classList.contains('active'), true);
    assert.equal(navTopology.classList.contains('active'), false);

    // 3. Switch back to Topology page: triggers TopologyGraph.refreshView() (redraw + fit)
    nav.switchPage('topology');
    assert.equal(nav.activePage, 'topology');
    assert.equal(registry['page-topology'].classList.contains('d-none'), false);
    assert.equal(registry['page-links'].classList.contains('d-none'), true);
    assert.equal(redrawCount, 1);
    assert.equal(fitCount, 1);

    // 4. DebugPanel.clear() empties buffered messages and textarea
    debugPanel.clear();
    assert.equal(registry['debug-panel'].value, '');
    assert.equal(debugPanel._messages.length, 0);

    // 5. ProbeTable.getLinkSummary() counts UP (QUANTUM_UP + CONTROL_UP) vs total links from Map
    const probeTable = new ProbeTable('probe-table-body');
    probeTable.loadFromServer([
        { src_cid: 'QPU-1', dst_cid: 'BSM-1_2', channel_id: '3', is_quantum: true, state: 'QUANTUM_UP' },
        { src_cid: 'BSM-1_2', dst_cid: 'QPU-1', channel_id: '3', is_quantum: false, state: 'CONTROL_UP' },
        { src_cid: 'QPU-2', dst_cid: 'BSM-1_2', channel_id: '3', is_quantum: true, state: 'DOWN' }
    ]);
    assert.deepEqual(probeTable.getLinkSummary(), { up: 2, total: 3 });
});

test('PolTrackingChart queries stored calibration result from DB on openModal and renders replayed series', async () => {
    const { registry } = setupMockDom({
        'pol-chart': null,
        'polChartModal': null
    });
    registry['pol-chart'].getContext = () => ({});

    globalThis.Chart = class {
        constructor(ctx, cfg) {
            this.ctx = ctx;
            this.data = cfg.data;
            this.options = cfg.options;
            this.updateCount = 0;
        }
        update() {
            this.updateCount += 1;
        }
    };
    globalThis.bootstrap = {
        Modal: class {
            constructor(el) { this.el = el; }
            show() {}
        }
    };

    const sampleSeries = [
        {
            ts: 1700000000.0,
            pol_tracking: {
                Bob_H1: 0.01, Bob_D2: 0.02, Bob_H2: 0.015,
                Alice_H1: 0.03, Alice_D2: 0.025, Alice_H2: 0.2306
            }
        },
        {
            ts: 1700000000.5,
            pol_tracking: {
                Bob_H1: 0.005, Bob_D2: 0.008, Bob_H2: 0.006,
                Alice_H1: 0.009, Alice_D2: 0.007, Alice_H2: 0.0189
            }
        }
    ];

    const queriedCalls = [];
    const fakeApiClient = {
        getCalibrations: async (opts = {}) => {
            queriedCalls.push(opts);
            return [{
                id: opts.calId || 'cal-db-latest',
                status: { code: 0, value: 'OK' },
                result: {
                    'bsm1_2': {
                        agentId: 'bsm1_2',
                        status: { code: 0, value: 'OK' },
                        result: {
                            status: 'done',
                            samples_replayed: 2,
                            stabilized: true,
                            pol_tracking_series: sampleSeries
                        }
                    }
                }
            }];
        }
    };

    const polChart = new PolTrackingChart('pol-chart', 'polChartModal', { apiClient: fakeApiClient });
    const loaded = await polChart.openModal({ id: 'cal-123' });
    assert.equal(loaded, true);
    assert.deepEqual(queriedCalls, [{ calId: 'cal-123' }]);

    const aliceH2 = polChart._chart.data.datasets.find(d => d.label === 'Alice_H2');
    assert.equal(aliceH2.data.length, 2);
    assert.deepEqual(aliceH2.data[0], { x: 1700000000.0, y: 0.2306 });
    assert.deepEqual(aliceH2.data[1], { x: 1700000000.5, y: 0.0189 });

    // Opening without a specific calibration ID queries { last: true } from the DB
    await polChart.openModal();
    assert.deepEqual(queriedCalls[1], { last: true });
});

test('Experiment and Link Calibration tables display RUNNING while running and transition to OK/FAILED in-place', () => {
    const { registry, createEl } = setupMockDom({
        'exp-table-body': null,
        'calibration-table-body': null
    });

    const bus = new EventBus();
    const expStore = new ExperimentStore(bus);
    expStore.loadFromServer({
        experiments: [],
        cal_type_map: { 1: 'Link Stabilization', 2: 'BSM Polarization' },
        request_types: ['spgRequest', 'egpRequest', 'bsmRequest']
    });

    const expTable = new ExperimentTable('exp-table-body');
    const calibrations = {};
    const calTable = new CalibrationTable('calibration-table-body', { calibrations });

    // 1. Experiment starts in RUNNING state -> ExperimentTable shows RUNNING without danger styling
    const runningExp = {
        id: 'exp-run-12345678',
        type: 'experiment',
        created_at: 1700000100,
        parameters: { exp_name: 'Entanglement Generation', path: ['QPU-1', 'BSM-1', 'QPU-2'] },
        status: { code: 8, value: 'RUNNING' }
    };
    assert.equal(getApiError(runningExp), null);
    expStore.addExperiments([runningExp]);
    expTable.render(expStore.getExperiments(), true);

    assert.equal(expStore.getExperiments().length, 1);
    assert.equal(registry['exp-table-body'].children.length, 1);
    const expRunningRow = registry['exp-table-body'].children[0];
    assert.equal(expRunningRow.classList.contains('table-danger'), false);
    assert.match(expRunningRow.innerHTML, /<td class="text-primary fw-bold">RUNNING<\/td>/);

    // 2. Experiment finishes with OK -> ExperimentStore updates in-place (no duplicate row) and status becomes OK
    const completedExp = {
        ...runningExp,
        status: { code: 0, value: 'OK' }
    };
    expStore.addExperiments([completedExp]);
    expTable.render(expStore.getExperiments(), true);

    assert.equal(expStore.getExperiments().length, 1);
    assert.equal(registry['exp-table-body'].children.length, 1);
    const expDoneRow = registry['exp-table-body'].children[0];
    assert.equal(expDoneRow.classList.contains('table-danger'), false);
    assert.match(expDoneRow.innerHTML, /<td class="">OK<\/td>/);

    // 3. Link calibration starts in RUNNING state -> CalibrationTable shows RUNNING
    const runningCal = {
        id: 'cal-run-87654321',
        type: 'calibration',
        created_at: 1700000200,
        parameters: { exp_params: { type: 1, src: 'QPU-1', dst: 'BSM-1', power: 0.1, cal_light: 'H' } },
        status: { code: 8, value: 'RUNNING' }
    };
    calibrations[runningCal.id] = runningCal;
    calTable.render(calibrations, true, expStore.getCalTypeMap());

    assert.equal(registry['calibration-table-body'].children.length, 1);
    const calRow = registry['calibration-table-body'].children[0];
    assert.equal(calRow.id, 'calib-cal-run-87654321');
    assert.match(calRow.innerHTML, /<td class="status-cell text-primary fw-bold">RUNNING<\/td>/);

    // Attach mock statusCell for updateRow()
    const statusCell = createEl('td');
    statusCell.className = 'status-cell text-primary fw-bold';
    statusCell.textContent = 'RUNNING';
    calRow.querySelector = (sel) => (sel === '.status-cell' ? statusCell : null);
    registry['calib-cal-run-87654321'] = calRow;

    // 4. Calibration finishes -> updateRow transitions status cell from RUNNING to OK
    calTable.updateRow({
        id: 'cal-run-87654321',
        status: { code: 0, value: 'OK' }
    });
    assert.equal(statusCell.textContent, 'OK');
    assert.equal(statusCell.classList.contains('text-success'), true);
    assert.equal(statusCell.classList.contains('fw-bold'), false);
    assert.equal(phaseToColorClass('RUNNING'), 'text-primary fw-bold');
    assert.equal(phaseToColorClass('OK'), 'text-success');
});

test('CalibrationFormModal filters source to QNode and destination to BSMNode with LBNL-Q -> LBNL-BSM default', () => {
    const prevDocument = globalThis.document;
    const elements = {};
    const makeSelect = (id) => ({
        id,
        children: [],
        _innerHTML: '',
        value: '',
        set innerHTML(v) {
            this._innerHTML = v;
            if (v === '') this.children = [];
        },
        get innerHTML() { return this._innerHTML; },
        appendChild(opt) {
            this.children.push(opt);
            if (!this.value && opt.value) this.value = opt.value;
        },
    });
    ['calibrationType', 'source', 'destination', 'egpSource', 'egpDestination', 'bellState'].forEach(id => {
        elements[id] = makeSelect(id);
    });
    globalThis.document = {
        getElementById: (id) => elements[id] || null,
        createElement: () => ({ value: '', textContent: '' }),
    };
    try {
        const modal = new CalibrationFormModal('CalibrationModal');
        modal.populateDropdowns({ 1: 'Polarization' }, [
            { systemSettings: { ID: 'UCB-BSM', type: 'BSMNode' } },
            { systemSettings: { ID: 'LBNL-Q', type: 'QNode' } },
            { systemSettings: { ID: 'UCB-Q', type: 'QNode' } },
            { systemSettings: { ID: 'LBNL-SWITCH', type: 'OpticalSwitch' } },
            { systemSettings: { ID: 'LBNL-BSM', type: 'BSMNode' } },
        ]);
        assert.deepEqual(elements.source.children.map(o => o.value), ['LBNL-Q', 'UCB-Q']);
        assert.deepEqual(elements.destination.children.map(o => o.value), ['UCB-BSM', 'LBNL-BSM']);
        assert.equal(elements.source.value, 'LBNL-Q');
        assert.equal(elements.destination.value, 'LBNL-BSM');
    } finally {
        globalThis.document = prevDocument;
    }
});

test('MqttClient emits mqtt:link:calibrationState for linkCalibrationState monitor events', () => {
    const bus = new EventBus();
    const client = new MqttClient(bus, 'localhost', 8080);
    let captured = null;
    bus.on('mqtt:link:calibrationState', (evt) => { captured = evt; });

    client._onMessage({
        topic: 'monitor',
        payloadString: JSON.stringify({
            eventType: 'linkCalibrationState',
            rid: 'LBNL-Q->LBNL-BSM',
            ts: 1700000100.5,
            value: { policy_id: 'pol-1', state: 'IN_SPEC', in_band: false }
        })
    });

    assert.ok(captured);
    assert.equal(captured.rid, 'LBNL-Q->LBNL-BSM');
    assert.equal(captured.value.policy_id, 'pol-1');
    assert.equal(captured.value.state, 'IN_SPEC');
    assert.equal(captured.value.in_band, false);
});

test('CalibrationFormModal submits one-shot or periodic calibration and validates periodicity > duration', async () => {
    const prevDocument = globalThis.document;
    const prevFetch = globalThis.fetch;
    const prevBootstrap = globalThis.bootstrap;
    const prevAlert = globalThis.alert;

    const makeClassList = (initial = []) => {
        const set = new Set(initial);
        return {
            add: (c) => set.add(c),
            remove: (c) => set.delete(c),
            contains: (c) => set.has(c),
        };
    };

    const elements = {
        calibrationType: { value: '1' },
        source: { value: 'LBNL-Q' },
        destination: { value: 'LBNL-BSM' },
        power: { value: '0.1' },
        light: { value: 'H' },
        calPeriodicToggle: { checked: false, listeners: {}, addEventListener(ev, fn) { this.listeners[ev] = fn; } },
        calPeriodicFields: { classList: makeClassList(['d-none']) },
        calPeriodicitySec: { value: '30' },
        calDurationSec: { value: '3' },
        calEarlyShiftSec: { value: '2' },
        calMaxDelaySec: { value: '' },
        calInBand: { checked: false },
        CalibrationModal: { id: 'CalibrationModal' },
    };

    const fetchCalls = [];
    const alerts = [];
    let hiddenCalls = 0;
    let periodicCallbackCount = 0;

    globalThis.alert = (msg) => alerts.push(msg);

    globalThis.document = {
        getElementById: (id) => elements[id] || null,
        createElement: () => ({ className: '', innerHTML: '', classList: makeClassList() }),
    };
    globalThis.bootstrap = {
        Modal: {
            getInstance: () => ({ hide: () => { hiddenCalls += 1; } }),
            getOrCreateInstance: () => ({ show: () => {} }),
        }
    };
    globalThis.fetch = async (url, opts) => {
        fetchCalls.push({ url, opts });
        return {
            ok: true,
            status: 200,
            json: async () => ({ status: { code: 0, value: 'OK' }, calibrations: [{ id: 'pol-1' }] })
        };
    };

    try {
        const modal = new CalibrationFormModal('CalibrationModal', {
            onPeriodicStarted: () => { periodicCallbackCount += 1; }
        });
        modal.bindEvents();

        // 1. One-shot mode -> POST api/calibrate
        await modal.submit();
        assert.equal(fetchCalls.length, 1);
        assert.match(fetchCalls[0].url, /^api\/calibrate\?/);
        assert.equal(periodicCallbackCount, 0);
        assert.equal(hiddenCalls, 1);

        // 2. Toggle periodic mode -> reveals #calPeriodicFields
        elements.calPeriodicToggle.checked = true;
        elements.calPeriodicToggle.listeners.change();
        assert.equal(elements.calPeriodicFields.classList.contains('d-none'), false);

        // 3. Invalid duration >= periodicity -> rejected without fetch
        elements.calPeriodicitySec.value = '3';
        elements.calDurationSec.value = '5';
        const invalidRes = await modal.submit();
        assert.equal(invalidRes, null);
        assert.equal(fetchCalls.length, 1);
        assert.match(alerts[alerts.length - 1], /greater than Duration/);

        // 4. Valid periodic + out-of-band WDM -> POST api/calibration/periodic
        elements.calPeriodicitySec.value = '30';
        elements.calDurationSec.value = '3';
        elements.calEarlyShiftSec.value = '2';
        elements.calMaxDelaySec.value = '';
        elements.calInBand.checked = false;
        await modal.submit();

        assert.equal(fetchCalls.length, 2);
        const urlObj = new URL(fetchCalls[1].url, 'http://localhost');
        assert.equal(urlObj.pathname, '/api/calibration/periodic');
        assert.equal(urlObj.searchParams.get('src'), 'LBNL-Q');
        assert.equal(urlObj.searchParams.get('dst'), 'LBNL-BSM');
        assert.equal(urlObj.searchParams.get('periodicity_sec'), '30');
        assert.equal(urlObj.searchParams.get('duration_sec'), '3');
        assert.equal(urlObj.searchParams.get('early_shift_sec'), '2');
        assert.equal(urlObj.searchParams.get('max_delay_sec'), null);
        assert.equal(urlObj.searchParams.get('in_band'), 'false');
        assert.equal(periodicCallbackCount, 1);
        assert.equal(hiddenCalls, 2);
    } finally {
        globalThis.document = prevDocument;
        globalThis.fetch = prevFetch;
        globalThis.bootstrap = prevBootstrap;
        globalThis.alert = prevAlert;
    }
});

test('CalibrationTable.renderPeriodicPolicies renders IN_SPEC/OUT_OF_SPEC, mode badges, empty state, and Stop action', async () => {
    const prevDocument = globalThis.document;
    const { registry } = setupMockDom({
        'calibration-table-body': null,
        'periodic-cal-tbody': null,
        'periodic-cal-table': null,
        'periodic-cal-empty': null,
        'periodic-cal-count': null,
    });
    registry['periodic-cal-table'].classList.add('d-none');

    try {
        const calTable = new CalibrationTable('calibration-table-body');
        const stoppedIds = [];

        calTable.renderPeriodicPolicies({
            status: { code: 0, value: 'OK' },
            calibrations: [
                {
                    id: 'pol-oob',
                    src: 'LBNL-Q',
                    dst: 'LBNL-BSM',
                    periodicity_sec: 15,
                    duration_sec: 2,
                    in_band: false,
                    state: 'IN_SPEC',
                    active: true,
                    runs_completed: 4,
                    runs_failed: 0,
                    next_due_ts: 1700000100,
                },
                {
                    id: 'pol-inband',
                    src: 'UCB-Q',
                    dst: 'UCB-BSM',
                    periodicity_sec: 30,
                    duration_sec: 3,
                    in_band: true,
                    state: 'OUT_OF_SPEC',
                    active: true,
                    runs_completed: 1,
                    runs_failed: 1,
                    next_due_ts: 1700000200,
                }
            ]
        }, {
            onStop: async (id) => { stoppedIds.push(id); }
        });

        assert.equal(registry['periodic-cal-count'].textContent, '2');
        assert.equal(registry['periodic-cal-empty'].classList.contains('d-none'), true);
        assert.equal(registry['periodic-cal-table'].classList.contains('d-none'), false);
        assert.equal(registry['periodic-cal-tbody'].children.length, 2);

        const row0 = registry['periodic-cal-tbody'].children[0];
        const row1 = registry['periodic-cal-tbody'].children[1];
        assert.match(row0.innerHTML, /LBNL-Q → LBNL-BSM/);
        assert.match(row0.innerHTML, /Out-of-Band WDM/);
        assert.match(row0.innerHTML, /bg-success">IN_SPEC/);
        assert.match(row1.innerHTML, /In-Band/);
        assert.match(row1.innerHTML, /bg-danger">OUT_OF_SPEC/);
        assert.match(row1.innerHTML, /1 ok \/ 1 fail/);

        // Click Stop button on first policy
        row0._stopButton.onclick();
        await Promise.resolve();
        assert.deepEqual(stoppedIds, ['pol-oob']);

        // Render empty list -> restores empty placeholder
        calTable.renderPeriodicPolicies([]);
        assert.equal(registry['periodic-cal-count'].textContent, '0');
        assert.equal(registry['periodic-cal-empty'].classList.contains('d-none'), false);
        assert.equal(registry['periodic-cal-table'].classList.contains('d-none'), true);
        assert.equal(registry['periodic-cal-tbody'].children.length, 0);
    } finally {
        globalThis.document = prevDocument;
    }
});

test('MqttClient in wsPath bridge mode connects via WebSocket and routes events cleanly', () => {
    const bus = new EventBus();
    const events = [];
    bus.on('mqtt:connected', () => events.push('connected'));
    bus.on('mqtt:agent:heartbeat', (p) => events.push(['heartbeat', p.rid]));
    bus.on('mqtt:link:stateUpdate', (p) => events.push(['link', p.src_cid, p.state]));

    const origWebSocket = globalThis.WebSocket;
    let openedUrl = null;
    let instance = null;
    globalThis.WebSocket = class MockWebSocket {
        constructor(url) {
            openedUrl = url;
            this.closed = false;
            instance = this;
        }
        close() {
            this.closed = true;
            if (this.onclose) this.onclose({ code: 1000, reason: 'client' });
        }
    };

    try {
        const mqtt = new MqttClient(bus, '127.0.0.1', 8081, { wsPath: '/api/ws', wsProto: 'wss:', wsHost: 'qncp.fabric:8443' });
        mqtt.connect();
        assert.equal(openedUrl, 'wss://qncp.fabric:8443/api/ws');

        instance.onopen();
        instance.onmessage({
            data: JSON.stringify({
                topic: 'monitor',
                payload: JSON.stringify({ eventType: 'agentHeartbeat', rid: 'QPU-1' })
            })
        });
        instance.onmessage({
            data: JSON.stringify({
                topic: 'monitor',
                payload: JSON.stringify({
                    eventType: 'linkStateUpdate',
                    value: { src_cid: 'QPU-1', dst_cid: 'BSM-1', channel_id: '1', state: 'QUANTUM_UP' }
                })
            })
        });

        assert.deepEqual(events, ['connected', ['heartbeat', 'QPU-1'], ['link', 'QPU-1', 'QUANTUM_UP']]);
        mqtt.disconnect();
        assert.equal(instance.closed, true);
    } finally {
        if (origWebSocket === undefined) {
            delete globalThis.WebSocket;
        } else {
            globalThis.WebSocket = origWebSocket;
        }
    }
});







