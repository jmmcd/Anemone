/**
 * OSCInputUI — the drawer panel for window.OSCInput. A WebSocket URL field, a
 * "Receive OSC" checkbox, and a live status readout (Off / Connecting… / Receiving OSC).
 * Attached by the framework (loadExtensions) for individuals returning true from
 * usesOSCInput() — currently EEGSonificationIndividual, which reads its 12 band-power
 * inputs from window.OSCInput.sample(). Also the normalisation's memory (Baseline) and
 * a button to restart it.
 *
 * Like MIDISyncUI, the status readout polls on a short interval (the connection state
 * changes on WebSocket callbacks the UI has no other hook into) and self-cancels once
 * its row leaves the document (e.g. the user switches individual type).
 */
class OSCInputUI {
    constructor(framework) {
        this.framework = framework;
    }

    mount(container) {
        const section = document.createElement('div');
        section.className = 'extension-section';
        section.innerHTML = '<h3>OSC Input</h3>' +
            '<div class="hotkey-hint">Live EEG band powers. In a terminal, run ' +
            '<code>node scripts/osc-udp-bridge.js</code> (add <code>--fake</code> to try it with no headset), ' +
            'then tick Receive OSC and play an individual. It is silent until a signal arrives. ' +
            'The URL is the bridge\'s WebSocket port (8080), not the UDP port the EEG is sent to (9000).</div>';

        const urlRow = document.createElement('div');
        urlRow.className = 'drum-dial';

        const url = document.createElement('input');
        url.type = 'text';
        url.id = 'osc-input-url';
        url.value = window.OSCInput.url;
        url.className = 'drum-dial-readout';
        url.style.flex = '1';

        urlRow.appendChild(url);
        section.appendChild(urlRow);

        const row = document.createElement('div');
        row.className = 'drum-dial';

        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.id = 'osc-input-toggle';
        toggle.checked = window.OSCInput.enabled;

        const label = document.createElement('label');
        label.htmlFor = toggle.id;
        label.className = 'drum-dial-label';
        label.textContent = 'Receive OSC';

        const status = document.createElement('div');   // own line: it can be long
        status.className = 'hotkey-hint';
        status.textContent = window.OSCInput.status();

        toggle.addEventListener('change', () => {
            if (toggle.checked) window.OSCInput.connect(url.value.trim());
            else window.OSCInput.disconnect();
            status.textContent = window.OSCInput.status();
        });

        // Editing the URL while connected re-points the socket.
        url.addEventListener('change', () => {
            if (window.OSCInput.enabled) window.OSCInput.connect(url.value.trim());
        });

        row.appendChild(toggle);
        row.appendChild(label);
        section.appendChild(row);
        section.appendChild(status);
        section.appendChild(this._baselineRow());
        container.appendChild(section);

        const poll = setInterval(() => {
            if (!document.body.contains(status)) { clearInterval(poll); return; }
            status.textContent = window.OSCInput.status();
        }, 400);
    }

    // How long a memory each input is compared against, and a restart for a new wearer.
    _baselineRow() {
        const row = document.createElement('div');
        row.className = 'drum-dial';

        const label = document.createElement('label');
        label.htmlFor = 'osc-baseline';
        label.className = 'drum-dial-label';
        label.textContent = 'Baseline';

        const select = document.createElement('select');
        select.id = 'osc-baseline';
        select.title = 'Each input is heard relative to its average over about this long';
        for (const [seconds, text] of [[30, '30 s'], [120, '2 min'], [600, '10 min']]) {
            select.add(new Option(text, seconds, false, seconds === window.OSCInput.baselineSeconds));
        }
        select.addEventListener('change', () => { window.OSCInput.baselineSeconds = Number(select.value); });

        const reset = document.createElement('button');
        reset.textContent = 'Reset';
        reset.title = 'Start the baseline again (new wearer, or the headset moved)';
        reset.addEventListener('click', () => window.OSCInput.resetBaseline());

        row.append(label, select, reset);
        return row;
    }
}
