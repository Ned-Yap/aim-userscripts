// ==UserScript==
// @name         Latest - AIM Control Panel
// @namespace    http://tampermonkey.net/
// @version      1.59
// @updateURL    https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/latest/AIM_Control_Panel.user.js
// @downloadURL  https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/latest/AIM_Control_Panel.user.js
// @description  v1.56: My settings can no longer inherit the all-off base (tools were switching themselves off). v1.55: floating gear joins the top of a native button column instead of covering it (Live Map). v1.53: Data View gear sits on the map, under the asset-creation button. v1.51: ⏻ All off starts a separate "New profile" (never overwrites My settings); favorites are per profile and travel with saved / published profiles. v1.50 (#336): profiles (My settings / RO / Regulations / saved, team presets from the data repo, first-run picker, builder: all-off / save-as / copy / import / publish), ★ favorites, FDE label, fallback gear on site pages without .map-tools. v1.49 (#329): check groups — a header toggle with soloGroup renders ☑ All / ☐ None over every boolean toggle sharing that soloGroup, and each such toggle gets a ◎ solo button (only this one on). Native-style control panel injected into the map-tools bar. Hosts toggles + hotkey rebinding for all AIM scripts. Click the gear icon next to the layer menu.
// @author       Payden
// @match        *://percepto.app/*
// @match        *://qa.percepto.app/*
// @match        https://percepto.app/*
// @match        https://qa.percepto.app/*
// @match        https://percepto.app/static/dist/react-pages/*
// @match        https://qa.percepto.app/static/dist/react-pages/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      raw.githubusercontent.com
// @connect      api.github.com
// @run-at       document-end
// ==/UserScript==

// Pattern any AIM script can opt into (paste into your script's init):
//
//   const controlCh = new BroadcastChannel('AIM_CONTROL_CHANNEL');
//   const SCRIPT_ID = 'aim-myscript';
//   const TOGGLES = [
//     { id: 'master', label: 'Enable', default: true, master: true },
//     { id: 'feature-a', label: 'Feature A', default: true },
//   ];
//   const HOTKEYS = [
//     { id: 'toggle-master', label: 'Toggle on/off', default: 'Shift+M' },
//   ];
//   function register() {
//     controlCh.postMessage({
//       type: 'REGISTER', scriptId: SCRIPT_ID, name: 'My Script',
//       version: '1.0', frame: location.pathname,
//       toggles: TOGGLES, hotkeys: HOTKEYS,
//     });
//   }
//   controlCh.onmessage = (ev) => {
//     const m = ev.data || {};
//     if (m.type === 'REQUEST_REGISTRATIONS') register();
//     else if (m.type === 'SET_TOGGLE' && m.scriptId === SCRIPT_ID) { /* update state */ }
//     else if (m.type === 'HOTKEY_FIRED' && m.scriptId === SCRIPT_ID) { /* react */ }
//   };
//   register();
//
// Hotkey rebinds are managed centrally by the control panel — it dispatches
// HOTKEY_FIRED to your script when the bound combo is pressed, so you don't
// need to install your own keydown listener.
//
// Log tag: [AIM CONTROL]

