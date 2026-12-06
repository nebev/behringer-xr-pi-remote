/* global io, Alpine */

/**
 * WING icon ids -> our icon set. The WING only reports a number, so these are mapped by
 * family (hundreds) with exact matches for the ids we've confirmed on a desk.
 */
const WING_ICONS_EXACT = {
    6: 'fx', 101: 'mic', 200: 'kick', 202: 'drum', 210: 'cymbal',
    300: 'guitar', 301: 'acoustic', 305: 'bass', 314: 'brass', 402: 'keys', 503: 'iem',
};
function iconName(id) {
    if (id === null || id === undefined || id <= 1) return null; // 0 / 1 = no icon set
    if (WING_ICONS_EXACT[id]) return WING_ICONS_EXACT[id];
    if (id < 100) return 'fx';
    if (id < 200) return 'mic';
    if (id < 202) return 'kick';
    if (id < 210) return 'drum';
    if (id < 300) return 'cymbal';
    if (id < 305) return 'guitar';
    if (id < 310) return 'bass';
    if (id < 400) return 'brass';
    if (id < 500) return 'keys';
    if (id < 600) return 'iem';
    return 'generic';
}

/* Fader law shared by X32 / XR / WING. f: 0..1, 0.75 = 0 dB */
function faderToDb(f) {
    if (f <= 0) return -Infinity;
    if (f >= 0.5) return f * 40 - 30;
    if (f >= 0.25) return f * 80 - 50;
    if (f >= 0.0625) return f * 160 - 70;
    return f * 480 - 90;
}
function dbToFader(d) {
    if (d <= -90) return 0;
    if (d < -60) return (d + 90) / 480;
    if (d < -30) return (d + 70) / 160;
    if (d < -10) return (d + 50) / 80;
    if (d <= 10) return (d + 30) / 40;
    return 1;
}

const SEND_INTERVAL_MS = 100;  // How often to send slider moves to the mixer while dragging
const LOCAL_WINS_MS = 1500;    // Ignore the mixer's value for a channel this long after a local change

