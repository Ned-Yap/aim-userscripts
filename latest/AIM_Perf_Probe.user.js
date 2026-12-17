// ==UserScript==
// @name         Latest - AIM Perf Probe
// @namespace    http://tampermonkey.net/
// @version      0.2
// @updateURL    https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/latest/AIM_Perf_Probe.user.js
// @downloadURL  https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/latest/AIM_Perf_Probe.user.js
// @description  Dev tool. Measures which userscript (and which callback) is slowing the page, live, and hands the answer to whoever asks through window.__aimPerf. No UI, no hotkeys. Does nothing until armed (__aimPerf.arm()); armed, it times every timer / observer / listener callback and tags it with the script that registered it.
// @author       Payden
// @match        *://percepto.app/*
// @match        *://qa.percepto.app/*
// @match        https://percepto.app/static/dist/react-pages/*
// @match        https://qa.percepto.app/static/dist/react-pages/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      raw.githubusercontent.com
// @run-at       document-start
// ==/UserScript==

// AIM Perf Probe
// ==============
// What it does: when ARMED, wraps setTimeout / setInterval / requestAnimationFrame / MutationObserver /
//               ResizeObserver / IntersectionObserver / addEventListener / BroadcastChannel.onmessage in
//               every frame, times each callback, and bills it to the script that registered it (read
//               from the call stack). Always: records slow frames (> 50 ms) so the report can say how
//               much slow time the timed callbacks explain. Optional: DOM-mutation counts + frame rate.
//               Not armed = no wrapping at all. Arming is a localStorage flag + reload, so it is per
//               browser and survives until disarm() or sign-out.
//               Put this script FIRST in the Tampermonkey list so it wraps before the others register.
// Hotkeys:      none.
// Log tag:      [AIM PERF]
//
// How to drive it (from the page console or an automation tool running JS in the page):
//   __aimPerf.arm()                        turn callback timing on (reloads the page). disarm() turns it off.
//   __aimPerf.start({ mutations: true })   begin a measured window
//   ...use the page...
//   __aimPerf.report()                     JSON string: time per script / function for that window
//   __aimPerf.report({ sinceLoad: true })  same, for everything since the page loaded
//   __aimPerf.source('AIM Map Styler', 'fnName')   fetch that function's code; read it with __aimPerf.out()
//   __aimPerf.stop()                       end the window, remove the mutation counters
//   __aimPerf.health()                     "did anything break?" - which scripts answered, which of our page elements and
//                                          globals exist, errors since load, compared with the saved known-good state for
//                                          this kind of page. Takes ~1.5 s; read the answer with __aimPerf.out()
//   __aimPerf.healthSave()                 save the current state of this page as known-good (also ~1.5 s, then out())
//   __aimPerf.help()
// If the caller cannot see page globals, the same commands work through the DOM:
//   document.documentElement.setAttribute('data-aim-perf-cmd', 'report');   // or arm / disarm / start / stop / sinceLoad / health / healthSave
//   document.dispatchEvent(new Event('aim-perf'));
//   document.getElementById('aim-perf-out').textContent                      // the answer

