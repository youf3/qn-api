import { EventBus } from './core/EventBus.js';
import { ApiClient } from './core/ApiClient.js';
import { MqttClient } from './core/MqttClient.js';
import { showToast, getApiError, stateToIconColor } from './utils/formatters.js';
import { AgentStore } from './models/AgentStore.js';
import { CalibrationStore } from './models/CalibrationStore.js';
import { ExperimentStore } from './models/ExperimentStore.js';
import { DebugPanel } from './components/DebugPanel.js';
import { AgentTable } from './components/AgentTable.js';
import { ProbeTable } from './components/ProbeTable.js';
import { ExperimentTable } from './components/ExperimentTable.js';
import { CalibrationTable } from './components/CalibrationTable.js';
import { TopologyGraph } from './components/TopologyGraph.js';
import { PageNavigator } from './components/PageNavigator.js';
import { ExperimentModal } from './components/modals/ExperimentModal.js';
import { LongLivedModal } from './components/modals/LongLivedModal.js';
import { LongLivedPanel } from './components/LongLivedPanel.js';
import { CalibrationDetailsModal } from './components/modals/CalibrationDetailsModal.js';
import { CalibrationFormModal } from './components/modals/CalibrationFormModal.js';
import { PingModal } from './components/modals/PingModal.js';
import { SpgModal } from './components/modals/SpgModal.js';
import { EgpModal } from './components/modals/EgpModal.js';
import { AgentModal } from './components/modals/AgentModal.js';
import { BsmChart } from './components/charts/BsmChart.js';
import { HomChart } from './components/charts/HomChart.js';
import { PolTrackingChart } from './components/charts/PolTrackingChart.js';
import { TimeTaggerChart } from './components/charts/TimeTaggerChart.js';
import { CalibrationChart } from './components/charts/CalibrationChart.js';
import { DataChart } from './components/charts/DataChart.js';
import { HistogramChart } from './components/charts/HistogramChart.js';

/**
 * App — Main application bootstrap.
 *
 * Instantiates all stores, components, charts, and modals,
 * wires EventBus subscriptions, and sets up DOM event listeners.
 *
 * Usage (in main.html):
 *   const data = {{ data | tojson }};
 *   const app = new App(data);
 */
