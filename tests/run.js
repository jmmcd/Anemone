#!/usr/bin/env node
/**
 * Anemone test runner — dependency-free smoke + regression tests.
 *
 * Run with:  node tests/run.js
 * Exits non-zero if any test fails.
 *
 * Covers, for every individual type:
 *   - the genetic operators (construct / mutate / crossover / clone)
 *   - the render path (visualize() against a stubbed canvas, before and after mutation)
 * Plus targeted regression tests (e.g. Sheep neural-network phenotype).
 */
const fs = require('fs');
const path = require('path');
const { load, INDIVIDUAL_CLASSES, INDIVIDUAL_TYPES } = require('./harness');

let passed = 0, failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        failed++;
        failures.push(`${name}: ${e.message}`);
        console.log(`  ✗ ${name} — ${e.message}`);
    }
}

// Async checks (share links compress via CompressionStream) are queued and run,
// in order, after all the synchronous ones, just before the summary.
const asyncChecks = [];
function checkAsync(name, fn) { asyncChecks.push({ name, fn }); }

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

const env0 = load();
const { classes, makeCanvas, SITLanguage, SITAnalysis, ExpressionCompiler, Individual, psRandom, CF, roboCat, sandbox } = env0;

// --- Individual-type registry (IndividualRegistry.js is the single source of truth) ---
// These tests convert the previously-silent "forgot to register / forgot a
// <script> tag" failures into loud test failures. See CLAUDE.md > Testing.
console.log('\nIndividual-type registry:');
{
    const ROOT = path.join(__dirname, '..');
    // Concrete individual classes only; these are abstract base classes that
    // match *Individual.js but are intentionally not registered.
    const ABSTRACT_BASES = new Set(['Individual', 'RadialSurface3DIndividual', 'StepSequencerIndividual']);

    check('every registry entry resolves to an Individual subclass', () => {
        for (const t of INDIVIDUAL_TYPES) {
            const C = classes[t.name];
            assert(typeof C === 'function', `registry entry ${t.name} is not a loaded class`);
            assert(typeof t.label === 'string' && t.label.length > 0, `${t.name} needs a label`);
        }
    });

    check('every *Individual.js on disk is registered (no orphan types)', () => {
        const names = new Set(INDIVIDUAL_TYPES.map(t => t.name));
        const skipDirs = new Set(['.git', 'node_modules', 'vendor', 'tests', 'scripts', 'movies', 'data', 'img', 'assets']);
        const orphans = [];
        (function walk(dir) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.isDirectory()) { if (!skipDirs.has(entry.name)) walk(path.join(dir, entry.name)); continue; }
                const m = entry.name.match(/^(.+Individual)\.js$/);
                if (!m || ABSTRACT_BASES.has(m[1]) || names.has(m[1])) continue;
                orphans.push(entry.name);
            }
        })(ROOT);
        assert(orphans.length === 0, `unregistered individual file(s): ${orphans.join(', ')} — add to IndividualRegistry.js`);
    });

    check('every registry entry has a <script> tag in index.html', () => {
        const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
        const missing = INDIVIDUAL_TYPES.filter(t => !new RegExp(`src=["'][^"']*${t.name}\\.js["']`).test(html));
        assert(missing.length === 0, `no <script> tag for: ${missing.map(t => t.name).join(', ')}`);
    });
}

// --- Framework hotkey table (framework/Hotkeys.js) ---
// The framework files aren't in the harness sandbox (they need a real DOM), but
// the class *declaration* + the partial-class prototype merges run in a bare vm
// with no DOM, so we can assert the split didn't drop methods and that the
// declarative hotkey table reproduces the old if/else dispatch.
console.log('\nFramework hotkey table + partial-class split:');
{
    const vm = require('vm');
    const FILES = ['Anemone.js', 'Shared3D.js', 'Lightbox.js', 'ExportManager.js', 'Hotkeys.js'];
    let src = '';
    for (const f of FILES) src += fs.readFileSync(path.join(__dirname, '..', 'framework', f), 'utf8') + '\n';
    src += ';globalThis.__F = InteractiveEAFramework;';
    const ctx = { console: { log() {}, warn() {}, error() {}, time() {}, timeEnd() {} }, Math, Object, Function, JSON, parseInt };
    vm.createContext(ctx);
    let F = null;
    check('the five framework files load and merge onto one prototype', () => {
        vm.runInContext(src, ctx, { filename: 'framework-concat.js' });
        F = ctx.__F;
        assert(typeof F === 'function', 'InteractiveEAFramework not defined');
    });

    check('partial classes contributed their methods (nothing dropped in the split)', () => {
        const P = F.prototype;
        // A representative method from each partial file + a few that stayed.
        for (const m of ['addMeshToScene', 'renderMeshToCanvas', 'cleanupShared3D',      // Shared3D
                         'openZoom', 'closeZoom', 'togglePlayPauseOrRotation',            // Lightbox
                         'setupEditing', 'teardownEditing',                               // Lightbox (intervention)
                         'saveCurrentImage', 'exportCurrentSTL', 'placeLoadedIndividual', // ExportManager
                         'evolveGeneration', '_handleKeydown', '_hotkeyContext',          // Hotkeys
                         'loadExtensions', 'render', 'switchIndividualType']) {           // stayed
            assert(typeof P[m] === 'function', `prototype missing ${m}`);
        }
        assert(P.constructor === F, 'constructor was clobbered by a prototype merge');
    });

    check('every hotkey binding is well formed', () => {
        assert(Array.isArray(F.HOTKEYS) && F.HOTKEYS.length > 0, 'HOTKEYS missing');
        for (const b of F.HOTKEYS) {
            assert(Array.isArray(b.keys) && b.keys.length > 0, 'binding needs keys[]');
            assert(typeof b.desc === 'string' && b.desc, 'binding needs a description (for the ? overlay)');
            assert(typeof b.group === 'string' && b.group, 'binding needs a group');
            assert(typeof b.run === 'function', 'binding needs run()');
            assert(!b.when || typeof b.when === 'function', 'when must be a predicate');
        }
    });

    check('undo/redo step through the existing generation history', () => {
        // stepGeneration is pure framework logic over ea.history, so it can be
        // exercised on a stub `this` without a DOM.
        const toasts = [];
        const fake = {
            ea: {
                generation: 3,
                history: [{ generation: 0 }, { generation: 1 }, { generation: 2 }, { generation: 3 }],
                loadGeneration(i) { this.generation = this.history[i].generation; },
            },
            currentlyPlaying: null,
            render() {},
            showToast(m) { toasts.push(m); },
        };
        const step = (d) => F.prototype.stepGeneration.call(fake, d);
        Object.assign(fake, {
            goToHistoryIndex: F.prototype.goToHistoryIndex,
            _currentHistoryIndex: F.prototype._currentHistoryIndex,
        });
        assert(step(-1) === true && fake.ea.generation === 2, 'undo should land on generation 2');
        assert(step(-1) === true && fake.ea.generation === 1, 'undo should keep stepping back');
        assert(step(1) === true && fake.ea.generation === 2, 'redo should step forward again');
        fake.ea.generation = 0;
        assert(step(-1) === false, 'undo at generation 0 must be a no-op');
        assert(toasts[toasts.length - 1] === 'No earlier generation', 'expected the no-op toast');
        fake.ea.generation = 3;
        assert(step(1) === false, 'redo past the newest generation must be a no-op');
    });

    check('every binding can appear in the ? overlay, and ? itself is bound', () => {
        // The overlay is generated from this table, so a binding is documented iff
        // it carries the fields the overlay renders. (The well-formed check above
        // already asserts desc/group exist; this pins the ? entry point itself and
        // that no binding hides from the overlay by having an unsatisfiable when.)
        const q = F.HOTKEYS.find(b => b.keys.includes('?'));
        assert(q && q.group === 'General', '"?" must be bound and listed under General');
        const seq = { sequencer: true, animated: false };
        const anim = { sequencer: false, animated: true };
        const def = { sequencer: false, animated: false };
        for (const b of F.HOTKEYS) {
            const reachable = !b.when || [seq, anim, def].some(c => b.when(c));
            assert(reachable, `binding "${b.keys.join('/')}" (${b.desc}) can never be shown`);
        }
    });

    check('the table reproduces the old context-sensitive dispatch', () => {
        // First binding whose key matches and whose when() holds — the dispatcher's rule.
        const pick = (key, c) => F.HOTKEYS.find(b => b.keys.includes(key) && (!b.when || b.when(c)));
        const seq = { sequencer: true, animated: false };
        const anim = { sequencer: false, animated: true };
        const def = { sequencer: false, animated: false };
        const cases = [
            ['[', seq, 'Step sequencer'], [']', seq, 'Step sequencer'],
            ['[', anim, 'Animation'], ['[', def, '3D camera'],
            ['.', anim, 'Animation'], ['.', seq, 'Playback'], ['.', def, 'Playback'],
            ['-', def, '3D camera'], [' ', def, 'General'],
            ['a', def, 'General'], ['F', def, 'General'], ['Escape', def, 'General'],
        ];
        for (const [k, c, g] of cases) {
            const e = pick(k, c);
            assert(e, `no binding for "${k}"`);
            assert(e.group === g, `"${k}" in ${JSON.stringify(c)} → ${e.group}, expected ${g}`);
        }
    });
}

// --- Declarative subclasses (static representation + capabilities) ---
console.log('\nDeclarative subclasses (static representation / capabilities):');
{
    const FLAG_METHODS = Object.keys(Individual.DEFAULT_CAPABILITIES);

    check('every type names a representation and the constructor installs it', () => {
        for (const name of INDIVIDUAL_CLASSES) {
            const C = classes[name];
            assert(C.representation, `${name} has no static representation`);
            const ind = new C();
            assert(ind.representation === C.representation, `${name}: instance representation is not the shared one`);
            const again = new C(ind.genome);
            assert(again.genome === ind.genome, `${name}: a given genome must be kept, not redrawn`);
        }
    });

    check('capability flags are declared, not overridden as methods', () => {
        for (const name of INDIVIDUAL_CLASSES) {
            for (let P = classes[name].prototype; P && P !== Individual.prototype; P = Object.getPrototypeOf(P)) {
                for (const f of FLAG_METHODS) {
                    assert(!Object.prototype.hasOwnProperty.call(P, f),
                        `${P.constructor.name} overrides ${f}(); declare it in static capabilities instead`);
                }
            }
        }
    });

    check('capabilities merge down the class chain', () => {
        const c2 = classes.SITCodeIndividual, c3 = classes.SITCode3DIndividual;
        assert(new c2().usesColorPalette() && !new c2().is3D(), 'SITCode: palette, 2D');
        assert(new c3().usesColorPalette() && new c3().is3D(), 'SITCode3D inherits palette and adds is3D');
        assert(new classes.EEGSonificationIndividual().usesMIDISync(), 'EEG inherits MIDI sync from MouseMusic');
        assert(new classes.CatIndividual().isEditable(), 'explicit isEditable');
        assert(new classes.DrumMachineIndividual().isEditable(), 'isEditable defaults to isGridEditable');
        assert(!new classes.GridIndividual().isEditable(), 'not editable by default');
    });

    check('renderKey is a string that tells different individuals apart', () => {
        for (const name of INDIVIDUAL_CLASSES) {
            const C = classes[name];
            const a = new C();
            let b = new C();
            for (let i = 0; i < 20 && JSON.stringify(b.phenotype) === JSON.stringify(a.phenotype); i++) b = new C();
            assert(typeof a.renderKey() === 'string', `${name}: renderKey must be a string`);
            if (JSON.stringify(b.phenotype) !== JSON.stringify(a.phenotype)) {
                assert(a.renderKey() !== b.renderKey(), `${name}: two different phenotypes share a render key`);
            }
        }
    });

    check('derive() memoises on the phenotype and misses after a genome change', () => {
        const ind = new classes.BranchIndividual();
        let calls = 0;
        const f = () => { calls++; return {}; };
        const v1 = ind.derive('probe', f), v2 = ind.derive('probe', f);
        assert(v1 === v2 && calls === 1, 'second call must hit');
        ind.mutate(1.0);
        const v3 = ind.derive('probe', f);
        assert(v3 !== v1 && calls === 2, 'a new phenotype must recompute');
        assert(ind.clone()._derived === undefined, 'a clone starts with no derived state');
    });

    check('expressionFn caches per phenotype and uses the type\'s preset', () => {
        const pc = new classes.PolarCurveIndividual();
        const f = pc.expressionFn(pc.phenotype.expr);
        assert(f === pc.expressionFn(pc.phenotype.expr), 'same phenotype, same function');
        assert(classes.PolarCurveIndividual.expression.preset === 'POLAR', 'polar keeps its preset');
    });

    check('getPhenotype() is data, not a description; summary() is the description', () => {
        for (const name of INDIVIDUAL_CLASSES) {
            const ind = new classes[name]();
            const g = ind.getPhenotype();
            assert(typeof g !== 'string' || g === ind.phenotype,
                `${name}: getPhenotype() returns a string that is not the phenotype — a description belongs in summary()`);
            assert(typeof ind.summary() === 'string', `${name}: summary() must be a string`);
            const html = ind.describe();
            assert(typeof html === 'string' && html.includes(name), `${name}: describe() must render`);
        }
    });

    check('an unknown capability key is an error, not silently ignored', () => {
        class Typo extends Individual { static capabilities = { usesColourPalette: true }; }
        let threw = false;
        try { Typo.caps(); } catch (e) { threw = /unknown capability/.test(e.message); }
        assert(threw, 'a misspelt capability must throw');
    });
}

// --- Genetic operators ---
console.log('\nGenetic operators (construct / mutate / crossover / clone):');
for (const name of INDIVIDUAL_CLASSES) {
    check(name, () => {
        const C = classes[name];
        assert(typeof C === 'function', 'class not loaded');

        const a = new C();
        const b = new C();
        assert(a.genome != null, 'genome not initialised');

        a.mutate(0.5); // high rate to exercise the path

        const children = a.crossover(b);
        assert(Array.isArray(children) && children.length === 2, 'crossover must return 2 children');
        assert(children[0] instanceof C && children[1] instanceof C, 'children must be same type');
        assert(children[0].genome != null && children[1].genome != null, 'child genome missing');

        a.fitness = 0.42;
        const clone = a.clone();
        assert(clone instanceof C, 'clone must be same type');
        assert(clone.fitness === 0.42, 'clone must preserve fitness');
        assert(clone !== a, 'clone must be a distinct individual');
        // Cloning must be safe to evolve independently. (PTO-backed individuals
        // intentionally share the immutable genome/trace with their clone, so we
        // assert the safety contract — isolation — not object distinctness.)
        const originalPheno = a.phenotype;
        clone.mutate(1.0);
        assert(a.phenotype === originalPheno, 'mutating a clone must not change the original');
    });
}

// --- Render path ---
console.log('\nRender path (visualize before and after mutation):');
for (const name of INDIVIDUAL_CLASSES) {
    check(name, () => {
        const C = classes[name];
        const ind = new C();
        const canvas = makeCanvas(48, 48);
        ind.visualize(canvas);
        ind.mutate(0.5);
        ind.visualize(canvas);
    });
}

// --- Validation / evolutionary filtering ---
console.log('\nValidation / evolutionary filtering:');
check('PatternIndividual.validate() rejects constant expressions', () => {
    const env = load();
    const ind = new env.classes.PatternIndividual();
    // validate() reads this.phenotype (the built tree); force a constant-only tree.
    Object.defineProperty(ind, 'phenotype', { value: new env.TerminalNode(42), configurable: true });
    assert(ind.validate() === false, 'constant terminal should be rejected');
});
check('PatternGrammarIndividual.validate() rejects constant expressions', () => {
    const ind = new classes.PatternGrammarIndividual();
    ind.getPhenotype = () => '1.0';
    assert(ind.validate() === false, 'constant grammar expression should be rejected');
});
check('PolarCurveIndividual.validate() rejects expressions without t', () => {
    const ind = new classes.PolarCurveIndividual();
    Object.defineProperty(ind, 'phenotype', { value: { expr: '2.0', turns: 1 }, configurable: true });
    assert(ind.validate() === false, 'polar expression without t should be rejected');
});
check('EvolutionaryAlgorithm fills the population with valid individuals', () => {
    class FlakyPattern extends classes.PatternIndividual {
        static validationAttempts = 0;

        validate() {
            FlakyPattern.validationAttempts += 1;
            return FlakyPattern.validationAttempts > 1;
        }
    }

    const env = load();
    const algorithm = new env.EvolutionaryAlgorithm(FlakyPattern, 3);
    assert(algorithm.population.length === 3, 'population should be filled to the requested size');
    assert(algorithm.population.every(ind => ind.validate()), 'population should contain only valid individuals');
});

// --- Capability flags ---
console.log('\nCapability flags:');
const expectedPalette = {
    PatternIndividual: true, PatternGrammarIndividual: true,
    PolarCurveIndividual: true, ShapesIndividual: true,
    SuperShapeIndividual: true, SuperShape3DIndividual: true,
    AnemoneIndividual: true,
    GridIndividual: true, RobotIndividual: false, CatIndividual: true,
    HoxCreatureIndividual: true,
    SheepIndividual: false, PenroseIndividual: false,
    MelodyIndividual: true, MouseMusicIndividual: false, EEGSonificationIndividual: false,
};
check('usesColorPalette() matches expectation', () => {
    for (const [name, expect] of Object.entries(expectedPalette)) {
        const ind = new classes[name]();
        assert(ind.usesColorPalette() === expect, `${name}.usesColorPalette() should be ${expect}`);
    }
});
check('only the 3D types report is3D()', () => {
    // The 3D types are the RadialSurface3DIndividual subclasses plus the Jenn
    // polytope visualiser and the 3D Leeuwenberg code (all ride the shared
    // Three.js pipeline).
    const threeD = new Set([
        'SuperShape3DIndividual', 'PetalSphere3DIndividual',
        'FreeSurface3DIndividual', 'WarpedSurface3DIndividual',
        'JennPolytopeIndividual', 'SITCode3DIndividual',
        'EndlessFormsIndividual', 'WaterTowerIndividual',
    ]);
    for (const name of INDIVIDUAL_CLASSES) {
        const ind = new classes[name]();
        const expect = threeD.has(name);
        assert(ind.is3D() === expect, `${name}.is3D() should be ${expect}`);
    }
});

check('Jenn polytope vertex tables recover the known 1-skeletons', () => {
    // The precomputed 4D vertex sets are validated by the edge count that
    // nearest-neighbour recovery produces — the canonical invariant of each
    // regular polychoron. A wrong coordinate set would shift these.
    const { jennGeometry, JENN_EDGE_COUNTS, JENN_POLYTOPES } = load();
    const expectVerts = { the_5_cell: 5, the_8_cell: 16, the_16_cell: 8, the_24_cell: 24, the_600_cell: 120 };
    const expectFaces = { the_5_cell: 10, the_8_cell: 24, the_16_cell: 32, the_24_cell: 96, the_600_cell: 1200 };
    for (const shape of JENN_POLYTOPES) {
        const { verts, edges, faces } = jennGeometry(shape);
        assert(verts.length === expectVerts[shape], `${shape}: ${verts.length} verts, expected ${expectVerts[shape]}`);
        assert(edges.length === JENN_EDGE_COUNTS[shape], `${shape}: ${edges.length} edges, expected ${JENN_EDGE_COUNTS[shape]}`);
        assert(faces.length === expectFaces[shape], `${shape}: ${faces.length} faces, expected ${expectFaces[shape]}`);
        // Face polygons must close: consecutive vertices (cyclically) are edges.
        const edgeSet = new Set(edges.map(([a, b]) => a < b ? `${a},${b}` : `${b},${a}`));
        for (const f of faces)
            for (let i = 0; i < f.length; i++) {
                const a = f[i], b = f[(i + 1) % f.length];
                assert(edgeSet.has(a < b ? `${a},${b}` : `${b},${a}`), `${shape}: face edge ${a}-${b} not in edge set`);
            }
        // Every vertex must sit on the unit 3-sphere.
        for (const v of verts) {
            const r = Math.hypot(v[0], v[1], v[2], v[3]);
            assert(Math.abs(r - 1) < 1e-9, `${shape}: vertex off S³ (r=${r})`);
        }
    }
});

check('Jenn grand antiprism carves two orthogonal decagons out of the 600-cell', () => {
    // Semiregular polychoron = 600-cell minus a decagon–decagon (20 verts). The
    // survivors keep the single 600-cell edge length, so nearest-neighbour
    // recovery must land on exactly 100 verts / 500 edges (its known 1-skeleton),
    // and its recovered faces (antiprism/tetrahedron triangles) must all close.
    const { jennGeometry } = load();
    const { verts, edges, faces } = jennGeometry('the_grand_antiprism');
    assert(verts.length === 100, `grand antiprism: ${verts.length} verts, expected 100`);
    assert(edges.length === 500, `grand antiprism: ${edges.length} edges, expected 500`);
    const edgeSet = new Set(edges.map(([a, b]) => a < b ? `${a},${b}` : `${b},${a}`));
    for (const f of faces)
        for (let i = 0; i < f.length; i++) {
            const a = f[i], b = f[(i + 1) % f.length];
            assert(edgeSet.has(a < b ? `${a},${b}` : `${b},${a}`), `grand antiprism: face edge ${a}-${b} not in edge set`);
        }
    for (const v of verts) assert(Math.abs(Math.hypot(v[0], v[1], v[2], v[3]) - 1) < 1e-9, 'grand antiprism: vertex off S³');
});

check('Jenn duoprisms {p}×{q} build p·q verts, 2p·q edges, p·q square faces', () => {
    // Parametric family: the Cartesian product of a p-gon and a q-gon. Explicit
    // (not distance-recovered) edges/faces, so the p≠q case (two edge lengths)
    // keeps both edge families. Faces are squares in cyclic (closing) order.
    const { jennGeometry } = load();
    for (const [p, q] of [[3, 3], [10, 4], [6, 12], [5, 8]]) {
        const { verts, edges, faces } = jennGeometry('the_duoprism', p, q);
        assert(verts.length === p * q, `${p}×${q}: ${verts.length} verts, expected ${p * q}`);
        assert(edges.length === 2 * p * q, `${p}×${q}: ${edges.length} edges, expected ${2 * p * q}`);
        assert(faces.length === p * q, `${p}×${q}: ${faces.length} faces, expected ${p * q}`);
        const edgeSet = new Set(edges.map(([a, b]) => a < b ? `${a},${b}` : `${b},${a}`));
        for (const f of faces) {
            assert(f.length === 4, `${p}×${q}: non-square face`);
            for (let i = 0; i < 4; i++) {
                const a = f[i], b = f[(i + 1) % 4];
                assert(edgeSet.has(a < b ? `${a},${b}` : `${b},${a}`), `${p}×${q}: face edge ${a}-${b} not in edge set`);
            }
        }
        for (const v of verts) assert(Math.abs(Math.hypot(v[0], v[1], v[2], v[3]) - 1) < 1e-9, `${p}×${q}: vertex off S³`);
    }
});