(function() {
    'use strict';

    const TAG = '[AIM PERF]';
    const SCRIPT_VERSION = '0.2';
    const ARM_KEY = 'aim-perf-armed';
    const IS_TOP = window === window.top;
    const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

    function log(...a) { console.log(TAG, ...a); }
    function warn(...a) { console.warn(TAG, ...a); }

    function ownerOf(url) {
        if (!url) return '(no source)';
        if (url.includes('userscript.html') && url.includes('name=')) {
            const m = url.match(/[?&]name=([^&#]*)/);
            let name = m ? m[1] : '';
            try { name = decodeURIComponent(name); } catch (e) { warn('could not decode script name', name, e); }
            return 'US: ' + (name.replace(/\.user\.js$/, '').trim() || '(unnamed)');
        }
        const ext = url.match(/^(?:chrome|moz)-extension:\/\/([^/]+)\/([^?#]*)/);
        if (ext) return 'ext: ' + ext[1].slice(0, 8) + '/' + (ext[2].split('/').pop() || '?');
        const web = url.match(/^https?:\/\/([^/]+)\/?([^?#]*)/);
        if (web) return 'page: ' + web[1] + '/' + (web[2].split('/').pop() || '(document)');
        return 'other: ' + url.slice(0, 48);
    }

    let armed = false;
    try { armed = localStorage.getItem(ARM_KEY) === '1'; } catch (e) { warn('cannot read the armed flag', e); }

    // ------------------------------------------------------------------ callback timing (every frame, armed only)

    const stats = new Map();      // key -> { owner, kind, label, reg, n, ms, max, wn, wms, wmax, ep }
    const slowCalls = [];         // single callback runs over 40 ms
    const nest = [];              // child-time accumulator so nested callbacks are not billed twice
    let epoch = 0;
    let wrapErrors = 0;
    const FRAME_RE = /\(?((?:chrome-extension|moz-extension|https?|file):\/\/[^\s)]+?):(\d+):(\d+)\)?\s*$/;
    let SELF_URL = '';
    {
        const m = ((new Error().stack || '').split('\n')[1] || '').match(FRAME_RE);
        if (m) SELF_URL = m[1];
    }
    const siteCache = new WeakMap();

    function whoCalled(fn) {
        if (fn && siteCache.has(fn)) return siteCache.get(fn);
        let site = { owner: '(unknown caller)', at: '' };
        const lines = (new Error().stack || '').split('\n');
        for (let i = 1; i < lines.length; i++) {
            const m = lines[i].match(FRAME_RE);
            if (!m || (SELF_URL && m[1] === SELF_URL)) continue;
            site = { owner: ownerOf(m[1]), at: m[2] + ':' + m[3] };
            break;
        }
        if (fn && (typeof fn === 'function' || typeof fn === 'object')) siteCache.set(fn, site);
        return site;
    }

    function statFor(site, kind, fn) {
        const label = ((fn && fn.name) || 'anonymous') + '@' + site.at;
        const key = site.owner + '|' + kind + '|' + label;
        let s = stats.get(key);
        if (!s) {
            s = { owner: site.owner, kind, label, reg: 0, n: 0, ms: 0, max: 0, wn: 0, wms: 0, wmax: 0, ep: epoch };
            stats.set(key, s);
        }
        return s;
    }

    function timed(s, fn, self, args) {
        const t = performance.now();
        nest.push(0);
        try {
            return fn.apply(self, args);
        } finally {
            const d = performance.now() - t;
            const own = d - nest.pop();
            if (nest.length) nest[nest.length - 1] += d;
            if (s.ep !== epoch) { s.ep = epoch; s.wn = 0; s.wms = 0; s.wmax = 0; }
            s.n++; s.ms += own; s.wn++; s.wms += own;
            if (d > s.max) s.max = d;
            if (d > s.wmax) s.wmax = d;
            if (d > 40) {
                slowCalls.push({ t: performance.timeOrigin + t, ms: d, what: s.owner + ' ' + s.kind + ' ' + s.label });
                if (slowCalls.length > 300) slowCalls.shift();
            }
        }
    }

    function wrapTimer(g, name, kindOf) {
        const native = g[name];
        if (typeof native !== 'function') return;
        g[name] = function(cb, ...rest) {
            if (typeof cb !== 'function') return native.call(this, cb, ...rest);
            const s = statFor(whoCalled(cb), kindOf(rest[0]), cb);
            s.reg++;
            return native.call(this, function(...a) { return timed(s, cb, this, a); }, ...rest);
        };
    }

    function wrapObserver(g, name) {
        const Native = g[name];
        if (typeof Native !== 'function') return;
        const Wrapped = class extends Native {
            constructor(cb, ...rest) {
                if (typeof cb !== 'function') { super(cb, ...rest); return; }
                const s = statFor(whoCalled(cb), name, cb);
                s.reg++;
                super(function(...a) { return timed(s, cb, this, a); }, ...rest);
            }
        };
        Object.defineProperty(Wrapped, 'name', { value: name });
        g[name] = Wrapped;
    }

    function wrapListeners(g) {
        const proto = g.EventTarget && g.EventTarget.prototype;
        if (!proto) return;
        const add = proto.addEventListener;
        const remove = proto.removeEventListener;
        const wrappers = new WeakMap();           // listener -> wrapper (one per listener keeps native de-dupe + remove working)
        proto.addEventListener = function(type, listener, opts) {
            if (!listener || (typeof listener !== 'function' && typeof listener !== 'object')) return add.call(this, type, listener, opts);
            let w = wrappers.get(listener);
            if (!w) {
                const site = whoCalled(listener);
                const byType = new Map();
                w = function(ev) {
                    const ty = (ev && ev.type) || '?';
                    let s = byType.get(ty);
                    if (!s) { s = statFor(site, 'on ' + ty, typeof listener === 'function' ? listener : listener.handleEvent); byType.set(ty, s); }
                    if (typeof listener === 'function') return timed(s, listener, this, [ev]);
                    const h = listener.handleEvent;
                    return typeof h === 'function' ? timed(s, h, listener, [ev]) : undefined;
                };
                w.site = site;
                wrappers.set(listener, w);
            }
            statFor(w.site, 'on ' + type, typeof listener === 'function' ? listener : listener.handleEvent).reg++;
            return add.call(this, type, w, opts);
        };
        proto.removeEventListener = function(type, listener, opts) {
            const w = listener && (typeof listener === 'function' || typeof listener === 'object') ? wrappers.get(listener) : null;
            return remove.call(this, type, w || listener, opts);
        };
    }

    function wrapOnMessage(g) {
        const proto = g.BroadcastChannel && g.BroadcastChannel.prototype;
        const desc = proto && Object.getOwnPropertyDescriptor(proto, 'onmessage');
        if (!desc || !desc.set) return;
        const originals = new WeakMap();
        Object.defineProperty(proto, 'onmessage', {
            configurable: true, enumerable: desc.enumerable,
            get() { return originals.has(this) ? originals.get(this) : desc.get.call(this); },
            set(fn) {
                if (typeof fn !== 'function') { originals.delete(this); desc.set.call(this, fn); return; }
                const s = statFor(whoCalled(fn), 'BroadcastChannel message', fn);
                s.reg++;
                originals.set(this, fn);
                desc.set.call(this, function(...a) { return timed(s, fn, this, a); });
            },
        });
    }

    function installWraps(g, what) {
        const steps = [
            () => wrapTimer(g, 'setTimeout', (d) => 'timeout ' + (Number(d) || 0) + 'ms'),
            () => wrapTimer(g, 'setInterval', (d) => 'interval ' + (Number(d) || 0) + 'ms'),
            () => wrapTimer(g, 'requestAnimationFrame', () => 'animation frame'),
            () => wrapTimer(g, 'requestIdleCallback', () => 'idle callback'),
            () => wrapObserver(g, 'MutationObserver'),
            () => wrapObserver(g, 'ResizeObserver'),
            () => wrapObserver(g, 'IntersectionObserver'),
            () => wrapListeners(g),
            () => wrapOnMessage(g),
        ];
        for (const step of steps) {
            try { step(); } catch (e) { wrapErrors++; warn('a wrap step failed in the ' + what + ' realm', e); }
        }
    }

    if (armed) {
        installWraps(PAGE, 'page');
        if (PAGE.Object !== Object) installWraps(globalThis, 'userscript');   // separate userscript world: wrap its own globals too
        log('armed - callback timing on in ' + (IS_TOP ? 'top' : 'iframe'));
    }

    // ------------------------------------------------------------------ errors (every frame, always on, passive)

    const errorsSeen = [];        // uncaught errors + rejections; when armed, also console.error lines from our scripts
    function ownerFromStack(stack) {
        const lines = String(stack || '').split('\n');
        for (const line of lines) {
            const m = line.match(FRAME_RE);
            if (m && !(SELF_URL && m[1] === SELF_URL)) return ownerOf(m[1]);
        }
        return '';
    }
    function noteError(kind, text, owner) {
        errorsSeen.push({ t: Date.now(), kind, owner: owner || '(unknown)', text: String(text || '').slice(0, 260) });
        if (errorsSeen.length > 120) errorsSeen.shift();
    }
    try {
        PAGE.addEventListener('error', (ev) => {
            const owner = ownerFromStack(ev && ev.error && ev.error.stack) || ownerOf((ev && ev.filename) || '');
            noteError('uncaught error', ev && ev.message, owner);
        });
        PAGE.addEventListener('unhandledrejection', (ev) => {
            const r = ev && ev.reason;
            noteError('unhandled rejection', (r && (r.message || r)) || 'rejection', ownerFromStack(r && r.stack));
        });
    } catch (e) { warn('could not listen for page errors', e); }
    if (armed) {
        // console.error from our scripts (they log failures as "[AIM ...] ..."). Armed only, because
        // wrapping the console makes DevTools show this probe as the source of every such line.
        try {
            const nativeError = PAGE.console.error;
            PAGE.console.error = function(...a) {
                try {
                    const first = typeof a[0] === 'string' ? a[0] : '';
                    if (first.startsWith('[AIM') && !first.startsWith(TAG)) {
                        noteError('console.error', a.map((x) => (x && x.message) || String(x)).join(' '), ownerFromStack(new Error().stack));
                    }
                } catch (e) { void e; }
                return nativeError.apply(this, a);
            };
        } catch (e) { warn('could not watch console.error', e); }
    }

    const frameApi = {
        errors() { return errorsSeen.slice(); },
        mark() { epoch++; },
        collect(sinceLoad) {
            const rows = [];
            for (const s of stats.values()) {
                const live = s.ep === epoch;
                const n = sinceLoad ? s.n : (live ? s.wn : 0);
                if (!n) continue;
                rows.push({ owner: s.owner, kind: s.kind, label: s.label, n, ms: sinceLoad ? s.ms : s.wms, max: sinceLoad ? s.max : s.wmax, reg: s.reg });
            }
            return { rows, slow: slowCalls.slice(-120), wrapErrors, path: location.pathname };
        },
    };
    try { PAGE.__aimPerfFrame = frameApi; } catch (e) { warn('could not expose the frame collector', e); }

    if (!IS_TOP) return;          // everything below is the top-frame controller

    const RING_MAX = 4000;                      // slow frames kept
    const EVENT_MAX = 500;
    const FRAME_POLL_MS = 1500;
    const REPO_RAW = 'https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/';
    // @name -> file, only where the file name is not just the name with underscores.
    const FILE_EXCEPTIONS = {
        'aimabsolutealtitude': 'AIM_Altitude_Tampermonkey.user.js',
        'aimclearall': 'AIM_Clear_All_Tampermonkey.user.js',
        'aimperformanceshield': 'AIM_Perf_Shield.user.js',
        'aimmeasureruler': 'AIM_Ruler_Tampermonkey.user.js',
        'aimmapstyler': 'AIM_SS_Outlines_Tampermonkey.user.js',
        'aimsitesetuptools': 'AIM_Copy_Asset_Name.user.js',
        'aimassetinspector': 'AIM_Copy_Asset_Name.user.js',
    };

    const frames = [];            // slow-frame records
    const events = [];            // slow interactions
    const seenFrameKeys = new Set();
    const instrumented = new WeakSet();
    const notes = new Set();
    let session = null;           // { t0, mutations, mutCounts, mutTotal, observers, raf }
    let lastOut = '';
    let loafSupported = false;

    function nowAbs() { return performance.timeOrigin + performance.now(); }
    function r1(n) { return Math.round(n * 10) / 10; }

    // ------------------------------------------------------------------ observers

    function instrument(win) {
        if (instrumented.has(win)) return;
        let PO, origin, label;
        try {
            PO = win.PerformanceObserver;
            origin = win.performance.timeOrigin;
            label = win === PAGE ? 'top' : 'iframe ' + (win.location.pathname || '').split('/').slice(-2).join('/');
        } catch (e) {
            return;                              // cross-origin frame: not ours to read
        }
        if (!PO) return;
        instrumented.add(win);
        const types = PO.supportedEntryTypes || [];
        if (types.includes('long-animation-frame')) {
            loafSupported = true;
            try {
                new PO((list) => {
                    for (const e of list.getEntries()) recordFrame(e, origin, label);
                }).observe({ type: 'long-animation-frame', buffered: true });
            } catch (e) { warn('slow-frame observer failed in', label, e); }
        } else if (win === PAGE) {
            notes.add('This browser has no long-animation-frame support, so there is no per-script attribution. Update Chrome.');
        }
        if (types.includes('event')) {
            try {
                new PO((list) => {
                    for (const e of list.getEntries()) recordEvent(e, origin, label);
                }).observe({ type: 'event', durationThreshold: 104, buffered: true });
            } catch (e) { warn('event observer failed in', label, e); }
        }
        if (session && session.mutations) watchMutations(win);
    }

    function recordFrame(e, origin, label) {
        const t = Math.round(origin + e.startTime);
        const scripts = [];
        for (const s of e.scripts || []) {
            scripts.push({
                o: ownerOf(s.sourceURL), f: s.sourceFunctionName || '', inv: s.invoker || s.invokerType || '',
                d: s.duration, fl: s.forcedStyleAndLayoutDuration || 0, cp: s.sourceCharPosition,
            });
        }
        // The same slow frame is reported to every same-origin window; keep one copy, the one with most detail.
        const key = Math.round(t / 4) + '|' + Math.round(e.duration);
        if (seenFrameKeys.has(key)) {
            const prev = frames.find((f) => f.key === key);
            if (prev && scripts.length > prev.scripts.length) prev.scripts = scripts;
            return;
        }
        seenFrameKeys.add(key);
        const end = e.startTime + e.duration;
        frames.push({
            key, t, dur: e.duration, block: e.blockingDuration || 0,
            sl: e.styleAndLayoutStart ? Math.max(0, end - e.styleAndLayoutStart) : 0,
            render: e.renderStart ? Math.max(0, end - e.renderStart) : 0,
            where: label, scripts,
        });
        if (frames.length > RING_MAX) seenFrameKeys.delete(frames.shift().key);
    }

    function describe(el) {
        if (!el || !el.tagName) return '';
        const cls = (el.getAttribute && el.getAttribute('class')) || '';
        return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (cls ? '.' + cls.trim().split(/\s+/).slice(0, 2).join('.') : '');
    }

    function recordEvent(e, origin, label) {
        events.push({
            t: Math.round(origin + e.startTime), name: e.name, dur: e.duration,
            proc: e.processingEnd - e.processingStart, delay: e.processingStart - e.startTime,
            target: describe(e.target), where: label,
        });
        if (events.length > EVENT_MAX) events.shift();
    }

    function sameOriginWindows() {
        const out = [PAGE];
        const walk = (w, depth) => {
            if (depth > 4) return;
            let n = 0;
            try { n = w.frames.length; } catch (e) { void e; return; }
            for (let i = 0; i < n; i++) {
                try {
                    const c = w.frames[i];
                    void c.document;             // throws when cross-origin
                    out.push(c);
                    walk(c, depth + 1);
                } catch (e) { /* cross-origin frame: skip it, nothing to log */ void e; }
            }
        };
        walk(PAGE, 0);
        return out;
    }

    // ------------------------------------------------------------------ mutation counters (measured window only)

    function bucketFor(node) {
        // Cheap by design: attribute reads only, six ancestors at most, no layout, no text.
        let el = node && node.nodeType === 1 ? node : node && node.parentNode;
        let first = '';
        for (let i = 0; el && el.nodeType === 1 && i < 6; i++, el = el.parentNode) {
            const id = el.id || '';
            const cls = (el.getAttribute('class') || '');
            if (!first) first = el.tagName.toLowerCase() + (cls ? '.' + cls.split(' ', 1)[0] : '');
            if (id.startsWith('aim') || id.startsWith('AIM')) return 'ours #' + id;
            const m = cls.match(/(?:^|\s)(aim[\w-]*)/i);
            if (m) return 'ours .' + m[1];
        }
        return 'page ' + first;
    }

    function watchMutations(win) {
        if (!session || session.watched.has(win)) return;
        try {
            const MO = win.MutationObserver;
            const root = win.document.documentElement;
            if (!MO || !root) return;
            const obs = new MO((list) => {
                const s = session;
                if (!s) return;
                s.mutTotal += list.length;
                for (const m of list) {
                    const k = bucketFor(m.target) + ' [' + m.type + (m.attributeName ? ':' + m.attributeName : '') + ']';
                    s.mutCounts.set(k, (s.mutCounts.get(k) || 0) + 1);
                }
            });
            obs.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
            session.watched.add(win);
            session.observers.push(obs);
        } catch (e) { warn('mutation counter failed', e); }
    }

    // ------------------------------------------------------------------ commands

    function start(opts) {
        stop(true);
        const o = opts || {};
        session = {
            t0: nowAbs(), mutations: !!o.mutations, mutCounts: new Map(), mutTotal: 0,
            observers: [], watched: new WeakSet(), rafFrames: 0, gaps: { over50: 0, over100: 0, over250: 0, max: 0 }, rafId: 0,
        };
        let last = performance.now();
        const tick = (ts) => {
            if (!session) return;
            const gap = ts - last;
            last = ts;
            session.rafFrames++;
            if (gap > 50) session.gaps.over50++;
            if (gap > 100) session.gaps.over100++;
            if (gap > 250) session.gaps.over250++;
            if (gap > session.gaps.max) session.gaps.max = gap;
            session.rafId = requestAnimationFrame(tick);
        };
        session.rafId = requestAnimationFrame(tick);
        for (const w of sameOriginWindows()) {
            try { if (w.__aimPerfFrame) w.__aimPerfFrame.mark(); } catch (e) { warn('could not mark a frame', e); }
            if (session.mutations) watchMutations(w);
        }
        log('measuring' + (session.mutations ? ' (with mutation counts)' : ''));
        return emit({ ok: true, started: new Date().toISOString(), mutations: session.mutations, armed,
            next: armed ? 'Use the page for 15-30 s, then call __aimPerf.report().'
                : 'NOT ARMED: no per-script timing. Call __aimPerf.arm() first (reloads the page), then start() again.' });
    }

    function stop(quiet) {
        if (!session) return quiet ? '' : emit({ ok: true, note: 'nothing was running' });
        for (const obs of session.observers) {
            try { obs.disconnect(); } catch (e) { warn('disconnect failed', e); }
        }
        cancelAnimationFrame(session.rafId);
        session = null;
        if (!quiet) log('stopped');
        return quiet ? '' : emit({ ok: true, stopped: true });
    }

    function domStats() {
        const out = [];
        for (const w of sameOriginWindows()) {
            try {
                const d = w.document;
                let hasRules = 0;
                let ourStyles = 0;
                for (const st of d.querySelectorAll('style')) {
                    const txt = st.textContent || '';
                    if (!/aim/i.test(st.id + ' ' + txt.slice(0, 4000))) continue;
                    ourStyles++;
                    hasRules += (txt.match(/:has\(/g) || []).length;
                }
                out.push({
                    where: w === PAGE ? 'top' : 'iframe ' + (w.location.pathname || '').split('/').slice(-2).join('/'),
                    nodes: d.getElementsByTagName('*').length,
                    ours: d.querySelectorAll('[id^="aim"],[id^="AIM"],[class*="aim-"],[data-aim]').length,
                    svgPaths: d.getElementsByTagName('path').length,
                    ourStyleTags: ourStyles, hasRulesInOurCss: hasRules,
                });
            } catch (e) { warn('DOM stats failed for a frame', e); }
        }
        return out;
    }

    function report(opts) {
        const o = opts || {};
        const end = nowAbs();
        const t0 = o.sinceLoad || !session ? performance.timeOrigin : session.t0;
        const secs = Math.max(0.001, (end - t0) / 1000);
        const win = frames.filter((f) => f.t >= t0 - 5);
        const owners = new Map();
        const fns = new Map();
        let scriptMs = 0, slMs = 0, renderMs = 0, frameMs = 0, blockMs = 0;
        for (const f of win) {
            frameMs += f.dur; blockMs += f.block; slMs += f.sl; renderMs += f.render;
            for (const s of f.scripts) {
                scriptMs += s.d;
                const ow = owners.get(s.o) || { owner: s.o, ms: 0, forcedLayoutMs: 0, frames: 0 };
                ow.ms += s.d; ow.forcedLayoutMs += s.fl; ow.frames++;
                owners.set(s.o, ow);
                const k = s.o + '|' + s.f + '|' + s.inv;
                const fn = fns.get(k) || { owner: s.o, fn: s.f || '(anonymous)', startedBy: s.inv, ms: 0, n: 0, worstMs: 0, forcedLayoutMs: 0, charPos: s.cp };
                fn.ms += s.d; fn.n++; fn.forcedLayoutMs += s.fl;
                if (s.d > fn.worstMs) fn.worstMs = s.d;
                fns.set(k, fn);
            }
        }
        const round = (x) => { for (const k of Object.keys(x)) if (typeof x[k] === 'number') x[k] = r1(x[k]); return x; };
        const ownerRows = [...owners.values()].sort((a, b) => b.ms - a.ms).slice(0, 14)
            .map((x) => round({ ...x, pctOfSlowFrameScript: scriptMs ? 100 * x.ms / scriptMs : 0, msPerSecond: x.ms / secs }));
        const evGroups = new Map();
        for (const e of events) {
            if (e.t < t0 - 5) continue;
            const k = e.name + ' on ' + e.target;
            const g = evGroups.get(k) || { event: k, n: 0, worstMs: 0, worstHandlerMs: 0, worstInputDelayMs: 0 };
            g.n++;
            g.worstMs = Math.max(g.worstMs, e.dur);
            g.worstHandlerMs = Math.max(g.worstHandlerMs, e.proc);
            g.worstInputDelayMs = Math.max(g.worstInputDelayMs, e.delay);
            evGroups.set(k, g);
        }
        const localNotes = [...notes];
        // --- timed callbacks from every frame
        const whole = !!o.sinceLoad || !session;
        const cbOwners = new Map();
        const cbRows = [];
        const slow = [];
        let cbMs = 0, wrapErrs = 0, framesReporting = 0;
        for (const w of sameOriginWindows()) {
            let got = null;
            try { got = w.__aimPerfFrame ? w.__aimPerfFrame.collect(whole) : null; } catch (e) { warn('could not collect from a frame', e); }
            if (!got) continue;
            framesReporting++;
            wrapErrs += got.wrapErrors;
            const where = w === PAGE ? 'top' : 'iframe ' + String(got.path || '').split('/').slice(-2).join('/');
            for (const r of got.rows) {
                cbMs += r.ms;
                const ow = cbOwners.get(r.owner) || { owner: r.owner, ms: 0, calls: 0, callbacks: 0 };
                ow.ms += r.ms; ow.calls += r.n; ow.callbacks++;
                cbOwners.set(r.owner, ow);
                cbRows.push({ owner: r.owner, kind: r.kind, callback: r.label, where, ms: r.ms, calls: r.n, callsPerSecond: r.n / secs, worstMs: r.max, registered: r.reg });
            }
            for (const c of got.slow) if (c.t >= t0 - 5) slow.push({ ms: r1(c.ms), secondsIn: r1((c.t - t0) / 1000), where, what: c.what });
        }
        const usTimed = [...cbOwners.keys()].filter((k) => k.startsWith('US: '));
        if (!armed) {
            localNotes.push('NOT ARMED: per-script callback timing is off, so byScript is empty. Call __aimPerf.arm() (reloads the page) and measure again.');
        } else if (!usTimed.length) {
            localNotes.push('Armed, but no callback was traced to a userscript. Either the scripts registered before this probe (move it to position 1 in Tampermonkey and reload) or Tampermonkey hides script names in call stacks here; check byScript for "ext:" owners.');
        }
        if (wrapErrs) localNotes.push(wrapErrs + ' wrap step(s) failed; see [AIM PERF] warnings in the console.');
        if (!win.length) localNotes.push('No frame over 50 ms in this window: the page was not slow while measured.');
        const res = {
            probe: SCRIPT_VERSION,
            route: location.pathname + location.hash.replace(/\?.*$/, ''),
            window: o.sinceLoad || !session ? 'since page load' : 'measured window',
            seconds: r1(secs),
            slowFrames: { count: win.length, totalMs: r1(frameMs), blockingMs: r1(blockMs), pctOfTimeInSlowFrames: r1(100 * frameMs / (secs * 1000)),
                worstMs: r1(win.reduce((m, f) => Math.max(m, f.dur), 0)) },
            slowFrameSplit: { scriptMs: r1(scriptMs), styleAndLayoutMs: r1(slMs), allRenderMs: r1(renderMs),
                unaccountedMs: r1(Math.max(0, frameMs - scriptMs - renderMs)) },
            timing: { armed, framesReporting, timedCallbackMs: r1(cbMs), timedMsPerSecond: r1(cbMs / secs),
                explain: 'byScript / topCallbacks = self time of every timer, observer and listener callback, billed to the script that registered it. Work after an await is not covered; compare timedCallbackMs with slowFrames.totalMs to see how much is explained.' },
            byScript: [...cbOwners.values()].sort((a, b) => b.ms - a.ms).slice(0, 20)
                .map((x) => round({ ...x, msPerSecond: x.ms / secs, callsPerSecond: x.calls / secs, pctOfTimed: cbMs ? 100 * x.ms / cbMs : 0 })),
            topCallbacks: [...cbRows].sort((a, b) => b.ms - a.ms).slice(0, 30).map(round),
            busiestCallbacks: [...cbRows].sort((a, b) => b.calls - a.calls).slice(0, 10).map(round),
            slowestSingleCalls: slow.sort((a, b) => b.ms - a.ms).slice(0, 12),
            slowFramesByBrowserAttribution: ownerRows,
            slowFrameFunctions: [...fns.values()].sort((a, b) => b.ms - a.ms).slice(0, 10).map(round),
            worstFrames: [...win].sort((a, b) => b.dur - a.dur).slice(0, 5).map((f) => ({
                ms: r1(f.dur), secondsIn: r1((f.t - t0) / 1000), where: f.where, styleAndLayoutMs: r1(f.sl),
                scripts: [...f.scripts].sort((a, b) => b.d - a.d).slice(0, 5).map((s) => `${s.o} ${s.f || '(anonymous)'} <${s.inv}> ${Math.round(s.d)}ms`),
            })),
            slowInteractions: [...evGroups.values()].sort((a, b) => b.worstMs - a.worstMs).slice(0, 10).map(round),
            dom: domStats(),
            notes: localNotes,
        };
        if (session && !o.sinceLoad) {
            res.frameRate = { fps: r1(session.rafFrames / secs), gapsOver50ms: session.gaps.over50, gapsOver100ms: session.gaps.over100,
                gapsOver250ms: session.gaps.over250, worstGapMs: r1(session.gaps.max) };
            if (session.mutations) {
                res.mutations = { perSecond: r1(session.mutTotal / secs), total: session.mutTotal,
                    top: [...session.mutCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 18)
                        .map(([what, n]) => ({ what, n, perSecond: r1(n / secs) })) };
            }
        }
        if (session && !o.sinceLoad) {
            const byScript = {};
            for (const x of res.byScript) if (x.owner.startsWith('US: ')) byScript[x.owner] = x.msPerSecond;
            lastPerf = { mode: (res.mutations ? 'with mutation counts' : 'plain'), fps: res.frameRate.fps, byScript };
        }
        return emit(res);
    }

    function fileFor(name) {
        const latest = /^latest\s*-\s*/i.test(name);
        const bare = name.replace(/^latest\s*-\s*/i, '').replace(/\.user\.js$/i, '').trim();
        if (/\.js$/i.test(name.trim()) && name.includes('_')) return name.trim();
        const norm = bare.toLowerCase().replace(/[^a-z0-9]/g, '');
        const file = FILE_EXCEPTIONS[norm] || bare.replace(/[^A-Za-z0-9]+/g, '_') + '.user.js';
        return (latest ? 'latest/' : '') + file;
    }

    function source(scriptName, fnName, linesAfter) {
        const file = fileFor(String(scriptName || '').replace(/^US:\s*/, ''));
        const want = String(fnName || '').split('.').pop();
        const after = Math.min(Number(linesAfter) || 70, 200);
        emit({ pending: true, file, note: 'Fetching. Read __aimPerf.out() in about 2 seconds.' });
        try {
            GM_xmlhttpRequest({
                method: 'GET', url: REPO_RAW + file, timeout: 20000,
                onload: (res) => {
                    if (res.status !== 200) {
                        emit({ ok: false, file, error: 'HTTP ' + res.status + ' - wrong file name? Pass the exact file, e.g. "latest/AIM_Fleet_Tools.user.js".' });
                        return;
                    }
                    const lines = res.responseText.split('\n');
                    const esc = want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const re = new RegExp('(?:function\\s+' + esc + '\\s*\\(|(?:const|let)\\s+' + esc + '\\s*=|\\b' + esc + '\\s*[:=]\\s*(?:async\\s*)?(?:function|\\())');
                    const hits = [];
                    lines.forEach((l, i) => { if (want && re.test(l)) hits.push(i); });
                    const ver = (res.responseText.match(/@version\s+(\S+)/) || [])[1];
                    if (!hits.length) {
                        emit({ ok: false, file, version: ver, error: 'No definition of "' + want + '" found. Repo copy may differ from the installed one.' });
                        return;
                    }
                    const at = hits[0];
                    emit({ ok: true, file, version: ver, line: at + 1, otherDefinitionsAtLines: hits.slice(1, 6).map((h) => h + 1),
                        note: 'Repo copy on main. The installed script may be a different version.',
                        code: lines.slice(Math.max(0, at - 4), at + after).join('\n').slice(0, 9000) });
                },
                onerror: (e) => { warn('source fetch failed', e); emit({ ok: false, file, error: 'network error' }); },
                ontimeout: () => { warn('source fetch timed out'); emit({ ok: false, file, error: 'timeout' }); },
            });
        } catch (e) {
            warn('source fetch could not start', e);
            return emit({ ok: false, file, error: String(e) });
        }
        return lastOut;
    }

    // ------------------------------------------------------------------ health check ("did anything break?")

    const BASELINE_KEY = 'aim-perf-baselines';
    const registrations = new Map();   // scriptId -> Map(version -> { name, hotkeys, toggles, frames:Set, lastSeen })
    let healthChannel = null;
    let lastPerf = null;               // compact numbers from the last measured report on this page
    try {
        healthChannel = new BroadcastChannel('AIM_CONTROL_CHANNEL');
        healthChannel.addEventListener('message', (ev) => {
            const m = ev.data || {};
            if (m.type !== 'REGISTER' || !m.scriptId) return;
            let byVer = registrations.get(m.scriptId);
            if (!byVer) { byVer = new Map(); registrations.set(m.scriptId, byVer); }
            const v = String(m.version || '?');
            const rec = byVer.get(v) || { name: m.name || m.scriptId, hotkeys: 0, toggles: 0, frames: new Set(), lastSeen: 0 };
            rec.hotkeys = Array.isArray(m.hotkeys) ? m.hotkeys.length : 0;
            rec.toggles = Array.isArray(m.toggles) ? m.toggles.length : 0;
            if (m.frame) rec.frames.add(String(m.frame).slice(0, 40));
            rec.lastSeen = Date.now();
            byVer.set(v, rec);
        });
    } catch (e) { warn('control channel unavailable - the health check cannot see script registrations', e); }

    function pageKind() {
        // Same kind of page on any site: numbers become "#", query strings go.
        const route = (location.hash || '').replace(/\?.*$/, '').replace(/\d+/g, '#');
        return location.hostname + ' ' + (route || location.pathname.replace(/\d+/g, '#'));
    }

    function snapshot(since) {
        const scripts = {};
        for (const [id, byVer] of registrations) {
            const live = [...byVer.entries()].filter(([, r]) => r.lastSeen >= since);
            if (!live.length) continue;
            scripts[id] = {
                name: live[0][1].name, versions: live.map(([v]) => v).sort(),
                hotkeys: Math.max(...live.map(([, r]) => r.hotkeys)), toggles: Math.max(...live.map(([, r]) => r.toggles)),
            };
        }
        const anchors = {};
        const globals = new Set();
        const errors = [];
        for (const w of sameOriginWindows()) {
            const where = w === PAGE ? 'top' : 'iframe';
            try {
                const ids = new Set(anchors[where] || []);
                for (const el of w.document.querySelectorAll('[id^="aim"],[id^="AIM"]')) {
                    if (el.id === 'aim-perf-out') continue;
                    ids.add(el.id.replace(/\d+/g, '#'));
                    if (ids.size >= 400) break;
                }
                anchors[where] = [...ids].sort();
                for (const k of Object.getOwnPropertyNames(w)) {
                    if (/^__aim/i.test(k) && !/^__aimPerf/.test(k)) globals.add(where + ':' + k);
                }
                if (w.__aimPerfFrame && w.__aimPerfFrame.errors) {
                    for (const er of w.__aimPerfFrame.errors()) errors.push({ ...er, where });
                }
            } catch (e) { warn('health: could not read a frame', e); }
        }
        return { kind: pageKind(), at: new Date().toISOString(), scripts, anchors, globals: [...globals].sort(), errors, perf: lastPerf };
    }

    function loadBaselines() {
        try { return JSON.parse(GM_getValue(BASELINE_KEY, '{}') || '{}') || {}; }
        catch (e) { warn('could not read saved baselines', e); return {}; }
    }

    function compare(now, base) {
        const out = { missingScripts: [], newScripts: [], versionChanges: [], lostHotkeys: [], missingElements: [], newElements: [], missingGlobals: [], slower: [] };
        for (const id of Object.keys(base.scripts || {})) {
            const b = base.scripts[id], n = now.scripts[id];
            if (!n) { out.missingScripts.push(`${b.name} (${id}) v${b.versions.join('/')}`); continue; }
            if (n.versions.join('/') !== b.versions.join('/')) out.versionChanges.push(`${b.name}: ${b.versions.join('/')} -> ${n.versions.join('/')}`);
            if (n.hotkeys < b.hotkeys) out.lostHotkeys.push(`${b.name}: ${b.hotkeys} -> ${n.hotkeys} hotkeys`);
        }
        for (const id of Object.keys(now.scripts)) if (!(base.scripts || {})[id]) out.newScripts.push(`${now.scripts[id].name} (${id})`);
        for (const where of Object.keys(base.anchors || {})) {
            const have = new Set(now.anchors[where] || []);
            for (const a of base.anchors[where]) if (!have.has(a)) out.missingElements.push(where + ' #' + a);
        }
        for (const where of Object.keys(now.anchors)) {
            const had = new Set((base.anchors || {})[where] || []);
            for (const a of now.anchors[where]) if (!had.has(a)) out.newElements.push(where + ' #' + a);
        }
        const haveG = new Set(now.globals);
        for (const g of base.globals || []) if (!haveG.has(g)) out.missingGlobals.push(g);
        if (now.perf && base.perf && now.perf.mode === base.perf.mode) {
            for (const owner of Object.keys(now.perf.byScript)) {
                const a = now.perf.byScript[owner], b = base.perf.byScript[owner] || 0;
                if (a > 5 && a > b * 2) out.slower.push(`${owner}: ${b} -> ${a} ms per second (${now.perf.mode})`);
            }
        }
        out.newElements = out.newElements.slice(0, 25);
        return out;
    }

    function health(save) {
        const since = Date.now();
        emit({ pending: true, note: 'Asking every script to answer. Read __aimPerf.out() in about 2 seconds.' });
        try { if (healthChannel) healthChannel.postMessage({ type: 'REQUEST_REGISTRATIONS' }); }
        catch (e) { warn('could not ask scripts to register', e); }
        setTimeout(() => {
            try {
                const now = snapshot(since);
                const all = loadBaselines();
                const dup = Object.values(now.scripts).filter((x) => x.versions.length > 1)
                    .map((x) => `${x.name}: versions ${x.versions.join(' and ')} both answered (another open tab not reloaded, or a duplicate install)`);
                if (save) {
                    all[now.kind] = { ...now, errors: [] };
                    GM_setValue(BASELINE_KEY, JSON.stringify(all));
                    emit({ ok: true, saved: now.kind, scripts: Object.keys(now.scripts).length,
                        elements: Object.values(now.anchors).reduce((n, a) => n + a.length, 0), globals: now.globals.length,
                        perfSaved: !!now.perf, duplicateVersions: dup, errorsSinceLoad: now.errors.slice(-15),
                        note: 'Saved as the known-good state for this kind of page.' });
                    return;
                }
                const base = all[now.kind];
                const res = {
                    probe: SCRIPT_VERSION, page: now.kind, armed,
                    scriptsAnswering: Object.values(now.scripts).map((x) => `${x.name} v${x.versions.join('/')}`).sort(),
                    duplicateVersions: dup,
                    errorsSinceLoad: now.errors.slice(-25).map((er) => `[${er.where}] ${er.kind} - ${er.owner}: ${er.text}`),
                    errorNote: armed ? 'Includes console.error lines from our scripts.' : 'Not armed: only uncaught errors are caught, not console.error lines.',
                };
                if (!base) {
                    res.verdict = 'NO BASELINE';
                    res.note = 'Nothing saved for this kind of page yet. When this page is known to be working, run __aimPerf.healthSave().';
                } else {
                    const d = compare(now, base);
                    const bad = d.missingScripts.length + d.lostHotkeys.length + d.missingElements.length + d.missingGlobals.length + d.slower.length + dup.length + now.errors.filter((er) => String(er.owner).startsWith('US: ')).length;
                    res.verdict = bad ? 'CHECK' : 'PASS';
                    res.baselineSavedAt = base.at;
                    res.comparedWithBaseline = d;
                    res.explain = 'Only errors traced to a userscript (owner "US: ...") count against the verdict; the page\'s own errors are listed for information. missingScripts / lostHotkeys / missingElements / missingGlobals = present in the saved state, absent now. An element can be missing only because a panel was open when the baseline was saved; judge by name. versionChanges and new* are information, not failures. slower needs a measured report() run before health() on both occasions.';
                }
                emit(res);
            } catch (e) {
                warn('health check failed', e);
                emit({ ok: false, error: String(e) });
            }
        }, 1500);
        return lastOut;
    }

    function setArmed(on) {
        try {
            if (on) localStorage.setItem(ARM_KEY, '1'); else localStorage.removeItem(ARM_KEY);
        } catch (e) {
            warn('could not change the armed flag', e);
            return emit({ ok: false, error: String(e) });
        }
        log((on ? 'arming' : 'disarming') + ' - reloading');
        setTimeout(() => location.reload(), 150);
        return emit({ ok: true, armed: on, note: 'Page is reloading. Wait for it to finish loading before the next command.' });
    }

    function help() {
        return emit({
            probe: SCRIPT_VERSION,
            armed,
            commands: ['arm()', 'disarm()', 'start({mutations:true})', 'report()', 'report({sinceLoad:true})', 'source(scriptName, functionName)', 'health()', 'healthSave()', 'out()', 'stop()'],
            domBridge: "setAttribute('data-aim-perf-cmd', 'arm'|'disarm'|'start'|'report'|'sinceLoad'|'stop'|'health'|'healthSave') on <html>, dispatch Event('aim-perf') on document, read #aim-perf-out",
        });
    }

    function emit(obj) {
        lastOut = JSON.stringify(obj);
        try {
            let el = document.getElementById('aim-perf-out');
            if (!el && document.documentElement) {
                el = document.createElement('script');
                el.type = 'application/json';
                el.id = 'aim-perf-out';
                document.documentElement.appendChild(el);
            }
            if (el) el.textContent = lastOut;
        } catch (e) { warn('could not write the output element', e); }
        return lastOut;
    }

    // ------------------------------------------------------------------ init

    log('init v' + SCRIPT_VERSION);
    instrument(PAGE);
    setInterval(() => {
        for (const w of sameOriginWindows()) instrument(w);
    }, FRAME_POLL_MS);

    document.addEventListener('aim-perf', () => {
        const cmd = document.documentElement.getAttribute('data-aim-perf-cmd') || 'report';
        try {
            if (cmd === 'start') start({ mutations: true });
            else if (cmd === 'stop') stop();
            else if (cmd === 'arm') setArmed(true);
            else if (cmd === 'disarm') setArmed(false);
            else if (cmd === 'health') health(false);
            else if (cmd === 'healthSave') health(true);
            else if (cmd === 'sinceLoad') report({ sinceLoad: true });
            else if (cmd.startsWith('source ')) { const p = cmd.slice(7).split('::'); source(p[0], p[1]); }
            else report();
        } catch (e) {
            warn('command failed', cmd, e);
            emit({ ok: false, error: String(e) });
        }
    });

    const api = { start, stop, report, source, help, health: () => health(false), healthSave: () => health(true), arm: () => setArmed(true), disarm: () => setArmed(false), out: () => lastOut };
    try {
        PAGE.__aimPerf = api;
    } catch (e) {
        warn('could not expose __aimPerf on the page; the DOM bridge still works', e);
    }
    log('ready' + (armed ? ' (armed)' : ' (not armed)') + ' - __aimPerf.help()');
})();