export class App {
    /**
     * @param {Object} data - Server-rendered data payload
     * @param {Object[]} data.nodes - Agent node list
     * @param {Object[]} data.calibrations - Calibration list
     * @param {Object[]} data.experiments - Experiment list
     * @param {Object} data.topology - Topology graph data
     * @param {string} data.ws_host - MQTT WebSocket host
     * @param {number} data.ws_port - MQTT WebSocket port
     */
    constructor(data, role = 'admin') {
        // Expose on window so inline onclick handlers can reach components
        window.app = this;

        this.role = role;
        // Extract username from the page context (passed by main.py)
        this.username = document.body.getAttribute('data-username') || 'unknown';
        console.log('View data:', data, 'Role:', role, 'Username:', this.username);

        // ── Instantiate core services ────────────────────────────────────
        this.eventBus = new EventBus();
        this.apiClient = new ApiClient();

        // ── Instantiate stores ───────────────────────────────────────────
        this.agentStore = new AgentStore(this.eventBus);
        this.calibrationStore = new CalibrationStore(this.eventBus);
        this.experimentStore = new ExperimentStore(this.eventBus);

        // Hydrate from server data
        this.initialLinkStates = data.link_states || [];
        this.agentStore.loadFromServer(data.nodes);
        this.calibrationStore.loadCalibrations(data.calibrations);
        this.experimentStore.loadFromServer(data);

        // ── Shared state references ──────────────────────────────────────
        this.nodes = this.agentStore.getAll();
        this.calibrations = this.calibrationStore.getAllCalibrations();
        this.agentCalibrationData = this.calibrationStore._agentData;
        this.chartCache = this.calibrationStore.getChartCache();
        this.activeAgentId = null;
        this.tokenCallbacks = {};
        this.expSortDescending = this.experimentStore.sortDescending.experiments;
        this.calSortDescending = this.experimentStore.sortDescending.calibrations;

        // ── Instantiate modal & monitor components ────────────────────────
        this.longLivedPanel = new LongLivedPanel({
            apiClient: this.apiClient,
            getUsername: () => this.username,
            getNodes: () => this._getModalNodeList(),
            onExperimentAction: (expId) => this._refreshExperimentById(expId),
            onUnknownExperiment: (expId) => this._refreshExperimentById(expId),
        });
        const expActionHandlers = {
            onPause: (exp) => this.longLivedPanel.pause(false, exp.id),
            onPauseYield: (exp) => this.longLivedPanel.pause(true, exp.id),
            onResume: (exp) => this.longLivedPanel.resume(exp.id),
            onCancel: (exp) => this.longLivedPanel.cancel(exp.id),
            onMonitor: (exp) => {
                this.switchPage('experiments');
                this.longLivedPanel.selectExperiment(exp.id, { fetchHistory: true, pinned: true });
            },
        };
        this.experimentModal = new ExperimentModal('ExperimentDetailsModal', {
            apiClient: this.apiClient,
            ...expActionHandlers,
        });
        this.longLivedModal = new LongLivedModal('LongLivedModal', {
            apiClient: this.apiClient,
            getUsername: () => this.username,
            getNodes: () => this._getModalNodeList(),
            onSubmitted: async (data) => {
                if (data?.rid) {
                    this.longLivedPanel._userPinnedSelection = false;
                    await this._refreshExperimentById(data.rid);
                    this.longLivedPanel.selectExperiment(data.rid, { fetchHistory: true, pinned: false });
                }
            },
        });
        this.calibDetailsModal = new CalibrationDetailsModal('CalibrationDetailsModal');
        this.calibFormModal = new CalibrationFormModal('CalibrationModal', {
            apiClient: this.apiClient,
            onPeriodicStarted: () => this._refreshPeriodicCalibrations(),
        });
        this.pingModal = new PingModal('AgentPingModal', {
            tokenCallbacks: this.tokenCallbacks
        });
        this.spgModal = new SpgModal('spgModal');
        this.egpModal = new EgpModal('EGPModal');
        this.agentModal = new AgentModal('AgentDetailsModal', {
            calibrationStore: this.calibrationStore,
            agentCalibrationData: this.agentCalibrationData,
            chartCache: this.chartCache,
            getActiveAgentId: () => this.activeAgentId,
            setActiveAgentId: (id) => { this.activeAgentId = id; },
            nodes: this.nodes
        });

        // ── Instantiate table components ─────────────────────────────────
        this.debugPanel = new DebugPanel('debug-panel');
        this.experimentTable = new ExperimentTable('exp-table-body', {
            cardSelector: '#exp-card',
            onOpenModal: (exp) => this.experimentModal.open(exp),
            ...expActionHandlers,
        });
        this.calibrationTable = new CalibrationTable('calibration-table-body', {
            cardSelector: '#cal-card',
            onOpenModal: (calib) => this.calibDetailsModal.open(calib),
            onOpenChart: (calib) => this.polChart.openModal(calib),
            calibrations: this.calibrations
        });
        this.topology = new TopologyGraph('topology-container', this.eventBus, {
            onDoubleClick: (nodeId) => this.agentModal.openFromTopology(nodeId)
        });
        this._downAgents = new Set();
        this.agentTable = new AgentTable('agent-table-body', {
            onOpenModal: (agentData) => this.agentModal.open(agentData),
            getTopoNodes: () => this.topology.getNodes(),
            onStateChange: (agentId, state) => {
                this.topology.updateNodeState(agentId, state);
                if (
                    state === 'UNKNOWN' ||
                    state === 'grey' ||
                    state === 'dead' ||
                    state === 'unknown'
                ) {
                    this._downAgents.add(agentId);
                    this.topology.markNodeLinksDown(agentId);
                    if (this.probeTable) {
                        this.probeTable.markAgentLinksDown(agentId);
                    }
                } else if (this._downAgents && this._downAgents.has(agentId)) {
                    this._downAgents.delete(agentId);
                    this._pollLinkStates(false);
                }
            }
        });
        this.probeTable = new ProbeTable('probe-table-body', {
            summaryId: 'probe-summary-badges',
            historyTbodyId: 'probe-history-table-body',
            streamCounterId: 'probe-stream-counter',
            getTopoNodes: () => this.topology.getNodes(),
            getTopoEdges: () => this.topology.getEdges(),
            isAgentUnknown: (agentId) => {
                const n = this.nodes && this.nodes[agentId];
                if (!n) return false;
                return (
                    n.state === 'UNKNOWN' ||
                    n.state === 'dead' ||
                    n.state === 'unknown' ||
                    (typeof n.lastSeen === 'number' && n.lastSeen > 20)
                );
            },
            onLinkUpdated: (ls) => {
                if (this.topology && ls) {
                    this.topology.updateLinkState(
                        ls.src_cid, ls.dst_cid, ls.state, ls
                    );
                }
                this._updatePageBadges();
            }
        });

        this.pageNavigator = new PageNavigator({
            defaultPage: 'topology',
            onPageChange: (page) => {
                if (page === 'topology' && this.topology) {
                    this.topology.refreshView();
                    if (typeof setTimeout === 'function') {
                        setTimeout(() => this.topology.refreshView(), 50);
                    }
                } else if (page === 'debug' && this.debugPanel) {
                    this.debugPanel.flush();
                } else if (page === 'experiments' && this.longLivedPanel) {
                    this.longLivedPanel.onPageShown();
                }
            }
        });

        // ── Instantiate chart components ─────────────────────────────────
        this.bsmChart = new BsmChart('bsm-chart');
        this.homChart = new HomChart('hom-chart');
        this.polChart = new PolTrackingChart('pol-chart', 'polChartModal', {
            apiClient: this.apiClient
        });
        this.ttChart = new TimeTaggerChart({
            wavepacketUCB: 'wavepacketChartUCB',
            collectionUCB: 'collectionRateChartUCB',
            wavepacketLBL: 'wavepacketChartLBL',
            collectionLBL: 'collectionRateChartLBL',
            labelUCB: 'photon-count-label-ucb',
            labelLBL: 'photon-count-label-lbnl'
        });
        this.calibChart = new CalibrationChart({
            agentCalibrationData: this.agentCalibrationData,
            chartCache: this.chartCache,
            agentModal: this.agentModal
        });
        // Wire circular dependency
        this.agentModal._calibChart = this.calibChart;

        // ── MQTT Client ──────────────────────────────────────────────────
        this.mqttClient = new MqttClient(
            this.eventBus,
            data.ws_host,
            data.ws_port,
            {
                wsPath: data.ws_path || '/api/ws',
                usePaho: Boolean(data.use_paho_mqtt),
                isKnownRequestType: (rtype) =>
                    this.experimentStore.isKnownRequestType(rtype)
            }
        );

        // ── Wire EventBus subscriptions ──────────────────────────────────
        this._wireEventBus();

        // ── DOM event listeners ──────────────────────────────────────────
        this._wireDomListeners();

        // ── Periodic tasks ───────────────────────────────────────────────
        setInterval(() => {
            this.agentTable.incrementLastSeen(this.nodes);
            this.probeTable.incrementAge();
            this._updatePageBadges();
            if (typeof document === 'undefined' || !document.hidden) {
                this.longLivedPanel.refreshTimelineWindow();
            }
        }, 1000);

        // ── Page load ────────────────────────────────────────────────────
        window.onload = () => this._onLoad();
    }