// --- Leeuwenberg 1971 coding language (SITLanguage.js) ---
// The paper states the value of almost every rule as a worked example, so those
// examples ARE the regression suite: each assertion below is a literal quote
// from Leeuwenberg (1971), pp. 312-317. If one of these fails, the language has
// drifted from the paper — which is the whole claim of the two SITCode types.
console.log('\nLeeuwenberg coding language (worked examples from the paper):');
{
    // Letters stand for distinct values, as in the paper: a=1 b=2 c=3 d=4 e=5.
    const num = (a) => ({ k: 'num', a });
    const seq = (...items) => ({ k: 'seq', items });
    const chunk = (child) => ({ k: 'chunk', child });
    const A = num(1), B = num(2), C = num(3), D = num(4), E = num(5);
    // Serialise an item stream the way the paper writes it: chunks in braces.
    const show = (items) => items.map(function f(it) {
        return it.chunk ? '{' + it.chunk.map(f).join(',') + '}' : String(it.v);
    }).join(',');
    const ev = (node) => show(SITLanguage.evaluate(node));
    const paper = (label, node, expected) => check(label, () => {
        const got = ev(node);
        assert(got === expected, `got ${got}, paper says ${expected}`);
    });

    // Information units (p. 312).
    paper('∫  (3,2,5)∫ = 0,3,5,10',
        { k: 'int', child: seq(num(3), num(2), num(5)) }, '0,3,5,10');
    paper('R  R{3,2,5} = 3,2,5,5,2,3',
        { k: 'rev', child: seq(num(3), num(2), num(5)) }, '3,2,5,5,2,3');
    paper('±  ±(90) = 90,-90',
        { k: 'pm', child: num(90) }, '90,-90');

    // Combination (p. 316) — one interleave rule covers all three forms.
    paper('(a,b)(c,d) = a,c,b,d',
        { k: 'comb', a: seq(A, B), b: seq(C, D) }, '1,3,2,4');
    paper('(a,b){c,d} = a,{c,d},b,{c,d}',
        { k: 'comb', a: seq(A, B), b: chunk(seq(C, D)) }, '1,{3,4},2,{3,4}');
    paper('{a,b}(c,d) = {a,b},c,{a,b},d',
        { k: 'comb', a: chunk(seq(A, B)), b: seq(C, D) }, '{1,2},3,{1,2},4');

    // Operations and their distribution rules (p. 316).
    paper('(a,b)+(c,d) = a+c,b+d',
        { k: 'op', op: '+', a: seq(A, B), b: seq(C, D) }, '4,6');
    paper('(a,b)+{c,d} = a+{c,d},b+{c,d}  (and a+{b,c} = {a+b,c})',
        { k: 'op', op: '+', a: seq(A, B), b: chunk(seq(C, D)) }, '{4,4},{5,4}');
    paper('/a,b/+(c,d) = {a+c,a+d},{b+c,b+d}   (reprisal)',
        { k: 'op', op: '+', cross: true, a: seq(A, B), b: seq(C, D) }, '{4,5},{5,6}');

    // Iteration (p. 316).
    paper('3·(a,b) = a,a,a,b,b,b',
        { k: 'iter', ns: [3], child: seq(A, B) }, '1,1,1,2,2,2');
    paper('2·{a,b} = {a,b},{a,b}',
        { k: 'iter', ns: [2], child: chunk(seq(A, B)) }, '{1,2},{1,2}');
    paper('(2,3)·(a,b) = 2·(a),3·(b)',
        { k: 'iter', ns: [2, 3], child: seq(A, B) }, '1,1,2,2,2');
    paper('/2,3/·(a,b) = 2·(a),2·(b),3·(a),3·(b)   (reprisal)',
        { k: 'iter', ns: [2, 3], cross: true, child: seq(A, B) }, '1,1,2,2,1,1,1,2,2,2');

    // One-sided iteration (p. 316) — the fiddliest rule in the paper, and the
    // one whose three examples pin the definition down completely.
    paper('3;(a,b)(c,d) = a,b,a,c,b,a,b,d',
        { k: 'osi', side: 'l', ns: [3], a: seq(A, B), b: seq(C, D) }, '1,2,1,3,2,1,2,4');
    paper('2ᐟ(a,b)(c,d,e) = a,c,d,b,e,c,a,d,e,b,c,d,a,e,c,b,d,e',
        { k: 'osi', side: 'r', ns: [2], a: seq(A, B), b: seq(C, D, E) },
        '1,3,4,2,5,3,1,4,5,2,3,4,1,5,3,2,4,5');
    paper('(1,2)ᐟ(a)(b) = a,b,a,b,b',
        { k: 'osi', side: 'r', ns: [1, 2], a: seq(A), b: seq(B) }, '1,2,1,2,2');

    // "the rules for iteration and for one-sided iteration can also be applied
    // to left-right variation" (p. 316).
    paper('3;(±) = +,+,+,-', { k: 'osi', side: 'l', ns: [3], a: { k: 'pm' } }, '1,1,1,-1');
    paper('3ᐟ(±) = +,-,-,-', { k: 'osi', side: 'r', ns: [3], a: { k: 'pm' } }, '1,-1,-1,-1');
    paper('3·(±) = +,+,+,-,-,-', { k: 'iter', ns: [3], child: { k: 'pm' } }, '1,1,1,-1,-1,-1');
    paper('3·{±} = {+,-}{+,-}{+,-}',
        { k: 'iter', ns: [3], child: chunk({ k: 'pm' }) }, '{1,-1},{1,-1},{1,-1}');

    // Breakdown indicators (pp. 313-314).
    const nested = chunk(seq(chunk(seq(A, B)), chunk(seq(C, D))));
    paper('[{{a,b},{c,d}}] = {a,b},{c,d}   (one step only)',
        { k: 'brk', child: nested }, '{1,2},{3,4}');
    paper('⟦{{a,b},{c,d}}⟧ = a,b,c,d   (complete breakdown)',
        { k: 'brkall', child: nested }, '1,2,3,4');

    // Continuation, resolved geometrically (see SITLanguage's header).
    check('⦃a,4·(0)⦄ closes into a hexagon when a = 60° (fig. 10a)', () => {
        const motif = seq(num(60), { k: 'iter', ns: [4], child: num(0) });
        const items = SITLanguage.evaluate({ k: 'cont', child: motif });
        assert(items.length === 6 * 5, `expected 6 sides × 5 angles, got ${items.length}`);
        const marks = SITLanguage.interpret2D(items, 1);
        const last = marks[marks.length - 1];
        assert(Math.hypot(last.x2, last.y2) < 1e-9, 'the contour should return to its start');
    });

    // The outerproduct, i.e. all of the paper's 3D machinery (pp. 314-315).
    check('⟨90⟩ leaves the plane; a plain angle stays in it', () => {
        const flat = SITLanguage.interpret3D(
            SITLanguage.evaluate(seq(num(0), num(90), num(90))), 1).segments;
        for (const s of flat) assert(Math.abs(s.b[2]) < 1e-9, 'a relative angle must stay in z = 0');
        const spatial = SITLanguage.interpret3D(
            SITLanguage.evaluate(seq(num(0), { k: 'out', child: num(90) })), 1).segments;
        const tip = spatial[spatial.length - 1].b;
        assert(Math.abs(tip[2]) > 0.5, '⟨90⟩ must take the contour out of the plane');
    });
    check('⟨0⟩ is a straight continuation and does not roll the reference plane', () => {
        // A straight run inside an out-of-plane branch is a ⟨…⟩ over n·(0). Two
        // collinear segments determine no surface, so ⟨0⟩ must leave the
        // reference plane alone — otherwise every such run would corkscrew and
        // the following ⟨90⟩ would tip in an arbitrary direction.
        const dir = (child) => {
            const segs = SITLanguage.interpret3D(SITLanguage.evaluate({ k: 'out', child }), 1).segments;
            const s = segs[segs.length - 1];
            return [s.b[0] - s.a[0], s.b[1] - s.a[1], s.b[2] - s.a[2]];
        };
        const plain = dir(seq(num(90)));
        const afterRun = dir(seq(num(0), num(0), num(0), num(90)));
        for (let i = 0; i < 3; i++) {
            assert(Math.abs(plain[i] - afterRun[i]) < 1e-9,
                `⟨0⟩ rolled the frame: ⟨90⟩ went ${plain} alone but ${afterRun} after a run`);
        }
        assert(Math.abs(plain[2]) > 0.9, '⟨90⟩ should tip fully out of the start plane');
    });

    // The paper's opening worked example, end to end (pp. 310-311). It derives
    // the code 4·((46, 4·(R(-23,23)))∫) for figure 3 and prints the angle series
    // it expands to; asserting that series exercises ∫, R and iteration together
    // and against real numbers rather than stand-in letters. Our ∫ prepends the
    // 0 its stated rule calls for ("(3,2,5)∫ = 0,3,5,10"), which the figure-3
    // derivation drops — a leading 0 is not information (p. 331) and draws one
    // grain along the base axis, so the rest must match exactly.
    check('fig. 3: 4·((46,4·(R(-23,23)))∫) expands to the paper\'s angle series', () => {
        const code = { k: 'iter', ns: [4], child: { k: 'int', child: seq(num(46),
            { k: 'iter', ns: [4], child: { k: 'rev', child: seq(num(-23), num(23)) } }) } };
        const got = SITLanguage.evaluate(code).map(it => it.v);
        // p. 310, quadruplicity expanded: 4·(46,23,0,-23,-46,-23,0,23,46,69,92,115,138,115,92,69,46)
        const distinct = [46, 23, 0, -23, -46, -23, 0, 23, 46, 69, 92, 115, 138, 115, 92, 69, 46];
        const want = [0, 0, 0, 0];
        for (const v of distinct) for (let i = 0; i < 4; i++) want.push(v);
        assert(got.length === want.length, `got ${got.length} angles, paper has ${want.length}`);
        for (let i = 0; i < want.length; i++) {
            assert(got[i] === want[i], `angle ${i}: got ${got[i]}, paper says ${want[i]}`);
        }
        // ∫ turns relative angles into absolute ones, so every value says so.
        assert(SITLanguage.evaluate(code).every(it => it.abs), '∫ must yield absolute angles');
    });

    // Fig. 10c: the vanishing sign turns a polygon into a dot pattern. Exactly
    // the corners survive — one visible grain each, isolated by hidden runs.
    check('fig. 10c: ⦃60,‾4·(0)‾⦄ draws six isolated dots, not a hexagon', () => {
        const code = { k: 'cont', child: seq(num(60), { k: 'hide', child: { k: 'iter', ns: [4], child: num(0) } }) };
        const marks = SITLanguage.interpret2D(SITLanguage.evaluate(code, 1), 1);
        assert(marks.length === 6, `expected 6 visible corners, got ${marks.length}`);
        // ...and they are genuinely separated, not a closed outline.
        for (let i = 1; i < marks.length; i++) {
            const gap = Math.hypot(marks[i].x1 - marks[i - 1].x2, marks[i].y1 - marks[i - 1].y2);
            assert(gap > 1.5, 'dots should be separated by the hidden runs');
        }
    });

    // Fig. 10i: the castellated line. Combination interleaves the operands —
    // (0,180)(90) = 0,90,180,90 — and | | reads them as absolute angles, so the
    // contour only ever heads along three fixed directions.
    check('fig. 10i: (|0,180|)(|90|) as absolute angles makes a square wave', () => {
        const code = { k: 'iter', ns: [4], child: { k: 'abs',
            child: { k: 'comb', a: seq(num(0), num(180)), b: seq(num(90)) } } };
        const marks = SITLanguage.interpret2D(SITLanguage.evaluate(code, 1), 1);
        const dirs = new Set(marks.map(m => Math.round(Math.atan2(m.y2 - m.y1, m.x2 - m.x1) * 180 / Math.PI)));
        assert(dirs.size === 3, `a square wave uses 3 directions, got ${[...dirs].join(',')}`);
        for (const d of dirs) assert([0, 90, 180, -180].includes(d), `unexpected direction ${d}`);
    });

    // Fig. 10m / Table 1 S-3: the generalised cylinder. A ring carrying a
    // vertical profile at every node, lofted — so every point of the skin sits
    // at one distance from the ring's axis. This is the geometric pay-off of the
    // two-quarter-turn lathe tip; with a single tip the profile would lean
    // tangentially and the radius would wander.
    check('fig. 10m: a ring plus a vertical profile lofts into a true cylinder', () => {
        const ind = new classes.SITCode3DIndividual();
        const tip = { k: 'iter', ns: [2], child: { k: 'out', child: num(90) } };
        const profile = seq(num(-90), { k: 'iter', ns: [6], child: num(0) });
        Object.defineProperty(ind, 'phenotype', {
            value: {
                family: 360,
                root: {
                    k: 'par', rows: [{ k: 'cont', child: num(30) }, seq(tip, profile)],
                    indep: [false, false], every: [false, true], skin: [false, true],
                },
            },
        });
        const fam = ind.skins()[0];
        assert(fam && fam.strands.length === 12, 'a 30° continuation should close into 12 nodes');
        // The wall: every profile point after the tip must share one radius
        // about the ring's axis. The ring lies in the z = 0 plane but the turtle
        // starts on its rim, not at its centre, so measure about the centroid of
        // the trunk nodes.
        let cx = 0, cy = 0;
        for (const s of fam.strands) { cx += s[0][0]; cy += s[0][1]; }
        cx /= fam.strands.length; cy /= fam.strands.length;
        const radii = [];
        for (const s of fam.strands) {
            for (let j = 3; j < s.length; j++) radii.push(Math.hypot(s[j][0] - cx, s[j][1] - cy));
        }
        const lo = Math.min(...radii), hi = Math.max(...radii);
        assert(hi - lo < 0.05, `cylinder wall radius wandered from ${lo.toFixed(3)} to ${hi.toFixed(3)}`);
        assert(lo > 1, 'the wall should stand off the axis');
    });

    // Structural information I (pp. 331-332).
    check('I counts values and operations, and 0 is not information', () => {
        // "n·(0) conveys one unit of information"; "the value 0, and therefore
        // 0̄ and (0), are not information".
        const straight = { k: 'iter', ns: [4], child: num(0) };
        let l = SITLanguage.load(straight);
        assert(l.values === 0 && l.ops === 1, `n·(0) should be 1 unit, got ${JSON.stringify(l)}`);
        // Indicators are not information units either.
        l = SITLanguage.load(chunk({ k: 'abs', child: { k: 'hide', child: straight } }));
        assert(l.values === 0 && l.ops === 1, `indicators must be free, got ${JSON.stringify(l)}`);
        // "3 × ( ) [is] one given entity — one information unit", plus its argument.
        l = SITLanguage.load({ k: 'iter', ns: [3], child: seq(A, B) });
        assert(l.values === 2 && l.ops === 1, `3·(a,b) should be 1 op + 2 values, got ${JSON.stringify(l)}`);
    });
}

// --- The paper's own figures ---
// tests/paper-figures.js holds hand-written transcriptions of Leeuwenberg's
// figure 10 and Table 1, shared with scripts/sit-figures.js (which renders them
// as a contact sheet). Every figure must evaluate, interpret and draw; those
// carrying `checks` are asserted against the shape the paper prints. Figures
// whose `status` names a discrepancy are still exercised — they must not throw
// or go blank — but are not held to a shape they are known to miss.
console.log('\nThe paper\'s figures (tests/paper-figures.js):');
{
    const { FIGURES } = require('./paper-figures');
    const ids = new Set();
    check('the figure table is well formed', () => {
        assert(FIGURES.length >= 25, `expected the bulk of the paper's figures, got ${FIGURES.length}`);
        for (const f of FIGURES) {
            assert(f.id && f.label && f.code && f.family, `figure ${f.id || '?'} is missing fields`);
            assert(!ids.has(f.id), `duplicate figure id ${f.id}`);
            ids.add(f.id);
            assert(f.status, `figure ${f.id} must state whether it matches the paper`);
        }
    });
    for (const f of FIGURES) {
        const differs = /^DIFFERS/.test(f.status);
        check(`${f.id} — ${f.label}${differs ? ' (known to differ)' : ''}`, () => {
            const unit = 360 / f.family;
            const items = SITLanguage.evaluate(f.code, unit);
            assert(items.length > 0, 'code evaluated to nothing');
            if (f.mode === 'solid') {
                const fig = SITLanguage.interpret3D(items, unit);
                assert(fig.segments.length > 0 || fig.families.length > 0, 'figure is empty');
                if (f.checks && f.checks.skins) {
                    const err = f.checks.skins(fig.families.filter(x => x.skin));
                    assert(!err, err);
                }
                if (f.checks && f.checks.segments) {
                    const err = f.checks.segments(fig.segments);
                    assert(!err, err);
                }
            } else {
                const marks = SITLanguage.interpret2D(items, unit);
                assert(marks.length > 0, 'figure drew nothing');
                for (const m of marks) {
                    assert(Number.isFinite(m.x1) && Number.isFinite(m.y2), 'non-finite mark');
                }
                if (f.checks && f.checks.marks) {
                    const err = f.checks.marks(marks);
                    assert(!err, err);
                }
            }
        });
    }
    // The two engine features the figures forced out into the open.
    check('a lone grain is flagged as a dot; a joined one is not', () => {
        const dots = SITLanguage.interpret2D(
            SITLanguage.evaluate({ k: 'comb', a: { k: 'iter', ns: [5], child: { k: 'num', a: 0 } },
                b: { k: 'chunk', child: { k: 'hide', child: { k: 'iter', ns: [5], child: { k: 'num', a: 0 } } } } }, 1), 1);
        assert(dots.length === 5 && dots.every(m => m.dot), 'Table 1 C should be five dots');
        const line = SITLanguage.interpret2D(
            SITLanguage.evaluate({ k: 'iter', ns: [5], child: { k: 'num', a: 0 } }, 1), 1);
        assert(line.length === 5 && line.every(m => !m.dot), 'Table 1 B is a line, not five dots');
    });
    check('parallel continuation fans about one point; serial extends a contour', () => {
        const fan = SITLanguage.interpret2D(SITLanguage.evaluate({ k: 'parcont', child: { k: 'num', a: 45 } }, 1), 1);
        assert(fan.length === 8, `≈45≈ should fan into 8 spokes, got ${fan.length}`);
        // All eight start at the origin — that is what "common starting points" means.
        for (const m of fan) assert(Math.hypot(m.x1, m.y1) < 1e-9, 'a fan copy did not start at the shared point');
        const chain = SITLanguage.interpret2D(SITLanguage.evaluate({ k: 'cont', child: { k: 'num', a: 45 } }, 1), 1);
        assert(chain.length === 8, `⦃45⦄ should close into 8 sides, got ${chain.length}`);
        // ...whereas a serial continuation walks away from it.
        assert(chain.some(m => Math.hypot(m.x1, m.y1) > 1), 'a serial continuation should not stay at the origin');
    });
    check('the vanishing sign does not infect what is computed from it (fig. 10h)', () => {
        const code = { k: 'op', op: '@', a: { k: 'hide', child: { k: 'parcont', child: { k: 'num', a: 30 } } },
            b: { k: 'brkall', child: { k: 'abs', child: { k: 'iter', ns: [6], child: { k: 'num', a: 70 } } } } };
        const marks = SITLanguage.interpret2D(SITLanguage.evaluate(code, 1), 1);
        assert(marks.length === 6, `expected the induced figure to survive, got ${marks.length} marks`);
        assert(marks.every(m => !m.dot), 'the induced figure should be a contour, not dots');
    });
}

console.log('\nLeeuwenberg code individuals:');
// A raw `new` is NOT what the app shows: the EA retries construction until
// validate() passes (createValidIndividual), and SITCode's validate() rejects
// degenerate codes — fewer than 6 marks, or a figure collapsed to a sliver. So
// assert this type's drawing invariants on a *validated* individual, as the app
// would; otherwise the ~1-in-20 degenerate draw makes the test flaky.
function validInstance(Cls, attempts = 100) {
    for (let i = 0; i < attempts; i++) {
        const ind = new Cls();
        if (ind.validate()) return ind;
    }
    throw new Error(`no valid ${Cls.name} in ${attempts} attempts`);
}
check('both types draw a figure, and the 3D one goes spatial', () => {
    const flat = validInstance(classes.SITCodeIndividual);
    assert(flat.marks().length > 0, '2D code drew nothing');
    assert(flat.unitDegrees() > 0, 'no angular unit');

    // Over a sample, the 3D generator must actually produce out-of-plane codes
    // (a code with no ⟨ ⟩ anywhere is planar, and legal, but not all of them).
    let spatial = 0;
    for (let i = 0; i < 30; i++) {
        const ind = new classes.SITCode3DIndividual();
        const zs = [];
        for (const l of ind.polylines(true)) for (const p of l.pts) zs.push(p[2]);
        if (zs.length && Math.max(...zs) - Math.min(...zs) > 1e-6) spatial++;
    }
    assert(spatial > 5, `only ${spatial}/30 3D codes left the plane`);
});
check('a skinned parallel structure lofts into a closed surface of revolution', () => {
    // The paper's generalised cylinder: a ring ⦃90⦄ carrying, at each node, a
    // profile tipped out of the ring's plane. Because the branch code is
    // generated once and replicated, the copies form a regular grid — which is
    // what makes them loftable into a skin rather than a bundle of rods.
    const ind = new classes.SITCode3DIndividual();
    const profile = { k: 'seq', items: [{ k: 'num', a: 0 }, { k: 'num', a: 0 }, { k: 'num', a: 1 }, { k: 'num', a: 0 }] };
    Object.defineProperty(ind, 'phenotype', {
        value: {
            family: 4,
            root: {
                k: 'par',
                rows: [{ k: 'cont', child: { k: 'num', a: 1 } },
                { k: 'seq', items: [{ k: 'out', child: { k: 'num', a: 1 } }, profile] }],
                indep: [false, false], every: [false, true], skin: [false, true],
            },
        },
    });
    const skins = ind.skins();
    assert(skins.length === 1, `expected one skinned family, got ${skins.length}`);
    const strands = skins[0].strands;
    assert(strands.length === 4, `a ⦃90⦄ ring has 4 nodes, got ${strands.length}`);
    const width = strands[0].length;
    for (const s of strands) assert(s.length === width, 'replicated branches must be the same length');

    // The loop closes, so a 4-node ring sweeps 4 bands round the figure, not 3
    // — the surface joins up instead of leaving a seam.
    const skin = { vertices: [], indices: [], colors: [] };
    const bands = ind._emitSkin(skins[0], (p) => p, skin);
    assert(bands === 4, `a closed 4-node trunk should sweep 4 bands, got ${bands}`);
    assert(skin.indices.length > 0, 'no surface triangles emitted');
    for (const v of skin.vertices) assert(Number.isFinite(v), 'non-finite surface vertex');

    // The whole mesh carries the skin plus the ring's own rods, and nothing in
    // it may index off the end.
    const { vertices, indices } = ind.generate3DPoints();
    assert(indices.length > skin.indices.length, 'the trunk should still be tubed');
    const maxIndex = vertices.length / 3;
    for (const ix of indices) assert(ix >= 0 && ix < maxIndex, 'index out of range');
});
check('an open trunk leaves a seam (one band fewer than a closed one)', () => {
    // The closure rule must be a real test of the geometry, not always-on: a
    // trunk that does not come back on itself must not have its skin wrapped
    // around from the last profile to the first.
    const ind = new classes.SITCode3DIndividual();
    const branch = { k: 'seq', items: [{ k: 'iter', ns: [2], child: { k: 'out', child: { k: 'num', a: 1 } } }, { k: 'num', a: 0 }] };
    const open = { k: 'seq', items: [{ k: 'num', a: 0 }, { k: 'num', a: 0 }, { k: 'num', a: 0 }, { k: 'num', a: 0 }] };
    Object.defineProperty(ind, 'phenotype', {
        value: {
            family: 4,
            root: { k: 'par', rows: [open, branch], indep: [false, false], every: [false, true], skin: [false, true] },
        },
    });
    const fam = ind.skins()[0];
    assert(fam && fam.strands.length === 4, 'expected 4 profiles on the straight trunk');
    const bands = ind._emitSkin(fam, (p) => p, { vertices: [], indices: [], colors: [] });
    assert(bands === 3, `an open trunk should sweep 3 bands, got ${bands}`);
});
check('geometry drawn twice in one place is not built twice (no z-fighting)', () => {
    // The flicker bug. A code may legitimately say "draw this again" — e.g.
    // n·{closed contour} repeats a closed figure in place — and in 2D the
    // overdraw is harmless. In 3D two coincident sheets or tubes z-fight, and
    // the surface speckles and flickers as the camera orbits. Measured across
    // random individuals, ~15% of all triangles were exact duplicates (worst
    // case 77%) before this was handled.
    const ind = new classes.SITCode3DIndividual();
    const ring = { k: 'cont', child: { k: 'num', a: 1 } };
    const branch = { k: 'seq', items: [{ k: 'iter', ns: [2], child: { k: 'out', child: { k: 'num', a: 1 } } }, { k: 'num', a: 0 }] };
    const lathe = { k: 'par', rows: [ring, branch], indep: [false, false], every: [false, true], skin: [false, true] };
    Object.defineProperty(ind, 'phenotype', {
        // 3·{lathe}: the same closed figure three times over, in place.
        value: { family: 4, root: { k: 'iter', ns: [3], child: { k: 'chunk', child: lathe } } },
    });
    const fam = ind.skins()[0];
    assert(fam.strands.length === 12, `expected 3 in-place copies of a 4-node ring, got ${fam.strands.length}`);

    const { vertices, indices } = ind.generate3DPoints();
    const key = (i) => [0, 1, 2].map(k => vertices[i * 3 + k].toFixed(4)).join(',');
    const seen = new Set();
    for (let i = 0; i < indices.length; i += 3) {
        const k = [key(indices[i]), key(indices[i + 1]), key(indices[i + 2])].sort().join('|');
        assert(!seen.has(k), 'coincident duplicate triangle survived into the mesh');
        seen.add(k);
    }
    assert(indices.length > 0, 'the figure should still have geometry');
});
check('3D codes build a mesh that STL export can consume', () => {
    let built = 0;
    for (let i = 0; i < 10; i++) {
        const ind = new classes.SITCode3DIndividual();
        if (!ind.validate()) continue;
        const { vertices, indices, colors } = ind.generate3DPoints();
        assert(vertices.length % 3 === 0 && colors.length === vertices.length, 'malformed mesh arrays');
        assert(indices.length % 3 === 0, 'indices must be triangles');
        for (const v of vertices) assert(Number.isFinite(v), 'non-finite vertex');
        const maxIndex = vertices.length / 3;
        for (const ix of indices) assert(ix >= 0 && ix < maxIndex, 'index out of range');
        if (indices.length) built++;
    }
    assert(built > 0, 'no 3D code produced geometry');
});

