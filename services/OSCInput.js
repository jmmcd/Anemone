/**
 * OSCInput — app-level service (mirrors window.Palette / window.Photo / window.MIDISync)
 * that receives live EEG band powers as OSC over a WebSocket.
 *
 * A browser can't listen on a UDP socket, so a local script relays to it:
 * scripts/osc-udp-bridge.js (live OSC/UDP, or --fake) or scripts/eeg-osc-sender.js (CSV
 * replay). This service connects as the client and reconnects while enabled, so the
 * script can start after Anemone or restart mid-run.
 *
 * The messages: one per band per electrode, e.g. /eeg/power/TP9/theta, each carrying one
 * float — theta, alpha, beta at TP9, AF7, AF8, TP10, so 12 per analysis window. Values
 * are log10 band powers (Welch, 2 s window), a window about every half second.
 *
 * Four things happen between the wire and sample():
 *   - The 12 messages are reassembled into a window (see handleMessage). A window that
 *     loses a message is dropped, not patched with stale values.
 *   - Windows with any non-finite value (taken to mean rejected) are dropped before they
 *     can touch the statistics; the last good values are held.
 *   - Each input is scaled against its own recent past (see _normalise).
 *   - Values glide to each new reading over one update interval, so a listener polling
 *     faster than the data arrives hears movement rather than steps.
 * If nothing arrives for a few seconds, or every window is rejected for longer,
 * sample() returns null: a lost headset goes quiet rather than droning on.
 *
 * Off by default; the OSC Input drawer panel (OSCInputUI) turns it on.
 */

// The 12 inputs in the sender's feature order. `column` is the Muse Monitor CSV name.
const EEG_INPUTS = ['TP9', 'AF7', 'AF8', 'TP10'].flatMap(electrode => [
    ['theta', 'θ', 'Theta'], ['alpha', 'α', 'Alpha'], ['beta', 'β', 'Beta'],
].map(([band, symbol, column]) => ({
    electrode, band,
    label: `${electrode} ${symbol}`,
    address: `/eeg/power/${electrode}/${band}`,
    column: `${column}_${electrode}`,
})));
const EEG_INPUT_INDEX = Object.fromEntries(EEG_INPUTS.map((input, i) => [input.address, i]));
const EEG_UPDATE_MS = 500;       // nominal interval between windows
const EEG_BURST_MS = 250;        // a window's 12 messages arrive within this of each other
const EEG_SILENT_MS = 3000;      // no messages at all for this long: signal lost
const EEG_HOLD_MS = 10000;       // hold the last good window this long through rejections

// --- Minimal OSC decoder (plain messages only — osc-udp-bridge.js splits bundles) ---

// Read an OSC string (null-terminated, padded to a 4-byte boundary) at `offset`.
// Returns { value, next } where next is the offset of the following datum.
function _oscReadString(dv, offset) {
    let end = offset;
    while (end < dv.byteLength && dv.getUint8(end) !== 0) end++;
    let str = '';
    for (let i = offset; i < end; i++) str += String.fromCharCode(dv.getUint8(i));
    let next = end + 1;                 // skip the null terminator
    next += (4 - (next % 4)) % 4;       // then pad up to the next 4-byte boundary
    return { value: str, next };
}

// Decode one OSC message → { address, args } (or null if it isn't a plain message).
// Arguments are big-endian per the OSC spec; unknown type tags stop parsing.
function decodeOSCMessage(dv) {
    const addr = _oscReadString(dv, 0);
    if (addr.value[0] !== '/') return null;               // bundle ("#bundle") or garbage
    const types = _oscReadString(dv, addr.next);
    if (types.value[0] !== ',') return null;
    let offset = types.next;
    const args = [];
    for (const tag of types.value.slice(1)) {
        if (tag === 'f') { args.push(dv.getFloat32(offset, false)); offset += 4; }
        else if (tag === 'i') { args.push(dv.getInt32(offset, false)); offset += 4; }
        else if (tag === 'h') { args.push(Number(dv.getBigInt64(offset, false))); offset += 8; }
        else if (tag === 'd') { args.push(dv.getFloat64(offset, false)); offset += 8; }
        else if (tag === 's') { const s = _oscReadString(dv, offset); args.push(s.value); offset = s.next; }
        else if (tag === 'T') { args.push(true); }
        else if (tag === 'F') { args.push(false); }
        else break;                                       // unknown/unsupported type tag
    }
    return { address: addr.value, types: types.value.slice(1), args };
}

class OSCInput {
    constructor() {
        this.enabled = false;                 // user opt-in (from the UI) — off by default
        this.url = 'ws://localhost:8080';
        this.ws = null;
        this.connected = false;
        this._lastError = null;
        this._reconnectTimer = null;
        this.baselineSeconds = 120;           // memory of the running normalisation
        this.received = 0;                    // complete windows
        this.rejected = 0;                    // ...of which had a non-finite value
        this.incomplete = 0;                  // windows dropped for a missing message
        this.onWindow = null;                 // optional (powers, valid) hook: the bridge records with it
        this._parts = new Map();              // input index -> value, for the window being assembled
        this._partsStart = 0;
        this._problem = null;                 // why the last message was unusable, or null
        this._lastMessageAt = null;
        this._current = null;                 // { from, to, time } of the last good window
        this.resetBaseline();
    }

    _now() { return Date.now(); }

    /** Forget the running statistics (a new wearer, or the headset was moved). */
    resetBaseline() {
        // A starting spread typical of log10 band power, replaced within a few seconds.
        this._stats = EEG_INPUTS.map(() => ({ mean: 0, var: 0.04 }));
        this._count = 0;
    }

