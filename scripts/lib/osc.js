/**
 * osc.js — what the EEG scripts share: OSC encoding, the band-power message, and a
 * minimal WebSocket server. Zero dependencies.
 *
 * The decoder, the electrode/band layout and the window assembly are the app's own
 * (services/OSCInput.js), so the scripts and the browser cannot disagree about the format.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { OSCInput, decodeOSCMessage, EEG_INPUTS } = require('../../services/OSCInput.js');

// ---- OSC encoding --------------------------------------------------------

function oscString(str) {
    const bytes = Buffer.from(str + '\0', 'ascii');
    const pad = (4 - (bytes.length % 4)) % 4;
    return pad ? Buffer.concat([bytes, Buffer.alloc(pad)]) : bytes;
}

/** One window as the sender emits it: a message per input, each with one float. */
function bandpowerMessages(powers) {
    return EEG_INPUTS.map((input, i) => {
        const arg = Buffer.alloc(4);
        arg.writeFloatBE(powers[i], 0);
        return Buffer.concat([oscString(input.address), oscString(',f'), arg]);
    });
}

/** The plain messages in a UDP packet: itself, or the contents of a (nested) bundle. */
function unbundle(packet) {
    if (packet.toString('latin1', 0, 8) !== '#bundle\0') return [packet];
    const out = [];
    let at = 16;                                   // "#bundle\0" + 8-byte time tag
    while (at + 4 <= packet.length) {
        const size = packet.readInt32BE(at);
        at += 4;
        if (size <= 0 || at + size > packet.length) break;
        out.push(...unbundle(packet.subarray(at, at + size)));
        at += size;
    }
    return out;
}

/** Decode a Node Buffer with the app's decoder; null if it isn't an OSC message. */
function decode(buf) {
    try { return decodeOSCMessage(new DataView(buf.buffer, buf.byteOffset, buf.length)); }
    catch (e) { return null; }
}

// ---- Minimal WebSocket server (server→client binary frames only) ---------

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Frame an unmasked binary payload (opcode 0x2). Server→client frames are never masked.
function wsFrame(payload) {
    const len = payload.length;
    const header = len < 126
        ? Buffer.from([0x82, len])
        : Buffer.from([0x82, 126, (len >> 8) & 0xff, len & 0xff]);   // a UDP packet is < 64 KB
    return Buffer.concat([header, payload]);
}

/**
 * Serve WebSocket clients on this machine only (EEG is personal data: the browser
 * is local, so nothing else on the network needs to reach it).
 */
function startWebSocketServer(port) {
    const clients = new Set();
    const server = http.createServer((req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain' });
        res.end('This is a WebSocket endpoint for OSC. Connect with ws://\n');
    });
    server.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key'];
        if (!key) { socket.destroy(); return; }
        const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
        socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
        );
        socket.setNoDelay(true);
        clients.add(socket);
        console.log(`Anemone connected (${clients.size} client${clients.size > 1 ? 's' : ''})`);
        const drop = () => {
            if (clients.delete(socket)) console.log(`Anemone disconnected (${clients.size} left)`);
        };
        socket.on('close', drop);
        socket.on('error', drop);
        // Inbound frames aren't decoded; just watch for the close handshake byte.
        socket.on('data', (buf) => { if (buf.length && (buf[0] & 0x0f) === 0x8) socket.end(); });
    });
    server.on('error', (err) => {
        console.error(`Cannot serve WebSocket on port ${port}: ${err.message}`);
        process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => console.log(`Serving Anemone on ws://localhost:${port}`));
    return {
        broadcast(payload) {
            const frame = wsFrame(payload);
            for (const s of clients) { try { s.write(frame); } catch (e) { clients.delete(s); } }
        },
        clientCount: () => clients.size,
    };
}

module.exports = { bandpowerMessages, unbundle, decode, startWebSocketServer, OSCInput, EEG_INPUTS };