// --- Water Tower (the PODI example, McDermott & Carroll, EuroGP 2013) ---
console.log('\nWater Tower:');
check('water tower graphs have the ring structure water_tower.py builds', () => {
    for (let s = 0; s < 40; s++) {
        const ind = new classes.WaterTowerIndividual();
        const p = ind.phenotype, n = p.nnodes, L = p.nlayers;
        const { nodes, edges, layers } = ind.graph();
        const sizes = layers.map((_, j) => p.doublep === 2 && j % 2 === 1 ? 2 * n : n);
        assert(layers.every((l, j) => l.length === sizes[j]), 'ring sizes should be n, or alternate n/2n');
        assert(nodes.length === sizes.reduce((a, b) => a + b, 0), 'node count');
        assert(p.offsets.length >= 1 && p.offsets.every(o => o === 0 || o === 0.5), 'offsets are 0 or ½');
        // Every ring is a closed loop; with n ≥ 3 no ring edge or (doublep 1)
        // inter-ring edge repeats, so the counts are exact.
        if (p.doublep === 1) {
            const k = p.connections.split('+').length;
            assert(edges.length === L * n + (L - 1) * n * k, `edge count ${edges.length} for ${L}×${n}, ${p.connections}`);
        }
        for (const [a, b] of edges) assert(a !== b && a < nodes.length && b < nodes.length, 'bad edge');
        for (const nd of nodes) assert(nd.xyz.every(Number.isFinite), 'non-finite node position');
    }
});
check('water tower meshes are STL-consumable and survive the operators', () => {
    let a = new classes.WaterTowerIndividual(), b = new classes.WaterTowerIndividual();
    for (let g = 0; g < 10; g++) {
        const [child] = a.crossover(b);
        child.mutate(0.3);
        const { vertices, indices, colors } = child.generate3DPoints();
        assert(indices.length > 0 && indices.length % 3 === 0, 'mesh should be triangles');
        assert(colors.length === vertices.length, 'one colour per vertex');
        for (const v of vertices) assert(Number.isFinite(v), 'non-finite vertex');
        for (const ix of indices) assert(ix < vertices.length / 3, 'index out of range');
        [a, b] = [b, child];
    }
});
check('a water tower whose rings all collapse onto the axis is rejected', () => {
    const ind = new classes.WaterTowerIndividual();
    ind.radii = () => [0, 0, 0];
    assert(!ind.validate(), 'r(t) ≡ 0 should not validate');
});

check('the rotational family gene spans discrete-to-continuous in one type', () => {
    // Angle literals are integer multiples of 360/family, and the multiple is
    // capped, so a small family is coarse and closing while a large one is fine
    // and gentle. This is what replaced the old discrete/continuous type pair.
    const seen = new Set();
    for (let i = 0; i < 60; i++) seen.add(new classes.SITCodeIndividual().phenotype.family);
    assert(seen.size > 3, `family gene barely varies (${[...seen].join(',')})`);
    const small = Math.min(...seen), large = Math.max(...seen);
    assert(360 / small > 360 / large, 'family must set the angular unit');
});
check('validate() rejects empty and effectively-collinear figures', () => {
    const ind = new classes.SITCodeIndividual();
    Object.defineProperty(ind, 'phenotype', { value: { family: 4, root: { k: 'num', a: 0 } } });
    assert(!ind.validate(), 'a bare straight run should be rejected');
});

// --- The auditory half: SITLanguage.interpretMusic + SITMusicIndividual ---
// The claim these assert is the paper's own: one algebra, two readings. Nothing
// in evaluate() changes for music, so what has to be true is that each
// construct MEANS the musical thing its header says it does — a `n·(0)` run is
// one held note, R is retrograde, ± is inversion, a parallel structure is a
// second voice, and so on. If one of these fails, the mapping has drifted from
// the language, which is the whole claim of SITMusicIndividual.
console.log('\nLeeuwenberg coding language, read as music:');
{
    const num = (a) => ({ k: 'num', a });
    const seq = (...items) => ({ k: 'seq', items });
    const chunk = (child) => ({ k: 'chunk', child });
    const iter = (m, child) => ({ k: 'iter', ns: [m], child });
    const run = (n) => iter(n, num(0));
    const leaf = (a, len) => seq(num(a), run(len));
    const music = (node, unit = 30) => SITLanguage.interpretMusic(SITLanguage.evaluate(node, unit));
    // The pitch line, as (degree, start, dur) triples — what a listener follows.
    const line = (node) => music(node).notes
        .slice().sort((a, b) => a.start - b.start || a.degree - b.degree)
        .map(n => `${n.degree}@${n.start}+${n.dur}`).join(' ');

    check('a, n·(0) is ONE note held n+1 grains (length is not a primitive)', () => {
        // The interval itself occupies a grain — `a` is the angle AT a grain, and
        // the run of 0s continues in the same direction, i.e. at the same pitch.
        const notes = music(leaf(2, 4)).notes;
        assert(notes.length === 1, `expected one note, got ${notes.length}`);
        assert(notes[0].dur === 5, `expected a 5-grain note, got ${notes[0].dur}`);
        assert(notes[0].degree === 2, `expected degree 2, got ${notes[0].degree}`);
    });
    check('the vanishing sign is a rest: time passes, nothing sounds', () => {
        const piece = music(seq(leaf(1, 2), { k: 'hide', child: run(2) }, leaf(1, 2)));
        assert(piece.notes.length === 2, `expected two notes around the rest, got ${piece.notes.length}`);
        assert(piece.notes[0].dur === 3, `the first note should stop at the rest, got ${piece.notes[0].dur}`);
        assert(piece.notes[1].start === 5, `the second note should start after the rest, got ${piece.notes[1].start}`);
        assert(piece.grains === 8, `the rest should still take time, got ${piece.grains} grains`);
    });
    check('R is the MIRROR: read backwards, the melody is its own inversion', () => {
        // Easy to get wrong, so pin it exactly. R reverses the stream of
        // INTERVALS (R{a,b,c} = a,b,c,c,b,a) — while a melody's true retrograde
        // has its intervals reversed AND negated. What R writes is therefore the
        // paper's symmetry: a contour mirrored about its midpoint, whose formal
        // signature is that playing it backwards gives its inversion.
        const degs = [0].concat(music({ k: 'rev', child: seq(num(2), num(1), num(-1)) })
            .notes.slice().sort((a, b) => a.start - b.start).map(n => n.degree));
        assert(degs.length === 7, `expected six notes from the tonic, got ${degs.length - 1}`);
        const steps = (line) => line.slice(1).map((d, i) => d - line[i]);
        const forward = steps(degs);
        assert(forward.join() === forward.slice().reverse().join(),
            `R must make the interval stream a palindrome: ${forward.join()}`);
        assert(steps(degs.slice().reverse()).join() === forward.map(d => -d).join(),
            `played backwards it should be the inversion: ${degs.join()}`);
    });
    check('± is INVERSION — the same phrase with every interval negated', () => {
        const notes = music({ k: 'pm', child: seq(leaf(1, 1), leaf(1, 1)) })
            .notes.slice().sort((a, b) => a.start - b.start).map(n => n.degree);
        assert(notes.join() === '1,2,1,0', `expected the rise then its fall, got ${notes.join()}`);
    });
    check('k·{X} + (0,c) is the classical SEQUENCE (a transposed repeat)', () => {
        // The paper's rule a + {b,c} = {a+b,c} lands the constant on the chunk's
        // head; pitch accumulates, so that transposes the whole copy.
        const phrase = seq(leaf(1, 1), leaf(1, 1), leaf(-2, 1));
        const code = { k: 'op', op: '+', a: iter(2, chunk(phrase)), b: seq(num(0), num(3)) };
        const degs = music(code).notes.slice().sort((a, b) => a.start - b.start).map(n => n.degree);
        const first = degs.slice(0, 3), second = degs.slice(3);
        assert(first.join() === '1,2,0', `first phrase wrong: ${first.join()}`);
        assert(second.every((d, i) => d - first[i] === 3),
            `the second copy should be a constant 3 degrees above the first, got ${second.join()}`);
    });
    check('a parallel continuation is a CHORD: one onset, stacked by one interval', () => {
        // The copies fan by the child's own leading interval, as many as close
        // the octave: a step of 2 in a 7-note family gives 4 copies — a stack of
        // thirds, i.e. a seventh chord.
        const piece = music({ k: 'parcont', child: leaf(2, 2) }, 360 / 7);
        const starts = new Set(piece.notes.map(n => n.start));
        assert(starts.size === 1 && starts.has(0), 'every voice of a chord must share the onset');
        const degrees = piece.notes.map(n => n.degree).sort((a, b) => a - b);
        assert(degrees.length === 4, `a step of 2 in 7 should close in 4 copies, got ${degrees.length}`);
        for (let i = 1; i < degrees.length; i++) {
            assert(degrees[i] - degrees[i - 1] === 2, `not a constant stack: ${degrees.join()}`);
        }
    });
    check('a parallel structure is POLYPHONY: a branch sounds with the trunk', () => {
        const trunk = seq(leaf(1, 2), leaf(1, 2));
        const branch = leaf(-3, 2);
        const piece = music({ k: 'par', rows: [trunk, branch], indep: [false, false], every: [false, false] });
        assert(piece.voices > 1, 'a branch must be its own voice');
        // The branch hangs off the note it is attached to, so the two overlap.
        const overlaps = piece.notes.some(a => piece.notes.some(b =>
            a !== b && a.voice !== b.voice && a.start < b.start + b.dur && b.start < a.start + a.dur));
        assert(overlaps, 'the branch should sound at the same time as the trunk');
    });
    check('‖ makes a branch answer from the tonic (tonal, not real)', () => {
        const trunk = seq(leaf(4, 1), leaf(0, 1));
        const branch = leaf(1, 1);
        const at = (indep) => SITLanguage.interpretMusic(SITLanguage.evaluate(
            { k: 'par', rows: [trunk, branch], indep: [false, indep], every: [false, false] }, 30))
            .notes.filter(n => n.depth > 0).map(n => n.degree).sort((a, b) => a - b);
        const real = at(false), tonal = at(true);
        assert(real[0] === 5, `a real answer transposes with the trunk, got ${real.join()}`);
        assert(tonal.every(d => d === 1), `a tonal answer starts from the tonic, got ${tonal.join()}`);
    });
    check('⟨v⟩ moves in TIME, not pitch (augmentation / diminution)', () => {
        const plain = music(seq(leaf(1, 1), leaf(1, 1)));
        const aug = music(seq({ k: 'out', child: num(1) }, leaf(1, 1), leaf(1, 1)));
        const pitchOf = (p) => p.notes.slice().sort((a, b) => a.start - b.start).map(n => n.degree);
        // ⟨1⟩ doubles the grain: the same notes, twice as long. (The ⟨ ⟩ item
        // sounds a grain of its own at the current pitch, so compare the tail.)
        assert(pitchOf(aug).slice(1).join() === pitchOf(plain).join(),
            'an outerproduct must not change the pitches');
        assert(aug.grains > plain.grains, 'augmentation must lengthen the piece');
        const dim = music(seq({ k: 'out', child: num(-1) }, leaf(1, 1), leaf(1, 1)));
        assert(dim.notes.some(n => n.dur < 1), 'diminution must shorten a grain below one');
    });
    check('| | measures pitch from the TONIC, not from the previous note', () => {
        const drift = music(seq(leaf(3, 1), leaf(3, 1), leaf(3, 1)));
        const fixed = music({ k: 'abs', child: seq(leaf(3, 1), leaf(3, 1), leaf(3, 1)) });
        assert(drift.notes.map(n => n.degree).join() === '3,6,9', 'relative intervals should accumulate');
        assert(fixed.notes.every(n => n.degree === 3 || n.degree === 0),
            'absolute values should be measured from the tonic every time');
    });
    check('⦃ ⦄ repeats until the melody closes on its starting pitch class', () => {
        // A rising third in a 12-note family: 4 of them make an octave, so the
        // continuation stops when the line comes back to where it began.
        const piece = music({ k: 'cont', child: leaf(3, 1) }, 30);
        const degrees = piece.notes.map(n => n.degree);
        assert(degrees.length === 4, `expected 4 repeats to close the octave, got ${degrees.length}`);
        assert(degrees[degrees.length - 1] % 12 === 0, `should land on the tonic, got ${degrees.join()}`);
    });
    check('a shared branch is counted once, not once per path (DAG guard)', () => {
        // A parallel structure attaches ONE evaluated branch at every node, so
        // the item stream is a DAG. Walking it as a tree costs the product of
        // the row lengths, which stalled the whole interpreter before a note was
        // sounded; the palette-scaling count must memoise by array identity.
        const row = () => iter(6, seq(num(1), num(0), num(-1)));
        const code = { k: 'par', rows: [row(), row(), row()], indep: [false, false, false], every: [false, true, true] };
        const items = SITLanguage.evaluate(code, 30);
        const t0 = Date.now();
        const piece = SITLanguage.interpretMusic(items);
        const ms = Date.now() - t0;
        assert(piece.notes.length > 0, 'nested parallel rows should still sound');
        assert(ms < 2000, `interpreting nested parallel rows took ${ms}ms — the DAG is being walked as a tree`);
    });
    check('an indicator over nested parallels copies the DAG, not the tree (DAG guard)', () => {
        // | |, ⟨ ⟩ and ‾ ‾ deep-copy their stream to set a flag; _setFlag must
        // memoise by array identity, as _countValues does. This code came out of
        // the music generator (found by scripts/filter-stats.js): | | over an
        // iterated parallel structure. Copied as a tree it exhausted a 4 GB heap.
        const code = JSON.parse('{"k":"seq","items":[{"k":"seq","items":[{"k":"seq","items":[{"k":"num","a":0},{"k":"iter","ns":[3],"child":{"k":"num","a":0}}]},{"k":"seq","items":[{"k":"num","a":1},{"k":"iter","ns":[4],"child":{"k":"num","a":0}}]},{"k":"abs","child":{"k":"iter","ns":[6],"cross":false,"child":{"k":"par","rows":[{"k":"iter","ns":[5],"cross":false,"child":{"k":"seq","items":[{"k":"num","a":4},{"k":"iter","ns":[2],"child":{"k":"num","a":0}}]}},{"k":"op","op":"+","cross":false,"a":{"k":"chunk","child":{"k":"comb","a":{"k":"out","child":{"k":"iter","ns":[2,4],"cross":true,"child":{"k":"seq","items":[{"k":"num","a":0},{"k":"iter","ns":[2],"child":{"k":"num","a":0}}]}}},"b":{"k":"seq","items":[{"k":"num","a":5},{"k":"iter","ns":[4],"child":{"k":"num","a":0}}]}}},"b":{"k":"cont","child":{"k":"op","op":"x","cross":false,"a":{"k":"seq","items":[{"k":"num","a":-3},{"k":"iter","ns":[1],"child":{"k":"num","a":0}}]},"b":{"k":"rev","child":{"k":"rev","child":{"k":"seq","items":[{"k":"num","a":-1},{"k":"iter","ns":[4],"child":{"k":"num","a":0}}]}}}}}},{"k":"osi","ns":[4],"side":"r","a":{"k":"comb","a":{"k":"brk","child":{"k":"int","child":{"k":"brk","child":{"k":"seq","items":[{"k":"num","a":1},{"k":"iter","ns":[4],"child":{"k":"num","a":0}}]}}}},"b":{"k":"seq","items":[{"k":"num","a":-2},{"k":"iter","ns":[4],"child":{"k":"num","a":0}}]}},"b":{"k":"seq","items":[{"k":"num","a":-2},{"k":"iter","ns":[4],"child":{"k":"num","a":0}}]}}],"indep":[false,false,false],"every":[false,false,false]}}},{"k":"seq","items":[{"k":"num","a":1},{"k":"iter","ns":[3],"child":{"k":"num","a":0}}]},{"k":"seq","items":[{"k":"num","a":-2},{"k":"iter","ns":[5],"child":{"k":"num","a":0}}]},{"k":"out","child":{"k":"rev","child":{"k":"seq","items":[{"k":"num","a":1},{"k":"iter","ns":[2],"child":{"k":"num","a":0}}]}}}]},{"k":"iter","ns":[7,2],"cross":false,"child":{"k":"seq","items":[{"k":"num","a":-3},{"k":"hide","child":{"k":"iter","ns":[4],"child":{"k":"num","a":0}}}]}}]}');
        const t0 = Date.now();
        const items = SITLanguage.evaluate(code, 360 / 5);
        const ms = Date.now() - t0;
        assert(items.length > 0, 'the code should still produce items');
        assert(ms < 2000, `evaluating took ${ms}ms — _setFlag is copying the DAG as a tree`);
    });
}

console.log('\nLeeuwenberg code music individual:');
{
    const valid = (attempts = 200) => {
        for (let i = 0; i < attempts; i++) {
            const ind = new classes.SITMusicIndividual();
            if (ind.validate()) return ind;
        }
        throw new Error('no valid SITMusicIndividual');
    };
    check('a validated individual is a playable piece', () => {
        const ind = valid();
        const notes = ind.getPhenotype();
        assert(notes.length >= 6, `expected a piece, got ${notes.length} notes`);
        for (const n of notes) {
            assert(n.pitch >= 36 && n.pitch <= 96, `pitch ${n.pitch} outside the playable range`);
            assert(n.velocity >= 1 && n.velocity <= 127, `velocity ${n.velocity} out of range`);
            assert(n.dur > 0, 'a note must have duration');
        }
        assert(ind.polyphony() <= 8, 'validate() must reject clusters');
    });
    check('the scale gene really is a scale (an octave is `family` degrees)', () => {
        const ind = valid();
        const N = ind.scale().length;
        assert(N === ind.phenotype.family, 'the scale table must match the family');
        assert(ind.midiFor(N) - ind.midiFor(0) === 12 || ind.midiFor(0) - ind.midiFor(-N) === 12,
            'stepping `family` degrees must move exactly one octave');
    });
    check('toMIDISequence lands on integer ticks, triplets included', () => {
        const ind = valid();
        const seq = ind.toMIDISequence();
        assert(seq.ppq % 12 === 0, 'the PPQ must divide by 12 for the ⟨ ⟩ triplet grains');
        assert(seq.loopTicks > 0, 'no loop length');
        for (const n of seq.notes) {
            assert(Number.isInteger(n.start) && Number.isInteger(n.duration), 'non-integer ticks');
            assert(n.channel >= 0 && n.channel <= 3, `voice channel ${n.channel} out of range`);
        }
    });
    check('it renders a loop buffer and a piano-roll tile', () => {
        const ind = valid();
        const buffer = ind.renderToAudioBuffer();
        assert(buffer.length > 0, 'empty audio buffer');
        const data = buffer.getChannelData(0);
        let peak = 0;
        for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
        assert(peak > 0, 'the loop is silent');
        assert(peak <= 1, 'the loop clips');
        ind.visualize(makeCanvas(128, 128));   // must not throw
        assert(ind.describeExtra().includes('Structural information load'), 'no genome panel');
    });
    check('an edited genome still evolves (mutate / clone / crossover)', () => {
        const a = valid(), b = valid();
        const child = a.clone();
        child.mutate(0.2);
        assert(child.genome !== a.genome || child.getPhenotype().length >= 0, 'mutation broke the genome');
        const [c1] = a.crossover(b);
        assert(c1 && c1.getPhenotype, 'crossover produced nothing');
    });
}

// --- The play cursor ---
// One shared contract: the individual says WHERE playback has got to
// (playheadFraction), the tile draws it (Canvas2DModality.drawPlayhead), and the
// framework decides when to repaint (startPlayheadAnimation). What has to hold
// is that the cursor cannot drift from what you hear — it is read off the very
// clock playback was scheduled against — and that a piece and a loop enter
// differently.
console.log('\nPlay cursor:');
{
    const validOf = (name, attempts = 200) => {
        for (let i = 0; i < attempts; i++) {
            const ind = new classes[name]();
            if (ind.validate()) return ind;
        }
        throw new Error(`no valid ${name}`);
    };
    const SEQUENCERS = ['DrumMachineIndividual', 'MelodyIndividual', 'SITMusicIndividual'];

    check('a loop lasts exactly as long as the buffer you hear', () => {
        // The cursor sweeps loopSeconds(), the ear hears renderToAudioBuffer().
        // If those two ever disagree the cursor drifts, so pin them together.
        for (const name of SEQUENCERS) {
            const ind = validOf(name);
            const played = ind.renderToAudioBuffer().duration;
            assert(Math.abs(ind.loopSeconds() - played) < 0.02,
                `${name}: cursor spans ${ind.loopSeconds()}s but the loop is ${played}s`);
        }
    });

    check('there is no cursor unless the individual is sounding', () => {
        for (const name of SEQUENCERS) {
            const ind = validOf(name);
            assert(ind.playheadFraction() === null, `${name} reports a position while silent`);
            ind.isPlaying = true;
            const at = ind.playheadFraction();
            assert(typeof at === 'number' && at >= 0 && at < 1,
                `${name}: expected a fraction of the loop, got ${at}`);
            ind.isPlaying = false;
            assert(ind.playheadFraction() === null, `${name} keeps its cursor after stopping`);
        }
        // A type with no loop never animates: that null is what stops the loop.
        assert(new classes.GridIndividual().playheadFraction() === null, 'a still tile has no cursor');
    });

    check('a piece starts from the start; a loop enters at the shared phase', () => {
        const env = load();
        const audio = env.sandbox.window.framework.sharedAudio;
        const offsets = {};
        audio.playBuffer = (buffer, opts) => { offsets[name] = opts.offset; };
        // Put the shared clock somewhere other than the downbeat, so entering at
        // the phase is visibly different from entering at zero.
        env.sandbox.window.Transport.epoch = -1.13;
        let name;
        for (name of ['MelodyIndividual', 'SITMusicIndividual']) {
            let ind = new env.classes[name]();
            for (let i = 0; i < 200 && !ind.validate(); i++) ind = new env.classes[name]();
            ind.playMIDI();
        }
        assert(offsets.MelodyIndividual > 0,
            `a bar loop should enter mid-bar, got offset ${offsets.MelodyIndividual}`);
        assert(offsets.SITMusicIndividual === 0,
            `a piece should start at 0, got offset ${offsets.SITMusicIndividual}`);
    });

    check('drawPlayhead puts the cursor where the fraction says', () => {
        // The stub context records what was filled, so the geometry is checkable
        // even though nothing is rasterised.
        const rects = [];
        const ctx = Object.assign(makeCanvas().getContext(), {
            fillRect: (x, y, w, h) => rects.push({ x, y, w, h }),
            createLinearGradient: () => ({ addColorStop: () => {} }),
            save: () => {}, restore: () => {},
        });
        env0.Canvas2DModality.drawPlayhead(ctx, 40, 5, 100, 1);
        assert(rects.length === 2, `expected a trail and a line, got ${rects.length} fills`);
        const line = rects[1];
        assert(Math.abs(line.x + line.w / 2 - 40) < 0.01, `the cursor should sit at x=40, got ${line.x}`);
        assert(line.y === 5 && line.h === 100, 'the cursor should span the band it was given');
        assert(rects[0].x < line.x, 'the trail should point backwards in time');
    });
}