function mixerApp() {
    return {
        socket: null,
        connected: false,
        state: { model: null, channels: {}, buses: {} },
        meters: {},
        selectedBus: null,
        showAll: localStorage.getItem('showAll') === '1',
        localUntil: {},   // channel -> timestamp until which our local level wins
        sendTimers: {},   // channel -> throttle timer
        sendQueue: {},    // channel -> latest unsent level

        init() {
            const fromHash = parseInt((location.hash.match(/bus=(\d+)/) || [])[1], 10);
            this.selectedBus = fromHash || parseInt(localStorage.getItem('selectedBus'), 10) || null;

            this.socket = io();
            this.socket.on('connect', () => { this.connected = true; this.requestLevels(); });
            this.socket.on('disconnect', () => { this.connected = false; });
            this.socket.on('mixerState', (s) => this.applyState(s));
            this.socket.on('meters', (m) => { this.meters = m; });

            window.addEventListener('hashchange', () => {
                const bus = parseInt((location.hash.match(/bus=(\d+)/) || [])[1], 10);
                bus ? this.selectBus(bus) : this.resetBus();
            });
            // Refresh levels in case someone changes them at the desk
            setInterval(() => {
                if (!document.hidden && Object.keys(this.sendQueue).length === 0) { this.requestLevels(); }
            }, 10000);
        },

        applyState(incoming) {
            // Keep our own value for channels the user is moving, so sliders don't jump back
            const now = Date.now();
            const bus = this.selectedBus;
            if (bus && this.state.buses[bus] && incoming.buses[bus]) {
                Object.keys(this.localUntil).forEach((ch) => {
                    if (this.localUntil[ch] > now && this.state.buses[bus].channels[ch]) {
                        incoming.buses[bus].channels[ch] = {
                            ...incoming.buses[bus].channels[ch],
                            level: this.state.buses[bus].channels[ch].level,
                        };
                    }
                });
            }
            this.state = incoming;
            if (bus && !incoming.buses[bus]) { this.resetBus(); }
        },

        get ready() { return Object.keys(this.state.buses).length > 0; },
        get isWing() { return this.state.model === 'WING'; },
        get bus() { return this.selectedBus ? this.state.buses[this.selectedBus] : null; },

        /** Hide unnamed entries once the desk has been labelled, unless "Show all" is on */
        visible(list) {
            const named = list.filter(([, v]) => v && v.name);
            return (this.showAll || named.length === 0) ? list : named;
        },
        get busList() { return this.visible(Object.entries(this.state.buses)).map(([n]) => n); },
        get channelList() { return this.visible(Object.entries(this.state.channels)).map(([n]) => n); },
        get hiddenCount() {
            return Object.keys(this.state.channels).length - this.channelList.length;
        },
        toggleShowAll() {
            this.showAll = !this.showAll;
            localStorage.setItem('showAll', this.showAll ? '1' : '0');
        },

        busName(n) { const b = this.state.buses[n]; return (b && b.name) || `Bus ${n}`; },
        channelName(n) { const c = this.state.channels[n]; return (c && c.name) || `Ch ${n}`; },
        colorClass(color) {
            if (color === null || color === undefined) return '';
            return (this.isWing ? 'w' : 'c') + color;
        },
        icon(id) { return iconName(id); },

        selectBus(n) {
            n = parseInt(n, 10);
            this.selectedBus = n;
            localStorage.setItem('selectedBus', n);
            if (location.hash !== `#bus=${n}`) { history.pushState(null, '', `#bus=${n}`); }
            this.requestLevels();
            window.scrollTo(0, 0);
        },
        resetBus() {
            this.selectedBus = null;
            localStorage.removeItem('selectedBus');
            if (location.hash) { history.pushState(null, '', location.pathname); }
        },
        requestLevels() {
            if (this.socket && this.selectedBus) { this.socket.emit('getBusVolumes', this.selectedBus); }
        },

        send(ch) { return (this.bus && this.bus.channels[ch]) || {}; },
        level(ch) { return this.send(ch).level || 0; },
        isMuted(ch) { return this.state.channels[ch] && this.state.channels[ch].on === false; },
        isSendOff(ch) { return this.send(ch).sendOn === false; },
        dbText(ch) {
            const db = faderToDb(this.level(ch));
            if (db === -Infinity || db <= -89.5) return '-∞';
            return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
        },
        meterWidth(ch) { return Math.max(0, Math.min(1, this.meters[ch] || 0)); },

        setLevel(ch, value) {
            value = Math.max(0, Math.min(1, Math.round(Number(value) * 10000) / 10000));
            const bus = this.state.buses[this.selectedBus];
            bus.channels[ch] = { ...bus.channels[ch], level: value };
            this.localUntil[ch] = Date.now() + LOCAL_WINS_MS;
            this.queueSend(ch, value);
        },
        /** Fine adjust in dB steps (used by the - / + buttons) */
        nudge(ch, stepDb) {
            let db = faderToDb(this.level(ch));
            if (db === -Infinity) db = -90;
            db = Math.round(db) + stepDb;
            this.setLevel(ch, db <= -90 ? 0 : dbToFader(db));
        },

        /* Send immediately, then at most every SEND_INTERVAL_MS with the latest value */
        queueSend(ch, volume) {
            this.sendQueue[ch] = volume;
            if (this.sendTimers[ch]) return;
            const flush = () => {
                if (this.sendQueue[ch] === undefined) {
                    delete this.sendTimers[ch];
                    return;
                }
                this.socket.emit('updateBusVolume', { bus: this.selectedBus, channel: ch, volume: this.sendQueue[ch] });
                delete this.sendQueue[ch];
                this.sendTimers[ch] = setTimeout(flush, SEND_INTERVAL_MS);
            };
            flush();
        },
    };
}

/* Fullscreen */
function toggleFullscreen() {
    const doc = document;
    const elem = doc.documentElement;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc);
    } else if (elem.requestFullscreen || elem.webkitRequestFullscreen) {
        (elem.requestFullscreen || elem.webkitRequestFullscreen).call(elem);
    }
}
const fullscreenSupported = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
