#!/usr/bin/env node
/**
 * eeg-osc-sender.js — replay an EEG CSV to Anemone as OSC-over-WebSocket.
 *
 * Sends the same messages as the live source (see services/OSCInput.js): per window, one
 * message per band per electrode, e.g. /eeg/power/TP9/theta with one float. For a
 * live OSC/UDP source, or synthetic data, use osc-udp-bridge.js instead.
 *
 * Two CSV layouts are auto-detected:
 *   - Band powers: columns Theta_TP9, Alpha_TP9, … (a Muse Monitor export, or a
 *     recording made with osc-udp-bridge.js --record). Other columns are ignored.
 *     Rows with no band values are skipped; rows with some missing or NaN are sent
 *     as rejected windows.
 *   - Generic: a timestamp column then channels (data/EEG/sample_eeg.csv). The first 12
 *     channels stand in for the 12 band powers: something that moves, not real powers.
 *
 * Usage:
 *   node scripts/eeg-osc-sender.js path/to/eeg.csv [options]
 *
 * Options:
 *   --port <n>        WebSocket port to listen on          (default 8080)
 *   --interval <ms>   delay between samples                (default 500, as live)
 *   --downsample <n>  keep every nth CSV row               (default 1)
 *   --loop            repeat from the start when finished
 */
'use strict';

const fs = require('fs');
const { bandpowerMessages, startWebSocketServer, EEG_INPUTS } = require('./lib/osc.js');

const HELP = 'node scripts/eeg-osc-sender.js path/to/eeg.csv [--port 8080] [--interval 500] [--downsample 1] [--loop]';

function parseArgs(argv) {
    const opts = { port: 8080, interval: 500, downsample: 1, loop: false, file: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--loop') opts.loop = true;
        else if (a === '--port') opts.port = parseInt(argv[++i], 10);
        else if (a === '--interval') opts.interval = parseInt(argv[++i], 10);
        else if (a === '--downsample') opts.downsample = parseInt(argv[++i], 10);
        else if (!a.startsWith('-') && !opts.file) opts.file = a;
    }
    return opts;
}

function loadSamples(file, downsample) {
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    const headers = lines[0].split(',').map(h => h.trim());
    let columns = EEG_INPUTS.map(i => headers.indexOf(i.column));
    let format = 'band power';
    if (columns.includes(-1)) {
        if (columns.some(c => c >= 0)) {
            throw new Error(`missing columns: ${EEG_INPUTS.filter((_, i) => columns[i] < 0).map(i => i.column).join(', ')}`);
        }
        if (headers.length < 1 + EEG_INPUTS.length) throw new Error(`need a timestamp column and ${EEG_INPUTS.length} channels`);
        columns = EEG_INPUTS.map((_, i) => i + 1);
        format = 'generic channels';
    }
    const samples = lines.slice(1)
        .map(line => { const parts = line.split(','); return columns.map(c => (parts[c] || '').trim()); })
        .filter(cells => cells.some(c => c !== ''))               // event rows
        .filter((_, row) => row % downsample === 0)
        .map(cells => cells.map(parseFloat));
    return { samples, format };
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help || !opts.file) { console.log(HELP); process.exit(opts.help ? 0 : 1); }

    let samples, format;
    try {
        ({ samples, format } = loadSamples(opts.file, opts.downsample));
        if (!samples.length) throw new Error('no usable rows');
    } catch (err) {
        console.error(`Failed to read ${opts.file}: ${err.message}`);
        process.exit(1);
    }
    console.log(`Replaying ${samples.length} samples (${format}) to /eeg/power/…, ` +
        `${((samples.length * opts.interval) / 1000).toFixed(0)} s${opts.loop ? ', looping' : ''}. Ctrl-C to stop.`);

    const wss = startWebSocketServer(opts.port);
    let idx = 0, ended = false;
    setInterval(() => {
        if (wss.clientCount() === 0 || ended) return;   // idle until Anemone connects
        if (idx >= samples.length) {
            if (!opts.loop) { ended = true; console.log('Reached end of CSV.'); return; }
            idx = 0;
        }
        for (const buf of bandpowerMessages(samples[idx++])) wss.broadcast(buf);
    }, Math.max(1, opts.interval));
}

main();