// --- The reverse map: music → code → genome (SITAnalysis.js) ---
// SIT is natively an ANALYSIS theory — the shortest code IS the claim about what
// a listener hears — so this direction is the one the theory was built for. Two
// things have to hold: the code must replay to EXACTLY the melody it was found
// from (an inexact analysis is a bug, not an approximation), and it must survive
// the trip back into a PTO genome, or an imported tune could be read but never
// evolved.
console.log('\nLeeuwenberg analysis (music → code → genome):');
{
    check('MidiExport parses back what it writes', () => {
        const seq = { bpm: 108, ppq: 96, notes: [
            { pitch: 60, velocity: 100, start: 0, duration: 96, channel: 0 },
            { pitch: 64, velocity: 90, start: 96, duration: 48, channel: 0 },
            { pitch: 67, velocity: 80, start: 144, duration: 192, channel: 1 },
        ] };
        const midiExport = sandbox.window.MidiExport;
        const back = midiExport ? midiExport.parseSMF(midiExport.buildSMF(seq, null)) : null;
        assert(back, 'MidiExport is not loaded in the harness');
        assert(back.ppq === 96 && Math.abs(back.bpm - 108) < 0.5, 'header lost in the round trip');
        assert(back.notes.length === 3, `expected 3 notes, got ${back.notes.length}`);
        for (let i = 0; i < 3; i++) {
            assert(back.notes[i].pitch === seq.notes[i].pitch
                && back.notes[i].start === seq.notes[i].start
                && back.notes[i].dur === seq.notes[i].duration, `note ${i} differs after the round trip`);
        }
    });

    for (const title of Object.keys(SITAnalysis.melodies)) {
        check(`"${title}" codes exactly, compresses, and seeds a genome`, () => {
            const result = SITAnalysis.analyseMelody(title);
            assert(result, 'no analysis');
            // 1. EXACT: the code replays to the very stream it was found from.
            assert(result.exact, 'the code does not replay to the melody it was analysed from');
            // 2. COMPRESSION: a code longer than writing the tune out is no code at all.
            assert(result.load <= result.literalLoad,
                `I=${result.load} exceeds the literal ${result.literalLoad}`);
            // 3. SEEDABLE: the analysis becomes a real PTO genome...
            const seed = classes.SITMusicIndividual.fromCode(result.code);
            assert(seed, 'the analysed code could not be turned into a genome');
            // 4. ...and that genome decodes to the melody we started from, note
            // for note. This is the end-to-end claim: notes → code → trace →
            // notes, with nothing lost on the way round.
            const want = SITAnalysis.monophonic(SITAnalysis.parseMelody(SITAnalysis.melodies[title].notes));
            const got = seed.getPhenotype().slice().sort((a, b) => a.start - b.start);
            assert(got.length === want.length, `${want.length} notes in, ${got.length} out`);
            for (let i = 0; i < want.length; i++) {
                assert(got[i].start === want[i].start,
                    `note ${i}: onset ${got[i].start} ≠ ${want[i].start}`);
                // A repeated note is articulated by clipping a grain off the one
                // before it (see SITAnalysis.atoms), so a duration may be one
                // grain short — never anything else.
                const short = want[i].dur - got[i].dur;
                assert(short === 0 || short === 1,
                    `note ${i}: duration ${got[i].dur} ≠ ${want[i].dur}`);
                // Pitch is checked RELATIVELY: a code is a structure of
                // intervals, and the register comes from the tonic gene, which
                // fromCode folds into the range a genome can hold. So the melody
                // may come back an octave up — but never a note out of shape.
                assert(got[i].pitch - got[0].pitch === want[i].pitch - want[0].pitch,
                    `note ${i}: interval ${got[i].pitch - got[0].pitch} ≠ ${want[i].pitch - want[0].pitch}`);
            }
            assert((got[0].pitch - want[0].pitch) % 12 === 0,
                'the seeded melody must be in the same key, up to octaves');
            // 5. HERITABLE: a seeded genome is an ordinary one, so it evolves.
            const child = seed.clone();
            child.mutate(0.15);
            assert(child.getPhenotype().length >= 0, 'a seeded genome must survive mutation');
        });
    }

    check('the regularities are actually FOUND, not just re-written', () => {
        // A pure repeat, a pure retrograde and a pure sequence each have to
        // collapse to their operator — if the DP misses them it still produces
        // an exact code, just a literal one, and the compression is the tell.
        const atoms = (vs) => vs.map(v => ({ v, hide: false }));
        const notation = (vs) => SITLanguage.notation(SITAnalysis.encode(atoms(vs)).node);
        const repeat = SITAnalysis.encode(atoms([1, 2, 3, 1, 2, 3, 1, 2, 3]));
        assert(repeat.cost === 4, `a threefold repeat should cost 1+3, got ${repeat.cost}`);
        assert(notation([1, 2, 3, 1, 2, 3, 1, 2, 3]).includes('·'), 'iteration not found');
        const retro = SITAnalysis.encode(atoms([1, 2, 3, 3, 2, 1]));
        assert(retro.cost === 4, `a retrograde should cost 1+3, got ${retro.cost}`);
        assert(notation([1, 2, 3, 3, 2, 1]).startsWith('R'), 'reversal not found');
        const inv = SITAnalysis.encode(atoms([1, 2, 3, -1, -2, -3]));
        assert(inv.cost === 4, `an inversion should cost 1+3, got ${inv.cost}`);
        assert(notation([1, 2, 3, -1, -2, -3]).startsWith('±'), 'left-right variation not found');
        // A motif of net-zero shape, transposed up two steps twice. The idiom
        // costs 1 (the operation) + 1 (the iteration) + one unit per non-zero
        // offset + I(motif) = 2 + 2 + 3 = 7, against 9 written out.
        const seqv = [1, 1, -2, 3, 1, -2, 3, 1, -2];
        const found = SITAnalysis.encode(atoms(seqv));
        assert(found.cost === 7, `a sequence should cost 7, got I=${found.cost}`);
        assert(notation(seqv).includes('+'), 'the transposed repeat was not found');
    });

    check('an analysis of a held-note melody keeps its rhythm', () => {
        // Held notes are `n·(0)` runs and repeated notes need articulating, so a
        // tune of repeated crotchets must come back as separate notes, not one
        // long tone (the one place the grain reading needs care).
        const notes = SITAnalysis.parseMelody('C4:4 C4:4 C4:4 C4:4');
        const result = SITAnalysis.analyse(notes);
        assert(result.exact, 'inexact');
        const seed = classes.SITMusicIndividual.fromCode(result.code);
        assert(seed, 'not seedable');
        assert(seed.getPhenotype().length === 4,
            `four repeated notes must stay four notes, got ${seed.getPhenotype().length}`);
    });

    check('chooseKey picks the smallest scale that holds the tune', () => {
        const penta = SITAnalysis.chooseKey([60, 62, 64, 67, 69, 72]);
        assert(penta.family === 5, `expected pentatonic, got ${penta.family}`);
        const dia = SITAnalysis.chooseKey([60, 62, 64, 65, 67, 69, 71]);
        assert(dia.family === 7, `expected diatonic, got ${dia.family}`);
        const chrom = SITAnalysis.chooseKey([60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71]);
        assert(chrom.family === 12, `expected chromatic, got ${chrom.family}`);
    });

    check('a code the generator cannot write is refused, not fudged', () => {
        // The seeding contract: fromCode returns an individual whose genome
        // really does express the code, or null. Never a near miss.
        const tooWide = { family: 7, tonic: 60, bpm: 100, swing: 0,
            root: { k: 'seq', items: [{ k: 'num', a: 99 }, { k: 'num', a: 1 }] } };
        assert(classes.SITMusicIndividual.fromCode(tooWide) === null,
            'an interval outside the generator\'s pool must refuse to seed');
        assert(classes.SITMusicIndividual.fromCode(null) === null, 'a missing code must refuse to seed');
    });
}

// --- Reflective sketch ---
// Construction is a pure function of the generator's choices (rsConstruct), so
// these drive it with hand-written specs and check each reference rule.
console.log('\nReflective sketch (references resolve against the drawing so far):');
{
    const rsConstruct = sandbox.rsConstruct;
    // A stroke spec with neutral defaults: polar end straight ahead, chord handles.
    const st = (from, extra = {}) => ({
        from, to: null, turn: 0, len: 1, h0: 'chord', a0: 0, k0: 0.3,
        h1: 'chord', a1: 0, k1: 0.3, side: 1, w: 1, ...extra,
    });
    const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9;

    check('an unresolvable reference falls back (first stroke → origin, later → continue)', () => {
        const d = rsConstruct({ strokes: [st({ kind: 'crossRanked', r: 0 }), st({ kind: 'freeEnd', r: 2 })] });
        assert(d.strokes[0].fromFell && near(d.strokes[0].c[0], [0, 0]), 'first stroke must fall back to the origin');
        // stroke 0 has two free ends, so free end #3 does not exist → continue.
        assert(d.strokes[1].fromFell && near(d.strokes[1].c[0], d.strokes[0].c[3]),
            'a missing free end must fall back to the last end');
    });

    check("'continue' starts at the last end and leaves along its tangent (a smooth join)", () => {
        const d = rsConstruct({ strokes: [
            st({ kind: 'point', x: 0, y: 0, h: 0 }, { turn: 60, a0: 40, a1: -30 }),
            st({ kind: 'continue' }, { turn: 90 }),
        ] });
        const [a, b] = d.strokes;
        assert(near(b.c[0], a.c[3]), 'must start where the last stroke ended');
        const t1 = [a.c[3][0] - a.c[2][0], a.c[3][1] - a.c[2][1]];
        const t2 = [b.c[1][0] - b.c[0][0], b.c[1][1] - b.c[0][1]];
        const cross = t1[0] * t2[1] - t1[1] * t2[0], dot = t1[0] * t2[0] + t1[1] * t2[1];
        assert(Math.abs(cross) < 1e-9 && dot > 0, 'start handle must continue the previous end tangent (G1)');
    });

    check('attaching to a stroke credits it, and anchorUsed follows the credit', () => {
        const d = rsConstruct({ strokes: [
            st({ kind: 'point', x: 0, y: 0, h: 0 }, { len: 2 }),           // 0: longest
            st({ kind: 'point', x: 0, y: 1, h: 0 }, { len: 0.5 }),         // 1
            st({ kind: 'recent', k: 0, end: 'end' }),                      // credits 1
            st({ kind: 'recent', k: 1, end: 'start' }),                    // credits 1
            st({ kind: 'anchorUsed', t: 0.5 }),                            // on 1, not 0
            st({ kind: 'anchorLongest', t: 0.5 }),                         // on 0
        ] });
        assert(d.strokes[1].uses === 3, `stroke 1 should have 3 attachments, got ${d.strokes[1].uses}`);
        assert(near(d.strokes[4].c[0], [0.25, 1]), `anchorUsed @½ should be the middle of stroke 1, got ${d.strokes[4].c[0]}`);
        assert(Math.abs(d.strokes[5].c[0][0] - 1) < 1e-9 && Math.abs(d.strokes[5].c[0][1]) < 1e-9,
            `anchorLongest @½ should be the middle of stroke 0, got ${d.strokes[5].c[0]}`);
    });

    check('crossings are registered and ranked (a perpendicular crossing outranks a shallow one)', () => {
        const d = rsConstruct({ strokes: [
            st({ kind: 'point', x: 0, y: 0, h: 0 }, { len: 2 }),
            st({ kind: 'point', x: 0.5, y: -0.5, h: 90 }),                  // perpendicular at (0.5, 0)
            st({ kind: 'point', x: 1.0, y: -0.2, h: 20 }, { len: 1.2 }),    // shallow, crosses later
            st({ kind: 'crossRanked', r: 0 }),
            st({ kind: 'crossLast' }),
        ] });
        assert(d.crosses.length >= 2, `expected at least two crossings, got ${d.crosses.length}`);
        const p = d.strokes[3].c[0];
        assert(Math.abs(p[0] - 0.5) < 1e-6 && Math.abs(p[1]) < 1e-6, `crossRanked #1 should be the perpendicular one, got ${p}`);
        assert(!near(d.strokes[4].c[0], p), 'crossLast should be the newer (shallow) crossing');
    });

    check('free ends exclude endpoints that touch another stroke', () => {
        const d = rsConstruct({ strokes: [
            st({ kind: 'point', x: 0, y: 0, h: 0 }, { len: 2 }),
            st({ kind: 'anchorLongest', t: 0.5 }, { turn: -90 }),           // T-junction off stroke 0
        ] });
        const ends = sandbox.rsFreeEnds(d.strokes);
        assert(ends.length === 3, `the junction end is attached, so 3 free ends remain, got ${ends.length}`);
    });

    check('an end that lands on the start makes a loop (closed, non-degenerate, smooth after continue)', () => {
        const d = rsConstruct({ strokes: [
            st({ kind: 'point', x: 0, y: 0, h: 0 }, { turn: 30, a1: 20 }),
            st({ kind: 'continue' }, { to: { kind: 'recent', k: 0, end: 'end' }, a0: 40, a1: 60 }),
        ] });
        const [a, b] = d.strokes;
        assert(b.loop && !b.toFell, 'the coincident end should make a loop, not fall back');
        assert(near(b.c[0], b.c[3]) && near(b.c[0], a.c[3]), 'a loop must start and end at the same point');
        assert(b.len > 0.3, `a loop must have real extent, got length ${b.len}`);
        const t1 = [a.c[3][0] - a.c[2][0], a.c[3][1] - a.c[2][1]];
        const t2 = [b.c[1][0] - b.c[0][0], b.c[1][1] - b.c[0][1]];
        assert(Math.abs(t1[0] * t2[1] - t1[1] * t2[0]) < 1e-9 && t1[0] * t2[0] + t1[1] * t2[1] > 0,
            'a loop after continue must leave along the previous tangent');
        const ends = sandbox.rsFreeEnds(d.strokes);
        assert(ends.length === 1, `only stroke 0's start should be free (a loop has no free ends), got ${ends.length}`);
    });

    check('the same genome constructs the same drawing, and paint() lays down ink', () => {
        const T = classes.ReflectiveSketchIndividual;
        let ind; do { ind = new T(); } while (!ind.validate());
        const twin = new T(ind.genome);
        assert(JSON.stringify(twin.drawing().strokes.map(s => s.c)) === JSON.stringify(ind.drawing().strokes.map(s => s.c)),
            'construction must be deterministic in the genome');
        const img = { data: new Uint8ClampedArray(128 * 128 * 4), width: 128, height: 128 };
        T.paint(img, ind.drawing(), ind.phenotype);
        let dark = 0;
        for (let i = 0; i < img.data.length; i += 4) if (img.data[i] < 128) dark++;
        assert(dark > 20, `expected inked pixels, got ${dark}`);
        assert(ind.describe().includes('Construction:'), 'describe() should list the construction');
    });
}

// --- Self-description ---
// Each individual owns its display: toString() (concise summary) and describe()
// (rich HTML panel) live on the individual, not the framework.
console.log('\nSelf-description (toString / describe):');
for (const name of INDIVIDUAL_CLASSES) {
    check(name, () => {
        const ind = new classes[name]();
        const str = ind.toString();
        assert(typeof str === 'string' && str.includes(name), 'toString() should mention the type');

        const html = ind.describe();
        assert(typeof html === 'string' && html.length > 0, 'describe() must return a non-empty string');
        assert(html.includes(name), 'describe() should include the type');
        assert(html.includes('Fitness'), 'describe() should include a Fitness label');
    });
}
check('SuperFormula describe() includes its formula', () => {
    assert(new classes.SuperShapeIndividual().describe().includes('Formula'), 'missing formula block');
    assert(new classes.SuperShape3DIndividual().describe().includes('r₁(θ)'), 'missing 3D formula block');
});
check('tree / PTO-trace genomes pick the right section', () => {
    assert(new classes.PatternIndividual().describe().includes('Expression Tree'), 'GP should show its tree');
    assert(new classes.GridIndividual().describe().includes('PTO trace'), 'PTO genome shows its trace');
    assert(new classes.MouseMusicIndividual().describe().includes('PTO trace'), 'DAG (PTO) genome shows its trace');
});

// --- Parametric sprite animation (CatIndividual) ---
// The contract that makes a keyframe-free walk cycle work: the pose is a pure
// function of time, feet stay planted on the ground while in stance and travel
// at exactly the ground-scroll rate, the IK always reaches, and the phase
// offsets are the only thing separating one gait from another.
console.log('\nParametric sprite animation (Cat):');
{
    // The gait vocabulary, pinned here: adding a gait should make this fail and
    // prompt an update, rather than silently going untested.
    const GAITS = ['walk', 'trot', 'pace', 'bound'];

    // A cat with the noise and per-segment variation switched off, so the tests
    // below assert the oscillator structure rather than the decoration.
    const plainCat = (over = {}) => {
        const ind = new classes.CatIndividual();
        const p = Object.assign({}, ind.phenotype, { wobble: 0, phase: 0 }, over);
        p.tailStiff = p.tailStiff.map(() => 1);
        Object.defineProperty(ind, 'phenotype', { value: p, configurable: true });
        return ind;
    };

    check('pose is a pure function of time (same t → same pose)', () => {
        const ind = new classes.CatIndividual();
        for (const t of [0, 0.31, 1.7, 9.25]) {
            assert(JSON.stringify(ind.poseAt(t)) === JSON.stringify(ind.poseAt(t)),
                `pose at t=${t} is not reproducible`);
        }
        // …and a clone poses identically: phase is a gene, not wall-clock state.
        const clone = ind.clone();
        assert(JSON.stringify(clone.poseAt(2.4)) === JSON.stringify(ind.poseAt(2.4)),
            'a clone must pose identically at the same time');
    });

    check('planted feet sit exactly on the ground line (no sinking)', () => {
        for (let i = 0; i < 40; i++) {
            const ind = new classes.CatIndividual();
            const P = ind.getPhenotype();
            for (let k = 0; k < 24; k++) {
                const pose = ind.poseAt(k / 24 / P.stride);
                for (const leg of pose.legs) {
                    if (leg.planted) {
                        assert(leg.foot[1] === pose.groundY,
                            `planted foot at y=${leg.foot[1]}, ground at ${pose.groundY}`);
                    } else {
                        assert(leg.foot[1] <= pose.groundY, 'a swinging foot must not go below ground');
                    }
                }
            }
        }
    });

    check('a stance foot travels exactly one stride length (no skating)', () => {
        // The foot path and the ground scroll are driven by the same numbers, so
        // a planted foot must move back by exactly `step` over its stance phase.
        const ind = plainCat();
        const P = ind.getPhenotype();
        const at = (u) => ind.poseAt(u / P.stride).legs[0].foot[0];
        const travel = at(0) - at(P.duty - 1e-9);
        assert(Math.abs(travel - P.step) < 1e-6,
            `stance travel ${travel} should equal the step length ${P.step}`);
    });

    check('IK reaches for every genome the generator can produce', () => {
        // Bone lengths are *derived* from stance height, stride and bob, so reach
        // is structural — this asserts the derivation covers the whole cycle,
        // including the top of the bounce where the hip is highest.
        for (let i = 0; i < 60; i++) {
            const ind = new classes.CatIndividual();
            const P = ind.getPhenotype();
            for (let k = 0; k < 16; k++) {
                for (const leg of ind.poseAt(k / 16 / P.stride).legs) {
                    assert(leg.reached, `${P.gait} cat could not reach its foot target`);
                    assert(isFinite(leg.knee[0]) && isFinite(leg.knee[1]), 'IK produced a non-finite knee');
                }
            }
        }
    });

    check('gait is nothing but four phase offsets', () => {
        const phasesOf = (gait) => plainCat({ gait }).getPhenotype().phases;
        const walk = phasesOf('walk'), trot = phasesOf('trot');
        const bound = phasesOf('bound'), pace = phasesOf('pace');
        assert(new Set(walk).size === 4, 'a walk lands each foot separately');
        assert(trot[0] === trot[3] && trot[1] === trot[2], 'a trot moves diagonal pairs together');
        assert(pace[0] === pace[2] && pace[1] === pace[3], 'a pace moves lateral pairs together');
        assert(bound[0] === bound[1] && bound[2] === bound[3], 'a bound moves front and hind pairs together');
        // Two cats identical but for the gait gene must actually move differently.
        const a = plainCat({ gait: 'walk' }), b = plainCat({ gait: 'bound' });
        b.genome = a.genome;   // same trace; only the forced phenotype differs
        assert(JSON.stringify(a.poseAt(0.4).legs) !== JSON.stringify(b.poseAt(0.4).legs),
            'changing the gait must change the leg positions');
    });

    check('the tail is a delay chain: segment i lags segment 0 by i × tailLag', () => {
        // Technique 6 — follow-through with no physics. With noise and
        // per-segment stiffness neutralised, the angular increment applied to
        // segment i at time t must be the increment the *first* segment made
        // i·lag earlier: the wave travels outward, so the tip is showing older
        // motion than the base. That delay is the whole effect.
        const ind = plainCat({ tailLag: 0.05, tailSway: 1.2, tailFreq: 0.8, tailSegs: 6 });
        const incs = (t) => {
            const tail = ind.poseAt(t).tail;
            const angs = [];
            for (let i = 1; i < tail.length; i++) {
                angs.push(Math.atan2(tail[i][1] - tail[i - 1][1], tail[i][0] - tail[i - 1][0]));
            }
            const d = [];
            for (let i = 1; i < angs.length; i++) {
                let x = angs[i] - angs[i - 1];
                while (x > Math.PI) x -= 2 * Math.PI;
                while (x < -Math.PI) x += 2 * Math.PI;
                d.push(x);
            }
            return d;
        };
        const P = ind.getPhenotype();
        const t0 = 1.0;
        const here = incs(t0);
        for (let i = 1; i < here.length; i++) {
            const earlier = incs(t0 - i * P.tailLag);
            assert(Math.abs(here[i] - earlier[0]) < 1e-9,
                `segment ${i + 1} should be repeating segment 1's motion from ${i}×lag ago`);
        }
    });

    check('validate() rejects a cat whose legs cannot reach the ground', () => {
        const ind = plainCat({ legSlack: 0.55 });   // bones far shorter than the reach
        assert(ind.validate() === false, 'short-legged cat should be rejected');
        assert(plainCat().validate() === true, 'a generated cat should be valid');
        assert(plainCat({ stride: 0 }).validate() === false, 'a motionless cat is not a walk cycle');
    });

    check('the body never floats off its legs', () => {
        // The hip sockets must stay inside the barrel outline whatever the bob
        // and arch genes do — an ellipse is shallower at the hip's x than at its
        // centre, which is what made a naive fixed offset unsafe.
        for (let i = 0; i < 60; i++) {
            const ind = new classes.CatIndividual();
            const P = ind.getPhenotype();
            for (let k = 0; k < 12; k++) {
                const pose = ind.poseAt(k / 12 / P.stride);
                const half = P.bodyLen / 2;
                for (const leg of pose.legs) {
                    const u = Math.min(1, Math.abs(leg.hip[0]) / half);
                    const halfDepth = (P.bodyDepth / 2) * Math.sqrt(Math.max(0, 1 - u * u));
                    assert(leg.hip[1] <= pose.body.y + halfDepth + 1e-9,
                        `${P.gait} cat: hip at ${leg.hip[1]} hangs below the barrel`);
                }
            }
        }
    });

    check('a bound is a run: it actually leaves the ground', () => {
        // What separates a run from a fast walk is a duty cycle below 50%: the
        // front and hind stance windows stop overlapping and leave a gap with no
        // foot down. The airborne fraction must match 1 - 2·duty, and the body
        // must rise during it — and be back on its stance height the instant a
        // foot lands, or the gait jolts at every touchdown.
        let checked = 0;
        for (let i = 0; i < 400 && checked < 12; i++) {
            const ind = new classes.CatIndividual();
            if (ind.phenotype.gait !== 'bound') continue;
            checked++;
            const P = ind.getPhenotype();
            assert(P.duty < 0.5, 'a bound must have a sub-50% duty cycle');
            assert(P.hop > 0, 'a bound must have a flight arc');

            // Highest point reached while airborne vs. while any foot is down.
            // (y grows downwards, so "highest" is the minimum.) Comparing the two
            // peaks isolates the flight arc without having to unpick the bob and
            // arch terms that are also folded into the body height.
            const N = 400;
            let airborne = 0, topFlying = Infinity, topGrounded = Infinity;
            for (let k = 0; k < N; k++) {
                const pose = ind.poseAt(k / N / P.stride);
                const flying = pose.legs.every(l => !l.planted);
                if (flying) { airborne++; topFlying = Math.min(topFlying, pose.body.y); }
                else topGrounded = Math.min(topGrounded, pose.body.y);
                for (const leg of pose.legs) assert(leg.reached, 'IK clamped mid-run');
            }
            const expected = 1 - 2 * P.duty;
            assert(Math.abs(airborne / N - expected) < 0.02,
                `airborne ${(airborne / N).toFixed(2)}, expected ${expected.toFixed(2)}`);
            assert(topGrounded - topFlying > P.hop * 0.7,
                'the cat should be markedly higher airborne than with a foot down');
        }
        assert(checked > 0, 'no bounding cats were generated');
    });

    check('a bound does not hide its off-side legs behind the near ones', () => {
        // In a bound the two legs of a pair share a phase exactly, so without a
        // lateral offset the far pair draws pixel-for-pixel behind the near pair
        // and the cat reads as two-legged.
        const ind = plainCat({ gait: 'bound' });
        const pose = ind.poseAt(0.3);
        for (const [a, b] of [[0, 1], [2, 3]]) {
            assert(Math.abs(pose.legs[a].hip[0] - pose.legs[b].hip[0]) > 1e-3,
                'near and far legs of a pair must not coincide');
        }
    });

    check('renders at tile and zoom size without throwing', () => {
        const ind = new classes.CatIndividual();
        for (const size of [128, 768]) ind.renderFrame(makeCanvas(size, size), 0.6);
    });

    // --- Active intervention: the edited gait must be genetic material -------
    check('gait cycles through every gait and wraps', () => {
        const ind = new classes.CatIndividual();
        const seen = [];
        for (let i = 0; i < 5; i++) seen.push(ind.cycleGait(1));
        assert(new Set(seen.slice(0, 4)).size === 4, `expected all four gaits, got ${seen}`);
        assert(seen[4] === seen[0], 'cycling must wrap');
        assert(ind.cycleGait(-1) === seen[3], 'cycling backwards must retrace');
    });

    check('an edited gait is heritable, not a cached override', () => {
        // The contract from DEVELOPERS.md: the edit goes through the
        // representation, so it survives clone() and the trace stays legal for
        // the operators. Anything less and the intervention is discarded at the
        // next evolve, which is the whole point of doing it this way.
        const ind = new classes.CatIndividual();
        ind.setGait('bound');
        assert(ind.phenotype.gait === 'bound', 'gait did not take');

        const clone = ind.clone();
        assert(clone.phenotype.gait === 'bound', 'edit lost on clone');

        // Still an ordinary gene: crossover and mutation keep working on it.
        const [c1] = ind.crossover(new classes.CatIndividual());
        assert(GAITS.includes(c1.phenotype.gait), 'child has a nonsense gait');
        ind.mutate(1.0);
        assert(GAITS.includes(ind.phenotype.gait), 'mutation broke the gait gene');
        assert(ind.validate(), 'an edited-then-mutated cat should still be valid');
    });

    check('an edited gait actually changes the legs', () => {
        const ind = new classes.CatIndividual();
        ind.setGait('walk');
        const before = JSON.stringify(ind.poseAt(0.4).legs.map(l => l.foot));
        ind.setGait('bound');
        assert(JSON.stringify(ind.poseAt(0.4).legs.map(l => l.foot)) !== before,
            'setting the gait must move the feet, not just relabel');
    });

    check('opts into direct manipulation and tears its session down', () => {
        const ind = new classes.CatIndividual();
        assert(ind.isEditable() === true, 'Cat should be directly editable');
        const listeners = [];
        const canvas = Object.assign(makeCanvas(768, 768), {
            style: {},
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 768, height: 768 }),
            addEventListener: (t) => listeners.push(t),
            removeEventListener: () => {},
        });
        const teardown = ind.beginEditSession(canvas, {});
        assert(listeners.includes('pointerdown') && listeners.includes('pointerup'),
            'the session must bind its own pointer handling');
        assert(typeof teardown === 'function', 'must return a teardown function');
        teardown();
    });

    check('exposes all three pipeline stages for editing', () => {
        const labels = new classes.CatIndividual().editableSections().map(s => s.label);
        assert(JSON.stringify(labels) === JSON.stringify(['Pose', 'Draw', 'Generator']),
            `unexpected editable sections: ${labels.join(', ')}`);
    });
}