    /**
     * Switch the active dashboard page ('topology', 'links', 'experiments', 'debug').
     * @param {string} pageId
     * @param {Object} [options]
     * @returns {string}
     */
    switchPage(pageId, options = {}) {
        return this.pageNavigator.switchPage(pageId, options);
    }

    /**
     * Update live summary count badges on the dashboard page navigation tabs.
     * @private
     */
    _updatePageBadges() {
        if (typeof document === 'undefined') return;

        const agentsBadge = document.getElementById('nav-badge-agents');
        if (agentsBadge) {
            const nodeEntries = Object.values(this.nodes || {});
            const totalAgents = nodeEntries.length;
            const onlineAgents = nodeEntries.filter(
                n => n && n.state && n.state !== 'UNKNOWN' && n.state !== 'dead' && n.state !== 'unknown'
            ).length;
            agentsBadge.textContent = `${onlineAgents}/${totalAgents}`;
        }

        const linksBadge = document.getElementById('nav-badge-links');
        if (linksBadge && this.probeTable) {
            const { up, total } = this.probeTable.getLinkSummary();
            linksBadge.textContent = `${up}/${total}`;
        }

        const expBadge = document.getElementById('nav-badge-experiments');
        if (expBadge) {
            const expCount = (this.experimentStore.getExperiments() || []).filter(
                e => e && e.id && e.type === 'experiment'
            ).length;
            const calCount = Object.keys(this.calibrations || {}).length;
            expBadge.textContent = String(expCount + calCount);
        }

        const debugBadge = document.getElementById('nav-badge-debug');
        if (debugBadge && this.debugPanel) {
            debugBadge.textContent = String((this.debugPanel._messages || []).length);
        }
    }