(function() {
    'use strict';

    // ============================================================
    // 1. CONSTANTS
    // ============================================================
    const VERSION = '1.59';
    const IS_TOP = window === window.top;
    const TAG = `[AIM CONTROL ${IS_TOP ? 'TOP' : 'IF'}]`;
    const CHANNEL_NAME = 'AIM_CONTROL_CHANNEL';
    const PREFS_KEY = 'aim-control-prefs';
    const HOTKEYS_KEY = 'aim-control-hotkeys';
    // v1.40 — persisted panel geometry: { locked, pos:{left,top}|null, size:{w,h}|null }
    const PANEL_UI_KEY = 'aim-control-panel-ui';
    // v1.31 — LITE / FULL MODE (CSM whitelist). A shared localStorage value
    // (readable by ALL userscripts on percepto.app, unlike per-script GM
    // storage) that gates the destructive/building tools. DEFAULT = LITE: every
    // non-CSM (regs, pilots, any new GitHub user) gets the non-destructive QoL +
    // viewing tools but NO building tools — they stay inert at init via their
    // own guard. FULL mode unlocks the building tools, and is granted only to
    // GitHub logins on the CSM whitelist (csm-whitelist.json in the private data
    // repo). The Control Panel resolves your login (GET /user via your PAT) +
    // the list, then caches MODE_KEY = 'full' | 'lite'. Pilots/regs HAVE PATs
    // (for power-line KMLs + Issues), so PAT-presence can't be the gate — the
    // whitelist is. Escape hatch for a CSM the list can't reach:
    // localStorage.setItem('aim-mode','full') in the console, then reload.
    const MODE_KEY = 'aim-mode';            // 'full' (CSM/builder) | 'lite' (default)
    const MODE_CSM_KEY = 'aim-is-csm';      // '1' if whitelist-resolved as a CSM (UI: show Lite/Full toggle)
    const MODE_LOGIN_KEY = 'aim-mode-login'; // cached resolved GitHub login (display only)
    const CSM_WHITELIST_PATH = 'csm-whitelist.json'; // in KMLS_REPO (private data repo)
    // v1.50 — PROFILES are presets of toggle values, NOT a permission tier
    // (the only gate stays Lite vs FDE above). See section 3c.
    const PROFILE_STATE_KEY = 'aim-control-profile';        // { active, dirty, chosen, rev, base, keep, done }
    const PROFILE_SLOTS_KEY = 'aim-control-profile-slots';  // { my: snapshot, <presetId>: your tweaked copy }
    const USER_PROFILES_KEY = 'aim-control-user-profiles';  // [ profile ] saved on this machine
    const TEAM_PROFILES_KEY = 'aim-control-team-profiles';  // { at, profiles } cache of the data-repo file
    const TEAM_PROFILES_PATH = 'cp-profiles.json';          // in KMLS_REPO
    const FAVS_KEY = 'aim-control-favs';                    // [ "scriptId|toggleId" ] — legacy list, now My settings' fallback
    const FAVS_BY_PROFILE_KEY = 'aim-control-favs-by-profile';   // v1.51: { profileId: [keys] } — your own stars per profile
    // Scripts allowed in LITE mode (everyone). Everything NOT listed is a
    // CSM-only building tool that stays inert unless aim-mode==='full'. Used to
    // hide CSM sections from the panel in Lite (defense for un-guarded installs).
    const LITE_ALLOWED = new Set([
        'aim-defaults', 'aim-styler', 'aim-styler-powerlines',
        'aim-perf-shield', 'aim-map-nav', 'aim-issues',
        'aim-ruler', 'aim-clear-all', 'aim-altitude', 'aim-power-line-editor',
        // v1.41: Airspace Validator is read-only external-safety info —
        // pilots should see it. Its one write (📍 Create GMs) stays gated
        // inside the Asset Inspector via its own LITE guard.
        'aim-airspace-checker',
        // v1.48: 🚧 Hazard Layer (Map Styler's second card) is read-only third-party
        // pad / permit / rig / building info — pilots must see it.
        'aim-hazards',
    ]);
    const REBIND_ERROR_TIMEOUT_MS = 6000;
    const TOKEN_KEY = 'aim-github-token';
    const KMLS_REPO = 'Ned-Yap/aim-userscripts-data';
    const KMLS_BRANCH = 'main';
    const INJECT_RETRY_MS = 500;
    const INJECT_MAX_TRIES = 60; // 30s of retries then give up

    // ============================================================
    // URL SCOPE — v1.22 (page-aware panel + hotkey routing)
    //
    // Each registered script may declare a `scope` field in REGISTER:
    //   - 'site-setup'   → only on /#/site/<id>/control-panel/site-setup
    //                      OR on /admin/.../merge_available_apps/step<N>/...
    //                      (the Bulk Mission Adder's admin URL counts as
    //                      Site Setup for visibility purposes)
    //   - 'mission-bank' → only on /#/site/<id>/control-panel/mission-bank
    //                      (incl. deep children)
    //   - 'admin-merge'  → only on /admin/.../merge_available_apps/step<N>/...
    //                      (used by Bulk Mission Adder so it never renders
    //                      in the panel anywhere — that page has no map,
    //                      so the panel never displays there either)
    //   - 'playback'     → only on /#/site/<id>/control-panel/past-mission/<mid>
    //                      (Mission Playback — Video Validation lives here)
    //   - undefined      → "always visible" (default; backward compatible)
    //
    // Scripts whose scope doesn't match the current URL are:
    //   1. Hidden from the rendered panel
    //   2. Silently skipped by HOTKEY_FIRED routing
    //
    // Cross-frame: we read window.top so both TOP and IFRAME contexts
    // see the same SPA URL (same-origin within percepto.app).
    // ============================================================
    function getUrlScope() {
        let pathname = '';
        let hash = '';
        try {
            const top = window.top || window;
            pathname = top.location.pathname || '';
            hash = top.location.hash || '';
        } catch (e) {
            // Cross-origin guard (shouldn't trigger on percepto.app) — fall
            // back to the iframe's own URL so we degrade gracefully.
            pathname = location.pathname || '';
            hash = location.hash || '';
        }
        if (/^\/admin\/percepto\/availableapp\/merge_available_apps\/step\d+\//.test(pathname)) {
            return 'admin-merge';
        }
        if (/#\/site\/\d+\/control-panel\/site-setup/.test(hash)) return 'site-setup';
        if (/#\/site\/\d+\/control-panel\/mission-bank/.test(hash)) return 'mission-bank';
        // v1.35 — live drone view (video + telemetry page). No .map-tools
        // exists here, so the TOP frame injects a floating gear instead
        // (see syncFloatingButton).
        if (/#\/site\/\d+\/live_drone\//.test(hash)) return 'live-drone';
        // v1.45 — Mission Playback (past-mission viewer). Same react-pages
        // iframe + .map-tools as Site Setup, so the docked gear just works;
        // scope:'playback' scripts (Video Validation) show only here.
        if (/#\/site\/\d+\/control-panel\/past-mission\//.test(hash)) return 'playback';
        // v1.37 — Data View (legacy Angular app, single frame, map in TOP,
        // no .map-tools). Gets the same floating gear as live-drone so
        // unscoped scripts (Map Styler etc.) stay reachable there.
        if (/#\/site\/\d+\/data_view\//.test(hash)) return 'data-view';
        return 'other';
    }

    // Site-Setup-scoped scripts (scope:'site-setup') also appear on
    // admin-merge so the workflow stays coherent — Bulk Mission Adder's
    // admin page is part of the Site Setup mental model even though the
    // URL shape is different. Mission Bank scope stays strict.
    function scopeMatches(scriptScope) {
        if (!scriptScope) return true; // unscoped scripts always show
        const current = state.urlScope || getUrlScope();
        if (scriptScope === current) return true;
        if (scriptScope === 'site-setup' && current === 'admin-merge') return true;
        // v1.38 — Data View draws the 👁 mission-preview overlay, so the
        // Mission Bank cards (which own its toggles) must be reachable there.
        if (scriptScope === 'mission-bank' && current === 'data-view') return true;
        return false;
    }

    // ============================================================
    // 2. STATE
    // ============================================================
    const state = {
        channel: null,
        // v1.22 — current URL scope for page-aware filtering. Recomputed
        // on hashchange. See getUrlScope() above.
        urlScope: 'other',
        // scriptId -> { name, version, toggles, hotkeys, frame, lastSeen }
        registry: new Map(),
        // { [scriptId]: { [toggleId]: bool } }
        prefs: {},
        // { [scriptId]: { [hotkeyId]: 'Shift+O' } }   // user overrides
        hotkeys: {},
        buttonEl: null,
        panelEl: null,
        scrollEl: null,     // v1.40 — inner scroll container (renderPanel writes here)
        // v1.40 — user panel geometry. locked = click-outside won't close.
        // pos/size = viewport px once the user drags/resizes; null = default
        // (anchored under the gear, content-sized). Persisted in PANEL_UI_KEY.
        panelUi: { locked: false, pos: null, size: null },
        panelOpen: false,
        rebindingFor: null, // { scriptId, hotkeyId } while capturing a new key combo
        injectTries: 0,
        expanded: {},       // Advanced section keys -> bool (open/closed)
        // GitHub PAT for fetching private-repo KMLs.
        // 'unknown' | 'missing' | 'testing' | 'valid' | 'invalid' | 'error'
        tokenStatus: 'unknown',
        tokenStatusMsg: '',
        tokenInputVisible: false, // only true after Edit click — keeps PAT off-screen by default
        // Group/section open state. Default = closed (undefined = collapsed).
        // Reset each time the panel is opened so it always starts tidy.
        sectionsOpen: {},
        // Transient error message shown when a hotkey rebind collides with
        // an existing binding. Cleared on next user action OR auto-clears
        // after REBIND_ERROR_TIMEOUT_MS.
        rebindError: null,
        rebindErrorTimer: null,
        // PAT (GitHub Connection) section state — separately collapsible
        // from script sections, default closed so the panel stays compact.
        tokenSectionOpen: false,
    };

    console.log(`${TAG} v${VERSION} loading`);

    // ============================================================
    // 3. PREFS
    // ============================================================
    function loadPrefs() {
        try { state.prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch (e) { state.prefs = {}; }
        try { state.hotkeys = JSON.parse(localStorage.getItem(HOTKEYS_KEY) || '{}'); } catch (e) { state.hotkeys = {}; }
        try {
            const ui = JSON.parse(localStorage.getItem(PANEL_UI_KEY) || '{}');
            state.panelUi = { locked: !!ui.locked, pos: ui.pos || null, size: ui.size || null };
        } catch (e) { state.panelUi = { locked: false, pos: null, size: null }; }
    }
    function savePrefs() {
        if (_mirrorSaveTimer) { clearTimeout(_mirrorSaveTimer); _mirrorSaveTimer = null; }
        lsSetMirrored(PREFS_KEY, JSON.stringify(state.prefs));
        lsSetMirrored(HOTKEYS_KEY, JSON.stringify(state.hotkeys));
    }
    // v1.59 — settings mirrored from OTHER frames/tabs are saved once, shortly
    // after the last one, instead of on every message. On page load every
    // script's settings are echoed to every Control Panel copy (top + iframe,
    // every open tab); saving per message meant thousands of full-prefs
    // stringify + localStorage + GM_setValue writes (measured 2 s per load).
    // Changes the user makes in THIS panel still save immediately.
    let _mirrorSaveTimer = null;
    function savePrefsSoon() {
        if (_mirrorSaveTimer) return;
        _mirrorSaveTimer = setTimeout(() => {
            _mirrorSaveTimer = null;
            try { savePrefs(); } catch (e) { console.error(`${TAG} deferred settings save failed:`, e); }
        }, 400);
    }
    window.addEventListener('pagehide', () => {
        if (!_mirrorSaveTimer) return;
        try { savePrefs(); } catch (e) { console.error(`${TAG} settings save on page exit failed:`, e); }
    });
    function savePanelUi() {
        lsSetMirrored(PANEL_UI_KEY, JSON.stringify(state.panelUi));
    }
    // v1.31 — Lite/Full mode (shared localStorage, see MODE_KEY note above).
    // Anything other than the literal 'full' is treated as LITE (the safe
    // default), so an unset/garbage value never accidentally unlocks builders.
    function getMode() {
        try { return localStorage.getItem(MODE_KEY) === 'full' ? 'full' : 'lite'; }
        catch (e) { return 'lite'; }
    }
    function isFull() { return getMode() === 'full'; }
    function setMode(mode) {
        lsSetMirrored(MODE_KEY, mode === 'full' ? 'full' : 'lite');
    }
    function getModeLogin() {
        try { return localStorage.getItem(MODE_LOGIN_KEY) || ''; } catch (e) { return ''; }
    }
    function isCsmUser() {
        try { return localStorage.getItem(MODE_CSM_KEY) === '1'; } catch (e) { return false; }
    }
    // v1.44 — GM-mirrored localStorage. Percepto's sign-out flow wipes origin
    // localStorage, so every panel setting (prefs/hotkeys/panel geometry/mode)
    // reset to defaults each weekly session expiry (reported by ChrisS-AIM).
    // GM storage lives extension-side and survives the wipe: every persisted
    // key is mirrored there on write (lsSetMirrored) and restored at load ONLY
    // when the localStorage copy is MISSING (null = the wipe signature). An
    // existing localStorage value always wins, so normal operation is
    // unchanged; if GM storage is unavailable, gmGet/gmSet no-op and behavior
    // degrades to the old localStorage-only path. Note: GM storage is shared
    // across prod/QA origins, so a wiped origin restores the settings last
    // saved on EITHER — acceptable (same user, same preferences).
    const GM_LS_BACKUP_PREFIX = 'aim-cp-ls-backup:';
    const MIRRORED_LS_KEYS = [PREFS_KEY, HOTKEYS_KEY, PANEL_UI_KEY, MODE_KEY, MODE_CSM_KEY, MODE_LOGIN_KEY, PROFILE_STATE_KEY, PROFILE_SLOTS_KEY, USER_PROFILES_KEY, FAVS_KEY, FAVS_BY_PROFILE_KEY];
    function lsSetMirrored(key, value) {
        try { localStorage.setItem(key, value); } catch (e) {}
        gmSet(GM_LS_BACKUP_PREFIX + key, String(value));
    }
    function restoreLsFromGmBackup() {
        let restored = 0;
        MIRRORED_LS_KEYS.forEach((key) => {
            try {
                const live = localStorage.getItem(key);
                const backup = gmGet(GM_LS_BACKUP_PREFIX + key, null);
                if (live !== null) {
                    // Live value wins — never overwrite it. But SEED the backup
                    // from it, so users who installed before v1.44 (backup still
                    // empty) are covered by the very next sign-out, not only
                    // after their next settings change.
                    if (backup !== live) gmSet(GM_LS_BACKUP_PREFIX + key, live);
                    return;
                }
                if (typeof backup !== 'string') return; // nothing mirrored yet (fresh install)
                localStorage.setItem(key, backup);
                restored++;
            } catch (e) { console.warn(`${TAG} GM-backup restore failed for ${key}:`, e); }
        });
        if (restored > 0) console.log(`${TAG} restored ${restored} setting key(s) from GM backup (localStorage was wiped — likely Percepto sign-out)`);
    }
    // Run the restore BEFORE anything reads mode or prefs (ACTIVE_MODE below,
    // loadPrefs at init). Other AIM scripts may read aim-mode before this runs
    // (userscript order isn't guaranteed) — they fall back to Lite for that one
    // page load and self-heal on the next, same as today.
    restoreLsFromGmBackup();
    // The mode the page actually LOADED with — i.e. what every script's init
    // guard read. resolveMode() may change MODE_KEY later (async), but that
    // only takes effect on the next reload, so the banner compares this against
    // getMode() to decide whether to nudge a reload.
    const ACTIVE_MODE = getMode();

    // Resolve CSM status against the whitelist and cache the mode. Runs once a
    // token is available. Writes MODE_KEY; guards read it at INIT so the change
    // applies on the NEXT reload (we surface a reload nudge when it flips). On
    // any failure (no token / network / parse) we DON'T downgrade — we leave the
    // cached mode untouched, so a resolved CSM isn't knocked back to Lite by a
    // transient blip, and an unresolved user simply stays Lite (safe default).
    let modeResolving = false;
    let modeResolveDone = false; // run-once per page load (reset only on token CHANGE)
    function resolveMode() {
        const token = getToken();
        if (!token || typeof GM_xmlhttpRequest !== 'function' || modeResolving || modeResolveDone) return;
        modeResolving = true;
        ghJson('https://api.github.com/user', token, (me) => {
            const login = me && me.login;
            if (!login) { modeResolving = false; return; }
            lsSetMirrored(MODE_LOGIN_KEY, login);
            const url = `https://api.github.com/repos/${KMLS_REPO}/contents/${CSM_WHITELIST_PATH}?ref=${KMLS_BRANCH}`;
            ghJson(url, token, (file) => {
                modeResolving = false;
                modeResolveDone = true;
                let list = null;
                try {
                    // contents API returns base64 in .content; decode then parse.
                    const txt = file && file.content ? atob(file.content.replace(/\n/g, '')) : null;
                    list = txt ? (JSON.parse(txt).csms || []) : null;
                } catch (e) { console.warn(`${TAG} csm-whitelist parse failed:`, e); }
                if (!Array.isArray(list)) {
                    console.warn(`${TAG} csm-whitelist unavailable — leaving mode as ${getMode()} (login ${login})`);
                    return; // don't downgrade on a missing/garbled list
                }
                const isCsm = list.some(u => String(u).toLowerCase() === login.toLowerCase());
                lsSetMirrored(MODE_CSM_KEY, isCsm ? '1' : '0');
                const prev = getMode();
                let raw = null;
                try { raw = localStorage.getItem(MODE_KEY); } catch (e) {}
                if (!isCsm) {
                    // Non-CSMs are always Lite — enforce it (overrides a stray
                    // value). The console escape hatch only matters when the
                    // list can't be fetched, which returns earlier without
                    // reaching here, so this never strands a real CSM.
                    setMode('lite');
                } else if (raw !== 'full' && raw !== 'lite') {
                    // First resolution for a CSM → default to Full. An explicit
                    // prior choice (full, or a Lite "preview") is respected.
                    setMode('full');
                }
                const newMode = getMode();
                console.log(`${TAG} mode resolved: ${login} → CSM=${isCsm}, mode=${newMode}${newMode !== prev ? ` (was ${prev}; reload to apply)` : ''}`);
                // Deliberately NO renderPanel() here — the cached mode only
                // matters on the next reload, and re-rendering an OPEN panel from
                // an async callback wipes checkboxes mid-click + flickers the
                // panel. The banner reflects the new mode on the next render.
            });
        });
    }
    // Minimal GitHub GET → parsed JSON via GM_xmlhttpRequest (page-CORS-proof).
    function ghJson(url, token, cb) {
        try {
            GM_xmlhttpRequest({
                method: 'GET', url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                },
                onload: (resp) => {
                    if (resp.status >= 200 && resp.status < 300) {
                        let data = null;
                        try { data = JSON.parse(resp.responseText); } catch (e) {}
                        cb(data);
                    } else { console.warn(`${TAG} GET ${url} → HTTP ${resp.status}`); cb(null); }
                },
                onerror: () => { console.warn(`${TAG} GET ${url} network error`); cb(null); },
                ontimeout: () => { console.warn(`${TAG} GET ${url} timed out`); cb(null); },
                timeout: 8000,
            });
        } catch (e) { console.warn(`${TAG} GET ${url} threw:`, e); cb(null); }
    }
    function getToggle(scriptId, toggleId, def) {
        const s = state.prefs[scriptId];
        if (s && Object.prototype.hasOwnProperty.call(s, toggleId)) return s[toggleId];
        return def;
    }
    function setToggle(scriptId, toggleId, enabled) {
        if (!state.prefs[scriptId]) state.prefs[scriptId] = {};
        state.prefs[scriptId][toggleId] = enabled;
        savePrefs();
    }
    // Reset a toggle back to the schema default. We DELETE from prefs so
    // future getToggle() falls back to the schema default cleanly. The
    // SET_TOGGLE broadcast with the default value notifies the owning
    // script — its internal toggleState updates and it can re-render.
    function resetToggleToDefault(scriptId, toggleId, def) {
        markProfileDirty();
        if (state.prefs[scriptId] && Object.prototype.hasOwnProperty.call(state.prefs[scriptId], toggleId)) {
            delete state.prefs[scriptId][toggleId];
            savePrefs();
        }
        if (state.channel) {
            state.channel.postMessage({
                type: 'SET_TOGGLE', scriptId, toggleId,
                value: def, enabled: !!def,
            });
        }
    }
    // True when the live value differs from the schema default — controls
    // the per-row reset icon's visibility. Type-aware comparison so
    // "0.5" vs 0.5 doesn't show a stale reset arrow.
    function isCustomized(t, value) {
        if (value === undefined) return false;
        if (t.type === 'number') return Number(value) !== Number(t.default);
        if (t.type === 'color') return String(value).toLowerCase() !== String(t.default || '').toLowerCase();
        if (t.type === 'select') return String(value) !== String(t.default);
        // boolean (default)
        return !!value !== !!t.default;
    }
    function getHotkey(scriptId, hotkeyId, def) {
        const s = state.hotkeys[scriptId];
        if (s && s[hotkeyId]) return s[hotkeyId];
        return def;
    }
    function setHotkey(scriptId, hotkeyId, combo) {
        if (!state.hotkeys[scriptId]) state.hotkeys[scriptId] = {};
        if (combo == null) delete state.hotkeys[scriptId][hotkeyId];
        else state.hotkeys[scriptId][hotkeyId] = combo;
        savePrefs();
    }


    // ============================================================
    // 3c. PROFILES + FAVORITES (v1.50, #336)
    //
    // A profile = a preset of toggle values: { id, name, desc, base, keep,
    // prefs, rev }. base 'defaults' = anything not in prefs sits at its
    // schema default; base 'all-off' = every script NOT in keep gets its
    // master toggles (and category masters) forced off unless prefs says
    // otherwise. All-off is applied LAZILY per script (materialiseScript)
    // because scripts register at different times / on different pages.
    //
    // Live settings are always state.prefs. Leaving "My settings", or a
    // preset you changed, stashes the live state in a slot, so switching
    // back restores it — nothing is ever lost by trying another profile.
    // Sources: built-in fallbacks < team file in the data repo (same id
    // overrides) + profiles saved on this machine.
    // ============================================================
    const BUILTIN_PROFILES = [
        { id: 'ro', name: '🚁 RO (flying)', rev: 1, base: 'all-off',
          desc: 'For flying: everything off except Issues, power lines, map nav and AIM defaults. Turn on what you need.',
          keep: ['aim-issues', 'aim-defaults', 'aim-map-nav'],
          prefs: { 'aim-styler': { 'master': true, 'distro.show': true, 'trans.show': true } } },
        { id: 'regs', name: '📋 Regulations', rev: 1, base: 'defaults', keep: [], prefs: {},
          desc: 'Regulations view (AIM defaults until the team preset is published).' },
        { id: 'stock', name: '📦 AIM defaults', rev: 1, base: 'defaults', keep: [], prefs: {},
          desc: 'Every setting as shipped.' },
    ];
    const DRAFT_ID = 'draft';   // v1.51: the unsaved profile ⏻ All off starts (kept in a slot like My settings)
    function lsJson(key, def) {
        try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null ? def : v; }
        catch (e) { console.warn(`${TAG} unreadable JSON in ${key} — using default:`, e); return def; }
    }
    function deepCopy(o) { return JSON.parse(JSON.stringify(o || {})); }
    function getProfState() {
        const r = lsJson(PROFILE_STATE_KEY, {}) || {};
        const active = typeof r.active === 'string' ? r.active : 'my';
        return {
            active,
            dirty: !!r.dirty, chosen: !!r.chosen, rev: r.rev == null ? null : r.rev,
            // v1.56 — My settings is NEVER an all-off profile. v1.50's ⏻ All off
            // stamped base 'all-off' onto it, and from then on every tool that
            // registered later had its Enable switched off behind the user's back
            // (right-click inspector died on My settings, 2026-11-17).
            base: (r.base === 'all-off' && active !== 'my') ? 'all-off' : 'defaults',
            keep: Array.isArray(r.keep) ? r.keep : [],
            done: (r.done && typeof r.done === 'object') ? r.done : {},
        };
    }
    function setProfState(ps) { lsSetMirrored(PROFILE_STATE_KEY, JSON.stringify(ps)); }
    function markProfileDirty() {
        const ps = getProfState();
        if (ps.active === 'my' || ps.active === DRAFT_ID || ps.dirty) return;
        ps.dirty = true;
        setProfState(ps);
        scheduleRender();
    }
    function validProfile(p) {
        return !!(p && typeof p.id === 'string' && p.id && typeof p.name === 'string' && p.prefs && typeof p.prefs === 'object');
    }
    function teamProfiles() {
        const c = lsJson(TEAM_PROFILES_KEY, null);
        return (c && Array.isArray(c.profiles)) ? c.profiles.filter(validProfile) : [];
    }
    function userProfiles() {
        const a = lsJson(USER_PROFILES_KEY, []);
        return Array.isArray(a) ? a.filter(validProfile) : [];
    }
    function allProfiles() {
        const out = [], seen = new Set();
        const add = (p, src) => { if (seen.has(p.id)) return; seen.add(p.id); out.push({ ...p, src }); };
        const team = teamProfiles();
        BUILTIN_PROFILES.forEach(b => { const t = team.find(x => x.id === b.id); add(t || b, t ? 'team' : 'builtin'); });
        team.forEach(t => add(t, 'team'));
        userProfiles().forEach(u => add(u, 'user'));
        return out;
    }
    // Master-ish toggle ids of a script: `master:true` booleans + category masters.
    function masterToggleIds(toggles) {
        const ids = [];
        const leaf = (c) => { if (c && c.master === true && c.id && (c.type || 'boolean') === 'boolean') ids.push(c.id); };
        (toggles || []).forEach(t => {
            if (!t) return;
            if (t.type === 'category' || t.type === 'advanced') {
                if (t.type === 'category' && t.master && t.master.id) ids.push(t.master.id);
                (t.children || []).forEach(leaf);
            } else leaf(t);
        });
        return ids;
    }
    function postToggle(scriptId, toggleId, value) {
        if (state.channel) state.channel.postMessage({ type: 'SET_TOGGLE', scriptId, toggleId, value, enabled: !!value });
    }
    // All-off base: force this script's masters off once (unless kept / explicitly set).
    function materialiseScript(script) {
        if (!script || !script.scriptId) return;
        const ps = getProfState();
        const sid = script.scriptId;
        if (ps.base !== 'all-off' || ps.done[sid] || ps.keep.includes(sid)) return;
        const ids = masterToggleIds(script.toggles);
        let n = 0;
        ids.forEach(id => {
            if (state.prefs[sid] && Object.prototype.hasOwnProperty.call(state.prefs[sid], id)) return;
            if (!state.prefs[sid]) state.prefs[sid] = {};
            state.prefs[sid][id] = false;
            postToggle(sid, id, false);
            n++;
        });
        if (n) savePrefs();   // one write per script, not per toggle (GM storage rewrites its whole blob)
        ps.done[sid] = 1;
        setProfState(ps);
        if (!ids.length) console.warn(`${TAG} profile all-off: ${sid} exposes no master toggle — left as is`);
        else if (n) console.log(`${TAG} profile all-off: ${sid} — ${n} master toggle(s) turned off`);
    }
    function echoAllToggles(script) {
        if (!script || !Array.isArray(script.toggles)) return;
        flattenToggles(script.toggles).forEach(t => postToggle(script.scriptId, t.id, getToggle(script.scriptId, t.id, t.default)));
    }
    function snapshotLive() {
        const ps = getProfState();
        return { prefs: deepCopy(state.prefs), base: ps.base, keep: ps.keep.slice(), done: deepCopy(ps.done) };
    }
    // Replace the live settings with `data` and tell every script + every other
    // Control Panel instance (TOP / iframe / other tabs keep their own copy).
    function loadLive(data, next) {
        state.prefs = deepCopy(data.prefs);
        savePrefs();
        setProfState({
            active: next.active, dirty: !!next.dirty, chosen: true, rev: next.rev == null ? null : next.rev,
            base: data.base === 'all-off' ? 'all-off' : 'defaults',
            keep: Array.isArray(data.keep) ? data.keep.slice() : [],
            done: deepCopy(data.done),
        });
        if (state.channel) state.channel.postMessage({ type: 'PREFS_REPLACED' });
        state.registry.forEach(script => { materialiseScript(script); echoAllToggles(script); });
        console.log(`${TAG} profile → ${next.active}${next.dirty ? ' (your modified copy)' : ''}`);
    }
    function stockData(p) { return { prefs: p.prefs, base: p.base, keep: p.keep || [], done: {} }; }
    function switchProfile(id) {
        const ps = getProfState();
        if (id === ps.active) { if (!ps.chosen) { ps.chosen = true; setProfState(ps); } return; }
        const slots = lsJson(PROFILE_SLOTS_KEY, {}) || {};
        // Stash what we're leaving: My settings always; a preset only if changed.
        if (ps.active === 'my' || ps.active === DRAFT_ID || ps.dirty) slots[ps.active] = snapshotLive();
        let data = null, next = { active: id, dirty: false, rev: null };
        if (slots[id] && slots[id].prefs) {
            data = slots[id];
            next.dirty = id !== 'my' && id !== DRAFT_ID;
            next.rev = ps.rev;
        } else if (id !== 'my') {
            const p = allProfiles().find(x => x.id === id);
            if (!p) { console.warn(`${TAG} profile "${id}" not found — staying on ${ps.active}`); return; }
            data = stockData(p);
            next.rev = p.rev == null ? null : p.rev;
        }
        lsSetMirrored(PROFILE_SLOTS_KEY, JSON.stringify(slots));
        if (data) loadLive(data, next);
        else setProfState({ ...ps, active: 'my', dirty: false, chosen: true, rev: null });   // first "My settings": start from what is live
        state.profileSwitched = true;
    }
    // ↺ on a modified preset: drop your copy, back to the preset as published.
    function resetProfileToStock() {
        const ps = getProfState();
        const p = allProfiles().find(x => x.id === ps.active);
        if (!p) return;
        const slots = lsJson(PROFILE_SLOTS_KEY, {}) || {};
        delete slots[p.id];
        lsSetMirrored(PROFILE_SLOTS_KEY, JSON.stringify(slots));
        dropFavsFor(p.id);
        loadLive(stockData(p), { active: p.id, dirty: false, rev: p.rev });
        state.profileSwitched = true;
    }
    // Builder: every registered script's masters off NOW, and later-registering
    // scripts follow (base all-off). Then tick on what the profile should keep.
    function allOffNow() {
        if (!confirm('Start a NEW profile with everything off?\n\nEvery tool\'s master switch (and every Map Display category) goes off in a separate "New profile". The profile you are on now is left exactly as it is — switch back any time.\n\nThen turn on only what the new profile should have and use 💾 Save as… (or ⬆ Publish to team).')) return;
        // v1.51: never edits the profile you were on (it overwrote My settings in v1.50).
        const ps0 = getProfState();
        const slots0 = lsJson(PROFILE_SLOTS_KEY, {}) || {};
        if (ps0.active === 'my' || (ps0.active !== DRAFT_ID && ps0.dirty)) slots0[ps0.active] = snapshotLive();
        delete slots0[DRAFT_ID];
        lsSetMirrored(PROFILE_SLOTS_KEY, JSON.stringify(slots0));
        if (ps0.active !== DRAFT_ID) dropFavsFor(DRAFT_ID);   // a fresh draft starts with no stars
        const ps = { active: DRAFT_ID, dirty: false, chosen: true, rev: null, base: 'all-off', keep: [], done: {} };
        let n = 0;
        state.registry.forEach(script => {
            masterToggleIds(script.toggles).forEach(id => {
                if (!state.prefs[script.scriptId]) state.prefs[script.scriptId] = {};
                state.prefs[script.scriptId][id] = false;
                postToggle(script.scriptId, id, false);
                n++;
            });
            ps.done[script.scriptId] = 1;
        });
        savePrefs();
        setProfState(ps);
        if (state.channel) state.channel.postMessage({ type: 'PREFS_REPLACED' });
        state.profileSwitched = true;
        console.log(`${TAG} all off — ${n} master toggle(s) across ${state.registry.size} script(s)`);
    }
    function slugify(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'profile'; }
    function saveUserProfiles(list) { lsSetMirrored(USER_PROFILES_KEY, JSON.stringify(list)); }
    function saveProfileAs() {
        const name = (prompt('Save the current settings as a profile.\n\nName:') || '').trim();
        if (!name) return;
        const list = userProfiles();
        const existing = list.find(p => p.name.toLowerCase() === name.toLowerCase());
        if (existing && !confirm(`Replace your saved profile "${existing.name}"?`)) return;
        const snap = snapshotLive();
        const prof = { id: existing ? existing.id : `u-${slugify(name)}-${Date.now().toString(36)}`, name, desc: '', base: snap.base, keep: snap.keep, prefs: snap.prefs, favs: getFavs(), rev: Date.now() };
        saveUserProfiles(existing ? list.map(p => p.id === existing.id ? prof : p) : list.concat([prof]));
        const ps = getProfState();
        const slots = lsJson(PROFILE_SLOTS_KEY, {}) || {};
        if (ps.active === 'my') slots.my = snap;
        delete slots[prof.id];
        delete slots[DRAFT_ID];   // the draft became this profile
        lsSetMirrored(PROFILE_SLOTS_KEY, JSON.stringify(slots));
        dropFavsFor(prof.id); dropFavsFor(DRAFT_ID);   // the saved profile now carries the stars
        setProfState({ ...ps, active: prof.id, dirty: false, chosen: true, rev: prof.rev });
        console.log(`${TAG} profile saved: ${name}`);
    }
    function deleteActiveUserProfile() {
        const ps = getProfState();
        const list = userProfiles();
        const p = list.find(x => x.id === ps.active);
        if (!p) return;
        if (!confirm(`Delete your saved profile "${p.name}"?\n\nYour current settings stay as they are (they become "My settings").`)) return;
        saveUserProfiles(list.filter(x => x.id !== p.id));
        const slots = lsJson(PROFILE_SLOTS_KEY, {}) || {};
        delete slots[p.id];
        lsSetMirrored(PROFILE_SLOTS_KEY, JSON.stringify(slots));
        setProfState({ ...ps, active: 'my', dirty: false, rev: null });
    }
    // Copy / import: a profile travels as one line of text (chat, email).
    const PROFILE_CODE_PREFIX = 'AIMPROFILE1:';
    function b64enc(str) { return btoa(unescape(encodeURIComponent(str))); }
    function b64dec(b64) { return decodeURIComponent(escape(atob(String(b64).replace(/\s+/g, '')))); }
    function activeProfileName() {
        const ps = getProfState();
        if (ps.active === 'my') return 'My settings';
        if (ps.active === DRAFT_ID) return 'New profile';
        const p = allProfiles().find(x => x.id === ps.active);
        return p ? p.name : 'Profile';
    }
    function copyText(text) {
        const fallback = () => {
            try {
                const ta = document.createElement('textarea');
                ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0';
                document.body.appendChild(ta); ta.select();
                const ok = document.execCommand('copy');
                ta.remove();
                if (!ok) throw new Error('execCommand copy refused');
                return true;
            } catch (e) {
                console.warn(`${TAG} clipboard unavailable — showing the text instead:`, e);
                prompt('Copy this (Ctrl+C):', text);
                return false;
            }
        };
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).catch(fallback); return; }
        } catch (e) { /* fall through */ }
        fallback();
    }
    function exportProfileCode() {
        const snap = snapshotLive();
        const who = getModeLogin();
        const obj = { name: `${activeProfileName()}${who ? ` (${who})` : ''}`, base: snap.base, keep: snap.keep, prefs: snap.prefs, favs: getFavs() };
        copyText(PROFILE_CODE_PREFIX + b64enc(JSON.stringify(obj)));
        alert('Profile copied.\n\nSend that text to a coworker — they open ⚙ → Profile ⋯ → 📥 Import and paste it.');
    }
    function importProfileCode() {
        const raw = (prompt('Paste the profile text a coworker sent you:') || '').trim();
        if (!raw) return;
        let obj = null;
        try {
            if (raw.indexOf(PROFILE_CODE_PREFIX) !== 0) throw new Error('not an AIM profile (missing prefix)');
            obj = JSON.parse(b64dec(raw.slice(PROFILE_CODE_PREFIX.length)));
            if (!obj || typeof obj.prefs !== 'object' || !obj.prefs) throw new Error('no settings inside');
        } catch (e) {
            console.error(`${TAG} profile import failed:`, e);
            alert(`That text is not a valid AIM profile (${e.message}). Ask them to copy it again.`);
            return;
        }
        const name = (prompt('Name for this profile:', String(obj.name || 'Imported profile')) || '').trim();
        if (!name) return;
        const prof = { id: `u-${slugify(name)}-${Date.now().toString(36)}`, name, desc: 'imported', base: obj.base === 'all-off' ? 'all-off' : 'defaults', keep: Array.isArray(obj.keep) ? obj.keep : [], prefs: obj.prefs, favs: Array.isArray(obj.favs) ? obj.favs.filter(x => typeof x === 'string') : [], rev: Date.now() };
        saveUserProfiles(userProfiles().concat([prof]));
        switchProfile(prof.id);
    }
    // Team presets live in the private data repo (same PAT as the KMLs).
    function ghRequest(method, url, token, body, cb) {
        try {
            GM_xmlhttpRequest({
                method, url,
                headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
                data: body ? JSON.stringify(body) : undefined,
                onload: (resp) => { let data = null; try { data = JSON.parse(resp.responseText); } catch (e) {} cb(resp.status, data); },
                onerror: () => cb(0, null),
                ontimeout: () => cb(0, null),
                timeout: 15000,
            });
        } catch (e) { console.error(`${TAG} ${method} ${url} threw:`, e); cb(0, null); }
    }
    const TEAM_PROFILES_URL = `https://api.github.com/repos/${KMLS_REPO}/contents/${TEAM_PROFILES_PATH}`;
    let teamFetchDone = false;
    function fetchTeamProfiles(force) {
        const token = getToken();
        if (!token || typeof GM_xmlhttpRequest !== 'function' || (teamFetchDone && !force)) return;
        teamFetchDone = true;
        ghRequest('GET', `${TEAM_PROFILES_URL}?ref=${KMLS_BRANCH}`, token, null, (status, file) => {
            if (status === 404) { console.log(`${TAG} no team profiles published yet (${TEAM_PROFILES_PATH}) — using built-in RO / Regulations`); return; }
            if (status < 200 || status >= 300 || !file || !file.content) { console.warn(`${TAG} team profiles fetch failed (HTTP ${status}) — keeping the cached copy`); return; }
            try {
                const parsed = JSON.parse(b64dec(file.content));
                const list = (parsed && Array.isArray(parsed.profiles)) ? parsed.profiles.filter(validProfile) : null;
                if (!list) throw new Error('no profiles array');
                try { localStorage.setItem(TEAM_PROFILES_KEY, JSON.stringify({ at: Date.now(), profiles: list })); } catch (e) { console.warn(`${TAG} could not cache team profiles:`, e); }
                console.log(`${TAG} team profiles: ${list.map(p => p.name).join(', ') || '(none)'}`);
                refreshActiveTeamProfile();
                scheduleRender();
            } catch (e) { console.warn(`${TAG} team profiles file unreadable:`, e); }
        });
    }
    // On an UNMODIFIED team preset, pick up a newer published version automatically.
    function refreshActiveTeamProfile() {
        const ps = getProfState();
        if (ps.active === 'my' || ps.dirty) return;
        const p = allProfiles().find(x => x.id === ps.active);
        if (!p || p.src === 'user' || p.rev == null || p.rev === ps.rev) return;
        console.log(`${TAG} profile "${p.name}" was updated by the team — applying the new version`);
        loadLive(stockData(p), { active: p.id, dirty: false, rev: p.rev });
    }
    function publishTeamProfile() {
        if (!isFull()) return;
        const token = getToken();
        if (!token) { alert('No GitHub token saved — set it in GitHub Connection first.'); return; }
        const ps = getProfState();
        const cur = allProfiles().find(x => x.id === ps.active);
        const ans = (prompt('Publish your CURRENT settings as a team profile (everyone gets it on their next page load).\n\nType  ro  or  regs  to replace that preset, or a new name to add one:', cur && cur.src !== 'user' ? cur.id : '') || '').trim();
        if (!ans) return;
        const low = ans.toLowerCase();
        const builtin = BUILTIN_PROFILES.find(b => b.id === low && b.id !== 'stock');
        const id = builtin ? builtin.id : `t-${slugify(ans)}`;
        const name = builtin ? builtin.name : ans;
        const snap = snapshotLive();
        const prof = { id, name, desc: builtin ? builtin.desc : '', base: snap.base, keep: snap.keep, prefs: snap.prefs, favs: getFavs(), rev: Date.now(), by: getModeLogin() || '' };
        if (!confirm(`Publish "${name}" to the whole team?\n\nIt replaces the team's current "${name}" preset. People who changed their copy keep their changes.`)) return;
        ghRequest('GET', `${TEAM_PROFILES_URL}?ref=${KMLS_BRANCH}`, token, null, (status, file) => {
            let list = [], sha;
            if (status === 200 && file && file.content) {
                sha = file.sha;
                try { const parsed = JSON.parse(b64dec(file.content)); if (parsed && Array.isArray(parsed.profiles)) list = parsed.profiles.filter(validProfile); }
                catch (e) { console.error(`${TAG} publish: existing ${TEAM_PROFILES_PATH} unreadable:`, e); alert('Publish stopped: the existing team profile file could not be read (see console). Nothing was changed.'); return; }
            } else if (status !== 404) {
                console.error(`${TAG} publish: GET failed HTTP ${status}`);
                alert(`Publish failed: could not read the team file (HTTP ${status}). Nothing was changed.`);
                return;
            }
            list = list.filter(p => p.id !== id).concat([prof]);
            const body = { message: `cp-profiles: ${name} (by ${prof.by || 'unknown'})`, branch: KMLS_BRANCH, content: b64enc(JSON.stringify({ profiles: list }, null, 1)) };
            if (sha) body.sha = sha;
            ghRequest('PUT', TEAM_PROFILES_URL, token, body, (st2) => {
                if (st2 < 200 || st2 >= 300) {
                    console.error(`${TAG} publish: PUT failed HTTP ${st2}`);
                    alert(`Publish failed (HTTP ${st2}). ${st2 === 403 || st2 === 404 ? 'Your token needs Contents: Read and write on the data repo.' : 'Nothing was changed.'}`);
                    return;
                }
                try { localStorage.setItem(TEAM_PROFILES_KEY, JSON.stringify({ at: Date.now(), profiles: list })); } catch (e) { console.warn(`${TAG} could not cache team profiles:`, e); }
                const slots = lsJson(PROFILE_SLOTS_KEY, {}) || {};
                if (getProfState().active === 'my') slots.my = snapshotLive();
                delete slots[id];
                delete slots[DRAFT_ID];
                lsSetMirrored(PROFILE_SLOTS_KEY, JSON.stringify(slots));
                dropFavsFor(id); dropFavsFor(DRAFT_ID);
                setProfState({ ...getProfState(), active: id, dirty: false, chosen: true, rev: prof.rev });
                console.log(`${TAG} published team profile ${id}`);
                alert(`Published "${name}". Coworkers get it on their next page load.`);
                if (state.panelOpen) renderPanel();
            });
        });
    }
    // ---- favorites ----
    // v1.51 — favorites are PER PROFILE. Order of precedence for the active
    // profile: your own stars for it (set the first time you star / unstar
    // there) → the stars the profile was saved / published with → for My
    // settings, the pre-1.51 global list. Starring never marks a preset
    // "modified", so team updates to its settings keep arriving.
    function favMap() { const m = lsJson(FAVS_BY_PROFILE_KEY, {}); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; }
    function strList(a) { return Array.isArray(a) ? a.filter(x => typeof x === 'string') : []; }
    function getFavs() {
        const id = getProfState().active;
        const m = favMap();
        if (Array.isArray(m[id])) return strList(m[id]);
        if (id === 'my') return strList(lsJson(FAVS_KEY, []));
        const p = allProfiles().find(x => x.id === id);
        return p ? strList(p.favs) : [];
    }
    function toggleFav(key) {
        const a = getFavs();
        const i = a.indexOf(key);
        if (i === -1) a.push(key); else a.splice(i, 1);
        const m = favMap();
        m[getProfState().active] = a;
        lsSetMirrored(FAVS_BY_PROFILE_KEY, JSON.stringify(m));
    }
    function dropFavsFor(id) {
        const m = favMap();
        if (!Object.prototype.hasOwnProperty.call(m, id)) return;
        delete m[id];
        lsSetMirrored(FAVS_BY_PROFILE_KEY, JSON.stringify(m));
    }
    // Find a toggle (or a category master) inside a script's schema, with its parent label.
    function findToggleCtx(toggles, id) {
        for (const t of (toggles || [])) {
            if (!t) continue;
            if (t.type === 'category' || t.type === 'advanced') {
                if (t.type === 'category' && t.master && t.master.id === id) return { t: { id, type: 'boolean', default: t.master.default, label: t.label || id }, parent: '' };
                for (const c of (t.children || [])) { if (c && c.id === id && c.type !== 'header') return { t: c, parent: t.label || '' }; }
            } else if (t.id === id && t.type !== 'header') return { t, parent: '' };
        }
        return null;
    }
    function favStarHtml(scriptId, toggleId) {
        const key = `${scriptId}|${toggleId}`;
        const on = !!(state._favSet && state._favSet.has(key));
        return `<button data-fav="${escapeAttr(key)}" title="${on ? 'Remove from Favorites' : 'Add to Favorites (pinned at the top of the panel)'}" style="background:transparent;border:none;cursor:pointer;padding:0 2px;font-size:12px;line-height:1;color:${on ? '#ffd24a' : 'rgba(255,255,255,0.22)'}">${on ? '★' : '☆'}</button>`;
    }

    // ============================================================
    // 3b. GITHUB TOKEN (GM_setValue — per-extension storage,
    //     not localStorage. Other scripts on the same page can
    //     read localStorage but not GM storage.)
    // ============================================================
    function gmGet(key, def) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, def);
        } catch (e) {}
        return def;
    }
    function gmSet(key, value) {
        try {
            if (typeof GM_setValue === 'function') { GM_setValue(key, value); return true; }
        } catch (e) {}
        return false;
    }
    function getToken() {
        const t = gmGet(TOKEN_KEY, '');
        return typeof t === 'string' ? t : '';
    }
    function setToken(value) {
        gmSet(TOKEN_KEY, value || '');
        state.tokenStatus = value ? 'unknown' : 'missing';
        state.tokenStatusMsg = '';
        // GM storage is per-script in Tampermonkey — other scripts cannot
        // read this panel's namespace. So we broadcast the token over the
        // control channel for any script that needs it. BroadcastChannel
        // is same-origin, in-browser only; nothing leaves the machine.
        if (state.channel) {
            state.channel.postMessage({ type: 'TOKEN_VALUE', token: value || '' });
            state.channel.postMessage({ type: 'REFETCH_KMLS' });
        }
        // v1.31 — a new/changed token means we can (re-)resolve CSM status.
        modeResolving = false;
        modeResolveDone = false;
        if (value) resolveMode();
        if (value) fetchTeamProfiles(true);
    }
    // Verifies the PAT by hitting the contents API for the KMLs repo root.
    // Uses GM_xmlhttpRequest so the request bypasses page CORS rules.
    function testToken(value, cb) {
        if (!value) { cb('missing', 'No token entered'); return; }
        if (typeof GM_xmlhttpRequest !== 'function') {
            cb('error', 'GM_xmlhttpRequest unavailable (check @grant headers)');
            return;
        }
        try {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `https://api.github.com/repos/${KMLS_REPO}/contents/?ref=${KMLS_BRANCH}`,
                headers: {
                    'Authorization': `Bearer ${value}`,
                    'Accept': 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                },
                onload: (resp) => {
                    if (resp.status >= 200 && resp.status < 300) {
                        let count = 0;
                        try { count = (JSON.parse(resp.responseText) || []).length; } catch (e) {}
                        cb('valid', `${count} file${count === 1 ? '' : 's'} in repo`);
                    } else if (resp.status === 401) {
                        cb('invalid', 'Token rejected (401) — check it has Contents: Read');
                    } else if (resp.status === 404) {
                        cb('invalid', 'Repo not found (404) — check token has access to this repo');
                    } else {
                        cb('error', `HTTP ${resp.status}`);
                    }
                },
                onerror: () => cb('error', 'Network error'),
                ontimeout: () => cb('error', 'Timed out'),
                timeout: 8000,
            });
        } catch (e) {
            cb('error', e.message || 'Unknown error');
        }
    }

    // ============================================================
    // 4. CHANNEL
    // ============================================================
    function setupChannel() {
        try {
            state.channel = new BroadcastChannel(CHANNEL_NAME);
            state.channel.onmessage = handleMessage;
        } catch (e) {
            console.error(`${TAG} BroadcastChannel unavailable:`, e);
        }
    }

    function handleMessage(event) {
        const msg = event.data || {};
        if (msg.type === 'REGISTER') {
            handleRegister(msg);
            // New script just came online — if we have a token, hand it
            // over so the script can use it for any private-repo fetches.
            const token = getToken();
            if (token && state.channel) {
                state.channel.postMessage({ type: 'TOKEN_VALUE', token });
            }
        } else if (msg.type === 'UNREGISTER' && msg.scriptId) {
            state.registry.delete(msg.scriptId);
            if (state.panelOpen) renderPanel();
        } else if (msg.type === 'SET_TOGGLE' && msg.scriptId && msg.toggleId !== undefined) {
            // A script changed one of its settings (e.g. toggled via hotkey).
            // Mirror into our prefs so UI stays in sync. Don't re-broadcast.
            // v1.24: skip the re-render when the new value matches what's
            // already in prefs — every SET_TOGGLE echo from REGISTER bounces
            // back here, and without this guard each one triggered a full
            // renderPanel(), destroying inputs the user just clicked.
            const v = msg.value !== undefined ? msg.value : msg.enabled;
            const prev = state.prefs[msg.scriptId] && state.prefs[msg.scriptId][msg.toggleId];
            // v1.59: an unchanged value is not saved at all, and a changed one
            // is saved once after the burst (savePrefsSoon), not per message.
            if (prev === v) return;
            if (!state.prefs[msg.scriptId]) state.prefs[msg.scriptId] = {};
            state.prefs[msg.scriptId][msg.toggleId] = v;
            savePrefsSoon();
            if (state.panelOpen) scheduleRender();
        } else if (msg.type === 'PREFS_REPLACED') {
            // v1.50 — another Control Panel instance (other frame / tab) swapped
            // the whole settings set (profile switch). Re-read, or our stale copy
            // would be written back on the next save.
            if (_mirrorSaveTimer) { clearTimeout(_mirrorSaveTimer); _mirrorSaveTimer = null; }   // v1.59: never write the old set over the new one
            loadPrefs();
            scheduleRender();
        } else if (msg.type === 'REQUEST_TOKEN') {
            const token = getToken();
            if (token && state.channel) {
                state.channel.postMessage({ type: 'TOKEN_VALUE', token });
            }
        }
    }

    // Walks the toggles tree, unwrapping 'advanced' AND 'category' groups so
    // every leaf setting (and each category's master checkbox) is returned
    // flat. Used when echoing saved values back — without category support
    // here, child prefs never re-broadcast on REGISTER and the styler boots
    // with undefined values for ffz.show / asset.show / etc.
    function flattenToggles(toggles) {
        const out = [];
        (toggles || []).forEach(t => {
            if (!t) return;
            if (t.type === 'header') return; // purely visual divider, no stored state
            if ((t.type === 'advanced' || t.type === 'category') && Array.isArray(t.children)) {
                if (t.type === 'category' && t.master && t.master.id) {
                    out.push({ id: t.master.id, default: t.master.default });
                }
                t.children.forEach(c => { if (c && c.id) out.push(c); });
            } else if (t.id) {
                out.push(t);
            }
        });
        return out;
    }

    // v1.24 — cheap structural signature of a REGISTER payload. Used to
    // skip re-renders when a script re-registers with identical content
    // (Map Styler re-registers on every category toggle, every script
    // re-registers on REQUEST_REGISTRATIONS, etc). Doesn't include
    // lastSeen / frame so timestamp drift doesn't invalidate the cache.
    function registrationSignature(msg) {
        return JSON.stringify({
            n: msg.name, v: msg.version, g: msg.group, p: msg.priority,
            s: msg.scope, t: msg.toggles, h: msg.hotkeys,
        });
    }

    // v1.46 — "a.b.c" numeric compare; non-numeric parts compare as 0.
    function compareVersions(a, b) {
        const pa = String(a).split('.').map(x => parseInt(x, 10) || 0), pb = String(b).split('.').map(x => parseInt(x, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d < 0 ? -1 : 1; }
        return 0;
    }
    const _ignoredOldRegs = new Set();
    function handleRegister(msg) {
        if (!msg.scriptId) return;
        // v1.46 — version guard: a REGISTER from an OLDER copy of the same
        // script never replaces a newer registration. BroadcastChannel reaches
        // every tab on the origin, so a tab still running yesterday's version
        // (or an installed prod twin beside the latest copy) re-registers on
        // every REQUEST_REGISTRATIONS and silently stripped the newer
        // controls from the panel ("the Cell menu keeps disappearing",
        // 2026-10-07). Logged once per script+version so the cause is visible.
        const prevReg = state.registry.get(msg.scriptId);
        if (prevReg && prevReg.version && msg.version && compareVersions(msg.version, prevReg.version) < 0) {
            const k = `${msg.scriptId}@${msg.version}`;
            if (!_ignoredOldRegs.has(k)) {
                _ignoredOldRegs.add(k);
                console.warn(`${TAG} ignoring REGISTER from ${msg.scriptId} v${msg.version} (frame ${msg.frame || '?'}) — v${prevReg.version} is already registered. Another tab or an older installed copy of this script is still running: reload that tab, or uninstall the duplicate in Tampermonkey.`);
            }
            return;
        }
        // NOTE: a v1.31 "defense" broadcast master=false to any CSM-only tool
        // that registered in Lite. REMOVED in v1.33 — every CSM tool now
        // self-guards (inert in Lite, never registers), so it was unnecessary
        // AND could leave a tool's master toggle stuck OFF after a Lite↔Full
        // round-trip (it muted FPE's smart-altitude). Lite already hides CSM
        // sections via the visibleScripts filter; no master-poking needed.
        const prev = state.registry.get(msg.scriptId);
        const sig = registrationSignature(msg);
        const isIdentical = prev && prev.__sig === sig;
        state.registry.set(msg.scriptId, { ...msg, lastSeen: Date.now(), __sig: sig });
        // v1.50 — an "all off" profile reaches a script the first time it registers.
        materialiseScript(msg);
        // Echo back the current value for each registered setting. Carries
        // both `value` (typed) and `enabled` (bool) — scripts can read whichever
        // they're built for. Saves each script from doing its own localStorage.
        // v1.24: only echo on FIRST register of this scriptId; re-registers
        // with identical payload don't need to re-broadcast (scripts already
        // have the values from the first echo).
        if (!isIdentical && Array.isArray(msg.toggles) && state.channel) {
            flattenToggles(msg.toggles).forEach(t => {
                const value = getToggle(msg.scriptId, t.id, t.default);
                state.channel.postMessage({
                    type: 'SET_TOGGLE',
                    scriptId: msg.scriptId, toggleId: t.id,
                    value, enabled: !!value,
                });
            });
        }
        // v1.24: skip the re-render when nothing structural changed —
        // avoids the burst-of-renderPanel-on-open that was destroying
        // freshly-clicked inputs/checkboxes mid-click.
        if (!isIdentical && state.panelOpen) scheduleRender();
    }

    function requestRegistrations() {
        if (state.channel) state.channel.postMessage({ type: 'REQUEST_REGISTRATIONS' });
    }

    function broadcastToggle(scriptId, toggleId, value) {
        markProfileDirty();   // v1.50: every user-made change goes through here
        setToggle(scriptId, toggleId, value);
        if (state.channel) {
            // Send both `value` (any type) and `enabled` (bool) for compatibility
            // with scripts that only know about boolean toggles.
            state.channel.postMessage({
                type: 'SET_TOGGLE', scriptId, toggleId,
                value, enabled: !!value,
            });
        }
    }

    // v1.42 — per-tab identity, shared across frames via window.top (same-origin).
    // BroadcastChannel delivers to EVERY open tab on the origin; hotkey/action
    // messages must only execute in the tab that physically received the
    // keypress/click (a delete hotkey once crossed tabs and destroyed work).
    function aimTabId() {
        try {
            // @grant sandbox trap: a granted script's window.top is a sandbox
            // wrapper — writes there are invisible to page-context scripts.
            // Always stamp the REAL page top via unsafeWindow when it exists.
            const pw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
            const t = pw.top;
            if (!t.__AIM_TAB_ID) t.__AIM_TAB_ID = 'tab-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
            return t.__AIM_TAB_ID;
        } catch (e) { return null; }
    }

    function broadcastHotkeyFired(scriptId, hotkeyId) {
        if (state.channel) {
            state.channel.postMessage({ type: 'HOTKEY_FIRED', scriptId, hotkeyId, tabId: aimTabId() });
        }
    }

    // ============================================================
    // 5. HOTKEY ROUTING
    // ============================================================
    function comboFromEvent(e) {
        const parts = [];
        if (e.shiftKey) parts.push('Shift');
        if (e.ctrlKey) parts.push('Ctrl');
        if (e.altKey) parts.push('Alt');
        if (e.metaKey) parts.push('Meta');
        // Use e.key for the printable name (avoids KeyO/KeyA noise).
        const k = (e.key || '').toUpperCase();
        if (k && k.length > 0 && !/^(SHIFT|CONTROL|ALT|META)$/.test(k)) parts.push(k);
        return parts.join('+');
    }

    function eventMatchesCombo(e, combo) {
        if (!combo) return false;
        return comboFromEvent(e).toUpperCase() === combo.toUpperCase();
    }

    // Returns { scriptId, hotkeyId, label } of the hotkey currently bound to
    // `combo`, excluding (skipScriptId, skipHotkeyId) which is the one being
    // rebound. null if no conflict. Used to prevent two scripts from racing
    // for the same key combo.
    // Sets a transient rebind error message that auto-clears after the
    // timeout. Cancels any previously-pending clear.
    function setRebindError(msg) {
        state.rebindError = msg;
        if (state.rebindErrorTimer) {
            clearTimeout(state.rebindErrorTimer);
            state.rebindErrorTimer = null;
        }
        if (msg) {
            state.rebindErrorTimer = setTimeout(() => {
                state.rebindError = null;
                state.rebindErrorTimer = null;
                if (state.panelOpen) renderPanel();
            }, REBIND_ERROR_TIMEOUT_MS);
        }
    }

    function findHotkeyConflict(combo, skipScriptId, skipHotkeyId) {
        if (!combo) return null;
        const target = combo.toUpperCase();
        for (const [scriptId, script] of state.registry) {
            if (!Array.isArray(script.hotkeys)) continue;
            for (const hk of script.hotkeys) {
                if (scriptId === skipScriptId && hk.id === skipHotkeyId) continue;
                const bound = getHotkey(scriptId, hk.id, hk.default);
                if (bound && bound.toUpperCase() === target) {
                    return { scriptId, hotkeyId: hk.id, label: hk.label || hk.id };
                }
            }
        }
        return null;
    }

    function inputGuard(e) {
        const el = e.target;
        if (!el) return false;
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
        if (el.isContentEditable) return true;
        if (el.closest && (el.closest('.ant-input') || el.closest('.ant-select'))) return true;
        if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
        return false;
    }

    // Listen for SPA navigation that changes the URL scope. Attach to
    // window.top so IFRAME instances see the SPA-level hash change. TOP
    // instance attaches to its own window. Recomputes state.urlScope and
    // re-renders if the value actually changed.
    function installScopeWatcher() {
        const update = () => {
            const next = getUrlScope();
            if (next !== state.urlScope) {
                state.urlScope = next;
                syncFloatingButton();
                if (state.panelOpen) renderPanel();
            }
        };
        try {
            const top = window.top || window;
            top.addEventListener('hashchange', update);
            // Also listen for popstate in case Percepto ever moves off
            // hash-based routing (defensive — costs nothing today).
            top.addEventListener('popstate', update);
        } catch (e) {
            window.addEventListener('hashchange', update);
            window.addEventListener('popstate', update);
        }
        // Initialize current value.
        state.urlScope = getUrlScope();
    }

    function installHotkeyRouter() {
        window.addEventListener('keydown', (e) => {
            // Rebinding capture takes priority — when the user is binding a key,
            // their next keypress IS the binding. Don't route to scripts.
            if (state.rebindingFor) {
                e.preventDefault(); e.stopPropagation();
                if (e.key === 'Escape') {
                    state.rebindingFor = null;
                    setRebindError(null); // also clear any pending collision msg
                    renderPanel();
                    return;
                }
                // Ignore modifier-only keydowns. When you press Shift+L, two
                // keydown events fire: one for Shift alone, then one for L
                // (with shiftKey=true). Without this guard we'd save "Shift"
                // and exit rebind mode before the letter ever arrived.
                const keyName = (e.key || '').toUpperCase();
                if (/^(SHIFT|CONTROL|ALT|META|OS)$/.test(keyName)) return;
                const combo = comboFromEvent(e);
                // Need at least one modifier OR a non-letter key. A bare
                // letter binding would fire whenever the user types anywhere.
                if (combo && !(/^[A-Z]$/.test(combo))) {
                    const { scriptId, hotkeyId } = state.rebindingFor;
                    // Collision check: same combo already bound elsewhere?
                    const conflict = findHotkeyConflict(combo, scriptId, hotkeyId);
                    if (conflict) {
                        const scriptName = (state.registry.get(conflict.scriptId) || {}).name || conflict.scriptId;
                        setRebindError(`${combo} is already bound to "${conflict.label}" (${scriptName}). Rebind that one first.`);
                        // Stay in rebind mode so user can press another key
                        // or Esc to cancel — better than dropping them out.
                        renderPanel();
                    } else {
                        setHotkey(scriptId, hotkeyId, combo);
                        state.rebindingFor = null;
                        setRebindError(null);
                        renderPanel();
                    }
                }
                return;
            }
            if (inputGuard(e)) return;
            // Route to any registered script whose hotkey matches AND whose
            // declared scope matches the current URL. Out-of-scope scripts
            // silently drop the hotkey (v1.22 page-awareness).
            for (const [scriptId, script] of state.registry) {
                if (!scopeMatches(script.scope)) continue;
                if (!Array.isArray(script.hotkeys)) continue;
                for (const hk of script.hotkeys) {
                    const bound = getHotkey(scriptId, hk.id, hk.default);
                    if (eventMatchesCombo(e, bound)) {
                        e.preventDefault(); e.stopPropagation();
                        broadcastHotkeyFired(scriptId, hk.id);
                        return;
                    }
                }
            }
        }, true);
    }

    // ============================================================
    // 6. BUTTON INJECTION
    // ============================================================
    function findToolsBar() {
        return document.querySelector('.map-tools');
    }

    // Leaflet listens for click/dblclick/mousedown on its container — if those
    // bubble up from our button or panel, the map below us interprets them as
    // pan/zoom actions. Stop the full mouse event set at our boundary.
    function swallowMouseEvents(el) {
        ['click', 'dblclick', 'mousedown', 'mouseup',
         'pointerdown', 'pointerup', 'pointermove',
         'wheel', 'contextmenu', 'touchstart', 'touchend'].forEach(evt => {
            el.addEventListener(evt, (e) => { e.stopPropagation(); }, false);
        });
    }

    // v1.29 — the signature neon-green pulsing glow (same breathing box-shadow
    // technique as the Site Setup Summary button + AIM Issues activity dot).
    // Injected once into whichever document holds the gear (the map iframe).
    function ensureGearStyles(doc) {
        try {
            if (!doc || doc.getElementById('aim-gear-styles')) return;
            const style = doc.createElement('style');
            style.id = 'aim-gear-styles';
            style.textContent = `
                @keyframes aim-gear-pulse-glow {
                    0%, 100% { box-shadow: 0 0 4px rgba(57,255,20,0.45), 0 0 9px rgba(57,255,20,0.22); }
                    50%      { box-shadow: 0 0 11px rgba(57,255,20,0.90), 0 0 22px rgba(57,255,20,0.48); }
                }
                .aim-control-button { animation: aim-gear-pulse-glow 1.8s ease-in-out infinite; border-radius: 6px; }
                @media (prefers-reduced-motion: reduce) { .aim-control-button { animation: none; } }
            `;
            (doc.head || doc.documentElement).appendChild(style);
        } catch (e) {}
    }

    function injectButton() {
        const tools = findToolsBar();
        if (!tools) return false;
        if (state.buttonEl && tools.contains(state.buttonEl)) return true;
        // v1.50 — a fallback floating gear (page looked toolbar-less) yields to the real one.
        if (state.buttonEl && state.buttonEl.classList.contains('aim-control-button--floating')) removeFloatingButton();
        ensureGearStyles(document);
        // Match the existing .map-tools__button look. Use the same classes
        // the host app's other tools use so styling comes for free.
        const wrapper = document.createElement('div');
        wrapper.innerHTML = `
            <div class="ant-dropdown-trigger map-tools__button pr-dropdown aim-control-button"
                 title="AIM Controls"
                 style="cursor:pointer;display:flex;align-items:center;justify-content:center;position:relative;user-select:none">
                <span style="font-size:18px;line-height:1;color:#39ff14">⚙</span>
            </div>
        `;
        const btn = wrapper.firstElementChild;
        tools.appendChild(btn);
        state.buttonEl = btn;
        swallowMouseEvents(btn); // prevent map-zoom on double-click of button
        btn.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            togglePanel();
        });
        console.log(`${TAG} button injected into .map-tools`);
        maybeAutoOpenPicker();
        return true;
    }

    // ------------------------------------------------------------
    // v1.35 — floating gear for pages with no .map-tools bar (live
    // drone view). TOP frame only. Self-styled because the map
    // iframe's .map-tools__button CSS doesn't exist in this document.
    // ------------------------------------------------------------
    // v1.54 — the floating gear's home spot (top:130 / right:12) is where Live
    // Map keeps its own button column (it covered Draw polygon). Look at what
    // the page draws under the HOME spot; if a small non-map control is there,
    // sit just left of it. Always measured from the home spot, so it cannot
    // creep or oscillate; writes only when the answer changes.
    const FLOAT_HOME_RIGHT = 12, FLOAT_TOP = 130, FLOAT_SIZE = 34;
    function clearFloatingGear() {
        const btn = state.buttonEl;
        if (!btn || !btn.classList.contains('aim-control-button--floating')) return;
        if (state.urlScope === 'data-view') return;   // has its own offset
        try {
            // Button-sized page control at a point (never the map's own layers, never ours).
            const controlAt = (x, y) => {
                for (const el of document.elementsFromPoint(x, y)) {
                    if (el === btn || btn.contains(el)) continue;
                    if (state.panelEl && state.panelEl.contains(el)) continue;
                    if (el.closest('.leaflet-map-pane')) continue;        // markers / lines / tiles pan underneath
                    const r = el.getBoundingClientRect();
                    if (!r.width || r.width > 90 || r.height > 90) continue;
                    return r;
                }
                return null;
            };
            const x0 = window.innerWidth - FLOAT_HOME_RIGHT - FLOAT_SIZE, y0 = FLOAT_TOP;
            const pts = [[2, 2], [FLOAT_SIZE - 2, 2], [2, FLOAT_SIZE - 2], [FLOAT_SIZE - 2, FLOAT_SIZE - 2], [FLOAT_SIZE / 2, FLOAT_SIZE / 2]];
            let hit = null;
            for (const [dx, dy] of pts) {
                const r = controlAt(x0 + dx, y0 + dy);
                if (r && (!hit || r.left < hit.left)) hit = r;
            }
            let top = FLOAT_TOP, right = FLOAT_HOME_RIGHT;
            if (hit) {
                // v1.58 — join the column at its BOTTOM: walk down past every
                // button (bridging gaps up to ~40 px, so the spot under the last
                // one is really free) and sit below it, centred on the column.
                // v1.55 sat above the top button, which on Remote Ops was on top
                // of the layers button. No room below → sit left of it (v1.54).
                const cx = hit.left + hit.width / 2;
                let colBottom = hit.bottom;
                for (let n = 0; n < 20; n++) {
                    let next = null;
                    for (const gap of [8, 20, 32, 40]) {
                        const r = controlAt(cx, colBottom + gap);
                        if (r && r.bottom > colBottom) { next = r; break; }
                    }
                    if (!next) break;
                    colBottom = next.bottom;
                }
                const below = Math.round(colBottom + 6);
                if (below + FLOAT_SIZE <= window.innerHeight - 4) { top = below; right = Math.round(window.innerWidth - cx - FLOAT_SIZE / 2); }
                else right = Math.round(window.innerWidth - hit.left + 8);
            }
            const t = top + 'px', r = Math.max(0, right) + 'px';
            if (btn.style.top !== t) btn.style.top = t;
            if (btn.style.right !== r) btn.style.right = r;
        } catch (e) { console.warn(`${TAG} floating gear overlap check failed:`, e); }
    }

    function injectFloatingButton() {
        if (!document.body) return false;
        if (state.buttonEl && document.body.contains(state.buttonEl)) { clearFloatingGear(); return true; }
        ensureGearStyles(document);
        // v1.37 — Data View's native leaflet-draw control strip hugs the map's
        // right edge at right:~10px from y≈110 down; sit LEFT of it there so we
        // never cover a native button. Live drone keeps the original spot.
        const pos = state.urlScope === 'data-view' ? 'top:130px;right:56px' : 'top:130px;right:12px';
        const wrapper = document.createElement('div');
        wrapper.innerHTML = `
            <div class="aim-control-button aim-control-button--floating"
                 title="AIM Controls"
                 style="cursor:pointer;display:flex;align-items:center;justify-content:center;
                        position:fixed;${pos};width:34px;height:34px;
                        background:rgba(40,40,40,0.92);border:1px solid rgba(255,255,255,0.18);
                        border-radius:6px;z-index:100000;user-select:none">
                <span style="font-size:18px;line-height:1;color:#39ff14">⚙</span>
            </div>
        `;
        const btn = wrapper.firstElementChild;
        document.body.appendChild(btn);
        state.buttonEl = btn;
        swallowMouseEvents(btn);
        btn.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            togglePanel();
        });
        console.log(`${TAG} floating button injected (${state.urlScope} page)`);
        clearFloatingGear();
        maybeAutoOpenPicker();
        return true;
    }

    function removeFloatingButton() {
        if (state.buttonEl && (state.buttonEl.classList.contains('aim-control-button--floating')
                || state.buttonEl.classList.contains('aim-control-button--docked'))) {
            try { state.buttonEl.remove(); } catch (e) { /* already detached */ }
            // v1.40: the panel always lives in document.body — remove it
            // explicitly, then reset so a later page rebuilds fresh.
            if (state.panelEl) { try { state.panelEl.remove(); } catch (e) {} }
            state.buttonEl = null;
            state.panelEl = null;
            state.scrollEl = null;
            state.panelOpen = false;
        }
    }

    // ------------------------------------------------------------
    // v1.39 — Data View: DOCK the gear inside the native map-group header,
    // right of the layers toggle (.map-group-buttons-container), so it reads
    // as part of Percepto's own button row instead of floating over the
    // draw-control strip (user report: the floating box sat between other
    // buttons). Angular re-renders that header freely — detachment is
    // normal; the 2s sync interval re-docks after every wipe.
    // ------------------------------------------------------------
    // v1.53 — the header row sits ABOVE the map (its left end is where the gear
    // landed, by the side panel). Percepto's asset-creation button is a child
    // of that row but positioned out of it, onto the map's right-hand button
    // column — so the gear goes on the map too: absolutely placed inside the
    // map group container, directly under that button (probe 2026-11-13).
    function dockHost() {
        const groups = document.querySelectorAll('.selected-map-grop-container');
        for (let i = groups.length - 1; i >= 0; i--) {
            if (groups[i].querySelector('.leaflet-container')) return groups[i];
        }
        return null;
    }

    // Under the asset-creation button when it exists; otherwise the same spot
    // measured from the map's top-right corner (page still starting up).
    function placeDockedGear(btn, host) {
        try {
            const hr = host.getBoundingClientRect();
            const anchor = host.querySelector('.data-view-asset-creation');
            const ar = anchor ? anchor.getBoundingClientRect() : null;
            let top, right;
            if (ar && ar.width && ar.height) {
                top = Math.round(ar.bottom - hr.top + 6);
                right = Math.round(hr.right - ar.right);
            } else {
                const map = host.querySelector('.leaflet-container');
                const mr = map ? map.getBoundingClientRect() : hr;
                top = Math.round(mr.top - hr.top + 280);
                right = Math.round(hr.right - mr.right + 16);
            }
            const t = top + 'px', r = Math.max(0, right) + 'px';
            if (btn.style.top !== t) btn.style.top = t;        // write only on change
            if (btn.style.right !== r) btn.style.right = r;
        } catch (e) { console.warn(`${TAG} could not place the Data View gear:`, e); }
    }

    function injectDockedButton() {
        const host = dockHost();
        if (!host) return false;
        ensureGearStyles(document);
        const wrapper = document.createElement('div');
        wrapper.innerHTML = `
            <div class="aim-control-button aim-control-button--docked"
                 title="AIM Controls"
                 style="position:absolute;z-index:1001;cursor:pointer;display:flex;align-items:center;justify-content:center;
                        width:30px;height:30px;border-radius:4px;background:rgba(24,24,24,0.85);user-select:none">
                <span style="font-size:18px;line-height:1;color:#39ff14">⚙</span>
            </div>
        `;
        const btn = wrapper.firstElementChild;
        host.appendChild(btn);
        placeDockedGear(btn, host);
        state.buttonEl = btn;
        swallowMouseEvents(btn);
        btn.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            togglePanel();
        });
        console.log(`${TAG} gear docked on the map's button column (Data View)`);
        maybeAutoOpenPicker();
        return true;
    }

    // v1.50 — first run: nobody has picked a profile on this machine yet → open
    // the panel once (it shows the profile picker) so a new install never sits
    // on the heavy defaults just because the gear was never clicked.
    let pickerAutoOpened = false;
    function maybeAutoOpenPicker() {
        if (pickerAutoOpened || getProfState().chosen) return;
        pickerAutoOpened = true;
        setTimeout(() => {
            try { if (!getProfState().chosen && !state.panelOpen && state.buttonEl) setPanelOpen(true); }
            catch (e) { console.warn(`${TAG} profile picker auto-open failed:`, e); }
        }, 1500);
    }

    // v1.50 — fallback gear: a site page whose map frame has NO .map-tools bar
    // (Live Map — reported 2026-11-12: "you cannot see the control panel"). Any
    // frame that holds a real map on an un-scoped /#/site/<id>/ page gets the
    // floating gear; it steps aside the moment a .map-tools bar exists.
    function wantFallbackGear() {
        if (state.urlScope !== 'other') return false;
        let h = '';
        try { h = window.top.location.hash || ''; } catch (e) { h = location.hash || ''; }
        if (!/#\/(site\/\d+\/|remote-ops(\/|\?|$))/.test(h)) return false;   // v1.57: Remote Ops has a map and no gear
        if (document.querySelector('.map-tools')) return false;
        const m = document.querySelector('.leaflet-container');
        if (!m) return false;
        const r = m.getBoundingClientRect();
        return r.width > 300 && r.height > 200;
    }

    // Called at start, on every scope change, and on a slow interval
    // (Angular can rebuild large chunks of the live page under us).
    function syncFloatingButton() {
        if (!IS_TOP) {
            // Map iframe: docked gear when .map-tools exists, else the fallback.
            const floating = !!(state.buttonEl && state.buttonEl.classList.contains('aim-control-button--floating'));
            if (document.querySelector('.map-tools')) {
                if (floating) removeFloatingButton();
                if (!state.buttonEl) injectButton();
            } else if (wantFallbackGear()) {
                if (state.buttonEl && !document.body.contains(state.buttonEl)) state.buttonEl = null;
                injectFloatingButton();
            } else if (floating) removeFloatingButton();
            return;
        }
        if (state.urlScope === 'live-drone') { injectFloatingButton(); return; }
        if (state.urlScope === 'data-view') {
            // Angular wiped our button? Reset so we rebuild below.
            if (state.buttonEl && !document.body.contains(state.buttonEl)) {
                state.buttonEl = null;
                if (state.panelEl) { try { state.panelEl.remove(); } catch (e) {} }
                state.panelEl = null;
                state.scrollEl = null;
                state.panelOpen = false;
            }
            // Upgrade a floating gear to docked the moment the header exists.
            if (state.buttonEl && state.buttonEl.classList.contains('aim-control-button--floating')
                && dockHost()) {
                removeFloatingButton();
            }
            // v1.53 — keep the docked gear on the current map group and under the
            // asset-creation button (it renders late; the side panel resizes the map).
            if (state.buttonEl && state.buttonEl.classList.contains('aim-control-button--docked')) {
                const want = dockHost();
                if (want) {
                    if (state.buttonEl.parentElement !== want) want.appendChild(state.buttonEl);
                    placeDockedGear(state.buttonEl, want);
                }
            }
            if (state.buttonEl) return;
            if (injectDockedButton()) return;
            injectFloatingButton();   // fallback — header not rendered (yet)
            return;
        }
        if (wantFallbackGear()) {
            if (state.buttonEl && !document.body.contains(state.buttonEl)) state.buttonEl = null;
            injectFloatingButton();
            return;
        }
        removeFloatingButton();
    }

    function watchToolsBar() {
        // the host app's React might recreate .map-tools; re-inject if our button
        // disappears.
        const obs = new MutationObserver(() => {
            if (state.buttonEl && !document.body.contains(state.buttonEl)) {
                state.buttonEl = null;
                injectButton();
            } else if (!state.buttonEl) {
                injectButton();
            }
        });
        obs.observe(document.body, { childList: true, subtree: true });
    }

    function ensureButton() {
        if (injectButton()) {
            watchToolsBar();
            return;
        }
        state.injectTries++;
        if (state.injectTries < INJECT_MAX_TRIES) {
            setTimeout(ensureButton, INJECT_RETRY_MS);
        } else {
            console.warn(`${TAG} gave up injecting after ${INJECT_MAX_TRIES} tries — .map-tools not found in this frame`);
        }
    }

    // ============================================================
    // 7. PANEL UI
    // ============================================================
    function createPanel() {
        if (state.panelEl) return;
        const panel = document.createElement('div');
        panel.className = 'aim-control-panel';
        // Dark theme: matches the host app's dark grey, ~85% opacity so the map
        // shows through faintly without losing text contrast.
        panel.style.cssText = [
            // v1.40: the panel ALWAYS lives in document.body as position:fixed —
            // one positioning path for all three gear variants (map-tools /
            // floating / docked). Anchored under the gear on every open
            // (anchorPanelToButton) until the user drags it somewhere.
            'position:fixed',
            'min-width:280px', 'max-width:360px',
            // Cap height aggressively so the panel stays compact and scrolls
            // internally instead of stretching down past where the user wants
            // to interact with the map. Lifted when the user resizes.
            'max-height:55vh',
            // Flex column: inner scroller scrolls, so the corner resize grip
            // can sit absolutely at the panel's true bottom-right corner.
            'display:none', 'flex-direction:column', 'overflow:hidden',
            'background:rgba(40,40,40,0.86)', 'color:#e6e6e6',
            'backdrop-filter:blur(4px)', '-webkit-backdrop-filter:blur(4px)',
            'border:1px solid rgba(255,255,255,0.12)', 'border-radius:6px',
            'box-shadow:0 6px 22px rgba(0,0,0,0.55)',
            // High z-index so we layer above the host app's own overlays
            // (e.g. .map-coordinates-tool is z-index:1000).
            'z-index:100000', 'padding:0',
            'font:12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
            'cursor:default',
        ].join(';');
        swallowMouseEvents(panel); // prevent clicks inside the panel from reaching the map
        const scroller = document.createElement('div');
        scroller.style.cssText = 'flex:1 1 auto;min-height:0;overflow-y:auto';
        panel.appendChild(scroller);
        const grip = document.createElement('div');
        grip.setAttribute('data-cp-resize', '');
        grip.title = 'Drag to resize';
        grip.style.cssText = 'position:absolute;right:0;bottom:0;width:15px;height:15px;cursor:nwse-resize;'
            + 'z-index:5;touch-action:none;border-radius:0 0 6px 0;opacity:0.6;'
            + 'background:linear-gradient(135deg,transparent 55%,rgba(255,255,255,0.45) 55%)';
        panel.appendChild(grip);
        document.body.appendChild(panel);
        state.panelEl = panel;
        state.scrollEl = scroller;
        applyPanelUi();

        // v1.40 — drag (header title row) + resize (corner grip). During a
        // gesture we listen on document in the CAPTURE phase so the move/up
        // events survive both the panel's stopPropagation swallowers and a
        // mid-drag innerHTML re-render wiping the original target; pointer
        // capture (best effort) keeps events flowing when the cursor briefly
        // leaves the panel.
        const beginGesture = (e, applyFn) => {
            e.preventDefault();
            e.stopPropagation();
            const startX = e.clientX, startY = e.clientY;
            try { if (e.target.setPointerCapture) e.target.setPointerCapture(e.pointerId); } catch (err) {}
            const move = (ev) => {
                if (ev.pointerId !== e.pointerId) return;
                applyFn(ev.clientX - startX, ev.clientY - startY);
            };
            const up = (ev) => {
                if (ev.pointerId !== e.pointerId) return;
                document.removeEventListener('pointermove', move, true);
                document.removeEventListener('pointerup', up, true);
                document.removeEventListener('pointercancel', up, true);
                savePanelUi();
            };
            document.addEventListener('pointermove', move, true);
            document.addEventListener('pointerup', up, true);
            document.addEventListener('pointercancel', up, true);
        };
        panel.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            const t = e.target;
            if (!t || !t.closest) return;
            if (t.closest('[data-cp-resize]')) {
                const r = panel.getBoundingClientRect();
                // Resizing needs a pinned top-left corner — freeze the current
                // spot so growing width extends rightward instead of fighting
                // the right-edge anchor.
                if (!state.panelUi.pos) {
                    state.panelUi.pos = { left: Math.round(r.left), top: Math.round(r.top) };
                }
                const startW = r.width, startH = r.height;
                beginGesture(e, (dx, dy) => {
                    state.panelUi.size = {
                        w: Math.round(Math.min(Math.max(240, startW + dx), window.innerWidth - 16)),
                        h: Math.round(Math.min(Math.max(160, startH + dy), window.innerHeight - 16)),
                    };
                    applyPanelUi();
                });
                return;
            }
            const dragBar = t.closest('[data-cp-drag]');
            if (dragBar && !t.closest('button,input,select')) {
                const r = panel.getBoundingClientRect();
                const baseLeft = r.left, baseTop = r.top;
                beginGesture(e, (dx, dy) => {
                    state.panelUi.pos = {
                        left: Math.round(Math.min(Math.max(0, baseLeft + dx), window.innerWidth - 60)),
                        top: Math.round(Math.min(Math.max(0, baseTop + dy), window.innerHeight - 40)),
                    };
                    applyPanelUi();
                });
            }
        }, true);

        // Click outside closes (panel lives in body — check button AND panel).
        // v1.40: suppressed while locked — that's the whole point of the lock.
        document.addEventListener('click', (e) => {
            if (state.panelUi.locked) return;
            if (state.panelOpen && state.buttonEl && !state.buttonEl.contains(e.target)
                && !(state.panelEl && state.panelEl.contains(e.target))) {
                setPanelOpen(false);
            }
        }, true);

        // Event delegation for ALL panel controls. Attached ONCE on the
        // stable panel element, so re-renders don't lose listeners and
        // clicks landing on freshly-recreated checkboxes/buttons still
        // route correctly. Replaces the previous per-element listener
        // attachment in renderPanel (which had a race: clicks landing
        // mid-render could miss their listener).
        panel.addEventListener('change', (e) => {
            const t = e.target;
            if (!t || !t.dataset) return;
            if (t.hasAttribute && t.hasAttribute('data-profile-select')) {
                try { switchProfile(t.value); } catch (err) { console.error(`${TAG} profile switch failed:`, err); }
                renderPanel();
                return;
            }
            const ctrl = t.dataset.control;
            if (ctrl === 'boolean') {
                broadcastToggle(t.dataset.script, t.dataset.toggle, t.checked);
            } else if (ctrl === 'select') {
                let v = t.value;
                if (!isNaN(parseFloat(v)) && isFinite(v)) v = parseFloat(v);
                broadcastToggle(t.dataset.script, t.dataset.toggle, v);
            } else if (ctrl === 'color') {
                broadcastToggle(t.dataset.script, t.dataset.toggle, t.value);
            } else if (ctrl === 'number') {
                const v = parseFloat(t.value);
                if (!isNaN(v)) broadcastToggle(t.dataset.script, t.dataset.toggle, v);
            }
        }, false);
        // Shared click handler — extracted so we can attach it to BOTH
        // click and pointerdown for defensive routing (in case Leaflet's
        // intermittent click swallow causes the first click to miss).
        // Debounced so one physical click that arrives via both events
        // only acts once.
        let lastHandled = 0;
        const handlePanelInteract = (e) => {
            const t = e.target;
            if (!t) return;
            // v1.47 — native <select> popups are fragile: any handler work on
            // the pointerdown that opens one (and any re-render it causes)
            // leaves Chrome's popup open but EMPTY. Selects are served by the
            // 'change' listener above; nothing here needs them.
            if (t.closest && t.closest('select, option')) return;
            // For pointerdown, only process LEFT button (button 0). Avoids
            // accidental dismissals on right-click context-menu attempts.
            if (e.type === 'pointerdown' && e.button !== 0) return;
            // v1.50 — ★ favorite star (sits inside labels / category headers, so it
            // must win before those handlers and must not flip the checkbox).
            const favBtn = t.closest && t.closest('[data-fav]');
            if (favBtn) {
                e.stopPropagation(); e.preventDefault();
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                toggleFav(favBtn.getAttribute('data-fav'));
                renderPanel();
                return;
            }
            // v1.50 — profile bar: picker cards, ↺ stock, ⋯ tools, builder actions.
            const profBtn = t.closest && t.closest('[data-profile-pick],[data-profile-reset],[data-profile-tools],[data-profile-act],[data-profile-reload]');
            if (profBtn) {
                e.stopPropagation(); e.preventDefault();
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                try {
                    if (profBtn.hasAttribute('data-profile-reload')) { location.reload(); return; }
                    if (profBtn.hasAttribute('data-profile-pick')) {
                        const id = profBtn.getAttribute('data-profile-pick');
                        const ps = getProfState();
                        if (id === ps.active) setProfState({ ...ps, chosen: true });
                        else switchProfile(id);
                    } else if (profBtn.hasAttribute('data-profile-reset')) {
                        if (confirm(`Reset "${activeProfileName()}" to the published version?\n\nThe changes you made on top of it are dropped.`)) resetProfileToStock();
                    } else if (profBtn.hasAttribute('data-profile-tools')) {
                        state.profileToolsOpen = !state.profileToolsOpen;
                    } else {
                        const act = profBtn.getAttribute('data-profile-act');
                        if (act === 'save') saveProfileAs();
                        else if (act === 'alloff') allOffNow();
                        else if (act === 'copy') exportProfileCode();
                        else if (act === 'import') importProfileCode();
                        else if (act === 'delete') deleteActiveUserProfile();
                        else if (act === 'publish') publishTeamProfile();
                    }
                } catch (err) { console.error(`${TAG} profile action failed:`, err); alert(`Profile action failed: ${err.message || err}`); }
                renderPanel();
                return;
            }
            // Action buttons (validator run/clear etc.)
            if (t.dataset && t.dataset.control === 'button') {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                if (state.channel) {
                    state.channel.postMessage({
                        type: 'TRIGGER_ACTION',
                        scriptId: t.dataset.script,
                        actionId: t.dataset.action,
                        tabId: aimTabId(),
                    });
                }
                return;
            }
            // v1.40 — 🔒 lock toggle + ↺ geometry reset in the header.
            const lockBtn = t.closest && t.closest('[data-panel-lock]');
            if (lockBtn) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                state.panelUi.locked = !state.panelUi.locked;
                savePanelUi();
                applyPanelUi();
                renderPanel();
                console.log(`${TAG} panel ${state.panelUi.locked ? 'LOCKED open' : 'unlocked'}`);
                return;
            }
            const panelResetBtn = t.closest && t.closest('[data-panel-reset]');
            if (panelResetBtn) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                state.panelUi.pos = null;
                state.panelUi.size = null;
                savePanelUi();
                anchorPanelToButton();
                renderPanel();
                return;
            }
            // Walk up to find any clickable ancestor.
            const dismiss = t.closest && t.closest('[data-dismiss-error]');
            if (dismiss) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                setRebindError(null);
                renderPanel();
                return;
            }
            // v1.31 — Lite/Full mode toggle (CSMs only; the button only renders
            // for whitelist-resolved CSMs). Lets a CSM preview Lite (what a
            // pilot/reg sees) and switch back. Guards read aim-mode at INIT, so
            // a reload is the clean way to apply.
            const reloadBtn = t.closest && t.closest('[data-reload-mode]');
            if (reloadBtn) {
                e.stopPropagation();
                location.reload();
                return;
            }
            const modeBtn = t.closest && t.closest('[data-mode-toggle]');
            if (modeBtn) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                const goFull = getMode() !== 'full';
                setMode(goFull ? 'full' : 'lite');
                renderPanel();
                const msg = goFull
                    ? 'Switching to FDE mode — building tools (SUM / SOP / bulk / macros / editors) will be enabled.'
                    : 'Switching to LITE mode — you will see what a reg / pilot sees: building tools hidden, QoL + viewing tools stay.';
                if (confirm(`${msg}\n\nReload the page now to apply?`)) {
                    location.reload();
                }
                return;
            }
            // v1.27 — clear the search box.
            const searchClear = t.closest && t.closest('[data-search-clear]');
            if (searchClear) {
                e.stopPropagation();
                state.search = '';
                renderPanel();
                const ni = state.panelEl && state.panelEl.querySelector('[data-search]');
                if (ni) ni.focus();
                return;
            }
            const rebindBtn = t.closest && t.closest('[data-rebind]');
            if (rebindBtn) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                state.rebindingFor = { scriptId: rebindBtn.dataset.script, hotkeyId: rebindBtn.dataset.hotkey };
                setRebindError(null);
                renderPanel();
                return;
            }
            const soloBtn = t.closest && t.closest('[data-solo],[data-solo-all],[data-solo-none]');
            if (soloBtn) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation(); e.preventDefault();   // it sits inside a <label> — don't flip the checkbox too
                const sid = soloBtn.dataset.script;
                if (soloBtn.hasAttribute('data-solo-all')) applySoloGroup(sid, soloBtn.getAttribute('data-solo-all'), 'all');
                else if (soloBtn.hasAttribute('data-solo-none')) applySoloGroup(sid, soloBtn.getAttribute('data-solo-none'), 'none');
                else applySoloGroup(sid, soloBtn.getAttribute('data-solo'), 'solo', soloBtn.dataset.toggle);
                renderPanel();
                return;
            }
            const resetBtn = t.closest && t.closest('[data-reset]');
            if (resetBtn) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                const sid = resetBtn.dataset.script;
                if (resetBtn.dataset.hotkey) {
                    // Hotkey reset (existing behavior): clear from saved
                    // hotkeys so the schema default takes over.
                    setHotkey(sid, resetBtn.dataset.hotkey, null);
                } else if (resetBtn.dataset.toggle) {
                    // Toggle reset (v1.20): find the toggle schema, look up
                    // its default, broadcast SET_TOGGLE with that value, and
                    // drop the per-user override from prefs.
                    const script = state.registry.get(sid);
                    if (script) {
                        const t = flattenToggles(script.toggles).find(x => x.id === resetBtn.dataset.toggle);
                        if (t) resetToggleToDefault(sid, t.id, t.default);
                    }
                }
                renderPanel();
                return;
            }
            const advToggle = t.closest && t.closest('[data-advtoggle]');
            if (advToggle) {
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                const key = advToggle.dataset.advtoggle;
                state.expanded[key] = !state.expanded[key];
                renderPanel();
                return;
            }
            const catToggle = t.closest && t.closest('[data-cattoggle]');
            if (catToggle) {
                if (t.tagName === 'INPUT') return; // checkbox owns its click
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                const key = catToggle.dataset.cattoggle;
                state.expanded[key] = !state.expanded[key];
                renderPanel();
                return;
            }
            const sectionToggle = t.closest && t.closest('[data-sectiontoggle]');
            if (sectionToggle) {
                if (t.tagName === 'INPUT') return;
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                const key = sectionToggle.dataset.sectiontoggle;
                if (!state.sectionsOpen) state.sectionsOpen = {};
                state.sectionsOpen[key] = !state.sectionsOpen[key];
                renderPanel();
                return;
            }
            const tokenToggle = t.closest && t.closest('[data-tokensectiontoggle]');
            if (tokenToggle) {
                if (t.tagName === 'INPUT' || t.tagName === 'BUTTON') return;
                const now = Date.now();
                if (now - lastHandled < 250) return;
                lastHandled = now;
                e.stopPropagation();
                state.tokenSectionOpen = !state.tokenSectionOpen;
                renderPanel();
                return;
            }
        };
        panel.addEventListener('click', handlePanelInteract, false);
        // Pointerdown backup — catches clicks that 'click' loses to Leaflet's
        // intermittent capture (same fix as the validator pins).
        panel.addEventListener('pointerdown', handlePanelInteract, false);
        // v1.27 — live search. Re-render on every keystroke, then restore focus
        // + caret to the (rebuilt) search box so typing stays smooth.
        panel.addEventListener('input', (e) => {
            const t = e.target;
            if (!t || !t.matches || !t.matches('[data-search]')) return;
            state.search = t.value;
            const pos = t.selectionStart;
            renderPanel();
            const ni = state.panelEl && state.panelEl.querySelector('[data-search]');
            if (ni) { ni.focus(); try { ni.setSelectionRange(pos, pos); } catch (e2) {} }
        }, false);
        // Keep digit/letter keys from triggering script hotkeys while typing in
        // a number / token / search input inside the panel.
        panel.addEventListener('keydown', (e) => {
            const t = e.target;
            const isPanelInput = t && t.matches && (t.matches('[data-search]') || t.matches('[data-token-input]') ||
                (t.dataset && (t.dataset.control === 'number' || t.dataset['tokenInput'] !== undefined)));
            if (isPanelInput) e.stopPropagation();
        }, false);
    }

    // v1.40 — apply the user's saved geometry (drag pos / resize size / lock
    // z-boost) to the panel. pos/size are viewport px; both are clamped so a
    // stale save (window shrank since) can never strand the panel off-screen.
    function applyPanelUi() {
        const p = state.panelEl;
        if (!p) return;
        const ui = state.panelUi;
        if (ui.size) {
            p.style.width = Math.round(Math.min(Math.max(240, ui.size.w), Math.max(240, window.innerWidth - 16))) + 'px';
            p.style.height = Math.round(Math.min(Math.max(160, ui.size.h), Math.max(160, window.innerHeight - 16))) + 'px';
            p.style.minWidth = '0';
            p.style.maxWidth = 'none';
            p.style.maxHeight = 'none';
        } else {
            p.style.width = '';
            p.style.height = '';
            p.style.minWidth = '280px';
            p.style.maxWidth = '360px';
            p.style.maxHeight = '55vh';
        }
        if (ui.pos) {
            p.style.left = Math.round(Math.min(Math.max(0, ui.pos.left), Math.max(0, window.innerWidth - 60))) + 'px';
            p.style.top = Math.round(Math.min(Math.max(0, ui.pos.top), Math.max(0, window.innerHeight - 40))) + 'px';
            p.style.right = 'auto';
        }
        // Locked = "keep me on top": boost above the other AIM floating panels
        // (which sit around 100000) without touching browser-UI territory.
        p.style.zIndex = ui.locked ? '1000000' : '100000';
    }

    // v1.40 — default anchor: pin the fixed panel just under the gear, every
    // open (the button can move/rebuild between opens; recompute each time).
    // A user-dragged position wins — then we only re-clamp it to the viewport.
    function anchorPanelToButton() {
        if (!state.panelEl) return;
        applyPanelUi();
        if (state.panelUi.pos) return;
        try {
            const r = state.buttonEl ? state.buttonEl.getBoundingClientRect() : null;
            if (r && (r.width || r.height)) {
                // The 35px shift (non-docked gears) keeps the dropdown clear of
                // the Power Line Editor's icon strip hanging below .map-tools
                // (the old in-button right:35px — see v1.25 note in git history).
                const shift = state.buttonEl.classList.contains('aim-control-button--docked') ? 0 : 35;
                state.panelEl.style.top = Math.round(r.bottom + 6) + 'px';
                state.panelEl.style.right = Math.max(8, Math.round(window.innerWidth - r.right + shift)) + 'px';
                state.panelEl.style.left = 'auto';
            } else {
                state.panelEl.style.top = '90px';
                state.panelEl.style.right = '46px';
                state.panelEl.style.left = 'auto';
            }
        } catch (e) { /* keep last position */ }
    }

    function setPanelOpen(open) {
        if (!state.panelEl) createPanel();
        state.panelOpen = open;
        state.panelEl.style.display = open ? 'flex' : 'none';
        if (open) anchorPanelToButton();
        if (open) {
            // Reset section open state so the panel always starts tidy.
            // Per-session behavior; not persisted across page loads.
            state.sectionsOpen = {};
            state.tokenSectionOpen = false;
            setRebindError(null);
            // Auto-test the GitHub token (if one is saved) so the dot
            // reflects current connectivity, not the last cached result.
            const tok = getToken();
            if (tok) {
                state.tokenStatus = 'testing';
                testToken(tok, (status, msg) => {
                    state.tokenStatus = status;
                    state.tokenStatusMsg = msg || '';
                    if (state.panelOpen) renderPanel();
                });
            } else {
                state.tokenStatus = 'missing';
                state.tokenStatusMsg = '';
            }
            requestRegistrations();
            renderPanel();
        } else {
            // Cancel any in-progress rebind
            state.rebindingFor = null;
            setRebindError(null);
        }
    }

    function togglePanel() { setPanelOpen(!state.panelOpen); }

    function escapeHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
    }
    function escapeAttr(s) { return escapeHtml(s); }

    // Renders one control row based on the toggle's type. Supported types:
    // Renders the GitHub Connection section as a compact collapsible row.
    // Collapsed (default): just the dot + name + chevron. Expanded: the
    // Edit / Test / Clear controls. Lives at the BOTTOM of the panel since
    // it's a "configuration" item, not part of the active controls.
    function renderTokenSection() {
        const hasToken = !!getToken();
        const status = state.tokenStatus;
        // Status dot color — only green when explicitly verified valid.
        let dotColor = '#666'; // gray: no token / unknown
        let dotTitle = 'Not configured';
        if (status === 'valid') { dotColor = '#5fff5f'; dotTitle = 'Connected'; }
        else if (status === 'invalid') { dotColor = '#ff6060'; dotTitle = 'Token rejected'; }
        else if (status === 'testing') { dotColor = '#ffd591'; dotTitle = 'Testing…'; }
        else if (status === 'error') { dotColor = '#ff8c00'; dotTitle = 'Connection error'; }
        else if (hasToken) { dotColor = '#bbb'; dotTitle = 'Saved (untested)'; }

        const open = !!state.tokenSectionOpen;
        const headerHtml = `
            <div data-tokensectiontoggle="1"
                 style="display:flex;align-items:center;padding:5px 10px;cursor:pointer;background:rgb(36,36,36);user-select:none">
                <span title="${escapeAttr(dotTitle)}"
                      style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${dotColor};margin-right:8px;box-shadow:0 0 4px ${dotColor}66"></span>
                <strong style="flex:1;color:rgb(20,210,220);font-size:12px">GitHub Connection <span style="color:#888;font-weight:400">(KMLs)</span></strong>
                <span style="color:#888;font-size:10px;margin-right:8px">${escapeHtml(dotTitle)}</span>
                <span style="color:#bbb;width:14px;text-align:right">${open ? '▾' : '▸'}</span>
            </div>
        `;
        if (!open) return `<div style="border-top:1px solid rgba(255,255,255,0.12)">${headerHtml}</div>`;

        const statusMsgHtml = state.tokenStatusMsg
            ? `<div style="padding:0 10px 4px;color:#888;font-size:11px;font-style:italic">${escapeHtml(state.tokenStatusMsg)}</div>`
            : '';

        const showInput = state.tokenInputVisible || !hasToken;
        const inputHtml = showInput ? `
            <div style="display:flex;gap:6px;padding:4px 10px;align-items:center">
                <input type="password" data-token-input
                       placeholder="github_pat_…"
                       autocomplete="off" spellcheck="false"
                       style="flex:1;background:rgb(20,20,20);border:1px solid rgba(255,255,255,0.18);color:#e6e6e6;padding:3px 6px;border-radius:3px;font-family:ui-monospace,monospace;font-size:11px" />
                <button data-token-save
                        style="background:rgba(20,210,220,0.18);border:1px solid rgba(20,210,220,0.5);color:rgb(20,210,220);padding:2px 8px;border-radius:3px;font-size:11px;cursor:pointer">Save & Test</button>
                ${hasToken ? `<button data-token-cancel style="background:transparent;border:1px solid rgba(255,255,255,0.18);color:#bbb;padding:2px 8px;border-radius:3px;font-size:11px;cursor:pointer">Cancel</button>` : ''}
            </div>
        ` : `
            <div style="display:flex;gap:6px;padding:4px 10px;align-items:center">
                <span style="flex:1;font-family:ui-monospace,monospace;font-size:11px;color:#bbb">••••••••••••••••</span>
                <button data-token-edit
                        style="background:transparent;border:1px solid rgba(255,255,255,0.18);color:#bbb;padding:2px 8px;border-radius:3px;font-size:11px;cursor:pointer">Edit</button>
                <button data-token-test
                        style="background:transparent;border:1px solid rgba(20,210,220,0.5);color:rgb(20,210,220);padding:2px 8px;border-radius:3px;font-size:11px;cursor:pointer">Test</button>
                <button data-token-clear
                        style="background:transparent;border:1px solid rgba(255,96,96,0.5);color:#ff6060;padding:2px 8px;border-radius:3px;font-size:11px;cursor:pointer">Clear</button>
            </div>
        `;

        return `
            <div style="border-top:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.02)">
                ${headerHtml}
                ${inputHtml}
                ${statusMsgHtml}
            </div>
        `;
    }

    // Hooks up the buttons/inputs created by renderTokenSection. Called once
    // per render — the panel re-renders on any state change, so re-binding
    // is cheap and avoids stale closures.
    function wireTokenSection() {
        const root = state.panelEl;
        if (!root) return;
        const setStatus = (status, msg) => {
            state.tokenStatus = status;
            state.tokenStatusMsg = msg || '';
            renderPanel();
        };
        const saveBtn = root.querySelector('[data-token-save]');
        const input = root.querySelector('[data-token-input]');
        if (saveBtn && input) {
            // Stop hotkey router from grabbing keys while typing into the field.
            input.addEventListener('keydown', (e) => e.stopPropagation());
            const save = () => {
                const val = (input.value || '').trim();
                if (!val) { setStatus('missing', 'Please paste a token first'); return; }
                setToken(val);
                state.tokenInputVisible = false;
                setStatus('testing', 'Verifying…');
                testToken(val, (status, msg) => {
                    // On initial connection, append a reload hint. Map Styler
                    // needs to (re-)receive the token and re-fetch KMLs; in
                    // some cases — especially right after a multi-update
                    // install — a hard-reload is needed for the SVG overlays
                    // to actually render. Telling the user up-front beats
                    // them wondering why nothing appears.
                    if (status === 'valid') {
                        msg = `${msg}. KMLs should appear within ~10s. If they don't, hard-reload: Ctrl+Shift+R (⌘+Shift+R on Mac).`;
                    }
                    setStatus(status, msg);
                });
            };
            saveBtn.addEventListener('click', (e) => { e.stopPropagation(); save(); });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); save(); }
            });
        }
        const cancelBtn = root.querySelector('[data-token-cancel]');
        if (cancelBtn) {
            cancelBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                state.tokenInputVisible = false;
                renderPanel();
            });
        }
        const editBtn = root.querySelector('[data-token-edit]');
        if (editBtn) {
            editBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                state.tokenInputVisible = true;
                renderPanel();
            });
        }
        const testBtn = root.querySelector('[data-token-test]');
        if (testBtn) {
            testBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const tok = getToken();
                if (!tok) { setStatus('missing', 'No token saved'); return; }
                setStatus('testing', 'Verifying…');
                testToken(tok, (status, msg) => setStatus(status, msg));
            });
        }
        const clearBtn = root.querySelector('[data-token-clear]');
        if (clearBtn) {
            clearBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setToken('');
                setStatus('missing', 'Token cleared');
            });
        }
    }

    //   boolean (default)  — checkbox
    //   select             — dropdown of {value,label} options
    //   number             — numeric input with optional unit suffix
    //   advanced           — collapsible group of nested children
    // v1.20 — small reset-icon snippet shared across all control types.
    // Returns empty string when the value matches the schema default
    // (so the icon only appears when there's something to reset).
    function resetIconHtml(scriptId, t, value) {
        if (!isCustomized(t, value)) return '';
        const defStr = t.default === undefined ? '' : String(t.default);
        return `<button data-reset data-script="${escapeAttr(scriptId)}" data-toggle="${escapeAttr(t.id)}"
                       style="background:transparent;border:none;color:rgb(20,210,220);cursor:pointer;font-size:11px;padding:0 2px"
                       title="Reset to default${defStr ? ` (${escapeAttr(defStr)})` : ''}">↺</button>`;
    }

    // v1.28 — search helpers. isSearching() force-expands categories so a
    // matching child is visible. filterTogglesForSearch returns a PRUNED
    // toggle tree containing only controls (or whole categories) whose label
    // matches — so searching "Flight" shows only flight controls, not the
    // whole Outlines section. Recurses into category/advanced children; drops
    // 'header' dividers (they'd be orphaned).
    function isSearching() { return !!(state.search && state.search.trim()); }
    function filterTogglesForSearch(toggles, q) {
        const out = [];
        (toggles || []).forEach(t => {
            if (!t) return;
            if (t.type === 'header') return;
            const label = (t.label || '').toLowerCase();
            if (t.type === 'category' || t.type === 'advanced') {
                if (label.includes(q)) { out.push(t); return; }   // whole category matches
                const kids = filterTogglesForSearch(t.children || [], q);
                if (kids.length) out.push({ ...t, children: kids }); // keep category, matching kids only
                return;
            }
            if (label.includes(q)) out.push(t);
        });
        return out;
    }
    function filterHotkeysForSearch(hotkeys, q) {
        return (hotkeys || []).filter(h => h && (h.label || '').toLowerCase().includes(q));
    }

    function renderControl(scriptId, t) {
        if (!t) return '';
        const type = t.type || 'boolean';
        const value = getToggle(scriptId, t.id, t.default);

        if (type === 'header') {
            // Purely visual sub-section divider — no state, no checkbox, no
            // collapse. Used to group flat lists of toggles into named
            // segments (e.g. Perf Shield's "Map performance" / "Network
            // blocks"). Children are NOT nested — they're peer siblings in
            // the toggles list; the header just labels everything that
            // follows it until the next header.
            // v1.49 (#329): a header with soloGroup gets ☑ All / ☐ None that act on
            // every boolean toggle of this script sharing that soloGroup (SOP checks).
            const grpBtns = t.soloGroup ? `
                    <span style="float:right;text-transform:none;letter-spacing:0;font-weight:normal">
                        <button data-solo-all="${escapeAttr(t.soloGroup)}" data-script="${escapeAttr(scriptId)}" title="Turn every check in this group on" style="background:rgba(20,210,220,0.12);border:1px solid rgba(20,210,220,0.35);color:#7adfe6;border-radius:3px;padding:0 6px;cursor:pointer;font:inherit;font-size:10px">☑ All</button>
                        <button data-solo-none="${escapeAttr(t.soloGroup)}" data-script="${escapeAttr(scriptId)}" title="Turn every check in this group off — then ◎ the one you want" style="background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.18);color:#ccc;border-radius:3px;padding:0 6px;cursor:pointer;font:inherit;font-size:10px;margin-left:4px">☐ None</button>
                    </span>` : '';
            return `
                <div style="padding:6px 10px 3px 10px;color:#7adfe6;font-size:10px;font-weight:600;letter-spacing:0.5px;text-transform:uppercase;border-top:1px solid rgba(255,255,255,0.08);margin-top:2px;background:rgba(20,210,220,0.04)">
                    ${escapeHtml(t.label || '')}${grpBtns}
                </div>
            `;
        }

        if (type === 'category') {
            // Header row: optional master checkbox + label + meta + expand arrow.
            // Clicking the checkbox toggles its boolean; clicking anywhere else
            // on the row expands/collapses the body.
            const expandKey = `cat:${scriptId}:${t.id}`;
            const expanded = isSearching() || (state.expanded && state.expanded[expandKey]);
            const childrenHtml = (t.children || []).map(c => renderControl(scriptId, c)).join('');
            let headerCheckbox = '';
            if (t.master && t.master.id) {
                const masterValue = getToggle(scriptId, t.master.id, t.master.default);
                headerCheckbox = `<input type="checkbox" ${masterValue ? 'checked' : ''}
                    data-control="boolean"
                    data-script="${escapeAttr(scriptId)}"
                    data-toggle="${escapeAttr(t.master.id)}"
                    style="cursor:pointer;accent-color:rgb(20,210,220);margin:0 6px 0 0" />`;
            }
            const metaHtml = t.meta ? ` <span style="color:#888;font-weight:normal;font-size:11px">${escapeHtml(t.meta)}</span>` : '';
            return `
                <div style="border-bottom:1px solid rgba(255,255,255,0.08)">
                    <div data-cattoggle="${escapeAttr(expandKey)}" style="display:flex;align-items:center;padding:4px 10px;cursor:pointer;background:rgba(255,255,255,0.02);user-select:none">
                        ${headerCheckbox}
                        <span style="flex:1;color:#e6e6e6">${escapeHtml(t.label || t.id)}${metaHtml}</span>
                        ${(t.master && t.master.id) ? favStarHtml(scriptId, t.master.id) : ''}
                        <span style="color:#bbb;width:14px;text-align:right">${expanded ? '▾' : '▸'}</span>
                    </div>
                    ${expanded ? `<div style="padding:3px 0 5px 18px;background:rgba(0,0,0,0.12);border-top:1px dashed rgba(255,255,255,0.06)">${childrenHtml}</div>` : ''}
                </div>
            `;
        }

        if (type === 'advanced') {
            const expandKey = `adv:${scriptId}:${t.id || 'group'}`;
            const expanded = isSearching() || (state.expanded && state.expanded[expandKey]);
            const childrenHtml = (t.children || []).map(c => renderControl(scriptId, c)).join('');
            return `
                <div style="border-top:1px dashed rgba(255,255,255,0.10);margin-top:4px;padding-top:2px">
                    <button data-advtoggle="${escapeAttr(expandKey)}"
                            style="width:100%;text-align:left;background:transparent;border:none;color:#bbb;padding:4px 10px;cursor:pointer;font:inherit;display:flex;align-items:center;gap:6px">
                        <span style="display:inline-block;width:10px">${expanded ? '▾' : '▸'}</span>
                        <span>${escapeHtml(t.label || 'Advanced')}</span>
                    </button>
                    ${expanded ? `<div style="padding:2px 0">${childrenHtml}</div>` : ''}
                </div>
            `;
        }

        if (type === 'select') {
            const opts = (t.options || []).map(o => {
                const sel = String(o.value) === String(value) ? 'selected' : '';
                return `<option value="${escapeAttr(String(o.value))}" ${sel}>${escapeHtml(o.label || o.value)}</option>`;
            }).join('');
            return `
                <div style="display:flex;align-items:center;gap:8px;padding:3px 10px;color:#e6e6e6">
                    <span style="flex:1">${escapeHtml(t.label || t.id)}</span>
                    <select data-control="select" data-script="${escapeAttr(scriptId)}" data-toggle="${escapeAttr(t.id)}"
                            style="background:#1f2228;color:#e6e6e6;color-scheme:dark;border:1px solid rgba(255,255,255,0.18);border-radius:3px;padding:2px 6px;cursor:pointer;font:inherit">${opts}</select>
                    ${favStarHtml(scriptId, t.id)}
                    ${resetIconHtml(scriptId, t, value)}
                </div>
            `;
        }

        if (type === 'color') {
            const v = value || t.default || '#000000';
            return `
                <div style="display:flex;align-items:center;gap:8px;padding:3px 10px;color:#e6e6e6">
                    <span style="flex:1">${escapeHtml(t.label || t.id)}</span>
                    <input type="color" value="${escapeAttr(String(v))}"
                           data-control="color" data-script="${escapeAttr(scriptId)}" data-toggle="${escapeAttr(t.id)}"
                           style="width:42px;height:24px;cursor:pointer;border:1px solid rgba(255,255,255,0.18);border-radius:3px;padding:0;background:transparent"/>
                    ${favStarHtml(scriptId, t.id)}
                    ${resetIconHtml(scriptId, t, value)}
                </div>
            `;
        }

        if (type === 'button') {
            // Action button — broadcasts TRIGGER_ACTION (actionId from t.action
            // or t.id). The owning script listens and runs whatever is wired up.
            return `
                <div style="padding:4px 10px;display:flex;align-items:center;gap:4px">
                    <button data-control="button"
                            data-script="${escapeAttr(scriptId)}"
                            data-action="${escapeAttr(t.action || t.id)}"
                            style="flex:1;background:rgba(20,210,220,0.18);border:1px solid rgba(20,210,220,0.5);color:rgb(20,210,220);padding:4px 8px;border-radius:3px;font:inherit;cursor:pointer">
                        ${escapeHtml(t.label || t.id)}
                    </button>
                    ${t.id ? favStarHtml(scriptId, t.id) : ''}
                </div>
            `;
        }

        if (type === 'number') {
            const v = (value === undefined || value === null) ? (t.default ?? '') : value;
            return `
                <div style="display:flex;align-items:center;gap:8px;padding:3px 10px;color:#e6e6e6">
                    <span style="flex:1">${escapeHtml(t.label || t.id)}</span>
                    <input type="number" value="${escapeAttr(String(v))}"
                           ${t.min !== undefined ? `min="${escapeAttr(String(t.min))}"` : ''}
                           ${t.max !== undefined ? `max="${escapeAttr(String(t.max))}"` : ''}
                           ${t.step !== undefined ? `step="${escapeAttr(String(t.step))}"` : ''}
                           data-control="number" data-script="${escapeAttr(scriptId)}" data-toggle="${escapeAttr(t.id)}"
                           style="width:70px;background:#1f2228;color:#e6e6e6;border:1px solid rgba(255,255,255,0.18);border-radius:3px;padding:2px 6px;font:inherit"/>
                    ${t.unit ? `<span style="color:#888;font-size:11px">${escapeHtml(t.unit)}</span>` : ''}
                    ${favStarHtml(scriptId, t.id)}
                    ${resetIconHtml(scriptId, t, value)}
                </div>
            `;
        }

        // boolean (default)
        const isMaster = !!t.master;
        return `
            <label style="display:flex;align-items:center;gap:8px;padding:3px 10px;cursor:pointer;color:#e6e6e6;${isMaster ? 'font-weight:600;border-bottom:1px dashed rgba(255,255,255,0.10)' : ''}">
                <input type="checkbox" ${value ? 'checked' : ''}
                       data-control="boolean"
                       data-script="${escapeAttr(scriptId)}"
                       data-toggle="${escapeAttr(t.id)}"
                       style="cursor:pointer;accent-color:rgb(20,210,220)" />
                <span style="flex:1">${escapeHtml(t.label || t.id)}</span>
                ${t.soloGroup ? `<button data-solo="${escapeAttr(t.soloGroup)}" data-script="${escapeAttr(scriptId)}" data-toggle="${escapeAttr(t.id)}" title="Solo — only this check on, every other check in the group off" style="background:transparent;border:1px solid rgba(255,255,255,0.18);color:#bbb;border-radius:3px;padding:0 4px;cursor:pointer;font:inherit;font-size:10px;line-height:14px">◎</button>` : ''}
                ${favStarHtml(scriptId, t.id)}
                ${resetIconHtml(scriptId, t, value)}
            </label>
        `;
    }

    // v1.49 (#329): group ops over every boolean toggle of a script that shares
    // a soloGroup. mode 'all' | 'none' | 'solo' (soloId = the one left on).
    // Broadcasts one SET_TOGGLE per toggle (the owning script's handler is
    // idempotent, so TOP+IFRAME duplicates are harmless).
    function applySoloGroup(scriptId, group, mode, soloId) {
        const script = state.registry.get(scriptId);
        if (!script) { console.warn(`${TAG} solo-group: unknown script ${scriptId}`); return; }
        const members = flattenToggles(script.toggles).filter(x => x && x.soloGroup === group && (x.type || 'boolean') === 'boolean');
        if (!members.length) { console.warn(`${TAG} solo-group: no members for ${scriptId}/${group}`); return; }
        let changed = 0;
        members.forEach(x => {
            const want = mode === 'all' ? true : mode === 'none' ? false : x.id === soloId;
            const cur = !!getToggle(scriptId, x.id, x.default);
            if (cur === want) return;
            broadcastToggle(scriptId, x.id, want);
            changed++;
        });
        console.log(`${TAG} solo-group ${scriptId}/${group}: ${mode}${soloId ? ' ' + soloId : ''} — ${changed} toggle(s) changed of ${members.length}`);
    }

    // v1.24 — coalesce burst renderPanel() calls. When the panel opens we
    // broadcast REQUEST_REGISTRATIONS; each script in TOP + IFRAME responds
    // with REGISTER, and each REGISTER echoes back N SET_TOGGLEs (one per
    // toggle in the script). With ~14 scripts × 2 contexts that adds up to
    // dozens of renderPanel() calls in the first ~500ms after open. Each
    // render rebuilds panel.innerHTML, which destroys any input/checkbox
    // the user clicked mid-burst — losing the change event entirely.
    // Symptom: "hide-satellite checkbox unresponsive", "inputs need
    // multiple clicks before they accept edits". Fix: rAF-debounce.
    let renderScheduled = false;
    function scheduleRender() {
        if (renderScheduled) return;
        if (!state.panelEl || !state.panelOpen) return;
        renderScheduled = true;
        requestAnimationFrame(() => {
            renderScheduled = false;
            renderPanel();
        });
    }

    function renderPanel() {
        if (!state.panelEl || !state.scrollEl || !state.panelOpen) return;
        const scripts = Array.from(state.registry.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''));

        // v1.27 — search filter. When non-empty, only matching sections render
        // and everything is force-expanded so results are visible.
        const q = (state.search || '').trim().toLowerCase();
        const searching = q.length > 0;
        state._favSet = new Set(getFavs());   // v1.50: read once per render (stars + Favorites section)

        // v1.40 — title row is the drag handle; 🔒 keeps the panel open (and
        // z-boosted) through outside clicks; ↺ appears once dragged/resized.
        const ui = state.panelUi;
        const lockBtnHtml = `<button data-panel-lock
                title="${ui.locked ? 'Locked open — click to unlock' : 'Lock panel open (clicks outside won’t close it)'}"
                style="cursor:pointer;background:${ui.locked ? 'rgba(20,210,220,0.16)' : 'transparent'};border:1px solid ${ui.locked ? 'rgb(20,210,220)' : 'rgba(255,255,255,0.18)'};border-radius:4px;font-size:12px;line-height:1;padding:2px 5px">${ui.locked ? '🔒' : '🔓'}</button>`;
        const resetBtnHtml = (ui.pos || ui.size) ? `<button data-panel-reset
                title="Reset panel position &amp; size"
                style="cursor:pointer;background:transparent;border:none;color:#888;font-size:14px;line-height:1;padding:2px 3px">↺</button>` : '';
        const headerHtml = `
            <div style="border-bottom:1px solid rgba(255,255,255,0.10);background:rgb(28,28,28);border-radius:6px 6px 0 0;position:sticky;top:0;z-index:2">
                <div data-cp-drag title="Drag to move" style="padding:6px 10px;display:flex;align-items:center;justify-content:space-between;gap:6px;cursor:move;user-select:none;touch-action:none">
                    <strong style="color:rgb(20,210,220)">AIM Controls</strong>
                    <span style="display:flex;align-items:center;gap:6px">
                        <span style="font-size:11px;color:#888">${scripts.length} script${scripts.length === 1 ? '' : 's'}</span>
                        ${resetBtnHtml}
                        ${lockBtnHtml}
                    </span>
                </div>
                <div style="padding:0 10px 7px;display:flex;align-items:center;gap:6px">
                    <input data-search type="text" placeholder="Search settings…" value="${escapeAttr(state.search || '')}"
                           style="flex:1;background:rgb(20,20,20);border:1px solid rgba(255,255,255,0.18);border-radius:4px;color:#e6e6e6;font-size:11px;padding:4px 8px;outline:none" />
                    ${searching ? `<button data-search-clear title="Clear search" style="background:transparent;border:none;color:#bbb;cursor:pointer;font-size:15px;line-height:1;padding:0 4px">×</button>` : ''}
                </div>
            </div>
        `;

        const tokenHtml = renderTokenSection();

        const emptyHtml = scripts.length === 0 ? `
            <div style="padding:20px 16px;text-align:center;color:#888">
                <div style="margin-bottom:6px">No AIM scripts registered yet.</div>
                <small>Scripts auto-register on load. Try reloading the page.</small>
            </div>
        ` : '';

        // Renders the inner content (toggles + hotkeys) for one script.
        // Four layout variants based on shape:
        //   1. Single master + single hotkey → ONE combined row.
        //   2. Hotkeys all have pairToggleId, no other toggles → each row
        //      gets its own inline enable checkbox. No master. Optional
        //      script-name header. (e.g. New Entity Macro v1.6+)
        //   3. Single master + multiple hotkeys → checkbox+name header + rows.
        //   4. Default → toggles list + hotkey rows + optional sub-header.
        //
        // Hotkey schema fields supported beyond {id, label, default}:
        //   - labelHtml: trusted raw HTML to use as label (for colored names)
        //   - chipColor: hex color applied to the key-chip text
        //   - pairToggleId: id of a paired enable toggle that renders inline
        const renderScriptInner = (script, withSubHeader) => {
            const toggles = Array.isArray(script.toggles) ? script.toggles : [];
            const hotkeys = Array.isArray(script.hotkeys) ? script.hotkeys : [];

            // Which toggles are paired with a hotkey row? Those are rendered
            // inline (inside the hotkey row) instead of as standalone toggles.
            const pairedToggleIds = new Set();
            hotkeys.forEach(hk => { if (hk.pairToggleId) pairedToggleIds.add(hk.pairToggleId); });
            const unpairedToggles = toggles.filter(t => !pairedToggleIds.has(t.id));
            const isSimple = unpairedToggles.length === 1 && unpairedToggles[0].master === true;

            // Resolve a label — trusted HTML if labelHtml is present, otherwise
            // the plain label gets escaped. Used for both toggles and hotkeys.
            const labelText = (item) => item.labelHtml || escapeHtml(item.label || item.id);

            const renderHotkeyChip = (hk, indentPx) => {
                const bound = getHotkey(script.scriptId, hk.id, hk.default);
                const isBindingThis = state.rebindingFor && state.rebindingFor.scriptId === script.scriptId && state.rebindingFor.hotkeyId === hk.id;
                const chipColorOverride = !isBindingThis && hk.chipColor ? `color:${hk.chipColor};` : '';
                const chipStyle = isBindingThis
                    ? 'background:rgba(173,104,0,0.20);border:1px solid #ffd591;color:#ffd591'
                    : `background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.18);color:#e6e6e6;${chipColorOverride}`;
                const chipText = isBindingThis ? 'press a key… (Esc to cancel)' : (bound || '— unbound —');
                const isCustom = bound && bound !== hk.default;
                return `
                    <div style="display:flex;align-items:center;gap:8px;padding:3px 10px 3px ${indentPx}px">
                        <span style="flex:1;color:#bbb">${labelText(hk)}</span>
                        <button data-rebind data-script="${escapeAttr(script.scriptId)}" data-hotkey="${escapeAttr(hk.id)}"
                                style="font-family:ui-monospace,monospace;font-size:11px;padding:2px 8px;border-radius:3px;cursor:pointer;font-weight:600;${chipStyle}">${escapeHtml(chipText)}</button>
                        ${isCustom ? `<button data-reset data-script="${escapeAttr(script.scriptId)}" data-hotkey="${escapeAttr(hk.id)}" style="background:transparent;border:none;color:rgb(20,210,220);cursor:pointer;font-size:11px" title="Reset to default (${escapeAttr(hk.default || '')})">↺</button>` : ''}
                    </div>
                `;
            };

            // Hotkey row with INLINE enable checkbox (paired toggle). Used by
            // CASE 2. The checkbox swallows clicks so the row label/chip stays
            // independent.
            const renderHotkeyRowWithCheckbox = (hk, indentPx) => {
                const t = toggles.find(x => x.id === hk.pairToggleId);
                if (!t) return renderHotkeyChip(hk, indentPx);
                const checked = getToggle(script.scriptId, t.id, t.default);
                const bound = getHotkey(script.scriptId, hk.id, hk.default);
                const isBindingThis = state.rebindingFor && state.rebindingFor.scriptId === script.scriptId && state.rebindingFor.hotkeyId === hk.id;
                const chipColorOverride = !isBindingThis && hk.chipColor ? `color:${hk.chipColor};` : '';
                const chipStyle = isBindingThis
                    ? 'background:rgba(173,104,0,0.20);border:1px solid #ffd591;color:#ffd591'
                    : `background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.18);color:#e6e6e6;${chipColorOverride}`;
                const chipText = isBindingThis ? 'press a key… (Esc to cancel)' : (bound || '— unbound —');
                const isCustom = bound && bound !== hk.default;
                return `
                    <label style="display:flex;align-items:center;gap:8px;padding:3px 10px 3px ${indentPx}px;cursor:pointer">
                        <input type="checkbox" ${checked ? 'checked' : ''}
                               data-control="boolean"
                               data-script="${escapeAttr(script.scriptId)}"
                               data-toggle="${escapeAttr(t.id)}"
                               style="cursor:pointer;accent-color:rgb(20,210,220);margin:0" />
                        <span style="flex:1;color:#e6e6e6">${labelText(hk)}</span>
                        <button data-rebind data-script="${escapeAttr(script.scriptId)}" data-hotkey="${escapeAttr(hk.id)}"
                                style="font-family:ui-monospace,monospace;font-size:11px;padding:2px 8px;border-radius:3px;cursor:pointer;font-weight:600;${chipStyle}">${escapeHtml(chipText)}</button>
                        ${isCustom ? `<button data-reset data-script="${escapeAttr(script.scriptId)}" data-hotkey="${escapeAttr(hk.id)}" style="background:transparent;border:none;color:rgb(20,210,220);cursor:pointer;font-size:11px" title="Reset to default (${escapeAttr(hk.default || '')})">↺</button>` : ''}
                    </label>
                `;
            };

            // CASE 1: simple single-master + single-hotkey → one row.
            if (isSimple && hotkeys.length === 1 && !hotkeys[0].pairToggleId) {
                const t = unpairedToggles[0];
                const hk = hotkeys[0];
                const checked = getToggle(script.scriptId, t.id, t.default);
                const bound = getHotkey(script.scriptId, hk.id, hk.default);
                const isBindingThis = state.rebindingFor && state.rebindingFor.scriptId === script.scriptId && state.rebindingFor.hotkeyId === hk.id;
                const chipColorOverride = !isBindingThis && hk.chipColor ? `color:${hk.chipColor};` : '';
                const chipStyle = isBindingThis
                    ? 'background:rgba(173,104,0,0.20);border:1px solid #ffd591;color:#ffd591'
                    : `background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.18);color:#e6e6e6;${chipColorOverride}`;
                const chipText = isBindingThis ? 'press a key… (Esc to cancel)' : (bound || '— unbound —');
                const isCustom = bound && bound !== hk.default;
                return `
                    <label style="display:flex;align-items:center;gap:8px;padding:4px 10px;cursor:pointer;border-bottom:1px solid rgba(255,255,255,0.04)">
                        <input type="checkbox" ${checked ? 'checked' : ''}
                               data-control="boolean"
                               data-script="${escapeAttr(script.scriptId)}"
                               data-toggle="${escapeAttr(t.id)}"
                               style="cursor:pointer;accent-color:rgb(20,210,220);margin:0" />
                        <span style="flex:1;color:#e6e6e6">${labelText(hk)}</span>
                        <button data-rebind data-script="${escapeAttr(script.scriptId)}" data-hotkey="${escapeAttr(hk.id)}"
                                style="font-family:ui-monospace,monospace;font-size:11px;padding:2px 8px;border-radius:3px;cursor:pointer;font-weight:600;${chipStyle}">${escapeHtml(chipText)}</button>
                        ${isCustom ? `<button data-reset data-script="${escapeAttr(script.scriptId)}" data-hotkey="${escapeAttr(hk.id)}" style="background:transparent;border:none;color:rgb(20,210,220);cursor:pointer;font-size:11px" title="Reset to default (${escapeAttr(hk.default || '')})">↺</button>` : ''}
                    </label>
                `;
            }

            // CASE 2: every hotkey has a paired enable toggle (no master) →
            // each row gets its own inline checkbox. Optional script-name
            // header for context (no checkbox in it).
            const allHotkeysPaired = hotkeys.length > 0 && hotkeys.every(hk => hk.pairToggleId);
            if (allHotkeysPaired && unpairedToggles.length === 0) {
                const headerHtml = withSubHeader ? `
                    <div style="padding:4px 10px;background:rgba(255,255,255,0.03);border-bottom:1px solid rgba(255,255,255,0.06)">
                        <strong style="color:#e6e6e6;font-size:12px">${escapeHtml(script.name || script.scriptId)}</strong>
                    </div>
                ` : '';
                const rowsHtml = hotkeys.map(hk => renderHotkeyRowWithCheckbox(hk, 10)).join('');
                return `<div>${headerHtml}${rowsHtml}</div>`;
            }

            // CASE 3: simple single-master + multiple hotkeys → checkbox+name
            // header followed by indented hotkey rows. Some hotkeys may have
            // their own pairToggleId — rendered inline if so.
            if (isSimple && hotkeys.length > 1) {
                const t = unpairedToggles[0];
                const checked = getToggle(script.scriptId, t.id, t.default);
                const headerHtml = withSubHeader ? `
                    <label style="display:flex;align-items:center;gap:8px;padding:4px 10px;cursor:pointer;background:rgba(255,255,255,0.03);border-bottom:1px solid rgba(255,255,255,0.06)">
                        <input type="checkbox" ${checked ? 'checked' : ''}
                               data-control="boolean"
                               data-script="${escapeAttr(script.scriptId)}"
                               data-toggle="${escapeAttr(t.id)}"
                               style="cursor:pointer;accent-color:rgb(20,210,220);margin:0" />
                        <strong style="flex:1;color:#e6e6e6;font-size:12px">${escapeHtml(script.name || script.scriptId)}</strong>
                    </label>
                ` : '';
                const hotkeysHtml = hotkeys.map(hk => hk.pairToggleId
                    ? renderHotkeyRowWithCheckbox(hk, 24)
                    : renderHotkeyChip(hk, 24)).join('');
                return `<div>${headerHtml}${hotkeysHtml}</div>`;
            }

            // CASE 4 (default): complex layout — toggles list (excluding any
            // that are paired with hotkey rows) + hotkey rows.
            const togglesHtml = unpairedToggles.map(t => renderControl(script.scriptId, t)).join('')
                || (hotkeys.length ? '' : `<div style="padding:3px 10px;color:#888;font-style:italic">no toggles exposed</div>`);
            const hotkeysHtml = hotkeys.map(hk => hk.pairToggleId
                ? renderHotkeyRowWithCheckbox(hk, 10)
                : renderHotkeyChip(hk, 10)).join('');
            const subHeader = withSubHeader ? `
                <div style="padding:3px 10px 3px;display:flex;align-items:center;gap:6px">
                    <strong style="color:#e6e6e6">${escapeHtml(script.name || script.scriptId)}</strong>
                    <span style="color:#888;font-size:11px">v${escapeHtml(script.version || '?')}</span>
                </div>` : '';
            return `
                <div style="padding:4px 0;${withSubHeader ? 'border-bottom:1px solid rgba(255,255,255,0.08)' : ''}">
                    ${subHeader}
                    ${togglesHtml}
                    ${hotkeysHtml ? `<div style="margin-top:3px;padding:3px 0 0;border-top:1px dashed rgba(255,255,255,0.10)">${hotkeysHtml}</div>` : ''}
                </div>
            `;
        };

        // Reusable section wrapper — cyan collapsible header used for both
        // groups and standalone scripts. Default state = COLLAPSED. Per
        // user request: the panel always starts tidy each time it opens.
        const renderSection = (key, title, meta, bodyHtml) => {
            const open = searching || !!(state.sectionsOpen && state.sectionsOpen[key]);
            return `
                <div style="border-bottom:1px solid rgba(255,255,255,0.12)">
                    <div data-sectiontoggle="${escapeAttr(key)}"
                         style="display:flex;align-items:center;padding:5px 10px;cursor:pointer;background:rgb(36,36,36);user-select:none">
                        <strong style="flex:1;color:rgb(20,210,220);font-size:12px">${escapeHtml(title)}</strong>
                        ${meta ? `<span style="color:#888;font-size:10px;margin-right:8px">${escapeHtml(meta)}</span>` : ''}
                        <span style="color:#bbb;width:14px;text-align:right">${open ? '▾' : '▸'}</span>
                    </div>
                    ${open ? `<div>${bodyHtml}</div>` : ''}
                </div>
            `;
        };
        // v1.27 — nested, collapsible sub-section for a script INSIDE a group
        // (indented + subtler than a top-level section). Reuses the generic
        // data-sectiontoggle handler with a `member:<id>` key. Default closed
        // (so a big group like Map Display opens to a tidy list of titles);
        // force-open while searching.
        const renderSubSection = (key, title, meta, bodyHtml) => {
            const open = searching || !!(state.sectionsOpen && state.sectionsOpen[key]);
            return `
                <div style="border-top:1px solid rgba(255,255,255,0.06)">
                    <div data-sectiontoggle="${escapeAttr(key)}"
                         style="display:flex;align-items:center;padding:4px 10px 4px 20px;cursor:pointer;background:rgb(31,31,31);user-select:none">
                        <span style="flex:1;color:#cdeff3;font-size:11px;font-weight:600">${escapeHtml(title)}</span>
                        ${meta ? `<span style="color:#777;font-size:9px;margin-right:8px">${escapeHtml(meta)}</span>` : ''}
                        <span style="color:#999;width:12px;text-align:right;font-size:11px">${open ? '▾' : '▸'}</span>
                    </div>
                    ${open ? `<div style="padding-left:8px">${bodyHtml}</div>` : ''}
                </div>
            `;
        };

        // Group registered scripts by their declared `group`. Scripts
        // without a group get a section with the script's own name as the
        // header (visually consistent with grouped sections).
        // v1.22 — filter by URL scope BEFORE bucketing into standalone/groups
        // so out-of-scope scripts disappear entirely from the panel.
        // Groups whose members all get filtered out simply won't be created,
        // so their section header doesn't render either.
        // v1.30 — in Pilot mode, hide any builder that still registered (an
        // older install without the init guard). Guarded builders never reach
        // here because they return before registering.
        const visibleScripts = scripts
            .filter(s => scopeMatches(s.scope))
            .filter(s => isFull() || LITE_ALLOWED.has(s.scriptId));

        // v1.26 — CENTRAL TAXONOMY. One source of truth for how the panel is
        // organized, keyed by scriptId so we can re-group everything WITHOUT
        // editing the other scripts. SCRIPT_GROUP overrides each script's
        // self-declared `group`; SCRIPT_ORDER sets within-group order. A
        // script not listed here falls back to its own `group` (or standalone),
        // so new/unknown scripts still appear (at the bottom). Edit THIS to
        // rearrange the Control Panel.
        const SCRIPT_GROUP = {
            // Map Display — what's drawn on the map + display performance.
            'aim-defaults': 'Map Display',
            'aim-styler': 'Map Display',
            'aim-perf-shield': 'Map Display',
            'aim-map-nav': 'Map Display',
            // Power Lines — distro/trans styling (Map Styler power-line card,
            // added in Phase 2) + the power-line editor.
            'aim-power-line-editor': 'Power Lines',
            'aim-styler-powerlines': 'Power Lines',
            // Site Setup — entity inspection, validation, creation.
            'aim-copy-asset': 'Site Setup',
            'aim-sop-validators': 'Site Setup',
            'aim-airspace-checker': 'Airspace Validator',
            // Hazard Layer — Map Styler's second card (#288): its own section.
            'aim-hazards': 'Hazard Layer',
            'aim-new-entity-macro': 'Site Setup',
            'aim-site-setup-generator': 'Site Setup',
            // Map Tools — quick one-shot map utilities.
            'aim-altitude': 'Map Tools',
            'aim-ruler': 'Map Tools',
            'aim-clear-all': 'Map Tools',
            // Missions — the Mission Bank side.
            'aim-mission-bank-tools': 'Missions',
            'aim-bulk-mission-adder': 'Missions',
            'aim-quick-mission-editor': 'Missions',
            // Issues — single-member group (renders without a redundant sub-header).
            'aim-issues': 'Issues',
        };
        const SCRIPT_ORDER = {
            'aim-defaults': 10, 'aim-styler': 20, 'aim-perf-shield': 30, 'aim-map-nav': 40,
            'aim-styler-powerlines': 10, 'aim-power-line-editor': 20,
            'aim-copy-asset': 10, 'aim-sop-validators': 20, 'aim-new-entity-macro': 30, 'aim-site-setup-generator': 40,
            'aim-altitude': 10, 'aim-ruler': 20, 'aim-clear-all': 30,
            'aim-mission-bank-tools': 10, 'aim-bulk-mission-adder': 20, 'aim-quick-mission-editor': 30,
        };

        // v1.28 — return the script to RENDER for the current search, or null
        // to exclude it. If the query hits the tool's NAME or GROUP, show the
        // whole tool; otherwise prune to just the matching controls (so
        // searching "Flight" shows only flight controls, not all of Outlines).
        const searchScript = (s, g) => {
            if (!searching) return s;
            if ((s.name || '').toLowerCase().includes(q) || (g && g.toLowerCase().includes(q))) return s;
            const ft = filterTogglesForSearch(s.toggles, q);
            const fh = filterHotkeysForSearch(s.hotkeys, q);
            if (ft.length || fh.length) return { ...s, toggles: ft, hotkeys: fh };
            return null;
        };

        const standalone = [];
        const groups = new Map(); // groupName -> [scripts]
        visibleScripts.forEach(s => {
            const g = SCRIPT_GROUP[s.scriptId] || s.group;
            const sv = searchScript(s, g);
            if (!sv) return;
            if (g) {
                if (!groups.has(g)) groups.set(g, []);
                groups.get(g).push(sv);
            } else {
                standalone.push(sv);
            }
        });

        // v1.20 — Build a single section list with explicit ordering by
        // SECTION_PRIORITY. Lower priority numbers render first. Items not
        // in the map get priority 999 (and tie-break alphabetically). This
        // is what makes "Outlines / Performance / Hotkeys / others"
        // intuitive instead of pure alphabetical (which would put Bulk*
        // first, scattering the layout). Keys match the existing
        // section keys: `script:<scriptId>` for standalone, `group:<name>`
        // for groups. Edit this map to change the order.
        const SECTION_PRIORITY = {
            // v1.26 — top-level group order (lower = higher up). Mirrors the
            // SCRIPT_GROUP taxonomy above. Anything not listed → 999 (bottom).
            'group:Map Display': 10,
            'group:Power Lines': 20,
            'group:Site Setup': 30,
            'group:Airspace Validator': 35,
            'group:Map Tools': 40,
            'group:Missions': 50,
            'group:Issues': 60,
        };
        const sectionEntries = [];
        standalone.forEach(s => {
            const key = `script:${s.scriptId}`;
            sectionEntries.push({
                key,
                priority: SECTION_PRIORITY[key] !== undefined ? SECTION_PRIORITY[key] : 999,
                sortName: s.name || s.scriptId,
                renderFn: () => renderSection(
                    key,
                    s.name || s.scriptId,
                    `v${s.version || '?'}`,
                    renderScriptInner(s, false),
                ),
            });
        });
        groups.forEach((members, name) => {
            const key = `group:${name}`;
            // Sort members WITHIN the group by REGISTER's optional `priority`
            // field (lower first, default 100), tiebreak by display name.
            // Lets us order Hotkeys as "simple → macros → bulk tools" instead
            // of pure alphabetical. Scripts that don't set priority just
            // fall back to alphabetical ordering with everything else at 100.
            const sortedMembers = [...members].sort((a, b) => {
                const pa = SCRIPT_ORDER[a.scriptId] !== undefined ? SCRIPT_ORDER[a.scriptId] : (typeof a.priority === 'number' ? a.priority : 100);
                const pb = SCRIPT_ORDER[b.scriptId] !== undefined ? SCRIPT_ORDER[b.scriptId] : (typeof b.priority === 'number' ? b.priority : 100);
                if (pa !== pb) return pa - pb;
                return (a.name || a.scriptId).localeCompare(b.name || b.scriptId);
            });
            // Single-member group → render the member directly under the group
            // name (no redundant "Issues / Issues" sub-header or "1 script" meta).
            const single = sortedMembers.length === 1;
            const meta = single ? `v${sortedMembers[0].version || '?'}` : `${sortedMembers.length} scripts`;
            const bodyHtml = single
                ? renderScriptInner(sortedMembers[0], false)
                : sortedMembers.map(s => renderSubSection(`member:${s.scriptId}`, s.name || s.scriptId, `v${s.version || '?'}`, renderScriptInner(s, false))).join('');
            sectionEntries.push({
                key,
                priority: SECTION_PRIORITY[key] !== undefined ? SECTION_PRIORITY[key] : 999,
                sortName: name,
                renderFn: () => renderSection(key, name, meta, bodyHtml),
            });
        });
        sectionEntries.sort((a, b) => {
            if (a.priority !== b.priority) return a.priority - b.priority;
            return a.sortName.localeCompare(b.sortName);
        });
        let sectionsHtml = sectionEntries.map(e => e.renderFn()).join('');
        if (searching && sectionEntries.length === 0) {
            sectionsHtml = `<div style="padding:16px;text-align:center;color:#888;font-size:11px">No settings match “${escapeHtml(state.search.trim())}”.</div>`;
        }

        // Transient error banner shown after a rebind collision. Auto-clears
        // after ~6s OR when the user clicks the × close button.
        const errorHtml = state.rebindError ? `
            <div style="display:flex;align-items:center;gap:6px;padding:6px 10px;background:rgba(255,96,96,0.18);border-bottom:1px solid rgba(255,96,96,0.45);color:#ff9a9a;font-size:11px;font-weight:600">
                <span style="flex:1">⚠ ${escapeHtml(state.rebindError)}</span>
                <button data-dismiss-error title="Dismiss"
                        style="background:transparent;border:none;color:#ff9a9a;cursor:pointer;font-size:14px;line-height:1;padding:0 4px">×</button>
            </div>
        ` : '';

        // v1.31 — Lite/Full mode banner. Shows the mode the page is RUNNING in
        // (ACTIVE_MODE), the resolved GitHub login, and — only for whitelist-
        // resolved CSMs — a Lite/Full toggle (to preview the pilot/reg view). A
        // "reload to apply" nudge appears when resolveMode() has changed the
        // cached mode since load (e.g. a CSM's first resolution).
        const full = ACTIVE_MODE === 'full';
        const login = getModeLogin();
        const pending = getMode() !== ACTIVE_MODE; // resolved differs from what's running
        const modeLabel = full ? '🛠️ FDE' : '🪶 Lite';
        const sub = login
            ? `${escapeHtml(login)}${isCsmUser() ? ' · FDE' : ''}`
            : (isFull() ? '' : 'building tools hidden');
        const pilotHtml = `
            <div style="padding:7px 10px;border-bottom:1px solid rgba(255,255,255,0.10);background:${full ? 'rgba(120,90,200,0.20)' : 'rgba(20,120,180,0.18)'};display:flex;align-items:center;gap:8px">
                <div style="flex:1;min-width:0">
                    <div style="color:${full ? '#cdbcff' : '#7fd4ff'};font-weight:600">${modeLabel} mode</div>
                    <div style="font-size:10px;color:#888;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${sub}</div>
                </div>
                ${pending ? `<button data-reload-mode title="Reload to apply the resolved mode" style="cursor:pointer;font-size:11px;font-weight:700;padding:3px 10px;border-radius:4px;border:1px solid #ffd591;background:rgba(173,104,0,0.25);color:#ffd591">reload</button>` : ''}
                ${isCsmUser() ? `<button data-mode-toggle title="Switch between FDE (building tools) and Lite (what regs/pilots see). Reloads to apply." style="cursor:pointer;font-size:11px;font-weight:700;padding:3px 12px;border-radius:4px;border:1px solid ${full ? '#cdbcff' : 'rgba(255,255,255,0.25)'};background:${full ? 'rgba(120,90,200,0.30)' : 'rgba(255,255,255,0.06)'};color:${full ? '#e6dcff' : '#bbb'}">${full ? 'FDE' : 'Lite'}</button>` : ''}
            </div>
        `;


        // v1.50 — PROFILE BAR. Presets of settings, not permissions: anyone can
        // pick any profile and still change every setting afterwards.
        let ps = getProfState();
        const profs = allProfiles();
        if (ps.active !== 'my' && ps.active !== DRAFT_ID && !profs.some(p => p.id === ps.active)) {   // preset was removed → your live settings become My settings
            ps = { ...ps, active: 'my', dirty: false, rev: null };
            setProfState(ps);
        }
        const profOpt = (id, label) => `<option value="${escapeAttr(id)}" ${ps.active === id ? 'selected' : ''}>${escapeHtml(label)}${ps.active === id && ps.dirty ? ' — modified' : ''}</option>`;
        const presetOpts = profs.filter(p => p.src !== 'user').map(p => profOpt(p.id, p.name)).join('');
        const userOpts = profs.filter(p => p.src === 'user').map(p => profOpt(p.id, p.name)).join('');
        const activeProf = profs.find(p => p.id === ps.active);
        const pbBtn = 'cursor:pointer;font-size:11px;padding:2px 7px;border-radius:4px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.06);color:#ddd;font:inherit;font-size:11px';
        const toolsHtml = state.profileToolsOpen ? `
                <div style="display:flex;flex-wrap:wrap;gap:4px;padding:5px 10px 7px">
                    <button data-profile-act="save" title="Save the current settings as a named profile on this machine" style="${pbBtn}">💾 Save as…</button>
                    <button data-profile-act="alloff" title="Builder: turn every tool's master switch off, then tick on only what a profile should have" style="${pbBtn}">⏻ All off</button>
                    <button data-profile-act="copy" title="Copy the current settings as text to send to a coworker" style="${pbBtn}">📋 Copy</button>
                    <button data-profile-act="import" title="Paste a profile a coworker sent you" style="${pbBtn}">📥 Import</button>
                    ${activeProf && activeProf.src === 'user' ? `<button data-profile-act="delete" title="Delete this saved profile" style="${pbBtn};border-color:rgba(255,96,96,0.5);color:#ff8f8f">🗑 Delete</button>` : ''}
                    ${isFull() ? `<button data-profile-act="publish" title="FDE: publish the current settings as a team preset (RO / Regulations / new) — everyone gets it" style="${pbBtn};border-color:#cdbcff;color:#e6dcff">⬆ Publish to team</button>` : ''}
                </div>` : '';
        const profileHtml = `
            <div style="border-bottom:1px solid rgba(255,255,255,0.10);background:rgba(255,255,255,0.03)">
                <div style="display:flex;align-items:center;gap:6px;padding:6px 10px">
                    <span style="color:#9fb3c8;font-size:11px;font-weight:600">Profile</span>
                    <select data-profile-select title="${escapeAttr(activeProf && activeProf.desc ? activeProf.desc : 'Presets of settings. Switching keeps your previous settings — switch back any time.')}"
                            style="flex:1;min-width:0;background:#1f2228;color:#e6e6e6;color-scheme:dark;border:1px solid rgba(255,255,255,0.18);border-radius:3px;padding:2px 6px;cursor:pointer;font:inherit">
                        ${profOpt('my', '👤 My settings')}
                        ${(ps.active === DRAFT_ID || (lsJson(PROFILE_SLOTS_KEY, {}) || {})[DRAFT_ID]) ? profOpt(DRAFT_ID, '🆕 New profile (not saved yet)') : ''}
                        <optgroup label="Presets">${presetOpts}</optgroup>
                        ${userOpts ? `<optgroup label="Saved on this computer">${userOpts}</optgroup>` : ''}
                    </select>
                    ${ps.active !== 'my' && ps.dirty && activeProf && activeProf.src !== 'user' ? `<button data-profile-reset title="Drop your changes — back to this preset as published" style="${pbBtn}">↺</button>` : ''}
                    ${state.profileSwitched ? `<button data-profile-reload title="Some tools only fully pick up a profile after a reload" style="${pbBtn};border-color:#ffd591;color:#ffd591">reload</button>` : ''}
                    <button data-profile-tools title="Save / copy / import profiles" style="${pbBtn}">${state.profileToolsOpen ? '▴' : '⋯'}</button>
                </div>
                ${toolsHtml}
            </div>
        `;
        // First run on this machine: ask which profile to start from.
        const pickCard = (id, title, desc) => `
                <button data-profile-pick="${escapeAttr(id)}" style="display:block;width:100%;text-align:left;margin:0 0 6px;padding:7px 9px;border-radius:5px;border:1px solid rgba(20,210,220,0.45);background:rgba(20,210,220,0.10);color:#e6e6e6;cursor:pointer;font:inherit">
                    <div style="font-weight:700;color:#7adfe6">${escapeHtml(title)}</div>
                    <div style="font-size:11px;color:#aab">${escapeHtml(desc)}</div>
                </button>`;
        const pickerHtml = ps.chosen ? '' : `
            <div style="padding:10px;border-bottom:1px solid rgba(255,255,255,0.12);background:rgba(20,210,220,0.05)">
                <div style="font-weight:700;color:#fff;margin-bottom:2px">Pick a profile to start with</div>
                <div style="font-size:11px;color:#9aa;margin-bottom:8px">A profile just sets what is on and off. You can change any setting afterwards and switch profiles any time — your own settings are kept.</div>
                ${profs.filter(p => p.src !== 'user' && p.id !== 'stock').map(p => pickCard(p.id, p.name, p.desc || '')).join('')}
                ${pickCard(ps.active, '👤 Keep what I have now', 'No changes — stay on the settings this computer already has.')}
            </div>
        `;
        // ★ Favorites — starred settings pinned above the sections.
        const favRows = [];
        state._favSet.forEach(key => {
            const cut = key.indexOf('|');
            const sid = key.slice(0, cut), tid = key.slice(cut + 1);
            const sc = visibleScripts.find(x => x.scriptId === sid);
            if (!sc) return;   // tool not on this page (or hidden in Lite)
            const ctx = findToggleCtx(sc.toggles, tid);
            if (!ctx) return;
            const lbl = ctx.parent ? `${ctx.parent} › ${ctx.t.label || ctx.t.id}` : (ctx.t.label || ctx.t.id);
            favRows.push(renderControl(sid, { ...ctx.t, label: lbl, soloGroup: undefined, master: false }));
        });
        const favHtml = searching ? '' : `
            <div style="border-bottom:1px solid rgba(255,255,255,0.12)">
                <div style="padding:4px 10px;background:rgb(36,36,36);color:#ffd24a;font-size:12px;font-weight:700">★ Favorites</div>
                ${favRows.length ? favRows.join('') : `<div style="padding:4px 10px 6px;color:#888;font-size:11px">Click the ☆ next to any setting to pin it here.</div>`}
            </div>
        `;

        // Layout order: header, mode banner, error, sections, then PAT at the
        // bottom. PAT is a config item that the user only touches occasionally —
        // putting it at the bottom keeps active controls front-and-center.
        // v1.40 — content renders into the inner scroller so the panel's own
        // box (and the corner resize grip) stay fixed while content scrolls.
        state.scrollEl.innerHTML = headerHtml + pilotHtml + profileHtml + pickerHtml + errorHtml + favHtml + emptyHtml + sectionsHtml + tokenHtml;
        wireTokenSection();
        // NOTE: per-element click/change listeners moved to delegated
        // handlers in createPanel() — see panel.addEventListener calls
        // there. Per-render attachment had a race where clicks landing on
        // freshly-recreated controls could miss their listener.
    }

    // ============================================================
    // 8. INIT
    // ============================================================
    function init() {
        loadPrefs();
        // Token status starts as 'missing' if nothing's saved, otherwise
        // 'unknown' — the UI shows "Saved (untested)" until the user
        // clicks Test (or another script reports success/failure).
        state.tokenStatus = getToken() ? 'unknown' : 'missing';
        setupChannel();
        // v1.31 — if a token is already cached, resolve CSM status now so the
        // mode is fresh for the NEXT reload (guards read aim-mode at init).
        if (getToken()) resolveMode();
        // v1.50 — team presets (RO / Regulations / …) from the data repo.
        if (getToken()) fetchTeamProfiles();
        installHotkeyRouter();
        installScopeWatcher();
        const start = () => {
            // .map-tools only ever exists in the iframe context where
            // Percepto mounts its Leaflet map. The TOP-frame instance of
            // the Control Panel stays alive for BroadcastChannel routing,
            // hotkey handling, and shared GM storage — but should NOT try
            // to inject the gear button there (was spamming the console
            // with 60 retry stack traces over 30s, all guaranteed to fail).
            if (IS_TOP) {
                console.log(`${TAG} skipping .map-tools injection in TOP frame (map is in iframe)`);
                // v1.35 — but pages with no map iframe toolbar (live drone
                // view) get a floating gear in the TOP frame instead.
                syncFloatingButton();
                setInterval(syncFloatingButton, 2000);
            } else {
                ensureButton();
                setInterval(syncFloatingButton, 2000);   // v1.50: fallback gear on toolbar-less map pages
            }
            requestRegistrations();
        };
        if (document.body) start();
        else document.addEventListener('DOMContentLoaded', start, { once: true });
        console.log(`${TAG} ready`);
    }

    init();
})();