// --- Shared animation transport ---
console.log('\nShared animation clock:');
{
    // A private sandbox: the clock is app-wide state, so mutating the shared one
    // would leak into other tests.
    const env = load();
    const clock = env.Individual.AnimationClock;
    const at = (ms) => { clock._now = () => ms; };

    check('accumulates animation-seconds from wall-clock time', () => {
        clock.reset(); at(1000); clock.seconds();
        at(3000);
        assert(Math.abs(clock.seconds() - 2) < 1e-9, 'two wall seconds should be two animation seconds');
    });

    check('pause freezes the clock and resume continues from where it stopped', () => {
        clock.reset(); at(0); clock.seconds();
        at(1000); assert(Math.abs(clock.seconds() - 1) < 1e-9, 'should have run for 1s');
        clock.togglePause();
        at(5000);
        assert(Math.abs(clock.seconds() - 1) < 1e-9, 'paused time must not accumulate');
        clock.togglePause();
        at(6000);
        assert(Math.abs(clock.seconds() - 2) < 1e-9, 'resumed clock continues, it does not jump');
        clock.reset();
    });

    check('speed changes apply from now on, not retroactively', () => {
        // The whole reason time is accumulated rather than derived from a start
        // stamp: rescaling the past would make every animating tile jump.
        clock.reset(); at(0); clock.seconds();
        at(2000);                                  // 2 animation-seconds at scale 1
        clock.adjustScale(2);                      // half speed from here
        at(4000);                                  // +2 wall seconds → +1 animation second
        assert(Math.abs(clock.seconds() - 3) < 1e-9, `expected 3s, got ${clock.seconds()}`);
        assert(clock.scale === 2, 'scale should be 2');
        clock.reset();
    });

    check('scale is clamped to a usable range', () => {
        clock.reset();
        for (let i = 0; i < 30; i++) clock.adjustScale(1.3);
        assert(clock.scale === 8, 'should clamp at 8× slower');
        for (let i = 0; i < 60; i++) clock.adjustScale(1 / 1.3);
        assert(clock.scale === 0.25, 'should clamp at 4× faster');
        clock.reset();
    });

    check('only the continuously-animating types declare the capability', () => {
        const animated = new Set(['AnimatedPatternIndividual', 'CatIndividual']);
        for (const name of INDIVIDUAL_CLASSES) {
            const ind = new env.classes[name]();
            assert(ind.animatesContinuously() === animated.has(name),
                `${name}.animatesContinuously() should be ${animated.has(name)}`);
        }
    });
}

// --- Bloom post-filter ---
console.log('\nBloom post-filter:');
check('spreads bright pixels into a halo but leaves flat background unchanged', () => {
    const Canvas2D = load().Canvas2DModality;
    const W = 9, H = 9;
    const data = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < data.length; i += 4) data[i + 3] = 255; // opaque black
    const c = (4 * W + 4) * 4;            // bright pixel at the centre
    data[c] = data[c + 1] = data[c + 2] = 200;

    Canvas2D.bloom({ width: W, height: H, data }, { radius: 2, strength: 1, background: { r: 0, g: 0, b: 0 } });

    const neighbour = (4 * W + 5) * 4;
    assert(data[neighbour] > 0, 'an adjacent pixel should receive glow');
    assert(data[c] >= 200, 'the bright core should stay at least as bright');
    assert(data[0] === 0, 'a far background pixel must not be brightened');
});

// --- Canvas2D render cache ---
console.log('\nCanvas2D render cache:');
check('renderCached skips re-render until genome or size changes', () => {
    const Canvas2D = load().Canvas2DModality;
    const canvas = makeCanvas(8, 8);
    const holder = { genome: [1, 2, 3], _cachedImageData: null, _cacheKey: null };
    let calls = 0;
    const renderFn = (ctx, w, h) => { calls++; return ctx.createImageData(w, h); };

    Canvas2D.renderCached(canvas, holder, renderFn);
    Canvas2D.renderCached(canvas, holder, renderFn);              // unchanged → cache hit
    assert(calls === 1, 'unchanged genome/size should hit the cache');

    holder.genome = [9, 9, 9];
    Canvas2D.renderCached(canvas, holder, renderFn);              // genome changed → re-render
    assert(calls === 2, 'changing the genome should re-render');

    holder._cachedImageData = null; holder._cacheKey = null;     // simulate invalidateImageCache()
    Canvas2D.renderCached(canvas, holder, renderFn);
    assert(calls === 3, 'a cleared cache should re-render');
});

// --- Evolution controls (population size + mutation rate) ---
console.log('\nEvolution controls:');
{
    // The EA class comes from the sandbox (it is a plain <script> global).
    const EvolutionaryAlgorithm = require('./harness').load
        ? load().EvolutionaryAlgorithm : null;
    const mkEA = () => new EvolutionaryAlgorithm(classes.GridIndividual, 16);

    check('population sizes offered are perfect squares', () => {
        for (const n of EvolutionaryAlgorithm.POPULATION_SIZES) {
            const r = Math.sqrt(n);
            assert(r === Math.round(r), `${n} is not a perfect square — the grid would be ragged`);
        }
    });

    check('shrinking the population keeps the survivors (it is not a reset)', () => {
        const ea = mkEA();
        const keep = ea.population.slice(0, 9).map(i => i.id);
        assert(ea.setPopulationSize(9) === true, 'resize should report a change');
        assert(ea.population.length === 9, `expected 9, got ${ea.population.length}`);
        assert(ea.population.map(i => i.id).join() === keep.join(), 'the kept individuals must be the originals');
    });

    check('growing the population keeps the existing individuals and pads', () => {
        const ea = mkEA();
        const before = ea.population.map(i => i.id);
        ea.setPopulationSize(25);
        assert(ea.population.length === 25, `expected 25, got ${ea.population.length}`);
        assert(ea.population.slice(0, 16).map(i => i.id).join() === before.join(),
            'the first 16 must be the individuals already evolved');
        assert(new Set(ea.population.map(i => i.id)).size === 25, 'padded individuals must be distinct');
    });

    check('a dropped individual stops being a parent', () => {
        const ea = mkEA();
        ea.toggleLike(ea.population[15]);            // like one that shrinking will drop
        ea.toggleLike(ea.population[0]);             // ...and one that survives
        assert(ea.selectedIndividuals.length === 2, 'setup: two likes');
        ea.setPopulationSize(9);
        assert(ea.selectedIndividuals.length === 1, 'the dropped individual must be deselected');
        assert(ea.selectedIndividuals[0].id === ea.population[0].id, 'the survivor stays liked');
    });

    check('resizing to the same size is a no-op', () => {
        const ea = mkEA();
        assert(ea.setPopulationSize(16) === false, 'no change should be reported');
    });

    check('the mutation rate is a parameter the EA actually uses', () => {
        const ea = mkEA();
        assert(ea.mutationRate === EvolutionaryAlgorithm.DEFAULT_MUTATION_RATE, 'should start at the default');
        // A rate of 0 must leave a mutant identical to its parent; a high rate must not.
        const parent = ea.population[0];
        const shape = (ind) => JSON.stringify(ind.phenotype);
        ea.mutationRate = 0;
        ea.dedupe = 'off';      // with the duplicate filter on, an unchanged mutant is refused
        assert(shape(ea.createValidMutant(parent)) === shape(parent), 'rate 0 should produce no change');
        ea.dedupe = 'phenotype';
        ea.mutationRate = 1;
        let differed = false;
        for (let i = 0; i < 5 && !differed; i++) {
            differed = shape(ea.createValidMutant(parent)) !== shape(parent);
        }
        assert(differed, 'rate 1 should change the phenotype');
    });

    check('mutation always changes at least one gene (no silent parent copies)', () => {
        // SuperShape's trace is short, so position-wise selection at a low rate
        // picks nothing most of the time; the operator must force one change.
        const vals = (g) => JSON.stringify(Object.keys(g).map(k => [k, g[k].val]));
        const parent = new classes.SuperShapeIndividual();
        for (let i = 0; i < 200; i++) {
            const child = parent.clone();
            child.mutate(0.01);
            assert(vals(child.genome) !== vals(parent.genome), `mutant ${i} has the parent's genotype`);
        }
        const same = parent.clone();
        same.mutate(0);
        assert(vals(same.genome) === vals(parent.genome), 'rate 0 should still mean no change');
    });

    check('the duplicate filter refuses repeats and counts what it saved', () => {
        const ea = mkEA();
        const shape = (ind) => JSON.stringify(ind.phenotype);
        const parent = ea.population[0];
        ea.mutationRate = 0;    // every mutant is a copy of its parent
        const child = ea.createValidMutant(parent);
        assert(shape(child) !== shape(parent), 'a copy of the parent should be refused (fallback is a fresh random)');
        const m = ea.stats.mutation;
        assert(m.dupParent === 100 && m.genoDup === 100 && m.phenoDup === 100, `100 parent copies should be counted, got ${JSON.stringify(m)}`);
        assert(m.fallbacks === 1 && m.accepted === 0, 'the give-up should be counted as a fallback');
        assert(ea.stats.init.accepted === 16 + 1, 'generation 0 plus the fallback draw are init acceptances');
    });

    check('a generation of distinct phenotypes after evolving (Grid)', () => {
        const ea = mkEA();
        for (let g = 0; g < 5; g++) {
            ea.toggleLike(ea.population[0]);
            ea.evolve();
            // the elite is a deliberate copy, so compare only the bred slots
            const bred = ea.population.slice(1).map(ind => JSON.stringify(ind.phenotype));
            assert(new Set(bred).size === bred.length, `generation ${g + 1} has duplicate offspring`);
        }
        assert(ea.stats.mutation.accepted === 5 * 15, 'every bred slot is an accepted mutant');
    });

    check('evolve honours the population size that was set', () => {
        const ea = mkEA();
        ea.setPopulationSize(9);
        ea.toggleLike(ea.population[0]);
        ea.toggleLike(ea.population[1]);
        ea.evolve();
        assert(ea.population.length === 9, `evolve produced ${ea.population.length}, expected 9`);
    });
}

// --- Landing page (framework/Landing.js) ---
// The start page shows one random individual per type and seeds the clicked one
// into a fresh run. The DOM side needs a browser; the two things it relies on —
// enough eligible types, and EA.seed — are checked here.
console.log('\nLanding page:');
{
    const { EvolutionaryAlgorithm } = load();

    check('the registry offers at least 16 types for the landing page', () => {
        const pool = INDIVIDUAL_TYPES.filter(t => !t.hidden && t.landing !== false);
        assert(pool.length >= 16, `only ${pool.length} eligible types — the page would show fewer than 16 tiles`);
    });

    check('index.html loads Landing.js between the framework and main.js', () => {
        const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        const at = (f) => html.indexOf(`<script src="framework/${f}"></script>`);
        assert(at('Landing.js') > at('Anemone.js') && at('Anemone.js') !== -1, 'Landing.js must load after Anemone.js');
        assert(at('Landing.js') < at('main.js'), 'Landing.js must load before main.js');
    });

    check('createValid draws a valid individual without an EA', () => {
        const ind = EvolutionaryAlgorithm.createValid(classes.GridIndividual);
        assert(ind instanceof classes.GridIndividual && ind.validate(), 'expected a valid GridIndividual');
    });

    check('seed puts the pick in slot 0, unliked, and in generation 0\'s history', () => {
        const ea = new EvolutionaryAlgorithm(classes.GridIndividual, 16);
        const pick = new classes.GridIndividual();
        ea.seed(pick);
        assert(ea.population[0] === pick && ea.population.length === 16, 'the pick must replace slot 0');
        assert(!pick.selected && ea.selectedIndividuals.length === 0, 'choosing a type must not like the pick');
        assert(ea.history.length === 1, `history should hold one generation, got ${ea.history.length}`);
        ea.loadGeneration(0);
        assert(String(ea.population[0].phenotype) === String(pick.phenotype),
            'time travel back to generation 0 must show the pick');
    });
}

// --- Locked (protected) tiles ---
// A lock says "keep exactly this" where a like says "make more like this": the
// individual is carried into the next generation unchanged and is never bred
// from. The two states are mutually exclusive.
console.log('\nLocked tiles:');
{
    const EvolutionaryAlgorithm = load().EvolutionaryAlgorithm;
    const mkEA = () => new EvolutionaryAlgorithm(classes.GridIndividual, 16);
    const shape = (ind) => JSON.stringify(ind.phenotype);

    check('a locked individual survives evolve unchanged', () => {
        const ea = mkEA();
        const kept = ea.population[3];
        const keptShape = shape(kept);
        ea.toggleLock(kept);
        ea.toggleLike(ea.population[0]);
        ea.toggleLike(ea.population[1]);
        ea.evolve();
        assert(ea.population.length === 16, 'population size must be unchanged');
        const survivor = ea.population.filter(ind => ind.locked);
        assert(survivor.length === 1, `expected exactly one locked survivor, got ${survivor.length}`);
        assert(shape(survivor[0]) === keptShape, 'the locked individual was not carried over unchanged');
    });

    check('locking clears the like, and a locked individual cannot be liked', () => {
        const ea = mkEA();
        const ind = ea.population[2];
        ea.toggleLike(ind);
        assert(ind.selected === true, 'setup: liked');
        ea.toggleLock(ind);
        assert(ind.locked === true && ind.selected === false, 'locking must clear the like');
        assert(ea.selectedIndividuals.some(i => i.id === ind.id) === false, 'and remove it from the parent pool');
        assert(ea.toggleLike(ind) === false && ind.selected === false, 'a locked individual must not be likeable');
    });

    check('selectParent never returns a locked individual', () => {
        const ea = mkEA();
        ea.toggleLike(ea.population[0]);
        ea.toggleLike(ea.population[1]);
        ea.toggleLock(ea.population[1]);          // was liked; locking withdraws it
        for (let i = 0; i < 50; i++) {
            assert(ea.selectParent().locked !== true, 'a locked individual was drawn as a parent');
        }
    });

    check('locks take slots off the table rather than crowding out elitism', () => {
        // Two elites + N locks must still fit: the elites are what the user's
        // likes bought them, so the locks must not push them out of the grid.
        const ea = mkEA();
        for (const i of [5, 6, 7]) ea.toggleLock(ea.population[i]);
        ea.toggleLike(ea.population[0]);
        ea.toggleLike(ea.population[1]);
        ea.evolve();
        assert(ea.population.length === 16, `expected 16, got ${ea.population.length}`);
        assert(ea.population.filter(i => i.locked).length === 3, 'all three locks should survive');
    });

    check('locks survive with no likes at all (a fresh generation around them)', () => {
        const ea = mkEA();
        const kept = ea.population[4];
        const keptShape = shape(kept);
        ea.toggleLock(kept);
        ea.evolve();                               // no likes → re-initialise
        const locked = ea.population.filter(i => i.locked);
        assert(locked.length === 1 && shape(locked[0]) === keptShape,
            'a lock must be preserved even when the generation is re-rolled');
        assert(ea.population.length === 16, 'population size must be unchanged');
    });

    check('history preserves lock state', () => {
        const ea = mkEA();
        const wanted = shape(ea.population[7]);
        ea.toggleLock(ea.population[7]);
        ea.toggleLike(ea.population[0]);
        ea.evolve();
        ea.loadGeneration(0);                      // back to the generation we locked in
        const restored = ea.population.filter(i => i.locked);
        assert(restored.length === 1, `expected the lock to be restored, got ${restored.length}`);
        // Identity is by content, not id: loadGeneration re-clones the stored
        // population and clone() mints a fresh id, which is exactly why the lock
        // mask is positional rather than id-based.
        assert(shape(restored[0]) === wanted, 'the restored lock landed on a different individual');
        assert(ea.population.indexOf(restored[0]) === 7, 'and it should be in its original slot');
    });
}

// --- Active intervention (direct manipulation → heritable genome) ---
// The edit gesture belongs to the individual (base Individual.beginEditSession
// implements the step-grid one); the framework only supplies session callbacks.
// The contract that matters is that an edit is written into the *genome*, not
// just a cached phenotype, so evolution continues from what the user drew.
console.log('\nActive intervention (edit sessions):');
{
    // A canvas stub that also answers the DOM calls an edit session makes.
    function makeEditCanvas(w = 768, h = 768) {
        const canvas = makeCanvas(w, h);
        const listeners = {};
        canvas.style = {};
        canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: w, height: h });
        canvas.addEventListener = (type, fn, opts) => {
            (listeners[type] = listeners[type] || []).push({ fn, signal: opts && opts.signal });
        };
        canvas.dispatch = (type, x, y) => {
            for (const l of (listeners[type] || [])) {
                if (l.signal && l.signal.aborted) continue;
                l.fn({ clientX: x, clientY: y, pointerId: 1, preventDefault() {} });
            }
        };
        canvas.liveCount = () => Object.values(listeners)
            .reduce((n, ls) => n + ls.filter(l => !(l.signal && l.signal.aborted)).length, 0);
        return canvas;
    }

    // Canvas coordinates of the centre of cell (c, s), via the type's own layout.
    function cellCentre(ind, canvas, c, s) {
        for (let py = 0; py < canvas.height; py += 2) {
            for (let px = 0; px < canvas.width; px += 2) {
                const cell = ind.cellAtCanvasXY(canvas, px, py);
                if (cell && cell.c === c && cell.s === s) return { x: px, y: py };
            }
        }
        throw new Error(`no canvas point maps to cell ${c},${s}`);
    }

    // An on cell anywhere in the grid. Both grids are sparse — Melody especially —
    // so a fixed corner is not reliably populated; turn one on if there is none.
    function anOnCell(ind) {
        for (let c = 0; c < 8; c++)
            for (let s = 0; s < 16; s++) if (ind.cellOn(c, s)) return { c, s };
        ind.setCellHit(0, 0, true);
        return { c: 0, s: 0 };
    }

    check('the editable flag defaults off, and on for the step sequencers', () => {
        assert(new classes.PatternIndividual().isEditable() === false, 'a plain 2D type is not editable');
        assert(new classes.DrumMachineIndividual().isEditable() === true, 'DrumMachine should be editable');
        assert(new classes.MelodyIndividual().isEditable() === true, 'Melody should be editable');
    });

    check('base beginEditSession returns a teardown that unbinds the gesture', () => {
        const ind = new classes.DrumMachineIndividual();
        const canvas = makeEditCanvas();
        const end = ind.beginEditSession(canvas, {});
        assert(typeof end === 'function', 'beginEditSession must return a teardown function');
        assert(canvas.liveCount() > 0, 'expected pointer listeners to be bound');
        end();
        assert(canvas.liveCount() === 0, 'teardown must unbind every listener');
    });

    check('a non-grid type gets a harmless no-op session', () => {
        // The base session is grid-shaped; a type without the cell hooks must not
        // throw when handed a canvas (a third-party type overrides the whole
        // method instead).
        const ind = new classes.PatternIndividual();
        const end = ind.beginEditSession(makeEditCanvas(), {});
        assert(typeof end === 'function', 'expected a teardown even with no gesture');
        end();
    });

    for (const type of ['DrumMachineIndividual', 'MelodyIndividual']) {
        check(`${type}: a click toggles a cell and writes it into the genome`, () => {
            const ind = new classes[type]();
            const canvas = makeEditCanvas();
            let edits = 0, gestures = 0;
            const end = ind.beginEditSession(canvas, {
                onEdit: () => edits++,
                onGestureEnd: () => gestures++,
            });
            const before = ind.cellOn(2, 3);
            const genomeBefore = ind.genome;
            const { x, y } = cellCentre(ind, canvas, 2, 3);
            canvas.dispatch('pointerdown', x, y);
            canvas.dispatch('pointerup', x, y);
            assert(ind.cellOn(2, 3) === !before, 'click should toggle the cell');
            assert(ind.genome !== genomeBefore, 'the edit must produce a new genome, not mutate the phenotype');
            assert(edits === 1, `expected one onEdit, got ${edits}`);
            assert(gestures === 1, `expected one onGestureEnd, got ${gestures}`);
            end();
        });

        check(`${type}: the edit is heritable (survives clone and mutation)`, () => {
            const ind = new classes[type]();
            const canvas = makeEditCanvas();
            const end = ind.beginEditSession(canvas, {});
            const want = !ind.cellOn(1, 5);
            const { x, y } = cellCentre(ind, canvas, 1, 5);
            canvas.dispatch('pointerdown', x, y);
            canvas.dispatch('pointerup', x, y);
            end();
            assert(ind.cellOn(1, 5) === want, 'setup: the cell should have toggled');
            const child = ind.clone();
            assert(child.cellOn(1, 5) === want, 'a clone must inherit the edited cell');
            // ...and the edited genome is a valid trace the operators still accept.
            const mutant = ind.clone();
            mutant.mutate(0.05);
            assert(mutant.phenotype && mutant.phenotype.grid, 'the edited genome must survive mutation');
        });

        check(`${type}: a vertical drag on an on-cell edits velocity, not the hit`, () => {
            const ind = new classes[type]();
            const canvas = makeEditCanvas();
            const end = ind.beginEditSession(canvas, {});
            // Find an on cell to drag.
            const on = anOnCell(ind);
            const v0 = ind.cellVel(on.c, on.s);
            const { x, y } = cellCentre(ind, canvas, on.c, on.s);
            canvas.dispatch('pointerdown', x, y);
            assert(ind.cellOn(on.c, on.s), 'pressing an on cell must NOT toggle it immediately');
            canvas.dispatch('pointermove', x, y - 200);      // drag up = louder
            canvas.dispatch('pointerup', x, y - 200);
            end();
            assert(ind.cellOn(on.c, on.s), 'a velocity drag must leave the cell on');
            const v1 = ind.cellVel(on.c, on.s);
            assert(v1 > v0 || v0 === 1, `dragging up should raise velocity (${v0} → ${v1})`);
            assert(v1 <= 1, 'velocity must stay within 0..1');
        });

        check(`${type}: dragging down lowers velocity, and it is heritable`, () => {
            const ind = new classes[type]();
            const canvas = makeEditCanvas();
            const end = ind.beginEditSession(canvas, {});
            const on = anOnCell(ind);
            ind.setCellVel(on.c, on.s, 0.8);                 // start from a known level
            const { x, y } = cellCentre(ind, canvas, on.c, on.s);
            canvas.dispatch('pointerdown', x, y);
            canvas.dispatch('pointermove', x, y + 300);      // drag down = softer
            canvas.dispatch('pointerup', x, y + 300);
            end();
            const v = ind.cellVel(on.c, on.s);
            assert(v < 0.8, `dragging down should lower velocity (got ${v})`);
            assert(v >= 0, 'velocity must not go negative');
            assert(ind.clone().cellVel(on.c, on.s) === v, 'the velocity edit must be heritable');
        });

        check(`${type}: a small movement is still a click (dead zone)`, () => {
            const ind = new classes[type]();
            const canvas = makeEditCanvas();
            const end = ind.beginEditSession(canvas, {});
            const on = anOnCell(ind);
            const { x, y } = cellCentre(ind, canvas, on.c, on.s);
            canvas.dispatch('pointerdown', x, y);
            canvas.dispatch('pointermove', x + 2, y + 3);    // inside the 6px dead zone
            canvas.dispatch('pointerup', x + 2, y + 3);
            end();
            assert(ind.cellOn(on.c, on.s) === false, 'a jittery click should still toggle the cell off');
        });

        check(`${type}: a drag paints in one direction and dedupes within a cell`, () => {
            const ind = new classes[type]();
            const canvas = makeEditCanvas();
            let edits = 0;
            const end = ind.beginEditSession(canvas, { onEdit: () => edits++ });
            // Start on a cell that is off, so the drag paints ON.
            let start = null;
            for (let s = 0; s < 8 && !start; s++) if (!ind.cellOn(0, s)) start = s;
            assert(start !== null, 'expected at least one off cell in row 0');
            const a = cellCentre(ind, canvas, 0, start);
            canvas.dispatch('pointerdown', a.x, a.y);
            canvas.dispatch('pointermove', a.x, a.y);        // same cell — must not re-fire
            assert(edits === 1, `re-entering the same cell should not re-fire (got ${edits})`);
            const next = start + 1;
            if (next < 8) {
                const b = cellCentre(ind, canvas, 0, next);
                canvas.dispatch('pointermove', b.x, b.y);
                assert(ind.cellOn(0, next) === true, 'the drag should paint the next cell ON');
                assert(edits === 2, `expected a second edit on the new cell (got ${edits})`);
            }
            canvas.dispatch('pointerup', a.x, a.y);
            end();
        });
    }
}