    /** @private */
    _onLoad() {
        const initialPage = this.pageNavigator.resolveInitialPage();
        this.pageNavigator.switchPage(initialPage, { updateHash: false });
        this.topology.draw(this.experimentStore.getTopology());
        Object.entries(this.nodes || {}).forEach(([id, node]) => {
            if (node && node.state) {
                this.topology.updateNodeState(id, node.state);
            }
        });
        this.mqttClient.connect();
        this.agentTable.render(this.nodes);
        this.probeTable.loadFromServer(this.initialLinkStates);
        // Fetch fresh link_states and node states from API on load and poll periodically as fallback
        this._isPollingLinks = false;
        this._isPollingNodes = false;
        this._pollNodeStates().finally(() => this._pollLinkStates(false));
        setInterval(() => {
            this._pollNodeStates().finally(() => this._pollLinkStates(true));
        }, 5000);
        setInterval(() => {
            if (typeof document === 'undefined' || !document.hidden) {
                this.longLivedPanel.pollActiveTicks();
            }
        }, 2000);
        this.experimentTable.render(
            this.experimentStore.getExperiments(),
            this.expSortDescending
        );
        this.pingModal.populateNodeSelect(this.agentStore.nodeList());
        this.calibrationTable.render(
            this.calibrations,
            this.calSortDescending,
            this.experimentStore.getCalTypeMap()
        );
        this._refreshPeriodicCalibrations();
        this.calibFormModal.populateDropdowns(
            this.experimentStore.getCalTypeMap(),
            this.agentStore.nodeList()
        );
        this.spgModal.populateSources(this.agentStore.nodeList());
        this.longLivedModal.populateNodes(this._getModalNodeList());
        this.longLivedPanel.syncExperiments(this.experimentStore.getExperiments());
        if (initialPage === 'experiments') {
            this.longLivedPanel.onPageShown();
        }
        this._updatePageBadges();
    }

    /**
     * Fetch a single experiment record and update store, table, and long-lived panel.
     * @param {string} rid
     * @returns {Promise<void>}
     * @private
     */
    _refreshExperimentById(rid) {
        if (!rid) return Promise.resolve();
        return fetch(`api/experiments/${rid}?request=true`)
            .then(response => {
                if (!response.ok) {
                    return response.json().then(body => {
                        throw new Error(body.detail || body.error || `Status ${response.status}`);
                    }).catch(parseErr => {
                        if (parseErr.message && !parseErr.message.startsWith('Status')) {
                            throw parseErr;
                        }
                        throw new Error(`Request failed with status ${response.status}`);
                    });
                }
                return response.json();
            })
            .then(experimentData => {
                this.experimentStore.addExperiments(experimentData);
                this.experimentTable.render(
                    this.experimentStore.getExperiments(),
                    this.expSortDescending
                );
                this.longLivedPanel.syncExperiments(this.experimentStore.getExperiments());
                this._updatePageBadges();
            })
            .catch(error => console.error('Error fetching experiment data:', error.message));
    }

    /**
     * Merge agent records and topology graph nodes into a deduplicated node list for modals.
     * @returns {Array<Object>}
     * @private
     */
    _getModalNodeList() {
        const merged = new Map();
        const add = (n) => {
            const id = n?.systemSettings?.ID || n?.id;
            if (!id) return;
            const prev = merged.get(id);
            const hasType = Boolean(n?.systemSettings?.type || n?.type);
            if (!prev || (!prev.systemSettings?.type && !prev.type && hasType)) {
                merged.set(id, n);
            }
        };
        (this.agentStore.nodeList() || []).forEach(add);
        const topoNodes = this.experimentStore.getTopology()?.nodes;
        (Array.isArray(topoNodes) ? topoNodes : []).forEach(add);
        return Array.from(merged.values());
    }

    /** @private */
    _pollLinkStates(isPoll = true) {
        if (this._isPollingLinks) return;
        if (isPoll && typeof document !== 'undefined' && document.hidden) return;
        this._isPollingLinks = true;
        fetch('/api/link_states')
            .then(r => r.ok ? r.json() : null)
            .then(list => {
                if (Array.isArray(list) && list.length > 0) {
                    this.probeTable.loadFromServer(list, { isPoll });
                }
            })
            .catch(() => {})
            .finally(() => {
                this._isPollingLinks = false;
            });
    }

