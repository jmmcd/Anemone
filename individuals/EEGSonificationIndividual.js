/**
 * EEGSonificationIndividual
 *
 * Extends MouseMusicIndividual with its own generator: a DAG whose 12 inputs are live
 * EEG band powers (theta/alpha/beta at TP9, AF7, AF8, TP10 — EEG_INPUTS in OSCInput.js)
 * and whose 2 outputs are voices, each with a pitch source and an energy source. An
 * output accumulates energy and plays a note at its threshold, as in MouseMusic.
 * Evolution decides which electrodes and bands matter and how they combine; `sub` of two
 * inputs is a left/right or band contrast.
 *
 * Input is read from window.OSCInput.sample() on every evaluation. The genome holds no
 * input values: with no live signal there is nothing to sonify, so it is silent.
 * (For a signal without a headset: node scripts/osc-udp-bridge.js --fake.)
 *
 * The tile draws the graph: inputs on the left, grouped by electrode and coloured by
 * band, operations in the middle, voices on the right, each input's and operation's
 * current value as a bar. Nodes no voice depends on are faint. While playing it repaints
 * every frame through the framework's play-cursor loop (see playheadFraction).
 */
const eegSonificationGenerator = (rnd) => {
    const numInputs = EEG_INPUTS.length, numOutputs = 2;
    const numProc = rnd.randint(4, 10);
    const procs = [];
    for (let i = 0; i < numProc; i++) {
        const op = rnd.choice(DAG_OPERATIONS);
        const arity = DAG_ARITIES[op];
        const ins = [];
        for (let j = 0; j < arity; j++) {
            // Choose input-or-operation first: drawn from one flat range, 12 inputs
            // would swamp the few operations and the graph would never get deep.
            let deeper = false;
            if (i > 0) deeper = rnd.random() < 0.4;
            if (deeper) ins.push(numInputs + rnd.randint(0, i - 1));
            else ins.push(rnd.randint(0, numInputs - 1));
        }
        procs.push({ op, arity, inputs: ins });
    }

    // Voices read one of the last four operations: what is heard is always something
    // evolved, and most of the graph is upstream of it rather than dead.
    const outputs = [];
    for (let i = 0; i < numOutputs; i++) {
        const threshold = rnd.uniform(0.5, 2.5);
        const pitch = numInputs + numProc - rnd.randint(1, 4);
        const energy = numInputs + numProc - rnd.randint(1, 4);
        outputs.push({ threshold, inputs: [pitch, energy] });
    }
    return { procs, outputs };
};

const eegRepresentation = new PTORepresentation(eegSonificationGenerator);

const EEG_BAND_COLORS = { theta: '#b07cff', alpha: '#35c9a5', beta: '#ffb347' };

class EEGSonificationIndividual extends MouseMusicIndividual {
    static representation = eegRepresentation;
    static capabilities = {
        usesOSCInput: true,      // attaches the OSC Input drawer panel (OSCInputUI)
    };

    get dag() {
        return this.derive('dag', p => buildDAG({ ...p, inputs: EEG_INPUTS.map(() => ({ baseValue: 0 })) }));
    }

    // Indices of the nodes (inputs, then operations) that some voice depends on.
    usedNodes() {
        return this.derive('usedNodes', p => {
            const used = new Set();
            const visit = (k) => {
                if (used.has(k)) return;
                used.add(k);
                if (k >= EEG_INPUTS.length) p.procs[k - EEG_INPUTS.length].inputs.forEach(visit);
            };
            p.outputs.forEach(o => o.inputs.forEach(visit));
            return used;
        });
    }

    /** Reject graphs that hear too little of the brain, or play one voice twice. */
    validate() {
        const heard = [...this.usedNodes()].filter(k => k < EEG_INPUTS.length).length;
        const [a, b] = this.phenotype.outputs;
        return heard >= 3 && !(a.inputs[0] === b.inputs[0] && a.inputs[1] === b.inputs[1]);
    }

    /** One step: feed the live sample through the graph. Does nothing without a signal. */
    evaluateDAG() {
        const osc = (typeof window !== 'undefined') ? window.OSCInput : null;
        const sample = osc && osc.sample();
        if (!sample) return;
        const dag = this.dag;
        dag.allNodes.forEach(node => node.reset());
        dag.inputNodes.forEach((node, i) => node.setValue(sample.features[i]));
        dag.outputNodes.forEach(node => node.evaluate());
    }

    // --- Playback (MouseMusic's, without the mouse) ---

    playMIDI() {
        if (this.isPlaying) { this.stopMIDI(); return; }
        this.wiredDAG().outputNodes.forEach(node => { node.energyAccumulator = 0; });
        this.isPlaying = true;
        this.midiModality.start(() => this.evaluateDAG(), this.timeStep);
    }

    stopMIDI() {
        if (!this.isPlaying) return;      // the modality is shared: don't stop someone else
        this.isPlaying = false;
        this.midiModality.stop();
    }