// --- Seeded PRNGs (render-time randomness) ---
// These streams are part of the phenotype: a type's saved genomes only reload
// to the same picture while its generator produces the same numbers. The
// expected values below are the streams as of the shared-PRNG refactor and are
// pinned deliberately — if a change here fails, the fix is to restore the
// stream, not to update the numbers.
console.log('\nSeeded PRNGs:');
{
    check('Individual.mulberry32 reproduces its reference stream', () => {
        const expected = [
            0.979728267760947, 0.306752264499664, 0.484205421525985,
            0.817934412509203, 0.509428369347006,
        ];
        const rand = Individual.mulberry32(12345);
        expected.forEach((e, i) => {
            const got = rand();
            assert(Math.abs(got - e) < 1e-15, `draw ${i}: expected ${e}, got ${got}`);
        });
    });

    check('mulberry32 is a fresh independent stream per seed', () => {
        const a = Individual.mulberry32(1), b = Individual.mulberry32(1), c = Individual.mulberry32(2);
        const draw = (r) => [r(), r(), r()];
        const [x, y, z] = [draw(a), draw(b), draw(c)];
        assert(x.every((v, i) => v === y[i]), 'same seed must give the same stream');
        assert(x.some((v, i) => v !== z[i]), 'different seeds must diverge');
        assert(x.every(v => v >= 0 && v < 1), 'draws must lie in [0,1)');
    });

    check('AntRendering renders identically from the same genome (seeded, cacheable)', () => {
        const a = new classes.AntRenderingIndividual();
        const b = a.clone();
        const px = (ind) => {
            const canvas = makeCanvas(128, 128);
            ind.visualize(canvas);
            return ind._cachedImageData;
        };
        const [pa, pb] = [px(a), px(b)];
        assert(pa && pb, 'expected a cached render from both');
        assert(pa.data.length === pb.data.length, 'renders differ in size');
        let diff = 0;
        for (let i = 0; i < pa.data.length; i++) if (pa.data[i] !== pb.data[i]) diff++;
        assert(diff === 0, `${diff} bytes differ — the colony sim is not reproducible from the genome`);
    });

    check('PSystem keeps its own LCG stream (deliberately not mulberry32)', () => {
        // The two identical copies of this LCG were deduped into one psRandom
        // factory. The stream must be exactly what it was, or every saved
        // P-system genome reloads to a different picture.
        const expected = [
            0.238780839834362, 0.913493264699355, 0.612491666339338,
            0.926981459138915, 0.049341175239533,
        ];
        const rand = psRandom(7);
        expected.forEach((e, i) => {
            const got = rand();
            assert(Math.abs(got - e) < 1e-15, `LCG draw ${i}: expected ${e}, got ${got}`);
        });
        // Seed 0 falls back to 1 (an LCG seeded 0 from this state would still
        // advance, but the guard predates the refactor and is part of the stream).
        assert(psRandom(0)() === psRandom(1)(), 'seed 0 must behave as seed 1');
        // ...and it is genuinely a different stream from mulberry32.
        assert(psRandom(7)() !== Individual.mulberry32(7)(), 'PSystem must not silently share mulberry32');
    });

    check('PSystem renders identically from the same genome', () => {
        const a = new classes.PSystemIndividual();
        const b = a.clone();
        const px = (ind) => { const c = makeCanvas(128, 128); ind.visualize(c); return ind._cachedImageData; };
        const [pa, pb] = [px(a), px(b)];
        assert(pa && pb, 'expected a cached render from both');
        let diff = 0;
        for (let i = 0; i < pa.data.length; i++) if (pa.data[i] !== pb.data[i]) diff++;
        assert(diff === 0, `${diff} bytes differ — the P-system render is not reproducible`);
    });
}

// --- Shared expression compiler (services/ExpressionCompiler.js) ---
// The four expression types (PatternGrammar, AnimatedPattern, PolarCurve,
// RadialSurface3D) share one rewrite pipeline. Their differences are real and
// load-bearing, so each is pinned here: a preset quietly gaining or losing a
// rewrite would silently change every render of that type.
console.log('\nShared expression compiler:');
{
    const EC = ExpressionCompiler;
    const P = EC.PRESETS;

    check('qualifies bare math functions and evaluates', () => {
        const f = EC.compile('sin(x) + cos(y)', ['x', 'y'], P.PATTERN);
        assert(Math.abs(f(0, 0) - 1) < 1e-12, `expected 1, got ${f(0, 0)}`);
    });

    check('PATTERN: r and theta become derived quantities of x,y', () => {
        const r = EC.compile('r', ['x', 'y'], P.PATTERN);
        assert(Math.abs(r(3, 4) - 5) < 1e-12, `r should be hypot(x,y), got ${r(3, 4)}`);
        const th = EC.compile('theta', ['x', 'y'], P.PATTERN);
        assert(Math.abs(th(0, 1) - Math.PI / 2) < 1e-12, `theta should be atan2(y,x), got ${th(0, 1)}`);
    });

    check('SURFACE: theta stays a variable (no polar substitution)', () => {
        const f = EC.compile('theta + phi', ['theta', 'phi'], P.SURFACE);
        assert(Math.abs(f(2, 3) - 5) < 1e-12, `theta must be the parameter here, got ${f(2, 3)}`);
        const g = EC.compile('pow(a, 2)', ['a'], P.SURFACE);
        assert(Math.abs(g(3) - 9) < 1e-12, 'pow should be qualified for surfaces');
    });

    check('PATTERN: ifpos compiles to a conditional', () => {
        const f = EC.compile('ifpos(x, 10, 20)', ['x', 'y'], P.PATTERN);
        assert(f(1, 0) === 10 && f(-1, 0) === 20, 'ifpos did not branch on sign');
    });

    check('PATTERN: division and modulo are protected against a zero divisor', () => {
        const f = EC.compile('1/x', ['x', 'y'], P.PATTERN);
        assert(f(0, 0) === 1, `guarded divisor should give 1/1, got ${f(0, 0)}`);
        assert(Math.abs(f(4, 0) - 0.25) < 1e-12, 'ordinary division must be unaffected');
    });

    check('POLAR: division is NOT rewritten (the regex would mangle this grammar)', () => {
        const src = EC.toJS('(t*3)/tan(t)', P.POLAR);
        assert(!src.includes('1e-6'), 'POLAR must not carry the protected-division guard');
        const f = EC.compile('5.0*(t/2)', ['t'], P.POLAR);
        assert(Math.abs(f(2) - 5) < 1e-12, 'polar division expression should evaluate');
    });

    check('pi literals the grammars emit become exact constants', () => {
        const f = EC.compile('6.28318', ['t'], P.POLAR);
        assert(Math.abs(f(0) - 2 * Math.PI) < 1e-12, 'literal should become 2*Math.PI exactly');
        const g = EC.compile('3.14159', ['x', 'y'], P.PATTERN);
        assert(g(0, 0) === Math.PI, 'literal should become Math.PI exactly');
    });

    check('fallbacks differ by preset: 0 for a value, 1 for a polar radius', () => {
        assert(EC.compile('0/0', ['t'], P.POLAR)(1) === 1.0, 'NaN in POLAR should fall back to a unit radius');
        assert(EC.compile('log(0-1)', ['theta', 'phi'], P.SURFACE)(0, 0) === 0, 'NaN in SURFACE should fall back to 0');
        assert(EC.compile('sqrt(0-1)', ['x', 'y'], P.PATTERN)(0, 0) === 0.0, 'NaN in PATTERN should fall back to 0');
    });

    check('an uncompilable expression yields the constant fallback, not a throw', () => {
        const f = EC.compile('this is ) not ( javascript', ['t'], P.POLAR);
        assert(f(0) === 1.0 && f(99) === 1.0, 'syntax error should degrade to the constant fallback');
    });

    check('the four call sites route through the shared compiler', () => {
        // Each type declares its variables and preset (static expression); these
        // are the contracts that declaration must preserve.
        const pg = new classes.PatternGrammarIndividual();
        assert(Math.abs(pg.compileExpression('x+y')(2, 3) - 5) < 1e-12, 'PatternGrammar compiles over x,y');
        const ap = new classes.AnimatedPatternIndividual();
        assert(Math.abs(ap.compileExpression('x+y+t')(1, 2, 3) - 6) < 1e-12, 'AnimatedPattern compiles over x,y,t');
        const pc = new classes.PolarCurveIndividual();
        assert(Math.abs(pc.compileExpression('t*2')(4) - 8) < 1e-12, 'PolarCurve compiles over t');
        const s3 = new classes.WarpedSurface3DIndividual();
        assert(Math.abs(s3.compileExpression('theta*phi', ['theta', 'phi'])(3, 4) - 12) < 1e-12, 'RadialSurface3D compiles over theta,phi');
    });
}

// --- GE Radius expression compilation regression ---
// Regression for the protected-division regex that mangled any expression
// containing '/' or '%' into uncompilable code, so it fell back to a constant
// r = 1.0 (the dotty fallback circle). Division expressions must now evaluate.
console.log('\nGE Radius expression compilation:');
check('division/modulo expressions compile and vary with t (not constant 1.0)', () => {
    const ind = new classes.PolarCurveIndividual();
    const f = ind.compileExpression('5.0*(t/2)');
    assert(Math.abs(f(2) - 5.0) < 1e-9 && Math.abs(f(4) - 10.0) < 1e-9, 'division expr did not evaluate correctly');

    const g = ind.compileExpression('(t*3)/tan((t*2)+log((t*2))-(t/2))');
    assert(g(1) !== 1.0 || g(5) !== 1.0, 'complex expr collapsed to the 1.0 fallback');

    const c = ind.compileExpression('6.28318');
    assert(Math.abs(c(0) - c(9)) < 1e-9 && Math.abs(c(0) - 2 * Math.PI) < 1e-6, 'constant should compile to a constant');
});

// --- Sheep regression: neural-network phenotype must be finite ---
// Regression for the bug where the input->hidden weights were sized from an
// undefined `this.genomeLength`, leaving them empty so the forward pass produced
// NaN and only the (fixed-coordinate) head rendered.
console.log('\nSheep neural-network regression:');
check('input->hidden weights are sized to the genome', () => {
    const sheep = new classes.SheepIndividual();
    assert(sheep.weightsInputHidden.length === sheep.hiddenSize, 'wrong hidden count');
    for (const row of sheep.weightsInputHidden) {
        assert(row.length === sheep.phenotype.length, 'each hidden node needs one weight per genome input');
    }
});
check('phenotype values are all finite numbers', () => {
    const p = new classes.SheepIndividual().getPhenotype();
    for (const [k, v] of Object.entries(p)) {
        assert(typeof v === 'number' && isFinite(v), `phenotype.${k} is not finite (got ${v})`);
    }
});
check('bodySize and legLength are within range (so body/legs render)', () => {
    const p = new classes.SheepIndividual().getPhenotype();
    assert(p.bodySize >= 0.7 && p.bodySize <= 1.3, `bodySize out of range: ${p.bodySize}`);
    assert(p.legLength >= 0.6 && p.legLength <= 1.4, `legLength out of range: ${p.legLength}`);
});

// --- CartoonFace: the class-conditioned prior ---
// The point of this type is the genotype prior it borrows from RFL
// (RFL_MakeRandomFace.c): parts are drawn from frequency-weighted tables keyed on
// the sex x age class, so a *random* draw already looks like a person. These
// assert the prior is actually applied, that everything it can produce is
// drawable, and that mutation behaves like the Mii Channel's look-alike step.
console.log('\nCartoonFace prior (Wii Mii Channel homage):');
const CF_CLASSES = ['m-c', 'f-c', 'm-a', 'f-a', 'm-e', 'f-e'];

check('every class table exists and every part it can pick is drawable', () => {
    for (const cls of CF_CLASSES) {
        for (const t of ['CF_FACE_BY_CLASS', 'CF_HAIR_BY_CLASS', 'CF_EYE_BY_CLASS',
            'CF_BROW_BY_CLASS', 'CF_NOSE_BY_CLASS', 'CF_MOUTH_BY_CLASS', 'CF_TEXTURE_BY_CLASS']) {
            assert(Array.isArray(CF[t][cls]) && CF[t][cls].length > 0, `${t} has no entry for ${cls}`);
        }
        // Faceline and hair index shape/style tables by name; a missing key would
        // silently fall back to a default face for that whole class.
        for (const id of CF.CF_FACE_BY_CLASS[cls]) {
            assert(CF.CF_FACE_SHAPES[id], `faceline "${id}" (class ${cls}) has no shape entry`);
        }
        for (const id of CF.CF_HAIR_BY_CLASS[cls]) {
            assert(CF.CF_HAIR_STYLES[id], `hair "${id}" (class ${cls}) has no style entry`);
        }
    }
    for (const age of ['c', 'a', 'e']) {
        assert(CF.CF_GLASS_BY_AGE[age].length > 0, `no glasses table for age ${age}`);
    }
    for (const tone of [0, 1, 2]) {
        assert(CF.CF_SKIN_BY_TONE[tone].length > 0, `no skin table for tone ${tone}`);
        assert(CF.CF_EYE_COLORS[tone].length > 0, `no eye-colour table for tone ${tone}`);
        for (const age of ['c', 'a', 'e']) {
            assert(CF.CF_HAIR_COLORS[`${age}-${tone}`].length > 0, `no hair colour for ${age}-${tone}`);
        }
    }
});

check('a random draw always comes from its own class\'s tables', () => {
    for (let i = 0; i < 80; i++) {
        const p = new classes.CartoonFaceIndividual().phenotype;
        const cls = p.sex + '-' + p.age;
        assert(CF_CLASSES.includes(cls), `unexpected class ${cls}`);
        assert(CF.CF_FACE_BY_CLASS[cls].includes(p.faceline), `faceline ${p.faceline} not in ${cls}`);
        assert(CF.CF_HAIR_BY_CLASS[cls].includes(p.hair), `hair ${p.hair} not in ${cls}`);
        assert(CF.CF_EYE_BY_CLASS[cls].includes(p.eye), `eye ${p.eye} not in ${cls}`);
        assert(CF.CF_MOUTH_BY_CLASS[cls].includes(p.mouth), `mouth ${p.mouth} not in ${cls}`);
        assert(CF.CF_GLASS_BY_AGE[p.age].includes(p.glasses), `glasses ${p.glasses} not for age ${p.age}`);
        assert(CF.CF_SKIN_BY_TONE[p.tone].includes(p.skinColor), `skin not from tone ${p.tone}`);
        assert(CF.CF_HAIR_COLORS[p.age + '-' + p.tone].includes(p.hairColor), 'hair colour off-table');
    }
});

check('RFL\'s conditional rule holds: facial hair only on adult/elder males', () => {
    for (let i = 0; i < 200; i++) {
        const p = new classes.CartoonFaceIndividual().phenotype;
        if (p.beard !== 'none') {
            assert(p.sex === 'm' && p.age !== 'c', `beard on a ${p.sex}-${p.age} face`);
        }
    }
});

check('flipping the sex/age class re-draws the parts into the new vocabulary', () => {
    // The homeotic cascade: sex and age are ordinary genes, but every part choice
    // reads a table through them, so PTO's repair re-picks the parts when they
    // change. Whatever else happens, a face is never left holding a part its own
    // class cannot produce.
    let observed = 0;
    for (let trial = 0; trial < 60 && observed < 8; trial++) {
        const parent = new classes.CartoonFaceIndividual();
        const child = parent.clone();
        child.mutate(0.5);
        const a = parent.phenotype, b = child.phenotype;
        if (a.sex === b.sex && a.age === b.age) continue;
        observed++;
        const cls = b.sex + '-' + b.age;
        assert(CF.CF_HAIR_BY_CLASS[cls].includes(b.hair), `hair ${b.hair} survived into class ${cls}`);
        assert(CF.CF_EYE_BY_CLASS[cls].includes(b.eye), `eye ${b.eye} survived into class ${cls}`);
        assert(CF.CF_FACE_BY_CLASS[cls].includes(b.faceline), `faceline ${b.faceline} survived into ${cls}`);
        assert(CF.CF_GLASS_BY_AGE[b.age].includes(b.glasses), `glasses ${b.glasses} survived into age ${b.age}`);
    }
    assert(observed > 0, 'no class flip observed in 60 trials — the class genes may not be mutating');
});

check('look-alike: a small mutation keeps most of the face', () => {
    // The Mii Channel's second screen. With PTO's fine operators a low rate should
    // leave the great majority of the part types alone.
    const fields = ['faceline', 'hair', 'eye', 'brow', 'nose', 'mouth', 'glasses', 'texture'];
    let same = 0, total = 0;
    for (let trial = 0; trial < 40; trial++) {
        const parent = new classes.CartoonFaceIndividual();
        const child = parent.clone();
        child.mutate(0.05);
        for (const f of fields) {
            total++;
            if (parent.phenotype[f] === child.phenotype[f]) same++;
        }
    }
    assert(same / total > 0.75, `only ${(100 * same / total).toFixed(0)}% of parts survived a rate-0.05 mutation`);
});

check('placement genes creep by one step, they do not jump', () => {
    // RFL stores scale/rotation/position as small ints and so do we, which is what
    // makes PTO's fine mutation a *creep* — the reason a mutated face still reads
    // as the same person rather than a new one.
    const placements = ['eyeScale', 'eyeRotate', 'eyeX', 'eyeY', 'browScale', 'browRotate',
        'browX', 'browY', 'noseScale', 'noseY', 'mouthScale', 'mouthY', 'height', 'build'];
    let moved = 0;
    for (let trial = 0; trial < 40; trial++) {
        const parent = new classes.CartoonFaceIndividual();
        const child = parent.clone();
        child.mutate(0.15);
        const a = parent.phenotype, b = child.phenotype;
        if (a.sex !== b.sex || a.age !== b.age) continue;   // a class flip re-rolls everything
        for (const g of placements) {
            const d = Math.abs(a[g] - b[g]);
            assert(d <= 1, `${g} jumped by ${d} under a single mutation`);
            if (d === 1) moved++;
        }
    }
    assert(moved > 0, 'no placement gene ever moved — mutation is not reaching them');
});

check('an edited/mutated face still renders at tile and lightbox sizes', () => {
    const ind = new classes.CartoonFaceIndividual();
    for (const size of [128, 768]) ind.visualize(makeCanvas(size, size));
    ind.mutate(0.4);
    for (const size of [128, 768]) ind.visualize(makeCanvas(size, size));
    assert(typeof ind.describeExtra() === 'string' && ind.describeExtra().includes('Prior class'),
        'describeExtra should report the prior class');
});

// --- Robohash identikit cats ---
// The genome is one index per part slot, so the slot table in the individual and
// the pinned manifest must agree exactly: if they drift, every saved genome
// silently decodes to a different cat. The rest guards the choices that make the
// type work visually (see the file header) rather than just not crash.
console.log('\nRobohash identikit cats:');
const roboParts = sandbox.window.RoboParts;

check('slot table matches the pinned manifest (names, order and counts)', () => {
    const manifestSlots = roboParts.slots(roboCat.SET);
    assert(manifestSlots.length === roboCat.SLOTS.length,
        `slot count differs: individual ${roboCat.SLOTS.length}, manifest ${manifestSlots.length}`);
    for (let i = 0; i < manifestSlots.length; i++) {
        assert(manifestSlots[i].name === roboCat.SLOTS[i].name,
            `slot ${i}: individual says "${roboCat.SLOTS[i].name}", manifest says "${manifestSlots[i].name}"`);
        assert(manifestSlots[i].parts.length === roboCat.SLOTS[i].count,
            `slot "${manifestSlots[i].name}": individual says ${roboCat.SLOTS[i].count} options, manifest has ${manifestSlots[i].parts.length}`);
    }
});

check('every manifest part resolves to a file and a pivot', () => {
    for (const slot of roboParts.slots(roboCat.SET)) {
        for (const part of slot.parts) {
            assert(/^\d\d\.webp$/.test(part.file), `${slot.name}: odd filename ${part.file}`);
            // bbox may be null (a deliberately empty "no pattern" option), but if
            // present it must be a normalised box the renderer can pivot about.
            if (part.bbox) {
                assert(part.bbox.length === 4, `${slot.name}/${part.file}: bad bbox`);
                assert(part.bbox[0] < part.bbox[2] && part.bbox[1] < part.bbox[3],
                    `${slot.name}/${part.file}: degenerate bbox`);
                for (const v of part.bbox) assert(v >= 0 && v <= 1, `${slot.name}/${part.file}: bbox not normalised`);
            }
        }
    }
});

check('body and fur share one transform group (the coat cannot slide off)', () => {
    const bySlot = Object.fromEntries(roboCat.SLOTS.map(s => [s.name, s]));
    assert(bySlot.body.group === bySlot.fur.group,
        'fur is a pattern painted onto the body silhouette; jittering it separately detaches the markings');
    assert(bySlot.eyes.group !== bySlot.body.group, 'eyes need their own transform');
    assert(new Set(roboCat.SLOTS.map(s => s.group)).size === roboCat.JITTER.length,
        'every group needs a jitter range (and vice versa)');
});

check('eyes and mouth are never tinted (the face stays readable)', () => {
    const idx = (name) => roboCat.SLOTS.findIndex(s => s.name === name);
    assert(!roboCat.TINT_SLOTS.includes(idx('eyes')), 'a tinted sclera reads as damage, not as a choice');
    assert(!roboCat.TINT_SLOTS.includes(idx('mouth')), 'mouth should keep its drawn colour');
    assert(roboCat.TINT_SLOTS.includes(idx('body')), 'body should be tintable');
});

check('jitter stays subtle', () => {
    for (const r of roboCat.JITTER) {
        assert(r.dx <= 0.05 && r.dy <= 0.05, `offset ${r.dx}/${r.dy} is too large to read as wonkiness`);
        assert(r.scale <= 0.15, `scale range ${r.scale} is too large`);
        assert(r.rot <= 10, `rotation range ${r.rot}° is too large`);
    }
});

check('genome has one gene per slot, group and tintable slot; all in range', () => {
    for (let n = 0; n < 20; n++) {
        const cat = new classes.RoboHashCatIndividual();
        const p = cat.phenotype;
        assert(p.parts.length === roboCat.SLOTS.length, 'wrong number of part genes');
        for (let i = 0; i < p.parts.length; i++) {
            assert(Number.isInteger(p.parts[i]) && p.parts[i] >= 0 && p.parts[i] < roboCat.SLOTS[i].count,
                `part gene ${i} out of range: ${p.parts[i]}`);
        }
        assert(p.jitter.length === roboCat.JITTER.length, 'wrong number of jitter groups');
        for (const j of p.jitter) {
            for (const k of ['dx', 'dy', 'scale', 'rot']) {
                assert(j[k] >= -1 && j[k] <= 1, `jitter.${k} is stored normalised: got ${j[k]}`);
            }
        }
        assert(p.tint.length === roboCat.TINT_SLOTS.length, 'wrong number of tint genes');
    }
});

check('part genes stay in range after mutation and crossover', () => {
    const a = new classes.RoboHashCatIndividual();
    const b = new classes.RoboHashCatIndividual();
    for (let n = 0; n < 15; n++) a.mutate(0.4);   // mutate is in place
    const kids = [a, ...a.crossover(b)];
    for (const kid of kids) {
        const parts = kid.phenotype.parts;
        for (let i = 0; i < parts.length; i++) {
            assert(Number.isInteger(parts[i]) && parts[i] >= 0 && parts[i] < roboCat.SLOTS[i].count,
                `part gene ${i} left its range after breeding: ${parts[i]}`);
        }
    }
});

check('renders, and caches only once every part has arrived', () => {
    const cat = new classes.RoboHashCatIndividual();
    const canvas = makeCanvas(128, 128);

    roboParts._available = false;
    cat.invalidateImageCache();
    cat.visualize(canvas);                       // must not throw with nothing loaded
    assert(cat._cachedImageData === null || cat._cachedImageData === undefined,
        'a half-loaded tile must not be cached as if it were finished');

    roboParts._available = true;
    cat.invalidateImageCache();
    cat.visualize(canvas);
    assert(cat._cachedImageData, 'a complete render should be cached');
});

check('renderKey tracks the parts-service version, not just the genome', () => {
    const cat = new classes.RoboHashCatIndividual();
    const before = cat.renderKey();
    roboParts._version++;
    const after = cat.renderKey();
    roboParts._version--;
    assert(before !== after, 'a late-arriving batch of parts must invalidate the cached tile');
});

check('describe() names the parts and credits the artist (CC-BY)', () => {
    const text = new classes.RoboHashCatIndividual().describe();
    assert(/body/.test(text) && /accessories/.test(text), 'part slots should be listed');
    assert(/David Revoy/.test(text), 'CC-BY artwork must carry attribution in the app');
});