    /** @private */
    _pollNodeStates() {
        if (this._isPollingNodes) return Promise.resolve();
        if (typeof document !== 'undefined' && document.hidden) return Promise.resolve();
        this._isPollingNodes = true;
        return fetch('/api/node')
            .then(r => r.ok ? r.json() : null)
            .then(list => {
                if (!Array.isArray(list)) return;
                const nowSec = Date.now() / 1000;
                list.forEach(n => {
                    const id = n?.systemSettings?.ID;
                    if (!id || !this.nodes[id]) return;
                    const entry = this.nodes[id];
                    const rawState = n?.state?.value;
                    const normState = (
                        rawState === 'IN_SPEC' ||
                        rawState === 'OUT_OF_SPEC' ||
                        rawState === 'PARTIAL_OUT_OF_SPEC'
                    ) ? rawState : 'UNKNOWN';

                    if (typeof n.last_seen === 'number' && n.last_seen > 0) {
                        const age = Math.max(0, Math.round(nowSec - n.last_seen));
                        entry.lastSeen = age;
                        entry._unseenTicks = 0;
                        if (age <= 20 && normState !== 'UNKNOWN') {
                            entry.state = normState;
                            entry.lastState = normState;
                        } else {
                            entry.state = 'UNKNOWN';
                        }
                    } else if (n.last_seen === 0 || normState === 'UNKNOWN') {
                        entry.state = 'UNKNOWN';
                        if (typeof entry.lastSeen === 'number' && entry.lastSeen <= 20) {
                            entry.lastSeen = 21;
                        }
                    } else if (entry.lastSeen !== 'never' && entry.lastSeen <= 20) {
                        entry.state = normState;
                        entry.lastState = normState;
                    }
                });
                this.agentTable.updateLastSeenDisplay(this.nodes);
                const mergedNodes = this._getModalNodeList();
                if (
                    this.longLivedModal &&
                    mergedNodes.length > 0 &&
                    mergedNodes.length > this.longLivedModal.getNodeIds().length
                ) {
                    this.longLivedModal.populateNodes(mergedNodes);
                }
            })
            .catch(() => {})
            .finally(() => {
                this._isPollingNodes = false;
            });
    }

    /**
     * Fetch active periodic link calibration policies and render them.
     * @returns {Promise<void>}
     * @private
     */
    _refreshPeriodicCalibrations() {
        if (typeof document === 'undefined' || !document.getElementById('periodic-cal-tbody')) {
            return Promise.resolve();
        }
        return this.apiClient.getPeriodicCalibrations()
            .then(data => {
                this.calibrationTable.renderPeriodicPolicies(data, {
                    onStop: (policyId) => this._stopPeriodicCalibration(policyId),
                });
            })
            .catch(err => {
                console.warn('Failed to fetch periodic calibrations:', err);
            });
    }

    /**
     * Stop an active periodic link calibration policy by ID.
     * @param {string} policyId
     * @returns {Promise<void>}
     * @private
     */
    _stopPeriodicCalibration(policyId) {
        if (!policyId) return Promise.resolve();
        return this.apiClient.stopPeriodicCalibration(policyId)
            .then(data => {
                const apiErr = getApiError(data);
                if (apiErr) {
                    showToast(`Failed to stop periodic calibration: ${apiErr}`, 'danger');
                    return;
                }
                showToast('Periodic link calibration stopped', 'success');
                return this._refreshPeriodicCalibrations();
            })
            .catch(err => {
                showToast(`Failed to stop periodic calibration: ${err.message}`, 'danger');
                throw err;
            });
    }