    // Each input is a z-score against its own running mean/variance, soft-bounded to
    // (-1, 1) by tanh. A live feed has no end to min-max over, and absolute power depends
    // on skull and electrode contact, so "compared with your last couple of minutes" is
    // the useful reading. The price is that a change sustained for much longer than
    // baselineSeconds fades back to 0; a longer baseline holds it for longer.
    _normalise(powers) {
        const n = ++this._count;
        const floor = EEG_UPDATE_MS / 1000 / this.baselineSeconds;
        const a = Math.max(floor, 1 / n), b = Math.max(floor, 1 / (n + 8));
        return powers.map((x, i) => {
            const s = this._stats[i];
            const delta = n === 1 ? 0 : x - s.mean;
            const z = delta / Math.max(0.02, Math.sqrt(s.var));
            s.mean = n === 1 ? x : s.mean + a * delta;
            s.var = (1 - b) * s.var + b * (1 - a) * delta * delta;
            return Math.tanh(z * 0.5);
        });
    }

    // Open (or re-point) the connection and keep it alive while enabled.
    connect(url) {
        if (url) this.url = url;
        this.enabled = true;
        this._closeSocket();
        this._open();
    }

    disconnect() {
        this.enabled = false;
        this._clearReconnect();
        this._closeSocket();
    }

    _open() {
        if (typeof WebSocket === 'undefined') { this._lastError = 'WebSocket unavailable'; return; }
        this._clearReconnect();
        try {
            const ws = new WebSocket(this.url);
            ws.binaryType = 'arraybuffer';
            this.ws = ws;
            ws.onopen = () => { this.connected = true; this._lastError = null; };
            ws.onmessage = (e) => this._onMessage(e.data);
            ws.onerror = () => { this._lastError = 'connection error'; };
            ws.onclose = () => {
                this.connected = false;
                if (this.ws === ws) this.ws = null;
                if (this.enabled) this._scheduleReconnect();
            };
        } catch (err) {
            this._lastError = err && err.message ? err.message : 'connection failed';
            if (this.enabled) this._scheduleReconnect();
        }
    }

    _closeSocket() {
        if (this.ws) {
            try { this.ws.onclose = null; this.ws.close(); } catch (e) { /* ignore */ }
            this.ws = null;
        }
        this.connected = false;
    }

    _scheduleReconnect() {
        if (this._reconnectTimer) return;
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            if (this.enabled) this._open();
        }, 1500);
    }

    _clearReconnect() {
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    }

    _onMessage(data) {
        let msg = null;
        try {
            if (!(data instanceof ArrayBuffer)) return;   // ignore any text frames
            msg = decodeOSCMessage(new DataView(data));
        } catch (e) { /* malformed packet */ }
        if (msg) this.handleMessage(msg);
    }

    /**
     * One decoded OSC message ({ address, args }). A window is complete when all 12
     * inputs have arrived. A repeated input, or a gap longer than a burst, means the
     * window being assembled lost a message: it is dropped and a new one begins.
     */
    handleMessage({ address, args }) {
        const index = EEG_INPUT_INDEX[address];
        if (index === undefined) { this._problem = `unexpected address ${address}`; return; }
        if (args.length !== 1) { this._problem = `expected 1 argument on ${address}, got ${args.length}`; return; }
        const now = this._now();
        this._problem = null;
        this._lastMessageAt = now;
        if (this._parts.size && (this._parts.has(index) || now - this._partsStart > EEG_BURST_MS)) {
            this.incomplete++;
            this._parts.clear();
        }
        if (!this._parts.size) this._partsStart = now;
        this._parts.set(index, Number(args[0]));
        if (this._parts.size < EEG_INPUTS.length) return;

        const powers = EEG_INPUTS.map((_, i) => this._parts.get(i));
        this._parts.clear();
        const valid = powers.every(Number.isFinite);
        this.received++;
        if (this.onWindow) this.onWindow(powers, valid);
        if (!valid) { this.rejected++; return; }

        const from = this.sample();                       // where the glide has got to
        const to = this._normalise(powers);
        this._current = { from: from ? from.features : to, to, time: now };
    }

    /** The current 12 inputs in EEG_INPUTS order, each in (-1, 1); null without a live signal. */
    sample() {
        const c = this._current, now = this._now();
        if (!this.enabled || !c || now - this._lastMessageAt > EEG_SILENT_MS || now - c.time > EEG_HOLD_MS) return null;
        const t = Math.max(0, Math.min(1, (now - c.time) / EEG_UPDATE_MS));
        return { features: c.to.map((v, i) => c.from[i] + (v - c.from[i]) * t) };
    }

    // Human-readable status for the UI panel.
    status() {
        if (!this.enabled) return 'Off';
        if (!this.connected) return this._lastError ? `Connecting… (${this._lastError})` : 'Connecting…';
        if (this._problem) return `Unusable data: ${this._problem}`;
        if (this._lastMessageAt === null) return 'Connected, waiting for data…';
        if (this._now() - this._lastMessageAt > EEG_SILENT_MS) return 'Signal lost: no messages arriving';
        let counts = `${this.received} windows, ${this.rejected} rejected`;
        if (this.incomplete) counts += `, ${this.incomplete} incomplete`;
        return this.sample() ? `Receiving (${counts})` : `No valid windows (${counts})`;
    }
}

if (typeof window !== 'undefined') {
    window.OSCInput = new OSCInput();
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { OSCInput, decodeOSCMessage, EEG_INPUTS };   // scripts/lib/osc.js
}