// --- Live MIDI sequence scheduling ---
// Messages sent with a future timestamp cannot be recalled, so the scheduler
// must only ever have the lookahead window's note-ons in flight: otherwise Stop
// lets the rest of the bar play out on the receiving DAW.
console.log('\nLive MIDI sequence scheduling:');
check('playSequence sends each note-on once, only within the lookahead, and nothing after stop', () => {
    const env = load();
    let T = 0, timer = null;
    env.sandbox.performance.now = () => T * 1000;
    env.sandbox.setInterval = (fn) => { timer = fn; return 1; };
    env.sandbox.clearInterval = () => { timer = null; };
    const sent = [];
    const m = new env.MIDIModality();
    m.midiOutput = { send: (bytes, ts) => sent.push({ bytes, ts: ts === undefined ? T * 1000 : ts, at: T }) };
    // 120 bpm, ppq 4: a tick is 0.125 s; a 16-tick (2 s) loop with 8 notes.
    const notes = [];
    for (let i = 0; i < 8; i++) notes.push({ pitch: 60 + i, velocity: 100, start: i * 2, duration: 1 });
    m.playSequence({ bpm: 120, ppq: 4, loopTicks: 16, notes }, null);
    const ons = () => sent.filter(e => (e.bytes[0] & 0xf0) === 0x90);
    for (const e of ons()) assert(e.ts / 1000 - e.at <= 0.12 + 1e-9, `a note-on was queued ${e.ts / 1000 - e.at}s ahead`);
    for (T = 0.025; T < 4.0; T += 0.025) timer();            // two full loops, 25 ms ticks
    const times = ons().map(e => Math.round(e.ts) / 1000);
    for (const e of ons()) assert(e.ts / 1000 - e.at <= 0.12 + 1e-9, 'every note-on stays inside the lookahead');
    assert(new Set(times).size === times.length, 'no note-on is sent twice');
    for (let k = 0; k < 2; k++) for (let i = 0; i < 8; i++) {
        const t = k * 2 + i * 0.25;
        assert(times.some(x => Math.abs(x - t) < 1e-6), `missing note-on at ${t}s`);
    }
    m.stopSequence();
    const before = ons().length;
    assert(timer === null, 'stop clears the scheduler');
    assert(!ons().some(e => e.ts / 1000 > T + 0.12 + 1e-9), 'nothing beyond the lookahead was queued before stop');
    assert(ons().length === before, 'nothing is sent after stop');
});

check('a late scheduler tick drops the notes it missed instead of bunching them', () => {
    const env = load();
    let T = 0, timer = null;
    env.sandbox.performance.now = () => T * 1000;
    env.sandbox.setInterval = (fn) => { timer = fn; return 1; };
    env.sandbox.clearInterval = () => { timer = null; };
    const sent = [];
    const m = new env.MIDIModality();
    m.midiOutput = { send: (bytes, ts) => sent.push({ bytes, ts }) };
    const notes = [];
    for (let i = 0; i < 8; i++) notes.push({ pitch: 60 + i, velocity: 100, start: i * 2, duration: 1 });
    m.playSequence({ bpm: 120, ppq: 4, loopTicks: 16, notes }, null);
    const before = sent.length;
    T = 1.0; timer();                       // a throttled tab: one tick a second late
    const ons = sent.slice(before).filter(e => (e.bytes[0] & 0xf0) === 0x90);
    assert(!ons.some(e => e.ts / 1000 < 1.0 - 1e-9), 'a missed note-on was sent late');
    assert(ons.length === 1 && Math.abs(ons[0].ts / 1000 - 1.0) < 1e-9, 'only the note at the tick time is sent');
    m.stopSequence();
});

// --- Shared MIDI modality ---
// All sound individuals reference the framework's single shared MIDIModality
// (rather than each constructing their own AudioContext), and clones keep that
// shared reference so no per-individual MIDI re-wiring is needed.
console.log('\nShared MIDI modality:');
const soundTypes = ['MelodyIndividual', 'MouseMusicIndividual', 'EEGSonificationIndividual'];
check('all sound individuals reference the framework shared modality', () => {
    const env = load();
    const fwShared = env.sandbox.window.framework.sharedMIDI;
    for (const name of soundTypes) {
        const ind = new env.classes[name]();
        assert(ind.midiModality === fwShared, `${name} should reference the shared modality`);
    }
});
check('clones keep the shared modality reference (no per-clone re-wiring)', () => {
    const env = load();
    const fwShared = env.sandbox.window.framework.sharedMIDI;
    for (const name of soundTypes) {
        const ind = new env.classes[name]();
        const clone = ind.clone();
        assert(clone.midiModality === fwShared, `${name} clone should still share the modality`);
        const [c1, c2] = ind.crossover(new env.classes[name]());
        assert(c1.midiModality === fwShared && c2.midiModality === fwShared, `${name} children should share the modality`);
    }
});
check('two individuals of the same type share one modality instance', () => {
    const env = load();
    for (const name of soundTypes) {
        const a = new env.classes[name]();
        const b = new env.classes[name]();
        assert(a.midiModality === b.midiModality, `${name} instances must share the modality`);
    }
});

// --- Shared AudioModality (buffer/graph playback) ---
// The sibling of MIDIModality: DrumMachine/AudioFilter reference the framework's
// single sharedAudio for buffer/graph playback (one owner of the Web Audio
// play/stop lifecycle instead of per-individual boilerplate).
console.log('\nShared AudioModality (buffer/graph playback):');
const audioTypes = ['DrumMachineIndividual', 'AudioFilterIndividual'];
check('audio individuals reference the framework shared AudioModality', () => {
    const env = load();
    const fwShared = env.sandbox.window.framework.sharedAudio;
    for (const name of audioTypes) {
        assert(new env.classes[name]().audio === fwShared, `${name} should reference framework.sharedAudio`);
    }
});
check('AudioModality plays a buffer / graph and tracks a single active playback', () => {
    const env = load();
    const audio = new env.AudioModality();
    assert(audio.isActive === false, 'starts idle');
    const ctx = env.sandbox.window.AudioClip.context();
    audio.playBuffer(ctx.createBuffer(1, 100, 44100), { loop: true });
    assert(audio.isActive === true, 'active after playBuffer');
    // A second start replaces the first (single active playback).
    audio.playGraph((c) => ({ output: c.createGain(), sources: [c.createBufferSource()] }));
    assert(audio.isActive === true, 'still one active playback after playGraph');
    audio.stop();
    assert(audio.isActive === false, 'idle after stop');
    audio.stop(); // idempotent
});
check('DrumMachine/AudioFilter play + stop through the shared AudioModality', () => {
    const env = load();
    for (const name of audioTypes) {
        const ind = new env.classes[name]();
        ind.playMIDI();
        assert(ind.audio.isActive === true, `${name}.playMIDI should start the shared modality`);
        assert(ind.isPlaying === true, `${name}.isPlaying should be true`);
        ind.stopMIDI();
        assert(ind.audio.isActive === false, `${name}.stopMIDI should stop the shared modality`);
        assert(ind.isPlaying === false, `${name}.isPlaying should be false`);
    }
});

// --- Melody piano-roll (the DrumMachine machinery propagated to melody) ---
console.log('\nMelody piano-roll:');
check('getPhenotype merges consecutive on-cells in a row into one held note', () => {
    const m = new classes.MelodyIndividual();
    // Force a known row 0: on at steps 2,3,4 (a 3-step held note) and 8 (a 1-step note).
    // Mutating the expressed phenotype directly is fine here — we're testing the
    // run-merging in getPhenotype(), not the genome.
    const p = m.phenotype;
    for (let s = 0; s < 16; s++) p.grid[0][s] = 0;
    p.grid[0][2] = 0.8; p.grid[0][3] = 0.8; p.grid[0][4] = 0.8; p.grid[0][8] = 0.7;
    p.length = 16;
    const row0 = m.getPhenotype().filter(n => n.pitch === p.scale[0]);
    assert(row0.length === 2, `expected 2 notes in row 0, got ${row0.length}`);
    const held = row0.find(n => n.start === 2);
    assert(held && held.steps === 3, 'the 2..4 run should be one 3-step held note');
    assert(row0.find(n => n.start === 8 && n.steps === 1), 'the lone step-8 note should be 1 step');
});
check('the Length override is locked to 16 by default (uniform loops)', () => {
    const env = load();
    assert(env.sandbox.window.PerformanceControls.dials.length.on === true, 'Length override on by default');
    const m = new env.classes.MelodyIndividual();
    const p = m.phenotype;
    for (let s = 0; s < 16; s++) p.grid[0][s] = 0.8;   // fill row 0 fully
    p.length = 8;                                       // gene says 8, but the override forces 16
    assert(m._effectiveLength() === 16, 'effective length is forced to 16 while the override is locked');
    const notes = m.getPhenotype().filter(n => n.pitch === p.scale[0]);
    assert(notes.length === 1 && notes[0].steps === 16, 'a full row spans all 16 steps while locked');
    assert(m.toMIDISequence().loopTicks === 16 * 24, 'export loops the full 16 steps while locked');
});
check('DrumMachine also honours the shared Length override (default 16, unlockable)', () => {
    const env = load();
    const dm = new env.classes.DrumMachineIndividual();
    assert(dm._effectiveLength() === 16, 'drum defaults to 16 steps (override locked)');
    assert(dm.toMIDISequence().loopTicks === 16 * 24, 'drum export loops the full 16 steps by default');
    env.sandbox.window.PerformanceControls.dials.length.on = false; // free the gene
    dm.phenotype.length = 8;
    assert(dm._effectiveLength() === 8, 'unlocked drum uses its own length gene');
    assert(dm.toMIDISequence().loopTicks === 8 * 24, 'unlocked drum export loops the gene length');
});
check('unlocking the Length override lets the length gene bound the loop', () => {
    const env = load();
    env.sandbox.window.PerformanceControls.dials.length.on = false; // free the gene (advanced users)
    const m = new env.classes.MelodyIndividual();
    const p = m.phenotype;
    for (let s = 0; s < 16; s++) p.grid[0][s] = 0.8;
    p.length = 8;
    const notes = m.getPhenotype().filter(n => n.pitch === p.scale[0]);
    assert(notes.length === 1 && notes[0].start === 0 && notes[0].steps === 8,
        'a full row reads as one 8-step note when the gene length is 8 and the override is off');
    const seq = m.toMIDISequence();
    assert(seq.loopTicks === 8 * (seq.ppq / 4), 'loopTicks = gene length × stepTicks when unlocked');
    assert(seq.notes.every(n => n.channel === 0), 'melody notes on channel 0 (MIDI ch 1)');
});
check('a grid edit folds into the genome and toggles the cell (like the drum machine)', () => {
    const m = new classes.MelodyIndividual();
    const was = m.cellOn(3, 5);
    m.setCellHit(3, 5, !was);
    assert(m.cellOn(3, 5) === !was, 'setCellHit should toggle the cell');
    // The edit is heritable: a fresh individual from the edited genome reproduces it.
    const child = new classes.MelodyIndividual(JSON.parse(JSON.stringify(m.representation.revive(m.genome))));
    assert(child.cellOn(3, 5) === !was, 'the edited cell should survive into a genome-built child');
});

// --- Unified step-sequencer playback (live MIDI else synth) ---
// Both DrumMachine and Melody: send live MIDI when framework.sharedMIDI has an output,
// else fall back to a synthesised buffer through sharedAudio.
console.log('\nUnified playback (live MIDI else synth):');
const seqTypes = ['DrumMachineIndividual', 'MelodyIndividual'];
check('no MIDI output → play through the synth (AudioModality) path', () => {
    const env = load();
    env.sandbox.window.framework.sharedMIDI.midiOutput = null;
    for (const name of seqTypes) {
        const ind = new env.classes[name]();
        ind.playMIDI();
        assert(env.sandbox.window.framework.sharedAudio.isActive === true, `${name} should use the synth path`);
        ind.stopMIDI();
        assert(env.sandbox.window.framework.sharedAudio.isActive === false, `${name} should stop the synth path`);
    }
});
check('rendered loop buffers end at zero (shared loop-seam declick, no click on repeat)', () => {
    const env = load();
    for (const name of seqTypes) {
        const ind = new env.classes[name]();
        // Force something loud right at the last step so the seam is exercised.
        const p = ind.phenotype;
        if (name === 'MelodyIndividual') { env.sandbox.window.PerformanceControls.dials.length.on = false; p.length = 8; p.swing = 0.5; p.grid[0][7] = 1.0; }
        else { p.grid[0][15] = 1.0; }
        const data = ind.renderToAudioBuffer().getChannelData(0);
        assert(Math.abs(data[data.length - 1]) < 1e-4, `${name} buffer must fade to ~0 at the loop seam (got ${data[data.length - 1]})`);
    }
});
check('velocity edits actually change the rendered loudness (not erased by RMS normalise)', () => {
    // Regression: the drum loop is RMS-normalised so tempo/density/drive don't
    // change loudness — but that must NOT erase velocity. Dragging every cell to
    // the floor used to leave the normalised output identical (nothing to hear);
    // the target is now scaled by the loop's average velocity, so it gets quieter.
    const env = load();
    const rms = (buf) => { let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i]; return Math.sqrt(s / buf.length); };
    const d = new env.classes.DrumMachineIndividual();
    for (let c = 0; c < 8; c++) for (let s = 0; s < 16; s++) if (d.cellOn(c, s)) d.setCellVel(c, s, 0);
    const lo = rms(d.renderToAudioBuffer().getChannelData(0));
    for (let c = 0; c < 8; c++) for (let s = 0; s < 16; s++) if (d.cellOn(c, s)) d.setCellVel(c, s, 1);
    const hi = rms(d.renderToAudioBuffer().getChannelData(0));
    assert(hi > lo * 1.8, `a full-velocity drum loop must be clearly louder than an all-floor one (floor ${lo.toFixed(4)} vs full ${hi.toFixed(4)})`);

    // And a single cell's velocity must reach the audible-velocity curve, with the
    // user's velocity dominant over the accent tilt.
    const d2 = new env.classes.DrumMachineIndividual();
    const on = (() => { for (let c = 0; c < 8; c++) for (let s = 0; s < 16; s++) if (d2.cellOn(c, s)) return { c, s }; })();
    d2.setCellVel(on.c, on.s, 0); const vLo = d2._velocity(d2.phenotype.grid[on.c][on.s], on.s);
    d2.setCellVel(on.c, on.s, 1); const vHi = d2._velocity(d2.phenotype.grid[on.c][on.s], on.s);
    assert(vHi - vLo > 0.25, `a full velocity drag on one cell must move audible velocity a lot (${vLo.toFixed(3)} → ${vHi.toFixed(3)})`);

    // Melody carries velocity into note amplitude (no accent, no normalise).
    const m = new env.classes.MelodyIndividual();
    assert(m._velocity(1.0) - m._velocity(0.35) > 60, 'melody floor→full must span a wide MIDI-velocity range');
});
check('every drum voice ends at zero (no mid-loop tail cliff, e.g. the kick ~step 3)', () => {
    const env = load();
    const voices = env.drumVoices(44100);
    assert(voices && voices.kick, 'drumVoices should expose the baked voices');
    for (const name of Object.keys(voices)) {
        const s = voices[name];
        // The exponential envelopes end at ~8–11%; AudioModality.declickTail must fade
        // each voice's tail to zero so it doesn't step to silence mid-loop and click.
        assert(Math.abs(s[s.length - 1]) < 1e-4, `voice "${name}" must end at ~0 (got ${s[s.length - 1]})`);
    }
});
check('MIDI output present → send live notes (and no synth buffer)', () => {
    const env = load();
    const sent = [];
    env.sandbox.window.framework.sharedMIDI.midiOutput = { send: (bytes) => sent.push(bytes) };
    for (const name of seqTypes) {
        const ind = new env.classes[name]();
        // Guarantee at least one note so the scheduler emits something.
        const p = ind.phenotype; p.length = 16; p.grid[0][0] = 0.9;
        ind.playMIDI();
        assert(env.sandbox.window.framework.sharedAudio.isActive === false, `${name} must NOT use the synth when MIDI is available`);
        ind.stopMIDI();
    }
    assert(sent.some(b => (b[0] & 0xf0) === 0x90), 'a note-on (0x9n) should have been sent to the MIDI output');
    assert(sent.some(b => (b[0] & 0xf0) === 0x80), 'a note-off (0x8n) should have been sent to the MIDI output');
});

// --- Image save: PNG metadata round-trip ---
// Saved PNGs embed {type, genome, ...} in an uncompressed iTXt chunk so an
// individual can be reproduced later. The chunk must read back byte-identically
// (incl. UTF-8 and nested genome data) and must be spliced in without breaking
// the PNG signature or the trailing IEND chunk.
console.log('\nImage save (PNG metadata round-trip):');
// The browser-global export services share one window; load them together so
// metaFor (ImageSave) is available to the WAV/MIDI writers, exactly as in the app.
const { ImageSave, ExportNaming, AudioExport, MidiExport } = (() => {
    const prev = global.window;
    const w = {};
    global.window = w;
    for (const f of ['../export/ExportNaming.js', '../export/ImageSave.js', '../export/AudioExport.js', '../export/MidiExport.js']) {
        delete require.cache[require.resolve(f)];
        require(f);
    }
    global.window = prev;
    return w;
})();
check('embedded metadata reads back identically (UTF-8 + nested genome)', () => {
    const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const iendType = new Uint8Array([73, 69, 78, 68]); // "IEND"
    const png = new Uint8Array([...sig, ...u32(0), ...iendType, ...u32(ImageSave.crc32(iendType))]);

    const meta = { app: 'Anemone', type: 'AnemoneIndividual', genome: [1, 2, 'x', { a: 3 }], note: 'café→π' };
    const out = ImageSave.insertChunk(png, ImageSave.buildITxtChunk('anemone', JSON.stringify(meta)));

    assert(JSON.stringify(ImageSave.readMetadata(out)) === JSON.stringify(meta), 'metadata did not round-trip');
    assert(sig.every((b, i) => out[i] === b), 'PNG signature corrupted');
    assert(String.fromCharCode(...out.slice(-8, -4)) === 'IEND', 'IEND must remain last chunk');
});
check('ExportNaming builds a type-stemmed, timestamped filename', () => {
    assert(ExportNaming.stem('SuperShape3DIndividual') === 'supershape3d',
        'stem strips the Individual suffix and lowercases');
    const name = ExportNaming.filename({ constructor: { name: 'DrumMachineIndividual' } }, 'mid');
    assert(/^anemone-drummachine-[\dT-]+\.mid$/.test(name), `unexpected filename: ${name}`);
});
check('phenotype signature is stable and discriminates', () => {
    const a = new classes.PatternIndividual();
    assert(ImageSave.phenotypeSignature(a) === ImageSave.phenotypeSignature(a), 'signature must be stable');
    let differ = 0;
    for (let i = 0; i < 5; i++) {
        const b = new classes.PatternIndividual();
        if (ImageSave.phenotypeSignature(a) !== ImageSave.phenotypeSignature(b)) differ++;
    }
    assert(differ > 0, 'distinct individuals should usually get distinct signatures');
});
// Load = reconstruct from the saved genome + verify via signature. All PTO-backed
// types (including grammar individuals) round-trip through serialisation now that
// generators use rnd.randint (primitive) instead of rnd.choice (production array)
// for production selection, avoiding the upstream PTO identity-compare bug.
check('fixed-structure individuals reproduce after a genome round-trip (load works)', () => {
    let ok = 0;
    for (let i = 0; i < 30; i++) {
        const orig = new classes.PatternIndividual();
        const sig = ImageSave.phenotypeSignature(orig);
        const recon = new classes.PatternIndividual(JSON.parse(JSON.stringify(orig.genome)));
        if (ImageSave.phenotypeSignature(recon) === sig) ok++;
    }
    assert(ok === 30, `expected all 30 to round-trip, got ${ok}`);
});
// A loaded individual carries a serialised "dead" trace; the loader revives it
// so the next evolve doesn't crash on the missing Dist operators. Mirror that
// revive step and confirm mutate/crossover work (and the phenotype is intact).
check('revived genome reproduces and can still evolve (no dead-trace crash)', () => {
    const orig = new classes.PatternIndividual();
    const sig = ImageSave.phenotypeSignature(orig);
    const recon = new classes.PatternIndividual(JSON.parse(JSON.stringify(orig.genome)));

    // Dead trace must throw on crossover (the bug we're guarding against).
    let deadThrew = false;
    try { recon.crossover(new classes.PatternIndividual()); } catch (e) { deadThrew = true; }
    assert(deadThrew, 'expected the un-revived (dead) trace to throw on crossover');

    // Revive exactly as the loader does, then it must evolve without throwing.
    recon.genome = recon.representation.revive(recon.genome);
    assert(ImageSave.phenotypeSignature(recon) === sig, 'revive must preserve the phenotype');
    recon.mutate(0.3);
    const [a, b] = recon.crossover(new classes.PatternIndividual());
    assert(a instanceof classes.PatternIndividual && b instanceof classes.PatternIndividual,
        'revived individual should crossover into valid children');
});
check('grammar individuals round-trip through JSON after rnd.randint fix (load works)', () => {
    let ok = 0;
    for (let i = 0; i < 30; i++) {
        const orig = new classes.PatternGrammarIndividual();
        const sig = ImageSave.phenotypeSignature(orig);
        const recon = new classes.PatternGrammarIndividual(JSON.parse(JSON.stringify(orig.genome)));
        if (ImageSave.phenotypeSignature(recon) === sig) ok++;
    }
    assert(ok === 30, `expected all 30 grammar individuals to round-trip, got ${ok}`);
});