    /** @private */
    _wireEventBus() {
        const eb = this.eventBus;

        eb.on('mqtt:connected', () => {
            this.longLivedPanel.setMqttConnected(true);
        });
        eb.on('mqtt:disconnected', () => {
            this.longLivedPanel.setMqttConnected(false);
        });

        // Agent heartbeat
        eb.on('mqtt:agent:heartbeat', ({ rid, raw }) => {
            if (!this.nodes[rid]) return;
            this.nodes[rid].lastSeen = 0;
            this.nodes[rid]._unseenTicks = 0;
            const icon = document.querySelector(`.status-icon[data-id="${rid}"]`);
            if (icon) {
                icon.classList.add('pulse');
                setTimeout(() => icon.classList.remove('pulse'), 500);
            }
            this.agentTable.updateLastSeenDisplay(this.nodes);
            this.debugPanel.addMessage(JSON.stringify(raw));
        });

        // Agent state change
        eb.on('mqtt:agent:state', ({ rid, value, raw }) => {
            if (!this.nodes[rid]) return;
            const normState = (
                value === 'IN_SPEC' ||
                value === 'OUT_OF_SPEC' ||
                value === 'PARTIAL_OUT_OF_SPEC'
            ) ? value : 'UNKNOWN';
            this.nodes[rid].state = normState;
            this.nodes[rid].iconColor = stateToIconColor({ value: normState });
            if (normState === 'UNKNOWN') {
                if (typeof this.nodes[rid].lastSeen === 'number' && this.nodes[rid].lastSeen <= 20) {
                    this.nodes[rid].lastSeen = 21;
                }
            } else {
                this.nodes[rid].lastSeen = 0;
                this.nodes[rid]._unseenTicks = 0;
                this.nodes[rid].lastState = normState;
            }
            this.agentTable.updateStatusIcon(this.nodes, rid, stateToIconColor);
            this.longLivedPanel.handleAgentState({ rid, value, ts: raw?.ts });
        });

        // Link & quantum probe state update
        eb.on('mqtt:link:stateUpdate', (payload) => {
            if (payload && (payload.state === 'CONTROL_UP' || payload.state === 'QUANTUM_UP')) {
                let revivedNode = false;
                [payload.src_cid, payload.dst_cid].forEach(cid => {
                    const n = cid && this.nodes && this.nodes[cid];
                    if (
                        n &&
                        (
                            n.state === 'UNKNOWN' ||
                            n.state === 'dead' ||
                            n.state === 'unknown' ||
                            n.lastSeen === 'never' ||
                            (typeof n.lastSeen === 'number' && n.lastSeen > 20)
                        )
                    ) {
                        n.lastSeen = 0;
                        n._unseenTicks = 0;
                        revivedNode = true;
                    }
                });
                if (revivedNode) {
                    this.agentTable.updateLastSeenDisplay(this.nodes);
                }
            }
            this.probeTable.handleUpdate(payload);
            if (payload && payload.raw) {
                const rawVal = payload.raw.value;
                if (rawVal && typeof rawVal === 'object' && 'probe_history' in rawVal) {
                    const { probe_history, ...restVal } = rawVal;
                    this.debugPanel.addMessage(JSON.stringify({ ...payload.raw, value: restVal }));
                } else {
                    this.debugPanel.addMessage(JSON.stringify(payload.raw));
                }
            }
        });

        // Agent task scheduler phase
        eb.on('mqtt:agent:taskPhase', ({ rid, value, raw }) => {
            const agentId = rid;
            if (!this.agentCalibrationData[agentId]) {
                this.agentCalibrationData[agentId] =
                    CalibrationStore.newCalibrationData();
            }
            const agentData = this.agentCalibrationData[agentId];
            const taskMap = agentData.tasks;

            if (value && value.dag_traversal === 'inspect' &&
                value.task_name && value.state) {
                const taskName = value.task_name;
                const taskState = value.state;
                const isNewTask = !taskMap.has(taskName);
                if (agentId === this.activeAgentId) {
                    if (isNewTask) {
                        this.agentModal.appendCalibrationAccordionTask(
                            agentId, taskName, taskState
                        );
                        taskMap.set(taskName, taskState);
                        agentData.totalTasks += 1;
                    } else {
                        taskMap.set(taskName, taskState);
                        this.agentModal.updateCalibrationTaskState(
                            agentId, taskName, taskState
                        );
                    }
                }
            } else if (value && value.dag_traversal === 'change' && value.task_state) {
                const taskName = value.task_name;
                const taskState = value.state;
                taskMap.set(taskName, taskState);
                this.agentModal.updateCalibrationTaskState(
                    agentId, taskName, taskState
                );
            }

            if (rid === this.activeAgentId) {
                this.agentModal.updateCalibrationModal(agentId);
            }
            this.longLivedPanel.handleTaskPhase({ rid, value, ts: raw?.ts });
        });

        // Agent task scheduler task
        eb.on('mqtt:agent:taskUpdate', ({ rid, value, raw }) => {
            const agentId = rid;
            if (!this.agentCalibrationData[agentId]) {
                this.agentCalibrationData[agentId] =
                    CalibrationStore.newCalibrationData();
            }
            this.agentCalibrationData[agentId].currentTask = value;
            if (rid === this.activeAgentId) {
                this.agentModal.updateCalibrationModal(agentId);
            }
            this.longLivedPanel.handleTaskUpdate({ rid, value, ts: raw?.ts });
            this.debugPanel.addMessage(JSON.stringify(raw));
        });

        // Agent task result
        eb.on('mqtt:agent:taskResult', ({ data }) => {
            this.calibChart.handleTaskResult(data);
            this.longLivedPanel.handleTaskResult({ data });
        });

        // Long-lived experiment tick
        eb.on('mqtt:experiment:tick', ({ rid, ts, value, raw }) => {
            this.longLivedPanel.handleTick({ rid, ts, value });
            if (raw) {
                this.debugPanel.addMessage(JSON.stringify(raw));
            }
        });

        // Experiment result
        eb.on('mqtt:experiment:result', ({ data }) => {
            this.calibChart.handleExperimentResult(data);
        });

                // Calibration response
        eb.on('mqtt:calibration:response', ({ data }) => {
            const calId = data.calibrations?.[0]?.id;
            if (calId) {
                this.apiClient.getCalibrations({ calId })
                    .then(calData => {
                        const calList = Array.isArray(calData)
                            ? calData : [calData];
                        calList.forEach(c => {
                            if (c && c.id) {
                                this.calibrationStore.setCalibration(c.id, c);
                            }
                        });
                        this.calibrationTable.render(
                            this.calibrations,
                            this.calSortDescending,
                            this.experimentStore.getCalTypeMap()
                        );
                        this._updatePageBadges();
                    })
                    .catch(err => {
                        console.error(
                            'Error fetching calibration details for',
                            calId, ':', err.message
                        );
                        this.calibrationStore.setCalibration(
                            calId, data.calibrations[0]
                        );
                        this.calibrationTable.render(
                            this.calibrations,
                            this.calSortDescending,
                            this.experimentStore.getCalTypeMap()
                        );
                        this._updatePageBadges();
                    });
            } else {
                console.warn(
                    'agentCalibrationResponse missing calibration ID', data
                );
            }
        });

        // Known request type
        eb.on('mqtt:request:update', ({ data }) => {
            const mqttErr = getApiError(data);
            if (mqttErr) {
                console.warn(`Experiment ${data.rtype} failed:`, data);
                showToast(`${data.rtype} failed:<br>${mqttErr}`, 'danger');
            }
            const rid = data.rid;
            this._refreshExperimentById(rid);
        });

        // Token-based callbacks
        eb.on('mqtt:token:callback', ({ token, data }) => {
            if (this.tokenCallbacks[token]) {
                this.tokenCallbacks[token](data);
            }
        });

        // Calibration topic
        eb.on('mqtt:calibration:topic', ({ data }) => {
            const calId = data.id;
            if (calId) {
                this.apiClient.getCalibrations({ calId })
                    .then(calData => {
                        const calList = Array.isArray(calData)
                            ? calData : [calData];
                        calList.forEach(c => {
                            if (c && c.id) {
                                this.calibrationStore.setCalibration(c.id, c);
                                this.calibrationTable.updateRow(c);
                                this.polChart.loadFromCalibration(c);
                            }
                        });
                    })
                    .catch(err => {
                        console.error(
                            'Error fetching calibration update for',
                            calId, ':', err.message
                        );
                        this.calibrationTable.updateRow(data);
                    });
            } else {
                this.calibrationTable.updateRow(data);
            }
        });

        // Periodic link calibration lifecycle state updates (debounced refresh)
        eb.on('mqtt:link:calibrationState', () => {
            if (this._periodicCalRefreshTimer) {
                clearTimeout(this._periodicCalRefreshTimer);
            }
            this._periodicCalRefreshTimer = setTimeout(() => {
                this._periodicCalRefreshTimer = null;
                this._refreshPeriodicCalibrations();
            }, 250);
        });

        // Experiment data — update all charts
        eb.on('mqtt:experiment:data', ({ data }) => {
            this.bsmChart.update(data);
            this.polChart.update(data);
            this.homChart.update(data);
            this.ttChart.update(data);
        });
    }

