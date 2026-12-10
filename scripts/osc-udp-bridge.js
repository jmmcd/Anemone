#!/usr/bin/env node
/**
 * osc-udp-bridge.js — receive live EEG over OSC/UDP and pass it to Anemone.
 *
 * A browser can't listen on UDP, so this runs alongside it:
 *
 *   EEG machine --UDP 9000--> this script --ws://localhost:8080--> Anemone
 *
 * Packets are forwarded as they arrive (bundles are split into messages); filtering and
 * normalisation are the app's job (services/OSCInput.js). What this script adds is
 * visibility: it prints who is sending, the first message on each address, anything
 * unexpected, and a status line every 10 seconds. It assembles windows with the app's
 * own code, so its counts are the ones Anemone will see.
 *
 * Usage:
 *   node scripts/osc-udp-bridge.js                 # wait for the real thing
 *   node scripts/osc-udp-bridge.js --fake          # no headset: synthetic EEG
 *
 * Options:
 *   --udp <n>        UDP port to listen on            (default 9000)
 *   --ws <n>         WebSocket port for Anemone       (default 8080)
 *   --fake           send synthetic messages to our own UDP port, twice a second:
 *                    alpha rises and falls every 20 s, as with eyes closed/open,
 *                    and about 1 window in 12 is rejected (NaN powers)
 *   --record <file>  also save what arrives as CSV, which eeg-osc-sender.js can
 *                    replay. It is someone's EEG: data/EEG/ is not committed to git.
 *
 * Then in Anemone: "EEG Sonification", OSC Input panel, tick "Receive OSC", press play.
 */
'use strict';

const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const { bandpowerMessages, unbundle, decode, startWebSocketServer, OSCInput, EEG_INPUTS } = require('./lib/osc.js');

const opts = { udp: 9000, ws: 8080, fake: false, record: null };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--fake') opts.fake = true;
    else if (argv[i] === '--udp') opts.udp = parseInt(argv[++i], 10);
    else if (argv[i] === '--ws') opts.ws = parseInt(argv[++i], 10);
    else if (argv[i] === '--record' && argv[i + 1]) opts.record = argv[++i];
    else {
        console.log('node scripts/osc-udp-bridge.js [--udp 9000] [--ws 8080] [--fake] [--record file.csv]');
        process.exit(argv[i] === '--help' || argv[i] === '-h' ? 0 : 1);
    }
}

let record = null;
if (opts.record) {
    // 'wx': never overwrite an earlier recording.
    record = fs.createWriteStream(opts.record, { flags: 'wx' });
    record.on('error', (err) => { console.error(`Cannot record: ${err.message}`); process.exit(1); });
    record.write(['TimeStamp', 'Valid', ...EEG_INPUTS.map(i => i.column)].join(',') + '\n');
}

const wss = startWebSocketServer(opts.ws);
const seen = new Set();                            // senders and addresses already announced
const once = (key, text) => { if (!seen.has(key)) { seen.add(key); console.log(text); } };
const windows = new OSCInput();
windows.onWindow = (powers, valid) => {
    if (record) record.write([new Date().toISOString(), valid ? 1 : 0, ...powers].join(',') + '\n');
};
const expected = new Set(EEG_INPUTS.map(i => i.address));
let messages = 0;

const udp = dgram.createSocket('udp4');
udp.on('error', (err) => { console.error(`UDP port ${opts.udp}: ${err.message}`); process.exit(1); });
udp.on('message', (packet, from) => {
    once(from.address, `Receiving from ${from.address}`);
    for (const buf of unbundle(packet)) {
        const msg = decode(buf);
        if (!msg) { once('garbage', `Not an OSC message: ${buf.subarray(0, 32).toString('hex')}…`); continue; }
        messages++;
        once(msg.address, `First ${msg.address}: types "${msg.types}", args ${msg.args.join(' ')}` +
            (expected.has(msg.address) ? '' : `  (not an address Anemone uses; it expects ${EEG_INPUTS[0].address} etc.)`));
        windows.handleMessage(msg);
        wss.broadcast(buf);
    }
});
udp.bind(opts.udp, () => {
    console.log(`Listening for OSC on UDP port ${opts.udp}. This machine's addresses:`);
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs) if (a.family === 'IPv4' && !a.internal) console.log(`  ${a.address}  (${name})`);
    }
    if (opts.fake) startFake();
});

setInterval(() => {
    const w = windows;
    console.log(messages
        ? `${(messages / 10).toFixed(1)} messages/s, ${w.received} windows (${w.rejected} rejected, ` +
          `${w.incomplete} incomplete), ${wss.clientCount()} Anemone client(s)`
        : 'No OSC messages in the last 10 s');
    messages = w.received = w.rejected = w.incomplete = 0;
}, 10000);

// Synthetic EEG through the real UDP path, so this tests everything but the headset.
function startFake() {
    console.log('Sending synthetic EEG to ourselves.');
    const base = { theta: 0.6, alpha: 0.5, beta: 0.1 };
    const wander = EEG_INPUTS.map(() => 0);
    let id = 0;
    setInterval(() => {
        id++;
        const closed = 0.5 - 0.5 * Math.cos(id * 0.5 * 2 * Math.PI / 20);       // 0…1 over 20 s
        const powers = EEG_INPUTS.map(({ electrode, band }, i) => {
            wander[i] = 0.8 * wander[i] + 0.12 * (Math.random() - 0.5);
            const back = electrode.startsWith('TP') ? 1 : 0.5;                    // alpha is posterior
            return base[band] + wander[i] + (band === 'alpha' ? 0.5 * back * closed : 0);
        });
        const ok = Math.random() > 1 / 12;
        for (const buf of bandpowerMessages(ok ? powers : powers.map(() => NaN))) udp.send(buf, opts.udp, '127.0.0.1');
    }, 500);
}