// --- WAV / MIDI export metadata + reconstruct ---
// WAV and MIDI exports carry the same {type, genome, phenotype, phenoSig}
// provenance the PNG does (metaFor), so a saved audio file can be reconstructed
// the same way a saved PNG is. WAV puts it in a custom RIFF 'anmn' chunk; MIDI in
// an SMF sequencer-specific meta event (FF 7F).
console.log('\nAudio/MIDI export metadata:');
check('metaFor embeds the expressed phenotype alongside the genome', () => {
    const ind = new classes.GridIndividual();
    const meta = ImageSave.metaFor(ind);
    assert(meta.genome != null && meta.phenoSig != null, 'genome + phenoSig present');
    assert(meta.phenotype !== undefined, 'phenotype present');
    assert(JSON.stringify(meta.phenotype) === JSON.stringify(ind.phenotype),
        'phenotype must be the expressed value');
});
check('reconstruct: a signature mismatch is unfaithful', () => {
    const C = classes.CatIndividual, meta = ImageSave.metaFor(new C());
    assert(ImageSave.reconstruct(meta, C).faithful === true, 'a fresh save reproduces');
    assert(ImageSave.reconstruct({ ...meta, phenoSig: 'deadbeef' }, C).faithful === false, 'mismatch → false');
});
check('WAV carries provenance in an anmn chunk and still frames as RIFF', () => {
    const buf = { numberOfChannels: 1, sampleRate: 44100, length: 3,
        getChannelData: () => new Float32Array([0, 0.5, -0.5]) };
    const metaJson = JSON.stringify({ app: 'Anemone', type: 'X', n: 'café→π' }); // odd byte length → pad
    const wav = new Uint8Array(AudioExport.encodeWAV(buf, metaJson));
    const riffSize = new DataView(wav.buffer).getUint32(4, true);
    assert(riffSize + 8 === wav.length, 'RIFF size field must include the anmn chunk');
    assert(JSON.stringify(AudioExport.readMetadata(wav)) === metaJson, 'anmn metadata did not round-trip');
    assert(AudioExport.readMetadata(new Uint8Array(AudioExport.encodeWAV(buf))) === null,
        'a plain WAV (no metadata) reads back null');
});
// A strict SMF reader: consumes exactly the `ntracks` MTrk chunks the header
// declares (as any DAW does), parsing note events, then records any TRAILING
// top-level chunks (our metadata lives in a non-MTrk "anmn" chunk that a DAW
// skips). Proves the notes are a clean track and the metadata is outside it.
function parseSMF(smf) {
    const view = new DataView(smf.buffer, smf.byteOffset, smf.byteLength);
    const tag = o => String.fromCharCode(smf[o], smf[o + 1], smf[o + 2], smf[o + 3]);
    if (tag(0) !== 'MThd') throw new Error('not an SMF');
    const out = { format: view.getUint16(8), ntrk: view.getUint16(10), tracks: [], trailing: [] };
    let cur = 8 + view.getUint32(4);
    for (let t = 0; t < out.ntrk; t++) {
        if (tag(cur) !== 'MTrk') throw new Error('expected MTrk at ' + cur);
        const end = cur + 8 + view.getUint32(cur + 4);
        let p = cur + 8, running = 0, noteOns = 0, outOfRange = 0, evs = 0;
        const vlq = () => { let v = 0, b; do { b = smf[p++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; };
        while (p < end && evs < 1e6) {
            vlq(); // delta
            let s = smf[p]; if (s & 0x80) p++; else s = running;
            if (s === 0xff) { running = 0; const type = smf[p++]; const len = vlq(); p += len; if (type === 0x2f) break; }
            else if (s === 0xf0 || s === 0xf7) { running = 0; p += vlq(); }
            else { running = s; const hi = s & 0xf0; const nb = (hi === 0xc0 || hi === 0xd0) ? 1 : 2; if (hi === 0x90) { noteOns++; if (smf[p] > 127 || smf[p + 1] > 127) outOfRange++; } p += nb; }
            evs++;
        }
        out.tracks.push({ noteOns, outOfRange, landed: p === end });
        cur = end;
    }
    // Trailing (non-track) chunks — where the Anemone metadata lives, ignored by DAWs.
    while (cur + 8 <= smf.length) { out.trailing.push({ type: tag(cur), len: view.getUint32(cur + 4) }); cur += 8 + view.getUint32(cur + 4); }
    out.consumedAll = cur === smf.length;
    return out;
}
check('MIDI keeps its metadata in a non-track chunk that DAWs ignore', () => {
    const seq = { bpm: 128, ppq: 96, notes: [
        { pitch: 36, velocity: 100, start: 0, duration: 24, channel: 9 },
        { pitch: 38, velocity: 90, start: 48, duration: 24, channel: 9 },
    ] };
    const metaJson = JSON.stringify({ app: 'Anemone', type: 'DrumMachineIndividual', n: 'π' });
    const p = parseSMF(MidiExport.buildSMF(seq, metaJson));
    assert(p.format === 0 && p.ntrk === 1, 'format 0, a single note track');
    assert(p.tracks[0].noteOns === seq.notes.length && p.tracks[0].landed, 'the track holds all notes and frames cleanly');
    assert(p.trailing.length === 1 && p.trailing[0].type === 'anmn', 'metadata is a trailing non-MTrk "anmn" chunk');
    assert(p.consumedAll, 'all bytes accounted for');
    assert(JSON.stringify(MidiExport.readMetadata(MidiExport.buildSMF(seq, metaJson))) === metaJson,
        'metadata round-trips');
    assert(parseSMF(MidiExport.buildSMF(seq, null)).trailing.length === 0, 'no metadata chunk when none embedded');
});
check('notes stay clean even with a large (34KB-ish) metadata blob — the Logic bug', () => {
    // A real drum-machine genome serialises to tens of KB. Kept OUT of the track
    // (an in-track meta event that big made Logic/GB mis-parse the track), so the
    // note track stays clean and the blob is an ignorable trailing chunk.
    const dm = new classes.DrumMachineIndividual();
    const p = parseSMF(MidiExport.buildSMF(dm.toMIDISequence(), JSON.stringify(ImageSave.metaFor(dm))));
    assert(p.tracks[0].noteOns > 0 && p.tracks[0].outOfRange === 0 && p.tracks[0].landed,
        'note track has the loop and zero out-of-range events');
    assert(p.trailing.some(c => c.type === 'anmn'), 'the big blob sits outside the track');
});
check('DrumMachine + Melody produce valid MIDI sequences on the right channels', () => {
    const dseq = new classes.DrumMachineIndividual().toMIDISequence();
    assert(dseq.notes.length > 0 && dseq.notes.every(n => n.channel === 9), 'drums on GM channel 9');
    assert(dseq.notes.every(n => n.velocity >= 1 && n.velocity <= 127 && n.pitch >= 0 && n.pitch <= 127),
        'drum notes in range');
    const mseq = new classes.MelodyIndividual().toMIDISequence();
    assert(mseq.notes.every(n => n.channel === 0), 'melody on channel 0');
    const mp = parseSMF(MidiExport.buildSMF(mseq, null));
    assert(mp.tracks[0].noteOns === mseq.notes.length, 'melody note track holds all the notes');
});
check('a saved MIDI reconstructs the same individual (the load path)', () => {
    const orig = new classes.MelodyIndividual();          // fixed-structure ⇒ round-trips
    const meta = ImageSave.metaFor(orig);
    const smf = MidiExport.buildSMF(orig.toMIDISequence(), JSON.stringify(meta));
    const read = MidiExport.readMetadata(smf);
    assert(read && read.type === 'MelodyIndividual', 'type recovered from the file');
    const recon = new classes.MelodyIndividual(JSON.parse(JSON.stringify(read.genome)));
    assert(ImageSave.phenotypeSignature(recon) === meta.phenoSig,
        'reconstructed phenotype must match the saved signature');
});
check('a saved MIDI reconstructs a VARIABLE-structure genome too (revive)', () => {
    // Melody's trace has a fixed shape; a Leeuwenberg code's does not, and a
    // JSON round trip leaves its entries as plain objects with no Dist
    // operators. They still express, so the reconstruction must match — and the
    // load path's revive() is what makes the result evolvable again.
    let orig = new classes.SITMusicIndividual();
    for (let i = 0; i < 200 && !orig.validate(); i++) orig = new classes.SITMusicIndividual();
    const meta = ImageSave.metaFor(orig);
    const read = MidiExport.readMetadata(MidiExport.buildSMF(orig.toMIDISequence(), JSON.stringify(meta)));
    assert(read && read.type === 'SITMusicIndividual', 'type recovered from the file');
    const recon = new classes.SITMusicIndividual(JSON.parse(JSON.stringify(read.genome)));
    assert(ImageSave.phenotypeSignature(recon) === meta.phenoSig,
        'reconstructed phenotype must match the saved signature');
    recon.genome = recon.representation.revive(recon.genome);
    recon.mutate(0.1);                                    // must not throw on a revived trace
});
check('a saved WAV reconstructs the same individual (the load path)', () => {
    const orig = new classes.DrumMachineIndividual();     // fixed-structure ⇒ round-trips
    const meta = ImageSave.metaFor(orig);
    const buf = { numberOfChannels: 1, sampleRate: 44100, length: 2, getChannelData: () => new Float32Array([0, 0]) };
    const wav = new Uint8Array(AudioExport.encodeWAV(buf, JSON.stringify(meta)));
    const read = AudioExport.readMetadata(wav);
    assert(read && read.type === 'DrumMachineIndividual', 'type recovered from the WAV');
    const recon = new classes.DrumMachineIndividual(JSON.parse(JSON.stringify(read.genome)));
    assert(ImageSave.phenotypeSignature(recon) === meta.phenoSig,
        'reconstructed phenotype must match the saved signature');
});
check('MelodyIndividual opts out of PNG save (MIDI-only)', () => {
    assert(new classes.MelodyIndividual().usesImageSave() === false, 'Melody should not offer PNG save');
    assert(new classes.GridIndividual().usesImageSave() === true, 'other types still save PNG by default');
});

// --- MIDI Clock Sync (window.MIDISync) ---
// Lets an external DAW (GarageBand/Logic sending Beat Clock over the same IAC bus
// Anemone's note output uses) drive tempo/phase for the step sequencers, and the
// evaluation cadence for the mouse/EEG DAG individuals. Each check uses a fresh
// load() since MIDISync is stateful (enabled/running/bpm) singleton, like the
// shared-modality checks above.
// --- Share links ---
// A share link is the type's deep link plus a payload carrying the genome and
// the settings that change what the sender saw/heard. Every registered type must
// survive the round trip (encode → decode → ImageSave.reconstruct) unchanged and
// come back as a LIVE trace the operators accept — otherwise sharing that type
// silently sends the recipient something else, or crashes their first evolve.
console.log('\nShare links:');
const ShareLink = (() => {
    const prev = global.window;
    global.window = Object.assign({}, { ImageSave, PerformanceControls: sandbox.window.PerformanceControls });
    const f = '../export/ShareLink.js';
    delete require.cache[require.resolve(f)];
    require(f);
    const w = global.window;
    global.window = prev;
    w.ShareLink._window = w; // the module reads window.* at call time; tests swap it in
    return w.ShareLink;
})();
async function withShareWindow(fn) {
    const prev = global.window;
    global.window = ShareLink._window;
    try { return await fn(); } finally { global.window = prev; }
}
for (const name of INDIVIDUAL_CLASSES) {
    checkAsync(`${name} survives a share-link round trip and can still evolve`, () => withShareWindow(async () => {
        const C = classes[name];
        const orig = new C();
        const payload = await ShareLink.encode(orig, sandbox.window.framework);
        assert(/^1[A-Za-z0-9_-]+$/.test(payload), 'payload must be format 1 + base64url (URL-safe)');
        const meta = await ShareLink.decode(payload);
        assert(meta.type === name, `type ${meta.type} came back for ${name}`);
        const { individual, faithful } = ImageSave.reconstruct(meta, C);
        assert(faithful, 'reconstructed phenotype signature must match the shared one');
        individual.mutate(0.3);
        const [a] = individual.crossover(new C());
        assert(a instanceof C, 'a shared individual must crossover into valid children');
    }));
}
checkAsync('a step sequencer link stays a practical length (deflated)', () => withShareWindow(async () => {
    const payload = await ShareLink.encode(new classes.DrumMachineIndividual(), sandbox.window.framework);
    assert(payload.length < 8000, `drum link payload is ${payload.length} chars`);
}));
checkAsync('share links carry palette + declared dials, and applying them is validated', () => withShareWindow(async () => {
    const pc = ShareLink._window.PerformanceControls;
    const saved = JSON.parse(JSON.stringify(pc.dials));
    try {
        const fw = { settings: { colorPalette: 'magma' } };
        pc.dials.bpm.on = true; pc.dials.bpm.value = 97;
        const melody = new classes.MelodyIndividual();
        const meta = await ShareLink.decode(await ShareLink.encode(melody, fw));
        const declared = melody.performanceDials();
        assert(JSON.stringify(Object.keys(meta.settings.dials)) === JSON.stringify(declared),
            'only the dials the type declares travel');
        assert(meta.settings.dials.bpm.on === true && meta.settings.dials.bpm.value === 97, 'locked tempo travels');
        if (melody.usesColorPalette()) assert(meta.settings.palette === 'magma', 'palette travels');

        pc.dials.bpm.on = false; pc.dials.bpm.value = 120;
        const target = { settings: { colorPalette: 'viridis' } };
        ShareLink.applySettings(meta.settings, target);
        assert(pc.dials.bpm.on === true && pc.dials.bpm.value === 97, 'dials applied on arrival');
        ShareLink.applySettings({ dials: { bpm: { on: true, value: 1e9 } }, palette: 42 }, target);
        assert(pc.dials.bpm.value === pc.dials.bpm.max, 'an out-of-range dial is clamped');
        assert(target.settings.colorPalette !== 42, 'a non-string palette is ignored');
    } finally {
        for (const k of Object.keys(saved)) Object.assign(pc.dials[k], { on: saved[k].on, value: saved[k].value });
    }
}));
checkAsync('a file fingerprint is the SHA-256 prefix of its bytes', async () => {
    // FIPS 180-2 test vector: SHA-256("abc") = ba7816bf…
    assert(await ShareLink.fingerprint(new TextEncoder().encode('abc')) === 'ba7816bf', 'SHA-256 prefix mismatch');
});
checkAsync('a user photo travels as its name + fingerprint, never its pixels', () => withShareWindow(async () => {
    const w = ShareLink._window;
    const prevPhoto = w.Photo;
    w.Photo = { hasImage: () => true, name: () => 'beach.jpg', fingerprint: () => 'ba7816bf' };
    try {
        const meta = await ShareLink.decode(await ShareLink.encode(new classes.PhotoFilterIndividual(), sandbox.window.framework));
        assert(JSON.stringify(meta.settings.photo) === JSON.stringify({ name: 'beach.jpg', fp: 'ba7816bf' }),
            `photo hint was ${JSON.stringify(meta.settings.photo)}`);
        const grid = await ShareLink.decode(await ShareLink.encode(new classes.GridIndividual(), sandbox.window.framework));
        assert(!grid.settings.photo, 'a type that does not use the photo must not name it');
    } finally {
        w.Photo = prevPhoto;
    }
}));
checkAsync('a damaged or foreign payload is rejected, not half-loaded', () => withShareWindow(async () => {
    for (const bad of ['', '9abc', '1!!!!', '1' + Buffer.from('not deflate').toString('base64url')]) {
        let threw = false;
        try { await ShareLink.decode(bad); } catch (e) { threw = true; }
        assert(threw, `payload ${JSON.stringify(bad)} should be rejected`);
    }
}));
check('a share link seeds a family: the shared individual plus mutants of it', () => {
    const ea = new env0.EvolutionaryAlgorithm(classes.GridIndividual, 16);
    const shared = new classes.GridIndividual();
    const historyLength = ea.history.length;
    ea.seed(shared, { family: true });
    assert(ea.population[0] === shared, 'the shared individual is in slot 0');
    assert(!shared.selected, 'it is not liked — that stays the recipient\'s call');
    const sig = ImageSave.phenotypeSignature(shared);
    const near = ea.population.slice(1).filter(ind => ind instanceof classes.GridIndividual);
    assert(near.length === 15, 'every other slot is filled with the same type');
    assert(near.some(ind => ImageSave.phenotypeSignature(ind) !== sig), 'the relatives are mutants, not copies');
    // Mutants of a 64-bit grid differ from it in few cells; random grids in ~half.
    const dist = (ind) => shared.phenotype.reduce((n, b, i) => n + (b !== ind.phenotype[i] ? 1 : 0), 0);
    const meanDist = near.reduce((n, ind) => n + dist(ind), 0) / near.length;
    assert(meanDist < 20, `relatives should resemble the shared grid (mean Hamming ${meanDist.toFixed(1)})`);
    assert(ea.history.length === historyLength, 'generation 0 is rewritten, not appended');
});

console.log('\nMIDI Clock Sync:');
check('usesMIDISync() only on step sequencers and mouse/EEG DAG individuals', () => {
    const env = load();
    for (const name of ['DrumMachineIndividual', 'MelodyIndividual', 'MouseMusicIndividual',
        'EEGSonificationIndividual', 'SITMusicIndividual']) {
        assert(new env.classes[name]().usesMIDISync() === true, `${name} should opt into MIDI sync`);
    }
    assert(new env.classes.GridIndividual().usesMIDISync() === false, 'a non-sound type should not opt in');
});
check('ignores Start/Clock messages while disabled (default)', () => {
    const env = load();
    const sync = env.sandbox.window.MIDISync;
    sync.handleMessage([0xFA], 0);
    sync.handleMessage([0xF8], 20);
    assert(sync.running === false && sync.bpm === null, 'disabled sync should not track any state');
    assert(sync.active === false, 'inactive while disabled');
});
check('estimates BPM from a run of Beat Clock pulses (24 ppqn)', () => {
    const env = load();
    const sync = env.sandbox.window.MIDISync;
    sync.enabled = true;
    sync.handleMessage([0xFA], 0); // Start
    const tickMs = 60000 / 120 / 24; // 120 BPM
    for (let i = 1; i <= 48; i++) sync.handleMessage([0xF8], i * tickMs);
    assert(sync.running === true, 'Start should mark the transport running');
    assert(Math.abs(sync.bpm - 120) < 0.5, `expected ~120 BPM, got ${sync.bpm}`);
    assert(sync.active === true, 'active once enabled + running + a recent tick');
});
check('Stop clears running (and so active)', () => {
    const env = load();
    const sync = env.sandbox.window.MIDISync;
    sync.enabled = true;
    sync.handleMessage([0xFA], 0);
    const tickMs = 60000 / 100 / 24;
    for (let i = 1; i <= 30; i++) sync.handleMessage([0xF8], i * tickMs);
    assert(sync.active === true, 'active while ticking');
    sync.handleMessage([0xFC], 9999); // Stop
    assert(sync.running === false, 'Stop should clear running');
    assert(sync.active === false, 'inactive after Stop');
});
check('PerformanceControls.apply() overrides bpm from an active sync, bypassing a locked bpm dial', () => {
    const env = load();
    const sync = env.sandbox.window.MIDISync;
    const pc = env.sandbox.window.PerformanceControls;
    sync.enabled = true;
    sync.handleMessage([0xFA], 0);
    const tickMs = 60000 / 140 / 24;
    for (let i = 1; i <= 30; i++) sync.handleMessage([0xF8], i * tickMs);
    pc.dials.bpm.on = true; pc.dials.bpm.value = 90; // a manually-locked tempo dial
    const out = pc.apply({ bpm: 70, swing: 0.1 });
    assert(Math.abs(out.bpm - 140) < 0.5, `synced bpm should win over the locked dial (90), got ${out.bpm}`);
});
check('Transport.phase() locks to the sync epoch (last Start/Continue) while active', () => {
    const env = load();
    const sync = env.sandbox.window.MIDISync;
    const transport = env.sandbox.window.Transport;
    sync.enabled = true;
    sync.handleMessage([0xFA], 1000); // Start at t=1000ms -> epoch = 1s
    const tickMs = 60000 / 120 / 24;
    for (let i = 1; i <= 30; i++) sync.handleMessage([0xF8], 1000 + i * tickMs);
    assert(sync.active === true, 'sync should be active for the phase test');
    // performance.now() is stubbed to 0, so phase = (0 - epoch) mod barLen, wrapped positive.
    assert(transport.phase(4) === 3, `expected phase 3 (barLen 4, epoch 1s, now 0s), got ${transport.phase(4)}`);
});
check('MIDIModality.start() paces the DAG-callback loop to the synced BPM (16th-note interval)', () => {
    const env = load();
    const sync = env.sandbox.window.MIDISync;
    sync.enabled = true;
    sync.handleMessage([0xFA], 0);
    const tickMs = 60000 / 120 / 24; // 120 BPM
    for (let i = 1; i <= 30; i++) sync.handleMessage([0xF8], i * tickMs);
    assert(sync.active === true, 'sync must be active for this test');

    let capturedInterval = null;
    env.sandbox.setTimeout = (fn, ms) => { capturedInterval = ms; return 0; };

    const midi = new env.MIDIModality();
    let calls = 0;
    midi.start(() => { calls++; }, 100);
    assert(calls === 1, 'the first tick should fire immediately');
    assert(Math.abs(capturedInterval - (60000 / 120 / 4)) < 1e-6,
        `expected a 16th-note interval at 120 BPM (125ms), got ${capturedInterval}`);
    midi.stop();
});

// --- EEG over OSC (services/OSCInput.js, scripts/lib/osc.js, EEGSonificationIndividual) ---
console.log('\nEEG over OSC:');
{
    const osc = require('../scripts/lib/osc.js');
    const N = osc.EEG_INPUTS.length;
    const powersAt = (k) => osc.EEG_INPUTS.map((_, i) => 0.5 + 0.1 * i + 0.2 * Math.sin(k * (i + 1)));
    // A fresh service with a hand-driven clock, fed one window per 500 ms, as the
    // sender emits it: 12 one-float messages in a burst.
    const setup = () => {
        const env = load();
        const input = env.sandbox.window.OSCInput;
        const clock = { t: 1000 };
        input._now = () => clock.t;
        input.enabled = input.connected = true;
        const deliver = (bufs) => bufs.forEach(b => input.handleMessage(osc.decode(b)));
        const send = (powers) => { clock.t += 500; deliver(osc.bandpowerMessages(powers)); };
        return { env, input, clock, send, deliver };
    };
    const NANS = new Array(N).fill(NaN);

    check('a window is 12 one-float messages on the agreed addresses, and survives a bundle', () => {
        const bufs = osc.bandpowerMessages(powersAt(1));
        assert(bufs.map(b => osc.decode(b).address).join() === [
            'TP9', 'AF7', 'AF8', 'TP10'].flatMap(e => ['theta', 'alpha', 'beta'].map(b => `/eeg/power/${e}/${b}`)).join(),
            'addresses or their order changed');
        const size = (b) => { const s = Buffer.alloc(4); s.writeInt32BE(b.length); return s; };
        const bundle = Buffer.concat([Buffer.from('#bundle\0'), Buffer.alloc(8), ...bufs.flatMap(b => [size(b), b])]);
        const parts = osc.unbundle(bundle).map(osc.decode);
        assert(parts.length === N, `bundle split into ${parts.length}`);
        parts.forEach((m, i) => assert(m.types === 'f' && Math.abs(m.args[0] - powersAt(1)[i]) < 1e-6, `message ${i} differs`));
    });
    check('each address drives its own input, whatever order the burst arrives in', () => {
        const { input, clock, send, deliver } = setup();
        for (let k = 1; k <= 40; k++) send(powersAt(0));
        const bumped = powersAt(0);
        bumped[4] += 1;                                        // AF7 alpha
        clock.t += 500;
        deliver(osc.bandpowerMessages(bumped).reverse());
        assert(input.received === 41 && input.incomplete === 0, `${input.received} windows, ${input.incomplete} incomplete`);
        clock.t += 500;
        const f = input.sample().features;
        assert(f.length === N && f[4] > 0.9, `AF7 alpha should jump, got ${f[4]}`);
        assert(f.every((v, i) => i === 4 || Math.abs(v) < 0.01), 'only AF7 alpha should move');
    });
    check('a window that loses a message is dropped, and the next one still assembles', () => {
        const { input, clock, send, deliver } = setup();
        for (let k = 1; k <= 10; k++) send(powersAt(k));
        clock.t += 500;
        const held = JSON.stringify(input.sample());
        deliver(osc.bandpowerMessages(powersAt(99)).filter((_, i) => i !== 5));     // lost AF7 beta
        send(powersAt(11));                                    // a repeat of TP9 theta: drop the partial
        assert(input.incomplete === 1 && input.received === 11, `${input.received} / ${input.incomplete}`);
        clock.t += 500;
        deliver(osc.bandpowerMessages(powersAt(99)).slice(0, 6));                   // half a window...
        clock.t += 400;
        deliver(osc.bandpowerMessages(powersAt(12)).slice(6));                      // ...and the other half, late
        assert(input.incomplete === 2 && input.received === 11, 'a window was pieced together from two');
        assert(held !== JSON.stringify(input.sample()), 'window 11 should have counted');
    });
    check('rejected (NaN) windows are held through and never touch the baseline', () => {
        const { input, clock, send } = setup();
        for (let k = 1; k <= 10; k++) send(powersAt(k));
        clock.t += 500;
        const held = JSON.stringify(input.sample()), stats = JSON.stringify(input._stats);
        send(NANS);
        const oneBad = powersAt(11);
        oneBad[7] = NaN;
        send(oneBad);
        clock.t -= 500;
        assert(JSON.stringify(input.sample()) === held, 'the last good sample should be held');
        assert(JSON.stringify(input._stats) === stats, 'a rejected window changed the baseline');
        assert(input.rejected === 2 && input.received === 12, 'counts are wrong');
        send(powersAt(14));
        assert(input.sample().features.every(Number.isFinite), 'should recover');
    });
    check('a lost signal, or endless rejections, ends in null rather than a held drone', () => {
        const a = setup();
        a.send(powersAt(1));
        a.clock.t += 4000;
        assert(a.input.sample() === null && /lost/.test(a.input.status()), a.input.status());
        const b = setup();
        b.send(powersAt(1));
        for (let k = 2; k <= 25; k++) b.send(NANS);
        assert(b.input.sample() === null && /No valid/.test(b.input.status()), b.input.status());
    });
    check('values glide to a new reading over one update interval', () => {
        const { input, clock, send } = setup();
        for (let k = 1; k <= 10; k++) send(powersAt(k));
        const start = input.sample().features[0];
        clock.t += 250;
        const mid = input.sample().features[0];
        clock.t += 250;
        const end = input.sample().features[0];
        assert(Math.abs(mid - (start + end) / 2) < 1e-9 && start !== end, `${start} ${mid} ${end}`);
    });
    check('an unexpected address or argument count is reported, not consumed', () => {
        const { input } = setup();
        input.handleMessage({ address: '/eeg/power/TP9/delta', args: [0.5] });
        assert(/unexpected address/.test(input.status()), input.status());
        input.handleMessage({ address: '/eeg/power/TP9/theta', args: [1, 0.5] });
        assert(/expected 1 argument/.test(input.status()) && input._parts.size === 0, input.status());
    });
    check('EEG individuals: silent without a signal, sounding with one', () => {
        const { env, clock, send } = setup();
        const notes = [];
        env.sandbox.window.framework.sharedMIDI.sendNote = (pitch, vel) => notes.push([pitch, vel]);
        const inds = Array.from({ length: 30 }, () => new env.classes.EEGSonificationIndividual());
        inds.forEach(ind => { ind.wiredDAG(); for (let i = 0; i < 50; i++) ind.evaluateDAG(); });
        assert(notes.length === 0, 'played without a signal');
        let sounding = 0;
        for (const ind of inds) {
            const before = notes.length;
            for (let k = 1; k <= 60; k++) {
                send(powersAt(k));
                for (let j = 0; j < 5; j++) { ind.evaluateDAG(); clock.t += 100; }
                clock.t -= 500;
            }
            if (notes.length > before) sounding++;
            ind.visualize(env.makeCanvas(128, 128));
        }
        assert(notes.every(([p, v]) => Number.isFinite(p) && Number.isFinite(v)), 'non-finite note');
        assert(sounding >= 24, `only ${sounding} of 30 made a sound in 30 s`);
    });
    check('stopping one EEG individual leaves another one playing', () => {
        const { env } = setup();
        const E = env.classes.EEGSonificationIndividual, a = new E(), b = new E();
        a.playMIDI();
        b.stopMIDI();
        assert(a.midiModality.isRunning && a.playheadFraction() === 0, 'a should still be playing');
        a.stopMIDI();
        assert(!a.midiModality.isRunning && a.playheadFraction() === null, 'a should have stopped');
    });
}

(async () => {
    if (asyncChecks.length) console.log('\nAsync checks:');
    for (const { name, fn } of asyncChecks) {
        try {
            await fn();
            passed++;
            console.log(`  ✓ ${name}`);
        } catch (e) {
            failed++;
            failures.push(`${name}: ${e.message}`);
            console.log(`  ✗ ${name} — ${e.message}`);
        }
    }

    // --- Summary ---
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed > 0) {
        console.log('\nFailures:');
        failures.forEach(f => console.log('  - ' + f));
        process.exit(1);
    }
})();