    /** @private */
    _wireDomListeners() {
        // Multi-page navigation (navbar links & dashboard pill tabs)
        if (typeof document.querySelectorAll === 'function') {
            document.querySelectorAll('[data-page-nav], [data-page-target]').forEach(el => {
                el.addEventListener('click', (e) => {
                    const targetPage = el.getAttribute('data-page-nav') || el.getAttribute('data-page-target');
                    if (targetPage) {
                        e.preventDefault();
                        this.switchPage(targetPage);
                    }
                });
            });
        }

        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('hashchange', () => {
                if (window.location && window.location.hash) {
                    this.switchPage(window.location.hash, { updateHash: false });
                }
            });
        }

        // Periodic link calibration controls
        this.calibFormModal.bindEvents();
        document.getElementById('btn-new-periodic-cal')
            ?.addEventListener('click', () => this.calibFormModal.open({ periodic: true }));
        document.getElementById('btn-refresh-periodic-cal')
            ?.addEventListener('click', () => this._refreshPeriodicCalibrations());

        // Clear MQ Debug log button
        document.getElementById('clear-debug-btn')
            ?.addEventListener('click', () => {
                this.debugPanel.clear();
                this._updatePageBadges();
            });

        // Long-lived experiment monitor controls
        document.getElementById('ll-exp-select')
            ?.addEventListener('change', (e) => {
                if (e.target.value) {
                    this.longLivedPanel.selectExperiment(e.target.value, { fetchHistory: true, pinned: true });
                }
            });
        document.getElementById('ll-btn-pause')
            ?.addEventListener('click', () => this.longLivedPanel.pause(false));
        document.getElementById('ll-btn-yield')
            ?.addEventListener('click', () => this.longLivedPanel.pause(true));
        document.getElementById('ll-btn-resume')
            ?.addEventListener('click', () => this.longLivedPanel.resume());
        document.getElementById('ll-btn-egp')
            ?.addEventListener('click', () => this.longLivedPanel.injectShortEgp());
        document.getElementById('ll-btn-cancel')
            ?.addEventListener('click', () => this.longLivedPanel.cancel());
        document.getElementById('ll-btn-new')
            ?.addEventListener('click', () => this.longLivedModal.open('burst'));
        document.getElementById('ll-btn-clear')
            ?.addEventListener('click', () => this.longLivedPanel.clearStreams());
        document.getElementById('llExpType')
            ?.addEventListener('change', () => this.longLivedModal.onExpTypeChange());
        document.getElementById('ll-endpoints-only')
            ?.addEventListener('change', (e) => {
                this.longLivedPanel.setEndpointsOnly(Boolean(e.target.checked));
            });
        if (typeof document.querySelectorAll === 'function') {
            document.querySelectorAll('[data-ll-window]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const sec = Number(btn.getAttribute('data-ll-window'));
                    this.longLivedPanel.setWindowSec(sec);
                    document.querySelectorAll('[data-ll-window]').forEach(other => {
                        other.classList?.toggle('active', other === btn);
                    });
                });
            });
        }

        // Sort headers
        document.getElementById('exp-time-header')
            ?.addEventListener('click', () => {
                this.expSortDescending = !this.expSortDescending;
                document.getElementById('exp-time-header').textContent =
                    `Created Time ${this.expSortDescending ? '▼' : '▲'}`;
                this.experimentTable.render(
                    this.experimentStore.getExperiments(),
                    this.expSortDescending
                );
            });

        document.getElementById('cal-time-header')
            ?.addEventListener('click', () => {
                this.calSortDescending = !this.calSortDescending;
                document.getElementById('cal-time-header').textContent =
                    `Created Time ${this.calSortDescending ? '▼' : '▲'}`;
                this.calibrationTable.render(
                    this.calibrations,
                    this.calSortDescending,
                    this.experimentStore.getCalTypeMap()
                );
            });

        // Chart tab activation
        document.getElementById('bsm-tab')
            ?.addEventListener('shown.bs.tab', () => {
                this.bsmChart.initialize();
            });

        document.getElementById('hom-tab')
            ?.addEventListener('shown.bs.tab', () => {
                this.homChart.initialize();
            });

        document.getElementById('timetaggerucb-tab')
            ?.addEventListener('shown.bs.tab', () => {
                this.ttChart.initialize();
            });

        document.getElementById('timetaggerlbl-tab')
            ?.addEventListener('shown.bs.tab', () => {
                this.ttChart.initialize();
            });

        // BSM chart clear button
        document.getElementById('clearBsmChartBtn')
            ?.addEventListener('click', () => {
                if (this.bsmChart._chart) {
                    this.bsmChart._chart.data.labels = [];
                    this.bsmChart._chart.data.datasets.forEach(
                        ds => ds.data = []
                    );
                    this.bsmChart._chart.update();
                }
                const visElem = document.getElementById(
                    'bsm-visibility-value'
                );
                if (visElem) visElem.textContent = '';
            });

        // Agent modal cleanup on close
        document.getElementById('AgentDetailsModal')
            ?.addEventListener('hidden.bs.modal', () => {
                if (this.activeAgentId) {
                    this.calibrationStore.resetAgentData(this.activeAgentId);
                }
                const accordion = document.getElementById(
                    'calibrationAccordion'
                );
                if (accordion) accordion.innerHTML = '';

                const progressBar = document.getElementById('taskProgressBar');
                if (progressBar) {
                    progressBar.style.width = '0%';
                    progressBar.textContent = '0%';
                }

                const spinnerDiv = document.getElementById(
                    'calibrationSpinner'
                );
                if (spinnerDiv) {
                    spinnerDiv.innerHTML = `
                        <div id="calibration-loading-spinner"
                             class="text-center my-3">
                            <div class="spinner-border text-primary"
                                 role="status">
                                <span class="visually-hidden">Loading...</span>
                            </div>
                        </div>`;
                }

                this.activeAgentId = null;
                this.calibrationStore.setActiveAgentId(null);
            });

        // Calibration accordion collapse — populate chart
        document.getElementById('AgentDetailsModal')
            ?.addEventListener('shown.bs.collapse', (e) => {
                const panelId = e.target.id;
                const match = panelId.match(/^collapse-(.+)$/);
                if (!match) return;
                const taskId = match[1];
                this.calibChart.populate(this.activeAgentId, taskId);
            });
    }
}