    // There is no loop to have a position in, but non-null is what tells the framework to
    // keep repainting the sounding tile, which is how the graph shows live values.
    playheadFraction() { return this.isPlaying ? 0 : null; }

    // --- Display ---

    _nodeName(k) {
        return k < EEG_INPUTS.length ? EEG_INPUTS[k].label : `p${k - EEG_INPUTS.length + 1}`;
    }

    summary() {
        const used = this.usedNodes();
        return 'listens to ' + EEG_INPUTS.filter((_, i) => used.has(i)).map(i => i.label).join(', ');
    }

    describeExtra() {
        const p = this.phenotype, used = this.usedNodes();
        const lines = p.procs
            .map((d, i) => ({ k: EEG_INPUTS.length + i, d }))
            .filter(({ k }) => used.has(k))
            .map(({ k, d }) => `  ${this._nodeName(k)} = ${d.op}(${d.inputs.map(j => this._nodeName(j)).join(', ')})`);
        p.outputs.forEach((o, i) => lines.push(
            `  voice ${i + 1}: pitch ${this._nodeName(o.inputs[0])}, energy ${this._nodeName(o.inputs[1])}, threshold ${o.threshold.toFixed(2)}`));
        return `\n<span class="genome-label">Graph:</span>\n${this._escapeHtml(lines.join('\n'))}`;
    }

    visualize(canvas) {
        const ctx = canvas.getContext('2d');
        const { width: w, height: h } = canvas;
        const s = Canvas2DModality.pixelScale(w, h);
        const p = this.phenotype, dag = this.dag, used = this.usedNodes();
        const n = EEG_INPUTS.length;

        ctx.globalAlpha = 1;
        ctx.fillStyle = '#16161c';
        ctx.fillRect(0, 0, w, h);

        // Node positions. Inputs get a gap between electrodes.
        const at = EEG_INPUTS.map((_, i) => ({ x: 0.24 * w, y: h * (0.06 + 0.073 * i + 0.025 * Math.floor(i / 3)) }));
        p.procs.forEach((_, i) => at.push({
            x: w * (i % 2 ? 0.66 : 0.5), y: h * (0.06 + 0.84 * i / (p.procs.length - 1)),
        }));
        const voiceAt = p.outputs.map((_, i) => ({ x: 0.89 * w, y: h * (i + 0.5) / p.outputs.length }));

        const wire = (a, b, color, alpha) => {
            ctx.globalAlpha = alpha;
            ctx.strokeStyle = color;
            ctx.lineWidth = 0.8 * s;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
        };
        const colorOf = (k) => k < n ? EEG_BAND_COLORS[EEG_INPUTS[k].band] : '#6ea8ff';
        p.procs.forEach((d, i) => d.inputs.forEach(k =>
            wire(at[k], at[n + i], colorOf(k), used.has(n + i) ? 0.7 : 0.1)));
        // A voice's pitch source is drawn white, its energy source orange.
        p.outputs.forEach((o, i) => {
            wire(at[o.inputs[0]], voiceAt[i], '#ffffff', 0.7);
            wire(at[o.inputs[1]], voiceAt[i], '#ff7a45', 0.7);
        });

        const dot = (pos, r, color) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(pos.x, pos.y, r * s, 0, 2 * Math.PI);
            ctx.fill();
        };
        ctx.textAlign = 'center';
        at.forEach((pos, k) => {
            ctx.globalAlpha = used.has(k) ? 1 : 0.25;
            dot(pos, k < n ? 2.5 : 3.5, colorOf(k));
            const node = k < n ? dag.inputNodes[k] : dag.processingNodes[k - n];
            const v = Math.max(-1, Math.min(1, (k < n ? node.value : node.output) || 0));
            ctx.fillStyle = '#ffffff';
            if (k < n) {
                ctx.fillRect(pos.x + 4 * s, pos.y - 1 * s, v * 6 * s, 2 * s);
                ctx.font = `${6 * s}px sans-serif`;
                ctx.fillText(EEG_INPUTS[k].label, 0.11 * w, pos.y + 2 * s);
            } else {
                ctx.fillRect(pos.x - 1 * s, pos.y - 4 * s, v * 8 * s, 1.5 * s);
                ctx.font = `${5.5 * s}px sans-serif`;
                ctx.fillText(p.procs[k - n].op === 'if_gt_zero' ? 'if>0' : p.procs[k - n].op, pos.x, pos.y + 9 * s);
            }
        });
        // A voice fills up with energy until it fires.
        ctx.globalAlpha = 1;
        voiceAt.forEach((pos, i) => {
            const node = dag.outputNodes[i];
            dot(pos, 8, '#4a2c22');
            dot(pos, 8 * Math.sqrt(Math.min(1, node.energyAccumulator / node.threshold)), '#ff7a45');
        });

        if (this.isPlaying && !(window.OSCInput && window.OSCInput.sample())) {
            ctx.fillStyle = '#ff6b6b';
            ctx.font = `${8 * s}px sans-serif`;
            ctx.fillText('no signal', 0.75 * w, h - 4 * s);
        }
    }
}
