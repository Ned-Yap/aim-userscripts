// ==UserScript==
// @name         Latest - AIM Map Styler
// @namespace    http://tampermonkey.net/
// @version      34.184
// @updateURL    https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/latest/AIM_SS_Outlines_Tampermonkey.user.js
// @downloadURL  https://raw.githubusercontent.com/Ned-Yap/aim-userscripts/main/latest/AIM_SS_Outlines_Tampermonkey.user.js
// @description  Adds buffers/outlines to map lines and enforces line thicknesses. Toggle with Shift+O. Loads per-site shielding KMLs from a private GitHub repo.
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
// @grant        unsafeWindow
// @connect      raw.githubusercontent.com
// @connect      api.github.com
// @connect      services1.arcgis.com
// @connect      services6.arcgis.com
// @connect      services.arcgis.com
// @connect      opencellid.org
// @connect      pdi.scinet.usda.gov
// @connect      gis.rrc.texas.gov
// @connect      webapps2.rrc.texas.gov
// @connect      feature.geographic.texas.gov
// @connect      elevation.nationalmap.gov
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @run-at       document-end
// ==/UserScript==

(function() {
    const TRIGGER_KEY_CODE = 'KeyO';
    const CONTEXT = window === window.top ? "TOP" : "IFRAME";
    // Per-tab identity shared across frames via window.top (same-origin).
    // Must match the Control Panel's aimTabId so hotkeys/actions stay tab-local.
    function aimTabId() {
        try {
            const pw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
            const t = pw.top;
            if (!t.__AIM_TAB_ID) t.__AIM_TAB_ID = 'tab-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
            return t.__AIM_TAB_ID;
        } catch (e) { return null; }
    }
    const CHANNEL_NAME = "AIM_STYLER_CHANNEL";

    // v34.121 — Data View support. The data_view route is Percepto's LEGACY
    // AngularJS app: single frame (no map iframe), Leaflet map mounted in the
    // TOP window, map instance on $rootScope.current_map. There the TOP
    // instance IS the renderer (on Site Setup, rendering stays in the map
    // IFRAME and TOP is just a channel relay). Route is dynamic (SPA hash),
    // so this is a function, not a const.
    function isDataViewRoute() {
        try { return /#\/site\/\d+\/data_view\//.test((window.top || window).location.hash || ''); }
        catch (e) { return /#\/site\/\d+\/data_view\//.test(location.hash || ''); }
    }
    function rendersInThisFrame() {
        return CONTEXT === 'IFRAME' || (CONTEXT === 'TOP' && isDataViewRoute());
    }
    const FRAME_ID = `${CONTEXT}@${location.pathname}${location.search ? '?' + location.search.slice(0, 40) : ''}`;
    const TAG = `[AIM STYLER ${FRAME_ID}]`;
    // SCRIPT_VERSION moved UP here in v34.39 so the init log (which uses
    // it) doesn't hit a const TDZ. v34.38 had it declared after the log
    // line — broken on every load with "Cannot access 'SCRIPT_VERSION'
    // before initialization". See [[feedback-perf-shield-tdz-pattern]]
    // and [[feedback-always-update-memory-after-ship]] — any const
    // referenced from init must be declared at top of IIFE.
    // Bump this whenever the @version header changes — it's what the
    // control panel displays so you can verify which version is loaded.
    const SCRIPT_VERSION = '34.184';

    console.log(`${TAG} 🎨 Initializing v${SCRIPT_VERSION}...`);

    const stateChannel = new BroadcastChannel(CHANNEL_NAME);
    stateChannel.onmessage = (event) => {
        const d = event.data || {};
        if (d.action === "TOGGLE") setActiveState(d.state);
        // (v34.137: the ASSET_EQUIP schema-sync broadcast is gone — the
        // per-equipment checkboxes it kept in sync were replaced by the
        // 🎨 Asset Styles rule editor, which lives only in the render frame.)
        else if (d.action === "RRC_OPERATORS") applyRrcOperatorsFromBroadcast(d);
        // v34.134: Site Setup Tools' ✏ Fast FP Draw asks for the live fp.*
        // buffer settings so its draw-time preview bands match the real FP
        // treatment exactly (GM storage is per-script — this is the bridge).
        else if (d.action === "FP_BUFFER_REQUEST") broadcastFpBufferSettings();
        // v34.141: Site Setup Tools' 📄 Airspace Survey asks for the FAA
        // sectional overlay ON just long enough to screenshot the map, then
        // OFF again — without touching the user's faachart.show toggle.
        else if (d.action === "CHART_PREVIEW") handleChartPreview(d);
        // v34.142: same idea for the base layer — Esri World Imagery under the
        // survey's setup/overview shots regardless of the user's basemap pick.
        else if (d.action === "BASEMAP_PREVIEW") handleBasemapPreview(d);
    };
    function handleBasemapPreview(d) {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;   // not the map frame
        let present = false;
        try {
            const want = String(d.source || 'esri');
            if (d.on) {
                if (toggleState['basemap.enabled'] !== false && String(toggleState['basemap.source'] || 'percepto') === want && _aimBasemapLayer) {
                    present = true;                                  // user already on that basemap
                } else if (_aimBasemapPreviewLayer) {
                    present = true;
                } else {
                    const spec = BASEMAP_SOURCES[want] || BASEMAP_SOURCES.esri;
                    const layer = makeAimTileLayer(spec.url, { maxNativeZoom: spec.maxNative, maxZoom: 23, zIndex: 1, attribution: spec.attribution });
                    if (layer) {
                        map.addLayer(layer); _aimBasemapPreviewLayer = layer; basemapPreviewActive = true; present = true;
                        try { applyMapBackgroundVisibility(); } catch (e) {}
                    }
                    console.log(`${TAG} basemap preview ${present ? `ON (${want}, survey capture)` : 'unavailable'}`);
                }
            } else if (_aimBasemapPreviewLayer) {
                try { map.removeLayer(_aimBasemapPreviewLayer); } catch (e) {}
                _aimBasemapPreviewLayer = null; basemapPreviewActive = false;
                try { applyMapBackgroundVisibility(); } catch (e) {}
                console.log(`${TAG} basemap preview OFF`);
            }
        } catch (e) { console.warn(`${TAG} basemap preview failed:`, e); }
        try { stateChannel.postMessage({ action: 'BASEMAP_PREVIEW_ACK', on: !!d.on, present }); } catch (e) {}
    }
    // Temporary FAA chart layer for the Airspace Survey capture (#280).
    // No-op when the user already has the chart on. Only the frame that
    // owns a map answers, with CHART_PREVIEW_ACK {on, present}.
    let _aimChartPreviewLayer = null;
    function handleChartPreview(d) {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;   // not the map frame
        let present = false;
        try {
            if (d.on) {
                if (toggleState['faachart.show'] === true && _aimChartLayer) {
                    present = true;                                  // user's own chart is up
                } else if (_aimChartPreviewLayer) {
                    present = true;
                } else {
                    const spec = _FAA_CHART_SOURCES.sectional;
                    const layer = makeAimTileLayer(spec.url, {
                        opacity: Number(d.opacity) > 0 ? Number(d.opacity) : 0.7,
                        minNativeZoom: spec.minNativeZoom, maxNativeZoom: spec.maxNativeZoom,
                        maxZoom: 23, zIndex: 9990, attribution: 'FAA AIS',
                    });
                    if (layer) { map.addLayer(layer); _aimChartPreviewLayer = layer; present = true; }
                    console.log(`${TAG} FAA chart preview ${present ? 'ON (survey capture)' : 'unavailable'}`);
                }
            } else if (_aimChartPreviewLayer) {
                try { map.removeLayer(_aimChartPreviewLayer); } catch (e) {}
                _aimChartPreviewLayer = null;
                console.log(`${TAG} FAA chart preview OFF`);
            }
        } catch (e) { console.warn(`${TAG} chart preview failed:`, e); }
        try { stateChannel.postMessage({ action: 'CHART_PREVIEW_ACK', on: !!d.on, present }); } catch (e) {}
    }
    // Answer FP_BUFFER_REQUEST + re-broadcast whenever an fp.* toggle changes,
    // so a consumer's cached copy stays live while the user tweaks the card.
    function broadcastFpBufferSettings() {
        try {
            const num = (k, fb) => { const v = Number(toggleState[k]); return isNaN(v) ? fb : v; };
            stateChannel.postMessage({
                action: 'FP_BUFFER_SETTINGS',
                settings: {
                    buffer40: toggleState['fp.buffer'] !== false,
                    distance40: num('fp.distance', 40),
                    color40: toggleState['fp.color'] || '#1ca0de',
                    opacity40: num('fp.opacity', 0.5),
                    band65: toggleState['fp.65ft-band'] !== false,
                    distance65: num('fp.65ft-distance', 65),
                    color65: toggleState['fp.65ft-color'] || toggleState['fp.color'] || '#1ca0de',
                    opacity65: num('fp.65ft-opacity', 0.225),
                },
            });
        } catch (e) { console.warn(`${TAG} FP buffer settings broadcast failed:`, e); }
    }

    // --- AIM Control Panel integration ---
    // Registers with AIM_Control_Panel.js for centralized toggle/hotkey UI.
    // Backwards-compatible: if the control panel isn't loaded, the script still
    // works on its own with Shift+O.
    const CONTROL_CHANNEL_NAME = 'AIM_CONTROL_CHANNEL';
    const SCRIPT_ID = 'aim-styler';

    // --- Server model (v34.120). Prod and QA are separate databases: the
    // same numeric site ID is two different sites, so per-site KML files
    // and GM-persisted per-site state are env-namespaced (QA = qa-<id>).
    // GM storage is shared across origins — never key it by bare site ID.
    const IS_QA = location.hostname === 'qa.percepto.app' || location.hostname.endsWith('.qa.percepto.app');
    function envSiteKey(sid) { return IS_QA ? `qa-${sid}` : String(sid); }
    // GM keys that embed a site id get the same env prefix.
    function gmEnvKey(key) { return IS_QA ? `qa-${key}` : key; }
    // Data-repo KML base name for a site. On QA the "qa-prod-kmls" toggle
    // can point reads at the PROD twin's files (same numeric ID) — for
    // sites cloned from prod where the real-world lines are identical.
    function kmlSiteBase(siteID) {
        if (!IS_QA) return String(siteID);
        return toggleState['qa-prod-kmls'] === true ? String(siteID) : `qa-${siteID}`;
    }
    // While QA is viewing PROD's KMLs, every write path (commit / split /
    // create) is blocked so QA edits can never land in prod's files.
    function kmlWritesBlocked() {
        if (IS_QA && toggleState['qa-prod-kmls'] === true) {
            showKMLToast('QA is viewing PROD\'s KMLs (read-only). Turn off "Use PROD power-line KMLs" to edit QA\'s own files.', 8000);
            return true;
        }
        return false;
    }
    // Schema: each category owns its own sub-toggles (shielding, edit-mode,
    // hide-native, force-thickness). No global masters for those — each
    // category controls what applies to itself. Shielding's visual styling
    // (color/opacity/distance) lives in Advanced as a shared knob since
    // toggles in different categories share the same shielding appearance.
    // --- Asset state styling (v34.70) ---
    // Assets render as white SVG polygons that carry NO state info. Their
    // state (Normal / Empty / Unshielded / Unreachable / HY / Inactive) lives
    // in /map_objects — derived from the asset's subtype (custom.poi_type_str,
    // the text after " - ", e.g. "battery - empty") plus the is_unshielded
    // flag. When "Color assets by state" is on we fetch the entity list once
    // per site, geometry-match each white path to its asset (point-in-polygon
    // on the path centroid), tag it data-aim-asset-state, and style it
    // per-state instead of with the single uniform white-asset look.
    const ASSET_STATE_ORDER = ['Normal', 'Empty', 'Unshielded', 'Unreachable', 'HY', 'Inactive'];
    const ASSET_STATE_DEFAULTS = {
        // Normal = the build-to-it good state — pink, solid, with a subtle
        // fill so healthy assets pop against the dashed problem states.
        'Normal':      { color: '#ff5fb0', width: 10, dashed: false, fill: true,  fillColor: '#ff5fb0', opacity: 0.25 },
        'Empty':       { color: '#cfcfcf', width: 10, dashed: true,  fill: false, fillColor: '#cfcfcf', opacity: 0.25 },
        'Unshielded':  { color: '#ff5722', width: 10, dashed: true,  fill: false, fillColor: '#ff5722', opacity: 0.25 },
        'Unreachable': { color: '#ffffff', width: 10, dashed: true,  fill: false, fillColor: '#ffffff', opacity: 0.25 },
        'HY':          { color: '#22d3ee', width: 10, dashed: false, fill: false, fillColor: '#22d3ee', opacity: 0.25 },
        'Inactive':    { color: '#ffa040', width: 10, dashed: true,  fill: false, fillColor: '#ffa040', opacity: 0.25 },
    };
    // Used for any state we discover at runtime that isn't in the fixed list
    // above (e.g. midstream / T&D taxonomies) — gray dashed, no panel row.
    const ASSET_STATE_FALLBACK = { color: '#9aa0a6', width: 10, dashed: true, fill: false, fillColor: '#9aa0a6', opacity: 0.25 };
    const stateSlug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const MAP_OBJECTS_URL = '/map_objects/?getPoiMapObjectsAsList=true&site_id=';
    // v34.137 (#252): the old per-state CP rows (astate.*) and dynamic
    // per-equipment show/hide checkboxes (aeq.*) are replaced by the 🎨 Asset
    // Styles editor — a rule/preset system (match by state, equipment type,
    // or asset name; full style control incl. hide) with per-client presets
    // that auto-select from the site name. The by-state toggle id is kept so
    // existing on/off customizations survive the upgrade.
    function buildAssetStateToggles() {
        return [
            { type: 'header', label: 'Custom asset styles' },
            { id: 'asset.by-state', label: 'Custom asset styles (rules & presets)', type: 'boolean', default: false },
            { id: 'asset-styles-editor', label: '🎨 Edit styles & presets', type: 'button', action: 'asset-styles-editor' },
            // Asset state/equipment is cached per site at load; after editing an
            // asset in Percepto this re-fetches so its color/visibility updates.
            { id: 'asset-refresh', label: '↻ Refresh asset data (after edits)', type: 'button', action: 'refresh-asset-data' },
        ];
    }

    // Duster-relevant USDA CDL classes: [code, name, official-color hex].
    // Declared ABOVE the TOGGLES schema — it generates the per-crop
    // visibility/color rows in the Crops section.
    const CDL_DUSTED = [
        [1,  'Corn',         '#ffd300'],
        [2,  'Cotton',       '#ff2626'],
        [3,  'Rice',         '#00a8e2'],
        [4,  'Sorghum',      '#ff9e0b'],
        [5,  'Soybeans',     '#267000'],
        [6,  'Sunflower',    '#ffff00'],
        [10, 'Peanuts',      '#70a600'],
        [21, 'Barley',       '#e2007c'],
        [22, 'Durum Wheat',  '#89622d'],
        [23, 'Spring Wheat', '#d8b56b'],
        [24, 'Winter Wheat', '#a57000'],
        [28, 'Oats',         '#a05989'],
        [36, 'Alfalfa',      '#ffa6e2'],
        [41, 'Sugarbeets',   '#a800e2'],
        [42, 'Dry Beans',    '#a60000'],
        [43, 'Potatoes',     '#702600'],
    ];
    const TOGGLES = [
        { id: 'master', label: 'Show all overlays', type: 'boolean', default: true, master: true },
        // QA-only: read the prod twin's KML files (write paths lock while on).
        ...(IS_QA ? [{ id: 'qa-prod-kmls', label: 'QA: use PROD power-line KMLs (same site #, read-only)', type: 'boolean', default: false }] : []),
        {
            type: 'category',
            id: 'fp-cat',
            label: 'Flight Path',
            meta: '(blue)',
            master: { id: 'fp.show', default: true },
            children: [
                { id: 'fp.buffer', label: 'Show buffer', type: 'boolean', default: true },
                { id: 'fp.distance', label: 'Buffer distance', type: 'number',
                  min: 5, max: 500, step: 1, default: 40, unit: 'ft' },
                { id: 'fp.color', label: '40ft buffer color', type: 'color', default: '#1ca0de' },
                { id: 'fp.opacity', label: '40ft buffer opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.5, unit: 'fill' },
                { id: 'fp.line-color', label: 'Line color (override)', type: 'color', default: '#1ca0de' },
                { id: 'fp.line-opacity', label: 'Line opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 1, unit: 'fill' },
                { id: 'fp.65ft-band', label: 'Show 65ft outer band', type: 'boolean', default: true },
                { id: 'fp.65ft-distance', label: '65ft band distance', type: 'number',
                  min: 5, max: 500, step: 1, default: 65, unit: 'ft' },
                { id: 'fp.65ft-color', label: '65ft band color', type: 'color', default: '#1ca0de' },
                { id: 'fp.65ft-opacity', label: '65ft band opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.225, unit: 'fill' },
                { id: 'fp.show-vertices', label: 'Show flight-path vertex dots', type: 'boolean', default: false },
                { id: 'fp.vertex-color', label: 'Vertex dot color', type: 'color', default: '#1ca0de' },
                { id: 'fp.vertex-size', label: 'Vertex dot size', type: 'number',
                  min: 2, max: 20, step: 1, default: 10, unit: 'px' },
                { id: 'fp.force-thickness', label: 'Force line thickness', type: 'boolean', default: true },
                { id: 'fp.shielding', label: 'Show shielding (200ft)', type: 'boolean', default: false },
                { id: 'fp.violations', label: 'Flag violations (assets within Xft of main line)', type: 'boolean', default: true },
                { id: 'fp.violation-distance', label: 'Violation distance', type: 'number',
                  min: 1, max: 100, step: 1, default: 15, unit: 'ft' },
                { id: 'fp.hide-native', label: 'Hide native (blue gradient / dashed FP)', type: 'boolean', default: true },
                // v34.172: pilots want the native dashed line (validated vs not) without the gradient.
                { id: 'fp.keep-dashed', label: 'Keep native dashed line (shows validated / unvalidated)', type: 'boolean', default: false },
            ],
        },
        {
            type: 'category',
            id: 'ffz-cat',
            label: 'Free Fly Zone',
            meta: '(green)',
            master: { id: 'ffz.show', default: true },
            children: [
                { id: 'ffz.buffer', label: 'Show buffer', type: 'boolean', default: true },
                { id: 'ffz.distance', label: 'Buffer distance', type: 'number',
                  min: 5, max: 500, step: 1, default: 15, unit: 'ft' },
                { id: 'ffz.color', label: 'Buffer color', type: 'color', default: '#5fff5f' },
                { id: 'ffz.opacity', label: 'Buffer opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.4, unit: 'fill' },
                { id: 'ffz.line-color', label: 'Line color (override)', type: 'color', default: '#5fff5f' },
                { id: 'ffz.line-opacity', label: 'Line opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 1, unit: 'fill' },
                { id: 'ffz.force-thickness', label: 'Force line thickness', type: 'boolean', default: true },
                { id: 'ffz.edit-mode', label: 'Show in edit mode', type: 'boolean', default: true },
                { id: 'ffz.shielding', label: 'Show shielding (200ft)', type: 'boolean', default: false },
                { id: 'ffz.violations', label: 'Flag violations (assets within Xft)', type: 'boolean', default: true },
                { id: 'ffz.violation-distance', label: 'Violation distance', type: 'number',
                  min: 1, max: 100, step: 1, default: 15, unit: 'ft' },
                { id: 'ffz.hide-native', label: 'Hide native (green / dashed FFZ)', type: 'boolean', default: true },
                { id: 'ffz.keep-dashed', label: 'Keep native dashed line (shows validated / unvalidated)', type: 'boolean', default: false },
            ],
        },
        {
            type: 'category',
            id: 'nfz-cat',
            label: 'No Fly Zone',
            meta: '(red)',
            master: { id: 'nfz.show', default: true },
            children: [
                { id: 'nfz.buffer', label: 'Show buffer', type: 'boolean', default: true },
                // 15 ft = the SOP NFZ separation distance (NFZ↔NFZ / NFZ↔FFZ),
                // so the ring visually answers "is anything too close".
                { id: 'nfz.distance', label: 'Buffer distance', type: 'number',
                  min: 5, max: 500, step: 1, default: 15, unit: 'ft' },
                { id: 'nfz.color', label: 'Buffer color', type: 'color', default: '#ff5555' },
                { id: 'nfz.opacity', label: 'Buffer opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.4, unit: 'fill' },
                { id: 'nfz.line-color', label: 'Line color (override)', type: 'color', default: '#ff5555' },
                { id: 'nfz.line-opacity', label: 'Line opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 1, unit: 'fill' },
                { id: 'nfz.force-thickness', label: 'Force line thickness', type: 'boolean', default: true },
                // Fill override is opt-in — off means the host app's native
                // NFZ fill is left completely untouched.
                { id: 'nfz.fill', label: 'Override fill', type: 'boolean', default: false },
                { id: 'nfz.fill-color', label: 'Fill color', type: 'color', default: '#ff5555' },
                { id: 'nfz.fill-opacity', label: 'Fill opacity', type: 'number',
                  min: 0, max: 1, step: 0.05, default: 0.15, unit: 'fill' },
            ],
        },
        {
            type: 'category',
            id: 'asset-cat',
            label: 'Assets',
            meta: '(white)',
            master: { id: 'asset.show', default: true },
            children: [
                { id: 'asset.buffer', label: 'Show buffer', type: 'boolean', default: true },
                { id: 'asset.distance', label: 'Buffer distance', type: 'number',
                  min: 5, max: 500, step: 1, default: 15, unit: 'ft' },
                { id: 'asset.color', label: 'Buffer color', type: 'color', default: '#ffffff' },
                { id: 'asset.opacity', label: 'Buffer opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.4, unit: 'fill' },
                { id: 'asset.line-color', label: 'Line color (override)', type: 'color', default: '#ffffff' },
                { id: 'asset.line-opacity', label: 'Line opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 1, unit: 'fill' },
                { id: 'asset.fill', label: 'Show asset fill', type: 'boolean', default: true },
                { id: 'asset.fill-color', label: 'Fill color', type: 'color', default: '#ffffff' },
                { id: 'asset.fill-opacity', label: 'Fill opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 1, unit: 'fill' },
                { id: 'asset.force-thickness', label: 'Force line thickness', type: 'boolean', default: true },
                { id: 'asset.edit-mode', label: 'Show in edit mode', type: 'boolean', default: true },
                { id: 'asset.locked', label: 'Lock assets (Shift+click to interact)', type: 'boolean', default: false },
                { id: 'asset.cov-header', label: '📅 Coverage colours (SLA tiers — data from Mission Bank Tools)', type: 'header' },
                { id: 'asset.coverage', label: 'Coverage colours: ring = tier, fill = status', type: 'boolean', default: false },
                { id: 'asset.cov-legend', label: 'Show coverage legend on the map', type: 'boolean', default: true },
                { id: 'asset.cov-p1', label: 'P1 ring', type: 'color', default: '#ff4d4d' },
                { id: 'asset.cov-p2', label: 'P2 ring', type: 'color', default: '#ff9f1c' },
                { id: 'asset.cov-p3', label: 'P3 ring', type: 'color', default: '#ffe66d' },
                { id: 'asset.cov-none', label: 'Untiered ring', type: 'color', default: '#8a8f98' },
                { id: 'asset.cov-ok', label: 'OK fill', type: 'color', default: '#39ff14' },
                { id: 'asset.cov-due', label: 'Due / behind fill', type: 'color', default: '#ffb300' },
                { id: 'asset.cov-over', label: 'Overdue fill (pulses)', type: 'color', default: '#ff3b3b' },
                { id: 'asset.cov-never', label: 'Never flown fill', type: 'color', default: '#7a0b0b' },
                { id: 'asset.cov-fill-opacity', label: 'Coverage fill opacity', type: 'number', min: 0.05, max: 1, step: 0.05, default: 0.35, unit: 'fill' },
                ...buildAssetStateToggles(),
            ],
        },
        {
            type: 'category',
            id: 'altitude-cat',
            label: 'Altitude markers',
            meta: '(purple)',
            master: { id: 'altitude.show', default: true },
            children: [
                { id: 'altitude.shield', label: 'Show shield circle', type: 'boolean', default: true },
                { id: 'altitude.distance', label: 'Distance multiplier', type: 'number',
                  min: 0.5, max: 3, step: 0.1, default: 1.0, unit: '× 200ft' },
                { id: 'altitude.color', label: 'Color', type: 'color', default: '#8a2be2' },
                { id: 'altitude.opacity', label: 'Opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.15, unit: 'fill' },
            ],
        },
        {
            type: 'category',
            id: 'distro-cat',
            label: 'Distribution lines',
            meta: '(yellow — KML)',
            master: { id: 'distro.show', default: true },
            children: [
                { id: 'distro.outline', label: 'Show outlines', type: 'boolean', default: true },
                { id: 'distro.color', label: 'Outline color', type: 'color', default: '#ffd700' },
                { id: 'distro.opacity', label: 'Outline opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.9, unit: 'fill' },
                { id: 'distro.thickness', label: 'Outline thickness', type: 'number',
                  min: 1, max: 12, step: 1, default: 3, unit: 'px' },
                { type: 'header', label: 'Edit mode' },
                { id: 'distro.edit-mode', label: 'Enable right-click actions', type: 'boolean', default: false },
                { id: 'distro.show-hidden', label: 'Show my hidden lines (dashed)', type: 'boolean', default: false },
                { id: 'distro.hidden-color', label: 'Hidden color', type: 'color', default: '#888888' },
                { id: 'distro-clear-hides', label: 'Clear all my local hides', type: 'button', action: 'clear-hides-distro' },
                { id: 'distro-unhide-file', label: 'Unhide all file-hidden lines', type: 'button', action: 'unhide-file-distro' },
                { type: 'header', label: 'Pending commits to GitHub' },
                { id: 'distro-add-new', label: 'Add new line (draw on map)', type: 'button', action: 'add-new-distro' },
                { id: 'distro-commit', label: 'Commit pending changes', type: 'button', action: 'commit-distro' },
                { id: 'distro-discard-commits', label: 'Discard pending commits', type: 'button', action: 'discard-commits-distro' },
                { type: 'header', label: 'KML data tools' },
                { id: 'distro-split', label: 'Split multi-segment lines (one-time)', type: 'button', action: 'split-distro' },
            ],
        },
        {
            type: 'category',
            id: 'trans-cat',
            label: 'Transmission lines',
            meta: '(red — KML · taller / more hazardous)',
            master: { id: 'trans.show', default: true },
            children: [
                { id: 'trans.outline', label: 'Show outlines', type: 'boolean', default: true },
                { id: 'trans.color', label: 'Outline color', type: 'color', default: '#ff3030' },
                { id: 'trans.opacity', label: 'Outline opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.9, unit: 'fill' },
                { id: 'trans.thickness', label: 'Outline thickness', type: 'number',
                  min: 1, max: 12, step: 1, default: 4, unit: 'px' },
                { type: 'header', label: 'Edit mode' },
                { id: 'trans.edit-mode', label: 'Enable right-click actions', type: 'boolean', default: false },
                { id: 'trans.show-hidden', label: 'Show my hidden lines (dashed)', type: 'boolean', default: false },
                { id: 'trans.hidden-color', label: 'Hidden color', type: 'color', default: '#888888' },
                { id: 'trans-clear-hides', label: 'Clear all my local hides', type: 'button', action: 'clear-hides-trans' },
                { id: 'trans-unhide-file', label: 'Unhide all file-hidden lines', type: 'button', action: 'unhide-file-trans' },
                { type: 'header', label: 'Pending commits to GitHub' },
                { id: 'trans-add-new', label: 'Add new line (draw on map)', type: 'button', action: 'add-new-trans' },
                { id: 'trans-commit', label: 'Commit pending changes', type: 'button', action: 'commit-trans' },
                { id: 'trans-discard-commits', label: 'Discard pending commits', type: 'button', action: 'discard-commits-trans' },
                { type: 'header', label: 'KML data tools' },
                { id: 'trans-split', label: 'Split multi-segment lines (one-time)', type: 'button', action: 'split-trans' },
                { id: 'trans-seed-hifld', label: 'Seed lines from HIFLD (federal data)', type: 'button', action: 'seed-hifld-trans' },
            ],
        },
        {
            // v34.126: third KML layer — PROPOSED routes (planned, not yet
            // built). Supports both paths (LineString) and polygons
            // (Polygon w/ fill). Deliberately EXCLUDED from shielding math
            // (Coverage Validator / Asset Shielding Check) — a proposed
            // route is not real infrastructure. See SHIELDING_TYPES.
            type: 'category',
            id: 'route-cat',
            label: 'Proposed routes',
            meta: '(orange — KML · planned, NOT shielding)',
            master: { id: 'route.show', default: true },
            children: [
                { id: 'route.outline', label: 'Show routes', type: 'boolean', default: true },
                { id: 'route.color', label: 'Color', type: 'color', default: '#ff9100' },
                { id: 'route.opacity', label: 'Line opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.9, unit: 'fill' },
                { id: 'route.thickness', label: 'Line thickness', type: 'number',
                  min: 1, max: 12, step: 1, default: 4, unit: 'px' },
                { id: 'route.fill', label: 'Fill polygons', type: 'boolean', default: true },
                { id: 'route.fill-opacity', label: 'Fill opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.25, unit: 'fill' },
                { id: 'route.buffer', label: 'FP/FFZ-style buffers (uses those cards’ settings)', type: 'boolean', default: true },
                { type: 'header', label: 'Edit mode' },
                { id: 'route.edit-mode', label: 'Enable right-click actions', type: 'boolean', default: false },
                { id: 'route.show-hidden', label: 'Show my hidden routes (dashed)', type: 'boolean', default: false },
                { id: 'route.hidden-color', label: 'Hidden color', type: 'color', default: '#888888' },
                { id: 'route-clear-hides', label: 'Clear all my local hides', type: 'button', action: 'clear-hides-route' },
                { id: 'route-unhide-file', label: 'Unhide all file-hidden routes', type: 'button', action: 'unhide-file-route' },
                { type: 'header', label: 'Pending commits to GitHub' },
                { id: 'route-add-new', label: 'Add new path (draw on map)', type: 'button', action: 'add-new-route' },
                { id: 'route-add-new-polygon', label: 'Add new polygon (draw on map)', type: 'button', action: 'add-new-route-polygon' },
                { id: 'route-commit', label: 'Commit pending changes', type: 'button', action: 'commit-route' },
                { id: 'route-discard-commits', label: 'Discard pending commits', type: 'button', action: 'discard-commits-route' },
                { type: 'header', label: 'KML data tools' },
                { id: 'route-split', label: 'Split multi-segment lines (one-time)', type: 'button', action: 'split-route' },
            ],
        },
        {
            type: 'category',
            id: 'ortho-cat',
            label: 'Orthomosaic',
            meta: '(brightness)',
            master: { id: 'ortho.show', default: true },
            children: [
                { id: 'ortho.brightness', label: 'Brightness', type: 'number',
                  min: 0.2, max: 1.0, step: 0.05, default: 1.0, unit: '×' },
            ],
        },
        {
            // FAA aeronautical chart overlay — renders the FAA AIS's own
            // ArcGIS-hosted chart tiles (auto-updated on the official 56-day
            // chart cycle, no maintenance on our side) as a translucent tile
            // layer above the basemap/orthos but below every vector pane.
            // Sectional tiles exist z8–12, Terminal (TAC) z10–12 and only
            // around Class B cities; min/maxNativeZoom scales them outside
            // that band (blurry at pad zoom — inherent to a 1:500k chart).
            type: 'category',
            id: 'faachart-cat',
            label: 'FAA Airspace Charts',
            meta: '(VFR sectional overlay)',
            master: { id: 'faachart.show', default: false },
            children: [
                { id: 'faachart.source', label: 'Chart', type: 'select',
                  options: [
                      { value: 'sectional', label: 'VFR Sectional' },
                      { value: 'terminal', label: 'Terminal Area (Class B areas only)' },
                  ],
                  default: 'sectional' },
                { id: 'faachart.opacity', label: 'Opacity', type: 'number',
                  min: 0.1, max: 1, step: 0.05, default: 0.55, unit: 'fill' },
                // Vector airspace boundaries (v34.89) — Class B/C/D/E polygons
                // from the FAA Class_Airspace FeatureServer, drawn sharp at any
                // zoom (the raster chart blurs past z12). OFF by default: it
                // costs one FAA query per map area, zero when off.
                { id: 'faachart.vectors', label: 'Airspace boundaries (vector, sharp at any zoom)', type: 'boolean', default: false },
            ],
        },
        {
            // 📶 Cell coverage (v34.143, #287) — FCC Broadband Data
            // Collection mobile coverage hexes (carrier-reported minimum
            // signal, dBm) read live from Esri Living Atlas's public summary
            // of the National Broadband Map. Modeled ground-level coverage,
            // not a measurement — see the CELL_* block for the caveats.
            type: 'category',
            id: 'cell-cat',
            label: '📶 Cell coverage (FCC)',
            meta: '(carrier-modeled signal · hexes ~0.2 mi across)',
            master: { id: 'cell.show', default: false },
            children: [
                { id: 'cell.carrier', label: 'Carrier', type: 'select',
                  options: [
                      { value: 'best', label: 'Best of AT&T / Verizon / T-Mobile' },
                      { value: 'att', label: 'AT&T' },
                      { value: 'vz', label: 'Verizon' },
                      { value: 'tm', label: 'T-Mobile' },
                  ],
                  default: 'best' },
                { id: 'cell.tech', label: 'Technology', type: 'select',
                  options: [
                      { value: 'lte', label: '4G LTE (5/1 Mbps)' },
                      { value: 'nr7', label: '5G NR (7/1 Mbps)' },
                      { value: 'nr35', label: '5G NR (35/3 Mbps)' },
                  ],
                  default: 'lte' },
                { id: 'cell.opacity', label: 'Fill opacity', type: 'number',
                  min: 0.05, max: 0.9, step: 0.05, default: 0.35, unit: 'fill' },
                { id: 'cell.marginMi', label: 'Fetch around site', type: 'number',
                  min: 0.25, max: 5, step: 0.25, default: 1, unit: 'mi' },
                { id: 'cell.outline', label: 'Hex outlines', type: 'boolean', default: false },
                { id: 'cell.hover', label: 'Hover readout (all carriers)', type: 'boolean', default: true },
                { id: 'cell.legend', label: 'Legend', type: 'boolean', default: true },
                { id: 'cell-refresh', label: 'Re-fetch FCC data for this site', type: 'button', action: 'cell-refresh' },
                // 📡 Tower dots (v34.146) — OpenCelliD crowd-sourced cell
                // positions, one dot per tower (sectors clustered), colored by
                // carrier. Needs a free OpenCelliD API key (opencellid.org →
                // register); CC BY-SA 4.0, credited in the legend.
                // 🏗 FCC registered towers (v34.149) — the FCC Antenna Structure Registration database
                // (surveyed positions, height, built date, owner) pre-built into 1° grid files in the data
                // repo by ShortKeys/AIM_FCC_ASR_Build.py. Registration is only required for structures
                // over ~200 ft or near airports, so this is the MACRO towers; rooftops/small cells live
                // in the OpenCelliD dots below. Fetch = data repo (PAT), no third party.
                { type: 'header', label: '🏗 FCC registered towers (height · built · owner)' },
                { id: 'cell.asr', label: 'Registered towers (white squares)', type: 'boolean', default: false },
                { id: 'cell.asrLabels', label: 'Height labels', type: 'boolean', default: false },
                { type: 'header', label: '📡 Cell towers (OpenCelliD — free key needed)' },
                { id: 'cell.towers', label: 'Tower dots', type: 'boolean', default: false },
                { id: 'cell.towersCarrierOnly', label: 'Only the selected carrier', type: 'boolean', default: false },
                { id: 'cell-towers-key', label: 'Set / clear OpenCelliD API key…', type: 'button', action: 'cell-towers-key' },
                { id: 'cell-towers-gm', label: '📌 Towers → General Markers (via Site Setup Tools)', type: 'button', action: 'cell-towers-gm' },
                { id: 'cell-towers-kml', label: '📤 Download towers as KML', type: 'button', action: 'cell-towers-kml' },
            ],
        },
        {
            // Basemap switcher (v34.108) — swap Percepto's HERE base for
            // fresher/legal alternatives: Esri World Imagery (usually the
            // most current satellite in oil country), USGS NAIP aerials
            // (public domain), OSM streets, Esri dark/light gray canvas, or
            // a custom XYZ template (your key, your terms). Google's
            // scrape endpoint is deliberately NOT a preset (ToS).
            type: 'category',
            id: 'basemap-cat',
            label: 'Basemap',
            meta: '(satellite · map · dark mode)',
            master: { id: 'basemap.enabled', default: true },
            children: [
                { id: 'basemap.source', label: 'Base layer', type: 'select',
                  options: [
                      { value: 'percepto', label: 'Percepto default (HERE)' },
                      { value: 'esri', label: 'Esri World Imagery (fresher satellite)' },
                      { value: 'usgs', label: 'USGS NAIP aerial (public domain)' },
                      { value: 'carto-dark', label: '🌙 Dark map (Esri)' },
                      { value: 'carto-light', label: 'Light map (Esri)' },
                      { value: 'osm', label: 'OpenStreetMap' },
                      { value: 'custom', label: 'Custom tile URL…' },
                  ],
                  default: 'percepto' },
                { id: 'basemap-set-custom', label: 'Set custom tile URL (XYZ template)', type: 'button', action: 'basemap-set-custom' },
            ],
        },
        {
            // Terrain overlay (v34.111) — USGS 3DEP elevation rendered
            // per-VIEW (not per-tile): "Color by elevation" uses a
            // dynamic-range stretch so the ramp normalizes to the CURRENT
            // VIEW's own min/max — real high/low color coding even on
            // 30 ft of Permian relief (a national ramp reads flat there).
            // Contours (2/5/10 ft) / slope / hillshade for other reads.
            type: 'category',
            id: 'terrain-cat',
            label: 'Terrain (USGS 3DEP)',
            meta: '(color-coded high/low · contours · slope)',
            master: { id: 'terrain.show', default: false },
            children: [
                { id: 'terrain.mode', label: 'Mode', type: 'select',
                  options: [
                      { value: 'local-color', label: 'Color by elevation (site high/low)' },
                      { value: 'contour2', label: 'Contours — 2 ft' },
                      { value: 'contour5', label: 'Contours — 5 ft' },
                      { value: 'contour10', label: 'Contours — 10 ft' },
                      { value: 'slope', label: 'Slope map' },
                      { value: 'hillshade', label: 'Hillshade (multidirectional)' },
                  ],
                  default: 'local-color' },
                { id: 'terrain.radiusMi', label: 'Render around site', type: 'number',
                  min: 0.25, max: 5, step: 0.25, default: 1, unit: 'mi' },
                { id: 'terrain.opacity', label: 'Opacity', type: 'number',
                  min: 0.1, max: 1, step: 0.05, default: 0.6, unit: 'fill' },
                { type: 'header', label: 'Elevation colors (low → mid → high)' },
                { id: 'terrain.colLow', label: 'Low ground', type: 'color', default: '#2e8b57' },
                { id: 'terrain.colMid', label: 'Mid', type: 'color', default: '#ffe08a' },
                { id: 'terrain.colHigh', label: 'High ground', type: 'color', default: '#ffffff' },
            ],
        },
        {
            // USDA Cropland Data Layer overlay (v34.91) — where the crops
            // are is where the CROP DUSTERS are. Dusted-crops mode renders
            // only duster-relevant classes (cotton/sorghum/wheat/corn/…)
            // via a server-side Remap→Colormap rule, everything else
            // transparent. 10 m resolution from the 2024 CDL onward.
            type: 'category',
            id: 'crops-cat',
            label: 'Crops',
            meta: '(USDA CDL · where the crop dusters are)',
            master: { id: 'crops.show', default: false },
            children: [
                { id: 'crops.mode', label: 'Show', type: 'select',
                  options: [
                      { value: 'dusted', label: 'Dusted crops only' },
                      { value: 'all', label: 'All land cover (raw CDL)' },
                  ],
                  default: 'dusted' },
                // Layer-wide opacity: the CDL colormap is per-class RGB only,
                // so per-crop opacity isn't possible server-side.
                { id: 'crops.opacity', label: 'Opacity (whole layer)', type: 'number',
                  min: 0.1, max: 1, step: 0.05, default: 0.7, unit: 'fill' },
                { type: 'header', label: 'Per-crop visibility & color' },
                ...CDL_DUSTED.flatMap(([code, name, hex]) => [
                    { id: `crop.${code}.show`, label: name, type: 'boolean', default: true },
                    { id: `crop.${code}.color`, label: `${name} color`, type: 'color', default: hex },
                ]),
            ],
        },
        {
            // Texas Railroad Commission public GIS (v34.93) — the state's
            // own well + pipeline records drawn over the pads. Wells are
            // colored by RRC status (producing / plugged / injection /
            // permitted…), orphan wells get a purple ring, and hovering a
            // marker shows API + well number + status (click copies the
            // API). Fetches the current view only, and only at zoom ≥ 12
            // (the Permian has too many wells below that).
            type: 'category',
            id: 'rrc-cat',
            label: 'Oil & Gas (Texas RRC)',
            meta: '(wells · pipelines)',
            master: { id: 'rrc.show', default: false },
            children: [
                { id: 'rrc.bufferFt', label: 'Include wells within (of site bounds)', type: 'number', min: 0, max: 10560, step: 100, default: 500, unit: 'ft' },
                { id: 'rrc.baseRadiusMi', label: 'No Site Setup yet: fetch around base station', type: 'number', min: 0.5, max: 10, step: 0.5, default: 2, unit: 'mi' },
                { id: 'rrc.wells', label: 'Well locations (colored by status)', type: 'boolean', default: true },
                { id: 'rrc.padMode', label: 'One point per PAD (grouped wells)', type: 'boolean', default: true },
                { id: 'rrc.padClusterFt', label: 'Pad grouping distance', type: 'number', min: 50, max: 1000, step: 50, default: 250, unit: 'ft' },
                { id: 'rrc-scout-view', label: '🔭 Scout current view (fetch this area once)', type: 'button', action: 'rrc-scout-view' },
                { id: 'rrc-scout-clear', label: 'Back to site area only', type: 'button', action: 'rrc-scout-clear' },
                { id: 'rrc.orphans', label: '🟣 Mark orphan wells (purple ring)', type: 'boolean', default: true },
                { id: 'rrc.pipelines', label: 'RRC pipelines (mostly buried — same area)', type: 'boolean', default: false },
                // Per-status visibility doubles as the COLOR LEGEND. Defaults
                // = operational wells only (user spec 2026-07-02); plugged /
                // permitted / dry are one checkbox away.
                { type: 'header', label: 'Pad recon (assets ↔ wells)' },
                { id: 'rrc.matchFt', label: 'Asset ↔ well match distance', type: 'number', min: 50, max: 2000, step: 50, default: 300, unit: 'ft' },
                { id: 'rrc-recon', label: '📋 Pad recon report', type: 'button', action: 'rrc-recon' },
                { type: 'header', label: 'Well types (color legend)' },
                { id: 'rrc.st.oil', label: '🟢 Producing oil', type: 'boolean', default: true },
                { id: 'rrc.st.gas', label: '🟠 Gas', type: 'boolean', default: true },
                { id: 'rrc.st.inj', label: '🔵 Injection / disposal', type: 'boolean', default: true },
                { id: 'rrc.st.plugged', label: '⚫ Plugged (gray)', type: 'boolean', default: false },
                { id: 'rrc.st.permit', label: '🟡 Permitted / not drilled', type: 'boolean', default: false },
                { id: 'rrc.st.dry', label: '🟤 Dry hole', type: 'boolean', default: false },
                { id: 'rrc.st.other', label: '⚪ Other / unknown', type: 'boolean', default: true },
            ],
        },
        {
            // TX land-parcel ownership (v34.104) — statewide county-appraisal
            // parcels (TxGIO StratMap). Bulk query is disabled on the service;
            // point-IDENTIFY works, so this is a click tool: arm it, click any
            // graded pad, get the parcel boundary + owner/legal/acres/value.
            // Answers "whose land is this?" for pads with no well record.
            type: 'category',
            id: 'parcels-cat',
            label: 'Land Ownership (TX parcels)',
            meta: '(county appraisal data · click to identify)',
            master: { id: 'parcels.show', default: true },
            children: [
                { id: 'parcels-arm', label: '🏠 Identify land owner (click pads on the map)', type: 'button', action: 'parcels-arm' },
                { id: 'parcels-clear', label: 'Clear parcel outlines', type: 'button', action: 'parcels-clear' },
            ],
        },
        {
            // TX boundaries (v34.106) — RRC districts / counties / city
            // limits / the survey-abstract grid, all from the same RRC
            // MapServer the wells come from. The survey grid makes legal
            // descriptions ("SEC 25, BLK 38-T2S") findable land; city
            // limits matter for drone ordinances; districts frame every
            // RRC filing. Fetched per view area, OFF by default.
            type: 'category',
            id: 'bounds-cat',
            label: 'TX Boundaries',
            meta: '(districts · counties · cities · survey grid)',
            master: { id: 'bounds.show', default: false },
            children: [
                { id: 'bounds.districts', label: 'RRC districts (purple)', type: 'boolean', default: true },
                { id: 'bounds.counties', label: 'Counties (white dashed)', type: 'boolean', default: true },
                { id: 'bounds.cities', label: 'City limits (orange)', type: 'boolean', default: false },
                { id: 'bounds.surveys', label: 'Survey / abstract grid (zoom 13+, gray)', type: 'boolean', default: false },
            ],
        },
        {
            type: 'category',
            id: 'validator-cat',
            label: 'Coverage Validator',
            meta: '(on-demand · 200ft FAA rule)',
            master: { id: 'validator.show', default: true },
            children: [
                { id: 'validator.check-scope', label: 'Check', type: 'select',
                  options: [
                      { value: 'both', label: 'FFZs + Flight paths' },
                      { value: 'ffz', label: 'FFZs only' },
                      { value: 'fp', label: 'Flight paths only' },
                  ],
                  default: 'both' },
                { id: 'validator.distance', label: 'Required coverage', type: 'number',
                  min: 50, max: 500, step: 10, default: 200, unit: 'ft' },
                { id: 'validator.sample-spacing', label: 'Sample every', type: 'number',
                  min: 2, max: 50, step: 1, default: 10, unit: 'ft' },
                { id: 'validator-run', label: 'Run coverage check', type: 'button', action: 'run-validator' },
                { id: 'validator-clear', label: 'Clear pins', type: 'button', action: 'clear-validator' },
                { id: 'validator.show-dismissed', label: 'Show dismissed pins', type: 'boolean', default: false },
            ],
        },
        {
            // Independent of the FFZ/FP Coverage Validator above: this one
            // tests ASSETS. An asset is "shielded" if its centroid sits
            // within (power-line radius + asset radius) of any power-line
            // KML — default 200 + 200 = 400 ft. Assets beyond that get a
            // high-contrast pin (color configurable) so we know which ones the
            // SS Generator must build FFZs on. Power-line KMLs are the only
            // shielding source.
            type: 'category',
            id: 'asset-validator-cat',
            label: 'Asset Shielding Check',
            meta: '(on-demand · finds Unshielded assets)',
            master: { id: 'asset-validator.show', default: true },
            children: [
                { id: 'asset-validator.powerline-radius', label: 'Power-line radius', type: 'number',
                  min: 0, max: 1000, step: 10, default: 200, unit: 'ft' },
                { id: 'asset-validator.asset-radius', label: 'Asset radius', type: 'number',
                  min: 0, max: 1000, step: 10, default: 200, unit: 'ft' },
                { id: 'asset-validator.pin-color', label: 'Pin / ring color', type: 'color', default: '#ff1493' },
                { id: 'asset-validator.skip-unshielded', label: 'Skip already-Unshielded assets', type: 'boolean', default: true },
                { id: 'asset-validator-run', label: 'Run asset check', type: 'button', action: 'run-asset-validator' },
                { id: 'asset-validator-clear', label: 'Clear asset pins', type: 'button', action: 'clear-asset-validator' },
                { id: 'asset-validator.show-dismissed', label: 'Show dismissed pins', type: 'boolean', default: false },
            ],
        },
        {
            type: 'advanced',
            id: 'styler-advanced',
            label: 'Advanced',
            children: [
                { id: 'pause-while-moving', label: 'Hide outlines while the map moves (faster panning)', type: 'boolean', default: true },
                { id: 'line-thickness', label: 'Line thickness', type: 'number',
                  min: 1, max: 20, step: 1, default: 10, unit: 'px' },
                {
                    id: 'standard-ratio', label: 'Buffer scale reference', type: 'select',
                    options: [
                        { value: 1.2, label: 'Tight (~10ft)' },
                        { value: 1.8, label: 'Default (~15ft)' },
                        { value: 3.6, label: 'Medium (~30ft)' },
                        { value: 7.8, label: 'Wide (~65ft)' },
                    ],
                    default: 1.8,
                },
                // Shielding's visual styling — shared across FFZ.shielding and
                // FP.shielding so toggling shielding for both gets the same look.
                { id: 'shielding.color', label: 'Shielding color', type: 'color', default: '#ff8c00' },
                { id: 'shielding.opacity', label: 'Shielding opacity', type: 'number',
                  min: 0.05, max: 1, step: 0.05, default: 0.15, unit: 'fill' },
                { id: 'shielding.distance', label: 'Shielding distance', type: 'number',
                  min: 0.5, max: 3, step: 0.1, default: 1.0, unit: '× 200ft' },
            ],
        },
    ];
    const HOTKEYS = [
        { id: 'toggle-master', label: 'Toggle overlays', default: 'Shift+O' },
        { id: 'kick-styler', label: 'Kick styler (re-init when stuck)', default: 'Shift+K' },
    ];
    // Flatten advanced AND category groups so every leaf setting (and each
    // category's master checkbox) gets an entry in toggleState. Without this,
    // category children stay undefined at init — runUpdate then evaluates
    // wantXXX as falsy and renders nothing until the user manually toggles
    // every setting (which populates them one at a time via SET_TOGGLE).
    function flattenToggles(arr) {
        const out = [];
        (arr || []).forEach(t => {
            if (!t) return;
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
    const toggleState = {};
    flattenToggles(TOGGLES).forEach(t => { toggleState[t.id] = t.default; });
    let controlChannel = null;
    // True once we've received any message on the control channel — means the
    // panel is loaded and routing hotkeys for us. We then skip our own
    // keydown handler to avoid double-toggling.
    let controlPanelDetected = false;

    // --- Selectors ---
    const GREEN_BUFFER_SELECTOR = 'path.leaflet-interactive[stroke="var(--color-green)"][stroke-opacity="0.4"]';
    const SOLID_GREEN_SELECTOR = 'path.leaflet-interactive[stroke="var(--color-green)"][stroke-opacity="1"]';
    const WHITE_ASSET_SELECTOR = 'path.leaflet-interactive[stroke="#ffffff"]';
    const BLUE_FLIGHT_PATH_SELECTOR = 'path.leaflet-interactive[stroke="#1ca0de"][stroke-opacity="1"]';
    
    const ORIGINAL_BLUE_BUFFER_SELECTOR = 'path[stroke="#1ca0de"][stroke-opacity="0.4"]'; 
    const BLACK_DASHED_FP_SELECTOR = 'path[stroke="#000000"][stroke-dasharray="8 12"]'; 
    const BLACK_DASHED_FFZ_SELECTOR = 'path[stroke="#000000"][stroke-dasharray="5 15"]';

    const EDIT_MODE_SELECTOR = 'path.leaflet-interactive[stroke="#000000"][stroke-dasharray]';

    // v34.123 — Data View renders its entity boxes as Leaflet vectors in a
    // custom pane (.leaflet-app-custom-pane-pane) with this class. Their
    // stroke ATTRIBUTE is Leaflet-default #3388ff (the white look comes from
    // Percepto CSS), so the SS stroke-signature selectors can never match —
    // match by class instead. DV-only class → zero matches on Site Setup.
    const DV_ASSET_SELECTOR = 'path.app-poi-outside-of-data-map.leaflet-interactive';

    // v34.136 — NFZ (No Fly Zone). Stroke signature UNVERIFIED on a live map:
    // FFZ uses var(--color-green), so var(--color-red) is the likely twin, plus
    // the common literal reds as fallbacks. If none match while nfz.show is on,
    // runUpdate logs every distinct path signature ONCE so the real value can
    // be read straight off the console and added here.
    const NFZ_SOLID_SELECTOR = [
        'path.leaflet-interactive[stroke="var(--color-red)"][stroke-opacity="1"]',
        'path.leaflet-interactive[stroke="#ff0000"][stroke-opacity="1"]',
        'path.leaflet-interactive[stroke="red"][stroke-opacity="1"]',
    ].join(', ');

    // v34.172 — a white OPEN polyline is not an asset. Percepto draws the live
    // drone trail (and other tracks) as a white Polyline; the asset pipeline
    // matched it by stroke, recoloured it with the asset line colour and
    // re-did so on every redraw (pink, flashing). Asset polygons always close
    // with "z"; a bare "M0 0" (off-screen layer) is left to the old path.
    function isOpenWhiteLine(el) {
        const d = el.getAttribute('d') || '';
        return d.indexOf('L') !== -1 && !/z/i.test(d);
    }
    const ALL_TARGETS_SELECTOR = `${SOLID_GREEN_SELECTOR}, ${WHITE_ASSET_SELECTOR}, ${BLUE_FLIGHT_PATH_SELECTOR}, ${NFZ_SOLID_SELECTOR}, ${EDIT_MODE_SELECTOR}, ${DV_ASSET_SELECTOR}`;
    const CUSTOM_BUFFER_ATTR = 'data-custom-buffer-v24';

    // --- KML / Shielding ---
    const TOKEN_KEY = 'aim-github-token';
    const KMLS_REPO = 'Ned-Yap/aim-userscripts-data';
    const KMLS_BRANCH = 'main';
    // v4 (34.128): features carry the placemark <name> (Route Converter
    // needs it to name created FFZs/FPs).
    // v3 (Map Styler 34.29+): cache entries now carry the resolved
    // filename (e.g. "1596-distro.kml" vs "1596-Distro.kml" vs ".kmz")
    // so subsequent commits/splits hit the same file the fetch resolved.
    // v2 (34.21): features carry pmIdx + visible.
    // Bumping skips old cache entries; small refetch cost on first load.
    const KML_CACHE_PREFIX = 'aim-kml-cache-v4-';
    const KML_PENDING_PREFIX = 'aim-kml-pending-'; // suffixed with `${siteID}-${type}` — LOCAL HIDES ONLY, never commits
    const KML_COMMIT_OPS_PREFIX = 'aim-kml-commit-ops-'; // suffixed with `${siteID}-${type}` — commit-bound ops (delete/modify/add)
    const GITHUB_API_BASE = 'https://api.github.com';
    const SITE_ID_RE = /#\/site\/(\d+)\//;

    // --- Settings ---
    const LINE_THICKNESS = 10; // Target for Green and Blue solid lines
    const UPDATE_DELAY_MS = 50;
    // No-legacy-layer fallback. When no legacy native buffer (>12) exists,
    // derive globalBaseWidth from the line itself instead of from the host app's
    // modern native buffer (which represents a metric distance and scales
    // aggressively with zoom — multiplying it produced runaway halos).
    // 1.8 matches the legacy buffer:line ratio on working sites (~18 : 10).
    const BUFFER_TO_LINE_RATIO = 1.8;

    // --- State ---
    let isActive = false;
    let observer = null;
    let observerTarget = null; // node the observer is currently attached to
    let heartbeatInterval = null; // periodic runUpdate fallback (see attachObserverWhenReady)
    let warmupRunsRemaining = 0; // first-render watchdog counter (see attachObserverWhenReady)
    // Fingerprint of relevant state at the end of the last successful runUpdate.
    // Heartbeat compares the current fingerprint against this and skips the
    // wipe+rebuild entirely if nothing has changed. Massive CPU savings on
    // dense sites where idle heartbeat would otherwise rebuild hundreds of
    // SVG elements 20 times/min for no visual change.
    let lastUpdateHash = null;
    // One-shot NFZ stroke-signature discovery log (see NFZ_SOLID_SELECTOR).
    let nfzSigLogged = false;

    // KML / shielding state — keyed by `${siteID}|${type}` where type is
    // 'distro', 'trans', or 'route'. Each entry holds an array of parsed features.
    //
    // kmlFeatures: { [`${siteID}|${type}`]: [{ type: 'line'|'polygon', coords: [{lat,lng}, ...] }] }
    // kmlFetching: Set of `${siteID}|${type}` keys currently in flight
    // kmlMissing:  Set of `${siteID}|${type}` keys we already 404'd on this session
    const kmlFeatures = {};
    const kmlFetching = new Set();
    const kmlMissing = new Set();
    // kmlResolvedPath: { [`${siteID}|${type}`]: 'siteID-Type.kml' } — the
    // actual filename the multi-candidate fetcher resolved to. Used by
    // commit/split so writes target the same file that was read. Filled
    // from cache on load and from a successful 200 on fetch.
    const kmlResolvedPath = {};
    // Render order = array order (later paints on top): distro under trans
    // under route. 'route' (v34.126) = PROPOSED routes — planned paths and
    // polygons, files named `<siteID>-route.kml`.
    const KML_TYPES = ['distro', 'trans', 'route'];
    // Types that count as REAL shielding for the Coverage Validator and
    // Asset Shielding Check. 'route' is deliberately excluded — a proposed
    // route isn't built yet, so it must never satisfy a shielding check.
    const SHIELDING_TYPES = ['distro', 'trans'];
    const KML_TYPE_LABELS = { distro: 'Distribution', trans: 'Transmission', route: 'Proposed route' };
    const kmlTypeLabel = (type) => KML_TYPE_LABELS[type] || type;
    const kmlKey = (siteID, type) => `${siteID}|${type}`;
    // Asset-state cache for "Color assets by state". Holds the type-3 asset
    // polygons (lat/lng) + derived state for the CURRENT site only. Fetched
    // lazily from /map_objects (cookie auth) the first time runUpdate needs
    // it with by-state on; re-fetched when the site changes. polys[] entries:
    // { state, coords:[{lat,lng}...], cLat, cLng }.
    let assetStateData = { siteID: null, polys: [], loading: false, failed: false };
    // Tracks whether we've already warned about no-token in the current
    // session, so we don't spam (each panel-driven SET_TOGGLE echo
    // triggered a render → fetch attempt → warn). Cleared whenever a
    // token actually arrives.
    let warnedNoToken = false;

    // Coverage Validator state — persisted to GM storage per-site so pins
    // survive reloads and site navigation. Each result holds the FULL list
    // of failing samples (segments) so we can draw the red highlight along
    // the unshielded portion of the FFZ/FP outline, plus a midpoint for
    // the numbered pin and dismissed flag for click-to-dismiss workflow.
    const validatorState = {
        // [{ number, midLat, midLng, segments: [{lat,lng}], dismissed }]
        results: [],
        lastRun: null,
    };
    // Asset Shielding Check shares validatorState.results (each entry tagged
    // kind:'gap' | 'asset') so it reuses the same persistence + pin-click +
    // render machinery, but keeps its own last-run summary for the console.
    let assetValidatorLastRun = null;
    const VALIDATOR_CACHE_PREFIX = 'aim-validator-';
    let leafletMapRef = null; // cached Leaflet map instance once we find it
    let leafletPatched = false; // true once we've monkey-patched L.Map.initialize
    // GM storage is per-script in Tampermonkey, so the token saved by the
    // control panel can't be read from here directly. We get it via the
    // control channel (TOKEN_VALUE message) and cache it in memory.
    let cachedToken = '';

    // --- Utility ---
    // Debounce with a maxWait safety net. Plain debounce starves under a
    // continuous mutation storm (e.g. Leaflet loading tiles + redrawing
    // during zoom) — the timer keeps resetting and the wrapped function
    // never actually runs. maxWait guarantees we fire at least every
    // maxWait ms even when calls keep coming in.
    function debounce(func, delay, maxWait) {
        let timeout;
        let firstCallTime = null;
        return function(...args) {
            const now = Date.now();
            if (firstCallTime === null) firstCallTime = now;
            clearTimeout(timeout);
            if (maxWait != null && now - firstCallTime >= maxWait) {
                firstCallTime = null;
                func.apply(this, args);
                return;
            }
            timeout = setTimeout(() => {
                firstCallTime = null;
                func.apply(this, args);
            }, delay);
        };
    }

    // --- Core Logic ---
    // v34.150 — built-in profiler (same idea as Mission Bank Tools' [perf] lines): every 5 s, if any
    // runUpdate ran, log how many, total/max ms, how many were observer-triggered, and how much of
    // that was the cell layer. "Runs like shit" needs numbers, not guesses — paste these lines back.
    const _perf = { runs: 0, ms: 0, max: 0, obs: 0, cellMs: 0, cellMax: 0, lastLog: Date.now(), stages: {}, mut: {}, mutN: 0, stageT: 0, skips: 0, ignored: 0 };
    // v34.152 — CORE SKIP memory: signature of everything steps 1–4 depend on, the base width they
    // derived, and how many clones they left in the DOM.
    let _coreLast = { sig: '', gbw: null, ourN: 0 };
    // v34.152 — asset path → {d, rev, a}: point-in-polygon matching is redone only when the path's
    // geometry or the asset data changed (3b used to re-match every asset on every run).
    const _assetMatchMemo = new WeakMap();
    // v34.152 — mutation batches made only of noise never schedule a run: our own clones being
    // wiped/rebuilt (childList on <g> with only our nodes), tile <img> class flips and tile-container
    // churn while panning, and anything inside our own panes. New layers (childList on a
    // .leaflet-pane / .leaflet-layer) still count — hide-satellite and ortho logic need them.
    function isNoiseMutation(m) {
        const t = m.target;
        if (!t) return true;
        try {
            if (t.nodeType === 1 && t.hasAttribute && t.hasAttribute(CUSTOM_BUFFER_ATTR)) return true;
            if (t.closest && t.closest(`.leaflet-${CELL_PANE}-pane, .leaflet-${FK_PANE}-pane`)) return true;
            if (m.type === 'attributes') {
                if (t.tagName === 'IMG') return true;
                // v34.153: Percepto's hover tooltips flip classes constantly (up to 1,670 per 10 s in
                // the profiler) — nothing we style depends on a tooltip's class.
                if (t.classList && t.classList.contains('leaflet-tooltip')) return true;
                return false;
            }
            if (m.type === 'childList') {
                const cl = t.classList;
                if (cl && (cl.contains('leaflet-tile-container') || cl.contains('leaflet-tile-pane') || cl.contains('leaflet-tooltip-pane'))) return true;
                const nodes = [];
                m.addedNodes.forEach(n => nodes.push(n)); m.removedNodes.forEach(n => nodes.push(n));
                if (nodes.length && nodes.every(n => (n.nodeType === 1 && n.hasAttribute && n.hasAttribute(CUSTOM_BUFFER_ATTR)) || (n.nodeType === 1 && n.tagName === 'IMG' && n.classList && n.classList.contains('leaflet-tile')))) return true;
                return false;
            }
        } catch (e) { return false; }
        return false;
    }
    // Stage timers: perfStage('name') charges the time since the previous mark to 'name'.
    function perfStage(name) { const now = performance.now(); if (_perf.stageT) _perf.stages[name] = (_perf.stages[name] || 0) + (now - _perf.stageT); _perf.stageT = now; }
    // Mutation tally: what on Percepto's map is changing and tripping the observer.
    function perfTally(recs) {
        try {
            for (let i = 0; i < recs.length && i < 200; i++) {
                const m = recs[i]; const t = m.target;
                const k = `${m.type === 'attributes' ? m.attributeName : m.type}@${t && t.tagName ? t.tagName.toLowerCase() : '?'}${t && t.classList && t.classList.length ? '.' + String(t.classList[0]).slice(0, 24) : ''}`;
                _perf.mut[k] = (_perf.mut[k] || 0) + 1; _perf.mutN++;
            }
        } catch (e) {}
    }
    function perfTime(key, fn) {
        const t0 = performance.now();
        try { return fn(); }
        finally { const d = performance.now() - t0; _perf[key + 'Ms'] += d; if (d > _perf[key + 'Max']) _perf[key + 'Max'] = d; }
    }
    function perfFlush(force) {
        const now = Date.now();
        if (!force && now - _perf.lastLog < 5000) return;
        if (_perf.runs) {
            const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
            console.log(`${TAG} [perf] ${Math.round((now - _perf.lastLog) / 1000)} s: runUpdate ×${_perf.runs} (${_perf.obs} from DOM mutations, ${_perf.skips} core-skipped, ${_perf.ignored} noise batches ignored) · total ${Math.round(_perf.ms)} ms · max ${Math.round(_perf.max)} ms · cell layer ${Math.round(_perf.cellMs)} ms (max ${Math.round(_perf.cellMax)})`
                + `\n    stages: ${top(_perf.stages, 6).map(([k, v]) => `${k} ${Math.round(v)}`).join(' · ')}`
                + `\n    mutations ×${_perf.mutN}: ${top(_perf.mut, 5).map(([k, v]) => `${k} ×${v}`).join(' · ')}`);
        }
        _perf.runs = 0; _perf.ms = 0; _perf.max = 0; _perf.obs = 0; _perf.cellMs = 0; _perf.cellMax = 0; _perf.lastLog = now; _perf.stages = {}; _perf.mut = {}; _perf.mutN = 0; _perf.skips = 0; _perf.ignored = 0;
    }
    setInterval(() => perfFlush(false), 5000);
    // v34.183 — settings arrive from the Control Panel in bursts (every saved
    // value on page load, a whole profile on a switch). One restyle after the
    // burst instead of one full restyle per setting.
    let _toggleUpdateTimer = null;
    function scheduleToggleUpdate() {
        if (_toggleUpdateTimer) return;
        _toggleUpdateTimer = setTimeout(() => {
            _toggleUpdateTimer = null;
            try { runUpdate(); } catch (e) { console.error(`${TAG} restyle after a settings change failed:`, e); }
        }, 30);
    }
    // v34.184 — while the map is being dragged or zoomed, our outline copies are
    // hidden and not rebuilt; one rebuild runs when the map comes to rest. Before
    // this, every pan frame repainted ~2x the shapes and the copies were wiped and
    // rebuilt up to three times a second mid-drag (measured 23 fps on a dense site).
    // Advanced → "Hide outlines while the map moves" turns it off. Not used on
    // Data View, which redraws from its own map events.
    const MOVE_ATTR = 'data-aim-styler-moving';
    const MOVE_STYLE_ID = 'aim-styler-moving-style';
    let mapMoving = false, moveLastAt = 0, moveEndTimer = null, moveWatchdog = null, moveContainer = null;
    function movePauseEnabled() {
        return toggleState['pause-while-moving'] !== false && !(CONTEXT === 'TOP' && isDataViewRoute());
    }
    function finishMove() {
        if (moveEndTimer) { clearTimeout(moveEndTimer); moveEndTimer = null; }
        if (moveWatchdog) { clearInterval(moveWatchdog); moveWatchdog = null; }
        if (!mapMoving) return;
        mapMoving = false;
        try { if (moveContainer) moveContainer.removeAttribute(MOVE_ATTR); } catch (e) { console.warn(`${TAG} could not un-hide outlines after a map move:`, e); }
        try { runUpdate(); } catch (e) { console.error(`${TAG} restyle after a map move failed:`, e); }
    }
    function onMapMoveStart() {
        if (!isActive || !movePauseEnabled()) return;
        moveLastAt = performance.now();
        if (moveEndTimer) { clearTimeout(moveEndTimer); moveEndTimer = null; }
        if (mapMoving) return;
        try {
            const map = getLeafletMap();
            moveContainer = map && map.getContainer ? map.getContainer() : null;
            if (!moveContainer) return;
            if (!document.getElementById(MOVE_STYLE_ID)) {
                const st = document.createElement('style');
                st.id = MOVE_STYLE_ID;
                st.textContent = `[${MOVE_ATTR}] [${CUSTOM_BUFFER_ATTR}] { display: none !important; }`;
                (document.head || document.documentElement).appendChild(st);
            }
            moveContainer.setAttribute(MOVE_ATTR, '1');
            mapMoving = true;
            // Safety net: if the "ended" event never arrives, come back after 4 s of no movement.
            if (!moveWatchdog) moveWatchdog = setInterval(() => { if (mapMoving && performance.now() - moveLastAt > 4000) finishMove(); }, 2000);
        } catch (e) { console.warn(`${TAG} could not pause outlines for a map move:`, e); }
    }
    function onMapMoveTick() { moveLastAt = performance.now(); }
    function onMapMoveEnd() {
        if (!mapMoving) return;
        if (moveEndTimer) clearTimeout(moveEndTimer);
        moveEndTimer = setTimeout(finishMove, 120);   // lets Leaflet finish rewriting its paths, and joins wheel-zoom steps into one
    }
    function bindMovePause() {
        try {
            const map = getLeafletMap();
            if (!map || map.__aimStylerMovePause || typeof map.on !== 'function') return;
            map.__aimStylerMovePause = true;
            map.on('movestart zoomstart', onMapMoveStart);
            map.on('move zoom', onMapMoveTick);
            map.on('moveend zoomend', onMapMoveEnd);
        } catch (e) { console.warn(`${TAG} could not hook map movement:`, e); }
    }
    setInterval(bindMovePause, 5000);   // the map instance is replaced on site change
    function runUpdate() {
        if (!isActive) return;
        if (mapMoving) return;            // v34.184: one rebuild when the map stops
        const _t0 = performance.now();
        try { runUpdateInner(); }
        finally {
            const d = performance.now() - _t0;
            _perf.runs++; _perf.ms += d; if (d > _perf.max) _perf.max = d;
            if (_perfFromObserver) { _perf.obs++; _perfFromObserver = false; }
        }
    }
    let _perfFromObserver = false;
    function runUpdateInner() {
        if (!isActive) return;
        _perf.stageT = performance.now();

        // Self-healing: if Leaflet (or the host app's React) replaced the map-pane
        // node we attached to, our observer is on a detached element and
        // future mutations won't fire. Detect and re-attach.
        if (observerTarget && !document.body.contains(observerTarget)) {
            console.log(`${TAG} observer target detached — re-attaching`);
            if (observer) { observer.disconnect(); observer = null; }
            observerTarget = null;
            attachObserverWhenReady();
            // attachObserverWhenReady will call runUpdate again itself, so
            // bail out of this stale invocation.
            return;
        }

        // Read dynamic settings (may have been changed via the control panel).
        // Fall back to compile-time constants if a user pref is missing.
        const lineThickness = Number(toggleState['line-thickness']) || LINE_THICKNESS;
        const standardRatio = Number(toggleState['standard-ratio']) || BUFFER_TO_LINE_RATIO;
        const shieldingMult = Number(toggleState['shielding.distance']) || 1.0;
        // No global shielding toggle anymore — each category (FFZ, FP) has
        // its own .shielding sub-toggle, checked inside the per-line loop.

        perfStage('pre');
        // v34.152 — CORE SKIP. Steps 1–4 (wipe clones → find refs → hide natives + tag assets → rebuild
        // clones) depend only on the native target lines' geometry/attributes, the native buffers'
        // state, zoom, toggles and the asset rules/data. Profiling (Motiva 2026-10-07) put them at
        // ~90 % of a 25–40 ms run firing 4–9×/s — mostly on tile loads where nothing had changed.
        // Signature first; when identical and our clones are still in the DOM, skip straight to step 5.
        let coreSig = '';
        try {
            const sm = getLeafletMap();
            const parts = [String(sm && typeof sm.getZoom === 'function' ? sm.getZoom() : 0), String(assetRulesRev), JSON.stringify(toggleState), String(assetStateData.siteID), String(assetStateData.polys.length), String(lineThickness), String(standardRatio), String(shieldingMult)];
            document.querySelectorAll(ALL_TARGETS_SELECTOR).forEach(el => {
                if (el.hasAttribute(CUSTOM_BUFFER_ATTR)) return;
                parts.push(el.getAttribute('d') || '', el.getAttribute('stroke') || '', el.getAttribute('stroke-width') || '', el.getAttribute('class') || '', el.getAttribute('stroke-dasharray') || '', el.style.display || '');
            });
            document.querySelectorAll(`${BLACK_DASHED_FFZ_SELECTOR}, ${BLACK_DASHED_FP_SELECTOR}, ${GREEN_BUFFER_SELECTOR}, ${ORIGINAL_BLUE_BUFFER_SELECTOR}`).forEach(el => {
                if (!el.hasAttribute(CUSTOM_BUFFER_ATTR)) parts.push(el.style.display || '-', el.getAttribute('stroke-width') || '');
            });
            coreSig = parts.join('\u0001');
        } catch (e) { coreSig = ''; }
        const ourNow = document.querySelectorAll(`[${CUSTOM_BUFFER_ATTR}="true"]`).length;
        const skipCore = !!coreSig && coreSig === _coreLast.sig && ourNow > 0 && ourNow === _coreLast.ourN;
        let globalBaseWidth = skipCore ? _coreLast.gbw : null;
        let nativeBuffers = [];
        perfStage('sig');
        if (!skipCore) {
        // 1. WIPE CLEAN old buffers FIRST.
        // Must happen before the reference search: custom green buffers carry
        // stroke="var(--color-green)" and would otherwise be picked up as
        // reference elements, locking globalBaseWidth to the previous run's
        // value and creating a feedback loop (visible as runaway buffer sizes
        // during zoom mutation storms).
        document.querySelectorAll(`[${CUSTOM_BUFFER_ATTR}="true"]`).forEach(el => el.remove());

        globalBaseWidth = null;
        nativeBuffers = [];

        perfStage('1 wipe');
        // 2. ROBUST REFERENCE SEARCH (only native elements remain at this point)
        const allGreen = document.querySelectorAll('path.leaflet-interactive[stroke="var(--color-green)"]');
        allGreen.forEach(el => {
            const w = parseFloat(el.getAttribute('stroke-width'));
            // If width > 12 (arbitrary threshold, solid line is 10), it's likely a buffer
            if (w > 12) {
                globalBaseWidth = w;
                nativeBuffers.push(el);
            }
        });

        // Backup 1: Blue Gradient
        if (!globalBaseWidth) {
            const blueRef = document.querySelector(ORIGINAL_BLUE_BUFFER_SELECTOR);
            if (blueRef) {
                globalBaseWidth = parseFloat(blueRef.getAttribute('stroke-width'));
                nativeBuffers.push(blueRef);
            }
        }

        // Still hide modern native buffers (opacity 0.4) even when we don't
        // use their width — they'd otherwise capture pointer events.
        document.querySelectorAll(GREEN_BUFFER_SELECTOR).forEach(el => nativeBuffers.push(el));

        // Backup 2: derive width from the line itself.
        // Used on sites where neither legacy native buffers
        // (>12) nor blue gradient buffers exist. Avoids depending on
        // the host app's modern native buffer, whose width represents a metric
        // distance and scales aggressively with zoom.
        if (!globalBaseWidth) {
            globalBaseWidth = lineThickness * standardRatio;
        }

        perfStage('2 refs');
        // 3. Hide (or restore) the host app's native distractions per-category.
        // FFZ.hide-native covers the green native buffer + the dashed FFZ.
        // FP.hide-native covers the blue gradient + the dashed flight path.
        // Assets have no native distraction to hide.
        // Hide-native only applies if the category master is also on. If
        // the user disables FFZ entirely, we restore the host app's natives.
        const ffzHide = (toggleState['ffz.show'] && toggleState['ffz.hide-native']) ? 'none' : '';
        const fpHide = (toggleState['fp.show'] && toggleState['fp.hide-native']) ? 'none' : '';
        const setDisp = (el, v) => { if (el.style.display !== v) el.style.display = v; };   // v34.152: write-free when already right
        // v34.172: keep-dashed leaves Percepto's dashed line (validation state)
        // visible while the gradient / native buffer stays hidden.
        const ffzDashHide = toggleState['ffz.keep-dashed'] ? '' : ffzHide;
        const fpDashHide = toggleState['fp.keep-dashed'] ? '' : fpHide;
        document.querySelectorAll(BLACK_DASHED_FFZ_SELECTOR).forEach(el => setDisp(el, ffzDashHide));
        nativeBuffers.forEach(el => setDisp(el, ffzHide)); // collected greens
        document.querySelectorAll(ORIGINAL_BLUE_BUFFER_SELECTOR).forEach(el => setDisp(el, fpHide));
        document.querySelectorAll(BLACK_DASHED_FP_SELECTOR).forEach(el => setDisp(el, fpDashHide));

        // 3b. ASSET STATE — lazy-fetch entity data + tag each white asset
        // path with its state so the per-line loop can style it per-state.
        // Runs after the buffer wipe (above) and before the loop creates new
        // buffers, so querySelectorAll(WHITE_ASSET_SELECTOR) sees only native
        // asset paths, never our clones. We re-match every run (cheap: dozens
        // of paths × point-in-polygon) rather than tag once — runUpdate only
        // re-fires on zoom/pan/mutation, which is exactly when a path's `d`
        // could have been read mid-animation, so re-matching self-corrects any
        // stale projection. We only OVERWRITE a tag on a positive match, so a
        // transient (data still loading) never blanks an existing tag.
        //
        // We need entity data whenever Assets are shown — rule styling and
        // rule-based hiding use it, and the 🎨 editor's match counts and
        // type/state suggestion lists populate from it. Fetch is cached +
        // idempotent per site, so calling it each run is cheap.
        const assetByStateOn = !!(toggleState['asset.show'] && toggleState['asset.by-state']);
        // v34.166 coverage colours — v34.169: never on Mission Playback (its FOV /
        // aim polygons get mis-matched to assets → the whole map pulsed red).
        const covOn = !!(toggleState['asset.show'] && toggleState['asset.coverage']) && !/\/past-mission\//.test(String((() => { try { return window.top.location.hash; } catch (e) { return location.hash; } })() || ''));
        // Coverage needs the asset polygons too, even when custom styles are off.
        const assetDataWanted = !!toggleState['asset.show'];
        // v34.181 (#357): the group in focus (preset focus field + the open
        // mission's name, or a manual pick). null = no focus → rules as-is.
        const focusNow = assetByStateOn ? assetFocusActive() : null;
        if (assetDataWanted) {
            const sid = getCurrentSiteID();
            const needFetch = sid && (assetStateData.siteID !== sid
                || (!assetStateData.loading && !assetStateData.polys.length && !assetStateData.failed));
            // Only the rendering frame fetches (SS: the map iframe; Data View:
            // TOP — v34.125). It broadcasts the equipment set to other frames.
            if (needFetch && rendersInThisFrame()) fetchAssetStates(sid);
            const stMap = getLeafletMap();
            if (stMap && assetStateData.siteID === sid && assetStateData.polys.length) {
                document.querySelectorAll(`${WHITE_ASSET_SELECTOR}, ${DV_ASSET_SELECTOR}`).forEach(p => {
                    if (p.hasAttribute(CUSTOM_BUFFER_ATTR)) return; // never tag our own clones
                    const dNow = p.getAttribute('d') || '';
                    if (p.matches(WHITE_ASSET_SELECTOR) && isOpenWhiteLine(p)) return; // live drone trail, not an asset
                    let memo = _assetMatchMemo.get(p);
                    if (!memo || memo.d !== dNow || memo.rev !== assetStateData.polys.length) {
                        memo = { d: dNow, rev: assetStateData.polys.length, a: matchPathAsset(p, stMap) };
                        _assetMatchMemo.set(p, memo);
                    }
                    const a = memo.a;
                    if (a) {
                        if (a.state && p.getAttribute('data-aim-asset-state') !== a.state) p.setAttribute('data-aim-asset-state', a.state);
                        if (a.equip && p.getAttribute('data-aim-asset-equip') !== a.equip) p.setAttribute('data-aim-asset-equip', a.equip);
                        // v34.137: resolve the asset's style RULE (first match
                        // wins in the active preset) and tag it — the per-line
                        // loop styles off this tag. Re-resolved every run, so
                        // rule/preset edits repaint on the next update.
                        const r = assetRuleFor(a);
                        const rid = r ? r.id : '__fallback';
                        if (p.getAttribute('data-aim-asset-rule') !== rid) p.setAttribute('data-aim-asset-rule', rid);
                        // v34.181 (#357): focus flag — '1' = carries the focused
                        // field value, '0' = another group; absent = no focus.
                        const fTag = focusNow ? (assetInFocus(a, focusNow) ? '1' : '0') : '';
                        if ((p.getAttribute('data-aim-asset-focus') || '') !== fTag) { if (fTag) p.setAttribute('data-aim-asset-focus', fTag); else p.removeAttribute('data-aim-asset-focus'); }
                        // v34.166 (#292): coverage tag "P1:ok:0" → consumed by the per-line styling below.
                        const cv = covOn ? covFor(a.id) : null;
                        const ct = cv ? `${cv.p || ''}:${cv.s || ''}:${cv.planned ? 1 : 0}` : '';
                        if ((p.getAttribute('data-aim-cov') || '') !== ct) { if (ct) p.setAttribute('data-aim-cov', ct); else p.removeAttribute('data-aim-cov'); }
                    }
                });
            }
        }
        if (covOn) covEnsureStyle();
        try { covLegendSync(covOn && !!toggleState['asset.show']); } catch (e) {}

        perfStage('3 hide');
        // 4. REBUILD & ENFORCE
        const lines = document.querySelectorAll(ALL_TARGETS_SELECTOR);

        // NFZ signature discovery: candidates in NFZ_SOLID_SELECTOR are
        // unverified — if the category is on, paths exist, but nothing red
        // matched, dump every distinct signature once so the real one can be
        // read off the console and banked.
        if (!nfzSigLogged && toggleState['nfz.show'] && lines.length
            && ![...lines].some(l => l.matches(NFZ_SOLID_SELECTOR))) {
            nfzSigLogged = true;
            const sigs = new Set();
            document.querySelectorAll('path.leaflet-interactive').forEach(p => {
                if (p.hasAttribute(CUSTOM_BUFFER_ATTR)) return;
                sigs.add(`stroke=${p.getAttribute('stroke')} opacity=${p.getAttribute('stroke-opacity')} dash=${p.getAttribute('stroke-dasharray')} fill=${p.getAttribute('fill')}`);
            });
            console.log('[AIM STYLER] no NFZ path matched the candidate selectors. If this site HAS NFZs, report these signatures:', [...sigs]);
        }

        lines.forEach(line => {
            const isSolidGreen = line.matches(SOLID_GREEN_SELECTOR);
            const isNfz = line.matches(NFZ_SOLID_SELECTOR);
            // v34.123: DV entity boxes count as asset-class lines — all the
            // asset.* toggles (color, buffer, thickness, fill) capture them.
            // v34.172: white open polyline (live drone trail) — never styled.
            if (line.matches(WHITE_ASSET_SELECTOR) && isOpenWhiteLine(line)) return;
            const isWhiteAsset = line.matches(WHITE_ASSET_SELECTOR) || line.matches(DV_ASSET_SELECTOR);
            const isBlueFlight = line.matches(BLUE_FLIGHT_PATH_SELECTOR);
            const isEditMode = line.matches(EDIT_MODE_SELECTOR);

            // Per-line decisions (independent — no early-return that would
            // disable one buffer because another is off).
            const isEditAsset = isEditMode && line.classList.contains('asset');
            const isEditNonAsset = isEditMode && !line.classList.contains('asset');
            // Each rendered element is gated by: (1) its category master
            // (e.g. ffz.show) AND (2) its specific sub-toggle (e.g. ffz.buffer).
            // The category master turns the ENTIRE category off; sub-toggles
            // turn individual elements within the category off.
            //
            // Edit-mode buffers belong to the category being edited:
            //   asset class → asset.show && asset.edit-mode
            //   everything else (FFZ, possibly FP edit lines) → ffz.show && ffz.edit-mode
            const want40 = (isSolidGreen && toggleState['ffz.show'] && toggleState['ffz.buffer']) ||
                           (isNfz && toggleState['nfz.show'] && toggleState['nfz.buffer']) ||
                           (isWhiteAsset && toggleState['asset.show'] && toggleState['asset.buffer']) ||
                           (isBlueFlight && toggleState['fp.show'] && toggleState['fp.buffer']) ||
                           (isEditAsset && toggleState['asset.show'] && toggleState['asset.edit-mode']) ||
                           (isEditNonAsset && toggleState['ffz.show'] && toggleState['ffz.edit-mode']);
            const want65 = isBlueFlight && toggleState['fp.show'] && toggleState['fp.65ft-band'];
            // Shielding is per-category. Assets don't get shielding; edit
            // assets don't either. Edit-zone lines inherit FFZ shielding.
            const wantShield = (isSolidGreen && toggleState['ffz.show'] && toggleState['ffz.shielding']) ||
                               (isBlueFlight && toggleState['fp.show'] && toggleState['fp.shielding']) ||
                               (isEditNonAsset && toggleState['ffz.show'] && toggleState['ffz.shielding']);
            const wantForce = (isSolidGreen && toggleState['ffz.show'] && toggleState['ffz.force-thickness']) ||
                              (isNfz && toggleState['nfz.show'] && toggleState['nfz.force-thickness']) ||
                              (isWhiteAsset && toggleState['asset.show'] && toggleState['asset.force-thickness']) ||
                              (isBlueFlight && toggleState['fp.show'] && toggleState['fp.force-thickness']);
            // Asset fill applies regardless of buffer toggle — user might want
            // outlines without fill even when halos are off.
            const wantAssetFillOverride = isWhiteAsset;

            // Per-rule asset styling (v34.137, #252). Non-null only for a
            // white asset tagged with a rule while "Custom asset styles" is
            // on. When null, assets fall back to the uniform asset.* settings.
            const assetRuleInfo = (assetByStateOn && isWhiteAsset)
                ? assetRuleInfoFromTag(line.getAttribute('data-aim-asset-rule')) : null;
            const focusTag = (focusNow && assetRuleInfo) ? (line.getAttribute('data-aim-asset-focus') || '') : '';
            const assetStyle = assetRuleInfo
                ? (focusTag ? assetFocusStyle(line.getAttribute('data-aim-asset-rule'), assetRuleInfo.style, focusTag === '1', focusNow) : assetRuleInfo.style)
                : null;

            // --- Asset hide filter (rule "show on map" unchecked) ---
            // display is always reset to '' when not hiding — including when
            // custom styles or the whole Assets category are off — so nothing
            // stays stuck hidden.
            if (isWhiteAsset) {
                const hide = !!(toggleState['asset.show'] && assetRuleInfo
                    && (assetRuleInfo.show === false || (focusTag === '0' && focusNow.others === 'hide')));
                line.style.display = hide ? 'none' : '';
                if (hide) return; // skip styling + buffer creation for hidden assets
            }

            // --- Line color / opacity override (runs every iteration,
            // before the early-return below, so it applies / clears even
            // when no other category sub-toggle is active).
            // Inline-style overrides the visible stroke without touching the
            // stroke ATTRIBUTE (so our other selectors that match on stroke
            // value still work). Cleared when the category master is off so
            // the host's native color returns.
            if (isSolidGreen) {
                if (toggleState['ffz.show']) {
                    line.style.stroke = toggleState['ffz.line-color'] || '';
                    const op = Number(toggleState['ffz.line-opacity']);
                    line.style.strokeOpacity = isNaN(op) ? '' : String(op);
                } else {
                    line.style.stroke = '';
                    line.style.strokeOpacity = '';
                }
            } else if (isWhiteAsset) {
                const covTag = covOn ? (line.getAttribute('data-aim-cov') || '') : '';
                const covParts = covTag ? covTag.split(':') : null;      // [tier, status, planned]
                if (toggleState['asset.show']) {
                    if (covParts) {
                        // v34.166 coverage: ring = tier colour, dashed when planned this week.
                        const tierKey = covParts[0] ? covParts[0].toLowerCase() : 'none';
                        line.style.stroke = toggleState['asset.cov-' + tierKey] || toggleState['asset.cov-none'] || '';
                        line.style.strokeOpacity = '';
                        line.style.strokeDasharray = covParts[2] === '1' ? '6,4' : '';
                    } else if (assetStyle) {
                        // Per-rule: rule color + line opacity + optional dash.
                        line.style.stroke = assetStyle.color || '';
                        line.style.strokeOpacity = assetStyle.lineOpacity >= 1 ? '' : String(assetStyle.lineOpacity);
                        line.style.strokeDasharray = assetStyle.dashed ? assetDash(assetStyle.width) : '';
                    } else {
                        line.style.stroke = toggleState['asset.line-color'] || '';
                        const op = Number(toggleState['asset.line-opacity']);
                        line.style.strokeOpacity = isNaN(op) ? '' : String(op);
                        line.style.strokeDasharray = '';
                    }
                } else {
                    line.style.stroke = '';
                    line.style.strokeOpacity = '';
                    line.style.strokeDasharray = '';
                }
            } else if (isBlueFlight) {
                if (toggleState['fp.show']) {
                    line.style.stroke = toggleState['fp.line-color'] || '';
                    const op = Number(toggleState['fp.line-opacity']);
                    line.style.strokeOpacity = isNaN(op) ? '' : String(op);
                } else {
                    line.style.stroke = '';
                    line.style.strokeOpacity = '';
                }
            } else if (isNfz) {
                if (toggleState['nfz.show']) {
                    line.style.stroke = toggleState['nfz.line-color'] || '';
                    const op = Number(toggleState['nfz.line-opacity']);
                    line.style.strokeOpacity = isNaN(op) ? '' : String(op);
                    if (toggleState['nfz.fill']) {
                        line.style.fill = toggleState['nfz.fill-color'] || '';
                        const fo = Number(toggleState['nfz.fill-opacity']);
                        line.style.fillOpacity = isNaN(fo) ? '' : String(fo);
                    } else {
                        line.style.fill = '';
                        line.style.fillOpacity = '';
                    }
                } else {
                    line.style.stroke = '';
                    line.style.strokeOpacity = '';
                    line.style.fill = '';
                    line.style.fillOpacity = '';
                }
            }

            if (!want40 && !want65 && !wantShield && !wantForce && !wantAssetFillOverride) {
                // v34.173: this early exit used to skip the "revert forced
                // thickness" step below — with Force line thickness OFF and no
                // buffer / band / shielding on, FP / FFZ / NFZ lines stayed
                // stuck thick. Put the native width back before leaving.
                const ow = line.getAttribute('data-original-width');
                if (ow !== null && line.getAttribute('stroke-width') !== ow) line.setAttribute('stroke-width', ow);
                return;
            }

            let currentAttrWidth = line.getAttribute('stroke-width');
            let originalWidth = parseFloat(line.getAttribute('data-original-width'));
            if (isNaN(originalWidth)) {
                originalWidth = parseFloat(currentAttrWidth) || 3;
                line.setAttribute('data-original-width', originalWidth);
            }

            // --- Force line thickness (per-category) ---
            if (assetStyle) {
                // Per-state width wins over the global force-thickness setting.
                if (currentAttrWidth !== String(assetStyle.width)) {
                    line.setAttribute('stroke-width', String(assetStyle.width));
                }
            } else if (wantForce) {
                if (currentAttrWidth !== String(lineThickness)) {
                    line.setAttribute('stroke-width', lineThickness);
                }
            } else if ((isBlueFlight || isSolidGreen || isWhiteAsset || isNfz)
                       && !isNaN(originalWidth) && currentAttrWidth !== String(originalWidth)) {
                // Revert anything we previously forced (global thickness OR a
                // now-disabled per-state width) back to the native width.
                line.setAttribute('stroke-width', String(originalWidth));
            }
            // v34.125: DV entity boxes need width via INLINE style too —
            // Percepto's Data View CSS sets stroke-width on their class, which
            // beats the attribute writes above; inline style beats the CSS.
            // Empty string clears our override so the native CSS look returns.
            if (line.matches(DV_ASSET_SELECTOR)) {
                const dvWantWidth = assetStyle ? String(assetStyle.width)
                    : (wantForce ? String(lineThickness) : '');
                if (line.style.strokeWidth !== dvWantWidth) line.style.strokeWidth = dvWantWidth;
            }

            // --- Asset fill override ---
            // Only acts when asset.show is on. If the category master is off,
            // we leave the host app's default fill alone (restore empty style).
            // When asset.fill is on, applies user-chosen fill color + opacity.
            if (isWhiteAsset) {
                const covTag2 = covOn ? (line.getAttribute('data-aim-cov') || '') : '';
                const covStatus = covTag2 ? covTag2.split(':')[1] : '';
                const isOver = covStatus === 'over';
                if ((line.getAttribute('data-aim-cov-over') === '1') !== isOver) { if (isOver) line.setAttribute('data-aim-cov-over', '1'); else line.removeAttribute('data-aim-cov-over'); }
                if (toggleState['asset.show'] && covStatus) {
                    // v34.166 coverage: fill = status colour (overdue pulses via CSS).
                    line.style.fill = toggleState['asset.cov-' + covStatus] || '';
                    const fo = Number(toggleState['asset.cov-fill-opacity']);
                    line.style.fillOpacity = isNaN(fo) ? '0.35' : String(fo);
                } else if (toggleState['asset.show']) {
                    // Per-state fill when tagged; otherwise the uniform asset.* fill.
                    const fillOn = assetStyle ? assetStyle.fill : (toggleState['asset.fill'] !== false);
                    if (!fillOn) {
                        line.style.fillOpacity = '0';
                        line.style.fill = '';
                    } else {
                        line.style.fill = (assetStyle ? assetStyle.fillColor : toggleState['asset.fill-color']) || '';
                        const fo = assetStyle ? assetStyle.fillOpacity : Number(toggleState['asset.fill-opacity']);
                        line.style.fillOpacity = isNaN(fo) ? '' : String(fo);
                    }
                } else {
                    line.style.fillOpacity = '';
                    line.style.fill = '';
                }
            }
            if (isWhiteAsset) assetForceImportant(line);

            // --- Compute buffer attrs for this line type ---
            // Computed even when want40 is false, because 65ft and shielding
            // derive their widths from finalBufferWidth (where applicable).
            // ft → SVG user units: 1ft ≈ baseWidth/31.5 (empirically measured).
            // Buffer extends distance ft on each side of the line, so total
            // band width = 2 × distance × baseWidth / 31.5.
            const baseW = globalBaseWidth || (lineThickness * standardRatio);
            const ftToUnits = (ft) => 2 * ft * baseW / 31.5;
            let bufferStroke = null;
            let bufferOpacity;
            let finalBufferWidth;
            const readOpacity = (key, fallback) => {
                const v = Number(toggleState[key]);
                return String(isNaN(v) ? fallback : v);
            };
            if (isEditMode) {
                // Edit-mode buffers inherit colors from the per-category settings
                // — asset-class edit lines use asset.color, others use ffz.color.
                if (line.classList.contains('asset')) {
                    bufferStroke = toggleState['asset.color'] || '#ffffff';
                    bufferOpacity = readOpacity('asset.opacity', 0.4);
                    finalBufferWidth = ftToUnits(Number(toggleState['asset.distance']) || 15);
                } else {
                    bufferStroke = toggleState['ffz.color'] || '#5fff5f';
                    bufferOpacity = readOpacity('ffz.opacity', 0.4);
                    finalBufferWidth = ftToUnits(Number(toggleState['ffz.distance']) || 15);
                }
            } else if (isBlueFlight) {
                bufferStroke = toggleState['fp.color'] || '#1ca0de';
                bufferOpacity = readOpacity('fp.opacity', 0.5);
                finalBufferWidth = ftToUnits(Number(toggleState['fp.distance']) || 40);
            } else if (isWhiteAsset) {
                // Per-state assets tint their halo to the state color so the
                // buffer reads as the same category at a glance.
                bufferStroke = assetStyle ? (assetStyle.color || '#ffffff') : (toggleState['asset.color'] || '#ffffff');
                bufferOpacity = readOpacity('asset.opacity', 0.4);
                // v34.181 (#357): an asset dimmed by focus gets a dimmed halo too.
                if (focusTag === '0' && assetStyle) bufferOpacity = bufferOpacity * assetStyle.lineOpacity;
                finalBufferWidth = ftToUnits(Number(toggleState['asset.distance']) || 15);
            } else if (isNfz) {
                bufferStroke = toggleState['nfz.color'] || '#ff5555';
                bufferOpacity = readOpacity('nfz.opacity', 0.4);
                finalBufferWidth = ftToUnits(Number(toggleState['nfz.distance']) || 15);
            } else {
                // solid green (FFZ)
                bufferStroke = toggleState['ffz.color'] || '#5fff5f';
                bufferOpacity = readOpacity('ffz.opacity', 0.4);
                finalBufferWidth = ftToUnits(Number(toggleState['ffz.distance']) || 15);
            }

            // --- 40ft buffer (standard) ---
            if (want40) {
                const buffer = line.cloneNode(true);
                // v34.124: strip the DV entity class — Percepto's Data View CSS
                // styles that class (stroke/width/fill), and CSS beats the
                // presentation ATTRIBUTES we set below, leaving the clone
                // rendered identical to (and invisible under) the original.
                // No-op on Site Setup (class doesn't exist there).
                buffer.classList.remove('app-poi-outside-of-data-map');
                buffer.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
                buffer.style.pointerEvents = 'none';
                buffer.setAttribute('fill', 'none');
                buffer.removeAttribute('stroke-dasharray');
                buffer.removeAttribute('data-original-width');
                buffer.removeAttribute('aria-describedby');
                // Clear inline stroke/opacity inherited from the line — we set
                // those via inline style for our line-color overrides, and
                // inline style would otherwise win over our setAttribute calls.
                buffer.style.stroke = '';
                buffer.style.strokeOpacity = '';
                if (bufferStroke) buffer.setAttribute('stroke', bufferStroke);
                // v34.182: the Mission Bank page colours path.asset from its own
                // stylesheet as !important — the halo copy keeps that class, so
                // its colour has to be !important too.
                if (isWhiteAsset && bufferStroke) buffer.style.setProperty('stroke', bufferStroke, 'important');
                buffer.setAttribute('stroke-opacity', bufferOpacity);
                buffer.setAttribute('stroke-width', String(finalBufferWidth));
                if (line.parentNode) line.parentNode.insertBefore(buffer, line.parentNode.firstChild);
            }

            // --- 65ft outer band (flight paths) ---
            // Inherits FP color, rendered fainter than the 40ft inner band so
            // visually you see darker inner + lighter outer. Distance is its
            // own configurable knob (fp.65ft-distance).
            if (want65) {
                const band65 = line.cloneNode(true);
                band65.classList.remove('app-poi-outside-of-data-map'); // v34.124 — see 40ft block
                band65.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
                band65.setAttribute('data-buffer-kind', 'flight-65ft');
                band65.style.pointerEvents = 'none';
                band65.setAttribute('fill', 'none');
                band65.removeAttribute('stroke-dasharray');
                band65.removeAttribute('data-original-width');
                band65.removeAttribute('aria-describedby');
                // Clear inherited inline stroke styles (see 40ft block).
                band65.style.stroke = '';
                band65.style.strokeOpacity = '';
                // 65ft band has its own color + opacity controls; fall back to
                // fp.color / fp.opacity*0.45 (the old shared behavior) if the
                // user hasn't customized the 65ft-specific values.
                const band65Color = toggleState['fp.65ft-color'] || toggleState['fp.color'] || '#1ca0de';
                band65.setAttribute('stroke', band65Color);
                const band65OpRaw = Number(toggleState['fp.65ft-opacity']);
                let band65Op;
                if (!isNaN(band65OpRaw)) {
                    band65Op = band65OpRaw;
                } else {
                    const fpOp = Number(toggleState['fp.opacity']);
                    const baseOp = isNaN(fpOp) ? 0.5 : fpOp;
                    band65Op = baseOp * 0.45;
                }
                band65.setAttribute('stroke-opacity', String(band65Op));
                band65.setAttribute('stroke-width', String(ftToUnits(Number(toggleState['fp.65ft-distance']) || 65)));
                if (line.parentNode) line.parentNode.insertBefore(band65, line.parentNode.firstChild);
            }

            // --- Shielding buffer (200ft, orange) ---
            // A wide, very-transparent orange band at the 200ft boundary.
            // Sized as standard_buffer × (200/standard_distance) × user_ratio,
            // so it scales with zoom the same way as the 40/65 bands.
            if (wantShield) {
                const shielding = line.cloneNode(true);
                shielding.classList.remove('app-poi-outside-of-data-map'); // v34.124 — see 40ft block
                shielding.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
                shielding.setAttribute('data-buffer-kind', 'shielding');
                shielding.style.pointerEvents = 'none';
                shielding.setAttribute('fill', 'none');
                shielding.removeAttribute('stroke-dasharray');
                shielding.removeAttribute('data-original-width');
                // Clear inherited inline stroke styles (see 40ft block).
                shielding.style.stroke = '';
                shielding.style.strokeOpacity = '';
                shielding.removeAttribute('aria-describedby');
                shielding.setAttribute('stroke', toggleState['shielding.color'] || '#ff8c00');
                const shOp = Number(toggleState['shielding.opacity']);
                shielding.setAttribute('stroke-opacity', String(isNaN(shOp) ? 0.15 : shOp));
                // FFZ shielding is computed from baseWidth so it stays at
                // ~200ft regardless of the user's FFZ buffer distance setting.
                // Other categories still derive from finalBufferWidth (their
                // standard is a known constant — 40ft for flight paths, 15ft
                // for everything else).
                let shieldingWidth;
                if (isSolidGreen) {
                    const baseW = globalBaseWidth || (lineThickness * standardRatio);
                    shieldingWidth = 2 * 200 * baseW / 31.5 * shieldingMult;
                } else {
                    const distMultiplier = isBlueFlight ? 5 : 13.3;
                    shieldingWidth = finalBufferWidth * distMultiplier * shieldingMult;
                }
                shielding.setAttribute('stroke-width', String(shieldingWidth));
                if (line.parentNode) line.parentNode.insertBefore(shielding, line.parentNode.firstChild);
            }
        });

        _coreLast = { sig: coreSig, gbw: globalBaseWidth, ourN: document.querySelectorAll(`[${CUSTOM_BUFFER_ATTR}="true"]`).length };
        perfStage('4 rebuild');
        } else { _perf.skips++; perfStage('core-skipped'); }
        // 5. Altitude-marker purple shield circles.
        renderAltitudeShields(globalBaseWidth, lineThickness, standardRatio);
        perfStage('5 alt-shields');
        // 6. KML shielding overlays (loaded async — render whatever's currently in kmlFeatures).
        renderShielding();
        perfStage('6 kml-shielding');
        // 7. Violation dots — assets within Xft of FFZ/FP.
        renderViolations(globalBaseWidth, lineThickness, standardRatio);
        perfStage('7 violations');
        // 8. Coverage Validator pins (re-projected from stored lat/lng).
        renderValidatorPins();
        perfStage('8 validator-pins');
        // 9. Round altitude + make values copyable in altitude popups.
        enhanceAltitudePopups();
        perfStage('9 alt-popups');
        // 10. Toggle satellite base tiles on/off per user preference.
        applyMapBackgroundVisibility();
        perfStage('10 sat-visibility');
        // 11. Orthomosaic brightness + low-res cap (perf optimization).
        applyOrthoSettings();
        perfStage('11 ortho-settings');
        // 11b. Full ortho hide — remove COG layers to kill their tile storm.
        applyOrthoVisibility();
        perfStage('11b ortho-hide');
        // 11b2. Basemap switcher (replacement base under everything).
        applyBasemapLayer();
        perfStage('11b2 basemap');
        // 11b3. USGS terrain overlay (per-view elevation render).
        applyTerrainLayer();
        perfStage('11b3 terrain');
        // 11c. FAA airspace chart overlay (sectional / TAC tile layer).
        applyFaaChartLayer();
        perfStage('11c faa-chart');
        // 11d. Vector airspace boundaries (Class B/C/D/E polygons).
        applyAirspaceVectors();
        perfStage('11d airspace-vectors');
        // 11e. USDA crop-cover overlay.
        applyCropLayer();
        perfStage('11e crops');
        // 11f. Texas RRC wells / pipelines overlay.
        applyRrcLayers();
        perfStage('11f rrc');
        // 11g. TX boundaries (districts / counties / cities / surveys).
        applyTxBoundaries();
        perfStage('11g tx-bounds');
        // 11h. 🌐 Fleet KML layers (data repo fleet-kml/), clipped to the site.
        applyFleetKml();
        perfStage('11h fleet-kml');
        // 11h2. 🚧 Hazard layer (v34.154, #288) — data repo hazards/<site>.geojson.
        applyHazards();
        perfStage('11h2 hazards');
        // 11i. 📶 FCC cell coverage hexes (v34.143) — timed separately for the [perf] line.
        perfTime('cell', applyCellCoverage);
        perfStage('11i cell');
        // 12. Flight-path vertex dots: hide / resize / recolor via CSS.
        applyVertexStyle();
        perfStage('12 vertex-dots');

        // Mark current state as rendered. Heartbeat compares against this
        // and skips re-running if nothing changed since.
        lastUpdateHash = computeUpdateHash();
        perfStage('hash'); _perf.stageT = 0;
    }

    // Hides/restores the Leaflet satellite base tile layer. Driven by the
    // AIM Performance Shield's "Hide satellite base tiles" toggle, which
    // broadcasts PERF_TOGGLE messages on the AIM_CONTROL_CHANNEL. The
    // implementation lives here (not in Perf Shield) because we already
    // have a robust Leaflet map reference via getLeafletMap().
    //
    // Heuristic for "is this a satellite layer": tile URLs commonly contain
    // identifiable strings (esri, arcgis, world_imagery, mapbox.satellite,
    // bing, virtualearth, google satellite, generic /satellite|aerial|imagery).
    // Orthomosaics are typically served from the host app's own CDN with
    // site/user identifiers in the URL — they should NOT match these patterns.
    //
    // We use `_container.style.display = 'none'` (not setOpacity(0)) so the
    // browser skips the tile-image paint entirely. Cache _aimHidden on the
    // layer so we know to restore. Errors are swallowed — if Leaflet internals
    // change, we fail open (no hide, visible satellite).
    let perfHideSatellite = false;     // mirrors AIM Perf Shield toggle state
    // Ortho low-res lives in Perf Shield (v1.7+) — moved there for
    // discoverability since it's a performance lever, not a style choice.
    // Map Styler still implements the actual cap (it owns the ortho tile
    // layer) but reads the user preference from these locals, which Perf
    // Shield drives via PERF_TOGGLE messages on AIM_CONTROL_CHANNEL.
    let perfOrthoLowRes = false;
    let perfOrthoLowResZoom = 15;
    // Full ortho hide (v34.78). Distinct from low-res: this REMOVES the
    // orthomosaic COG layers from the map entirely so their tiles stop
    // being fetched. On sites that stack dozens of COG ortho layers (e.g.
    // 1153 — ~50 layers), that tile storm is the real cause of the freeze
    // when a heavy mission opens and zooms in. Driven by Perf Shield's
    // "Hide orthomosaic imagery" toggle (PERF_TOGGLE key 'hide-ortho').
    let perfHideOrtho = false;
    // Basemap-override flag — declared up here because
    // applyMapBackgroundVisibility reads it and can run before the
    // basemap block executes (same TDZ lesson as the FAA chart state).
    let basemapOverrideActive = false;
    let basemapPreviewActive = false;      // v34.142: survey capture borrowing Esri imagery (BASEMAP_PREVIEW)
    let _aimBasemapPreviewLayer = null;
    // FAA chart overlay state — declared up here (not next to its functions
    // further down) because applyMapBackgroundVisibility references
    // _aimChartLayer and can run early; see the TDZ lesson in
    // feedback_perf_shield_tdz_pattern.
    let _aimChartLayer = null;      // live TileLayer we added
    let _aimChartLayerKey = '';     // source key it was built for
    let _aimChartLayerMap = null;   // map instance it was added to
    const _SAT_URL_PATTERNS = [
        /esri/i, /arcgis/i, /world_?imagery/i,
        /mapbox.*satellite/i, /tiles?\.virtualearth/i,
        /google.*satellite/i, /bing/i,
        /\/satellite\//i, /\/aerial\//i, /\/imagery\//i,
        /maptiler.*satellite/i,
        // HERE Maps — Percepto's actual base map. Template URLs contain
        // `{type}` literally, so /satellite/i above doesn't match. Targeting
        // the API host catches both the imagery layer and the labels overlay
        // (Percepto loads both as separate tile layers).
        /maps\.hereapi\.com/i,
    ];
    // Tracks URLs we've already logged so the per-runUpdate sweep doesn't
    // spam the console with the same diagnostic line every tick.
    const _seenTileLayerUrls = new Set();
    // Remote Ops (/#/remote-ops) is the fleet overview — a world-zoom map with
    // no site. A replacement basemap / hide-satellite left it BLANK there until
    // the pilot zoomed in (2026-11-17, RO profile has the Esri basemap on), so
    // on that page the basemap replacement is skipped. Hide satellite still works.
    function isRemoteOpsPage() {
        let h = '';
        try { h = window.top.location.hash || ''; } catch (e) { h = location.hash || ''; }
        return /^#\/remote-ops(\/|\?|$)/.test(h);
    }
    function applyMapBackgroundVisibility() {
        // Hide the HERE base when the Perf Shield toggle says so OR when a
        // replacement basemap is active (both restore through _aimHidden).
        // Hide satellite is the pilot's explicit choice — honoured on Remote Ops too.
        // Only the basemap REPLACEMENT is skipped there (it left the map blank).
        const hide = perfHideSatellite === true || (!isRemoteOpsPage() && (basemapOverrideActive === true || basemapPreviewActive === true));
        const map = getLeafletMap();
        if (!map || typeof map.eachLayer !== 'function') return;
        try {
            let matchedAny = false;
            map.eachLayer(layer => {
                if (!layer || !layer._url || typeof layer._url !== 'string') return;
                const url = layer._url;
                // Never treat OUR FAA chart overlay as a satellite base —
                // its tiles.arcgis.com URL matches /arcgis/i below, so
                // hide-satellite would hide the chart the moment both are
                // on (v34.86 bug, caught by the probe). Match on the FAA
                // AIS org id so the console-probe layer is excluded too.
                if (layer === _aimChartLayer || layer === _aimBasemapLayer || layer === _aimBasemapPreviewLayer || /ssFJjBXIUyZDrSYZ/.test(url)) return;
                // Diagnostic: print every unique tile layer URL once. Helps
                // identify Percepto's actual satellite provider when our
                // built-in patterns don't match. Always logs (not just when
                // hide is on) so user can see candidates in the console.
                if (!_seenTileLayerUrls.has(url)) {
                    _seenTileLayerUrls.add(url);
                    console.log(`${TAG} tile layer present: ${url}`);
                }
                const isSatellite = _SAT_URL_PATTERNS.some(p => p.test(url));
                if (!isSatellite) return;
                matchedAny = true;
                const container = layer._container;
                if (!container) return;
                if (hide) {
                    if (!layer._aimHidden) {
                        layer._aimHidden = true;
                        layer._aimOrigDisplay = container.style.display;
                        container.style.display = 'none';
                        console.log(`${TAG} hiding satellite base: ${url}`);
                    }
                } else if (layer._aimHidden) {
                    container.style.display = layer._aimOrigDisplay || '';
                    layer._aimHidden = false;
                }
            });
            // Diagnostic: warn ONCE per session if hide is on, we've seen
            // at least one tile layer, but none matched our satellite
            // patterns. Flags the case where the provider URL isn't in
            // _SAT_URL_PATTERNS. The seenTileLayers guard avoids a false
            // alarm when applyMapBackgroundVisibility runs BEFORE Leaflet
            // has added the host's tile layers (we're just too early — not
            // a pattern miss).
            if (hide && !matchedAny && _seenTileLayerUrls.size > 0 && !applyMapBackgroundVisibility._warnedNoMatch) {
                applyMapBackgroundVisibility._warnedNoMatch = true;
                console.warn(`${TAG} hide-satellite is ON but no tile layer matched satellite URL patterns. See "tile layer present:" lines above and share the satellite URL so we can add the pattern.`);
            }
        } catch (e) {
            console.warn(`${TAG} applyMapBackgroundVisibility failed:`, e);
        }
    }

    // Restore satellite visibility on any layer we hid. Called from cleanup()
    // when the styler deactivates so the user doesn't see a blank map after
    // turning the master off.
    function restoreMapBackground() {
        const map = getLeafletMap();
        if (!map || typeof map.eachLayer !== 'function') return;
        try {
            map.eachLayer(layer => {
                if (layer && layer._aimHidden && layer._container) {
                    layer._container.style.display = layer._aimOrigDisplay || '';
                    layer._aimHidden = false;
                }
            });
        } catch (e) {}
    }

    // Orthomosaic customizations: brightness filter + low-res tile cap.
    // Identifies ortho TileLayers by URL pattern (Percepto's COG-backed
    // tiles use `user_tile_<siteID>_…` identifiers + cloudfront `/cog/tiles/`
    // paths). Apply runs from runUpdate so toggle changes settle within one
    // heartbeat cycle.
    //
    // Brightness: CSS `filter: brightness(X)` on the layer's `_container`.
    // GPU-accelerated, near-zero runtime cost.
    //
    // Low-res cap: set `layer.options.maxNativeZoom = N`. Leaflet then caps
    // tile fetches at zoom N and auto-upsamples (blurrier but ~10× fewer
    // tile requests at deep zoom). `layer.redraw()` flushes existing tiles.
    // Original `maxNativeZoom` is cached on the layer as `_aimOrigMaxNativeZoom`
    // so we can restore.
    const _ORTHO_URL_PATTERNS = [
        /user_tile_\d+/i,           // Percepto site-ortho identifier (cloudfront COG)
        /cog\/tiles\/.*\.tif/i,     // generic COG tile-server URL with .tif source
        // DroneDeploy-hosted orthomosaics — on many sites these are the
        // BULK of the ortho layers (e.g. 1153 stacks ~40 of them) and the
        // patterns above miss them entirely (no user_tile / no .tif). Path
        // always carries `/orthomosaic/`, so target that to stay precise
        // and avoid catching any non-ortho dronedeploy layer.
        /dronedeploy\.com\/.*\/orthomosaic\//i,
    ];
    const _seenOrthoUrls = new Set();
    function applyOrthoSettings() {
        const masterOn = toggleState['ortho.show'] !== false;
        if (!masterOn) { restoreOrthoSettings(); return; }
        const brightness = Number(toggleState['ortho.brightness']);
        // Low-res cap is driven by Perf Shield (see perfOrthoLowRes decl).
        const lowRes = perfOrthoLowRes === true;
        const maxZoom = Number(perfOrthoLowResZoom) || 15;
        const map = getLeafletMap();
        if (!map || typeof map.eachLayer !== 'function') return;
        try {
            map.eachLayer(layer => {
                if (!layer || !layer._url || typeof layer._url !== 'string') return;
                const url = layer._url;
                if (!_ORTHO_URL_PATTERNS.some(p => p.test(url))) return;
                if (!_seenOrthoUrls.has(url)) {
                    _seenOrthoUrls.add(url);
                    console.log(`${TAG} ortho layer detected: ${url.substring(0, 120)}…`);
                }
                // Brightness
                const container = layer._container;
                if (container) {
                    const desiredFilter = (!isNaN(brightness) && brightness !== 1.0) ? `brightness(${brightness})` : '';
                    if (container.style.filter !== desiredFilter) {
                        container.style.filter = desiredFilter;
                    }
                }
                // Low-res cap
                if (layer.options && layer.options) {
                    if (layer._aimOrigMaxNativeZoom === undefined) {
                        layer._aimOrigMaxNativeZoom = layer.options.maxNativeZoom !== undefined
                            ? layer.options.maxNativeZoom
                            : null;
                    }
                    const desiredMaxZoom = lowRes ? maxZoom : layer._aimOrigMaxNativeZoom;
                    const current = layer.options.maxNativeZoom !== undefined ? layer.options.maxNativeZoom : null;
                    if (desiredMaxZoom !== current) {
                        if (desiredMaxZoom === null) {
                            delete layer.options.maxNativeZoom;
                        } else {
                            layer.options.maxNativeZoom = desiredMaxZoom;
                        }
                        try { if (typeof layer.redraw === 'function') layer.redraw(); } catch (e) {}
                        console.log(`${TAG} ortho maxNativeZoom: ${desiredMaxZoom === null ? 'native' : desiredMaxZoom}`);
                    }
                }
            });
        } catch (e) {
            console.warn(`${TAG} applyOrthoSettings failed:`, e);
        }
    }

    function restoreOrthoSettings() {
        const map = getLeafletMap();
        if (!map || typeof map.eachLayer !== 'function') return;
        try {
            map.eachLayer(layer => {
                if (!layer || !layer._url || !_ORTHO_URL_PATTERNS.some(p => p.test(layer._url))) return;
                if (layer._container) layer._container.style.filter = '';
                if (layer._aimOrigMaxNativeZoom !== undefined) {
                    if (layer._aimOrigMaxNativeZoom === null) {
                        delete layer.options.maxNativeZoom;
                    } else {
                        layer.options.maxNativeZoom = layer._aimOrigMaxNativeZoom;
                    }
                    try { if (typeof layer.redraw === 'function') layer.redraw(); } catch (e) {}
                    delete layer._aimOrigMaxNativeZoom;
                }
            });
        } catch (e) {}
    }

    // Full ortho hide: remove the orthomosaic COG layers from the map so
    // Leaflet stops fetching their tiles altogether. We can't use
    // display:none — the browser still fetches <img> tiles inside a hidden
    // container, so the network storm (the actual freeze on COG-heavy
    // sites) would continue. removeLayer is the only thing that truly
    // stops it. We stash the removed layer refs so toggling the option
    // back off re-adds them (no page reload needed). The heartbeat re-runs
    // this so any ortho layer Percepto adds later (e.g. on nav) also gets
    // removed while the toggle is on.
    const _aimRemovedOrtho = new Set();
    function applyOrthoVisibility() {
        const map = getLeafletMap();
        if (!map || typeof map.eachLayer !== 'function') return;
        try {
            if (perfHideOrtho) {
                // Collect first, then remove — never mutate during eachLayer.
                const toRemove = [];
                map.eachLayer(layer => {
                    if (!layer || !layer._url || typeof layer._url !== 'string') return;
                    if (_ORTHO_URL_PATTERNS.some(p => p.test(layer._url))) toRemove.push(layer);
                });
                toRemove.forEach(layer => {
                    try { map.removeLayer(layer); _aimRemovedOrtho.add(layer); } catch (e) {}
                });
                if (toRemove.length) {
                    console.log(`${TAG} hide-ortho: removed ${toRemove.length} ortho layer(s) — tile fetches stopped (${_aimRemovedOrtho.size} stashed)`);
                }
            } else if (_aimRemovedOrtho.size) {
                restoreOrthoVisibility();
            }
        } catch (e) {
            console.warn(`${TAG} applyOrthoVisibility failed:`, e);
        }
    }

    // Re-add every ortho layer we removed. Called when the user turns the
    // hide off, and from cleanup() so deactivating the styler never strands
    // the user with missing imagery they can't get back without a reload.
    function restoreOrthoVisibility() {
        const map = getLeafletMap();
        if (!map) { _aimRemovedOrtho.clear(); return; }
        let restored = 0;
        _aimRemovedOrtho.forEach(layer => {
            try {
                if (typeof map.hasLayer === 'function' && map.hasLayer(layer)) return; // already back
                map.addLayer(layer);
                restored++;
            } catch (e) {}
        });
        _aimRemovedOrtho.clear();
        if (restored) console.log(`${TAG} hide-ortho OFF: restored ${restored} ortho layer(s)`);
    }

    // FAA airspace chart overlay (v34.86). The FAA's Aeronautical
    // Information Services hosts its rasterized VFR charts as public
    // ArcGIS tile services updated on the 56-day chart cycle — we add one
    // as a translucent L.tileLayer. It lives in Leaflet's tilePane (under
    // every vector pane, so FPs/FFZs/markers/our overlays stay on top);
    // zIndex 9990 puts it above the basemap + ortho COG layers. Added /
    // removed via map.addLayer/removeLayer — like hide-ortho, a hidden
    // tile layer still fetches tiles, so OFF must mean removed. NOTE the
    // ArcGIS tile path is /tile/{z}/{y}/{x} — y BEFORE x.
    // Basemap switcher (v34.108). Our replacement layer sits at zIndex 0
    // (under orthos + charts); the HERE layers hide via the same container
    // display mechanism as hide-satellite. IMPORTANT: Esri URLs match
    // _SAT_URL_PATTERNS, so applyMapBackgroundVisibility must exempt
    // _aimBasemapLayer (same trap as the FAA chart in v34.87).
    const BASEMAP_SOURCES = {
        esri: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', maxNative: 19, attribution: 'Esri, Maxar, Earthstar Geographics' },
        usgs: { url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}', maxNative: 16, attribution: 'USGS' },
        // v34.139: CARTO's public basemap CDN went key-required (tiles render
        // an "API KEY REQUIRED" watermark) — swapped to Esri's keyless
        // Dark/Light Gray Canvas. Option keys stay 'carto-*' so saved
        // basemap.source prefs keep resolving.
        'carto-dark': { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', maxNative: 16, attribution: 'Esri, HERE, Garmin, © OpenStreetMap contributors' },
        'carto-light': { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', maxNative: 16, attribution: 'Esri, HERE, Garmin, © OpenStreetMap contributors' },
        osm: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maxNative: 19, attribution: '© OpenStreetMap contributors' },
    };
    const BASEMAP_CUSTOM_KEY = 'aim-basemap-custom-url';
    let _aimBasemapLayer = null;
    let _aimBasemapKey = '';
    let _aimBasemapMap = null;
    function basemapSetCustomUrl() {
        const cur = gmGet(BASEMAP_CUSTOM_KEY, '');
        const url = prompt('Custom basemap XYZ tile URL template ({z}/{x}/{y}, {y} may be swapped):\n\nUse a source you have rights to.', cur || 'https://');
        if (url === null) return;
        if (!/\{z\}/.test(url) || !/\{x\}/.test(url) || !/\{y\}/.test(url)) {
            showKMLToast('URL must contain {z}, {x} and {y} placeholders.', 6000);
            return;
        }
        gmSet(BASEMAP_CUSTOM_KEY, url.trim());
        showKMLToast('Custom basemap saved — pick "Custom tile URL…" as the base layer.', 6000);
        removeBasemapLayer();
        applyBasemapLayer();
    }
    function applyBasemapLayer() {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;
        try {
            // Remote Ops keeps Percepto's base map. Hide satellite base tiles (Perf
            // Shield) means NO base imagery at all — it takes our replacement
            // basemap down too, not only Percepto's (pilot request 2026-11-17).
            const enabled = toggleState['basemap.enabled'] !== false && !isRemoteOpsPage() && perfHideSatellite !== true;
            const source = String(toggleState['basemap.source'] || 'percepto');
            if (!enabled || source === 'percepto') {
                basemapOverrideActive = false;
                removeBasemapLayer();
                return;
            }
            let spec = BASEMAP_SOURCES[source];
            if (source === 'custom') {
                const cu = gmGet(BASEMAP_CUSTOM_KEY, '');
                if (!cu) { showKMLToast('No custom tile URL set — use "Set custom tile URL" first.', 5000); basemapOverrideActive = false; removeBasemapLayer(); return; }
                spec = { url: cu, maxNative: 20, attribution: 'custom' };
            }
            if (!spec) { basemapOverrideActive = false; removeBasemapLayer(); return; }
            basemapOverrideActive = true;
            const key = `${source}|${spec.url}`;
            if (!_aimBasemapLayer || _aimBasemapKey !== key || _aimBasemapMap !== map) {
                removeBasemapLayer();
                basemapOverrideActive = true;
                const layer = makeAimTileLayer(spec.url, {
                    maxNativeZoom: spec.maxNative, maxZoom: 23, zIndex: 0,
                    attribution: spec.attribution,
                });
                if (!layer) { console.warn(`${TAG} basemap: no TileLayer constructor reachable`); return; }
                map.addLayer(layer);
                _aimBasemapLayer = layer;
                _aimBasemapKey = key;
                _aimBasemapMap = map;
                console.log(`${TAG} basemap → ${source}`);
            }
            if (_aimBasemapLayer && typeof map.hasLayer === 'function' && !map.hasLayer(_aimBasemapLayer)) {
                map.addLayer(_aimBasemapLayer);
            }
        } catch (e) {
            console.warn(`${TAG} applyBasemapLayer failed:`, e);
        }
    }
    function removeBasemapLayer() {
        if (!_aimBasemapLayer) return;
        try {
            const map = _aimBasemapMap || getLeafletMap();
            if (map && typeof map.removeLayer === 'function') map.removeLayer(_aimBasemapLayer);
        } catch (e) {}
        _aimBasemapLayer = null;
        _aimBasemapKey = '';
        _aimBasemapMap = null;
        console.log(`${TAG} basemap → Percepto default`);
    }
    // Terrain overlay (v34.112). SITE-LOCKED render: one exportImage for
    // the site bounds + terrain.radiusMi (default 1 mi), reused until the
    // site / mode / radius / colors change. v34.111 re-rendered per VIEW
    // on every moveend — "running very rough" (user) — and the colors
    // shifted as you panned. Site-locking fixes both: one fetch, stable
    // normalization over the site area. Local-color mode builds a 256-row
    // colormap from the three CP color pickers (verified: ~5 KB GET is
    // accepted by the service).
    const TERRAIN_URL = 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage';
    const TERRAIN_PRESET_RULES = {
        contour2: '{"rasterFunction":"Preset 2ft Contour Interval"}',
        contour5: '{"rasterFunction":"Preset 5ft Contour Interval"}',
        contour10: '{"rasterFunction":"Preset 10ft Contour Interval"}',
        slope: '{"rasterFunction":"Slope Map"}',
        hillshade: '{"rasterFunction":"Hillshade Multidirectional"}',
    };
    let _terrainLayer = null;
    let _terrainKey = '';
    let _terrainMap = null;
    let _terrainRebuildT = null;
    let _terrainScheduledKey = '';
    const TERRAIN_LEGEND_ID = 'aim-terrain-legend';
    function removeTerrainLegend() {
        const el = document.getElementById(TERRAIN_LEGEND_ID);
        if (el) el.remove();
    }
    // On-map altitude legend for the color mode: gradient bar + the real
    // min/max feet for the rendered area (from computeStatisticsHistograms
    // — pixelSize 30 m keeps the request under the service's size limit).
    function terrainFetchLegendStats(x1, y1, x2, y2, radiusMi, forKey) {
        if (typeof GM_xmlhttpRequest !== 'function') return;
        const params = new URLSearchParams({
            geometry: JSON.stringify({ xmin: x1, ymin: y1, xmax: x2, ymax: y2, spatialReference: { wkid: 3857 } }),
            geometryType: 'esriGeometryEnvelope',
            pixelSize: '{"x":30,"y":30}',
            f: 'json',
        });
        GM_xmlhttpRequest({
            method: 'GET',
            url: `https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/computeStatisticsHistograms?${params.toString()}`,
            timeout: 25000,
            onload: (resp) => {
                if (_terrainKey !== forKey) return;   // superseded
                let st = null;
                try { st = (JSON.parse(resp.responseText).statistics || [])[0]; } catch (e) {}
                if (!st || typeof st.min !== 'number') { console.warn(`${TAG} terrain legend: stats unavailable`); return; }
                renderTerrainLegend(Math.round(st.min * 3.28084), Math.round(st.max * 3.28084), radiusMi);
            },
            onerror: () => console.warn(`${TAG} terrain legend: stats fetch failed`),
            ontimeout: () => console.warn(`${TAG} terrain legend: stats fetch timed out`),
        });
    }
    function renderTerrainLegend(minFt, maxFt, radiusMi) {
        const map = getLeafletMap();
        if (!map || typeof map.getContainer !== 'function') return;
        removeTerrainLegend();
        const lo = String(toggleState['terrain.colLow'] || '#2e8b57');
        const mid = String(toggleState['terrain.colMid'] || '#ffe08a');
        const hi = String(toggleState['terrain.colHigh'] || '#ffffff');
        const midFt = Math.round((minFt + maxFt) / 2);
        const el = document.createElement('div');
        el.id = TERRAIN_LEGEND_ID;
        // Bottom-RIGHT, stacked directly above Percepto's GPS coordinate
        // box (user placement request 2026-07-03).
        el.style.cssText = 'position:absolute;right:10px;bottom:78px;z-index:900;pointer-events:none;'
            + 'background:rgba(16,22,31,0.85);border:1px solid rgba(122,223,230,0.4);border-radius:6px;'
            + 'padding:5px 10px;color:#dfe9f0;font:600 11px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;'
            + 'box-shadow:0 2px 8px rgba(0,0,0,0.4);';
        el.innerHTML = `
            <div style="margin-bottom:3px;opacity:0.75;">Elevation (site ± ${radiusMi} mi)</div>
            <div style="width:170px;height:10px;border-radius:3px;background:linear-gradient(90deg, ${lo}, ${mid}, ${hi});"></div>
            <div style="display:flex;justify-content:space-between;width:170px;margin-top:2px;">
                <span>${minFt.toLocaleString()} ft</span><span style="opacity:0.7">${midFt.toLocaleString()}</span><span>${maxFt.toLocaleString()} ft</span>
            </div>`;
        try { map.getContainer().appendChild(el); } catch (e) {}
    }
    function terrainHex2Rgb(hex, fallback) {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        const h = m ? m[1] : fallback.slice(1);
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    function terrainLocalColorRule() {
        const lo = terrainHex2Rgb(toggleState['terrain.colLow'], '#2e8b57');
        const mid = terrainHex2Rgb(toggleState['terrain.colMid'], '#ffe08a');
        const hi = terrainHex2Rgb(toggleState['terrain.colHigh'], '#ffffff');
        const cm = [];
        for (let v = 0; v < 256; v++) {
            let a, b2, t;
            if (v < 128) { a = lo; b2 = mid; t = v / 127; }
            else { a = mid; b2 = hi; t = (v - 128) / 127; }
            cm.push([v,
                Math.round(a[0] + (b2[0] - a[0]) * t),
                Math.round(a[1] + (b2[1] - a[1]) * t),
                Math.round(a[2] + (b2[2] - a[2]) * t)]);
        }
        return JSON.stringify({
            rasterFunction: 'Colormap',
            rasterFunctionArguments: {
                Colormap: cm,
                Raster: { rasterFunction: 'Stretch', rasterFunctionArguments: { StretchType: 6, DRA: true, Min: 0, Max: 255, Gamma: [1], UseGamma: true } },
            },
        });
    }
    function applyTerrainLayer() {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;
        try {
            if (toggleState['terrain.show'] !== true) { removeTerrainLayer(); return; }
            const L = _stylerL();
            if (!L || typeof L.imageOverlay !== 'function') return;
            const sid = getCurrentSiteID();
            if (!sid) { removeTerrainLayer(); return; }
            // Reuse the RRC site-bounds cache (all entities + base fallback).
            const bbox = rrcEnsureSiteBBox(sid);
            if (_rrcSiteBBox.loading) return;   // re-applies when the fetch lands
            const rawR = Number(toggleState['terrain.radiusMi']);
            const radiusMi = isNaN(rawR) ? 1 : rawR;
            let w0, s0, e0, n0;
            if (bbox && _rrcSiteBBox.nonBaseN > 0) {
                [w0, s0, e0, n0] = bbox;
            } else if (_rrcSiteBBox.basePts && _rrcSiteBBox.basePts.length) {
                const bp = _rrcSiteBBox.basePts[0];
                w0 = e0 = bp.lng; s0 = n0 = bp.lat;
            } else {
                removeTerrainLayer();
                return;
            }
            const midLat = (s0 + n0) / 2;
            const radFt = radiusMi * 5280;
            const dLat = radFt / 364000;
            const dLng = radFt / (364000 * Math.cos(midLat * Math.PI / 180));
            const west = w0 - dLng, south = s0 - dLat, east = e0 + dLng, north = n0 + dLat;
            const mode = String(toggleState['terrain.mode'] || 'local-color');
            const rule = mode === 'local-color' ? terrainLocalColorRule() : (TERRAIN_PRESET_RULES[mode] || TERRAIN_PRESET_RULES.hillshade);
            const rawOp = Number(toggleState['terrain.opacity']);
            const opacity = isNaN(rawOp) ? 0.6 : rawOp;
            const key = `${sid}|${mode}|${radiusMi}|${rule.length}|${toggleState['terrain.colLow']}|${toggleState['terrain.colMid']}|${toggleState['terrain.colHigh']}`;
            if (_terrainLayer && _terrainKey === key && _terrainMap === map) {
                if (typeof _terrainLayer.setOpacity === 'function' && _terrainLayer.options.opacity !== opacity) _terrainLayer.setOpacity(opacity);
                if (typeof map.hasLayer === 'function' && !map.hasLayer(_terrainLayer)) map.addLayer(_terrainLayer);
                return;
            }
            // Debounce rebuilds: a color-picker drag fires a toggle change
            // per tick and each rebuild is a full server render. Rebuild
            // 450 ms after the settings stop moving.
            if (_terrainLayer && _terrainScheduledKey !== key) {
                _terrainScheduledKey = key;
                clearTimeout(_terrainRebuildT);
                _terrainRebuildT = setTimeout(() => {
                    _terrainRebuildT = null;
                    _terrainScheduledKey = '';
                    _terrainKey = '';        // force the rebuild path
                    applyTerrainLayer();
                }, 450);
                return;
            }
            _terrainScheduledKey = '';
            const merc = (lng, lat) => {
                const x = lng * 20037508.342789244 / 180;
                const y = Math.log(Math.tan((90 + lat) * Math.PI / 360)) / (Math.PI / 180) * 20037508.342789244 / 180;
                return [x, y];
            };
            const [x1, y1] = merc(west, south);
            const [x2, y2] = merc(east, north);
            // Fixed-area render sized for pad-level detail (~1600 px max dim).
            const aspect = Math.abs((x2 - x1) / Math.max(1, (y2 - y1)));
            let w = 1600, h = 1600;
            if (aspect >= 1) h = Math.max(256, Math.round(1600 / aspect));
            else w = Math.max(256, Math.round(1600 * aspect));
            const params = new URLSearchParams({
                bbox: `${x1},${y1},${x2},${y2}`, bboxSR: '3857', imageSR: '3857',
                size: `${w},${h}`, format: 'png32', transparent: 'true',
                renderingRule: rule, f: 'image',
            });
            const fresh = L.imageOverlay(`${TERRAIN_URL}?${params.toString()}`,
                [[south, west], [north, east]],
                { opacity, pane: 'tilePane', zIndex: 9992, interactive: false });
            fresh.addTo(map);
            const stale = _terrainLayer;
            _terrainLayer = fresh;
            _terrainKey = key;
            _terrainMap = map;
            // Swap on LOAD — the old render stays visible until the new
            // image has actually arrived (fixed-delay removal left a blank
            // window during slow server renders). 10 s failsafe.
            if (stale) {
                let swapped = false;
                const drop = () => { if (swapped) return; swapped = true; try { map.removeLayer(stale); } catch (e) {} };
                try { fresh.on('load', drop); } catch (e) {}
                setTimeout(drop, 10000);
            }
            if (mode === 'local-color') terrainFetchLegendStats(x1, y1, x2, y2, radiusMi, key);
            else removeTerrainLegend();
            console.log(`${TAG} terrain: site-locked render (${mode}, ${radiusMi} mi around site, ${w}×${h})`);
        } catch (e) {
            console.warn(`${TAG} applyTerrainLayer failed:`, e);
        }
    }
    function removeTerrainLayer() {
        clearTimeout(_terrainRebuildT);
        _terrainRebuildT = null;
        _terrainScheduledKey = '';
        if (!_terrainLayer) return;
        try {
            const map = _terrainMap || getLeafletMap();
            if (map && typeof map.removeLayer === 'function') map.removeLayer(_terrainLayer);
        } catch (e) {}
        _terrainLayer = null;
        _terrainKey = '';
        _terrainMap = null;
        removeTerrainLegend();
        console.log(`${TAG} terrain overlay removed`);
    }
    const _FAA_CHART_SOURCES = {
        sectional: {
            url: 'https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/VFR_Sectional/MapServer/tile/{z}/{y}/{x}',
            minNativeZoom: 8, maxNativeZoom: 12,   // verified: 404 outside 8–12
        },
        terminal: {
            url: 'https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/VFR_Terminal/MapServer/tile/{z}/{y}/{x}',
            minNativeZoom: 10, maxNativeZoom: 12,  // verified: 404 outside 10–12; coverage = Class B areas only
        },
    };
    // (State lives up by the perf flags — see the TDZ note there.)

    // Build a TileLayer without assuming a global L: prefer the page's
    // Leaflet (unsafeWindow.L — same source the Map-init prototype patch
    // uses), else clone the constructor off an existing tile layer already
    // on the map (the HERE basemap is always there).
    function makeAimTileLayer(url, opts) {
        const _L = (typeof unsafeWindow !== 'undefined' && unsafeWindow.L) ? unsafeWindow.L : (window.L || null);
        if (_L && typeof _L.tileLayer === 'function') return _L.tileLayer(url, opts);
        const map = getLeafletMap();
        let donor = null;
        if (map && typeof map.eachLayer === 'function') {
            map.eachLayer(l => { if (!donor && l && l._url && typeof l.getTileUrl === 'function') donor = l; });
        }
        if (donor) return new donor.constructor(url, opts);
        return null;
    }

    function applyFaaChartLayer() {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;
        try {
            if (toggleState['faachart.show'] !== true) { removeFaaChartLayer(); return; }
            const source = String(toggleState['faachart.source'] || 'sectional');
            const spec = _FAA_CHART_SOURCES[source] || _FAA_CHART_SOURCES.sectional;
            const rawOpacity = Number(toggleState['faachart.opacity']);
            const opacity = isNaN(rawOpacity) ? 0.55 : rawOpacity;
            if (!_aimChartLayer || _aimChartLayerKey !== source || _aimChartLayerMap !== map) {
                removeFaaChartLayer();
                const layer = makeAimTileLayer(spec.url, {
                    opacity,
                    minNativeZoom: spec.minNativeZoom,
                    maxNativeZoom: spec.maxNativeZoom,
                    maxZoom: 23,
                    zIndex: 9990,
                    attribution: 'FAA AIS',
                });
                if (!layer) {
                    console.warn(`${TAG} FAA chart: no Leaflet TileLayer constructor reachable — overlay unavailable`);
                    return;
                }
                map.addLayer(layer);
                _aimChartLayer = layer;
                _aimChartLayerKey = source;
                _aimChartLayerMap = map;
                console.log(`${TAG} FAA chart overlay ON (${source}, opacity ${opacity})`);
            } else {
                if (typeof _aimChartLayer.setOpacity === 'function' && _aimChartLayer.options.opacity !== opacity) {
                    _aimChartLayer.setOpacity(opacity);
                }
                // Re-add if Percepto's layer churn dropped it (e.g. site nav).
                if (typeof map.hasLayer === 'function' && !map.hasLayer(_aimChartLayer)) {
                    map.addLayer(_aimChartLayer);
                }
            }
        } catch (e) {
            console.warn(`${TAG} applyFaaChartLayer failed:`, e);
        }
    }

    function removeFaaChartLayer() {
        if (!_aimChartLayer) return;
        try {
            const map = _aimChartLayerMap || getLeafletMap();
            if (map && typeof map.removeLayer === 'function') map.removeLayer(_aimChartLayer);
            console.log(`${TAG} FAA chart overlay removed`);
        } catch (e) {}
        _aimChartLayer = null;
        _aimChartLayerKey = '';
        _aimChartLayerMap = null;
    }

    // USDA Cropland Data Layer overlay (v34.91). CroplandCROS image
    // service (pdi.scinet.usda.gov) wrapped as a Leaflet tile layer whose
    // getTileUrl builds an exportImage request per tile. "Dusted crops"
    // mode sends a Remap→Colormap renderingRule so only duster-relevant
    // classes render (official CDL colors), everything else transparent —
    // verified live over Midland (cotton/wheat/sorghum fields only).
    // Latest CDL year read from the service's timeExtent on first enable.
    const CDL_IMAGE_URL = 'https://pdi.scinet.usda.gov/image/rest/services/CDL_WM/ImageServer';
    // (Crop class table CDL_DUSTED lives above the TOGGLES schema.)
    const CDL_TIME_FALLBACK = 1735689600000;   // 2025-01-01 — latest at build time
    let _aimCropLayer = null;
    let _aimCropLayerKey = '';
    let _aimCropLayerMap = null;
    let _cdlTimeMs = null;
    let _cdlTimeFetching = false;
    function fetchCdlLatestTime() {
        if (_cdlTimeMs || _cdlTimeFetching || typeof GM_xmlhttpRequest !== 'function') return;
        _cdlTimeFetching = true;
        GM_xmlhttpRequest({
            method: 'GET', url: `${CDL_IMAGE_URL}?f=json`, timeout: 20000,
            onload: (resp) => {
                _cdlTimeFetching = false;
                try {
                    const j = JSON.parse(resp.responseText);
                    const te = j && j.timeInfo && j.timeInfo.timeExtent;
                    if (Array.isArray(te) && te[1]) {
                        _cdlTimeMs = te[1];
                        console.log(`${TAG} CDL latest year timestamp: ${new Date(_cdlTimeMs).toISOString().substring(0, 10)}`);
                        // Rebuild so tiles pick up the real year.
                        if (_aimCropLayer) { removeCropLayer(); applyCropLayer(); }
                        return;
                    }
                } catch (e) {}
                _cdlTimeMs = CDL_TIME_FALLBACK;
            },
            onerror: () => { _cdlTimeFetching = false; _cdlTimeMs = CDL_TIME_FALLBACK; },
            ontimeout: () => { _cdlTimeFetching = false; _cdlTimeMs = CDL_TIME_FALLBACK; },
        });
    }
    function cdlHexToRgb(hex, fallback) {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        const h = m ? m[1] : String(fallback).slice(1);
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    // Rule reflects the per-crop toggles: hidden crops drop out of the
    // Remap entirely (transparent); colors come from the pickers.
    // Returns null when every crop is hidden — caller shows nothing.
    function cdlRenderingRule() {
        const inputRanges = [], outputValues = [], colormap = [];
        CDL_DUSTED.forEach(([code, name, hex]) => {
            if (toggleState[`crop.${code}.show`] === false) return;
            const [r, g, b] = cdlHexToRgb(toggleState[`crop.${code}.color`], hex);
            inputRanges.push(code, code + 1);
            outputValues.push(code);
            colormap.push([code, r, g, b]);
        });
        if (!colormap.length) return null;
        return JSON.stringify({
            rasterFunction: 'Colormap',
            rasterFunctionArguments: {
                Colormap: colormap,
                Raster: {
                    rasterFunction: 'Remap',
                    rasterFunctionArguments: { InputRanges: inputRanges, OutputValues: outputValues, AllowUnmatched: false },
                },
            },
        });
    }
    function applyCropLayer() {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;
        try {
            if (toggleState['crops.show'] !== true) { removeCropLayer(); return; }
            fetchCdlLatestTime();
            const mode = String(toggleState['crops.mode'] || 'dusted');
            const rawOpacity = Number(toggleState['crops.opacity']);
            const opacity = isNaN(rawOpacity) ? 0.7 : rawOpacity;
            const timeMs = _cdlTimeMs || CDL_TIME_FALLBACK;
            const rule = mode === 'dusted' ? cdlRenderingRule() : null;
            if (mode === 'dusted' && !rule) {
                // Every crop hidden — nothing to render.
                removeCropLayer();
                return;
            }
            const key = `${mode}|${timeMs}|${rule || ''}`;
            if (!_aimCropLayer || _aimCropLayerKey !== key || _aimCropLayerMap !== map) {
                removeCropLayer();
                const layer = makeAimTileLayer('', {
                    opacity,
                    minNativeZoom: 6, maxNativeZoom: 15,   // CDL is 10 m — z15 is native detail; upscale beyond
                    maxZoom: 23,
                    zIndex: 9991,   // above the sectional, still under all vector panes
                    attribution: 'USDA NASS CDL',
                });
                if (!layer) { console.warn(`${TAG} crop layer: no Leaflet TileLayer constructor reachable`); return; }
                // exportImage-per-tile: web-mercator tile bbox from coords.
                layer.getTileUrl = function(coords) {
                    const o = 20037508.342789244;
                    const size = (2 * o) / Math.pow(2, coords.z);
                    const xmin = -o + coords.x * size;
                    const ymax = o - coords.y * size;
                    const params = new URLSearchParams({
                        bbox: `${xmin},${ymax - size},${xmin + size},${ymax}`,
                        bboxSR: '3857', imageSR: '3857',
                        size: '256,256', format: 'png32', transparent: 'true',
                        time: String(timeMs), f: 'image',
                    });
                    if (rule) params.set('renderingRule', rule);
                    return `${CDL_IMAGE_URL}/exportImage?${params.toString()}`;
                };
                map.addLayer(layer);
                _aimCropLayer = layer;
                _aimCropLayerKey = key;
                _aimCropLayerMap = map;
                console.log(`${TAG} crop cover ON (${mode}, opacity ${opacity})`);
            } else if (typeof _aimCropLayer.setOpacity === 'function' && _aimCropLayer.options.opacity !== opacity) {
                _aimCropLayer.setOpacity(opacity);
            }
            if (_aimCropLayer && typeof map.hasLayer === 'function' && !map.hasLayer(_aimCropLayer)) {
                map.addLayer(_aimCropLayer);
            }
        } catch (e) {
            console.warn(`${TAG} applyCropLayer failed:`, e);
        }
    }
    function removeCropLayer() {
        if (!_aimCropLayer) return;
        try {
            const map = _aimCropLayerMap || getLeafletMap();
            if (map && typeof map.removeLayer === 'function') map.removeLayer(_aimCropLayer);
            console.log(`${TAG} crop cover removed`);
        } catch (e) {}
        _aimCropLayer = null;
        _aimCropLayerKey = '';
        _aimCropLayerMap = null;
    }

    // Texas RRC wells + pipelines (v34.93). Public MapServer at
    // gis.rrc.texas.gov (rrc_public/RRC_Public_Viewer_Srvs): layer 1 =
    // Well Locations (API, well number, status), layer 2 = Orphan Wells
    // (API only), layer 13 = Pipelines (operator/commodity/diameter).
    // View-envelope fetch like the airspace vectors; wells only at
    // zoom ≥ 12 — a wide Permian view blows past the 1000-record cap.
    const RRC_BASE = 'https://gis.rrc.texas.gov/server/rest/services/rrc_public/RRC_Public_Viewer_Srvs/MapServer';
    let _rrcLayers = [];
    let _rrcKey = '';
    let _rrcFetching = false;
    let _rrcSeq = 0;
    let _rrcTruncated = false;   // last wells fetch hit the 1000-record cap
    let _rrcToastAt = 0;
    // Site bounding box (all entity types) — the RRC fetch area is the
    // SITE bounds + a small buffer (user decision 2026-07-02: "I really
    // only want around the site, ~500 ft"), not the map view. Bounded
    // area ⇒ no zoom gating, no record-cap roulette, one fetch per site.
    let _rrcSiteBBox = { siteID: null, bbox: null, loading: false, failed: false };
    // One-off scout override: fetch the CURRENT VIEW instead of the site
    // bounds (scouting vs day-to-day are different jobs — user 2026-07-02).
    // Cleared by the "Back to site area" button or a site change.
    let _rrcScoutEnv = null;   // { sid, env, stamp }
    let _rrcScoutStamp = 0;
    let _rrcData = null;        // { geomKey, results, wantOrphans } — cached fetch for filter-only redraws
    let _rrcDrawKey = '';       // geomKey + filter state of what's currently drawn
    let _rrcOperators = [];     // [{ name, count }] discovered via bulk EWA fetch
    let _rrcOpFetchKey = '';    // geomKey the bulk operator fetch ran for

    // ==================================================================
    // 📶 CELL COVERAGE (v34.143, feature #287) — FCC Broadband Data
    // Collection mobile coverage as H3 res-9 hexes (~0.1 km², ~1,150 ft
    // across), read LIVE from Esri Living Atlas's public summary of the
    // FCC National Broadband Map (refreshed on the 10th + 25th). Each hex
    // carries the carrier-reported MINIMUM signal (RSRP dBm band: -60
    // strong … -110 edge; null = no modeled coverage) per carrier × tech.
    //
    // WHAT THIS IS (and isn't): carrier PROPAGATION MODELING for an
    // outdoor phone at ground level, submitted to the FCC twice a year.
    // Not a measurement, not the air. FCC drive tests found only ~62% of
    // rural tests met the modeled speed. So: this is where coverage is
    // CLAIMED. The flown LTE outages (Mission Logs) are the truth layer.
    //
    // No auth, no PAT: one bbox query per site (site bounds + margin),
    // paged at the service's 2000-record cap, GM-cached 14 days per site.
    // Hexes are drawn interactive:false in their own pane (never steal a
    // click from the editor); the hover readout is a mousemove on the map
    // container with a point-in-hex test, not Leaflet tooltips.
    // ==================================================================
    const CELL_QUERY_URL = 'https://services.arcgis.com/jIL9msH9OI208GCb/arcgis/rest/services/FCC_Mobile_Broadband_Data_Collection/FeatureServer/0/query';
    const CELL_CACHE_PREFIX = 'aim-cell-cache-v1-';
    const CELL_CACHE_TTL_MS = 14 * 86400000;
    const CELL_PAGE = 2000;
    const CELL_MAX_PAGES = 6;          // 12k hexes ≈ 1,260 km² — nothing we fly is bigger
    const CELL_PANE = 'aimCellCov';
    const CELL_LEGEND_ID = 'aim-cell-legend';
    const CELL_BADGE_ID = 'aim-cell-badge';
    const CELL_CARRIERS = [
        { key: 'att', label: 'AT&T',     field: 'ATT' },
        { key: 'vz',  label: 'Verizon',  field: 'Verizon' },
        { key: 'tm',  label: 'T-Mobile', field: 'TMobile' },
    ];
    const CELL_TECHS = [
        { key: 'lte',  label: '4G LTE',         suffix: '4GLTE' },
        { key: 'nr7',  label: '5G NR 7/1',      suffix: '5GNR_7_1' },
        { key: 'nr35', label: '5G NR 35/3',     suffix: '5GNR_35_3' },
    ];
    // Service values are 10 dB bands (-60 … -110/-120). Thresholds sit between
    // bands. v34.144: each band carries a plain word — most people don't read dBm.
    const CELL_BANDS = [
        { min: -75,       word: 'Strong', label: '−60 / −70', color: '#00e676' },
        { min: -85,       word: 'Good',   label: '−80',       color: '#aeea00' },
        { min: -95,       word: 'Fair',   label: '−90',       color: '#ffea00' },
        { min: -105,      word: 'Weak',   label: '−100',      color: '#ffa000' },
        { min: -Infinity, word: 'Poor',   label: '−110+',     color: '#ff3d00' },
    ];
    const CELL_NONE = { word: 'None', label: 'no coverage', color: '#546e7a' };
    let _cell = { siteID: null, envKey: '', features: null, loading: false, failed: false, at: 0, source: '' };
    let _cellLayers = [];
    let _cellKey = '';
    let _cellHover = null;   // { container, move, leave }
    let _cellRenderer = null;   // v34.145: one L.canvas per map — hexes never touch the SVG DOM
    let _cellRendererLogged = false;
    let _cellHoverId = null;
    // 📡 towers (v34.146)
    const TOWER_KEY_GM = 'aim-opencellid-key';
    const TOWER_URL = 'https://opencellid.org/cell/getInArea';
    const TOWER_CACHE_PREFIX = 'aim-cell-towers-v1-';
    // OpenCelliD limits (docs 2026): BBOX ≤ 4,000,000 m², ≤ 50 cells per request (offset paging),
    // 1,000 request credits per key per day, positions rounded to 3 decimals (~110 m).
    const TOWER_LIMIT = 50;
    const TOWER_TILE_KM = 1.9;     // tile edge → 3.6 km² per request box
    const TOWER_MAX_TILES = 36;    // ~11 × 11 km envelope at most
    const TOWER_MAX_REQ = 160;     // hard stop per fetch (daily budget is 1,000)
    const TOWER_CONCURRENCY = 3;
    const TOWER_CLUSTER_M = 150;   // sectors of one site are estimated within this of each other (3-decimal rounding ≈ 110 m)
    const TOWER_RADIOS = ['LTE', 'NR'];   // v34.147: one pass per radio — 5G NR cells are the "is this site 5G?" signal
    // FAA Digital Obstacle File (same FAA AIS org as the Airspace Validator) — registered structures with
    // height; matched to an OpenCelliD site within TOWER_DOF_MATCH_M gives "tower 310 ft AGL, lit".
    const TOWER_DOF_URL = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/Digital_Obstacle_File/FeatureServer/0/query';
    const TOWER_DOF_MATCH_M = 250;
    const TOWER_GM_CHANNEL = 'AIM_GM_STAMP';   // v34.147: hand points to Site Setup Tools' GM Stamper (preview → confirm → create-only rails)
    // 🏗 FCC ASR (v34.149): data repo fcc-asr/g<lat>_<lng>.json → {v, asOf, cell, n, towers:[[lat,lng,aglFt,amslFt,type,built,owner,regNum,status,lighting,city,state]]}
    const ASR_DIR = 'fcc-asr';
    const ASR_CACHE_PREFIX = 'aim-asr-cell-v1-';
    const ASR_CACHE_TTL_MS = 7 * 86400000;
    const ASR_MATCH_M = 250;
    const ASR_TYPE_WORD = { TOWER: 'tower', LTOWER: 'lattice tower', MTOWER: 'monopole', GTOWER: 'guyed tower', POLE: 'pole', UPOLE: 'utility pole', MAST: 'mast', B: 'building', BANT: 'building w/ antenna', BTWR: 'building w/ tower', TANK: 'tank', TREE: 'tree-style tower', SIGN: 'sign', STACK: 'stack', PIPE: 'pipe', RIG: 'rig', SILO: 'silo', BRIDG: 'bridge' };
    // Owner name → carrier where the registrant is the carrier itself (tower companies host everyone).
    const ASR_OWNER_CARRIER = [[/cellco|verizon/i, 'Verizon'], [/new cingular|at&t|att mobility|southwestern bell|bellsouth/i, 'AT&T'], [/t-mobile|stc five|sprint|clearwire/i, 'T-Mobile'], [/dish wireless/i, 'DISH']];
    let _asr = { cells: {}, loading: new Set(), failed: {} };   // cellKey → {at, towers, asOf}
    let _asrLayers = [];
    let _asrKey = '';
    function asrCellKeys(env) {
        const keys = [];
        for (let la = Math.floor(env.s); la <= Math.floor(env.n); la++) for (let lo = Math.floor(env.w); lo <= Math.floor(env.e); lo++) keys.push(`g${la}_${lo}`);
        return keys;
    }
    function asrOwnerCarrier(owner) { for (const [re, name] of ASR_OWNER_CARRIER) { if (re.test(owner || '')) return name; } return null; }
    function asrTowerObj(row) {
        return { lat: row[0], lng: row[1], aglFt: row[2], amslFt: row[3], type: row[4] || '', built: row[5] || '', owner: row[6] || '', reg: row[7] || '', status: row[8] || '', lighting: row[9] || '', city: row[10] || '', state: row[11] || '' };
    }
    // One data-repo fetch per 1° cell (Contents API, raw body), GM-cached 7 days. Returns true when every
    // cell for the envelope is in memory; otherwise kicks off the missing fetches and returns false.
    function asrEnsureCells(env) {
        const keys = asrCellKeys(env);
        let ready = true;
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        keys.forEach(key => {
            if (_asr.cells[key]) return;
            try {
                const cached = gmGet(ASR_CACHE_PREFIX + key, null);
                const c = typeof cached === 'string' ? JSON.parse(cached) : cached;
                if (c && Array.isArray(c.towers) && Date.now() - (c.at || 0) < ASR_CACHE_TTL_MS) { _asr.cells[key] = c; return; }
            } catch (e) { console.warn(`${TAG} asr: cache read failed`, e); }
            ready = false;
            if (_asr.loading.has(key)) return;
            if (Date.now() - (_asr.failed[key] || 0) < 120000) return;
            if (!token) { if (!_asr.warnedNoToken) { _asr.warnedNoToken = true; showKMLToast('🏗 FCC registered towers need the GitHub token (AIM Controls → GitHub Connection).', 5000); try { controlChannel && controlChannel.postMessage({ type: 'REQUEST_TOKEN' }); } catch (e) {} } return; }
            if (typeof GM_xmlhttpRequest !== 'function') return;
            _asr.loading.add(key);
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${ASR_DIR}/${key}.json?ref=${KMLS_BRANCH}`,
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw' },
                timeout: 30000,
                onload: (resp) => {
                    _asr.loading.delete(key);
                    if (resp.status === 404) { _asr.cells[key] = { at: Date.now(), towers: [], asOf: '', empty: true }; try { gmSet(ASR_CACHE_PREFIX + key, JSON.stringify(_asr.cells[key])); } catch (e) {} if (isActive) applyCellCoverage(); return; }   // no registered structures in this 1° cell
                    if (resp.status !== 200) { _asr.failed[key] = Date.now(); console.warn(`${TAG} asr: ${key} HTTP ${resp.status}`); if (resp.status === 401 || resp.status === 403) showKMLToast('🏗 FCC towers: GitHub denied the data-repo read — check the PAT', 5000); return; }
                    let json = null;
                    try { json = JSON.parse(resp.responseText); } catch (e) {}
                    if (!json || !Array.isArray(json.towers)) { _asr.failed[key] = Date.now(); console.warn(`${TAG} asr: ${key} unexpected body`); return; }
                    _asr.cells[key] = { at: Date.now(), towers: json.towers, asOf: json.asOf || '' };
                    try { gmSet(ASR_CACHE_PREFIX + key, JSON.stringify(_asr.cells[key])); } catch (e) { console.warn(`${TAG} asr: cache write failed (cell too big?)`, e); }
                    console.log(`${TAG} asr: ${key} — ${json.towers.length} FCC registered structures (as of ${json.asOf || '?'})`);
                    if (isActive) applyCellCoverage();
                },
                onerror: () => { _asr.loading.delete(key); _asr.failed[key] = Date.now(); console.warn(`${TAG} asr: ${key} network error`); },
                ontimeout: () => { _asr.loading.delete(key); _asr.failed[key] = Date.now(); console.warn(`${TAG} asr: ${key} timed out`); },
            });
        });
        return ready;
    }
    function asrInEnvelope(env) {
        const out = [];
        asrCellKeys(env).forEach(key => {
            const c = _asr.cells[key]; if (!c) return;
            c.towers.forEach(r => { if (r[0] >= env.s && r[0] <= env.n && r[1] >= env.w && r[1] <= env.e) out.push(asrTowerObj(r)); });
        });
        return out;
    }
    function asrAsOf() { for (const k in _asr.cells) { if (_asr.cells[k].asOf) return _asr.cells[k].asOf; } return ''; }
    function asrLine(t, prefix) {
        const h = isFinite(t.aglFt) && t.aglFt ? `${t.aglFt} ft AGL${isFinite(t.amslFt) && t.amslFt ? ` (${t.amslFt} ft MSL top)` : ''}` : 'height not given';
        const built = t.built ? `built ${t.built.slice(0, 4)}` : 'build date not given';
        const car = asrOwnerCarrier(t.owner);
        return `${prefix || '🏗'} FCC registered ${ASR_TYPE_WORD[t.type] || (t.type || 'structure').toLowerCase()} · ${h} · ${built} · <span style="color:#dfe9f0">${String(t.owner || 'owner unknown').replace(/</g, '&lt;')}</span>${car ? ` <span style="color:${TOWER_COLORS[car]}">(${car})</span>` : ''}${t.status === 'G' ? ' · <span style="color:#ffb020">granted, not yet built</span>' : ''} <span style="color:#8fa3b8">· reg ${String(t.reg).replace(/</g, '&lt;')}</span>`;
    }
    function removeAsrLayers() {
        if (!_asrLayers.length) { _asrKey = ''; return; }
        const map = getLeafletMap();
        _asrLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _asrLayers = []; _asrKey = '';
    }
    function asrNear(map, ll) {
        if (toggleState['cell.asr'] !== true || !ll) return null;
        const list = _asrVisible || [];
        if (!list.length) return null;
        let cp; try { cp = map.latLngToContainerPoint(ll); } catch (e) { return null; }
        let best = null, bestD = 18;
        list.forEach(t => {
            let p; try { p = map.latLngToContainerPoint([t.lat, t.lng]); } catch (e) { return; }
            const d = Math.hypot(p.x - cp.x, p.y - cp.y);
            if (d < bestD) { best = t; bestD = d; }
        });
        return best;
    }
    let _asrVisible = [];
    // Match registered structures onto OpenCelliD sites (replaces the FAA DOF guess when present —
    // ASR has the owner and build date, DOF does not).
    function asrAttachToTowers(towers, list) {
        let n = 0;
        (towers || []).forEach(t => {
            let best = null, bestD = ASR_MATCH_M;
            list.forEach(a => { const d = Math.hypot((a.lat - t.lat) * 111320, (a.lng - t.lng) * 111320 * Math.cos(t.lat * Math.PI / 180)); if (d < bestD) { best = a; bestD = d; } });
            if (best) { t.asr = Object.assign({ distM: Math.round(bestD) }, best); n++; } else delete t.asr;
        });
        return n;
    }
    function applyAsrTowers(map, L, sid, env, pane, renderer) {
        if (toggleState['cell.asr'] !== true) { removeAsrLayers(); _asrVisible = []; return; }
        const ready = asrEnsureCells(env);
        const list = asrInEnvelope(env);
        _asrVisible = list;
        if (_towers.towers) asrAttachToTowers(_towers.towers, list);
        const labels = toggleState['cell.asrLabels'] === true;
        const key = `${sid}|${cellEnvKey(env)}|${ready}|${list.length}|${labels}`;
        if (key === _asrKey) return;
        removeAsrLayers(); _asrKey = key;
        if (!list.length) return;
        list.forEach(t => {
            const r = isFinite(t.aglFt) && t.aglFt ? Math.max(5, Math.min(9, 4 + t.aglFt / 120)) : 5;
            // Square-ish marker: a 4-point polygon in pixel space is not available on a canvas circle renderer,
            // so use a hollow white circle with a thick ring (OpenCelliD dots are filled & colored — distinct).
            const opts = { radius: r, color: '#ffffff', weight: 2.5, opacity: 0.95, fill: true, fillColor: '#10161f', fillOpacity: t.status === 'G' ? 0.2 : 0.75, interactive: false };
            if (pane) opts.pane = pane;
            if (renderer) opts.renderer = renderer;
            try { const m = L.circleMarker([t.lat, t.lng], opts); m.addTo(map); _asrLayers.push(m); } catch (e) { console.warn(`${TAG} asr: marker add failed`, e); }
            if (labels && isFinite(t.aglFt) && t.aglFt && typeof L.marker === 'function' && typeof L.divIcon === 'function') {
                try {
                    const mk = L.marker([t.lat, t.lng], { interactive: false, keyboard: false, pane: pane || undefined, icon: L.divIcon({ className: 'aim-asr-label', html: `<div style="transform:translate(10px,-7px);white-space:nowrap;color:#fff;font:600 10px/1 -apple-system,Segoe UI,Roboto,sans-serif;text-shadow:0 0 3px #000,0 0 3px #000;pointer-events:none">${t.aglFt} ft</div>`, iconSize: [0, 0] }) });
                    mk.addTo(map); _asrLayers.push(mk);
                } catch (e) {}
            }
        });
    }
    // MCC-MNC → carrier (US). Verizon 311-48x; AT&T 310-410/280/030/150/170/380/560/680, 311-180; T-Mobile 310-260/160/200…250/270/310/490/660/800, 311-490/660/870/880, 312-250/530 (ex-Sprint); DISH 313-340.
    const TOWER_CARRIER = (() => {
        const m = {};
        const set = (mcc, mncs, name) => mncs.forEach(n => { m[`${mcc}-${String(n).padStart(3, '0')}`] = name; });
        set(311, [480, 481, 482, 483, 484, 485, 486, 487, 488, 489], 'Verizon'); set(310, [4, 10, 12, 13], 'Verizon');
        set(310, [410, 280, 30, 150, 170, 380, 560, 680, 70, 90, 950], 'AT&T'); set(311, [180, 190], 'AT&T'); set(313, [100, 110, 120, 130, 140], 'AT&T');
        set(310, [260, 160, 200, 210, 220, 230, 240, 250, 270, 310, 490, 660, 800, 300, 120], 'T-Mobile'); set(311, [490, 660, 870, 880, 882], 'T-Mobile'); set(312, [250, 530, 190], 'T-Mobile');
        set(313, [340], 'DISH');
        return m;
    })();
    const TOWER_COLORS = { 'Verizon': '#ff1744', 'AT&T': '#2979ff', 'T-Mobile': '#ea80fc', 'DISH': '#ffd600', 'Other': '#b0bec5' };
    const TOWER_CARRIER_KEY = { att: 'AT&T', vz: 'Verizon', tm: 'T-Mobile' };
    let _towers = { siteID: null, envKey: '', towers: null, loading: false, failed: false, at: 0, capped: false, source: '' };
    let _towerLayers = [];
    let _towerKey = '';
    function towerApiKey() { try { return String(gmGet(TOWER_KEY_GM, '') || '').trim(); } catch (e) { return ''; } }
    function towerCarrierOf(mcc, mnc) { return TOWER_CARRIER[`${mcc}-${String(mnc).padStart(3, '0')}`] || 'Other'; }
    // Cluster OpenCelliD cells (one row per sector/cell, positions scattered ±100 m) into towers per carrier.
    function towerCluster(cells) {
        const towers = [];
        cells.forEach(c => {
            let best = null, bestD = TOWER_CLUSTER_M;
            for (const t of towers) {
                if (t.carrier !== c.carrier) continue;
                const d = Math.hypot((t.lat - c.lat) * 111320, (t.lng - c.lng) * 111320 * Math.cos(c.lat * Math.PI / 180));
                if (d < bestD) { best = t; bestD = d; }
            }
            if (best) {
                best.n++; best.samples += c.samples; best.range = Math.max(best.range, c.range);
                best.lat += (c.lat - best.lat) / best.n; best.lng += (c.lng - best.lng) / best.n;   // running mean
                if (c.radio && !best.radios.includes(c.radio)) best.radios.push(c.radio);
                if (c.radio === 'NR') best.nNr++; else best.nLte++;
                if (best.ids.length < 12 && c.cellid != null) best.ids.push(`${c.radio || ''}:${c.cellid}`);
            } else towers.push({ lat: c.lat, lng: c.lng, carrier: c.carrier, mcc: c.mcc, mnc: c.mnc, n: 1, nLte: c.radio === 'NR' ? 0 : 1, nNr: c.radio === 'NR' ? 1 : 0, samples: c.samples, range: c.range, radios: c.radio ? [c.radio] : [], ids: c.cellid != null ? [`${c.radio || ''}:${c.cellid}`] : [] });
        });
        towers.forEach((t, i) => { t.key = `${t.carrier}|${i}`; });
        return towers;
    }
    function towerFetch(sid, env) {
        const envKey = cellEnvKey(env);
        if (_towers.siteID === sid && _towers.envKey === envKey && (_towers.towers || _towers.loading)) return;
        if (_towers.siteID === sid && _towers.envKey === envKey && _towers.failed && Date.now() - _towers.at < 60000) return;
        const key = towerApiKey();
        if (!key) { _towers = { siteID: sid, envKey, towers: null, loading: false, failed: true, at: Date.now(), capped: false, source: 'nokey' }; return; }
        _towers = { siteID: sid, envKey, towers: null, loading: true, failed: false, at: Date.now(), capped: false, source: '' };
        try {
            const cached = gmGet(gmEnvKey(TOWER_CACHE_PREFIX + sid), null);
            const c = typeof cached === 'string' ? JSON.parse(cached) : cached;
            if (c && c.envKey === envKey && Array.isArray(c.towers) && Date.now() - (c.at || 0) < CELL_CACHE_TTL_MS) {
                _towers = { siteID: sid, envKey, towers: c.towers, loading: false, failed: false, at: c.at, capped: !!c.capped, source: 'cache' };
                return;
            }
        } catch (e) { console.warn(`${TAG} towers: cache read failed`, e); }
        if (typeof GM_xmlhttpRequest !== 'function') { _towers.loading = false; _towers.failed = true; return; }
        // Tile the envelope into ≤ 3.6 km² boxes (service cap is 4 km²) and page each at 50 cells.
        const midLat = (env.s + env.n) / 2;
        const dLat = TOWER_TILE_KM / 111.32, dLng = dLat / Math.max(Math.cos(midLat * Math.PI / 180), 0.2);
        const tiles = [];
        for (let s = env.s; s < env.n; s += dLat) for (let w = env.w; w < env.e; w += dLng) tiles.push({ s, w, n: Math.min(s + dLat, env.n), e: Math.min(w + dLng, env.e) });
        if (tiles.length > TOWER_MAX_TILES) {
            _towers.loading = false; _towers.failed = true; _towers.at = Date.now(); _towers.source = 'toobig';
            console.warn(`${TAG} towers: envelope needs ${tiles.length} OpenCelliD tiles (max ${TOWER_MAX_TILES}) — shrink "Fetch around site"`);
            showKMLToast(`📡 Site area too large for tower dots (${tiles.length} request tiles) — lower "Fetch around site"`, 6000);
            return;
        }
        const cells = [];
        const jobs = []; TOWER_RADIOS.forEach(radio => tiles.forEach(tile => jobs.push({ tile, radio })));
        let reqs = 0, capped = false, pending = jobs.length, aborted = false, inFlight = 0;
        const queue = jobs.slice();
        const fail = (msg, body) => {
            if (aborted) return;
            aborted = true;
            _towers.loading = false; _towers.failed = true; _towers.at = Date.now();
            console.warn(`${TAG} towers: OpenCelliD query failed:`, msg, body ? String(body).slice(0, 300) : '');
            showKMLToast(`📡 OpenCelliD: ${msg}${/key/i.test(msg) ? ' — set the key via the Cell coverage category' : ''}`, 6000);
        };
        const finalize = () => {
            if (aborted) return;
            const towers = towerCluster(cells);
            towerDofMatch(env, towers, (matched) => {
                _towers = { siteID: sid, envKey, towers, loading: false, failed: false, at: Date.now(), capped, source: 'live' };
                try { gmSet(gmEnvKey(TOWER_CACHE_PREFIX + sid), JSON.stringify({ envKey, at: _towers.at, towers, capped })); } catch (e) {}
                console.log(`${TAG} towers: ${cells.length} OpenCelliD cells (LTE+NR) → ${towers.length} sites for site ${sid} (${reqs} requests, ${tiles.length} tiles × ${TOWER_RADIOS.length} radios, ${matched} with FAA obstacle height)${capped ? ' — request budget hit, some towers may be missing' : ''}`);
                if (capped) showKMLToast(`📡 Tower fetch stopped at ${TOWER_MAX_REQ} requests — some towers may be missing; shrink "Fetch around site"`, 5000);
                if (isActive) applyCellCoverage();
            });
        };
        const tileDone = () => { inFlight--; pending--; if (pending <= 0) finalize(); else runNext(); };
        const page = (job, offset) => {
            if (aborted) return;
            if (reqs >= TOWER_MAX_REQ) { capped = true; tileDone(); return; }
            reqs++;
            const tile = job.tile;
            const params = new URLSearchParams({ key, BBOX: `${tile.s.toFixed(5)},${tile.w.toFixed(5)},${tile.n.toFixed(5)},${tile.e.toFixed(5)}`, format: 'json', limit: String(TOWER_LIMIT), offset: String(offset), radio: job.radio });
            GM_xmlhttpRequest({
                method: 'GET', url: `${TOWER_URL}?${params.toString()}`, timeout: 30000,
                onload: (resp) => {
                    if (_towers.siteID !== sid || _towers.envKey !== envKey || aborted) return;
                    let json = null;
                    try { json = JSON.parse(resp.responseText); } catch (e) {}
                    if (!json || json.error || (resp.status !== 200 && resp.status !== 0)) {
                        fail(json && json.error ? `${json.error}${json.code != null ? ` (code ${json.code})` : ''}` : `HTTP ${resp.status}`, resp.responseText);
                        return;
                    }
                    const list = Array.isArray(json.cells) ? json.cells : [];
                    list.forEach(a => {
                        const lat = Number(a.lat), lng = Number(a.lon);
                        if (!isFinite(lat) || !isFinite(lng)) return;
                        const mcc = Number(a.mcc), mnc = Number(a.mnc);
                        cells.push({ lat, lng, mcc, mnc, carrier: towerCarrierOf(mcc, mnc), radio: a.radio || job.radio, samples: Number(a.samples) || 0, range: Number(a.range) || 0, cellid: a.cellid != null ? a.cellid : null });
                    });
                    if (list.length >= TOWER_LIMIT) page(job, offset + TOWER_LIMIT); else tileDone();
                },
                onerror: () => fail('network error'),
                ontimeout: () => fail('timed out'),
            });
        };
        const runNext = () => { while (!aborted && inFlight < TOWER_CONCURRENCY && queue.length) { inFlight++; page(queue.shift(), 0); } };
        runNext();
    }
    // FAA DOF structures in the envelope → nearest-within-250 m match per OpenCelliD site. Never blocks:
    // on any failure the towers are kept without heights and the callback still fires.
    function towerDofMatch(env, towers, done) {
        let finished = false;
        const finish = (n) => { if (!finished) { finished = true; done(n || 0); } };
        if (!towers.length || typeof GM_xmlhttpRequest !== 'function') { finish(0); return; }
        const params = new URLSearchParams({
            f: 'json', geometry: `${env.w},${env.s},${env.e},${env.n}`, geometryType: 'esriGeometryEnvelope', inSR: '4326',
            spatialRel: 'esriSpatialRelIntersects', outFields: 'OAS_Number,Type_Code,AGL,AMSL,Lighting,Lat_DD,Long_DD', returnGeometry: 'false',
        });
        const timer = setTimeout(() => { console.warn(`${TAG} towers: FAA DOF lookup slow — drawing without heights`); finish(0); }, 12000);
        GM_xmlhttpRequest({
            method: 'GET', url: `${TOWER_DOF_URL}?${params.toString()}`, timeout: 20000,
            onload: (resp) => {
                clearTimeout(timer);
                let json = null;
                try { json = JSON.parse(resp.responseText); } catch (e) {}
                if (!json || json.error || !Array.isArray(json.features)) { console.warn(`${TAG} towers: FAA DOF query failed`, resp.status, json && json.error); finish(0); return; }
                // Only antenna-type structures count as a cell tower match — a refinery STACK or a
                // transmission-line T-L TWR 100 m from a cell site is not the cell tower (Port Arthur DOF: 73 stacks, 38 towers).
                const obs = json.features.map(f => f.attributes || {}).map(a => ({ lat: Number(a.Lat_DD), lng: Number(a.Long_DD), type: String(a.Type_Code || '').trim(), agl: Number(a.AGL), amsl: Number(a.AMSL), lit: String(a.Lighting || '').trim(), oas: a.OAS_Number }))
                    .filter(o => isFinite(o.lat) && isFinite(o.lng) && /TOWER|POLE|ANT|MONOPOLE|^TWR/i.test(o.type) && !/T-L/i.test(o.type));
                let matched = 0;
                towers.forEach(t => {
                    let best = null, bestD = TOWER_DOF_MATCH_M;
                    obs.forEach(o => {
                        const d = Math.hypot((o.lat - t.lat) * 111320, (o.lng - t.lng) * 111320 * Math.cos(t.lat * Math.PI / 180));
                        if (d < bestD) { best = o; bestD = d; }
                    });
                    if (best) { t.dof = { type: best.type, agl: best.agl, amsl: best.amsl, lit: best.lit, oas: best.oas, distM: Math.round(bestD) }; matched++; }
                });
                finish(matched);
            },
            onerror: () => { clearTimeout(timer); console.warn(`${TAG} towers: FAA DOF network error`); finish(0); },
            ontimeout: () => { clearTimeout(timer); finish(0); },
        });
    }
    function towerTechLabel(t) {
        const has5g = (t.nNr || 0) > 0 || (t.radios || []).includes('NR');
        const hasLte = (t.nLte || 0) > 0 || (t.radios || []).includes('LTE');
        return has5g && hasLte ? '4G LTE + 5G' : has5g ? '5G only' : '4G LTE';
    }
    function towerName(t, i) { return `${t.carrier} cell site ${i != null ? i + 1 : ''}`.trim(); }
    function towerNotes(t) {
        const parts = [`${towerTechLabel(t)} · ${t.n} cell${t.n === 1 ? '' : 's'}`];
        if (t.range) parts.push(`~${Math.round(t.range)} m range`);
        if (t.samples) parts.push(`${t.samples} reports`);
        if (t.dof) parts.push(`FAA ${t.dof.type || 'structure'} ${isFinite(t.dof.agl) ? Math.round(t.dof.agl) + ' ft AGL' : ''}${t.dof.lit && t.dof.lit !== 'N' ? ', lit' : ''}`);
        parts.push('OpenCelliD (crowd estimate ±100 m)');
        return parts.join(' · ');
    }
    function towersToKml() {
        const list = towerVisibleList();
        if (!list.length) { showKMLToast('📡 No towers to export — turn on Tower dots first.', 3500); return; }
        const sid = getCurrentSiteID() || 'site';
        const x = (s) => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
        const kmlColor = (hex) => { const h = String(hex).replace('#', ''); return `ff${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`; };
        const styles = Object.keys(TOWER_COLORS).map(c => `<Style id="c-${c.replace(/[^A-Za-z]/g, '')}"><IconStyle><color>${kmlColor(TOWER_COLORS[c])}</color><scale>0.9</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>`).join('');
        const pms = list.map((t, i) => {
            const hFt = t.dof && isFinite(t.dof.agl) ? t.dof.agl : 0;
            return `<Placemark><name>${x(towerName(t, i))}</name><styleUrl>#c-${t.carrier.replace(/[^A-Za-z]/g, '')}</styleUrl><description>${x(towerNotes(t))}${t.ids && t.ids.length ? x(` · cells: ${t.ids.join(', ')}`) : ''}</description><Point>${hFt ? '<extrude>1</extrude><altitudeMode>relativeToGround</altitudeMode>' : ''}<coordinates>${t.lng.toFixed(6)},${t.lat.toFixed(6)},${hFt ? (hFt / 3.28084).toFixed(1) : '0'}</coordinates></Point></Placemark>`;
        }).join('');
        const kml = `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Cell sites — site ${x(sid)}</name><description>${list.length} cell sites from OpenCelliD (CC BY-SA 4.0, crowd-sourced estimates ±100 m), heights from the FAA Digital Obstacle File where a registered structure sits within ${TOWER_DOF_MATCH_M} m. Generated by AIM Map Styler v${SCRIPT_VERSION}.</description>${styles}${pms}</Document></kml>`;
        try {
            const blob = new Blob([kml], { type: 'application/vnd.google-earth.kml+xml' });
            const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `site-${sid}-cell-towers.kml`;
            (window.top || window).document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
            showKMLToast(`📤 ${list.length} cell sites exported as KML`, 3000);
        } catch (e) { console.warn(`${TAG} towers: KML download failed`, e); showKMLToast('📤 KML download failed — see console', 4000); }
    }
    // Hand the visible towers to Site Setup Tools' GM Stamper (it previews, confirms, creates with the
    // create-only rails, verifies, banks Undo). The styler never writes /map_objects/ itself.
    function towersToGmRequest() {
        const list = towerVisibleList();
        const sid = getCurrentSiteID();
        if (!sid) { showKMLToast('Open a site first.', 2500); return; }
        if (!list.length) { showKMLToast('📡 No towers to stamp — turn on Tower dots first.', 3500); return; }
        const points = list.map((t, i) => ({ lat: Number(t.lat.toFixed(6)), lng: Number(t.lng.toFixed(6)), name: towerName(t, i), notes: towerNotes(t), kind: 'cell-tower', carrier: t.carrier, heightFt: t.dof && isFinite(t.dof.agl) ? Math.round(t.dof.agl) : null }));
        try {
            const ch = new BroadcastChannel(TOWER_GM_CHANNEL);
            ch.postMessage({ type: 'GM_STAMP_REQUEST', source: SCRIPT_ID, siteId: String(sid), env: IS_QA ? 'qa' : 'prod', tabId: (() => { try { const pw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window; return pw.top.__AIM_TAB_ID || null; } catch (e) { return null; } })(), label: `📡 ${points.length} cell site${points.length === 1 ? '' : 's'} (OpenCelliD)`, points });
            setTimeout(() => { try { ch.close(); } catch (e) {} }, 2000);
            showKMLToast(`📌 Sent ${points.length} cell site${points.length === 1 ? '' : 's'} to Site Setup Tools — review the preview there (needs Site Setup Tools v4.322+ open on this site).`, 6000);
            console.log(`${TAG} towers: GM_STAMP_REQUEST sent (${points.length} points) on ${TOWER_GM_CHANNEL}`);
        } catch (e) { console.warn(`${TAG} towers: GM request failed`, e); showKMLToast('📌 Could not reach Site Setup Tools — see console', 4000); }
    }
    function removeTowerLayers() {
        if (!_towerLayers.length) { _towerKey = ''; return; }
        const map = getLeafletMap();
        _towerLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _towerLayers = []; _towerKey = '';
    }
    function towerVisibleList() {
        const all = (_towers.towers || []);
        if (toggleState['cell.towersCarrierOnly'] === true) {
            const want = TOWER_CARRIER_KEY[String(toggleState['cell.carrier'] || 'best')];
            if (want) return all.filter(t => t.carrier === want);
        }
        return all;
    }
    function towerRadius(t) { return 5 + Math.min(6, Math.floor(t.n / 3)); }
    function towerNear(map, ll) {
        if (toggleState['cell.towers'] !== true || !_towers.towers || !ll) return null;
        const list = towerVisibleList();
        if (!list.length) return null;
        let cp; try { cp = map.latLngToContainerPoint(ll); } catch (e) { return null; }
        let best = null, bestD = 20;
        list.forEach(t => {
            let p; try { p = map.latLngToContainerPoint([t.lat, t.lng]); } catch (e) { return; }
            const d = Math.hypot(p.x - cp.x, p.y - cp.y) - towerRadius(t);
            if (d < bestD) { best = t; bestD = d; }
        });
        return best;
    }
    function towerSetKeyAction() {
        const cur = towerApiKey();
        const v = window.prompt('OpenCelliD API key — free at opencellid.org (register → API key). Leave empty to clear.', cur);
        if (v === null) return;
        try { gmSet(TOWER_KEY_GM, String(v).trim()); } catch (e) { console.warn(`${TAG} towers: key save failed`, e); }
        _towers = { siteID: null, envKey: '', towers: null, loading: false, failed: false, at: 0, capped: false, source: '' };
        removeTowerLayers();
        showKMLToast(String(v).trim() ? '📡 OpenCelliD key saved — turn on Tower dots.' : '📡 OpenCelliD key cleared.', 3000);
        if (toggleState['cell.show'] === true && toggleState['cell.towers'] === true) applyCellCoverage();
    }
    function applyCellTowers(map, L, sid, env, pane, renderer) {
        if (toggleState['cell.towers'] !== true) { removeTowerLayers(); return; }
        towerFetch(sid, env);
        if (!_towers.towers) {
            if (_towers.source === 'nokey' && _towerKey !== 'nokey') { _towerKey = 'nokey'; showKMLToast('📡 Tower dots need a free OpenCelliD API key — "Set / clear OpenCelliD API key…" in the Cell coverage category.', 6000); }
            return;
        }
        const list = towerVisibleList();
        const key = `${sid}|${_towers.envKey}|${_towers.at}|${list.length}|${toggleState['cell.towersCarrierOnly']}|${toggleState['cell.carrier']}`;
        if (key === _towerKey) return;
        removeTowerLayers(); _towerKey = key;
        if (typeof L.circleMarker !== 'function') return;
        list.forEach(t => {
            const has5g = (t.nNr || 0) > 0 || (t.radios || []).includes('NR');
            const opts = { radius: towerRadius(t), color: has5g ? '#ffffff' : '#10161f', weight: has5g ? 2.2 : 1.2, opacity: 0.95, fill: true, fillColor: TOWER_COLORS[t.carrier] || TOWER_COLORS.Other, fillOpacity: 0.95, interactive: false };
            if (pane) opts.pane = pane;
            if (renderer) opts.renderer = renderer;
            try { const m = L.circleMarker([t.lat, t.lng], opts); m.addTo(map); _towerLayers.push(m); } catch (e) { console.warn(`${TAG} towers: marker add failed`, e); }
        });
    }

    function cellField(carrier, tech) { return `${carrier.field}_${tech.suffix}_minsignal`; }
    function cellBandFor(dbm) {
        if (typeof dbm !== 'number' || !isFinite(dbm)) return CELL_NONE;
        for (const b of CELL_BANDS) { if (dbm >= b.min) return b; }
        return CELL_NONE;
    }
    function cellSelectedSig(f) {
        const car = String(toggleState['cell.carrier'] || 'best');
        const tech = String(toggleState['cell.tech'] || 'lte');
        const sig = f.sig || {};
        if (car === 'best') {
            let best = null;
            CELL_CARRIERS.forEach(c => { const v = sig[c.key] && sig[c.key][tech]; if (typeof v === 'number' && (best === null || v > best)) best = v; });
            return best;
        }
        const v = sig[car] && sig[car][tech];
        return typeof v === 'number' ? v : null;
    }
    // Envelope = site bounds + margin; falls back to a box around the base
    // station(s) when the site has no setup yet (same rule as RRC wells).
    function cellSiteEnvelope(sid) {
        const marginMi = Number(toggleState['cell.marginMi']) || 1;
        const dLat = marginMi * 1609.344 / 111320;
        const bbox = rrcEnsureSiteBBox(sid);   // [minLng,minLat,maxLng,maxLat] or null while loading / failed
        let w, s, e, n;
        if (bbox) { w = bbox[0]; s = bbox[1]; e = bbox[2]; n = bbox[3]; }
        else if (_rrcSiteBBox.siteID === sid && _rrcSiteBBox.failed && _rrcSiteBBox.basePts && _rrcSiteBBox.basePts.length) {
            const b = _rrcSiteBBox.basePts[0]; w = e = b.lng; s = n = b.lat;
        } else return null;
        const midLat = (s + n) / 2;
        const dLng = dLat / Math.max(Math.cos(midLat * Math.PI / 180), 0.2);
        return { w: w - dLng, s: s - dLat, e: e + dLng, n: n + dLat };
    }
    function cellEnvKey(env) { return [env.w, env.s, env.e, env.n].map(v => v.toFixed(4)).join(','); }
    function cellOutFields() {
        const out = ['h3_res9_id'];
        CELL_CARRIERS.forEach(c => CELL_TECHS.forEach(t => out.push(cellField(c, t))));
        return out.join(',');
    }
    function cellCompactFeature(feat) {
        const a = feat.attributes || {};
        const ring = ((feat.geometry && feat.geometry.rings && feat.geometry.rings[0]) || []).map(xy => [Math.round(xy[1] * 1e5) / 1e5, Math.round(xy[0] * 1e5) / 1e5]);
        if (ring.length < 3) return null;
        let cLat = 0, cLng = 0;
        const m = ring.length - 1 || 1;   // closed ring: last == first
        for (let i = 0; i < m; i++) { cLat += ring[i][0]; cLng += ring[i][1]; }
        const sig = {};
        CELL_CARRIERS.forEach(c => { sig[c.key] = {}; CELL_TECHS.forEach(t => { const v = a[cellField(c, t)]; sig[c.key][t.key] = (typeof v === 'number') ? v : null; }); });
        return { id: a.h3_res9_id, ring, c: [cLat / m, cLng / m], sig };
    }
    function cellFetch(sid, env) {
        const envKey = cellEnvKey(env);
        if (_cell.siteID === sid && _cell.envKey === envKey && (_cell.features || _cell.loading)) return;
        if (_cell.siteID === sid && _cell.envKey === envKey && _cell.failed && Date.now() - _cell.at < 60000) return;   // 1-min backoff
        _cell = { siteID: sid, envKey, features: null, loading: true, failed: false, at: Date.now(), source: '' };
        // GM cache (per site + env; keyed with the env prefix so QA/prod ids never collide)
        try {
            const cached = gmGet(gmEnvKey(CELL_CACHE_PREFIX + sid), null);
            const c = typeof cached === 'string' ? JSON.parse(cached) : cached;
            if (c && c.envKey === envKey && Array.isArray(c.features) && Date.now() - (c.at || 0) < CELL_CACHE_TTL_MS) {
                _cell = { siteID: sid, envKey, features: c.features, loading: false, failed: false, at: c.at, source: 'cache' };
                console.log(`${TAG} cell: site ${sid} — ${c.features.length} hexes from cache (${new Date(c.at).toLocaleDateString()})`);
                return;
            }
        } catch (e) { console.warn(`${TAG} cell: cache read failed`, e); }
        if (typeof GM_xmlhttpRequest !== 'function') { _cell.loading = false; _cell.failed = true; console.warn(`${TAG} cell: GM_xmlhttpRequest unavailable`); return; }
        const acc = [];
        const page = (offset) => {
            const params = new URLSearchParams({
                f: 'json',
                geometry: `${env.w},${env.s},${env.e},${env.n}`,
                geometryType: 'esriGeometryEnvelope', inSR: '4326',
                spatialRel: 'esriSpatialRelIntersects',
                outFields: cellOutFields(),
                returnGeometry: 'true', outSR: '4326', geometryPrecision: '5',
                resultOffset: String(offset), resultRecordCount: String(CELL_PAGE),
            });
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${CELL_QUERY_URL}?${params.toString()}`,
                timeout: 30000,
                onload: (resp) => {
                    if (_cell.siteID !== sid || _cell.envKey !== envKey) return;   // superseded
                    let json = null;
                    try { json = JSON.parse(resp.responseText); } catch (e) {}
                    if (resp.status !== 200 || !json || json.error) {
                        _cell.loading = false; _cell.failed = true; _cell.at = Date.now();
                        console.warn(`${TAG} cell: FCC query failed`, resp.status, json && json.error);
                        showKMLToast('📶 FCC cell coverage fetch failed — see console', 4000);
                        return;
                    }
                    (json.features || []).forEach(f => { const c = cellCompactFeature(f); if (c) acc.push(c); });
                    const more = json.exceededTransferLimit === true && (json.features || []).length > 0;
                    if (more && offset / CELL_PAGE + 1 < CELL_MAX_PAGES) { page(offset + CELL_PAGE); return; }
                    if (more) console.warn(`${TAG} cell: site ${sid} envelope exceeds ${CELL_MAX_PAGES * CELL_PAGE} hexes — truncated (shrink "Fetch around site")`);
                    _cell = { siteID: sid, envKey, features: acc, loading: false, failed: false, at: Date.now(), source: 'live' };
                    try { gmSet(gmEnvKey(CELL_CACHE_PREFIX + sid), JSON.stringify({ envKey, at: _cell.at, features: acc })); }
                    catch (e) { console.warn(`${TAG} cell: cache write failed`, e); }
                    console.log(`${TAG} cell: site ${sid} — ${acc.length} FCC hexes fetched`);
                    if (isActive) applyCellCoverage();
                },
                onerror: () => { if (_cell.siteID === sid) { _cell.loading = false; _cell.failed = true; _cell.at = Date.now(); } console.warn(`${TAG} cell: network error`); },
                ontimeout: () => { if (_cell.siteID === sid) { _cell.loading = false; _cell.failed = true; _cell.at = Date.now(); } console.warn(`${TAG} cell: FCC query timed out`); },
            });
        };
        page(0);
    }
    // v34.148 — the pane's inline pointer-events:none was not enough: Percepto's stylesheet (or
    // Leaflet's SVG fallback) gave the painted shapes hit-testing, so a hex under a native map
    // button swallowed the click ("have to move the map to where there's nothing below").
    // One !important rule over the whole pane subtree makes everything we draw click-through.
    function cellEnsurePaneStyle() {
        const id = 'aim-cell-pane-style';
        if (document.getElementById(id)) return;
        try {
            const st = document.createElement('style');
            st.id = id;
            st.textContent = `.leaflet-${CELL_PANE}-pane, .leaflet-${CELL_PANE}-pane *, .leaflet-${CELL_PANE}-pane canvas, .leaflet-${CELL_PANE}-pane svg, .leaflet-${CELL_PANE}-pane path { pointer-events: none !important; }`;
            (document.head || document.documentElement).appendChild(st);
        } catch (e) { console.warn(`${TAG} cell: pane style inject failed`, e); }
    }
    function cellPaneName(map) {
        try {
            cellEnsurePaneStyle();
            if (typeof map.getPane === 'function' && map.getPane(CELL_PANE)) return CELL_PANE;
            if (typeof map.createPane === 'function') {
                const p = map.createPane(CELL_PANE);
                if (p) { p.style.zIndex = '385'; p.style.pointerEvents = 'none'; return CELL_PANE; }   // under fleet KML (390) + overlayPane (400)
            }
        } catch (e) { console.warn(`${TAG} cell: pane create failed`, e); }
        return undefined;
    }
    function removeCellLayers() {
        if (!_cellLayers.length) { _cellKey = ''; return; }
        const map = getLeafletMap();
        _cellLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _cellLayers = []; _cellKey = '';
    }
    function removeCellRenderer() {
        if (!_cellRenderer) return;
        const map = getLeafletMap();
        try { if (map) map.removeLayer(_cellRenderer); } catch (e) {}
        _cellRenderer = null;
    }
    // v34.145 — PERF. The first cut drew the hexes through Leaflet's SVG
    // renderer: every pan end rewrote the <path d> of each band (our own
    // MutationObserver watches 'd' → a full runUpdate per pan), and every
    // zoom animation re-rasterised a viewport-sized multipolygon. The canvas
    // renderer paints the same shapes into one bitmap: zero SVG mutations,
    // bitmap-scaled during zoom, one cheap redraw on moveend.
    function cellRenderer(map, L, pane) {
        if (_cellRenderer) return _cellRenderer;
        if (typeof L.canvas !== 'function') { if (!_cellRendererLogged) { _cellRendererLogged = true; console.warn(`${TAG} cell: this Leaflet has no L.canvas — hexes fall back to the SVG renderer (slower)`); } return null; }
        try {
            const opts = { padding: 0.1 };   // v34.150: 0.5 made a 2× viewport bitmap (~80 MB on a 3,500 px monitor) that Leaflet clears + repaints on every pan end
            if (pane) opts.pane = pane;
            _cellRenderer = L.canvas(opts);
            if (!_cellRendererLogged) { _cellRendererLogged = true; console.log(`${TAG} cell: canvas renderer in use for hexes + towers`); }
            return _cellRenderer;
        } catch (e) { console.warn(`${TAG} cell: canvas renderer unavailable, using SVG`, e); _cellRenderer = null; return null; }
    }
    function removeCellLegend() { const el = document.getElementById(CELL_LEGEND_ID); if (el) el.remove(); }
    function removeCellBadge() { const el = document.getElementById(CELL_BADGE_ID); if (el) el.remove(); }
    function cellUnbindHover() {
        if (!_cellHover) return;
        try { _cellHover.container.removeEventListener('mousemove', _cellHover.move); _cellHover.container.removeEventListener('mouseleave', _cellHover.leave); } catch (e) {}
        _cellHover = null;
        removeCellBadge();
    }
    function removeCellCoverage() {
        removeCellLayers(); removeTowerLayers(); removeAsrLayers(); removeCellRenderer(); removeCellLegend(); cellUnbindHover();
    }
    function cellResetForSite() {
        _cell = { siteID: null, envKey: '', features: null, loading: false, failed: false, at: 0, source: '' };
        _towers = { siteID: null, envKey: '', towers: null, loading: false, failed: false, at: 0, capped: false, source: '' };
    }
    function cellRefresh() {
        const sid = getCurrentSiteID();
        if (!sid) { showKMLToast('Open a site first.', 2500); return; }
        try { gmSet(gmEnvKey(CELL_CACHE_PREFIX + sid), null); gmSet(gmEnvKey(TOWER_CACHE_PREFIX + sid), null); Object.keys(_asr.cells).forEach(k => gmSet(ASR_CACHE_PREFIX + k, null)); } catch (e) {}
        _asr = { cells: {}, loading: new Set(), failed: {} };
        cellResetForSite(); removeCellLayers(); removeTowerLayers(); removeAsrLayers();
        if (toggleState['cell.show'] !== true) { showKMLToast('📶 Cell coverage is off — turn the category on to fetch.', 3500); return; }
        showKMLToast('📶 Re-fetching FCC cell coverage…', 2500);
        applyCellCoverage();
    }
    function cellPointInRing(lat, lng, ring) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const yi = ring[i][0], xi = ring[i][1], yj = ring[j][0], xj = ring[j][1];
            if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
        }
        return inside;
    }
    function cellHexAt(lat, lng) {
        const fs = _cell.features || [];
        // nearest centroid first (hexes are ~0.0035° across), then the exact ring test
        let best = null, bestD = 0.006 * 0.006;
        for (const f of fs) {
            const dLat = f.c[0] - lat, dLng = (f.c[1] - lng) * Math.cos(lat * Math.PI / 180);
            const d = dLat * dLat + dLng * dLng;
            if (d < bestD && cellPointInRing(lat, lng, f.ring)) { best = f; bestD = d; }
        }
        return best;
    }
    function cellFmtDbm(v) { return (typeof v === 'number') ? `${cellBandFor(v).word} <span style="opacity:0.75">${v} dBm</span>` : '—'; }
    function cellBindHover(map) {
        const container = (typeof map.getContainer === 'function') ? map.getContainer() : null;
        if (!container) return;
        if (_cellHover && _cellHover.container === container) return;
        cellUnbindHover();
        let raf = 0, lastEv = null;
        const render = () => {
            raf = 0;
            const ev = lastEv; if (!ev) return;
            if (ev.buttons) return;   // dragging the map — leave the badge alone
            let ll = null;
            try { ll = map.mouseEventToLatLng(ev); } catch (e) { return; }
            if (!ll) return;
            const f = cellHexAt(ll.lat, ll.lng);
            const tw = towerNear(map, ll);
            const ar = tw ? null : asrNear(map, ll);
            let badge = document.getElementById(CELL_BADGE_ID);
            if (!f && !tw && !ar) { if (badge && badge.style.display !== 'none') badge.style.display = 'none'; _cellHoverId = null; return; }
            const hoverId = `${f ? f.id : ''}|${tw ? tw.key : ''}|${ar ? ar.reg : ''}`;
            if (!badge) {
                badge = document.createElement('div');
                badge.id = CELL_BADGE_ID;
                badge.style.cssText = 'position:absolute;left:0;top:0;will-change:transform;z-index:950;pointer-events:none;background:rgba(16,22,31,0.92);border:1px solid rgba(122,223,230,0.45);border-radius:6px;padding:5px 9px;color:#dfe9f0;font:600 11px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,0.45);white-space:nowrap;';
                container.appendChild(badge);
            }
            const rect = container.getBoundingClientRect();
            let x = ev.clientX - rect.left + 16, y = ev.clientY - rect.top + 16;
            if (x + 230 > rect.width) x = ev.clientX - rect.left - 240;
            if (y + 110 > rect.height) y = ev.clientY - rect.top - 110;
            badge.style.transform = `translate(${Math.max(0, x)}px, ${Math.max(0, y)}px)`;
            if (_cellHoverId === hoverId && badge.style.display !== 'none') return;   // same hex/tower → position only, no rebuild
            _cellHoverId = hoverId;
            const towerLine = tw ? `<div style="margin-top:${f ? 5 : 0}px;padding-top:${f ? 4 : 0}px;${f ? 'border-top:1px solid rgba(122,223,230,0.25);' : ''}color:${TOWER_COLORS[tw.carrier] || TOWER_COLORS.Other}">📡 <b>${tw.carrier}</b> cell site · ${towerTechLabel(tw)}</div>`
                + `<div style="color:#dfe9f0;font-weight:500">${tw.n} cell${tw.n === 1 ? '' : 's'}${(tw.nNr || 0) ? ` (${tw.nLte || 0} LTE · ${tw.nNr} 5G)` : ''}${tw.range ? ` · reach ~${Math.round(tw.range * 3.28084 / 5280 * 10) / 10} mi` : ''} · ${tw.samples} phone reports</div>`
                + (tw.asr ? `<div style="color:#ffd54f;font-weight:500">${asrLine(tw.asr, '🏗')} · ${tw.asr.distM} m from the dot</div>`
                    : tw.dof ? `<div style="color:#ffd54f;font-weight:500">FAA obstacle: ${tw.dof.type || 'structure'}${isFinite(tw.dof.agl) ? ` ${Math.round(tw.dof.agl)} ft AGL` : ''}${isFinite(tw.dof.amsl) ? ` (${Math.round(tw.dof.amsl)} ft MSL top)` : ''}${tw.dof.lit && tw.dof.lit !== 'N' ? ' · lit' : ''} · ${tw.dof.distM} m from the dot</div>`
                    : '<div style="color:#8fa3b8;font-weight:500">no FCC-registered structure within 250 m (short mast, rooftop or small cell)</div>')
                + `<div style="color:#8fa3b8;font-weight:500">OpenCelliD crowd estimate (±100 m)</div>` : (ar ? `<div style="color:#ffd54f;font-weight:600">${asrLine(ar, '🏗')}</div><div style="color:#8fa3b8;font-weight:500">${[ar.city, ar.state].filter(Boolean).join(', ')}${ar.lighting ? ` · lighting spec ${String(ar.lighting).replace(/</g, '&lt;')}` : ''} · FCC ASR as of ${asrAsOf() || '?'} · surveyed position</div>` : '');
            if (!f) { badge.innerHTML = towerLine || ''; badge.style.display = ''; return; }
            const rows = CELL_CARRIERS.map(c => {
                const s = f.sig[c.key] || {};
                const cells = CELL_TECHS.map(t => { const b = cellBandFor(s[t.key]); return `<td style="padding:0 0 0 10px;text-align:right;color:${b.color}">${cellFmtDbm(s[t.key])}</td>`; }).join('');
                return `<tr><td style="color:#9fb3c8">${c.label}</td>${cells}</tr>`;
            }).join('');
            badge.innerHTML = `<div style="color:#7adfe6;margin-bottom:2px">📶 Carrier-modeled signal (FCC)</div>`
                + `<table style="border-collapse:collapse"><tr><td></td>${CELL_TECHS.map(t => `<td style="padding:0 0 0 10px;text-align:right;color:#9fb3c8">${t.label}</td>`).join('')}</tr>${rows}</table>` + towerLine;
            badge.style.display = '';
        };
        const move = (ev) => { lastEv = ev; if (!raf) raf = requestAnimationFrame(render); };
        const leave = () => { const b = document.getElementById(CELL_BADGE_ID); if (b) b.style.display = 'none'; };
        container.addEventListener('mousemove', move);
        container.addEventListener('mouseleave', leave);
        _cellHover = { container, move, leave };
    }
    function renderCellLegend(map, n) {
        removeCellLegend();
        if (toggleState['cell.legend'] !== true) return;
        const car = String(toggleState['cell.carrier'] || 'best');
        const tech = CELL_TECHS.find(t => t.key === String(toggleState['cell.tech'] || 'lte')) || CELL_TECHS[0];
        const carLabel = car === 'best' ? 'best carrier' : ((CELL_CARRIERS.find(c => c.key === car) || {}).label || car);
        const el = document.createElement('div');
        el.id = CELL_LEGEND_ID;
        // Bottom-LEFT so it never collides with the terrain legend (bottom-right).
        el.style.cssText = 'position:absolute;left:10px;bottom:30px;z-index:900;pointer-events:none;'
            + 'background:rgba(16,22,31,0.85);border:1px solid rgba(122,223,230,0.4);border-radius:6px;'
            + 'padding:5px 10px;color:#dfe9f0;font:600 11px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;'
            + 'box-shadow:0 2px 8px rgba(0,0,0,0.4);';
        const sw = (color, label) => `<span style="display:inline-flex;align-items:center;gap:3px;margin-right:7px"><i style="display:inline-block;width:11px;height:11px;border-radius:2px;background:${color}"></i>${label}</span>`;
        el.innerHTML = `<div style="color:#7adfe6">📶 FCC modeled signal · ${carLabel} · ${tech.label}</div>`
            + `<div style="margin:3px 0">${CELL_BANDS.map(b => sw(b.color, `${b.word} <span style="opacity:0.7">${b.label}</span>`)).join('')}${sw(CELL_NONE.color, CELL_NONE.word)} <span style="opacity:0.7">dBm</span></div>`
            + `<div style="color:#8fa3b8;font-weight:500">${n} hexes · FCC BDC via Esri Living Atlas · ${_cell.source === 'cache' ? 'cached ' : 'fetched '}${_cell.at ? new Date(_cell.at).toLocaleDateString() : ''} · carrier-modeled ground coverage, not flown LTE</div>`
            + (toggleState['cell.towers'] === true && _towers.towers ? `<div style="margin-top:3px">📡 ${towerVisibleList().length} towers · ${['Verizon', 'AT&T', 'T-Mobile', 'DISH', 'Other'].map(c => `<span style="display:inline-flex;align-items:center;gap:3px;margin-right:7px"><i style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${TOWER_COLORS[c]}"></i>${c}</span>`).join('')}<span style="color:#8fa3b8;font-weight:500">dot size = cells · white ring = 5G · hover a dot for details · OpenCelliD (CC BY-SA 4.0)${_towers.capped ? ' · capped, shrink margin' : ''}</span></div>` : '')
            + (toggleState['cell.asr'] === true ? `<div style="margin-top:3px">🏗 ${(_asrVisible || []).length} FCC registered structures <span style="display:inline-flex;align-items:center;gap:3px;margin:0 7px"><i style="display:inline-block;width:9px;height:9px;border-radius:50%;background:#10161f;border:2px solid #fff"></i>white ring</span><span style="color:#8fa3b8;font-weight:500">height · built · owner on hover · FCC ASR as of ${asrAsOf() || '…'} (towers &gt; ~200 ft or near airports)</span></div>` : '');
        try { map.getContainer().appendChild(el); } catch (e) {}
    }
    let _cellQuickKey = '';
    function applyCellCoverage() {
        // v34.151 — runUpdate fires 4–9×/s during interaction (Percepto's own DOM mutations); the
        // profiler showed this applier costing ~3 ms per run doing envelope/ASR/tower bookkeeping
        // that produced no change. Cheap pre-key over every input → return before any work.
        const sid0 = getCurrentSiteID() || '';
        const quick = toggleState['cell.show'] !== true ? `off|${_cellLayers.length}|${_towerLayers.length}|${_asrLayers.length}`
            : `${sid0}|${toggleState['cell.carrier']}|${toggleState['cell.tech']}|${toggleState['cell.opacity']}|${toggleState['cell.marginMi']}|${toggleState['cell.outline']}|${toggleState['cell.hover']}|${toggleState['cell.legend']}|${toggleState['cell.towers']}|${toggleState['cell.towersCarrierOnly']}|${toggleState['cell.asr']}|${toggleState['cell.asrLabels']}|${_cell.siteID}|${_cell.at}|${_cell.loading}|${_cell.failed}|${_towers.at}|${_towers.loading}|${_towers.failed}|${Object.keys(_asr.cells).length}|${_asr.loading.size}|${_rrcSiteBBox.siteID}|${_rrcSiteBBox.loading}|${_rrcSiteBBox.failed}|${_cellLayers.length}|${!!_cellHover}`;
        if (quick === _cellQuickKey && (toggleState['cell.show'] !== true ? !(_cellLayers.length || _towerLayers.length || _asrLayers.length) : _cellLayers.length > 0)) return;
        _cellQuickKey = quick;
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L || typeof map.addLayer !== 'function' || typeof L.polygon !== 'function') return;
        if (toggleState['cell.show'] !== true) { removeCellCoverage(); return; }
        const sid = getCurrentSiteID();
        if (!sid) { removeCellCoverage(); return; }
        if (_cell.siteID && _cell.siteID !== sid) { removeCellLayers(); cellResetForSite(); }
        const env = cellSiteEnvelope(sid);
        if (!env) {
            if (_rrcSiteBBox.siteID === sid && _rrcSiteBBox.failed) { removeCellCoverage(); console.warn(`${TAG} cell: site ${sid} has no geometry to bound the fetch`); }
            return;   // bounds still loading → rrcEnsureSiteBBox re-calls us
        }
        cellFetch(sid, env);
        if (!_cell.features) return;   // in flight → onload re-calls us
        const opacity = Math.min(0.9, Math.max(0.05, Number(toggleState['cell.opacity']) || 0.35));
        const outline = toggleState['cell.outline'] === true;
        const key = `${sid}|${_cell.envKey}|${_cell.at}|${toggleState['cell.carrier']}|${toggleState['cell.tech']}|${opacity}|${outline}|${toggleState['cell.legend']}|${toggleState['cell.hover']}|${toggleState['cell.towers']}|${_towers.at}|${toggleState['cell.towersCarrierOnly']}|${toggleState['cell.asr']}|${Object.keys(_asr.cells).length}`;
        if (key !== _cellKey) {
            removeCellLayers();
            _cellKey = key;
            const pane = cellPaneName(map);
            const renderer = cellRenderer(map, L, pane);
            // One multipolygon per color band (6 layers max) — not one layer per hex.
            const groups = new Map();
            _cell.features.forEach(f => {
                const b = cellBandFor(cellSelectedSig(f));
                if (!groups.has(b.color)) groups.set(b.color, []);
                groups.get(b.color).push([f.ring]);   // depth-3 → MultiPolygon (depth-2 would make ring 2+ holes)
            });
            groups.forEach((rings, color) => {
                const opts = { stroke: outline, color: '#10161f', weight: 0.6, opacity: 0.6, fill: true, fillColor: color, fillOpacity: color === CELL_NONE.color ? opacity * 0.6 : opacity, interactive: false };
                if (pane) opts.pane = pane;
                if (renderer) opts.renderer = renderer;
                try { const poly = L.polygon(rings, opts); poly.addTo(map); _cellLayers.push(poly); }
                catch (e) { console.warn(`${TAG} cell: polygon add failed`, e); }
            });
            renderCellLegend(map, _cell.features.length);
        }
        try { applyCellTowers(map, L, sid, env, cellPaneName(map), cellRenderer(map, L, cellPaneName(map))); }
        catch (e) { console.warn(`${TAG} towers: apply failed`, e); }
        try { applyAsrTowers(map, L, sid, env, cellPaneName(map), cellRenderer(map, L, cellPaneName(map))); }
        catch (e) { console.warn(`${TAG} asr: apply failed`, e); }
        if (toggleState['cell.hover'] === true) cellBindHover(map); else cellUnbindHover();
    }

    function rrcEnsureSiteBBox(sid) {
        if (_rrcSiteBBox.siteID === sid && !_rrcSiteBBox.loading) return _rrcSiteBBox.bbox;
        if (_rrcSiteBBox.siteID === sid && _rrcSiteBBox.loading) return null;
        _rrcSiteBBox = { siteID: sid, bbox: null, loading: true, failed: false };
        fetch(MAP_OBJECTS_URL + encodeURIComponent(sid), { credentials: 'include' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => {
                const list = Array.isArray(data) ? data : ((data && data.results) || []);
                let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
                let nonBaseN = 0;
                const basePts = [];
                const eat = (c) => {
                    if (!c || typeof c.lat !== 'number' || typeof c.lng !== 'number') return;
                    if (c.lat < minLat) minLat = c.lat; if (c.lat > maxLat) maxLat = c.lat;
                    if (c.lng < minLng) minLng = c.lng; if (c.lng > maxLng) maxLng = c.lng;
                };
                list.forEach(e => {
                    const cs = Array.isArray(e.coords) ? e.coords : (Array.isArray(e.points) ? e.points : []);
                    if (e.type === 8) {
                        // Base stations tracked separately — they anchor the
                        // "no Site Setup yet" fallback radius.
                        cs.forEach(c => { if (c && typeof c.lat === 'number') basePts.push({ lat: c.lat, lng: c.lng }); });
                    } else if (cs.length || (e.arcs && e.arcs.length)) {
                        nonBaseN++;
                    }
                    cs.forEach(eat);
                    (e.arcs || []).forEach(a => { if (a) { eat(a.point_a); eat(a.point_b); } });
                });
                if (getCurrentSiteID() !== sid) { _rrcSiteBBox = { siteID: null, bbox: null, loading: false, failed: false }; return; }
                _rrcSiteBBox = isFinite(minLat)
                    ? { siteID: sid, bbox: [minLng, minLat, maxLng, maxLat], basePts, nonBaseN, loading: false, failed: false }
                    : { siteID: sid, bbox: null, basePts, nonBaseN: 0, loading: false, failed: true };
                if (!_rrcSiteBBox.bbox) console.warn(`${TAG} RRC: site ${sid} has no entity geometry — nothing to bound the well fetch`);
                applyRrcLayers();
                if (isActive) applyFleetKml();   // v34.140: cached fleet layers wait on these bounds too
                if (isActive) applyCellCoverage();   // v34.143: FCC hex envelope waits on these bounds too
            })
            .catch(err => {
                _rrcSiteBBox = { siteID: sid, bbox: null, loading: false, failed: true };
                console.warn(`${TAG} RRC: site bounds fetch failed:`, err);
                if (isActive) applyFleetKml();   // clears any stale layers via .failed
                if (isActive) applyCellCoverage();
            });
        return null;
    }
    function rrcWellColor(desc) {
        const d2 = String(desc || '');
        if (/plugged/i.test(d2)) return '#9aa4ad';
        if (/dry/i.test(d2)) return '#c8a165';
        if (/injection|disposal/i.test(d2)) return '#3f8cff';
        if (/gas/i.test(d2)) return '#ff8c00';
        if (/oil/i.test(d2)) return '#5fff5f';
        if (/permit|location/i.test(d2)) return '#ffe14d';
        if (/abandon|cancel/i.test(d2)) return '#6d7680';
        return '#ffffff';
    }
    // Status class ↔ the rrcWellColor buckets — drives the per-type
    // visibility toggles (rrc.st.*).
    function rrcStatusClass(desc) {
        const d2 = String(desc || '');
        if (/plugged/i.test(d2)) return 'plugged';
        if (/dry/i.test(d2)) return 'dry';
        if (/injection|disposal/i.test(d2)) return 'inj';
        if (/gas/i.test(d2)) return 'gas';
        if (/oil/i.test(d2)) return 'oil';
        if (/permit|location/i.test(d2)) return 'permit';
        return 'other';
    }
    function rrcFmtApi(api8) {
        const a = String(api8 || '').trim();
        return a.length === 8 ? `42-${a.slice(0, 3)}-${a.slice(3)}` : a;
    }
    function rrcQuery(layerId, params, cb) {
        const qs = new URLSearchParams(Object.assign({ f: 'json', outSR: '4326' }, params)).toString();
        GM_xmlhttpRequest({
            method: 'GET', url: `${RRC_BASE}/${layerId}/query?${qs}`, timeout: 25000,
            onload: (resp) => {
                let j = null;
                try { j = JSON.parse(resp.responseText); } catch (e) {}
                if (!j || j.error) { console.warn(`${TAG} RRC layer ${layerId} query failed:`, resp.status, j && j.error); cb(null); return; }
                cb(j);
            },
            onerror: () => { console.warn(`${TAG} RRC layer ${layerId}: network error`); cb(null); },
            ontimeout: () => { console.warn(`${TAG} RRC layer ${layerId}: timed out`); cb(null); },
        });
    }
    // Operator / lease / field per well — the GIS layers don't carry them,
    // but the RRC's EWA wellbore query answers a plain GET by API number.
    // The response is a Struts HTML page; rrcParseEwa slices the results
    // row around the API anchor. Fetched ON CLICK only (hundreds of wells
    // per view — prefetching would hammer the state server), cached for
    // the session.
    const _rrcWellInfo = {};   // api8 → parsed | 'pending' | 'none'
    function rrcParseEwa(html, suffix) {
        // Anchor text is the FULL 8-digit API ('…32945957</a>') — match on
        // suffix + closing tag, not '>suffix<'.
        const i = html.indexOf(`${suffix}</a>`);
        if (i < 0) return null;
        const cells = html.substring(i, i + 9000).split('</td>')
            .map(c => c.replace(/<select[\s\S]*$/, '').replace(/<[^>]+>/g, ' ')
                .replace(/&nbsp;|&amp;/g, ' ').replace(/\s+/g, ' ').trim())
            .filter(c => c && !/^Links\b/.test(c));
        if (cells.length < 9) return null;
        // [suffix, district, leaseNo, leaseName, wellNo, field, operator, county, onSched, depth]
        return {
            district: cells[1], leaseNo: cells[2], lease: cells[3], wellNo: cells[4],
            field: cells[5], operator: cells[6], county: cells[7],
            onSched: cells[8], depth: cells[9] || '',
        };
    }
    function rrcFetchWellInfo(api8, cb) {
        const cached = _rrcWellInfo[api8];
        if (cached && cached !== 'pending') { cb(cached === 'none' ? null : cached); return; }
        if (cached === 'pending') return;
        if (typeof GM_xmlhttpRequest !== 'function') { cb(null); return; }
        _rrcWellInfo[api8] = 'pending';
        const url = 'https://webapps2.rrc.texas.gov/EWA/wellboreQueryAction.do?methodToCall=search'
            + `&searchArgs.apiNoPrefixArg=${api8.slice(0, 3)}&searchArgs.apiNoSuffixArg=${api8.slice(3)}`;
        GM_xmlhttpRequest({
            method: 'GET', url, timeout: 25000,
            onload: (resp) => {
                let info = null;
                try { info = rrcParseEwa(resp.responseText || '', api8.slice(3)); } catch (e) {}
                _rrcWellInfo[api8] = info || 'none';
                if (!info) console.warn(`${TAG} RRC EWA: no wellbore record parsed for API ${rrcFmtApi(api8)}`);
                cb(info);
            },
            onerror: () => { delete _rrcWellInfo[api8]; cb(null); },
            ontimeout: () => { delete _rrcWellInfo[api8]; cb(null); },
        });
    }
    // Bulk operator discovery: with the fetch now SITE-BOUNDED the well
    // count is small, so fetch every well's EWA record once (sequential,
    // 300 ms apart — be kind to the state server). Enables the operator
    // dropdown + operator/lease on plain hover.
    function rrcBulkFetchOperators(geomKey, results) {
        if (_rrcOpFetchKey === geomKey) return;
        const feats = (results && results.wells && results.wells.features) || [];
        const apis = feats.map(f => String((f.attributes || {}).API || '').trim()).filter(a => a.length === 8);
        if (!apis.length || apis.length > 100) { if (apis.length) console.log(`${TAG} RRC: ${apis.length} wells — skipping bulk operator fetch (cap 100)`); return; }
        _rrcOpFetchKey = geomKey;
        let i = 0;
        const step = () => {
            if (toggleState['rrc.show'] !== true || _rrcOpFetchKey !== geomKey) return;
            while (i < apis.length && _rrcWellInfo[apis[i]] && _rrcWellInfo[apis[i]] !== 'pending') i++;
            if (i >= apis.length) { rrcOperatorsReady(apis); return; }
            const api = apis[i++];
            rrcFetchWellInfo(api, () => setTimeout(step, 300));
        };
        step();
    }
    function rrcOperatorsReady(apis) {
        const count = {};
        apis.forEach(a => {
            const info = _rrcWellInfo[a];
            if (info && info !== 'pending' && info !== 'none' && info.operator) count[info.operator] = (count[info.operator] || 0) + 1;
        });
        _rrcOperators = Object.keys(count).sort((a, b) => count[b] - count[a] || a.localeCompare(b))
            .map(name => ({ name, count: count[name] }));
        console.log(`${TAG} RRC operators on site: ${_rrcOperators.map(o => `${o.name} (${o.count})`).join(', ') || 'none found'}`);
        if (toggleState['rrc.operator'] === undefined) toggleState['rrc.operator'] = 'all';
        registerWithControlPanel();
        // Redraw so hover tooltips pick up operator + lease for every well.
        _rrcDrawKey = '';
        applyRrcLayers();
    }
    // Operator dropdown rows spliced into the RRC category (mirrors the
    // asset-equipment dynamic pattern).
    function buildRrcOperatorToggles() {
        if (!_rrcOperators.length) return [];
        return [
            { type: 'header', label: 'Operator filter' },
            { id: 'rrc.operator', label: 'Show operator', type: 'select',
              options: [{ value: 'all', label: 'All operators' }]
                  .concat(_rrcOperators.map(o => ({ value: o.name, label: `${o.name} (${o.count})` }))),
              default: 'all' },
        ];
    }
    function applyRrcOperatorsFromBroadcast(d) {
        if (!d || d.siteID !== getCurrentSiteID()) return;
        const ops = Array.isArray(d.operators) ? d.operators : [];
        const sig = ops.map(o => o.name).join('|');
        if (sig === _rrcOperators.map(o => o.name).join('|')) return;
        _rrcOperators = ops;
        if (toggleState['rrc.operator'] === undefined) toggleState['rrc.operator'] = 'all';
        registerWithControlPanel();
    }
    // ============================================================
    // PAD RECON (v34.100) — reconcile the client-provided assets
    // against the state's well records. Classifies every asset as a
    // WELLHEAD pad (RRC well within matchFt) or FACILITY pad (no
    // wellbore — battery/compressor/SAT, expected), lists wells with
    // NO asset nearby (pads the client CSV missed, or neighbors), and
    // rolls up operators near the site (prospecting list).
    // ============================================================
    const RRC_RECON_PANEL_ID = 'aim-rrc-recon-panel';
    function rrcReconEsc(v) { return String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
    function rrcPulseAt(lat, lng) {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L) return;
        let ring;
        try { ring = L.circleMarker([lat, lng], { radius: 8, color: '#ffee33', weight: 4, fillOpacity: 0, interactive: false }); ring.addTo(map); }
        catch (e) { return; }
        let t = 0;
        const iv = setInterval(() => {
            t++;
            const ph = t % 16;
            try { ring.setRadius(8 + ph * 2.5); ring.setStyle({ opacity: Math.max(0, 1 - ph / 15) }); } catch (e) {}
            if (t >= 64) { clearInterval(iv); try { map.removeLayer(ring); } catch (e) {} }
        }, 50);
    }
    // Distance (m) from a well point to an asset polygon: 0 inside, else
    // nearest ring vertex (pads are small — vertex spacing ≪ matchFt).
    function rrcWellToAssetM(wLat, wLng, poly) {
        try { if (pointInPolygon(wLat, wLng, poly.coords)) return 0; } catch (e) { console.warn(`${TAG} recon pointInPolygon threw:`, e); }
        let best = Infinity;
        poly.coords.forEach(c => {
            const dLat = (wLat - c.lat) * 110540;
            const dLng = (wLng - c.lng) * 111320 * Math.cos(wLat * Math.PI / 180);
            const d = Math.sqrt(dLat * dLat + dLng * dLng);
            if (d < best) best = d;
        });
        return best;
    }
    function closeRrcRecon() {
        const el = document.getElementById(RRC_RECON_PANEL_ID);
        if (el) el.remove();
    }
    function runRrcRecon() {
        const sid = getCurrentSiteID();
        if (!sid) { showKMLToast('No site loaded.', 3000); return; }
        if (toggleState['rrc.show'] !== true) { showKMLToast('Turn ON the Oil & Gas (Texas RRC) overlay first, then run the recon.', 6000); return; }
        if (!_rrcData || !_rrcData.results || !_rrcData.results.wells) { showKMLToast('RRC wells not loaded yet — give it a moment and run again.', 5000); return; }
        // Assets are OPTIONAL (user 2026-07-02: client CSVs are incomplete —
        // scouting can't depend on them). If a fetch is in flight, wait one
        // round; if the site simply has none, run in SCOUT mode: the report
        // anchors on the state's own ownership unit — the LEASE — instead.
        if (assetStateData.siteID === sid && assetStateData.loading) {
            showKMLToast('Fetching site assets… run the recon again in a few seconds.', 5000);
            return;
        }
        if (assetStateData.siteID !== sid && !assetStateData.loading) {
            fetchAssetStates(sid);
        }
        const rawMatch = Number(toggleState['rrc.matchFt']);
        const matchFt = isNaN(rawMatch) ? 300 : rawMatch;
        const matchM = matchFt / 3.28084;
        const feats = (_rrcData.results.wells.features || []).filter(f => f.geometry && typeof f.geometry.y === 'number');
        const wells = feats.map(f => {
            const a = f.attributes || {};
            const api = String(a.API || '').trim();
            const info = _rrcWellInfo[api];
            return {
                api, lat: f.geometry.y, lng: f.geometry.x,
                status: (a.GIS_SYMBOL_DESCRIPTION || '?').trim(),
                wellNo: (a.GIS_WELL_NUMBER || '').trim(),
                info: (info && info !== 'pending' && info !== 'none') ? info : null,
                matchedAsset: null, distM: Infinity,
            };
        });
        const assets = (assetStateData.siteID === sid ? assetStateData.polys : []).map(pl => ({ pl, wells: [] }));
        const scoutMode = !assets.length;
        // Match every well to its nearest asset (within matchFt).
        wells.forEach(w2 => {
            let best = null, bestD = Infinity;
            assets.forEach(as => {
                const d = rrcWellToAssetM(w2.lat, w2.lng, as.pl);
                if (d < bestD) { bestD = d; best = as; }
            });
            w2.distM = bestD;
            if (best && bestD <= matchM) { w2.matchedAsset = best; best.wells.push(w2); }
        });
        const opsPending = wells.some(w2 => !w2.info) && _rrcOperators.length === 0;
        const wellheadPads = assets.filter(as => as.wells.length);
        const facilityPads = assets.filter(as => !as.wells.length);
        const unmatched = wells.filter(w2 => !w2.matchedAsset).sort((x, y) => x.distM - y.distM);
        const opCount = {};
        wells.forEach(w2 => { if (w2.info && w2.info.operator) opCount[w2.info.operator] = (opCount[w2.info.operator] || 0) + 1; });
        const ops = Object.keys(opCount).sort((a, b) => opCount[b] - opCount[a] || a.localeCompare(b));

        const h = [];
        const sect = (t2) => h.push(`<div style="color:#7adfe6;font-weight:600;margin:10px 0 4px;border-bottom:1px solid rgba(122,223,230,0.25);padding-bottom:2px;">${t2}</div>`);
        const row = (html, lat, lng) => h.push(`<div ${lat != null ? `data-recon-jump="${lat},${lng}"` : ''} style="margin:2px 0;line-height:1.45;${lat != null ? 'cursor:pointer;' : ''}" ${lat != null ? `onmouseover="this.style.background='rgba(122,223,230,0.12)'" onmouseout="this.style.background=''" title="Click to view on map"` : ''}>${html}</div>`);
        const wellTag = (w2) => `API ${rrcFmtApi(w2.api)}${w2.wellNo ? ` #${w2.wellNo}` : ''} · ${rrcReconEsc(w2.status)}${w2.info ? ` · <strong>${rrcReconEsc(w2.info.operator)}</strong> · "${rrcReconEsc(w2.info.lease)}"` : ''}`;
        // Lease grouping — the CLIENT-INDEPENDENT ownership map. Every well
        // cluster gets a lease name + operator straight from state records,
        // no client CSV involved.
        const leaseMap = new Map();
        wells.forEach(w2 => {
            const k2 = w2.info ? `${w2.info.operator}§${w2.info.lease}` : '§unknown';
            let g2 = leaseMap.get(k2);
            if (!g2) { g2 = { operator: w2.info ? w2.info.operator : null, lease: w2.info ? w2.info.lease : null, wells: [] }; leaseMap.set(k2, g2); }
            g2.wells.push(w2);
        });
        const leases = [...leaseMap.values()].sort((a2, b2) => b2.wells.length - a2.wells.length);
        const statusSummary = (ws) => {
            const c2 = {};
            ws.forEach(w2 => { const k3 = w2.status.replace(/\s+/g, ' '); c2[k3] = (c2[k3] || 0) + 1; });
            return Object.keys(c2).map(k3 => `${c2[k3]}× ${k3}`).join(', ');
        };
        h.push(`<div style="margin-bottom:4px;">${scoutMode ? '<span style="color:#ffd54f;font-weight:700;">SCOUT MODE</span> — no client assets on this site; showing what the STATE knows. ' : `${assets.length} assets · `}${wells.length} RRC wells in the area${scoutMode ? '' : ` · match ≤ ${matchFt} ft`}${opsPending ? ' · <span style="color:#ffb020">operator lookups still running — re-run shortly for lease/operator names</span>' : ''}</div>`);
        sect(`🗺 Leases in the area (${leases.length}) — the ownership map`);
        leases.forEach(g2 => {
            const cLat2 = g2.wells.reduce((t2, w2) => t2 + w2.lat, 0) / g2.wells.length;
            const cLng2 = g2.wells.reduce((t2, w2) => t2 + w2.lng, 0) / g2.wells.length;
            row(g2.operator
                ? `<strong>${rrcReconEsc(g2.operator)}</strong> — "${rrcReconEsc(g2.lease)}" · ${g2.wells.length} well${g2.wells.length === 1 ? '' : 's'} · <span style="opacity:0.8">${rrcReconEsc(statusSummary(g2.wells))}</span>`
                : `<span style="opacity:0.7">${g2.wells.length} well${g2.wells.length === 1 ? '' : 's'} — operator/lease lookup pending</span>`,
                cLat2, cLng2);
        });
        if (!scoutMode) {
            sect(`🏭 Facility pads — no wellbore (${facilityPads.length})`);
            h.push('<div style="opacity:0.65;margin-bottom:3px;">Batteries / compressors / SATs — no RRC well on the pad is EXPECTED. If one of these should be a wellhead pad, the well location may be inaccurate (widen the match distance).</div>');
            facilityPads.forEach(as => row(`<strong>${rrcReconEsc(as.pl.name)}</strong> — ${rrcReconEsc(as.pl.equipName || as.pl.equip)}`, as.pl.cLat, as.pl.cLng));
            sect(`🛢 Wellhead pads (${wellheadPads.length})`);
            wellheadPads.forEach(as => {
                row(`<strong>${rrcReconEsc(as.pl.name)}</strong> — ${rrcReconEsc(as.pl.equipName || as.pl.equip)} · ${as.wells.length} well${as.wells.length === 1 ? '' : 's'}`, as.pl.cLat, as.pl.cLng);
                as.wells.forEach(w2 => row(`<span style="opacity:0.85;margin-left:14px;">${wellTag(w2)}</span>`, w2.lat, w2.lng));
            });
            sect(`❓ Wells with NO asset within ${matchFt} ft (${unmatched.length})`);
            h.push('<div style="opacity:0.65;margin-bottom:3px;">Pads the client CSV may have missed — or neighboring operators\u2019 wells. Sorted nearest-first.</div>');
            unmatched.slice(0, 40).forEach(w2 => row(`${wellTag(w2)} · <span style="opacity:0.75">${isFinite(w2.distM) ? `${Math.round(w2.distM * 3.28084).toLocaleString()} ft from nearest asset` : ''}</span>`, w2.lat, w2.lng));
            if (unmatched.length > 40) row(`…and ${unmatched.length - 40} more`);
        }
        sect(`🤝 Operators in the site area (${ops.length})`);
        ops.forEach(op => row(`<strong>${rrcReconEsc(op)}</strong> — ${opCount[op]} well${opCount[op] === 1 ? '' : 's'}`));

        closeRrcRecon();
        const wrap = document.createElement('div');
        wrap.id = RRC_RECON_PANEL_ID;
        wrap.style.cssText = 'position:fixed;top:70px;right:56px;width:500px;max-height:74vh;z-index:2147483000;'
            + 'background:rgba(16,22,32,0.96);border:1px solid rgba(122,223,230,0.45);border-radius:10px;'
            + 'color:#dfe9f0;font:12px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,0.55);display:flex;flex-direction:column;';
        wrap.innerHTML = `
            <div style="padding:8px 12px;display:flex;align-items:center;gap:8px;border-bottom:1px solid rgba(122,223,230,0.25);">
                <span style="color:#7adfe6;font-weight:700;">📋 Pad Recon</span>
                <span style="opacity:0.7;">site ${rrcReconEsc(sid)}</span>
                <span style="flex:1"></span>
                <button data-recon-copy style="background:none;border:1px solid rgba(122,223,230,0.4);color:#7adfe6;border-radius:5px;padding:2px 8px;cursor:pointer;">Copy report</button>
                <button data-recon-close style="background:none;border:none;color:#dfe9f0;font-size:15px;cursor:pointer;">✕</button>
            </div>
            <div style="padding:8px 12px;overflow-y:auto;">${h.join('')}</div>`;
        wrap.addEventListener('click', (e) => {
            if (e.target.closest('[data-recon-close]')) { closeRrcRecon(); return; }
            if (e.target.closest('[data-recon-copy]')) {
                const out = [`PAD RECON — site ${sid}${scoutMode ? ' (SCOUT MODE — no client assets)' : ` (match ≤ ${matchFt} ft)`}`];
                out.push(`Leases in area: ${leases.length}`);
                leases.forEach(g2 => out.push(`  - ${g2.operator ? `${g2.operator} — "${g2.lease}"` : '(lookup pending)'} · ${g2.wells.length} wells · ${statusSummary(g2.wells)}`));
                if (!scoutMode) out.push(`Facility pads (no wellbore): ${facilityPads.length}`);
                if (!scoutMode)
                facilityPads.forEach(as => out.push(`  - ${as.pl.name} — ${as.pl.equipName || as.pl.equip}`));
                if (!scoutMode) out.push(`Wellhead pads: ${wellheadPads.length}`);
                if (!scoutMode) wellheadPads.forEach(as => {
                    out.push(`  - ${as.pl.name} — ${as.pl.equipName || as.pl.equip}`);
                    as.wells.forEach(w2 => out.push(`      ${rrcFmtApi(w2.api)}${w2.wellNo ? ` #${w2.wellNo}` : ''} · ${w2.status}${w2.info ? ` · ${w2.info.operator} · "${w2.info.lease}"` : ''}`));
                });
                if (!scoutMode) out.push(`Wells with no asset within ${matchFt} ft: ${unmatched.length}`);
                if (!scoutMode) unmatched.forEach(w2 => out.push(`  - ${rrcFmtApi(w2.api)}${w2.wellNo ? ` #${w2.wellNo}` : ''} · ${w2.status}${w2.info ? ` · ${w2.info.operator} · "${w2.info.lease}"` : ''} · ${isFinite(w2.distM) ? Math.round(w2.distM * 3.28084) + ' ft from nearest asset' : ''}`));
                out.push(`Operators in area: ${ops.map(op => `${op} (${opCount[op]})`).join(', ') || 'unknown (lookups pending)'}`);
                navigator.clipboard.writeText(out.join('\n')).then(
                    () => showKMLToast('Recon report copied.', 3000),
                    () => showKMLToast('Copy failed.', 3000));
                return;
            }
            const j = e.target.closest('[data-recon-jump]');
            if (j) {
                const [jlat, jlng] = j.getAttribute('data-recon-jump').split(',').map(Number);
                const map = getLeafletMap();
                if (map && isFinite(jlat)) {
                    try { map.setView([jlat, jlng], Math.max(17, map.getZoom())); } catch (err) {}
                    rrcPulseAt(jlat, jlng);
                }
            }
        });
        document.body.appendChild(wrap);
        console.log(`${TAG} pad recon: ${assets.length} assets, ${wells.length} wells → ${wellheadPads.length} wellhead / ${facilityPads.length} facility / ${unmatched.length} unmatched wells / ${ops.length} operators`);
    }
    function removeRrcLayers() {
        _rrcDrawKey = '';
        if (!_rrcLayers.length) return;
        const map = getLeafletMap();
        _rrcLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _rrcLayers = [];
        console.log(`${TAG} RRC overlay removed`);
    }
    function applyRrcLayers() {
        const map = getLeafletMap();
        if (!map || typeof map.addLayer !== 'function') return;
        if (toggleState['rrc.show'] !== true) { removeRrcLayers(); return; }
        const wantWells = toggleState['rrc.wells'] !== false;
        const wantOrphans = toggleState['rrc.orphans'] !== false;
        const wantPipes = toggleState['rrc.pipelines'] === true;
        if (!wantWells && !wantPipes) { removeRrcLayers(); return; }
        if (typeof GM_xmlhttpRequest !== 'function') return;
        const sid = getCurrentSiteID();
        if (!sid) { removeRrcLayers(); return; }
        // Scout override wins — no site geometry needed at all (pure
        // prospecting on a bare map works).
        let scout = (_rrcScoutEnv && _rrcScoutEnv.sid === sid) ? _rrcScoutEnv : null;
        const bbox = scout ? null : rrcEnsureSiteBBox(sid);
        if (!scout) {
            if (!bbox && _rrcSiteBBox.siteID !== sid) return;    // bounds fetch not started/finished
            if (_rrcSiteBBox.loading) return;                     // in flight — re-applies when done
        }
        const rawBuf = Number(toggleState['rrc.bufferFt']);
        const bufferFt = isNaN(rawBuf) ? 500 : rawBuf;
        const rawBaseMi = Number(toggleState['rrc.baseRadiusMi']);
        const baseRadiusMi = isNaN(rawBaseMi) ? 2 : rawBaseMi;
        // Fetch area: the SITE bounds + buffer when a setup exists; on a
        // fresh site (base station only) fall back to a radius around the
        // base so wells show before any FFZ/FP is drawn.
        let env = null, envMode = '';
        if (scout) {
            env = scout.env;
            envMode = `scout-${scout.stamp}`;
        } else if (bbox && _rrcSiteBBox.nonBaseN > 0) {
            const midLat = (bbox[1] + bbox[3]) / 2;
            const dLat = bufferFt / 364000;                                     // ~ft per degree latitude
            const dLng = bufferFt / (364000 * Math.cos(midLat * Math.PI / 180));
            env = [bbox[0] - dLng, bbox[1] - dLat, bbox[2] + dLng, bbox[3] + dLat];
            envMode = `site+${bufferFt}ft`;
        } else if (_rrcSiteBBox.basePts && _rrcSiteBBox.basePts.length) {
            const bp = _rrcSiteBBox.basePts[0];
            const radFt = baseRadiusMi * 5280;
            const dLat = radFt / 364000;
            const dLng = radFt / (364000 * Math.cos(bp.lat * Math.PI / 180));
            env = [bp.lng - dLng, bp.lat - dLat, bp.lng + dLng, bp.lat + dLat];
            envMode = `base+${baseRadiusMi}mi`;
        } else {
            removeRrcLayers();
            return;   // no geometry at all — logged by the bounds fetch
        }
        const geomKey = `${sid}|${envMode}|${wantWells}|${wantOrphans}|${wantPipes}`;
        const filterKey = ['oil', 'gas', 'inj', 'plugged', 'permit', 'dry', 'other']
            .map(k2 => toggleState[`rrc.st.${k2}`] === false ? '0' : '1').join('')
            + '|' + (toggleState['rrc.operator'] || 'all')
            + '|' + (toggleState['rrc.padMode'] !== false ? 'pad' : 'ind')
            + '|' + (toggleState['rrc.padClusterFt'] || 250);
        // Filter-only change → redraw from the cached fetch, no refetch.
        if (_rrcData && _rrcData.geomKey === geomKey) {
            if (_rrcDrawKey !== geomKey + '§' + filterKey) {
                drawRrcLayers(_rrcData.results, _rrcData.wantOrphans, _rrcData.env);
                _rrcDrawKey = geomKey + '§' + filterKey;
            }
            return;
        }
        if (_rrcFetching) return;
        _rrcFetching = true;
        const seq = ++_rrcSeq;
        console.log(`${TAG} RRC fetch area: ${envMode}`);
        const envParams = {
            geometry: env.join(','),
            geometryType: 'esriGeometryEnvelope',
            inSR: '4326', spatialRel: 'esriSpatialRelIntersects', returnGeometry: 'true',
        };
        const results = { wells: null, orphans: null, pipes: null };
        let pendingN = (wantWells ? 1 : 0) + (wantWells && wantOrphans ? 1 : 0) + (wantPipes ? 1 : 0);
        const finish = () => {
            _rrcFetching = false;
            if (seq !== _rrcSeq || toggleState['rrc.show'] !== true) return;
            _rrcData = { geomKey, results, wantOrphans, env };
            drawRrcLayers(results, wantOrphans, env);
            _rrcDrawKey = geomKey + '§' + filterKey;
            rrcBulkFetchOperators(geomKey, results);
        };
        const done = () => { if (--pendingN <= 0) finish(); };
        if (!pendingN) { _rrcFetching = false; return; }
        if (wantWells) {
            rrcQuery(1, Object.assign({ outFields: 'API,GIS_WELL_NUMBER,GIS_SYMBOL_DESCRIPTION,RELIAB' }, envParams), (j) => { results.wells = j; done(); });
            if (wantOrphans) rrcQuery(2, Object.assign({ outFields: 'API' }, envParams), (j) => { results.orphans = j; done(); });
        }
        if (wantPipes) {
            rrcQuery(13, Object.assign({ outFields: 'OPERATOR,COMMODITY_DESCRIPTION,SYSTEM_NAME,DIAMETER,INTERSTATE' }, envParams), (j) => { results.pipes = j; done(); });
        }
    }
    // Envelope-intersect queries return WHOLE line features — a pipeline
    // that merely touches the fetch area arrives with its entire 20-mile
    // geometry (user caught one drawn 100k ft past the site). Clip drawn
    // paths to the fetch envelope (+ a small visual margin) client-side.
    function rrcClipPathToEnv(pth, env) {
        if (!env) return [pth];
        const pad = 0.002;   // ~700 ft margin so lines don't stop dead at the edge
        const w = env[0] - pad, s2 = env[1] - pad, e = env[2] + pad, n = env[3] + pad;
        const inEnv = (p) => p[1] >= w && p[1] <= e && p[0] >= s2 && p[0] <= n;
        const out = [];
        let cur = [];
        for (let i = 1; i < pth.length; i++) {
            const a = pth[i - 1], b = pth[i];
            // Keep the segment if either end is inside, or its bbox crosses
            // the envelope (a long segment passing straight through).
            const keep = inEnv(a) || inEnv(b) ||
                (Math.min(a[1], b[1]) <= e && Math.max(a[1], b[1]) >= w
                 && Math.min(a[0], b[0]) <= n && Math.max(a[0], b[0]) >= s2);
            if (keep) {
                if (!cur.length) cur.push(a);
                cur.push(b);
            } else if (cur.length) {
                out.push(cur);
                cur = [];
            }
        }
        if (cur.length) out.push(cur);
        return out;
    }
    // ---- TX boundaries overlay (v34.106) — same RRC MapServer as the
    // wells, so rrcQuery() does the fetching. Districts/counties are huge
    // statewide polygons: maxAllowableOffset generalizes them to ~2 px so
    // a district boundary doesn't ship 50k vertices. ----
    const BND_LAYERS = [
        { key: 'districts', layerId: 31, outFields: 'DISTRICT',
          style: { color: '#b478ff', weight: 3.5, opacity: 0.85, fill: false },
          tip: (a) => `<strong>RRC District ${String(a.DISTRICT || '?').trim()}</strong>` },
        { key: 'counties', layerId: 29, outFields: 'COUNTY_NAME,FIPS',
          style: { color: '#ffffff', weight: 2, opacity: 0.7, dashArray: '10,6', fill: false },
          tip: (a) => `<strong>${String(a.COUNTY_NAME || '?').trim()} County</strong>` },
        { key: 'cities', layerId: 28, outFields: 'NAMELSAD',
          style: { color: '#ffa040', weight: 1.5, opacity: 0.8, dashArray: '4,4', fill: false },
          tip: (a) => `<strong>${String(a.NAMELSAD || '?').trim()}</strong><br>city limits — check drone ordinances` },
        { key: 'surveys', layerId: 24, outFields: 'ABSTRACT_LABEL,LEVEL1_SURVEY_NAME,LEVEL2_BLOCK_NUMBER,LEVEL3_SURVEY_NUMBER', minZoom: 13,
          style: { color: '#9aa4ad', weight: 1, opacity: 0.55, fill: false },
          tip: (a) => `<strong>${String(a.ABSTRACT_LABEL || '').trim() || 'Survey'}</strong><br>${[String(a.LEVEL1_SURVEY_NAME || '').trim(), a.LEVEL2_BLOCK_NUMBER ? `Blk ${String(a.LEVEL2_BLOCK_NUMBER).trim()}` : null, a.LEVEL3_SURVEY_NUMBER ? `Sec ${String(a.LEVEL3_SURVEY_NUMBER).trim()}` : null].filter(Boolean).join(' · ')}` },
    ];
    let _bndLayers = [];
    let _bndKey = '';
    let _bndFetching = false;
    let _bndSeq = 0;
    let _bndData = null;   // { districts: [{a, rings:[{lat,lng}[]]}], counties: [...], cities: [...] } for the badge
    const BND_BADGE_ID = 'aim-bnd-badge';
    // Badge follows the CURSOR (v34.109 — panning the map to ask "what's
    // over there" was backwards). Falls back to view center until the
    // mouse first enters the map.
    let _bndCursor = null;
    let _bndMoveMap = null;
    let _bndMoveFn = null;
    let _bndBadgeAt = 0;
    function bndEnsureCursorHook(map) {
        if (_bndMoveMap === map || typeof map.on !== 'function') return;
        if (_bndMoveMap && _bndMoveFn) { try { _bndMoveMap.off('mousemove', _bndMoveFn); } catch (e) {} }
        _bndMoveFn = (ev) => {
            _bndCursor = ev.latlng;
            const now = Date.now();
            if (now - _bndBadgeAt < 80) return;   // ~12 Hz is plenty
            _bndBadgeAt = now;
            updateBndBadge();
        };
        try { map.on('mousemove', _bndMoveFn); _bndMoveMap = map; } catch (e) {}
    }
    function removeBndBadge() {
        const el = document.getElementById(BND_BADGE_ID);
        if (el) el.remove();
    }
    // "You are here" badge — hovering a REGION only works on its stroke,
    // and a shared line can't say which side it names (user feedback).
    // The badge answers it for the view center: district · county · city.
    function updateBndBadge() {
        const map = getLeafletMap();
        if (!map || !_bndData || toggleState['bounds.show'] !== true) { removeBndBadge(); return; }
        let c2 = _bndCursor;
        if (!c2) { try { c2 = map.getCenter(); } catch (e) { return; } }
        const hit = (key) => {
            const feats = _bndData[key] || [];
            for (const f of feats) {
                for (const ring of f.rings) {
                    try { if (pointInPolygon(c2.lat, c2.lng, ring)) return f.a; } catch (e) {}
                }
            }
            return null;
        };
        const parts = [];
        if (toggleState['bounds.districts'] !== false) {
            const d2 = hit('districts');
            if (d2) parts.push(`RRC District ${String(d2.DISTRICT || '?').trim()}`);
        }
        if (toggleState['bounds.counties'] !== false) {
            const d2 = hit('counties');
            if (d2) parts.push(`${String(d2.COUNTY_NAME || '?').trim()} County`);
        }
        if (toggleState['bounds.cities'] === true) {
            const d2 = hit('cities');
            if (d2) parts.push(String(d2.NAMELSAD || '').trim());
        }
        if (!parts.length) { removeBndBadge(); return; }
        let el = document.getElementById(BND_BADGE_ID);
        if (!el) {
            const container = (typeof map.getContainer === 'function') ? map.getContainer() : null;
            if (!container) return;
            el = document.createElement('div');
            el.id = BND_BADGE_ID;
            el.style.cssText = 'position:absolute;left:10px;bottom:22px;z-index:900;pointer-events:none;'
                + 'background:rgba(16,22,31,0.85);border:1px solid rgba(180,120,255,0.5);border-radius:6px;'
                + 'padding:3px 10px;color:#e6d8ff;font:600 12px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;'
                + 'box-shadow:0 2px 8px rgba(0,0,0,0.4);';
            container.appendChild(el);
        }
        el.textContent = parts.join(' · ');
    }
    function removeTxBoundaries() {
        removeBndBadge();
        _bndData = null;
        _bndCursor = null;
        if (_bndMoveMap && _bndMoveFn) { try { _bndMoveMap.off('mousemove', _bndMoveFn); } catch (e) {} }
        _bndMoveMap = null;
        _bndMoveFn = null;
        if (!_bndLayers.length) { _bndKey = ''; return; }
        const map = getLeafletMap();
        _bndLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _bndLayers = [];
        _bndKey = '';
    }
    function applyTxBoundaries() {
        const map = getLeafletMap();
        if (!map || typeof map.getBounds !== 'function') return;
        if (toggleState['bounds.show'] !== true) { removeTxBoundaries(); return; }
        if (typeof GM_xmlhttpRequest !== 'function') return;
        bndEnsureCursorHook(map);
        let b2, zoom;
        try { b2 = map.getBounds(); zoom = map.getZoom(); } catch (e) { return; }
        const active = BND_LAYERS.filter(d2 => toggleState[`bounds.${d2.key}`] !== false && !(d2.minZoom && zoom < d2.minZoom) && !(d2.key === 'cities' && toggleState['bounds.cities'] !== true) && !(d2.key === 'surveys' && toggleState['bounds.surveys'] !== true));
        if (!active.length) { removeTxBoundaries(); return; }
        const w = b2.getWest(), s2 = b2.getSouth(), e = b2.getEast(), n = b2.getNorth();
        const optsKey = active.map(d2 => d2.key).join(',');
        const [kEnv, kOpts] = _bndKey.split('#') .length === 2 ? _bndKey.split('#') : [null, null];
        if (kOpts === optsKey && kEnv) {
            const env = kEnv.split(',').map(Number);
            if (w >= env[0] && s2 >= env[1] && e <= env[2] && n <= env[3]) { updateBndBadge(); return; }
        }
        if (_bndFetching) return;
        _bndFetching = true;
        const seq = ++_bndSeq;
        const padLng = Math.max(e - w, 0.02), padLat = Math.max(n - s2, 0.02);
        const fw = w - padLng, fs = s2 - padLat, fe = e + padLng, fn = n + padLat;
        // ~2 px generalization so statewide polygons arrive light.
        const offset = (360 / (256 * Math.pow(2, zoom))) * 2;
        const results = {};
        let pend = active.length;
        active.forEach(d2 => {
            rrcQuery(d2.layerId, {
                geometry: `${fw},${fs},${fe},${fn}`, geometryType: 'esriGeometryEnvelope',
                inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
                outFields: d2.outFields, returnGeometry: 'true',
                maxAllowableOffset: String(offset),
            }, (j) => {
                results[d2.key] = j;
                if (--pend <= 0) {
                    _bndFetching = false;
                    if (seq !== _bndSeq || toggleState['bounds.show'] !== true) return;
                    drawTxBoundaries(active, results);
                    _bndKey = `${fw},${fs},${fe},${fn}#${optsKey}`;
                }
            });
        });
    }
    function drawTxBoundaries(active, results) {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L) return;
        _bndLayers.forEach(l => { try { map.removeLayer(l); } catch (e) {} });
        _bndLayers = [];
        const canTip = !!(L.Tooltip && L.Polygon && L.Polygon.prototype.bindTooltip);
        let drawn = 0;
        _bndData = {};
        active.forEach(d2 => {
            const j = results[d2.key];
            if (!j || !Array.isArray(j.features)) return;
            const badgeFeats = [];
            j.features.forEach(f => {
                const a = f.attributes || {};
                const rings = ((f.geometry && f.geometry.rings) || []).filter(r => Array.isArray(r) && r.length >= 3);
                const ringsLL = rings.map(r => r.map(xy => ({ lat: xy[1], lng: xy[0] })));
                badgeFeats.push({ a, rings: ringsLL });
                rings.forEach((r, ri) => {
                    try {
                        const poly = L.polygon(r.map(xy => [xy[1], xy[0]]), Object.assign({ interactive: canTip }, d2.style));
                        if (canTip) { try { poly.bindTooltip(d2.tip(a), { sticky: true, direction: 'top', opacity: 0.95 }); } catch (e) {} }
                        poly.addTo(map);
                        _bndLayers.push(poly);
                        drawn++;
                        // Survey squares get their abstract printed INSIDE —
                        // the stroke-only hover was useless on small tiles.
                        if (d2.key === 'surveys' && ri === 0) {
                            const label = String(a.ABSTRACT_LABEL || '').trim();
                            if (label) {
                                const ring2 = ringsLL[ri];
                                const cLat = ring2.reduce((t2, p2) => t2 + p2.lat, 0) / ring2.length;
                                const cLng = ring2.reduce((t2, p2) => t2 + p2.lng, 0) / ring2.length;
                                const mk = L.marker([cLat, cLng], {
                                    interactive: false, keyboard: false,
                                    icon: L.divIcon({ className: '', iconSize: [80, 14], iconAnchor: [40, 7],
                                        html: `<div style="color:#c7ced6;font:600 10px sans-serif;text-align:center;text-shadow:0 0 3px #000,0 0 3px #000;opacity:0.85;">${label}</div>` }),
                                });
                                mk.addTo(map);
                                _bndLayers.push(mk);
                            }
                        }
                    } catch (e) {}
                });
            });
            _bndData[d2.key] = badgeFeats;
            if (j.exceededTransferLimit) console.warn(`${TAG} TX boundaries: ${d2.key} hit the record cap in this view — zoom in for full coverage`);
        });
        updateBndBadge();
        console.log(`${TAG} TX boundaries: ${drawn} ring(s) drawn [${active.map(d2 => d2.key).join(', ')}]`);
    }

    // ---- TX land-parcel identify (v34.104) ----
    const PARCELS_IDENTIFY_URL = 'https://feature.geographic.texas.gov/arcgis/rest/services/Parcels/stratmap_land_parcels_48_most_recent/MapServer/identify';
    let _parcelLayers = [];
    let _parcelArmed = false;
    let _parcelClickFn = null;
    function parcelsClear() {
        const map = getLeafletMap();
        _parcelLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _parcelLayers = [];
    }
    function parcelsDisarm() {
        if (!_parcelArmed) return;
        _parcelArmed = false;
        const map = getLeafletMap();
        if (map && _parcelClickFn) { try { map.off('click', _parcelClickFn); } catch (e) {} }
        _parcelClickFn = null;
    }
    function parcelsToggleArm() {
        if (_parcelArmed) {
            parcelsDisarm();
            showKMLToast('Land-owner mode OFF.', 3000);
            return;
        }
        const map = getLeafletMap();
        if (!map || typeof map.on !== 'function') { showKMLToast('Map not ready.', 3000); return; }
        if (typeof GM_xmlhttpRequest !== 'function') { showKMLToast('Tampermonkey grants need re-approval.', 5000); return; }
        _parcelArmed = true;
        _parcelClickFn = (ev) => {
            // Shift+click is the REMOVE gesture (handled on the polygon) —
            // don't identify a fresh parcel underneath it.
            if (ev.originalEvent && ev.originalEvent.shiftKey) return;
            try { parcelsIdentify(ev.latlng); } catch (e) { console.warn(`${TAG} parcel identify threw:`, e); }
        };
        map.on('click', _parcelClickFn);
        showKMLToast('🏠 Land-owner mode: click any pad. Click the button again to stop.', 6000);
    }
    function parcelsIdentify(latlng) {
        const map = getLeafletMap();
        if (!map || !latlng) return;
        let b2;
        try { b2 = map.getBounds(); } catch (e) { return; }
        const params = new URLSearchParams({
            f: 'json',
            geometry: `${latlng.lng},${latlng.lat}`,
            geometryType: 'esriGeometryPoint', sr: '4326',
            layers: 'all:0', tolerance: '2',
            mapExtent: `${b2.getWest()},${b2.getSouth()},${b2.getEast()},${b2.getNorth()}`,
            imageDisplay: '800,600,96', returnGeometry: 'true',
        });
        GM_xmlhttpRequest({
            method: 'GET', url: `${PARCELS_IDENTIFY_URL}?${params.toString()}`, timeout: 25000,
            onload: (resp) => {
                let j = null;
                try { j = JSON.parse(resp.responseText); } catch (e) {}
                if (!j || j.error || !Array.isArray(j.results) || !j.results.length) {
                    showKMLToast('No parcel record at that spot.', 4000);
                    if (j && j.error) console.warn(`${TAG} parcel identify error:`, j.error);
                    return;
                }
                drawParcel(j.results[0]);
            },
            onerror: () => showKMLToast('Parcel lookup failed: network error.', 4000),
            ontimeout: () => showKMLToast('Parcel lookup timed out.', 4000),
        });
    }
    function drawParcel(res) {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L) return;
        const a = res.attributes || {};
        const esc = (v) => String(v == null ? '' : v).replace(/</g, '&lt;');
        const money = (v) => { const n = Number(v); return isFinite(n) && n > 0 ? `$${n.toLocaleString()}` : null; };
        const acres = (() => { const n = Number(a.GIS_AREA || a.LEGAL_AREA); return isFinite(n) && n > 0 ? `${n.toFixed(1)} ac` : null; })();
        const rings = ((res.geometry && res.geometry.rings) || []).map(r => r.map(xy => [xy[1], xy[0]])).filter(r => r.length >= 3);
        if (!rings.length) { showKMLToast(`Owner: ${a.OWNER_NAME || '?'} (no boundary returned)`, 6000); return; }
        const canTip = !!(L.Tooltip && L.Polygon && L.Polygon.prototype.bindTooltip);
        try {
            const poly = L.polygon(rings, { color: '#c8ff4d', weight: 2.5, dashArray: '6,4', fillColor: '#c8ff4d', fillOpacity: 0.06, interactive: canTip });
            if (canTip) {
                const lines = [
                    `<strong>${esc(a.OWNER_NAME || '?')}</strong>`,
                    a.LEGAL_DESC ? esc(a.LEGAL_DESC) : null,
                    [acres, money(a.MKT_VALUE) ? `mkt ${money(a.MKT_VALUE)}` : null].filter(Boolean).join(' · ') || null,
                    (a.SITUS_ADDR || '').trim().replace(/\s+,/g, ',') ? `Situs: ${esc((a.SITUS_ADDR || '').trim())}` : null,
                    (a.MAIL_ADDR || '').trim() ? `Mail: ${esc((a.MAIL_ADDR || '').trim())}${a.MAIL_CITY ? `, ${esc(a.MAIL_CITY)}` : ''}` : null,
                    `<span style="opacity:0.6">${esc(a.SOURCE || 'county appraisal')} · ${esc(a.TAX_YEAR || '')}</span>`,
                ].filter(Boolean);
                lines.push('<span style="opacity:0.55">shift-click outline to remove</span>');
                try { poly.bindTooltip(lines.join('<br>'), { sticky: true, direction: 'top', opacity: 0.97 }); } catch (e) {}
                // Shift+click removes JUST this parcel (Clear button nukes all).
                try {
                    poly.on('click', (ev2) => {
                        if (!(ev2.originalEvent && ev2.originalEvent.shiftKey)) return;
                        try { if (L.DomEvent && L.DomEvent.stop) L.DomEvent.stop(ev2); } catch (e) {}
                        try { map.removeLayer(poly); } catch (e) {}
                        _parcelLayers = _parcelLayers.filter(l2 => l2 !== poly);
                        showKMLToast('Parcel outline removed.', 2500);
                    });
                } catch (e) {}
            }
            poly.addTo(map);
            _parcelLayers.push(poly);
            showKMLToast(`🏠 ${a.OWNER_NAME || '?'}${acres ? ` · ${acres}` : ''}`, 6000);
            console.log(`${TAG} parcel: ${a.OWNER_NAME} · ${a.LEGAL_DESC} · ${acres || ''} · ${a.COUNTY || ''}`);
        } catch (e) {
            console.warn(`${TAG} drawParcel threw:`, e);
        }
    }
    // "One point per PAD": single-linkage clustering — wells within
    // padClusterFt of any cluster member join it. One labeled marker per
    // cluster: count inside, border = dominant status (orphan trumps),
    // hover = operator / lease / status rollup / every API.
    function rrcClusterWells(list, maxM) {
        const clusters = [];
        const dM = (a, b) => {
            const dLat = (a.lat - b.lat) * 110540;
            const dLng = (a.lng - b.lng) * 111320 * Math.cos(a.lat * Math.PI / 180);
            return Math.sqrt(dLat * dLat + dLng * dLng);
        };
        list.forEach(w3 => {
            const hits = clusters.filter(c => c.some(m => dM(m, w3) <= maxM));
            if (!hits.length) { clusters.push([w3]); return; }
            hits[0].push(w3);
            // w3 bridged several clusters — merge them into the first.
            for (let i2 = 1; i2 < hits.length; i2++) {
                hits[0].push(...hits[i2]);
                hits[i2].length = 0;
            }
        });
        return clusters.filter(c => c.length);
    }
    const RRC_STATUS_PRIORITY = ['oil', 'gas', 'inj', 'permit', 'other', 'dry', 'plugged'];
    function drawRrcPadPoints(visWells, L, map, add, canTip, esc) {
        const rawClus = Number(toggleState['rrc.padClusterFt']);
        const maxM = (isNaN(rawClus) ? 250 : rawClus) / 3.28084;
        const pads = rrcClusterWells(visWells, maxM);
        pads.forEach(members => {
            const cLat = members.reduce((t2, m) => t2 + m.lat, 0) / members.length;
            const cLng = members.reduce((t2, m) => t2 + m.lng, 0) / members.length;
            const anyOrphan = members.some(m => m.orphan);
            let cls = 'plugged';
            members.forEach(m => {
                const c2 = rrcStatusClass(m.desc);
                if (RRC_STATUS_PRIORITY.indexOf(c2) < RRC_STATUS_PRIORITY.indexOf(cls)) cls = c2;
            });
            const color = anyOrphan ? '#c000ff' : rrcWellColor(members.find(m => rrcStatusClass(m.desc) === cls).desc);
            const mk = L.marker([cLat, cLng], {
                interactive: canTip, keyboard: false,
                icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13],
                    html: `<div style="width:22px;height:22px;border-radius:50%;background:rgba(16,22,31,0.92);border:3px solid ${color};color:#fff;font:bold 11px/16px sans-serif;text-align:center;box-shadow:0 0 4px #000;">${members.length}</div>` }),
            });
            const padTip = () => {
                const infos = members.map(m => _rrcWellInfo[m.api]).filter(i2 => i2 && i2 !== 'pending' && i2 !== 'none');
                const opSet = [...new Set(infos.map(i2 => i2.operator))];
                const leaseSet = [...new Set(infos.map(i2 => `"${i2.lease}"`))];
                const stat = {};
                members.forEach(m => { stat[m.desc] = (stat[m.desc] || 0) + 1; });
                const statTxt = Object.keys(stat).map(k3 => `${stat[k3]}× ${esc(k3)}`).join(', ');
                const apiLines = members.slice(0, 8).map(m => `API ${rrcFmtApi(m.api)}${m.wellNo ? ` #${esc(m.wellNo)}` : ''}`).join('<br>');
                return `<strong>${opSet.length ? esc(opSet.join(' + ')) : '<span style="opacity:0.7">operator lookup pending…</span>'}</strong>`
                    + `${leaseSet.length ? `<br>Lease ${esc(leaseSet.join(', '))}` : ''}`
                    + `<br>${members.length} well${members.length === 1 ? '' : 's'}: ${statTxt}${anyOrphan ? ' · <span style="color:#c000ff">ORPHAN on pad</span>' : ''}`
                    + `<br><span style="opacity:0.8">${apiLines}${members.length > 8 ? `<br>…+${members.length - 8} more` : ''}</span>`
                    + `<br><span style="opacity:0.6">click to copy API list</span>`;
            };
            if (canTip) {
                try {
                    mk.bindTooltip(padTip(), { sticky: true, direction: 'top', opacity: 0.95 });
                    mk.on('click', () => {
                        try { navigator.clipboard.writeText(members.map(m => rrcFmtApi(m.api)).join('\n')); } catch (e) {}
                        try { mk.setTooltipContent(padTip()); if (mk.openTooltip) mk.openTooltip(); } catch (e) {}
                    });
                } catch (e) {}
            }
            add(mk);
        });
        console.log(`${TAG} RRC pad mode: ${visWells.length} wells → ${pads.length} pad point(s)`);
        return visWells.length;
    }
    function drawRrcLayers(results, wantOrphans, env) {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L) return;
        _rrcLayers.forEach(l => { try { map.removeLayer(l); } catch (e) {} });
        _rrcLayers = [];
        const canTip = !!(L.Tooltip && L.CircleMarker && L.CircleMarker.prototype.bindTooltip);
        const esc = (v) => String(v == null ? '' : v).replace(/</g, '&lt;');
        const add = (mk) => { try { mk.addTo(map); _rrcLayers.push(mk); } catch (e) {} };
        let wellsN = 0, pipesN = 0;
        if (!results.wells) _rrcTruncated = false;
        const orphanApis = new Set();
        if (wantOrphans && results.orphans && Array.isArray(results.orphans.features)) {
            results.orphans.features.forEach(f => { if (f.attributes && f.attributes.API != null) orphanApis.add(String(f.attributes.API).trim()); });
        }
        if (results.pipes && Array.isArray(results.pipes.features)) {
            results.pipes.features.forEach(f => {
                const a = f.attributes || {};
                ((f.geometry && f.geometry.paths) || []).forEach(pth => {
                    if (!Array.isArray(pth) || pth.length < 2) return;
                    rrcClipPathToEnv(pth.map(xy => [xy[1], xy[0]]), env).forEach(clipped => {
                        if (clipped.length < 2) return;
                        const pl = L.polyline(clipped, { color: '#2fd6c3', weight: 3, opacity: 0.8, dashArray: '10,4', interactive: canTip });
                        if (canTip) { try { pl.bindTooltip(`<strong>${esc(a.OPERATOR || 'pipeline')}</strong><br>${esc(a.COMMODITY_DESCRIPTION || '')}${a.DIAMETER ? ` · ${esc(a.DIAMETER)}"` : ''}${a.SYSTEM_NAME ? `<br>${esc(a.SYSTEM_NAME)}` : ''}`, { sticky: true, direction: 'top', opacity: 0.95 }); } catch (e) {} }
                        add(pl);
                        pipesN++;
                    });
                });
            });
        }
        if (results.wells && Array.isArray(results.wells.features)) {
            const opFilter = String(toggleState['rrc.operator'] || 'all');
            const visWells = [];
            results.wells.features.forEach(f => {
                const a = f.attributes || {};
                if (!f.geometry || typeof f.geometry.y !== 'number') return;
                const api = String(a.API || '').trim();
                const orphan = orphanApis.has(api);
                // Per-status visibility (orphans always show when the orphan
                // marker toggle is on — an orphan you can't see is the worst).
                if (!orphan && toggleState[`rrc.st.${rrcStatusClass(a.GIS_SYMBOL_DESCRIPTION)}`] === false) return;
                // Operator filter (from the bulk EWA fetch). Unknown-operator
                // wells hide while a specific operator is selected.
                if (opFilter !== 'all') {
                    const info = _rrcWellInfo[api];
                    if (!info || info === 'pending' || info === 'none' || info.operator !== opFilter) return;
                }
                visWells.push({ api, lat: f.geometry.y, lng: f.geometry.x, orphan, desc: (a.GIS_SYMBOL_DESCRIPTION || '?').trim(), wellNo: (a.GIS_WELL_NUMBER || '').trim() });
            });
            if (toggleState['rrc.padMode'] !== false) {
                wellsN = drawRrcPadPoints(visWells, L, map, add, canTip, esc);
            } else {
                visWells.forEach(w3 => {
                    const color = w3.orphan ? '#c000ff' : rrcWellColor(w3.desc);
                    const mk = L.circleMarker([w3.lat, w3.lng], {
                        radius: w3.orphan ? 7 : 5, color, weight: w3.orphan ? 3 : 2,
                        fillColor: '#10161f', fillOpacity: 0.85, interactive: canTip,
                    });
                    if (canTip) {
                        try {
                            const baseTip = `<strong>API ${rrcFmtApi(w3.api)}</strong>${w3.wellNo ? ` · Well ${esc(w3.wellNo)}` : ''}<br>${esc(w3.desc)}${w3.orphan ? ' · <span style="color:#c000ff">ORPHAN</span>' : ''}`;
                            const infoTip = (info) => `${baseTip}<br><strong>${esc(info.operator)}</strong><br>Lease "${esc(info.lease)}" (#${esc(info.leaseNo)}) · ${esc(info.field)}<br>${esc(info.county)} Co · ${info.onSched === 'Y' ? 'on schedule' : 'OFF schedule'}${info.depth ? ` · ${esc(info.depth)} ft` : ''}`;
                            const known = _rrcWellInfo[w3.api];
                            mk.bindTooltip(known && known !== 'pending' && known !== 'none' ? infoTip(known)
                                : `${baseTip}<br><span style="opacity:0.7">click → operator + lease (copies API)</span>`,
                                { sticky: true, direction: 'top', opacity: 0.95 });
                            mk.on('click', () => {
                                try { navigator.clipboard.writeText(rrcFmtApi(w3.api)); } catch (e) {}
                                rrcFetchWellInfo(w3.api, (info) => {
                                    if (!info) { try { mk.setTooltipContent(`${baseTip}<br><span style="color:#ff8080">no wellbore record found</span>`); } catch (e) {} return; }
                                    try { mk.setTooltipContent(infoTip(info)); if (mk.openTooltip) mk.openTooltip(); } catch (e) {}
                                });
                            });
                        } catch (e) {}
                    }
                    add(mk);
                    wellsN++;
                });
            }
            _rrcTruncated = !!results.wells.exceededTransferLimit;
            if (_rrcTruncated) {
                console.warn(`${TAG} RRC wells: view exceeds the 1000-record cap — showing the first 1000, zoom in for full coverage`);
                // Console-only was invisible — this is exactly the "why is
                // there no pin on that pad?" trap, so say it out loud (at
                // most once a minute).
                if (Date.now() - _rrcToastAt > 60000) {
                    _rrcToastAt = Date.now();
                    try { showKMLToast('⚠ RRC wells: too many in view — showing the first 1000. Zoom in and missing pads will fill in.', 7000); } catch (e) {}
                }
            }
        }
        console.log(`${TAG} RRC overlay: ${wellsN} well(s)${orphanApis.size ? ` (${orphanApis.size} orphan in view)` : ''}, ${pipesN} pipeline segment(s)`);
    }

    // Vector airspace boundaries (v34.89). Queries the FAA AIS
    // Class_Airspace FeatureServer for the current view (padded 2×, so
    // panning nearby doesn't refetch) and draws Class B/C/D/E rings as
    // Leaflet polygons — sharp at pad zoom where the raster sectional is
    // a blur. Hover a boundary for name + floor/ceiling (when this
    // Leaflet build ships Tooltip). Class A skipped (FL180+).
    const _ASP_QUERY_URL = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/Class_Airspace/FeatureServer/0/query';
    let _aimAspLayers = [];
    let _aimAspEnvelope = null;    // envelope the current layers were fetched for
    let _aimAspFetching = false;
    let _aimAspSeq = 0;
    function _stylerL() {
        try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.L) return unsafeWindow.L; } catch (e) {}
        try { return window.L || null; } catch (e) {}
        return null;
    }
    function applyAirspaceVectors() {
        const map = getLeafletMap();
        if (!map || typeof map.getBounds !== 'function') return;
        if (toggleState['faachart.vectors'] !== true) { removeAirspaceVectors(); return; }
        let b;
        try { b = map.getBounds(); } catch (e) { return; }
        const w = b.getWest(), s = b.getSouth(), e = b.getEast(), n = b.getNorth();
        const env = _aimAspEnvelope;
        if ((env && w >= env.w && e <= env.e && s >= env.s && n <= env.n) || _aimAspFetching) return;
        if (typeof GM_xmlhttpRequest !== 'function') return;
        _aimAspFetching = true;
        const seq = ++_aimAspSeq;
        const padLng = Math.max(e - w, 0.05), padLat = Math.max(n - s, 0.05);
        const fetched = { w: w - padLng, s: s - padLat, e: e + padLng, n: n + padLat };
        const params = new URLSearchParams({
            f: 'json',
            geometry: `${fetched.w},${fetched.s},${fetched.e},${fetched.n}`,
            geometryType: 'esriGeometryEnvelope', inSR: '4326',
            spatialRel: 'esriSpatialRelIntersects',
            outFields: 'NAME,CLASS,LOWER_VAL,UPPER_VAL,LOWER_UOM,IDENT',
            returnGeometry: 'true', outSR: '4326',
        });
        GM_xmlhttpRequest({
            method: 'GET',
            url: `${_ASP_QUERY_URL}?${params.toString()}`,
            timeout: 25000,
            onload: (resp) => {
                _aimAspFetching = false;
                if (seq !== _aimAspSeq) return;   // superseded by a newer request
                if (toggleState['faachart.vectors'] !== true) return;   // toggled off mid-flight
                let json;
                try { json = JSON.parse(resp.responseText); } catch (err) { console.warn(`${TAG} airspace vectors: bad JSON`); return; }
                if (resp.status !== 200 || json.error) {
                    console.warn(`${TAG} airspace vectors fetch failed:`, resp.status, json && json.error);
                    return;
                }
                _aimAspEnvelope = fetched;
                drawAirspaceVectors(json.features || []);
            },
            onerror: () => { _aimAspFetching = false; console.warn(`${TAG} airspace vectors: network error`); },
            ontimeout: () => { _aimAspFetching = false; console.warn(`${TAG} airspace vectors: timed out`); },
        });
    }
    function drawAirspaceVectors(feats) {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L) return;
        // wipe previous set (envelope changed)
        _aimAspLayers.forEach(l => { try { map.removeLayer(l); } catch (e) {} });
        _aimAspLayers = [];
        const canTip = !!(L.Tooltip && L.Polygon && L.Polygon.prototype.bindTooltip);
        // Roughly the sectional's own conventions: B solid blue, C solid
        // magenta, D dashed blue, E dashed magenta (fainter for the
        // 700/1200 ft transition floors that cover most of the country).
        // Weights are deliberately chunky — the stroke IS the hover target
        // for the tooltip, and thin lines were fiddly to hit (user feedback
        // 2026-07-02). Fill stays off: an interactive fill would tooltip
        // the entire map inside big Class E areas.
        const styleFor = (cls, floor) => {
            if (cls === 'B') return { color: '#3f8cff', weight: 5 };
            if (cls === 'C') return { color: '#d05fd0', weight: 5 };
            if (cls === 'D') return { color: '#3f8cff', weight: 4, dashArray: '9,6' };
            return floor > 0
                ? { color: '#b08ab0', weight: 3, dashArray: '4,8', opacity: 0.55 }
                : { color: '#d05fd0', weight: 4, dashArray: '5,7' };
        };
        let drawn = 0;
        feats.forEach(f => {
            const a = f.attributes || {};
            if (!a.CLASS || a.CLASS === 'A') return;
            const floor = typeof a.LOWER_VAL === 'number' ? a.LOWER_VAL : Number(a.LOWER_VAL) || 0;
            const st = styleFor(a.CLASS, floor);
            ((f.geometry && f.geometry.rings) || []).forEach(r => {
                if (!Array.isArray(r) || r.length < 3) return;
                try {
                    const poly = L.polygon(r.map(xy => [xy[1], xy[0]]), Object.assign({
                        fill: false, opacity: 0.85, interactive: canTip,
                    }, st));
                    if (canTip) {
                        const top = (typeof a.UPPER_VAL === 'number' && a.UPPER_VAL > 0) ? `${a.UPPER_VAL.toLocaleString()} ft` : '∞';
                        try { poly.bindTooltip(`<strong>${String(a.NAME || '').replace(/</g, '&lt;')}</strong><br>Class ${a.CLASS} · ${floor <= 0 ? 'surface' : floor.toLocaleString() + ' ft'} → ${top}`, { sticky: true, direction: 'top', opacity: 0.95 }); } catch (e) {}
                    }
                    poly.addTo(map);
                    _aimAspLayers.push(poly);
                    drawn++;
                } catch (e) {}
            });
        });
        console.log(`${TAG} airspace vectors: ${drawn} boundary ring(s) drawn`);
    }
    function removeAirspaceVectors() {
        if (!_aimAspLayers.length) { _aimAspEnvelope = null; return; }
        const map = getLeafletMap();
        _aimAspLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        _aimAspLayers = [];
        _aimAspEnvelope = null;
        console.log(`${TAG} airspace vectors removed`);
    }

    // Apply the three Map-performance levers (satellite hide, ortho low-res,
    // ortho hide) WITHOUT requiring the styler master to be active. Each
    // underlying function is idempotent and reads live perf flags + handles
    // its own restore branch, so it's safe to call from here AND from
    // runUpdate. This is what lets the perf toggles work when Outlines is off.
    function applyPerfMapSettings() {
        try { applyBasemapLayer(); } catch (e) { console.warn(`${TAG} basemap re-apply on perf toggle failed:`, e); }   // hide-satellite also drops / restores our basemap
        try { applyMapBackgroundVisibility(); } catch (e) {}
        try { applyOrthoSettings(); } catch (e) {}
        try { applyOrthoVisibility(); } catch (e) {}
    }

    // Independent keep-alive: while any Map-performance lever is ON, re-apply
    // on a slow tick. Catches ortho/satellite layers Percepto adds later (on
    // pan / mission open / nav) and re-suppresses any it re-adds. Runs
    // regardless of isActive: when Outlines is ON, runUpdate's heartbeat is
    // hash-gated and may not re-fire after Percepto re-adds an ortho layer,
    // letting suppressed imagery flicker back. The appliers are idempotent and
    // cheap (a few eachLayer sweeps), so re-applying unconditionally is safe.
    setInterval(() => {
        try {
            if (perfHideOrtho || perfHideSatellite || perfOrthoLowRes) {
                applyPerfMapSettings();
            }
        } catch (e) {}
    }, 1500);

    // Debug hook (v34.80): read this instance's live perf state + force-apply
    // from the console. Exposed on unsafeWindow so it's reachable cross-frame:
    //   document.querySelector('iframe').contentWindow.__aim_styler_debug()
    //   document.querySelector('iframe').contentWindow.__aim_styler_applyPerf()
    try {
        const _g = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window);
        _g.__aim_styler_debug = function () {
            const map = getLeafletMap();
            let orthoOnMap = 0, satOnMap = 0;
            if (map && typeof map.eachLayer === 'function') map.eachLayer(l => {
                if (l && l._url) {
                    if (_ORTHO_URL_PATTERNS.some(p => p.test(l._url))) orthoOnMap++;
                    if (_SAT_URL_PATTERNS.some(p => p.test(l._url))) satOnMap++;
                }
            });
            return { frame: FRAME_ID, version: SCRIPT_VERSION, isActive,
                perfHideOrtho, perfHideSatellite, perfOrthoLowRes,
                mapFound: !!map, orthoOnMap, satOnMap, removedStash: _aimRemovedOrtho.size };
        };
        _g.__aim_styler_applyPerf = function () { applyPerfMapSettings(); return _g.__aim_styler_debug(); };
    } catch (e) {}

    // Flight-path vertex dot styling. Percepto renders FP vertices as
    // `<div class="map-marker__flight-path-vertex …">` icons in
    // .leaflet-marker-pane with inline width/height/margin styles. Our
    // injected stylesheet wins via !important and persists across
    // Percepto's re-renders (CSS rules don't need re-application like
    // inline styles do). One style tag per page; content updated as the
    // user changes the FP vertex toggles.
    const FP_VERTEX_STYLE_ID = 'aim-fp-vertex-style';
    // v34.174: Percepto now draws vertex dots as SVG circle paths in the
    // marker pane (stroke / fill = var(--map-vertex-…)) instead of the old
    // <div class="map-marker__flight-path-vertex">, so the show / size / colour
    // settings silently did nothing. Both shapes are handled. SVG circles can
    // only be resized by scaling (their radius lives in the path `d`); 10 px
    // is treated as Percepto's native dot size. v34.175: every ring takes the
    // chosen colour (skipping "middle" rings left the dot white).
    const VERTEX_SVG_BASE = '.leaflet-marker-pane svg path.leaflet-interactive';
    const VERTEX_SVG_SEL = `${VERTEX_SVG_BASE}:is([stroke^="var(--map-vertex"], [fill^="var(--map-vertex"])`;
    const VERTEX_SVG_KEEP = ['error', 'disconnect', 'invalid', 'warning'].map(w => `:not([stroke*="${w}"]):not([fill*="${w}"])`).join('');
    const VERTEX_NATIVE_PX = 10;
    function applyVertexStyle() {
        let el = document.getElementById(FP_VERTEX_STYLE_ID);
        if (!el) {
            el = document.createElement('style');
            el.id = FP_VERTEX_STYLE_ID;
            (document.head || document.documentElement).appendChild(el);
        }
        const masterOn = toggleState['fp.show'] !== false;
        const verts = document.querySelectorAll('.map-marker__flight-path-vertex');
        const setCss = (css) => { if (el.textContent !== css) el.textContent = css; };   // write-free when unchanged
        if (!masterOn) {
            setCss('');
            // Restore any inline display we forced
            verts.forEach(d => d.style.removeProperty('display'));
            return;
        }

        // Note: previous versions auto-showed vertices when EDIT_MODE_SELECTOR
        // matched anything. That selector is too broad — it picks up the
        // always-present native FFZ + FP dashed outlines (every site has
        // dozens), so `inEditMode` evaluated true permanently and dots were
        // never hidden. Until we identify a tighter "is the user editing
        // RIGHT NOW" signal, the toggle is the sole control: ON = always
        // show, OFF = always hide (except red/error variants).
        const show = toggleState['fp.show-vertices'] === true;

        const color = toggleState['fp.vertex-color'] || '#1ca0de';
        const sizeRaw = Number(toggleState['fp.vertex-size']);
        const size = isNaN(sizeRaw) ? 10 : sizeRaw;
        const margin = size / 2;

        if (show) {
            // Render all vertex dots at the user's color + size. Class-selector
            // CSS is enough here because we're not trying to override anything
            // critical — Percepto's defaults give visible dots, we just tweak
            // size/color on top.
            const k = Math.round((size / VERTEX_NATIVE_PX) * 100) / 100;
            setCss(`
                .map-marker__flight-path-vertex {
                    width: ${size}px !important;
                    height: ${size}px !important;
                    margin-left: -${margin}px !important;
                    margin-top: -${margin}px !important;
                    background-color: ${color} !important;
                }
                ${VERTEX_SVG_SEL} {
                    transform-box: fill-box !important;
                    transform-origin: center !important;
                    transform: scale(${k}) !important;
                }
                ${VERTEX_SVG_BASE}[stroke^="var(--map-vertex"] { stroke: ${color} !important; }
                ${VERTEX_SVG_BASE}[fill^="var(--map-vertex"] { fill: ${color} !important; }
            `);
            verts.forEach(d => d.style.removeProperty('display'));
        } else {
            // HIDE PATH — bulletproof. Class-selector CSS was losing the
            // specificity/source-order battle against Percepto's own rules
            // (computed `display: flex` was sticking despite our class CSS
            // having !important). Switch to per-element inline `display: none`
            // with !important priority. Inline style beats any class selector,
            // period. Keeps red/disconnect/error variants visible via the
            // attribute-substring check on className.
            // SVG dots (v34.174) hide by stylesheet — no per-element writes needed.
            setCss(`${VERTEX_SVG_SEL}${VERTEX_SVG_KEEP} { display: none !important; }`);
            verts.forEach(d => {
                const cls = (typeof d.className === 'string') ? d.className
                    : (d.className && d.className.baseVal) || '';
                if (/disconnect|error|invalid|warning/i.test(cls)) {
                    // Always-visible variant — make sure no forced hide lingers.
                    d.style.removeProperty('display');
                } else {
                    d.style.setProperty('display', 'none', 'important');
                }
            });
        }
    }

    // Cheap fingerprint of inputs that affect what runUpdate draws.
    // Sub-millisecond on typical sites (a few querySelectorAll calls +
    // small JSON.stringify). Heartbeat uses this to skip the ~50–150ms
    // wipe+rebuild cycle when nothing has changed. Mutation-triggered
    // (debounced) updates bypass the check — if the observer fired,
    // something probably changed even if our hash doesn't capture it.
    function computeUpdateHash() {
        if (!isActive) return null;
        try {
            const ffzN  = document.querySelectorAll(SOLID_GREEN_SELECTOR).length;
            const asN   = document.querySelectorAll(WHITE_ASSET_SELECTOR).length;
            const fpN   = document.querySelectorAll(BLUE_FLIGHT_PATH_SELECTOR).length;
            const editN = document.querySelectorAll(EDIT_MODE_SELECTOR).length;
            const sid   = getCurrentSiteID() || '';
            const distroN = (kmlFeatures[kmlKey(sid, 'distro')] || []).length;
            const transN  = (kmlFeatures[kmlKey(sid, 'trans')]  || []).length;
            const routeN  = (kmlFeatures[kmlKey(sid, 'route')]  || []).length;
            const valN    = validatorState.results.length;
            const dismN   = validatorState.results.filter(r => r.dismissed).length;
            const map = getLeafletMap();
            const zoom = map && typeof map.getZoom === 'function' ? map.getZoom() : 0;
            // Count OUR rendered overlays. If Percepto's React wiped them
            // between heartbeats but native element counts didn't change,
            // the hash would otherwise match and we'd skip the rebuild,
            // leaving KML/buffers/shielding invisible until something else
            // moved. Including our own count forces a rebuild on every wipe.
            // (Cheap: one querySelectorAll on an indexed attribute.)
            const ourN = document.querySelectorAll(`[${CUSTOM_BUFFER_ATTR}="true"]`).length;
            // toggleState is small (~50 keys × ~30 chars) so JSON.stringify
            // costs ~0.5ms — still vastly cheaper than rebuilding overlays.
            const tHash = JSON.stringify(toggleState);
            // assetRulesRev bumps on any asset-style rule/preset/draft change
            // so live edits in the 🎨 editor repaint past the heartbeat skip.
            return `${ffzN}|${asN}|${fpN}|${editN}|${distroN}|${transN}|${routeN}|${valN}|${dismN}|${ourN}|${zoom}|r${assetRulesRev}|${tHash}`;
        } catch (e) {
            return null; // any error → force run (safe default)
        }
    }

    // ============================================================
    // KML / SHIELDING — fetch, parse, render
    // ============================================================

    function getCurrentSiteID() {
        const m = (location.hash || '').match(SITE_ID_RE);
        return m ? m[1] : null;
    }

    // ============================================================
    // ASSET STATE — fetch /map_objects, classify, geometry-match
    // ============================================================

    // Title-case an unknown modifier so it reads cleanly in logs.
    function prettyState(s) {
        s = String(s || '').trim();
        if (!s) return '';
        return s.charAt(0).toUpperCase() + s.slice(1);
    }

    // Ray-casting point-in-polygon on lat/lng. Ported from the Asset
    // Inspector's hit-test — same algorithm so matches agree across scripts.
    function pointInPolygon(lat, lng, poly) {
        if (!poly || poly.length < 3) return false;
        let inside = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i].lng, yi = poly[i].lat;
            const xj = poly[j].lng, yj = poly[j].lat;
            const intersect = ((yi > lat) !== (yj > lat))
                && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    // v34.116: shared taxonomy split — only TRAILING " - " segments that
    // are known STATE words count as the health state; everything before
    // them is the equipment/type. Handles BOTH taxonomies:
    //   Client B:       "battery - empty"           → equip "battery",         state Empty
    //   Client A: "v - pumping rod - empty"   → equip "v - pumping rod", state Empty
    // Before this, Client A's "v - pumping rod" classified as unknown
    // state "Pumping rod" → gray fallback instead of Normal-pink.
    const ASSET_STATE_WORDS = ['unreachable', 'unshielded', 'empty', 'inactive', 'hy'];
    function splitSubtypeTaxonomy(sub) {
        const parts = String(sub || '').trim().split(' - ').map(s => s.trim()).filter(Boolean);
        const mods = [];
        while (parts.length > 1 && ASSET_STATE_WORDS.indexOf(parts[parts.length - 1].toLowerCase()) !== -1) {
            mods.push(parts.pop().toLowerCase());
        }
        return { equipParts: parts, mods };
    }

    // Derive a single state for a type-3 asset. Precedence is safety-first so
    // a glance surfaces the worst problem: Unreachable > Unshielded > Empty >
    // Inactive > HY > Normal. State = trailing known STATE word(s) in
    // custom.poi_type_str; is_unshielded is also an independent boolean
    // flag, honored even when the subtype omits it.
    function classifyAssetState(e) {
        const sub = (e && e.custom && e.custom.poi_type_str) ? String(e.custom.poi_type_str) : '';
        const { mods } = splitSubtypeTaxonomy(sub);
        const has = (k) => mods.indexOf(k) !== -1;
        if (has('unreachable')) return 'Unreachable';
        if ((e && e.is_unshielded) || has('unshielded')) return 'Unshielded';
        if (has('empty')) return 'Empty';
        if (has('inactive')) return 'Inactive';
        if (has('hy')) return 'HY';
        return 'Normal';
    }

    // Equipment type = the subtype minus any trailing state word(s):
    // "battery - empty" → "battery", "v - pumping rod - empty" →
    // "v - pumping rod". Hyphens inside names are preserved (split on
    // " - " only). Assets with no subtype bucket as "Other".
    // Returns { name, slug }.
    function classifyAssetEquipment(e) {
        const sub = (e && e.custom && e.custom.poi_type_str) ? String(e.custom.poi_type_str) : '';
        const { equipParts } = splitSubtypeTaxonomy(sub);
        const name = equipParts.length ? equipParts.map(prettyState).join(' - ') : 'Other';
        return { name, slug: stateSlug(name) };
    }

    // ============================================================
    // 🎨 ASSET STYLE RULES & PRESETS (v34.137, feature #252)
    // ============================================================
    // Replaces the fixed per-state controls with an ordered RULE list:
    // each rule matches assets by derived state, equipment type (contains),
    // and/or asset name (contains) — first match wins, all filled criteria
    // must hit, a rule with no criteria is a catch-all. Each rule carries a
    // full style (line color/width/dash/opacity + fill color/opacity) and a
    // "show on map" flag (unchecked = hide matching assets + halos).
    // Rules live in named PRESETS (per client). A preset can auto-apply by
    // site-name match ("Client B", "Client A"); an explicit pick in the
    // editor is remembered per site (env-namespaced — QA ≠ prod). Edits are
    // a live-preview DRAFT until 💾 Save. Stored in GM (per-user; presets
    // shareable via 📤/📥 JSON). Editor lives ONLY in the render frame.
    const ASSET_PRESETS_GM_KEY = 'aim-asset-style-presets-v1';
    const ASSET_BUILTIN_PRESET_ID = 'builtin-upstream';
    const ASP_PANEL_ID = 'aim-asset-styles-panel';
    let _assetStylesStore = null;   // lazy: { presets:[], perSite:{}, lastPresetId }
    let _assetBuiltinCache = null;  // read-only — always duplicated before editing
    let assetRulesRev = 0;          // bumps on any rule/preset change → repaint
    let assetDraft = null;          // { presetId, preset } while editing (unsaved)
    let _assetRuleIndex = { rev: -1, presetId: null, map: null, fallback: null };
    let siteNameCache = { sid: null, name: '', loading: false };
    let _aspRepaintTimer = null;
    let _aspCountsTimer = null;
    let aspAutoField = '';          // 🪄 field picker — survives panel re-renders

    function assetDeepCopy(o) { return JSON.parse(JSON.stringify(o)); }

    // Normalize a stored/edited style into the shape the render loop uses.
    function normAssetStyle(s) {
        s = s || {};
        const num = (v, fb) => { const n = Number(v); return isNaN(n) ? fb : n; };
        return {
            color: s.color || ASSET_STATE_FALLBACK.color,
            width: num(s.width, 10),
            dashed: !!s.dashed,
            lineOpacity: num(s.lineOpacity, 1),
            fill: !!s.fill,
            fillColor: s.fillColor || s.color || ASSET_STATE_FALLBACK.fillColor,
            fillOpacity: num(s.fillOpacity, 0.25),
        };
    }

    // The shipped look (upstream taxonomy) as a read-only preset — one rule
    // per state in the safety-precedence display order.
    function assetBuiltinPreset() {
        if (_assetBuiltinCache) return _assetBuiltinCache;
        _assetBuiltinCache = {
            id: ASSET_BUILTIN_PRESET_ID,
            name: 'Default (Upstream)',
            builtin: true,
            siteMatch: [],
            fallback: { show: true, style: { color: ASSET_STATE_FALLBACK.color, width: ASSET_STATE_FALLBACK.width,
                dashed: ASSET_STATE_FALLBACK.dashed, lineOpacity: 1, fill: ASSET_STATE_FALLBACK.fill,
                fillColor: ASSET_STATE_FALLBACK.fillColor, fillOpacity: ASSET_STATE_FALLBACK.opacity } },
            rules: ASSET_STATE_ORDER.map(state => {
                const d = ASSET_STATE_DEFAULTS[state];
                return {
                    id: `state-${stateSlug(state)}`, label: state, enabled: true, show: true,
                    match: { state, equip: '', name: '' },
                    style: { color: d.color, width: d.width, dashed: d.dashed, lineOpacity: 1,
                             fill: d.fill, fillColor: d.fillColor, fillOpacity: d.opacity },
                };
            }),
        };
        return _assetBuiltinCache;
    }

    function assetStylesLoadStore() {
        if (_assetStylesStore) return _assetStylesStore;
        let s = null;
        try {
            const raw = gmGet(ASSET_PRESETS_GM_KEY, '');
            if (raw) s = JSON.parse(raw);
        } catch (e) { console.warn(`${TAG} asset-styles: unreadable preset store — starting fresh:`, e); }
        if (!s || typeof s !== 'object') s = {};
        if (!Array.isArray(s.presets)) s.presets = [];
        if (!s.perSite || typeof s.perSite !== 'object') s.perSite = {};
        _assetStylesStore = s;
        return s;
    }
    function assetStylesPersist() {
        try { gmSet(ASSET_PRESETS_GM_KEY, JSON.stringify(assetStylesLoadStore())); }
        catch (e) { console.warn(`${TAG} asset-styles: persist failed:`, e); }
    }
    function assetAllPresets() { return [assetBuiltinPreset(), ...assetStylesLoadStore().presets]; }
    function assetPresetById(id) { return id ? (assetAllPresets().find(p => p && p.id === id) || null) : null; }

    // Site name (for preset auto-select) — GET /sites/<id>/ origin-relative,
    // cookie auth. Cached per site; a repaint fires when the name lands so a
    // site-matched preset applies without user interaction.
    function ensureSiteName(sid) {
        if (!sid || siteNameCache.sid === sid) return;
        if (siteNameCache.loading) return;
        siteNameCache = { sid, name: '', loading: true };
        fetch(`/sites/${encodeURIComponent(sid)}/`, { credentials: 'include' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => {
                if (getCurrentSiteID() !== sid) { siteNameCache = { sid: null, name: '', loading: false }; return; }
                siteNameCache = { sid, name: String((data && (data.name || data.title)) || ''), loading: false };
                console.log(`${TAG} asset-styles: site ${sid} name = "${siteNameCache.name}"`);
                aspBump();
                if (isActive) runUpdate();
                renderAssetStylesPanel(); // refresh header/preset hint if open
            })
            .catch(err => {
                siteNameCache = { sid, name: '', loading: false };
                console.warn(`${TAG} asset-styles: site name fetch failed for ${sid}:`, err);
            });
    }

    // Resolve the preset in effect: unsaved draft > explicit per-site pick >
    // site-name auto-match > last used > built-in.
    function assetActivePreset() {
        if (assetDraft) return assetDraft.preset;
        const store = assetStylesLoadStore();
        const sid = getCurrentSiteID();
        if (sid) {
            ensureSiteName(sid);
            const chosen = assetPresetById(store.perSite[envSiteKey(sid)]);
            if (chosen) return chosen;
            const sname = (siteNameCache.sid === sid ? siteNameCache.name : '').toLowerCase();
            if (sname) {
                const hit = assetAllPresets().find(p => (p.siteMatch || [])
                    .some(tok => tok && sname.indexOf(String(tok).toLowerCase()) !== -1));
                if (hit) return hit;
            }
        }
        return assetPresetById(store.lastPresetId) || assetBuiltinPreset();
    }

    // First-match-wins over the active preset's enabled rules. Every filled
    // criterion must hit; a rule with no criteria matches everything.
    function assetRuleFor(poly) {
        const rules = assetActivePreset().rules || [];
        for (let i = 0; i < rules.length; i++) {
            const r = rules[i];
            if (!r || r.enabled === false) continue;
            const m = r.match || {};
            if (m.state && String(poly.state || '').toLowerCase() !== String(m.state).toLowerCase()) continue;
            if (m.equip && String(poly.equipName || '').toLowerCase().indexOf(String(m.equip).toLowerCase()) === -1) continue;
            if (m.name && String(poly.name || '').toLowerCase().indexOf(String(m.name).toLowerCase()) === -1) continue;
            // v34.181 (#357): asset data field (custom.<field>) — exact,
            // case-insensitive; an empty value = "has any value".
            if (m.field) {
                const fv = String((poly.fields && poly.fields[m.field]) || '').toLowerCase();
                if (!fv) continue;
                if (m.value && fv !== String(m.value).trim().toLowerCase()) continue;
            }
            return r;
        }
        return null;
    }

    // Style/visibility for a tagged path. '__fallback' = no rule matched.
    // Unknown/stale tag → null (uniform asset.* styling — safe transient).
    function assetRuleInfoFromTag(tag) {
        if (!tag) return null;
        const p = assetActivePreset();
        if (_assetRuleIndex.rev !== assetRulesRev || _assetRuleIndex.presetId !== p.id || !_assetRuleIndex.map) {
            const map = {};
            (p.rules || []).forEach(r => {
                if (r && r.id) map[r.id] = { show: r.show !== false, style: normAssetStyle(r.style) };
            });
            const fb = p.fallback || {};
            _assetRuleIndex = {
                rev: assetRulesRev, presetId: p.id, map,
                fallback: { show: fb.show !== false, style: normAssetStyle(fb.style) },
            };
        }
        if (tag === '__fallback') return _assetRuleIndex.fallback;
        return _assetRuleIndex.map[tag] || null;
    }

    // ============================================================
    // 🎯 ASSET DATA FIELDS + FOCUS (v34.181, feature #357)
    // ============================================================
    // Some clients carry a grouping value in the asset's `custom` data (a
    // line / circuit / route number per structure). Three things use it:
    //   1. a rule can match on  field = value  (see assetRuleFor);
    //   2. 🪄 builds one coloured rule per value of a field in one click;
    //   3. FOCUS — a preset names a focus field; when a mission is open in
    //      Mission Bank and its NAME contains one of that field's values
    //      (whole token: "<prefix>-408168-P3" → 408168), those assets keep
    //      their rule style and get filled, every other asset is dimmed or
    //      hidden. A manual pick in the editor does the same on Site Setup.
    // Nothing here is client-specific: fields and values are discovered
    // from the site's own /map_objects data.
    const ASSET_FIELD_SKIP = { poi_type_str: 1, poi_id: 1 };   // Type rule covers the first; the second is unique per asset
    const ASSET_FIELD_MAX_DISTINCT = 400;                       // more than this = not a grouping field
    const ASSET_FOCUS_DEFAULTS = { field: '', others: 'dim', dim: 0.25, fill: true, fillOpacity: 0.45 };
    let assetFocus = { value: '', source: '', missionName: '' };    // what is in focus right now
    let assetFocusManual = '__auto';     // '__auto' = from the open mission · '' = none · else a value (session only)
    let _assetMissionNames = { sid: null, map: {}, at: 0, loading: false };
    let _assetFieldValCache = { polys: null, field: '', map: null };
    let _assetFocusStyleCache = { key: '', map: new Map() };

    // Scalar, non-empty custom.* values of an entity as trimmed strings.
    function assetFieldsOf(e) {
        const out = {};
        const c = e && e.custom;
        if (!c || typeof c !== 'object') return out;
        Object.keys(c).forEach(k => {
            if (ASSET_FIELD_SKIP[k]) return;
            const v = c[k];
            if (v == null || typeof v === 'object') return;
            const str = String(v).trim();
            if (str) out[k] = str;
        });
        return out;
    }
    // Map(lower-cased value → { value, count }) for one field on this site.
    function assetFieldValues(field) {
        const polys = assetStateData.polys || [];
        if (_assetFieldValCache.polys === polys && _assetFieldValCache.field === field && _assetFieldValCache.map) return _assetFieldValCache.map;
        const m = new Map();
        if (field) {
            polys.forEach(p => {
                const v = p.fields && p.fields[field];
                if (!v) return;
                const k = v.toLowerCase();
                const hit = m.get(k);
                if (hit) hit.count++; else m.set(k, { value: v, count: 1 });
            });
        }
        _assetFieldValCache = { polys, field, map: m };
        return m;
    }
    // Fields worth grouping by: [{ key, distinct, assets }], fewest groups first.
    function assetFieldList() {
        const acc = {};
        (assetStateData.polys || []).forEach(p => {
            const f = p.fields || {};
            Object.keys(f).forEach(k => {
                const a = acc[k] || (acc[k] = { set: new Set(), assets: 0 });
                a.set.add(f[k].toLowerCase()); a.assets++;
            });
        });
        return Object.keys(acc)
            .map(k => ({ key: k, distinct: acc[k].set.size, assets: acc[k].assets }))
            .filter(f => f.distinct <= ASSET_FIELD_MAX_DISTINCT)
            .sort((a, b) => a.key.localeCompare(b.key));
    }
    function assetFocusCfg(preset) {
        const f = (preset && preset.focus) || {};
        const num = (v, fb) => { const n = Number(v); return isNaN(n) ? fb : n; };
        return {
            field: String(f.field || ''),
            others: f.others === 'hide' ? 'hide' : 'dim',
            dim: Math.min(1, Math.max(0.05, num(f.dim, ASSET_FOCUS_DEFAULTS.dim))),
            fill: f.fill !== false,
            fillOpacity: Math.min(1, Math.max(0.05, num(f.fillOpacity, ASSET_FOCUS_DEFAULTS.fillOpacity))),
        };
    }
    // The focus in effect for this paint, or null. { field, value(lower), others, dim, fill, fillOpacity }
    function assetFocusActive() {
        if (!assetFocus.value) return null;
        const cfg = assetFocusCfg(assetActivePreset());
        if (!cfg.field) return null;
        cfg.value = assetFocus.value.toLowerCase();
        return cfg;
    }
    function assetInFocus(poly, focus) {
        return String((poly.fields && poly.fields[focus.field]) || '').toLowerCase() === focus.value;
    }
    // Rule style adjusted for focus: focused = filled, others = dimmed, no fill.
    function assetFocusStyle(ruleTag, style, focused, focus) {
        const key = `${assetRulesRev}|${focus.value}|${focus.dim}|${focus.fill}|${focus.fillOpacity}`;
        if (_assetFocusStyleCache.key !== key) _assetFocusStyleCache = { key, map: new Map() };
        const ck = `${ruleTag}|${focused ? 1 : 0}`;
        let out = _assetFocusStyleCache.map.get(ck);
        if (out) return out;
        out = Object.assign({}, style);
        if (focused) {
            if (focus.fill) { out.fill = true; out.fillOpacity = Math.max(Number(style.fillOpacity) || 0, focus.fillOpacity); }
        } else {
            out.fill = false;
            out.lineOpacity = Math.min(Number(style.lineOpacity) || 1, focus.dim);
        }
        _assetFocusStyleCache.map.set(ck, out);
        return out;
    }

    // --- open mission name (Mission Bank) ---
    function assetMissionIdFromHash() {
        const m = (location.hash || '').match(/mission-bank\/(\d+)/);
        return m ? m[1] : null;
    }
    function fetchAssetMissionNames(sid) {
        _assetMissionNames.loading = true;
        _assetMissionNames.at = Date.now();
        fetch(`/available_app/?site_id=${encodeURIComponent(sid)}&type=1&only=id,name`, { credentials: 'include' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => {
                if (_assetMissionNames.sid !== sid) return;
                const list = Array.isArray(data) ? data : ((data && (data.results || data.data)) || []);
                const map = {};
                list.forEach(a => { if (a && a.id != null) map[String(a.id)] = String(a.name || ''); });
                _assetMissionNames = { sid, map, at: Date.now(), loading: false };
                assetFocusTick(true);
            })
            .catch(err => {
                if (_assetMissionNames.sid === sid) _assetMissionNames.loading = false;
                console.warn(`${TAG} asset-focus: mission list fetch failed for site ${sid}:`, err);
            });
    }
    // Names to test, best first: the saved name of the mission in the URL,
    // then the text boxes of the Mission Bank side panel (covers a mission
    // not saved yet / renamed since the list was read).
    function assetMissionNameCandidates() {
        const out = [];
        if ((location.hash || '').indexOf('mission-bank') === -1) return out;
        const sid = getCurrentSiteID();
        const mid = assetMissionIdFromHash();
        if (sid && mid) {
            if (_assetMissionNames.sid !== sid) _assetMissionNames = { sid, map: {}, at: 0, loading: false };
            const nm = _assetMissionNames.map[mid];
            if (nm) out.push(nm);
            // Unknown id = list not read yet, or a save minted a new id → re-read (at most every 8 s).
            else if (!_assetMissionNames.loading && Date.now() - _assetMissionNames.at > 8000) fetchAssetMissionNames(sid);
        }
        try {
            const inputs = document.querySelectorAll('.mission-bank input');
            for (let i = 0, seen = 0; i < inputs.length && seen < 12; i++) {
                const el = inputs[i];
                const t = (el.getAttribute('type') || 'text').toLowerCase();
                if (t !== 'text' && t !== 'search') continue;
                if (el.closest('[id^="aim-"]')) continue;      // our own panels
                seen++;
                const v = String(el.value || '').trim();
                if (v.length >= 2) out.push(v);
            }
        } catch (e) { console.warn(`${TAG} asset-focus: side-panel read failed:`, e); }
        return out;
    }
    // A value of the focus field that appears as a whole token in the name.
    // The longest hit wins so a short code never beats the real number.
    function assetFocusValueFromName(name, values) {
        let best = '';
        String(name || '').split(/[^A-Za-z0-9]+/).forEach(tok => {
            if (!tok) return;
            const hit = values.get(tok.toLowerCase());
            if (hit && hit.value.length > best.length) best = hit.value;
        });
        return best;
    }
    // Re-resolve the focus; repaint only when it changed. Runs once a second
    // in the render frame (cheap: bails before any DOM read unless custom
    // styles are on AND the preset names a focus field).
    function assetFocusTick(force) {
        if (!rendersInThisFrame()) return;
        let next = { value: '', source: '', missionName: '' };
        try {
            if (toggleState['asset.show'] && toggleState['asset.by-state'] && assetStateData.polys.length) {
                const cfg = assetFocusCfg(assetActivePreset());
                if (cfg.field) {
                    const values = assetFieldValues(cfg.field);
                    if (assetFocusManual !== '__auto') {
                        const hit = assetFocusManual ? values.get(assetFocusManual.toLowerCase()) : null;
                        next = { value: hit ? hit.value : '', source: 'manual', missionName: '' };
                    } else {
                        const names = assetMissionNameCandidates();
                        next.missionName = names[0] || '';
                        for (let i = 0; i < names.length && !next.value; i++) {
                            const v = assetFocusValueFromName(names[i], values);
                            if (v) next = { value: v, source: 'mission', missionName: names[i] };
                        }
                    }
                }
            }
        } catch (e) { console.warn(`${TAG} asset-focus: resolve failed:`, e); }
        const changed = next.value !== assetFocus.value;
        const statusChanged = changed || next.source !== assetFocus.source || next.missionName !== assetFocus.missionName;
        assetFocus = next;
        if (changed) {
            console.log(`${TAG} asset-focus: ${next.value ? `"${next.value}" (${next.source}${next.missionName ? ` — ${next.missionName}` : ''})` : 'cleared'}`);
            aspBump();
            if (isActive) runUpdate();
        }
        if (statusChanged || force) aspFocusStatusRefresh();
    }
    function aspFocusStatusText() {
        const cfg = assetFocusCfg(assetActivePreset());
        if (!cfg.field) return 'Pick a field to switch focus on.';
        if (assetFocus.value) {
            const hit = assetFieldValues(cfg.field).get(assetFocus.value.toLowerCase());
            const n = hit ? hit.count : 0;
            return assetFocus.source === 'mission'
                ? `In focus: ${assetFocus.value} · ${n}⌂ — from mission "${assetFocus.missionName}"`
                : `In focus: ${assetFocus.value} · ${n}⌂ — picked by hand`;
        }
        if (assetFocusManual !== '__auto') return 'No focus (picked by hand).';
        if ((location.hash || '').indexOf('mission-bank') === -1) return 'No focus — open a mission in Mission Bank, or pick a value.';
        return assetFocus.missionName
            ? `No focus — nothing in "${assetFocus.missionName}" is a ${cfg.field} value on this site.`
            : 'No focus — no mission open.';
    }
    function aspFocusStatusRefresh() {
        const el = document.querySelector(`#${ASP_PANEL_ID} [data-asp-focus-status]`);
        if (el) el.textContent = aspFocusStatusText();
    }

    // Evenly spread, readable-on-imagery colours (golden-angle hue walk).
    function assetAutoColor(i) {
        const h = (i * 137.508 + 200) % 360, sat = 0.85, lig = (i % 2) ? 0.62 : 0.55;
        const a = sat * Math.min(lig, 1 - lig);
        const ch = (n) => {
            const k = (n + h / 30) % 12;
            const c = lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
            return Math.round(c * 255).toString(16).padStart(2, '0');
        };
        return `#${ch(0)}${ch(8)}${ch(4)}`;
    }
    // 🪄 One rule per value of a field, most assets first, added ABOVE the
    // existing rules (first match wins). Values that already have a rule are
    // left alone, so a re-run after new assets arrive only adds the new ones.
    // On the read-only built-in preset it first makes an editable copy.
    function aspAutoRulesFromField(field) {
        if (!field) { showKMLToast('Pick a data field first.', 3000); return; }
        const values = [...assetFieldValues(field).values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
        if (!values.length) { showKMLToast(`No asset on this site has a "${field}" value.`, 4000); return; }
        let p = assetActivePreset();
        const have = new Set((p.rules || []).filter(r => r && r.match && r.match.field === field && r.match.value)
            .map(r => String(r.match.value).trim().toLowerCase()));
        const todo = values.filter(v => !have.has(v.value.toLowerCase()));
        if (!todo.length) { showKMLToast(`Every "${field}" value already has a rule (${values.length}).`, 4000); return; }
        if (!confirm(`Add ${todo.length} colour rule${todo.length === 1 ? '' : 's'} — one per "${field}" value`
            + (have.size ? ` (${have.size} already have one)` : '') + '?'
            + (p.builtin ? '\n\nThe built-in preset is read-only, so this makes an editable copy for this site first.' : '')
            + '\n\nNothing is saved until you press 💾 Save.')) return;
        if (p.builtin) {
            const np = assetDeepCopy(p);
            np.id = `user-${Date.now().toString(36)}`;
            np.name = `${siteNameCache.name || 'Site'} — by ${field}`;
            np.builtin = false;
            np.siteMatch = [];
            assetStylesLoadStore().presets.push(np);
            assetDraft = null;
            aspApplyPresetChoice(np.id);   // pins this site + persists the (still unchanged) copy
            p = assetActivePreset();
        }
        const draft = aspEnsureDraft();
        if (!draft) { console.warn(`${TAG} asset-styles: auto rules — no editable preset`); showKMLToast('Could not make an editable preset.', 4000); return; }
        draft.preset.rules = draft.preset.rules || [];
        const stamp = Date.now().toString(36);
        const fresh = todo.map((v, i) => {
            const color = assetAutoColor(have.size + i);
            return {
                id: `f-${stamp}-${i}`, label: `${field} ${v.value}`, enabled: true, show: true,
                match: { state: '', equip: '', name: '', field, value: v.value },
                style: { color, width: 10, dashed: false, lineOpacity: 1, fill: false, fillColor: color, fillOpacity: 0.35 },
            };
        });
        draft.preset.rules = fresh.concat(draft.preset.rules);
        // First use: make this field the focus field so Mission Bank lights up.
        draft.preset.focus = Object.assign({}, ASSET_FOCUS_DEFAULTS, draft.preset.focus || {});
        if (!draft.preset.focus.field) draft.preset.focus.field = field;
        console.log(`${TAG} asset-styles: auto rules — ${fresh.length} added for "${field}"`);
        aspRepaint();
        renderAssetStylesPanel();
        assetFocusTick(true);
        showKMLToast(`${fresh.length} rule${fresh.length === 1 ? '' : 's'} added — 💾 Save to keep them.`, 4500);
    }

    // --- 🎨 editor panel ---
    function aspEsc(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function aspBump() { assetRulesRev++; }
    // Live preview: debounce the wipe+rebuild slightly so dragging a color
    // picker doesn't rebuild overlays on every 1-px hue change.
    function aspRepaint() {
        aspBump();
        clearTimeout(_aspRepaintTimer);
        _aspRepaintTimer = setTimeout(() => { if (isActive) runUpdate(); }, 120);
    }
    function aspEnsureDraft() {
        if (assetDraft) return assetDraft;
        const p = assetActivePreset();
        if (p.builtin) return null; // builtin inputs are disabled — belt & suspenders
        assetDraft = { presetId: p.id, preset: assetDeepCopy(p) };
        return assetDraft;
    }
    function aspDiscovered() {
        const states = [];
        ASSET_STATE_ORDER.forEach(s => states.push(s));
        const equips = new Set();
        (assetStateData.polys || []).forEach(p => {
            if (p.state && states.indexOf(p.state) === -1) states.push(p.state);
            if (p.equipName) equips.add(p.equipName);
        });
        return { states, equips: [...equips].sort() };
    }
    function aspMatchCounts() {
        const counts = { __fallback: 0 };
        (assetStateData.polys || []).forEach(poly => {
            const r = assetRuleFor(poly);
            const k = r ? r.id : '__fallback';
            counts[k] = (counts[k] || 0) + 1;
        });
        return counts;
    }
    function aspScheduleCounts() {
        clearTimeout(_aspCountsTimer);
        _aspCountsTimer = setTimeout(() => {
            const panel = document.getElementById(ASP_PANEL_ID);
            if (!panel) return;
            const counts = aspMatchCounts();
            panel.querySelectorAll('[data-asp-rule]').forEach(card => {
                const span = card.querySelector('[data-asp-count]');
                if (span) span.textContent = `${counts[card.getAttribute('data-asp-rule')] || 0}⌂`;
            });
        }, 250);
    }
    // Called by fetchAssetStates when fresh entity data lands.
    function assetStylesPanelDataRefresh() {
        const panel = document.getElementById(ASP_PANEL_ID);
        if (!panel) return;
        const dl = panel.querySelector('#asp-equip-list');
        if (dl) dl.innerHTML = aspDiscovered().equips.map(n => `<option value="${aspEsc(n)}">`).join('');
        // v34.181: data fields / focus values come from the entity data too —
        // rebuild the panel unless the user is typing in it right now.
        const ae = document.activeElement;
        if (!(ae && panel.contains(ae) && /^(INPUT|SELECT)$/.test(ae.tagName))) renderAssetStylesPanel();
        aspScheduleCounts();
    }
    function aspMarkUnsaved() {
        const b = document.querySelector(`#${ASP_PANEL_ID} [data-asp-act="save"]`);
        if (b) { b.textContent = '💾 Save*'; b.style.borderColor = '#ffd24d'; b.style.color = '#ffd24d'; }
    }

    function openAssetStylesPanel() {
        const existing = document.getElementById(ASP_PANEL_ID);
        if (existing) { existing.remove(); return; }
        // Editing implies previewing: flip custom styles on (echo to the CP
        // so its checkbox + persisted value stay in sync) and make sure the
        // entity data is loaded so counts/dropdowns populate.
        if (toggleState['asset.by-state'] !== true) {
            toggleState['asset.by-state'] = true;
            try {
                if (controlChannel) controlChannel.postMessage({
                    type: 'SET_TOGGLE', scriptId: SCRIPT_ID, toggleId: 'asset.by-state', value: true, enabled: true,
                });
            } catch (e) {}
        }
        const sid = getCurrentSiteID();
        if (sid) { fetchAssetStates(sid); ensureSiteName(sid); }
        buildAssetStylesPanel();
        if (isActive) runUpdate();
    }

    function buildAssetStylesPanel() {
        const wrap = document.createElement('div');
        wrap.id = ASP_PANEL_ID;
        wrap.style.cssText = 'position:fixed;top:64px;left:64px;width:600px;max-width:94vw;max-height:82vh;z-index:2147483000;'
            + 'background:rgba(16,22,32,0.97);border:1px solid rgba(122,223,230,0.45);border-radius:10px;'
            + 'color:#dfe9f0;font-size:12px;line-height:1.4;font-family:-apple-system,Segoe UI,Roboto,sans-serif;'
            + 'box-shadow:0 8px 30px rgba(0,0,0,0.55);display:flex;flex-direction:column;';
        wrap.innerHTML = '<style>'
            + `#${ASP_PANEL_ID} input,#${ASP_PANEL_ID} select{background:#0d1420;border:1px solid rgba(122,223,230,0.35);color:#dfe9f0;border-radius:4px;font-size:11px;font-family:inherit;padding:2px 4px;}`
            + `#${ASP_PANEL_ID} input[type=color]{padding:1px;width:28px;height:20px;cursor:pointer;}`
            + `#${ASP_PANEL_ID} input[type=checkbox]{accent-color:#7adfe6;margin:0 2px 0 0;vertical-align:middle;}`
            + `#${ASP_PANEL_ID} input[type=range]{width:60px;padding:0;vertical-align:middle;}`
            + `#${ASP_PANEL_ID} input:disabled,#${ASP_PANEL_ID} select:disabled{opacity:0.45;cursor:not-allowed;}`
            + `#${ASP_PANEL_ID} button{background:none;border:1px solid rgba(122,223,230,0.4);color:#7adfe6;border-radius:5px;padding:2px 8px;cursor:pointer;font-size:11px;font-family:inherit;}`
            + `#${ASP_PANEL_ID} button:hover{background:rgba(122,223,230,0.12);}`
            + `#${ASP_PANEL_ID} button:disabled{opacity:0.4;cursor:not-allowed;}`
            + `#${ASP_PANEL_ID} .asp-rule{border:1px solid rgba(122,223,230,0.22);border-radius:8px;padding:6px 8px;margin-bottom:6px;background:rgba(255,255,255,0.03);}`
            + `#${ASP_PANEL_ID} .asp-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;}`
            + `#${ASP_PANEL_ID} .asp-row:last-child{margin-bottom:0;}`
            + `#${ASP_PANEL_ID} .asp-muted{opacity:0.65;}`
            + `#${ASP_PANEL_ID} label{white-space:nowrap;cursor:pointer;}`
            + '</style>'
            + '<div data-asp-drag style="padding:8px 12px;display:flex;align-items:center;gap:8px;'
            + 'border-bottom:1px solid rgba(122,223,230,0.25);cursor:move;user-select:none;">'
            + '<span style="color:#7adfe6;font-weight:700;">🎨 Asset Styles</span>'
            + '<span class="asp-muted" data-asp-sitename></span>'
            + '<span style="flex:1"></span>'
            + '<button data-asp-act="close" style="border:none;color:#dfe9f0;font-size:15px;">✕</button></div>'
            + '<div data-asp-body style="padding:8px 12px;overflow-y:auto;"></div>';
        wrap.addEventListener('input', onAspInput);
        wrap.addEventListener('change', onAspInput);
        wrap.addEventListener('click', onAspClick);
        // Drag by the header (pointer events so it also works with touch).
        let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
        const dragBar = wrap.querySelector('[data-asp-drag]');
        dragBar.addEventListener('pointerdown', (e) => {
            if (e.target.closest('button')) return;
            dragging = true; sx = e.clientX; sy = e.clientY;
            const r = wrap.getBoundingClientRect(); ox = r.left; oy = r.top;
            try { dragBar.setPointerCapture(e.pointerId); } catch (err) {}
            e.preventDefault();
        });
        dragBar.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            wrap.style.left = `${Math.max(0, ox + e.clientX - sx)}px`;
            wrap.style.top = `${Math.max(0, oy + e.clientY - sy)}px`;
        });
        dragBar.addEventListener('pointerup', () => { dragging = false; });
        document.body.appendChild(wrap);
        renderAssetStylesPanel();
        console.log(`${TAG} asset-styles: editor opened`);
    }

    function aspStyleRowHtml(style, dis) {
        const s = normAssetStyle(style);
        return `<div class="asp-row">`
            + `<span class="asp-muted">Line</span>`
            + `<input type="color" data-asp-field="style.color" value="${aspEsc(s.color)}" title="Line color" ${dis}>`
            + `<input type="number" data-asp-field="style.width" value="${s.width}" min="1" max="30" step="1" style="width:44px;" title="Line width (px)" ${dis}>`
            + `<label title="Dashed outline"><input type="checkbox" data-asp-field="style.dashed" ${s.dashed ? 'checked' : ''} ${dis}>dash</label>`
            + `<input type="range" data-asp-field="style.lineOpacity" value="${s.lineOpacity}" min="0.05" max="1" step="0.05" title="Line opacity" ${dis}>`
            + `<span class="asp-muted" style="margin-left:6px;">Fill</span>`
            + `<label title="Show fill"><input type="checkbox" data-asp-field="style.fill" ${s.fill ? 'checked' : ''} ${dis}>on</label>`
            + `<input type="color" data-asp-field="style.fillColor" value="${aspEsc(s.fillColor)}" title="Fill color" ${dis}>`
            + `<input type="range" data-asp-field="style.fillOpacity" value="${s.fillOpacity}" min="0" max="1" step="0.05" title="Fill opacity" ${dis}>`
            + `</div>`;
    }

    function renderAssetStylesPanel() {
        const panel = document.getElementById(ASP_PANEL_ID);
        if (!panel) return;
        const body = panel.querySelector('[data-asp-body]');
        if (!body) return;
        const p = assetActivePreset();
        const isBuiltin = !!p.builtin;
        const dis = isBuiltin ? 'disabled' : '';
        const disc = aspDiscovered();
        const counts = aspMatchCounts();
        const sname = panel.querySelector('[data-asp-sitename]');
        if (sname) sname.textContent = siteNameCache.name ? `· ${siteNameCache.name}` : '';

        // 🧭 Auto row (v34.138): no per-site pin → the preset auto-resolves
        // (site-name match > last used > builtin) and the Auto row shows what
        // it resolved to. Picking a preset pins this site; picking Auto unpins.
        const store = assetStylesLoadStore();
        const sid = getCurrentSiteID();
        const pinnedId = sid ? store.perSite[envSiteKey(sid)] : null;
        const autoSelected = !pinnedId && !assetDraft;
        const presetOpts = [`<option value="__auto" ${autoSelected ? 'selected' : ''}>🧭 Auto — by site name (now: ${aspEsc(p.name)})</option>`]
            .concat(assetAllPresets().map(pr =>
                `<option value="${aspEsc(pr.id)}" ${!autoSelected && pr.id === p.id ? 'selected' : ''}>${pr.builtin ? '★ ' : ''}${aspEsc(pr.name)}</option>`))
            .join('');
        const stateOpts = (sel) => [`<option value="">(any)</option>`]
            .concat(disc.states.map(st => `<option value="${aspEsc(st)}" ${String(sel || '').toLowerCase() === st.toLowerCase() ? 'selected' : ''}>${aspEsc(st)}</option>`))
            .join('');

        const fieldList = assetFieldList();
        const focusCfg = assetFocusCfg(p);
        const focusVals = focusCfg.field ? [...assetFieldValues(focusCfg.field).values()].sort((a, b) => a.value.localeCompare(b.value, undefined, { numeric: true })) : [];
        const fieldOpts = (sel, first) => [`<option value="">${first}</option>`]
            .concat(fieldList.map(f => `<option value="${aspEsc(f.key)}" ${f.key === sel ? 'selected' : ''}>${aspEsc(f.key)} (${f.distinct})</option>`))
            .concat(sel && !fieldList.some(f => f.key === sel) ? [`<option value="${aspEsc(sel)}" selected>${aspEsc(sel)} (not on this site)</option>`] : [])
            .join('');
        const focusHtml = `<div class="asp-rule" style="border-color:rgba(255,210,77,0.45);">`
            + `<div class="asp-row"><strong style="color:#ffd24d;">🎯 Focus</strong>`
            + `<span class="asp-muted" title="The asset data field that groups assets. A mission whose name contains one of its values puts that group in focus.">by field</span>`
            + `<select data-asp-field="focus.field" ${dis}>${fieldOpts(focusCfg.field, '(off)')}</select>`
            + `<span class="asp-muted">others</span>`
            + `<select data-asp-field="focus.others" ${dis}><option value="dim" ${focusCfg.others === 'dim' ? 'selected' : ''}>dim</option><option value="hide" ${focusCfg.others === 'hide' ? 'selected' : ''}>hide</option></select>`
            + `<input type="range" data-asp-field="focus.dim" value="${focusCfg.dim}" min="0.05" max="1" step="0.05" title="Line opacity of the other assets" ${dis}>`
            + `<label title="Fill the assets in focus"><input type="checkbox" data-asp-field="focus.fill" ${focusCfg.fill ? 'checked' : ''} ${dis}>fill</label>`
            + `<input type="range" data-asp-field="focus.fillOpacity" value="${focusCfg.fillOpacity}" min="0.05" max="1" step="0.05" title="Fill opacity of the assets in focus" ${dis}>`
            + `</div>`
            + `<div class="asp-row"><span class="asp-muted">Now</span>`
            + `<select data-asp-focus-pick style="max-width:230px;" ${focusCfg.field ? '' : 'disabled'}>`
            + `<option value="__auto" ${assetFocusManual === '__auto' ? 'selected' : ''}>Auto — from the open mission's name</option>`
            + `<option value="" ${assetFocusManual === '' ? 'selected' : ''}>None — show all</option>`
            + focusVals.map(v => `<option value="${aspEsc(v.value)}" ${assetFocusManual !== '__auto' && assetFocusManual.toLowerCase() === v.value.toLowerCase() ? 'selected' : ''}>${aspEsc(v.value)} (${v.count}⌂)</option>`).join('')
            + `</select>`
            + `<span class="asp-muted" data-asp-focus-status style="flex:1;min-width:140px;white-space:normal;">${aspEsc(aspFocusStatusText())}</span>`
            + `</div></div>`;
        const autoHtml = fieldList.length ? `<div class="asp-row" style="margin-bottom:8px;">`
            + `<button data-asp-act="auto-rules" title="Add one coloured rule per value of the chosen field (values that already have a rule are skipped)">🪄 Rules from field</button>`
            + `<select data-asp-auto-field style="flex:1;min-width:120px;max-width:260px;">${fieldOpts(aspAutoField || focusCfg.field, '(pick a data field)')}</select>`
            + `<span class="asp-muted">one colour per value</span></div>` : '';

        const ruleHtml = (p.rules || []).map(r => {
            const m = r.match || {};
            return `<div class="asp-rule" data-asp-rule="${aspEsc(r.id)}">`
                + `<div class="asp-row">`
                + `<button data-asp-act="up" title="Move up (earlier rules win)" ${dis}>▲</button>`
                + `<button data-asp-act="down" title="Move down" ${dis}>▼</button>`
                + `<label title="Rule enabled"><input type="checkbox" data-asp-field="enabled" ${r.enabled !== false ? 'checked' : ''} ${dis}>on</label>`
                + `<input type="text" data-asp-field="label" value="${aspEsc(r.label || '')}" placeholder="Rule name" style="flex:1;min-width:70px;" ${dis}>`
                + `<span class="asp-muted" data-asp-count title="Assets this rule styles (first match wins)">${counts[r.id] || 0}⌂</span>`
                + `<label title="Show matching assets on the map (uncheck = hide them)"><input type="checkbox" data-asp-field="show" ${r.show !== false ? 'checked' : ''} ${dis}>👁</label>`
                + `<button data-asp-act="del" title="Delete rule" ${dis}>✕</button>`
                + `</div>`
                + `<div class="asp-row">`
                + `<span class="asp-muted">State</span><select data-asp-field="match.state" ${dis}>${stateOpts(m.state)}</select>`
                + `<span class="asp-muted">Type has</span><input type="text" data-asp-field="match.equip" value="${aspEsc(m.equip || '')}" list="asp-equip-list" style="width:100px;" ${dis}>`
                + `<span class="asp-muted">Name has</span><input type="text" data-asp-field="match.name" value="${aspEsc(m.name || '')}" style="width:100px;" ${dis}>`
                + `</div>`
                + ((m.field || fieldList.length) ? `<div class="asp-row">`
                + `<span class="asp-muted" title="Match on a value in the asset's own data (custom.<field>)">Data field</span>`
                + `<input type="text" data-asp-field="match.field" value="${aspEsc(m.field || '')}" list="asp-field-list" placeholder="(none)" style="width:120px;" ${dis}>`
                + `<span class="asp-muted">=</span>`
                + `<input type="text" data-asp-field="match.value" value="${aspEsc(m.value || '')}" placeholder="any value" title="Exact value. Empty = any asset that has this field." style="width:100px;" ${dis}>`
                + `</div>` : '')
                + aspStyleRowHtml(r.style, dis)
                + `</div>`;
        }).join('');

        const fb = p.fallback || {};
        body.innerHTML = `<div class="asp-row" style="margin-bottom:8px;">`
            + `<span class="asp-muted">Preset</span>`
            + `<select data-asp-preset-select style="flex:1;min-width:120px;">${presetOpts}</select>`
            + `<button data-asp-act="preset-new" title="New preset (copy of current)">＋</button>`
            + `<button data-asp-act="preset-dup" title="Duplicate this preset">⧉</button>`
            + `<button data-asp-act="preset-del" title="Delete this preset" ${isBuiltin ? 'disabled' : ''}>🗑</button>`
            + `</div>`
            + `<div class="asp-row" style="margin-bottom:8px;">`
            + `<span class="asp-muted" title="Comma-separated. First preset whose word appears in the site name auto-applies.">Auto-apply if site name has</span>`
            + `<input type="text" data-asp-field="preset.siteMatch" value="${aspEsc((p.siteMatch || []).join(', '))}" placeholder="Acme, Globex…" style="flex:1;min-width:100px;" ${dis}>`
            + `</div>`
            + (isBuiltin ? `<div class="asp-muted" style="margin-bottom:8px;">★ Built-in preset (read-only) — ⧉ Duplicate it to customize, or ＋ for a fresh copy.</div>` : '')
            + `<datalist id="asp-equip-list">${disc.equips.map(n => `<option value="${aspEsc(n)}">`).join('')}</datalist>`
            + `<datalist id="asp-field-list">${fieldList.map(f => `<option value="${aspEsc(f.key)}">`).join('')}</datalist>`
            + focusHtml
            + autoHtml
            + ruleHtml
            + `<div class="asp-row" style="margin-bottom:8px;"><button data-asp-act="rule-add" ${dis}>＋ Add rule</button>`
            + `<span class="asp-muted">Rules check top-down — first match styles the asset.</span></div>`
            + `<div class="asp-rule" data-asp-rule="__fallback" style="border-style:dashed;">`
            + `<div class="asp-row"><strong>Unmatched assets</strong>`
            + `<span class="asp-muted" data-asp-count>${counts.__fallback || 0}⌂</span>`
            + `<label title="Show unmatched assets on the map"><input type="checkbox" data-asp-field="show" ${fb.show !== false ? 'checked' : ''} ${dis}>👁</label></div>`
            + aspStyleRowHtml(fb.style, dis)
            + `</div>`
            + `<div class="asp-row" style="margin-top:8px;">`
            + `<button data-asp-act="save" ${isBuiltin ? 'disabled' : ''}>${assetDraft ? '💾 Save*' : '💾 Save'}</button>`
            + `<button data-asp-act="revert" title="Discard unsaved edits">↩ Revert</button>`
            + `<span style="flex:1"></span>`
            + `<button data-asp-act="export" title="Copy this preset as JSON">📤 Export</button>`
            + `<button data-asp-act="import" title="Paste a preset JSON">📥 Import</button>`
            + `</div>`
            + `<div class="asp-muted" style="margin-top:4px;">Changes preview live on the map; 💾 Save makes them permanent.</div>`;
        if (assetDraft) aspMarkUnsaved();
    }

    function onAspInput(e) {
        const el = e.target;
        if (el.hasAttribute && el.hasAttribute('data-asp-preset-select')) {
            if (e.type !== 'change') return;
            aspSwitchPreset(el.value);
            return;
        }
        if (el.hasAttribute && el.hasAttribute('data-asp-auto-field')) { aspAutoField = el.value; return; }
        if (el.hasAttribute && el.hasAttribute('data-asp-focus-pick')) {
            if (e.type !== 'change') return;
            assetFocusManual = el.value;      // session-only view choice, not part of the preset
            assetFocusTick(true);
            return;
        }
        const field = el.getAttribute && el.getAttribute('data-asp-field');
        if (!field) return;
        // Dedup: text/number/range fire both input+change — act on input only
        // (checkbox/select only fire change).
        if (e.type === 'change' && el.type !== 'checkbox' && el.tagName !== 'SELECT') return;
        const draft = aspEnsureDraft();
        if (!draft) return; // builtin (inputs disabled — shouldn't reach here)
        let value;
        if (el.type === 'checkbox') value = el.checked;
        else if (el.type === 'number' || el.type === 'range') value = Number(el.value);
        else value = el.value;
        if (field === 'preset.siteMatch') {
            draft.preset.siteMatch = String(value).split(',').map(s => s.trim()).filter(Boolean);
        } else if (field.indexOf('focus.') === 0) {
            draft.preset.focus = Object.assign({}, ASSET_FOCUS_DEFAULTS, draft.preset.focus || {});
            draft.preset.focus[field.slice(6)] = value;
            aspMarkUnsaved();
            aspRepaint();
            if (field === 'focus.field') {
                assetFocusManual = '__auto';   // a hand pick belongs to the old field
                assetFocusTick(true);
                renderAssetStylesPanel();      // value list follows the field
            }
            return;
        } else {
            const host = el.closest('[data-asp-rule]');
            if (!host) return;
            const rid = host.getAttribute('data-asp-rule');
            const target = rid === '__fallback'
                ? (draft.preset.fallback = draft.preset.fallback || { show: true, style: {} })
                : (draft.preset.rules || []).find(r => r && r.id === rid);
            if (!target) return;
            const dot = field.indexOf('.');
            if (dot !== -1) {
                const head = field.slice(0, dot), leaf = field.slice(dot + 1);
                target[head] = target[head] || {};
                target[head][leaf] = value;
            } else {
                target[field] = value;
            }
        }
        aspMarkUnsaved();
        aspRepaint();
        if (field.indexOf('match.') === 0 || field === 'enabled') aspScheduleCounts();
    }

    function onAspClick(e) {
        const btn = e.target.closest('[data-asp-act]');
        if (!btn || btn.disabled) return;
        const act = btn.getAttribute('data-asp-act');
        const panel = document.getElementById(ASP_PANEL_ID);
        if (act === 'close') { if (panel) panel.remove(); return; }
        if (act === 'save') { aspSave(); return; }
        if (act === 'revert') {
            if (assetDraft && !confirm('Discard unsaved style edits?')) return;
            assetDraft = null;
            aspBump(); if (isActive) runUpdate();
            renderAssetStylesPanel();
            return;
        }
        if (act === 'preset-new' || act === 'preset-dup') {
            const src = assetActivePreset();
            const defName = act === 'preset-dup' ? `${src.name} copy` : 'New preset';
            const name = prompt('Preset name:', defName);
            if (!name) return;
            const np = assetDeepCopy(src);
            np.id = `user-${Date.now().toString(36)}`;
            np.name = name.trim();
            np.builtin = false;
            assetStylesLoadStore().presets.push(np);
            assetDraft = null;
            aspApplyPresetChoice(np.id);
            return;
        }
        if (act === 'preset-del') {
            const p = assetActivePreset();
            if (p.builtin) return;
            if (!confirm(`Delete preset "${p.name}"? This cannot be undone.`)) return;
            const store = assetStylesLoadStore();
            store.presets = store.presets.filter(pr => pr.id !== p.id);
            Object.keys(store.perSite).forEach(k => { if (store.perSite[k] === p.id) delete store.perSite[k]; });
            if (store.lastPresetId === p.id) store.lastPresetId = null;
            assetDraft = null;
            aspApplyPresetChoice(ASSET_BUILTIN_PRESET_ID);
            return;
        }
        if (act === 'auto-rules') {
            const sel = panel && panel.querySelector('[data-asp-auto-field]');
            aspAutoRulesFromField(sel ? sel.value : '');
            return;
        }
        if (act === 'rule-add') {
            const draft = aspEnsureDraft();
            if (!draft) return;
            draft.preset.rules = draft.preset.rules || [];
            draft.preset.rules.push({
                id: `r-${Date.now().toString(36)}`, label: 'New rule', enabled: true, show: true,
                match: { state: '', equip: '', name: '', field: '', value: '' },
                style: { color: '#ffffff', width: 10, dashed: false, lineOpacity: 1, fill: false, fillColor: '#ffffff', fillOpacity: 0.25 },
            });
            aspRepaint();
            renderAssetStylesPanel();
            return;
        }
        if (act === 'export') {
            const json = JSON.stringify(assetDeepCopy(assetActivePreset()), null, 2);
            navigator.clipboard.writeText(json).then(
                () => showKMLToast('Preset JSON copied — paste to a coworker (they 📥 Import it).', 4000),
                () => showKMLToast('Copy failed.', 3000));
            return;
        }
        if (act === 'import') {
            const raw = prompt('Paste a preset JSON:');
            if (!raw) return;
            try {
                const np = JSON.parse(raw);
                if (!np || !Array.isArray(np.rules)) throw new Error('not a preset (no rules array)');
                np.id = `user-${Date.now().toString(36)}`;
                np.name = String(np.name || 'Imported preset');
                np.builtin = false;
                assetStylesLoadStore().presets.push(np);
                assetDraft = null;
                aspApplyPresetChoice(np.id);
                showKMLToast(`Imported "${np.name}".`, 3000);
            } catch (err) {
                console.warn(`${TAG} asset-styles: import failed:`, err);
                showKMLToast(`Import failed: ${err.message}`, 5000);
            }
            return;
        }
        // Per-rule ordering / delete
        const host = e.target.closest('[data-asp-rule]');
        if (!host) return;
        const rid = host.getAttribute('data-asp-rule');
        if (rid === '__fallback') return;
        const draft = aspEnsureDraft();
        if (!draft) return;
        const rules = draft.preset.rules || [];
        const idx = rules.findIndex(r => r && r.id === rid);
        if (idx === -1) return;
        if (act === 'del') {
            if (!confirm(`Delete rule "${rules[idx].label || rid}"?`)) return;
            rules.splice(idx, 1);
        } else if (act === 'up' && idx > 0) {
            const [r] = rules.splice(idx, 1); rules.splice(idx - 1, 0, r);
        } else if (act === 'down' && idx < rules.length - 1) {
            const [r] = rules.splice(idx, 1); rules.splice(idx + 1, 0, r);
        } else {
            return;
        }
        aspRepaint();
        renderAssetStylesPanel();
    }

    // Explicit preset pick: applies now AND is remembered for this site
    // (env-namespaced) + as the global last-used. Draft (if any) must be
    // resolved by the caller before switching.
    function aspApplyPresetChoice(id) {
        const store = assetStylesLoadStore();
        const sid = getCurrentSiteID();
        if (sid) store.perSite[envSiteKey(sid)] = id;
        store.lastPresetId = id;
        assetStylesPersist();
        aspBump(); if (isActive) runUpdate();
        renderAssetStylesPanel();
    }
    function aspSwitchPreset(id) {
        if (assetDraft && !confirm('Discard unsaved style edits?')) { renderAssetStylesPanel(); return; }
        assetDraft = null;
        if (id === '__auto') {
            // Unpin this site — back to automatic resolution (site-name
            // match > last used > builtin). lastPresetId left alone.
            const store = assetStylesLoadStore();
            const sid = getCurrentSiteID();
            if (sid) delete store.perSite[envSiteKey(sid)];
            assetStylesPersist();
            aspBump(); if (isActive) runUpdate();
            renderAssetStylesPanel();
            return;
        }
        aspApplyPresetChoice(id);
    }
    function aspSave() {
        if (!assetDraft) { showKMLToast('No unsaved changes.', 2500); return; }
        const store = assetStylesLoadStore();
        const idx = store.presets.findIndex(pr => pr && pr.id === assetDraft.presetId);
        const saved = assetDeepCopy(assetDraft.preset);
        if (idx === -1) store.presets.push(saved); else store.presets[idx] = saved;
        assetStylesPersist();
        assetDraft = null;
        aspBump(); if (isActive) runUpdate();
        renderAssetStylesPanel();
        showKMLToast(`Preset "${saved.name}" saved.`, 2500);
    }

    // v34.182: on the Mission Bank page the host stylesheet sets the stroke of
    // path.asset as !important (drawn grey whatever we put inline) — found on
    // a live site 2026-12-09: inline colour present, computed colour grey.
    // Re-state every asset colour property we set inline as !important so it
    // wins there too. Site Setup is unaffected (inline already won).
    const ASSET_IMPORTANT_PROPS = ['stroke', 'stroke-opacity', 'stroke-dasharray', 'fill', 'fill-opacity'];
    function assetForceImportant(el) {
        const st = el.style;
        for (let i = 0; i < ASSET_IMPORTANT_PROPS.length; i++) {
            const prop = ASSET_IMPORTANT_PROPS[i];
            const v = st.getPropertyValue(prop);
            if (v && st.getPropertyPriority(prop) !== 'important') st.setProperty(prop, v, 'important');
        }
    }

    // SVG dash pattern scaled to the line width so it reads at any thickness.
    function assetDash(width) {
        const w = Number(width) || 10;
        return `${Math.max(6, w * 1.4).toFixed(1)},${Math.max(4, w * 1.0).toFixed(1)}`;
    }

    // Fetch the current site's type-3 assets (cookie auth, no PAT). Self-
    // contained — does not depend on the Asset Inspector being installed.
    // Stores polygons + derived state in assetStateData, clears stale path
    // tags, and re-renders when done. Idempotent per site while in flight.
    function fetchAssetStates(siteID, force) {
        if (!siteID) return;
        if (!force && assetStateData.siteID === siteID
            && (assetStateData.loading || assetStateData.polys.length || assetStateData.failed)) return;
        assetStateData = { siteID, polys: [], loading: true, failed: false };
        // New data incoming — drop existing tags so paths re-match.
        try {
            document.querySelectorAll('[data-aim-asset-state],[data-aim-asset-equip]')
                .forEach(p => { p.removeAttribute('data-aim-asset-state'); p.removeAttribute('data-aim-asset-equip'); });
        } catch (e) {}
        fetch(MAP_OBJECTS_URL + encodeURIComponent(siteID), { credentials: 'include' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => {
                const list = Array.isArray(data) ? data : ((data && data.results) || []);
                const polys = [];
                list.forEach(e => {
                    if (!e || e.type !== 3) return;
                    const raw = Array.isArray(e.coords) ? e.coords
                              : (Array.isArray(e.points) ? e.points : []);
                    const pts = raw.filter(c => c && typeof c.lat === 'number' && typeof c.lng === 'number');
                    if (pts.length < 3) return;
                    let sLat = 0, sLng = 0;
                    pts.forEach(p => { sLat += p.lat; sLng += p.lng; });
                    const eq = classifyAssetEquipment(e);
                    polys.push({
                        id: e.id,
                        name: e.name || (e.id != null ? `#${e.id}` : '?'),
                        state: classifyAssetState(e),
                        equip: eq.slug,
                        equipName: eq.name,
                        fields: assetFieldsOf(e),
                        coords: pts,
                        cLat: sLat / pts.length,
                        cLng: sLng / pts.length,
                    });
                });
                // Ignore a stale response if the user navigated away mid-flight.
                if (getCurrentSiteID() !== siteID) {
                    assetStateData = { siteID: null, polys: [], loading: false, failed: false };
                    return;
                }
                assetStateData = { siteID, polys, loading: false, failed: false };
                assetFocusTick(true);
                console.log(`${TAG} asset-state: loaded ${polys.length} asset polygons for site ${siteID}`);
                // Fresh data → the 🎨 editor's match counts + state/type
                // suggestion lists may have changed.
                assetStylesPanelDataRefresh();
                if (isActive) runUpdate();
            })
            .catch(err => {
                assetStateData = { siteID, polys: [], loading: false, failed: true };
                console.warn(`${TAG} asset-state: fetch failed for site ${siteID}:`, err);
            });
    }

    // Layer-point centroid of an SVG asset path → lat/lng. Leaflet draws path
    // `d` coordinates in the overlay pane's layer-point space, so we average
    // the vertices and convert back with the live map. Returns null on a path
    // we can't parse or before the map is ready.
    function pathCentroidLatLng(path, map) {
        const d = path.getAttribute('d') || '';
        const nums = d.match(/-?\d+(?:\.\d+)?/g);
        if (!nums || nums.length < 4) return null;
        let sx = 0, sy = 0, n = 0;
        for (let i = 0; i + 1 < nums.length; i += 2) {
            const x = parseFloat(nums[i]), y = parseFloat(nums[i + 1]);
            if (isNaN(x) || isNaN(y)) continue;
            sx += x; sy += y; n++;
        }
        if (!n) return null;
        try { return map.layerPointToLatLng({ x: sx / n, y: sy / n }); }
        catch (e) { return null; }
    }

    // Match a white asset path to its asset: containment first, then nearest-
    // centroid (covers self-intersecting "bowtie" assets where ray-casting on
    // the raw polygon can miss). Returns { state, equip } or null if nothing
    // loaded / unparseable.
    function matchPathAsset(path, map) {
        const polys = assetStateData.polys;
        if (!polys.length) return null;
        const ll = pathCentroidLatLng(path, map);
        if (!ll) return null;
        for (let i = 0; i < polys.length; i++) {
            if (pointInPolygon(ll.lat, ll.lng, polys[i].coords)) return polys[i];
        }
        let best = null, bestD = Infinity;
        for (let i = 0; i < polys.length; i++) {
            const dLat = polys[i].cLat - ll.lat, dLng = polys[i].cLng - ll.lng;
            const dd = dLat * dLat + dLng * dLng;
            if (dd < bestD) { bestD = dd; best = polys[i]; }
        }
        return best || null;
    }

    // The registration schema = static TOGGLES with the dynamically-discovered
    // RRC operator checkboxes spliced into their category. Posted to the
    // Control Panel on every register; the panel only re-renders when the
    // set actually changes (it signatures the payload).
    // ==================================================================
    // 🌐 FLEET KML LAYERS (v34.140, feature #269) — the layers Fleet Tools
    // saves to the data repo (fleet-kml/<name>.kml|.geojson) drawn on the
    // SITE map, clipped to the site bounds + a radius. No re-upload: the
    // repo is the single source. Control Panel gets one show + colour per
    // layer (dynamic children, re-registered once the list is known).
    // Rendering = Leaflet layers in their own pane UNDER the entity pane
    // (same apply/remove idiom as the TX boundaries), rebuilt only when
    // the site / envelope / layer set / styles change.
    // ==================================================================
    const FK_DIR = 'fleet-kml';
    const FK_LIST_KEY = 'aim-fleetkml-list';
    const FK_CACHE_PREFIX = 'aim-fleetkml-cache-';
    const FK_PALETTE = ['#ffd54f', '#4fc3f7', '#ff8a65', '#aed581', '#ba68c8', '#4db6ac', '#f06292', '#90a4ae'];
    const FK_PANE = 'aimFleetKml';
    const FK_POINT_CAP = 800;
    let fkList = (function() { try { const v = gmGet(FK_LIST_KEY, null); const a = v ? JSON.parse(v) : []; return Array.isArray(a) ? a : []; } catch (e) { return []; } })();   // [{name, sha}]
    let fkFeatures = {};          // name → { sha, features }
    const fkFetching = new Set();
    const fkFailed = new Map();   // name → ts of the last failed fetch/parse (5-min backoff; cleared by Re-list / REFETCH_KMLS)
    const FK_FAIL_BACKOFF_MS = 5 * 60 * 1000;
    let fkListing = false;
    let fkListAt = 0;
    let fkLayers = [];
    let fkKey = '';
    let fkWarned = false;

    function fkReadGmList() { try { const v = gmGet(FK_LIST_KEY, null); const a = v ? JSON.parse(v) : []; return Array.isArray(a) ? a : []; } catch (e) { return []; } }
    function fkSyncListFromGm() {
        // TOP and IFRAME both register under one scriptId (last REGISTER wins) —
        // re-read the shared GM list whenever the other frame refreshed it.
        const at = Number(gmGet(FK_LIST_KEY + '-at', 0)) || 0;
        if (at !== fkListAt) { fkList = fkReadGmList(); fkListAt = at; fkKey = ''; }
    }
    function fkSlugRaw(name) { return String(name || '').replace(/\.(kml|geojson|json)$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'layer'; }
    // Unique per list: two files whose names slug identically get -2, -3… (order = sorted list, so ids are stable).
    function fkSlug(name) {
        const raw = fkSlugRaw(name);
        let seen = 0;
        for (const l of fkList) {
            if (l.name === name) return seen ? `${raw}-${seen + 1}` : raw;
            if (fkSlugRaw(l.name) === raw) seen++;
        }
        return raw;
    }
    function fkLabel(name) { return String(name || '').replace(/\.(kml|geojson|json)$/i, '').replace(/[_]+/g, ' ').trim(); }
    function fkShowId(name) { return `fleetkml.L.${fkSlug(name)}.show`; }
    function fkColorId(name) { return `fleetkml.L.${fkSlug(name)}.color`; }

    // Dynamic Control Panel category — one show + colour per repo layer.
    function buildFleetKmlToggles() {
        fkSyncListFromGm();
        const children = [
            { id: 'fleetkml.radius-mi', label: 'Show within __ mi of the site', type: 'number', default: 5, min: 0.5, max: 50, step: 0.5, unit: 'mi' },
            { id: 'fleetkml.width', label: 'Line width', type: 'number', default: 2, min: 1, max: 8, step: 0.5, unit: 'px' },
            { id: 'fleetkml-refresh', label: 'Re-list layers from GitHub', type: 'button', action: 'fleetkml-refresh' },
        ];
        if (fkList.length) children.push({ type: 'header', label: `Layers (${fkList.length})` });
        else children.push({ type: 'header', label: cachedToken ? 'No layers listed yet — click Re-list' : 'Needs the GitHub PAT (AIM Controls → token)' });
        fkList.forEach((l, i) => {
            children.push({ id: fkShowId(l.name), label: fkLabel(l.name), type: 'boolean', default: false });
            children.push({ id: fkColorId(l.name), label: `${fkLabel(l.name)} colour`, type: 'color', default: FK_PALETTE[i % FK_PALETTE.length] });
        });
        // toggleState defaults for ids that did not exist at load
        children.forEach(c => { if (c.id && toggleState[c.id] === undefined) toggleState[c.id] = c.default; });
        if (toggleState['fleetkml.show'] === undefined) toggleState['fleetkml.show'] = false;
        return {
            type: 'category', id: 'fleetkml-cat', label: '🌐 Fleet KML layers',
            meta: 'layers saved from Fleet Tools (data repo fleet-kml/), drawn around this site',
            master: { id: 'fleetkml.show', default: false },
            children,
        };
    }

    // ---- repo I/O (same PAT + Contents API as the shielding KMLs) ----
    function fkListRepo(force) {
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) { if (!fkWarned) { fkWarned = true; console.log(`${TAG} fleet KML: no token yet — layers list when the PAT arrives`); } return; }
        if (fkListing) return;
        if (!force && fkList.length && Date.now() - (Number(gmGet(FK_LIST_KEY + '-at', 0)) || 0) < 6 * 3600 * 1000) return;
        fkListing = true;
        GM_xmlhttpRequest({
            method: 'GET',
            url: `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${FK_DIR}?ref=${KMLS_BRANCH}`,
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
            timeout: 20000,
            onload: (resp) => {
                fkListing = false;
                try {
                    if (resp.status === 404) { fkList = []; fkListAt = Date.now(); gmSet(FK_LIST_KEY, '[]'); gmSet(FK_LIST_KEY + '-at', String(fkListAt)); registerWithControlPanel(); fkKey = ''; if (isActive) applyFleetKml(); return; }
                    if (resp.status !== 200) { console.warn(`${TAG} fleet KML: list HTTP ${resp.status}`); return; }
                    const arr = JSON.parse(resp.responseText);
                    const next = (Array.isArray(arr) ? arr : []).filter(f => f && f.type === 'file' && /\.(kml|geojson|json)$/i.test(f.name))
                        .map(f => ({ name: f.name, sha: f.sha || null })).sort((a, b) => a.name.localeCompare(b.name));
                    const changed = JSON.stringify(next) !== JSON.stringify(fkList);
                    fkList = next;
                    fkListAt = Date.now();
                    gmSet(FK_LIST_KEY, JSON.stringify(fkList));
                    gmSet(FK_LIST_KEY + '-at', String(fkListAt));
                    console.log(`${TAG} fleet KML: ${fkList.length} layer(s) in ${FK_DIR}/${changed ? ' (list changed — re-registering)' : ''}`);
                    if (changed || force) registerWithControlPanel();   // new toggle ids → CP echoes stored values
                    fkKey = '';
                    if (isActive) applyFleetKml();
                } catch (e) { console.warn(`${TAG} fleet KML: list parse threw:`, e); }
            },
            onerror: () => { fkListing = false; console.warn(`${TAG} fleet KML: list request failed`); },
            ontimeout: () => { fkListing = false; console.warn(`${TAG} fleet KML: list request timed out`); },
        });
    }
    function fkEnsureLoaded(entry) {
        const name = entry.name;
        const have = fkFeatures[name];
        if (have && (!entry.sha || have.sha === entry.sha)) return true;
        // GM cache by sha
        try {
            const raw = gmGet(FK_CACHE_PREFIX + name, null);
            if (raw) {
                const c = JSON.parse(raw);
                if (c && Array.isArray(c.features) && (!entry.sha || c.sha === entry.sha)) { fkFeatures[name] = { sha: c.sha, features: c.features }; return true; }
            }
        } catch (e) { console.warn(`${TAG} fleet KML: cache read threw for ${name}:`, e); }
        if (fkFetching.has(name)) return false;
        if (Date.now() - (fkFailed.get(name) || 0) < FK_FAIL_BACKOFF_MS) return false;   // don't hammer GitHub on a 404/403/parse error
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) return false;
        fkFetching.add(name);
        GM_xmlhttpRequest({
            method: 'GET',
            url: `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${FK_DIR}/${encodeURIComponent(name)}?ref=${KMLS_BRANCH}`,
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw' },
            timeout: 60000,
            onload: (resp) => {
                fkFetching.delete(name);
                try {
                    if (resp.status !== 200) { fkFailed.set(name, Date.now()); console.warn(`${TAG} fleet KML: ${name} HTTP ${resp.status}`); showKMLToast(`Fleet KML "${fkLabel(name)}" failed to load (HTTP ${resp.status}) — retrying in 5 min, or use Re-list`, 4000); return; }
                    const parsed = fkParseGeoText(resp.responseText, name);
                    fkFeatures[name] = { sha: entry.sha, features: parsed.features };
                    try { gmSet(FK_CACHE_PREFIX + name, JSON.stringify({ sha: entry.sha, features: parsed.features, at: Date.now() })); }
                    catch (e) { console.warn(`${TAG} fleet KML: cache write failed for ${name} (too large?):`, e); }
                    console.log(`${TAG} fleet KML: loaded ${name} — ${parsed.features.length} feature(s), ${parsed.vertexCount} vertices`);
                    fkKey = '';
                    if (isActive) applyFleetKml();
                } catch (e) { fkFailed.set(name, Date.now()); console.warn(`${TAG} fleet KML: ${name} parse threw:`, e); showKMLToast(`Fleet KML "${fkLabel(name)}" could not be parsed — ${e.message || e}`, 5000); }
            },
            onerror: () => { fkFetching.delete(name); fkFailed.set(name, Date.now()); console.warn(`${TAG} fleet KML: ${name} request failed`); },
            ontimeout: () => { fkFetching.delete(name); fkFailed.set(name, Date.now()); console.warn(`${TAG} fleet KML: ${name} timed out`); },
        });
        return false;
    }

    // ---- parsers (ported VERBATIM from Fleet Tools parseKmlText / parseGeojsonText) ----
    function fkParseKml(text) {
        const doc = new DOMParser().parseFromString(text, 'text/xml');
        if (doc.querySelector('parsererror')) throw new Error('not valid KML/XML');
        const features = [];
        let vertexCount = 0;
        const parseCoords = (node) => {
            const out = [];
            String(node.textContent || '').trim().split(/\s+/).forEach(tok => {
                const p = tok.split(',');
                const lng = Number(p[0]), lat = Number(p[1]);
                if (isFinite(lat) && isFinite(lng)) out.push([lat, lng]);
            });
            return out;
        };
        doc.querySelectorAll('Placemark').forEach(pm => {
            let fname = '';
            try { const n = pm.querySelector(':scope > name'); fname = (n && n.textContent.trim()) || ''; } catch (e) {}
            pm.querySelectorAll('Point > coordinates').forEach(c => { const pts = parseCoords(c); if (pts.length) { features.push({ name: fname, type: 'point', pts: [pts[0]] }); vertexCount++; } });
            pm.querySelectorAll('LineString > coordinates').forEach(c => { const pts = parseCoords(c); if (pts.length > 1) { features.push({ name: fname, type: 'line', pts }); vertexCount += pts.length; } });
            pm.querySelectorAll('Polygon').forEach(pg => { const outer = pg.querySelector('outerBoundaryIs coordinates'); if (outer) { const pts = parseCoords(outer); if (pts.length > 2) { features.push({ name: fname, type: 'poly', pts }); vertexCount += pts.length; } } });
        });
        if (!features.length) throw new Error('no Point/LineString/Polygon placemarks found');
        return { features, vertexCount };
    }
    function fkParseGeojson(text) {
        let j;
        try { j = JSON.parse(text); } catch (e) { throw new Error('not valid JSON'); }
        const features = [];
        let vertexCount = 0;
        const conv = (coords) => coords.map(c => [Number(c[1]), Number(c[0])]).filter(p => isFinite(p[0]) && isFinite(p[1]));
        const addGeom = (g, name) => {
            if (!g || !g.type) return;
            if (g.type === 'Point') { const p = conv([g.coordinates]); if (p.length) { features.push({ name, type: 'point', pts: p }); vertexCount++; } }
            else if (g.type === 'MultiPoint') (g.coordinates || []).forEach(c => addGeom({ type: 'Point', coordinates: c }, name));
            else if (g.type === 'LineString') { const pts = conv(g.coordinates || []); if (pts.length > 1) { features.push({ name, type: 'line', pts }); vertexCount += pts.length; } }
            else if (g.type === 'MultiLineString') (g.coordinates || []).forEach(cs => addGeom({ type: 'LineString', coordinates: cs }, name));
            else if (g.type === 'Polygon') { const pts = conv((g.coordinates || [])[0] || []); if (pts.length > 2) { features.push({ name, type: 'poly', pts }); vertexCount += pts.length; } }
            else if (g.type === 'MultiPolygon') (g.coordinates || []).forEach(rings => addGeom({ type: 'Polygon', coordinates: rings }, name));
            else if (g.type === 'GeometryCollection') (g.geometries || []).forEach(gg => addGeom(gg, name));
        };
        const featName = (f) => { const pr = f.properties || {}; for (const k of ['name', 'Name', 'NAME', 'label', 'id', 'ID', 'LineID', 'FacilityID']) { if (pr[k] != null && String(pr[k]).trim()) return String(pr[k]).trim(); } return ''; };
        if (j.type === 'FeatureCollection') (j.features || []).forEach(f => f && addGeom(f.geometry, featName(f)));
        else if (j.type === 'Feature') addGeom(j.geometry, featName(j));
        else addGeom(j, '');
        if (!features.length) throw new Error('no usable GeoJSON geometries found');
        return { features, vertexCount };
    }
    function fkParseGeoText(text, name) {
        const head = String(text).slice(0, 200).trim();
        return (/\.(geojson|json)$/i.test(name) || head.startsWith('{') || head.startsWith('[')) ? fkParseGeojson(text) : fkParseKml(text);
    }

    // ---- draw ----
    function removeFleetKml() {
        if (!fkLayers.length) { fkKey = ''; return; }
        const map = getLeafletMap();
        fkLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
        fkLayers = [];
        fkKey = '';
    }
    function fkPaneName(map) {
        try {
            if (typeof map.getPane === 'function' && map.getPane(FK_PANE)) return FK_PANE;
            if (typeof map.createPane === 'function') {
                const p = map.createPane(FK_PANE);
                if (p) { p.style.zIndex = '390'; p.style.pointerEvents = 'none'; return FK_PANE; }   // under overlayPane (400) → entities stay on top + clickable
            }
        } catch (e) { console.warn(`${TAG} fleet KML: pane creation failed, using the default pane:`, e); }
        return undefined;
    }
    function applyFleetKml() {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L || typeof map.addLayer !== 'function') return;
        if (toggleState['fleetkml.show'] !== true) { removeFleetKml(); return; }
        const sid = getCurrentSiteID();
        if (!sid) { removeFleetKml(); return; }
        fkSyncListFromGm();
        const on = fkList.filter(l => toggleState[fkShowId(l.name)] === true);
        if (!on.length) { removeFleetKml(); return; }
        const bbox = rrcEnsureSiteBBox(sid);   // shared site-bounds cache (fetches once; null while loading → next heartbeat retries)
        if (!bbox) { if (_rrcSiteBBox.failed) removeFleetKml(); return; }
        const radMi = Math.max(0.5, Number(toggleState['fleetkml.radius-mi']) || 5);
        const width = Math.max(1, Number(toggleState['fleetkml.width']) || 2);
        const midLat = (bbox[1] + bbox[3]) / 2;
        const radFt = radMi * 5280;
        const dLat = radFt / 364000, dLng = radFt / (364000 * Math.cos(midLat * Math.PI / 180));
        const env = [bbox[0] - dLng, bbox[1] - dLat, bbox[2] + dLng, bbox[3] + dLat];
        // Layers still downloading render on their arrival (fkEnsureLoaded → applyFleetKml).
        const ready = on.filter(l => fkEnsureLoaded(l));
        const key = `${sid}|${env.map(v => v.toFixed(5)).join(',')}|${width}|${ready.map(l => `${l.name}:${l.sha}:${toggleState[fkColorId(l.name)]}`).join(';')}`;
        if (key === fkKey) return;
        fkLayers.forEach(l => { try { map.removeLayer(l); } catch (e) {} });
        fkLayers = [];
        fkKey = key;
        const pane = fkPaneName(map);
        const inEnv = (p) => p[1] >= env[0] && p[1] <= env[2] && p[0] >= env[1] && p[0] <= env[3];
        let totalDrawn = 0, capped = false;
        ready.forEach((l, i) => {
            const color = toggleState[fkColorId(l.name)] || FK_PALETTE[i % FK_PALETTE.length];
            const feats = fkFeatures[l.name].features;
            const lineRuns = [], polyRings = [], points = [];
            feats.forEach(f => {
                if (f.type === 'line') rrcClipPathToEnv(f.pts, env).forEach(run => { if (run.length > 1) lineRuns.push(run); });
                else if (f.type === 'poly') {
                    let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
                    f.pts.forEach(p => { if (p[0] < minLat) minLat = p[0]; if (p[0] > maxLat) maxLat = p[0]; if (p[1] < minLng) minLng = p[1]; if (p[1] > maxLng) maxLng = p[1]; });
                    if (minLng <= env[2] && maxLng >= env[0] && minLat <= env[3] && maxLat >= env[1]) polyRings.push(f.pts);
                } else if (f.type === 'point' && f.pts[0] && inEnv(f.pts[0])) points.push(f);
            });
            const opts = { color, weight: width, opacity: 0.9, interactive: false };
            if (pane) opts.pane = pane;
            const add = (mk) => { try { mk.addTo(map); fkLayers.push(mk); totalDrawn++; } catch (e) { console.warn(`${TAG} fleet KML: addTo failed:`, e); } };
            if (lineRuns.length) add(L.polyline(lineRuns, opts));
            // depth-3 array = MultiPolygon; a depth-2 array would make ring 2+ HOLES of ring 1
            if (polyRings.length) add(L.polygon(polyRings.map(r => [r]), Object.assign({}, opts, { fill: true, fillColor: color, fillOpacity: 0.08 })));
            if (points.length) {
                const pts = points.slice(0, FK_POINT_CAP);
                if (points.length > FK_POINT_CAP) capped = true;
                pts.forEach(f => add(L.circleMarker([f.pts[0][0], f.pts[0][1]], Object.assign({}, opts, { radius: 4, fill: true, fillColor: color, fillOpacity: 0.85, weight: 1.5 }))));
            }
            console.log(`${TAG} fleet KML: "${fkLabel(l.name)}" → ${lineRuns.length} line run(s), ${polyRings.length} polygon(s), ${Math.min(points.length, FK_POINT_CAP)} point(s) within ${radMi} mi of site ${sid}`);
        });
        if (capped) showKMLToast(`Fleet KML: more than ${FK_POINT_CAP} points in range — showing the first ${FK_POINT_CAP}. Narrow the radius.`, 4500);
        if (!totalDrawn && ready.length) console.log(`${TAG} fleet KML: nothing from the enabled layer(s) lies within ${radMi} mi of this site`);
    }

    // ==================================================================
    // 🚧 HAZARD LAYER (v34.154, feature #288) — third-party pads, permits,
    // rigs, frac crews, buildings and plugged wells from the data repo's
    // hazards/<siteID>.geojson (QA: hazards/qa-<siteID>.geojson), written
    // by the Ortho Scanner + Enverus and refreshed by a data-repo Action.
    // Overlay ONLY — no Percepto entities are ever created from this.
    // Registers its OWN Control Panel card (scriptId aim-hazards) so all
    // of its controls live in one "Hazard Layer" section. Fetch = the
    // same PAT + Contents API path as the shielding KMLs (ETag-conditional,
    // GM-cached per env-site). The loaded features are also broadcast on
    // BroadcastChannel('AIM_HAZARDS') so the SOP validator (Asset
    // Inspector) reads the same file without a second fetch.
    // Classes: work (upcoming work, ANY operator) / live (3rd-party
    // producing pad) / ours (our producing pad) / building / dead
    // (plugged, expired permits — off by default). Ours never draws red.
    // ==================================================================
    const HZ_SCRIPT_ID = 'aim-hazards';
    const HZ_DIR = 'hazards';
    const HZ_PANE = 'aimHazards';
    const HZ_HIT_PANE = 'aimHazardsHit';   // v34.163: outline hit bands ABOVE the entity pane — hover works inside an FFZ, interior stays Percepto's
    const HZ_CACHE_PREFIX = 'aim-hazards-cache-';
    const HZ_STALE_DAYS = 28;
    const HZ_CACHE_TTL_MS = 10 * 60 * 1000;      // re-check GitHub on every load after 10 min (If-None-Match → 304 is free); nightly commits land immediately
    const HZ_FAIL_BACKOFF_MS = 5 * 60 * 1000;
    const HZ_WORKFLOW_FILE = 'hazards-refresh.yml';
    const HZ_CHANNEL_NAME = 'AIM_HAZARDS';
    const HZ_BADGE_ID = 'aim-hazards-badge';
    const HZ_STYLE_ID = 'aim-hazards-style';
    const HZ_DRAW_CAP = 2500;
    // Palette (user 2026-10-12): orange / yellow vanish on tan ground and green scrub and the map
    // already uses cyan / green / pink for entities — so red, purple, white and charcoal.
    const HZ_CLASSES = [
        { id: 'work',     label: '🟥 Work NOW — rig / frac crew / drilling on the pad (any operator)',       color: '#ff1744', opacity: 0.5,  hatch: true,  show: true },
        { id: 'likely',   label: '🟪 Likely work — permit / DUC / infill / soaking inside its window',      color: '#b100ff', opacity: 0.45, hatch: true,  show: true },
        { id: 'possible', label: '⬜ Possible work — stale or far-out signal (dashed white, dark edge)',    color: '#ffffff', opacity: 0.35, hatch: true,  show: true, dash: '6 4', edge: '#1a1a1a' },
        { id: 'live',     label: '⬛ Third-party producing pads (charcoal, white edge)',                    color: '#111111', opacity: 0.4,  hatch: true,  show: true, edge: '#ffffff' },
        { id: 'building', label: '🏠 Buildings / private property (white, dark edge)',                     color: '#ffffff', opacity: 0.18, hatch: false, show: true, edge: '#222222' },
        { id: 'ours',     label: '🟦 Our producing pads',                                                   color: '#4fc3f7', opacity: 0.10, hatch: false, show: false, dash: '6 5' },
        { id: 'dead',     label: '▫ Plugged wells / expired permits (not hazards)',                          color: '#8d8d8d', opacity: 0.15, hatch: false, show: false, dash: '6 5' },
    ];
    // ---- tiers (v34.162) — port of hazards_build.py tier(); the file carries `signals`,
    // the card's windows decide work / likely / possible here so a CSM can tune them.
    const HZ_WIN_DEFAULTS = { 'permit_likely_mo': 12, 'permit_valid_mo': 24, 'duc_mo': 12, 'infill_mo': 6, 'soak_mo': 6, 'pred_ahead_mo': 6, 'pred_missed_mo': 3, 'frac_active_days': 30, 'stale_drop_mo': 36 };
    const HZ_WIN_TOGGLES = [
        { id: 'hz.win.permit_likely_mo', key: 'permit_likely_mo', label: 'Permit counts as LIKELY for (months after approval)', min: 1, max: 36 },
        { id: 'hz.win.permit_valid_mo', key: 'permit_valid_mo', label: 'Permit stays POSSIBLE until (months, TX = 24)', min: 1, max: 60 },
        { id: 'hz.win.duc_mo', key: 'duc_mo', label: 'DUC counts as LIKELY for (months after rig release)', min: 1, max: 36 },
        { id: 'hz.win.infill_mo', key: 'infill_mo', label: 'Infill Activity counts as LIKELY for (months after the event)', min: 1, max: 36 },
        { id: 'hz.win.soak_mo', key: 'soak_mo', label: 'Soaking counts as LIKELY for (months after frac)', min: 1, max: 24 },
        { id: 'hz.win.pred_ahead_mo', key: 'pred_ahead_mo', label: 'Predicted spud / frac counts when within (months ahead)', min: 1, max: 24 },
        { id: 'hz.win.pred_missed_mo', key: 'pred_missed_mo', label: '… or missed by less than (months)', min: 0, max: 24 },
        { id: 'hz.win.stale_drop_mo', key: 'stale_drop_mo', label: 'Ignore any signal older than (months)', min: 6, max: 120 },
    ];
    function hzWindows() {
        const W = Object.assign({}, HZ_WIN_DEFAULTS);
        HZ_WIN_TOGGLES.forEach(t => { const v = Number(toggleState[t.id]); if (isFinite(v) && v >= 0) W[t.key] = v; });
        return W;
    }
    function hzMonthsAgo(iso, now) { const t = Date.parse(iso || ''); return isFinite(t) ? (now - t) / (86400000 * 30.44) : null; }
    function hzMonthsAhead(iso, now) { const t = Date.parse(iso || ''); return isFinite(t) ? (t - now) / (86400000 * 30.44) : null; }
    function hzTier(sig, W, now) {
        const red = [], purple = [], white = [];
        const ps = String(sig.pad_status || '').toUpperCase();
        const fd = (s) => String(s || '').slice(0, 10);
        const n = (v) => Number(v) || 0;
        const today = new Date(now).toISOString().slice(0, 10);
        (Array.isArray(sig.sheet_rig) ? sig.sheet_rig : []).forEach(sr => {
            const st = String(sr.status || '').toLowerCase(), start = fd(sr.start), end = fd(sr.end);
            const txt = `${sr.source === 'rpic' ? 'RPIC report' : 'Client rig sheet'}: ${sr.job || 'rig / crane'} on ${sr.well || '?'}`;
            if (['active', 'staged', 'ending', 'new'].indexOf(st) !== -1 || (start && start <= today && (!end || end >= today))) red.push(txt + (start ? ` since ${start}` : '') + (end ? `, expected until ${end}` : '') + (st === 'active' ? ' — NFZ in place' : ''));
            else if (st === 'upcoming' || (start && start > today)) purple.push(txt + ` from ${start}` + (end ? ` to ${end}` : ''));
        });
        if (sig.rig_active) red.push(`rig on the pad now${Array.isArray(sig.rig_names) && sig.rig_names.filter(Boolean).length ? ` (${sig.rig_names.filter(Boolean).join(', ')})` : ''}`);
        const fl = hzMonthsAgo(sig.frac_last, now);
        if (sig.frac_active || (fl !== null && fl * 30.44 <= W.frac_active_days)) red.push(`frac crew on the pad (last frac day ${fd(sig.frac_last)})`);
        if (ps === 'DRILLING' || ps === 'COMPLETING') red.push(`Enverus pad status: ${sig.pad_status}`);
        if (n(sig.drilling_wells)) red.push(`${sig.drilling_wells} well${sig.drilling_wells > 1 ? 's' : ''} drilling / completing now`);
        if (n(sig.telemetry_7d) > 0 || n(sig.telemetry_3d) > 0) red.push('equipment telemetry on the pad this week');
        if (red.length) return { cls: 'work', reasons: red, window: 'work is happening now' };
        const drop = W.stale_drop_mo;
        let pa = hzMonthsAgo(sig.permit_latest_approved, now);
        if (n(sig.permits_active) && pa !== null && pa > Math.max(drop, W.permit_valid_mo)) pa = null;
        if (n(sig.permits_active) && pa !== null) {
            const exp = sig.permit_latest_expires;
            let txt = `${sig.permits_active} active permit${sig.permits_active > 1 ? 's' : ''} — approved ${fd(sig.permit_latest_approved)}${exp ? `, valid to ${fd(exp)}` : ''}`;
            if (ps === 'PERMITTED' || ps === 'CONSTRUCTED') { txt = `pad ${ps.toLowerCase()}, nothing spud yet — rig is next; ` + txt; (pa <= W.permit_valid_mo ? purple : white).push(txt); }
            else (pa <= W.permit_likely_mo ? purple : white).push(txt + (pa > W.permit_likely_mo ? ` (${Math.round(pa)} months old)` : ''));
        } else if ((ps === 'PERMITTED' || ps === 'CONSTRUCTED') && !n(sig.permits_active)) {
            const age = hzMonthsAgo(sig.pad_permit_approved || sig.constructed, now);
            (age === null || age <= W.permit_valid_mo ? purple : white).push(`pad ${ps.toLowerCase()}, nothing spud yet — rig is next (permit ${fd(sig.pad_permit_approved)})`);
        }
        const ducAge = hzMonthsAgo(sig.duc_release_latest, now);
        if (n(sig.duc_wells) && (ducAge === null || ducAge <= drop)) {
            const txt = `${sig.duc_wells} well${sig.duc_wells > 1 ? 's' : ''} drilled, never completed (DUC, rig released ${fd(sig.duc_release_latest)}) — completion / frac crew expected`;
            (ducAge !== null && ducAge <= W.duc_mo ? purple : white).push(txt + (ducAge !== null && ducAge > W.duc_mo ? ` — ${Math.round(ducAge)} months ago, no crew seen` : ''));
        }
        [['predicted_spud', 'spud'], ['predicted_frac', 'frac crew']].forEach(([key, label]) => {
            const ah = hzMonthsAhead(sig[key], now);
            if (ah === null || ah < -drop) return;
            if (-W.pred_missed_mo <= ah && ah <= W.pred_ahead_mo) purple.push(`Enverus predicts ${label} ${fd(sig[key])}`);
            else if (ah < 0) white.push(`Enverus predicted ${label} ${fd(sig[key])} — missed by ${Math.round(-ah)} months`);
            else white.push(`Enverus predicts ${label} ${fd(sig[key])} — ${Math.round(ah)} months out`);
        });
        if (ps === 'INFILL ACTIVITY' && (hzMonthsAgo(sig.infill_event, now) || 0) <= drop) {
            const age = hzMonthsAgo(sig.infill_event, now);
            const txt = `Enverus pad status: Infill Activity (newest infill event ${fd(sig.infill_event) || 'unknown'})`;
            (age !== null && age <= W.infill_mo ? purple : white).push(txt + (age !== null && age > W.infill_mo ? ` — ${Math.round(age)} months old` : ''));
        }
        if (ps === 'SOAKING' && (hzMonthsAgo(sig.soak_frac_date, now) || 0) <= drop) {
            const age = hzMonthsAgo(sig.soak_frac_date, now);
            const txt = `Enverus pad status: Soaking — completed ${fd(sig.soak_frac_date)}, flowback crews until first production`;
            (age === null || age <= W.soak_mo ? purple : white).push(txt + (age !== null && age > W.soak_mo ? ` — ${Math.round(age)} months ago` : ''));
        }
        if (ps === 'DUC' && !n(sig.duc_wells)) white.push('Enverus pad status: DUC (no well-level dates)');
        if (n(sig.spud_only_wells) && (hzMonthsAgo(sig.spud_only_latest, now) || 0) <= drop) white.push(`${sig.spud_only_wells} well${sig.spud_only_wells > 1 ? 's' : ''} with a spud date only`);
        if (purple.length) return { cls: 'likely', reasons: purple.concat(white), window: 'within the window — plan around it' };
        if (white.length) return { cls: 'possible', reasons: white, window: 'signal is stale or far out — treat as a normal pad unless it changes' };
        return { cls: null, reasons: [], window: '' };
    }
    // Re-tier every loaded feature from its signals with the card's windows (file cls is the fallback).
    function hzRetier() {
        if (!hzData) return;
        const W = hzWindows(), now = Date.now();
        hzData.feats.forEach(f => {
            const p = f.p;
            if (p.kind === 'rig' || p.kind === 'frac') { f.cls = 'work'; return; }
            if (p.signals && (p.kind === 'pad' || p.kind === 'permit' || p.kind === 'plugged')) {
                const t = hzTier(p.signals, W, now);
                if (t.cls) { f.cls = t.cls; f.reasons = t.reasons; f.window = t.window; return; }
                f.reasons = null; f.window = '';
                if (p.kind === 'permit') { f.cls = 'dead'; return; }
                const sc = p.well_status_counts || {};
                const allDead = Object.keys(sc).length && Object.keys(sc).every(k => /P & A|^TA$|ABANDON|EXPIRED|CANCEL/i.test(k));
                f.cls = allDead || p.cls === 'dead' ? 'dead' : (p.ours ? 'ours' : 'live');
                return;
            }
            f.cls = hzClassOf(p);
        });
        hzKey = '';
    }
    const HZ_TOGGLES = [
        // ON by default (v34.155): the whole point is that a CSM sees the pads
        // before straightening a flight path through one. Sites without a
        // hazards file draw nothing and say so in the card.
        { id: 'hz.show', label: 'Show hazard layer', type: 'boolean', default: true, master: true },
        { type: 'header', label: 'Classes' },
        ...HZ_CLASSES.flatMap(c => [
            { id: `hz.${c.id}.show`, label: c.label, type: 'boolean', default: c.show },
            { id: `hz.${c.id}.color`, label: `${c.label.slice(0, 2)} colour`, type: 'color', default: c.color },
            { id: `hz.${c.id}.opacity`, label: `${c.label.slice(0, 2)} fill opacity`, type: 'number', min: 0, max: 1, step: 0.05, default: c.opacity, unit: 'fill' },
        ]),
        { type: 'header', label: 'Work windows — what still counts as LIKELY (purple); older = POSSIBLE (white); older than the last one = ignored' },
        ...HZ_WIN_TOGGLES.map(t => ({ id: t.id, label: t.label, type: 'number', min: t.min, max: t.max, step: 1, default: HZ_WIN_DEFAULTS[t.key], unit: t.key.endsWith('_mo') ? 'mo' : '' })),
        { type: 'header', label: 'Display' },
        { id: 'hz.width', label: 'Outline width', type: 'number', min: 1, max: 8, step: 0.5, default: 2, unit: 'px' },
        { id: 'hz.hatch', label: 'Hatch fills (work + third-party)', type: 'boolean', default: true },
        { id: 'hz.new-pulse', label: 'Pulse features new / changed in the last 30 days', type: 'boolean', default: true },
        { id: 'hz.standoff', label: 'Show standoff envelope (dashed)', type: 'boolean', default: false },
        { id: 'hz.standoff-ft', label: 'Standoff (0 = value in the file)', type: 'number', min: 0, max: 1000, step: 5, default: 0, unit: 'ft' },
        { id: 'hz.hover', label: 'Hover cards', type: 'boolean', default: true },
        { type: 'header', label: 'Data' },
        { id: 'hz-reload', label: '↻ Reload file from GitHub', type: 'button', action: 'hz-reload' },
        { id: 'hz-refresh', label: '🔄 Refresh now — re-pull Enverus (GitHub Action)', type: 'button', action: 'hz-refresh' },
        { id: 'hz-copy', label: '📋 Copy hazard summary', type: 'button', action: 'hz-copy' },
    ];
    HZ_TOGGLES.forEach(t => { if (t.id && toggleState[t.id] === undefined) toggleState[t.id] = t.default; });
    let hzData = null;          // { siteKey, json, feats, etag, at }
    let hzFetching = '';        // siteKey being fetched
    let hzFailed = { siteKey: '', at: 0, why: '' };
    let hzLayers = [];
    let hzRenderer = null;
    let hzKey = '';
    let hzStatusLine = '';      // last status text pushed into the CP card
    let hzWarnedToken = false;
    let hzChannel = null;
    const hzEsc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    function hzSiteKey(sid) { return envSiteKey(sid); }
    function hzFilePath(sid) { return `${HZ_DIR}/${hzSiteKey(sid)}.geojson`; }
    function hzDaysOld(iso) {
        const t = Date.parse(iso || '');
        return isFinite(t) ? (Date.now() - t) / 86400000 : Infinity;
    }
    function hzIsStale(json) { return !json || hzDaysOld(json.generated) > HZ_STALE_DAYS || json.enverus_pull_ok === false; }
    function hzClassOf(p) {
        if (p.cls === 'work' || p.cls === 'likely' || p.cls === 'possible') return p.cls;
        if (p.cls === 'live') return p.ours ? 'ours' : 'live';
        if (p.cls === 'building') return 'building';
        if (p.cls === 'dead') return 'dead';
        return p.ours ? 'ours' : 'live';
    }
    // GeoJSON → [{ id, cls, p, rings:[[ [lat,lng]… ]] }]
    function hzParse(json) {
        const out = [];
        (json.features || []).forEach(f => {
            const g = f && f.geometry;
            const p = (f && f.properties) || {};
            if (!g) return;
            const polys = g.type === 'Polygon' ? [g.coordinates] : (g.type === 'MultiPolygon' ? g.coordinates : []);
            polys.forEach(rings => {
                const outer = (rings && rings[0]) || [];
                const pts = outer.map(c => [Number(c[1]), Number(c[0])]).filter(q => isFinite(q[0]) && isFinite(q[1]));
                if (pts.length < 3) return;
                out.push({ id: p.id || f.id || '', cls: hzClassOf(p), p, ring: pts });
            });
        });
        return out;
    }
    function hzSetStatus(text) {
        if (text === hzStatusLine) return;
        hzStatusLine = text;
        registerWithControlPanel();   // header line in the card reflects the file state
    }
    function hzStatusText(sid) {
        if (!sid) return 'Open a site to load its hazards file';
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) return 'Needs the GitHub PAT (AIM Controls → token)';
        if (hzData && hzData.siteKey === hzSiteKey(sid)) {
            const j = hzData.json;
            const d = hzDaysOld(j.generated);
            const n = hzData.feats.length;
            const stale = hzIsStale(j);
            const nNew = hzData.feats.filter(f => f.p.new_since).length;
            return `${stale ? '⚠ STALE — ' : ''}${n} feature${n === 1 ? '' : 's'} · generated ${isFinite(d) ? Math.round(d) + ' d ago' : 'unknown'}`
                + `${j.enverus_pull_ok === false ? ' · last Enverus pull FAILED' : ''}${nNew ? ` · ${nNew} new/changed` : ''}`
                + ` · ours: ${(j.operators_ours || []).join(', ') || '—'}`;
        }
        if (hzFailed.siteKey === hzSiteKey(sid) && Date.now() - hzFailed.at < HZ_FAIL_BACKOFF_MS) return hzFailed.why;
        if (hzFetching === hzSiteKey(sid)) return 'Loading hazards file…';
        return 'Not loaded yet';
    }
    function buildHazardToggles() {
        const sid = getCurrentSiteID();
        return [HZ_TOGGLES[0], { type: 'header', label: `File: ${hzStatusText(sid)}` }, ...HZ_TOGGLES.slice(1)];
    }

    // ---- fetch (PAT + Contents API, ETag-conditional, GM cache per env-site) ----
    function hzReadCache(siteKey) {
        try {
            const raw = gmGet(HZ_CACHE_PREFIX + siteKey, null);
            if (!raw) return null;
            const c = JSON.parse(raw);
            return c && c.json && c.json.type === 'FeatureCollection' ? c : null;
        } catch (e) { console.warn(`${TAG} hazards: cache read threw for ${siteKey}:`, e); return null; }
    }
    function hzAdopt(siteKey, json, etag, at, from) {
        hzData = { siteKey, json, feats: hzParse(json), etag: etag || '', at };
        hzRetier();
        hzKey = '';
        const stale = hzIsStale(json);
        console.log(`${TAG} hazards: ${siteKey} ${from} — ${hzData.feats.length} feature(s), generated ${json.generated || '?'}${stale ? ' (STALE)' : ''}`);
        if (stale) console.warn(`${TAG} hazards: file for ${siteKey} is stale (${Math.round(hzDaysOld(json.generated))} d old${json.enverus_pull_ok === false ? ', last Enverus pull failed' : ''}) — re-fetching on every load until a newer one lands`);
        hzSetStatus(hzStatusText(getCurrentSiteID()));
        hzBroadcast();
    }
    function hzEnsureLoaded(sid, force) {
        const siteKey = hzSiteKey(sid);
        const have = hzData && hzData.siteKey === siteKey ? hzData : null;
        const cache = have ? null : hzReadCache(siteKey);
        if (!have && cache) { hzAdopt(siteKey, cache.json, cache.etag, cache.at || 0, 'from GM cache'); }
        const cur = hzData && hzData.siteKey === siteKey ? hzData : null;
        // A fresh file is good for HZ_CACHE_TTL_MS; a stale one is re-checked on every load.
        if (cur && !force && !hzIsStale(cur.json) && Date.now() - cur.at < HZ_CACHE_TTL_MS) return true;
        if (hzFetching === siteKey) return !!cur;
        if (!force && hzFailed.siteKey === siteKey && Date.now() - hzFailed.at < HZ_FAIL_BACKOFF_MS) return !!cur;
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) {
            if (!hzWarnedToken) { hzWarnedToken = true; console.log(`${TAG} hazards: no GitHub token yet — loads when the PAT arrives`); }
            return !!cur;
        }
        hzFetching = siteKey;
        const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw' };
        if (cur && cur.etag) headers['If-None-Match'] = cur.etag;
        GM_xmlhttpRequest({
            method: 'GET',
            url: `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${hzFilePath(sid)}?ref=${KMLS_BRANCH}`,
            headers, timeout: 60000,
            onload: (resp) => {
                hzFetching = '';
                try {
                    if (resp.status === 304 && cur) {
                        cur.at = Date.now();
                        try { gmSet(HZ_CACHE_PREFIX + siteKey, JSON.stringify({ json: cur.json, etag: cur.etag, at: cur.at })); } catch (e) {}
                        console.log(`${TAG} hazards: ${siteKey} unchanged on GitHub (304)`);
                        hzSetStatus(hzStatusText(getCurrentSiteID()));
                        return;
                    }
                    if (resp.status === 404) {
                        hzFailed = { siteKey, at: Date.now(), why: `No hazards file for this site yet (${hzFilePath(sid)}) — run the Ortho Scanner export` };
                        console.log(`${TAG} hazards: ${hzFailed.why}`);
                        hzSetStatus(hzStatusText(getCurrentSiteID()));
                        return;
                    }
                    if (resp.status !== 200) {
                        hzFailed = { siteKey, at: Date.now(), why: `GitHub HTTP ${resp.status} loading the hazards file — retrying in 5 min` };
                        console.warn(`${TAG} hazards: ${siteKey} HTTP ${resp.status}`);
                        showKMLToast(`Hazard layer: ${hzFailed.why}`, 4000);
                        hzSetStatus(hzStatusText(getCurrentSiteID()));
                        return;
                    }
                    const json = JSON.parse(resp.responseText);
                    if (!json || json.type !== 'FeatureCollection') throw new Error('not a FeatureCollection');
                    const m = /^etag:\s*(.+)$/im.exec(resp.responseHeaders || '');
                    const etag = m ? m[1].trim() : '';
                    const at = Date.now();
                    hzAdopt(siteKey, json, etag, at, 'loaded from GitHub');
                    try { gmSet(HZ_CACHE_PREFIX + siteKey, JSON.stringify({ json, etag, at })); }
                    catch (e) { console.warn(`${TAG} hazards: cache write failed for ${siteKey} (too large?):`, e); }
                    if (isActive) applyHazards();
                } catch (e) {
                    hzFailed = { siteKey, at: Date.now(), why: `Hazards file could not be parsed — ${e.message || e}` };
                    console.warn(`${TAG} hazards: ${siteKey} parse threw:`, e);
                    showKMLToast(`Hazard layer: ${hzFailed.why}`, 5000);
                    hzSetStatus(hzStatusText(getCurrentSiteID()));
                }
            },
            onerror: () => { hzFetching = ''; hzFailed = { siteKey, at: Date.now(), why: 'GitHub request failed — retrying in 5 min' }; console.warn(`${TAG} hazards: ${siteKey} request failed`); hzSetStatus(hzStatusText(getCurrentSiteID())); },
            ontimeout: () => { hzFetching = ''; hzFailed = { siteKey, at: Date.now(), why: 'GitHub request timed out — retrying in 5 min' }; console.warn(`${TAG} hazards: ${siteKey} timed out`); hzSetStatus(hzStatusText(getCurrentSiteID())); },
        });
        return !!cur;
    }
    function hzReload() {
        const sid = getCurrentSiteID();
        hzFailed = { siteKey: '', at: 0, why: '' };
        hzWarnedToken = false;
        if (hzData) hzData.at = 0;
        hzKey = '';
        if (sid) hzEnsureLoaded(sid, true);
        if (isActive) applyHazards();
    }

    // ---- share with the SOP validator (Asset Inspector) ----
    function hzChannelGet() {
        if (hzChannel) return hzChannel;
        try {
            hzChannel = new BroadcastChannel(HZ_CHANNEL_NAME);
            hzChannel.onmessage = (ev) => {
                const msg = (ev && ev.data) || {};
                if (msg.type === 'HAZARDS_REQUEST' && rendersInThisFrame()) {
                    const sid = getCurrentSiteID();
                    if (sid && hzData && hzData.siteKey === hzSiteKey(sid)) hzBroadcast();
                    else if (sid) hzEnsureLoaded(sid, false);   // load on demand even while the layer is hidden
                }
            };
        } catch (e) { console.warn(`${TAG} hazards: share channel unavailable:`, e); }
        return hzChannel;
    }
    function hzBroadcast() {
        const ch = hzChannelGet();
        if (!ch || !hzData || !rendersInThisFrame()) return;
        try {
            const j = hzData.json;
            ch.postMessage({
                type: 'HAZARDS_DATA', source: SCRIPT_ID, siteKey: hzData.siteKey, siteId: String(j.site_id || ''), env: j.env || (IS_QA ? 'qa' : 'prod'),
                generated: j.generated || null, stale: hzIsStale(j), operatorsOurs: j.operators_ours || [], standoffFt: Number(j.standoff_ft) || 50,
                features: hzData.feats.map(f => ({ id: f.id, cls: f.cls, kind: f.p.kind, ours: !!f.p.ours, name: f.p.name || '', operator: f.p.operator || '',
                    status: f.p.status || '', standoffFt: Number(f.p.standoff_ft) || 0, newSince: f.p.new_since || null, source: f.p.source || '', ring: f.ring,
                    reasons: f.reasons || f.p.work_reason || null,
                    sig: f.p.signals ? { rig_active: !!f.p.signals.rig_active, frac_active: !!f.p.signals.frac_active, frac_last: f.p.signals.frac_last || null, drilling_wells: Number(f.p.signals.drilling_wells) || 0,
                        telemetry_7d: Number(f.p.signals.telemetry_7d) || 0, pad_status: f.p.signals.pad_status || null, sheet_rig: Array.isArray(f.p.signals.sheet_rig) ? f.p.signals.sheet_rig.length : 0 } : null })),
            });
        } catch (e) { console.warn(`${TAG} hazards: broadcast failed:`, e); }
    }

    // ---- draw ----
    function hzEnsureStyle() {
        if (document.getElementById(HZ_STYLE_ID)) return;
        const st = document.createElement('style');
        st.id = HZ_STYLE_ID;
        st.textContent = `@keyframes aim-hz-pulse { 0% { stroke-opacity: 1; } 50% { stroke-opacity: 0.2; } 100% { stroke-opacity: 1; } }
            .aim-hz-new { animation: aim-hz-pulse 1.3s ease-in-out infinite; }

            .leaflet-tooltip.aim-hz-tt { white-space: normal; width: max-content; max-width: 360px; box-sizing: border-box; }
            .aim-hz-tip { font: 12px/1.35 -apple-system, Segoe UI, Roboto, sans-serif; word-break: break-word; }`;
        (document.head || document.documentElement).appendChild(st);
    }
    function hzPaneName(map) {
        try {
            if (typeof map.getPane === 'function' && map.getPane(HZ_PANE)) return HZ_PANE;
            if (typeof map.createPane === 'function') {
                const p = map.createPane(HZ_PANE);
                if (p) { p.style.zIndex = '395'; return HZ_PANE; }   // above fleet KML (390), under the entity overlay pane (400)
            }
        } catch (e) { console.warn(`${TAG} hazards: pane creation failed, using the default pane:`, e); }
        return undefined;
    }
    // ---- hover (v34.164): Percepto's entity polygons sit in the pane above ours and eat the
    // mouse, so hover is our own hit test on the map's mousemove — works inside an FFZ, steals
    // no clicks. One tooltip object, moved and refilled. Shift+click copies the API list.
    let hzDrawn = [];            // [{ f, minLat, maxLat, minLng, maxLng }] for the current draw
    let hzTipLayer = null;
    let hzHoverF = null;
    let hzHoverLast = 0;
    function hzPointIn(lat, lng, ring) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const yi = ring[i][0], xi = ring[i][1], yj = ring[j][0], xj = ring[j][1];
            if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
        }
        return inside;
    }
    function hzFeatureAt(lat, lng) {
        // smallest hazard under the cursor wins (a building inside a pad outline beats the pad)
        let best = null, bestArea = Infinity;
        for (const d of hzDrawn) {
            if (lat < d.minLat || lat > d.maxLat || lng < d.minLng || lng > d.maxLng) continue;
            if (!hzPointIn(lat, lng, d.f.ring)) continue;
            const area = (d.maxLat - d.minLat) * (d.maxLng - d.minLng);
            if (area < bestArea) { bestArea = area; best = d.f; }
        }
        return best;
    }
    function hzHoverClear(map) {
        hzHoverF = null;
        if (hzTipLayer) { try { (map || getLeafletMap()).removeLayer(hzTipLayer); } catch (e) {} }
    }
    function hzHoverRefresh() {
        if (hzTipLayer && hzHoverF) { try { hzTipLayer.setContent(hzTip(hzHoverF)); } catch (e) {} }
    }
    function hzHoverInstall(map, L) {
        if (!map || map.__aimHzHover) return;
        if (!L.tooltip) return;
        map.__aimHzHover = true;
        map.on('mousemove', (ev) => {
            if (!ev || !ev.latlng || !hzDrawn.length) { if (hzHoverF) hzHoverClear(map); return; }
            const now = Date.now();
            if (now - hzHoverLast < 40) return;   // ~25 Hz is plenty for a hover test
            hzHoverLast = now;
            const f = hzFeatureAt(ev.latlng.lat, ev.latlng.lng);
            if (!f) { if (hzHoverF) hzHoverClear(map); return; }
            try {
                if (!hzTipLayer) hzTipLayer = L.tooltip({ direction: 'top', opacity: 0.97, className: 'aim-hz-tt', offset: [0, -8] });
                if (f !== hzHoverF) {
                    hzHoverF = f;
                    hzTipLayer.setContent(hzTip(f));
                    if (!f.p.owner && (f.cls === 'building' || (f.p.source === 'cv' && !f.p.operator))) hzLookupOwner(f, { setTooltipContent: () => hzHoverRefresh() });
                }
                hzTipLayer.setLatLng(ev.latlng);
                if (!map.hasLayer(hzTipLayer)) hzTipLayer.addTo(map);
            } catch (e) { console.warn(`${TAG} hazards: hover tooltip threw:`, e); }
        });
        map.on('mouseout', () => hzHoverClear(map));
        map.on('click', (ev) => {
            if (!hzHoverF || !(ev.originalEvent && ev.originalEvent.shiftKey)) return;
            const apis = Array.isArray(hzHoverF.p.api_list) ? hzHoverF.p.api_list.filter(Boolean) : [];
            if (!apis.length) return;
            try { navigator.clipboard.writeText(apis.join('\n')); showKMLToast(`Copied ${apis.length} API number${apis.length === 1 ? '' : 's'} — ${hzHoverF.p.name || ''}`, 2000); } catch (e) { console.warn(`${TAG} hazards: clipboard write failed:`, e); }
        });
    }
    function hzHitPaneName(map) {
        try {
            if (typeof map.getPane === 'function' && map.getPane(HZ_HIT_PANE)) return HZ_HIT_PANE;
            if (typeof map.createPane === 'function') {
                const p = map.createPane(HZ_HIT_PANE);
                if (p) { p.style.zIndex = '450'; return HZ_HIT_PANE; }   // above overlayPane (400), below markers (600)
            }
        } catch (e) { console.warn(`${TAG} hazards: hit pane creation failed:`, e); }
        return undefined;
    }
    let hzHitRenderer = null;
    function hzHitRendererFor(map, L, pane) {
        if (hzHitRenderer && hzHitRenderer._map === map) return hzHitRenderer;
        if (hzHitRenderer) { try { map.removeLayer(hzHitRenderer); } catch (e) {} }
        hzHitRenderer = null;
        if (!L.svg) return null;
        try { hzHitRenderer = L.svg(pane ? { pane } : {}); hzHitRenderer.addTo(map); } catch (e) { console.warn(`${TAG} hazards: hit renderer failed:`, e); hzHitRenderer = null; }
        return hzHitRenderer;
    }
    function hzRendererFor(map, L, pane) {
        // Our own SVG renderer so the hatch <pattern>s live in a <defs> we control (and so a
        // canvas-preferring map can't turn url(#pattern) fills into nothing).
        if (hzRenderer && hzRenderer._map === map) return hzRenderer;
        if (hzRenderer) { try { map.removeLayer(hzRenderer); } catch (e) {} }
        hzRenderer = null;
        if (!L.svg) return null;
        try { hzRenderer = L.svg(pane ? { pane } : {}); hzRenderer.addTo(map); } catch (e) { console.warn(`${TAG} hazards: SVG renderer failed:`, e); hzRenderer = null; }
        return hzRenderer;
    }
    function hzSafeColor(c) {
        const v = String(c || '').trim().toLowerCase();
        return (v === '#ffffff' || v === '#fff' || v === 'white') ? '#fefefe' : (c || '#fefefe');
    }
    function hzHatchId(cls) { return `aim-hz-hatch-${cls}`; }
    function hzEnsureHatch(renderer, cls, color, opacity) {
        const svg = renderer && renderer._container;
        if (!svg || !svg.namespaceURI) return false;
        const ns = svg.namespaceURI;
        let defs = svg.querySelector(':scope > defs');
        if (!defs) { defs = document.createElementNS(ns, 'defs'); svg.insertBefore(defs, svg.firstChild); }
        const id = hzHatchId(cls);
        let pat = defs.querySelector(`#${id}`);
        if (!pat) {
            pat = document.createElementNS(ns, 'pattern');
            pat.setAttribute('id', id);
            pat.setAttribute('patternUnits', 'userSpaceOnUse');
            pat.setAttribute('width', '10');
            pat.setAttribute('height', '10');
            pat.setAttribute('patternTransform', 'rotate(45)');
            const bg = document.createElementNS(ns, 'rect');
            bg.setAttribute('width', '10'); bg.setAttribute('height', '10'); bg.setAttribute('data-hz', 'bg');
            const ln = document.createElementNS(ns, 'line');
            ln.setAttribute('x1', '0'); ln.setAttribute('y1', '0'); ln.setAttribute('x2', '0'); ln.setAttribute('y2', '10'); ln.setAttribute('stroke-width', '4'); ln.setAttribute('data-hz', 'ln');
            pat.appendChild(bg); pat.appendChild(ln);
            defs.appendChild(pat);
        }
        const bg = pat.querySelector('[data-hz="bg"]'), ln = pat.querySelector('[data-hz="ln"]');
        bg.setAttribute('fill', color); bg.setAttribute('fill-opacity', String(Math.max(0, Math.min(1, opacity * 0.3))));
        ln.setAttribute('stroke', color); ln.setAttribute('stroke-opacity', String(Math.max(0, Math.min(1, opacity))));
        return true;
    }
    function hzFmtDate(iso) {
        if (!iso) return '';
        const t = Date.parse(iso);
        return isFinite(t) ? new Date(t).toISOString().slice(0, 10) : String(iso).slice(0, 10);
    }
    function hzTip(f) {
        const p = f.p;
        const esc = hzEsc;
        const fmt = hzFmtDate;
        const BANNER = {
            work:     { bg: '#c62828', text: 'WORK NOW — rig / crew on the pad, keep flight paths off' },
            likely:   { bg: '#7b1fa2', text: 'LIKELY WORK — inside the window, plan around it' },
            possible: { bg: '#546e7a', text: 'POSSIBLE WORK — stale or far-out signal; normal pad unless it changes' },
            live:     { bg: '#212121', text: 'THIRD-PARTY PAD — not ours, keep off' },
            building: { bg: '#5d4037', text: 'BUILDING / PRIVATE PROPERTY — keep off' },
            ours:     { bg: '#01579b', text: 'OUR PAD — producing' },
            dead:     { bg: '#757575', text: 'PLUGGED / EXPIRED — not a hazard' },
        }[f.cls] || { bg: '#616161', text: String(f.cls).toUpperCase() };
        if (p.kind === 'facility' && f.cls === 'live') BANNER.text = 'THIRD-PARTY FACILITY — compressor station / plant / battery, keep off';
        if (p.kind === 'facility' && f.cls === 'ours') BANNER.text = 'OUR FACILITY';
        const row = (label, html) => html ? `<div style="display:flex;gap:6px;margin-top:2px"><span style="color:#666;min-width:78px;flex:none">${label}</span><span>${html}</span></div>` : '';
        const nice = (s) => String(s || '').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
        const parts = [];
        parts.push(`<div style="font-weight:700;font-size:13px;margin-bottom:3px">${esc(p.name || p.kind || 'hazard')}</div>`);
        parts.push(`<div style="background:${BANNER.bg};color:#fff;font-weight:700;padding:3px 7px;border-radius:4px;margin-bottom:5px">${BANNER.text}</div>`);
        // who
        if (p.operator) parts.push(row('Operator', `<b>${esc(p.operator)}</b> <span style="color:#666">(${p.ours ? 'ours' : 'third party'})</span>`));
        else if (p.source === 'msbf') parts.push(row('Source', 'Microsoft building footprint'));
        else if (p.source === 'cv') parts.push(row('Source', 'Ortho Scanner — graded ground with no well on record'));
        // why red
        if (f.cls === 'work' || f.cls === 'likely' || f.cls === 'possible') {
            const why = (Array.isArray(f.reasons) && f.reasons.length) ? f.reasons : (Array.isArray(p.work_reason) && p.work_reason.length ? p.work_reason : ['Enverus flags work on this pad (file predates the reason text — Reload file)']);
            const sty = { work: ['#fdecea', '#c62828', 'Why it is red'], likely: ['#f3e5f5', '#7b1fa2', 'Why it is purple'], possible: ['#eceff1', '#546e7a', 'Why it is white (not red)'] }[f.cls];
            parts.push(`<div style="margin-top:5px;padding:4px 7px;background:${sty[0]};border-left:3px solid ${sty[1]};border-radius:3px"><div style="color:${sty[1]};font-weight:700">${sty[2]}</div>${why.map(w => `<div style="color:#333">• ${esc(w)}</div>`).join('')}${f.window || p.work_window ? `<div style="color:#555;margin-top:2px;font-style:italic">${esc(f.window || p.work_window)}</div>` : ''}</div>`);
        }
        // wells, in words
        if (p.kind === 'pad' || p.kind === 'plugged') {
            const sc = p.well_status_counts || {};
            const wellsOnPad = Object.entries(sc).filter(([k]) => !/PERMIT/i.test(k));
            const permitsOnly = Object.entries(sc).filter(([k]) => /PERMIT/i.test(k));
            const wordFor = (k, n) => {
                const u = String(k).toUpperCase();
                if (u === 'PRODUCING') return `${n} producing`;
                if (u === 'DRILLED' || u === 'DUC') return `${n} drilled, not completed`;
                if (u === 'P & A' || u === 'TA' || /ABANDON/.test(u)) return `${n} plugged`;
                if (u === 'INJECTING') return `${n} injection`;
                if (/INACTIVE/.test(u)) return `${n} inactive`;
                return `${n} ${nice(k)}`;
            };
            const total = wellsOnPad.reduce((t, [, n]) => t + n, 0) || p.well_count || 0;
            if (total) parts.push(row('Wells', `<b>${total}</b>${wellsOnPad.length ? ` — ${wellsOnPad.map(([k, n]) => wordFor(k, n)).join(', ')}` : (Array.isArray(p.well_status) && p.well_status.length ? ` — ${esc(p.well_status.map(nice).join(', '))}` : '')}`));
            if (permitsOnly.length) parts.push(row('Old permits', permitsOnly.map(([k, n]) => `${n} ${nice(k).replace('Permit ', '')}`).join(', ')));
            if (p.pad_status) parts.push(row('Pad status', `${esc(p.pad_status)} <span style="color:#666">(Enverus)</span>`));
            if (p.first_date) parts.push(row('Built', fmt(p.first_date) + (p.last_date && p.last_date !== p.first_date ? ` <span style="color:#666">· first production ${fmt(p.last_date)}</span>` : '')));
        } else if (p.kind === 'permit') {
            parts.push(row('Status', esc(p.status)));
            if (p.first_date) parts.push(row('Approved', `${fmt(p.first_date)}${p.last_date ? ` <span style="color:#666">· expires ${fmt(p.last_date)}</span>` : ''}`));
        } else if (p.kind === 'rig') {
            parts.push(row('Rig', esc(p.status) + (p.days_on_location != null ? ` · ${p.days_on_location} days on location` : '')));
            if (p.first_date) parts.push(row('Spud', `${fmt(p.first_date)}${p.last_date ? ` <span style="color:#666">· release ${fmt(p.last_date)}</span>` : ''}`));
        } else if (p.kind === 'frac') {
            parts.push(row('Frac crew', `${esc(p.status)}${p.frac_days ? ` · ${p.frac_days} days` : ''}`));
            if (p.first_date) parts.push(row('On pad', `${fmt(p.first_date)}${p.last_date ? ` → ${fmt(p.last_date)}` : ''}`));
        } else if (p.kind === 'facility') {
            parts.push(row('Facility', `${esc(p.facility_type || 'midstream site')}${p.compressor_units ? ` · ${p.compressor_units} compressor unit${p.compressor_units > 1 ? 's' : ''}` : ''}${p.gas_cap_mmcfd ? ` · ${p.gas_cap_mmcfd} MMcf/d` : ''}`));
            parts.push(row('Status', esc(p.status)));
            if (p.owner_company && p.owner_company !== p.operator) parts.push(row('Owner', esc(p.owner_company)));
        } else if (p.footprint_m2) {
            parts.push(row('Footprint', `${Math.round(p.footprint_m2 * 10.7639).toLocaleString()} ft²${p.building_count > 1 ? ` · ${p.building_count} buildings` : ''}`));
        }
        // active permits attached to a pad
        if (Array.isArray(p.permits) && p.permits.length) {
            const ps = p.permits.slice(0, 3).map(pm => `${esc(pm.name || pm.api || '')} — ${nice(pm.status)} ${fmt(pm.approved)}${pm.expires ? ` → ${fmt(pm.expires)}` : ''}`).join('<br>');
            parts.push(row('Permits', `<b>${p.permits.length} active</b><br>${ps}${p.permits.length > 3 ? `<br>…+${p.permits.length - 3} more` : ''}`));
        }
        if (p.predicted_spud || p.predicted_frac) parts.push(row('Predicted', [p.predicted_spud ? `spud ${fmt(p.predicted_spud)}` : null, p.predicted_frac ? `frac ${fmt(p.predicted_frac)}` : null].filter(Boolean).join(' · ')));
        if (p.contractor && p.contractor !== 'NOT REPORTED') parts.push(row('Contractor', esc(p.contractor)));
        // land owner
        if (p.owner || p.owner_pending) {
            parts.push(`<div style="margin-top:5px;padding:4px 7px;background:#edf7ed;border-left:3px solid #1b5e20;border-radius:3px">`
                + `<div style="color:#1b5e20;font-weight:700">🏠 ${p.owner ? esc(p.owner) : 'looking up owner…'}</div>`
                + (p.legal ? `<div style="color:#444">${esc(p.legal)}</div>` : '')
                + ([p.acres ? `${p.acres} ac` : null, p.market_value ? `market $${Number(p.market_value).toLocaleString()}` : null].filter(Boolean).length ? `<div>${[p.acres ? `${p.acres} ac` : null, p.market_value ? `market $${Number(p.market_value).toLocaleString()}` : null].filter(Boolean).join(' · ')}</div>` : '')
                + (p.situs ? `<div>Situs: ${esc(p.situs)}</div>` : '') + (p.mail ? `<div>Mail: ${esc(p.mail)}</div>` : '')
                + (p.parcel_src ? `<div style="color:#666">${esc(p.parcel_src)}${p.parcel_year ? ` · ${esc(p.parcel_year)}` : ''}</div>` : '') + `</div>`);
        }
        if (p.new_since) parts.push(`<div style="margin-top:4px;color:#8d5400;font-weight:700">NEW / CHANGED ${fmt(p.new_since)}${p.prev_status ? ` (was ${esc(p.prev_status)})` : ''}</div>`);
        if (Array.isArray(p.api_list) && p.api_list.length) parts.push(row('APIs', `${esc(p.api_list[0])}${p.api_list.length > 1 ? ` <span style="color:#666">+${p.api_list.length - 1} more</span>` : ''} <span style="color:#666">· Shift+click to copy all</span>`));
        if (Array.isArray(p.api_list) && p.api_list.length) parts.push('');
        parts.push(`<div style="margin-top:5px;color:#888;font-size:11px">${esc({ 'enverus-pad': 'Enverus pad outline', msbf: 'building footprint', cv: 'scanner outline' }[p.geom_source] || (/^square/.test(p.geom_source || '') ? `${p.geom_source.replace('square-', '')} square around the well${p.well_count > 1 ? 's' : ''} (no outline on record)` : p.geom_source || ''))} · standoff ${Number(p.standoff_ft) || 0} ft · file ${fmt(p.generated)}</div>`);
        return `<div class="aim-hz-tip" style="min-width:260px">${parts.join('')}</div>`;
    }
    const hzOwnerDone = new Set();   // feature ids already looked up this session (hit or miss)
    function hzLookupOwner(f, poly) {
        if (hzOwnerDone.has(f.id)) return;
        hzOwnerDone.add(f.id);
        const ring = f.ring;
        const lat = ring.reduce((t, q) => t + q[0], 0) / ring.length, lng = ring.reduce((t, q) => t + q[1], 0) / ring.length;
        f.p.owner_pending = true;
        try { poly.setTooltipContent(hzTip(f)); } catch (e) {}
        const d = 0.01;
        const params = new URLSearchParams({ f: 'json', geometry: `${lng},${lat}`, geometryType: 'esriGeometryPoint', sr: '4326', layers: 'all:0', tolerance: '2',
            mapExtent: `${lng - d},${lat - d},${lng + d},${lat + d}`, imageDisplay: '800,600,96', returnGeometry: 'false' });
        GM_xmlhttpRequest({
            method: 'GET', url: `${PARCELS_IDENTIFY_URL}?${params.toString()}`, timeout: 25000,
            onload: (resp) => {
                delete f.p.owner_pending;
                try {
                    const j = JSON.parse(resp.responseText);
                    const a = j && Array.isArray(j.results) && j.results[0] && j.results[0].attributes;
                    if (!a) { console.log(`${TAG} hazards: no parcel record under "${f.p.name}"`); try { poly.setTooltipContent(hzTip(f)); } catch (e) {} return; }
                    const num = (v) => { const x = Number(v); return isFinite(x) && x > 0 ? x : null; };
                    f.p.owner = (a.OWNER_NAME || '').trim() || null;
                    f.p.legal = (a.LEGAL_DESC || '').trim() || null;
                    const ac = num(a.GIS_AREA) || num(a.LEGAL_AREA); f.p.acres = ac ? Math.round(ac * 10) / 10 : null;
                    f.p.market_value = num(a.MKT_VALUE) ? Math.round(num(a.MKT_VALUE)) : null;
                    const situs = (a.SITUS_ADDR || '').trim().replace(/\s+,/g, ',').replace(/^[ ,]+|[ ,]+$/g, '');
                    f.p.situs = situs && !/^null$/i.test(situs) ? situs : null;   // appraisal exports say the word 'Null'
                    const mailAddr = (a.MAIL_ADDR || '').trim(), mailCity = (a.MAIL_CITY || '').trim();
                    f.p.mail = (mailCity && mailAddr.toUpperCase().indexOf(mailCity.toUpperCase()) === -1 ? `${mailAddr}, ${mailCity}` : mailAddr) || null;
                    f.p.parcel_src = a.SOURCE || 'county appraisal'; f.p.parcel_year = a.TAX_YEAR || null;
                    console.log(`${TAG} hazards: owner for "${f.p.name}" → ${f.p.owner || '?'} (live lookup — the nightly build writes it into the file)`);
                } catch (e) { console.warn(`${TAG} hazards: owner lookup parse threw:`, e); }
                try { poly.setTooltipContent(hzTip(f)); } catch (e) {}
            },
            onerror: () => { delete f.p.owner_pending; console.warn(`${TAG} hazards: owner lookup failed (network)`); try { poly.setTooltipContent(hzTip(f)); } catch (e) {} },
            ontimeout: () => { delete f.p.owner_pending; console.warn(`${TAG} hazards: owner lookup timed out`); try { poly.setTooltipContent(hzTip(f)); } catch (e) {} },
        });
    }
    function hzRemoveBadge() { const el = document.getElementById(HZ_BADGE_ID); if (el) el.remove(); }
    function hzRenderBadge(map, json) {
        hzRemoveBadge();
        const days = Math.round(hzDaysOld(json.generated));
        const failed = json.enverus_pull_ok === false;
        const el = document.createElement('div');
        el.id = HZ_BADGE_ID;
        el.setAttribute('data-aim-hazards', 'badge');
        el.style.cssText = 'position:absolute;right:10px;bottom:150px;z-index:900;pointer-events:auto;cursor:pointer;'
            + 'background:rgba(120,0,0,0.9);border:1px solid #ff5050;border-radius:6px;padding:5px 10px;color:#fff;'
            + 'font:700 11px/1.35 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,0.5);';
        el.innerHTML = `🚧 hazards STALE${isFinite(days) ? ` — ${days} d old` : ''}${failed ? '<br>last Enverus pull failed' : ''}<br><span style="font-weight:400;opacity:0.85">click = reload · Control Panel → Refresh now</span>`;
        el.title = 'The hazards file for this site is older than 28 days. Click to reload it from GitHub; use "Refresh now" in the Hazard Layer card to re-pull Enverus.';
        el.addEventListener('click', (e) => { e.stopPropagation(); hzReload(); showKMLToast('Hazard layer: reloading file from GitHub…', 2500); });
        try { map.getContainer().appendChild(el); } catch (e) {}
    }
    function removeHazards() {
        hzDrawn = [];
        hzHoverClear();
        if (hzLayers.length) {
            const map = getLeafletMap();
            hzLayers.forEach(l => { try { if (map) map.removeLayer(l); } catch (e) {} });
            hzLayers = [];
        }
        hzRemoveBadge();
        hzKey = '';
    }
    function hzExpandRing(ring, ft) {
        let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
        ring.forEach(p => { if (p[0] < minLat) minLat = p[0]; if (p[0] > maxLat) maxLat = p[0]; if (p[1] < minLng) minLng = p[1]; if (p[1] > maxLng) maxLng = p[1]; });
        const dLat = ft / 364000, dLng = ft / (364000 * Math.cos(((minLat + maxLat) / 2) * Math.PI / 180));
        return [[minLat - dLat, minLng - dLng], [minLat - dLat, maxLng + dLng], [maxLat + dLat, maxLng + dLng], [maxLat + dLat, minLng - dLng]];
    }
    function applyHazards() {
        const map = getLeafletMap();
        const L = _stylerL();
        if (!map || !L || typeof map.addLayer !== 'function') return;
        if (toggleState['hz.show'] !== true) { removeHazards(); return; }
        const sid = getCurrentSiteID();
        if (!sid) { removeHazards(); return; }
        if (!hzEnsureLoaded(sid, false) || !hzData || hzData.siteKey !== hzSiteKey(sid)) { removeHazards(); return; }
        const width = Math.max(1, Number(toggleState['hz.width']) || 2);
        const hatchOn = toggleState['hz.hatch'] !== false;
        const pulse = toggleState['hz.new-pulse'] !== false;
        const standoffOn = toggleState['hz.standoff'] === true;
        const standoffFt = Number(toggleState['hz.standoff-ft']) || 0;
        const hover = toggleState['hz.hover'] !== false;
        const on = HZ_CLASSES.filter(c => toggleState[`hz.${c.id}.show`] === true);
        const styleKey = on.map(c => `${c.id}:${toggleState[`hz.${c.id}.color`]}:${toggleState[`hz.${c.id}.opacity`]}`).join(';');
        const key = `${hzData.siteKey}|${hzData.at}|${width}|${hatchOn}|${pulse}|${standoffOn}|${standoffFt}|${hover}|${styleKey}|${JSON.stringify(hzWindows())}`;
        if (key === hzKey) return;
        hzLayers.forEach(l => { try { map.removeLayer(l); } catch (e) {} });
        hzLayers = [];
        hzKey = key;
        hzEnsureStyle();
        const pane = hzPaneName(map);
        const renderer = hzRendererFor(map, L, pane);
        const canTip = hover && !!(L.Tooltip && L.Polygon && L.Polygon.prototype.bindTooltip);
        hzDrawn = [];
        if (canTip) hzHoverInstall(map, L); else hzHoverClear(map);
        const fileStandoff = Number(hzData.json.standoff_ft) || 50;
        const counts = {};
        let drawn = 0, capped = false;
        const onSet = new Set(on.map(c => c.id));
        for (const f of hzData.feats) {
            if (!onSet.has(f.cls)) continue;
            if (drawn >= HZ_DRAW_CAP) { capped = true; break; }
            const def = HZ_CLASSES.find(c => c.id === f.cls);
            const color = hzSafeColor(toggleState[`hz.${f.cls}.color`] || def.color);
            const opacity = Math.max(0, Math.min(1, Number(toggleState[`hz.${f.cls}.opacity`])));
            const useHatch = hatchOn && def.hatch && renderer && hzEnsureHatch(renderer, f.cls, color, isFinite(opacity) ? opacity : def.opacity);
            const isNew = pulse && !!f.p.new_since;
            const opts = {
                color, weight: width, opacity: 0.95, interactive: false,   // hover + click are our own hit test (hzHoverInstall)
                fill: true, fillColor: useHatch ? `url(#${hzHatchId(f.cls)})` : color, fillOpacity: useHatch ? 1 : (isFinite(opacity) ? opacity : def.opacity),
                dashArray: def.dash || null,
                className: isNew ? 'aim-hz-new' : undefined,
            };
            if (def.thin) opts.weight = Math.max(1, width - 0.5);
            if (pane) opts.pane = pane;
            if (renderer) opts.renderer = renderer;
            try {
                if (def.edge) {   // contrast edge under the real outline (charcoal on white / white on dark)
                    const under = L.polygon([f.ring], Object.assign({ color: hzSafeColor(def.edge), weight: width + 2.5, opacity: 0.9, fill: false, interactive: false }, pane ? { pane } : {}, renderer ? { renderer } : {}));
                    under.addTo(map); hzLayers.push(under);
                }
                const poly = L.polygon([f.ring], opts);
                poly.addTo(map);
                hzLayers.push(poly);
                if (canTip) {
                    let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
                    f.ring.forEach(q => { if (q[0] < minLat) minLat = q[0]; if (q[0] > maxLat) maxLat = q[0]; if (q[1] < minLng) minLng = q[1]; if (q[1] > maxLng) maxLng = q[1]; });
                    hzDrawn.push({ f, minLat, maxLat, minLng, maxLng });
                }
                if (standoffOn && f.cls !== 'dead') {
                    const ft = standoffFt > 0 ? standoffFt : (Number(f.p.standoff_ft) || fileStandoff);
                    const so = L.polygon([hzExpandRing(f.ring, ft)], Object.assign({ color, weight: 1, opacity: 0.6, fill: false, dashArray: '3 4', interactive: false }, pane ? { pane } : {}, renderer ? { renderer } : {}));
                    so.addTo(map);
                    hzLayers.push(so);
                }
                drawn++;
                counts[f.cls] = (counts[f.cls] || 0) + 1;
            } catch (e) { console.warn(`${TAG} hazards: draw failed for ${f.id}:`, e); }
        }
        if (hzIsStale(hzData.json)) hzRenderBadge(map, hzData.json); else hzRemoveBadge();
        if (capped) showKMLToast(`Hazard layer: more than ${HZ_DRAW_CAP} features — showing the first ${HZ_DRAW_CAP}. Turn classes off.`, 4500);
        console.log(`${TAG} hazards: drew ${drawn} feature(s) for site ${sid} — ${Object.keys(counts).map(k => `${k} ${counts[k]}`).join(', ') || 'none'}${hzIsStale(hzData.json) ? ' · STALE' : ''}`);
    }
    function hzCopySummary() {
        const sid = getCurrentSiteID();
        if (!sid || !hzData || hzData.siteKey !== hzSiteKey(sid)) { showKMLToast('Hazard layer: nothing loaded for this site yet', 2500); return; }
        const j = hzData.json;
        const by = {};
        hzData.feats.forEach(f => { by[f.cls] = (by[f.cls] || 0) + 1; });
        const rows = hzData.feats.filter(f => f.cls === 'work' || f.cls === 'live' || f.p.new_since)
            .sort((a, b) => (a.cls === 'work' ? 0 : 1) - (b.cls === 'work' ? 0 : 1) || String(a.p.operator || '').localeCompare(String(b.p.operator || '')))
            .map(f => `${f.cls.toUpperCase().padEnd(8)} ${String(f.p.operator || f.p.source || '').padEnd(24).slice(0, 24)} ${String(f.p.name || '').padEnd(32).slice(0, 32)} ${f.p.status || ''}${f.p.well_count ? ` · ${f.p.well_count} wells` : ''}${f.p.new_since ? ' · NEW' : ''}`);
        const text = [`Hazard layer — site ${sid}${j.site_name ? ` (${j.site_name})` : ''} — generated ${j.generated}${hzIsStale(j) ? ' — STALE' : ''}`,
            `Ours: ${(j.operators_ours || []).join(', ') || '—'} · ${hzData.feats.length} features: ${Object.keys(by).map(k => `${k} ${by[k]}`).join(', ')}`,
            '', ...rows].join('\n');
        try { navigator.clipboard.writeText(text); showKMLToast(`Copied hazard summary (${rows.length} line${rows.length === 1 ? '' : 's'})`, 2500); }
        catch (e) { console.warn(`${TAG} hazards: clipboard write failed:`, e); showKMLToast('Clipboard write failed — see console', 3000); }
    }
    function hzRefreshNow() {
        const sid = getCurrentSiteID();
        if (!sid) { showKMLToast('Hazard layer: open a site first', 2500); return; }
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) { showKMLToast('Hazard layer: needs the GitHub PAT (AIM Controls → token)', 3500); return; }
        showKMLToast(`Hazard layer: asking GitHub to re-pull Enverus for site ${sid}…`, 2500);
        GM_xmlhttpRequest({
            method: 'POST',
            url: `${GITHUB_API_BASE}/repos/${KMLS_REPO}/actions/workflows/${HZ_WORKFLOW_FILE}/dispatches`,
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
            data: JSON.stringify({ ref: KMLS_BRANCH, inputs: { site_id: String(sid), env: IS_QA ? 'qa' : 'prod' } }),
            timeout: 20000,
            onload: (resp) => {
                if (resp.status === 204) {
                    console.log(`${TAG} hazards: refresh workflow dispatched for ${hzSiteKey(sid)}`);
                    showKMLToast('Refresh queued — the Action re-pulls Enverus and commits a new file in a few minutes. Then click "Reload file from GitHub".', 7000);
                } else if (resp.status === 403) {
                    console.warn(`${TAG} hazards: dispatch HTTP 403 — the PAT needs Actions: write on ${KMLS_REPO}`);
                    showKMLToast('GitHub refused (403): your PAT needs "Actions: read and write" on the data repo to trigger the refresh.', 7000);
                } else if (resp.status === 404) {
                    console.warn(`${TAG} hazards: dispatch HTTP 404 — workflow ${HZ_WORKFLOW_FILE} not found (or PAT lacks repo access)`);
                    showKMLToast(`GitHub 404: workflow ${HZ_WORKFLOW_FILE} not found in the data repo (or the PAT cannot see it).`, 6000);
                } else {
                    console.warn(`${TAG} hazards: dispatch HTTP ${resp.status}: ${String(resp.responseText || '').slice(0, 200)}`);
                    showKMLToast(`GitHub HTTP ${resp.status} dispatching the refresh — see console`, 5000);
                }
            },
            onerror: () => { console.warn(`${TAG} hazards: dispatch request failed`); showKMLToast('Refresh request failed (network) — see console', 4000); },
            ontimeout: () => { console.warn(`${TAG} hazards: dispatch timed out`); showKMLToast('Refresh request timed out', 4000); },
        });
    }
    function handleHazardToggle(msg) {
        const newVal = msg.value !== undefined ? msg.value : msg.enabled;
        if (toggleState[msg.toggleId] === newVal) return;   // idempotent — CP echoes from TOP + IFRAME
        toggleState[msg.toggleId] = newVal;
        if (String(msg.toggleId).indexOf('hz.win.') === 0) { hzRetier(); hzBroadcast(); }
        if (isActive) applyHazards();
    }
    function handleHazardAction(actionId) {
        if (actionId === 'hz-reload') { hzReload(); showKMLToast('Hazard layer: reloading file from GitHub…', 2000); }
        else if (actionId === 'hz-refresh') hzRefreshNow();
        else if (actionId === 'hz-copy') hzCopySummary();
    }
    // ========================================================
    // 📅 COVERAGE COLOURS (#292, v34.166) — fed by Mission Bank Tools
    // ========================================================
    // MBT reads every asset's flown history from Percepto's image tags and
    // broadcasts { assets: { id: { p: 'P1'|'P2'|'P3'|'', s: 'ok'|'due'|'over',
    // planned } } } on AIM_COVERAGE_STATE. When "Coverage colours" is on,
    // the asset RING takes the tier colour and the FILL the status colour
    // (overdue pulses; planned-this-week = dashed ring). Stored per siteKey
    // in this script's own GM (per-script storage) so a reload still paints.
    const COV_CHANNEL_NAME = 'AIM_COVERAGE_STATE';
    const COV_STORE_KEY = 'aim-cov-store';
    const COV_STYLE_ID = 'aim-cov-style';
    const COV_LEGEND_ID = 'aim-cov-legend';
    let covChannel = null;
    let covStore = null;            // { [siteKey]: { at, day, assets } }
    const covLive = {};             // v34.167: siteKeys that received data in THIS page session — paint only those (no paint-on-reload)
    function covStoreGet() {
        if (covStore) return covStore;
        const o = gmGet(COV_STORE_KEY, {});
        covStore = (o && typeof o === 'object') ? o : {};
        return covStore;
    }
    function covCurrent() {
        const sid = getCurrentSiteID(); if (!sid) return null;
        const key = envSiteKey(sid);
        if (!covLive[key]) return null;
        const b = covStoreGet()[key];
        return (b && b.assets) ? b : null;
    }
    function covFor(assetId) {
        const b = covCurrent(); if (!b || assetId == null) return null;
        return b.assets[assetId] || b.assets[String(assetId)] || null;
    }
    function covChannelGet() {
        if (covChannel) return covChannel;
        try {
            covChannel = new BroadcastChannel(COV_CHANNEL_NAME);
            covChannel.onmessage = (ev) => {
                const msg = (ev && ev.data) || {};
                if (msg.type === 'COVERAGE_PAINT' && msg.siteKey) {   // v34.168: the panel's 🎨 Map toggle
                    covLive[msg.siteKey] = !!msg.on;
                    assetRulesRev++;
                    if (rendersInThisFrame()) { try { runUpdate(); } catch (e) { console.warn(`${TAG} coverage: repaint failed`, e); } }
                    return;
                }
                if (msg.type !== 'COVERAGE' || !msg.siteKey || !msg.assets) return;
                const store = covStoreGet();
                const prev = store[msg.siteKey];
                const first = !covLive[msg.siteKey];
                covLive[msg.siteKey] = true;
                if (!first && prev && prev.at === msg.at && Object.keys(prev.assets || {}).length === Object.keys(msg.assets).length) return;   // same payload echoed from another frame
                store[msg.siteKey] = { at: msg.at || Date.now(), day: msg.day || '', assets: msg.assets };
                const keys = Object.keys(store);
                if (keys.length > 12) keys.sort((a, b) => (store[a].at || 0) - (store[b].at || 0)).slice(0, keys.length - 12).forEach(k => { delete store[k]; });
                try { gmSet(COV_STORE_KEY, store); } catch (e) { console.warn(`${TAG} coverage: persist failed`, e); }
                assetRulesRev++;   // repaint key — the path→asset memo is untouched (identity, not colour)
                if (rendersInThisFrame()) { try { runUpdate(); } catch (e) { console.warn(`${TAG} coverage: repaint failed`, e); } }
            };
        } catch (e) { console.warn(`${TAG} coverage: channel unavailable:`, e); }
        return covChannel;
    }
    function covEnsureStyle() {
        if (document.getElementById(COV_STYLE_ID)) return;
        const st = document.createElement('style');
        st.id = COV_STYLE_ID;
        st.textContent = `@keyframes aim-cov-pulse { 0% { fill-opacity: 0.55; } 50% { fill-opacity: 0.15; } 100% { fill-opacity: 0.55; } }
            path[data-aim-cov-over="1"] { animation: aim-cov-pulse 1.4s ease-in-out infinite; }
            #${COV_LEGEND_ID} { position: absolute; left: 10px; bottom: 28px; z-index: 1000; background: rgba(10,12,16,0.88); color: #ddd; font: 11px/1.5 'Lato','Segoe UI',sans-serif; padding: 6px 9px; border: 1px solid #333; border-radius: 5px; pointer-events: none; }
            #${COV_LEGEND_ID} b { color: #14d2dc; }
            #${COV_LEGEND_ID} i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin: 0 4px -1px 0; }`;
        (document.head || document.documentElement).appendChild(st);
    }
    function covLegendSync(on) {
        const container = document.querySelector('.leaflet-container');
        let el = document.getElementById(COV_LEGEND_ID);
        const b = on ? covCurrent() : null;
        if (!on || !b || !container || !toggleState['asset.cov-legend']) { if (el) el.remove(); return; }
        covEnsureStyle();
        if (!el) { el = document.createElement('div'); el.id = COV_LEGEND_ID; container.appendChild(el); }
        const ring = t => `<i style="border:2px solid ${toggleState['asset.cov-' + t.toLowerCase()] || '#888'};background:transparent"></i>${t}`;
        const fill = (s, l) => `<i style="background:${toggleState['asset.cov-' + s] || '#888'}"></i>${l}`;
        const html = `<b>📅 Coverage</b> ${b.day ? `<span style="color:#777">${b.day}</span>` : ''}<br>ring: ${ring('P1')} ${ring('P2')} ${ring('P3')} <i style="border:2px solid ${toggleState['asset.cov-none'] || '#888'}"></i>untiered<br>fill: ${fill('ok', 'OK')} ${fill('due', 'Due')} ${fill('over', 'Overdue')} ${fill('never', 'Never flown')} <span style="color:#777">· dashed = planned this week</span>`;
        if (el.innerHTML !== html) el.innerHTML = html;
    }

    hzChannelGet();
    covChannelGet();

    function buildRegistrationToggles() {
        const rrcExtra = buildRrcOperatorToggles();
        const base = !rrcExtra.length ? TOGGLES : TOGGLES.map(cat => {
            if (cat && cat.id === 'rrc-cat' && rrcExtra.length) return { ...cat, children: [...cat.children, ...rrcExtra] };
            return cat;
        });
        return [...base, buildFleetKmlToggles()];   // v34.140: dynamic 🌐 Fleet KML category
    }

    // GM storage helpers. Returns def if GM is unavailable (script grants
    // may not have been re-confirmed by the user after an update).
    function gmGet(key, def) {
        try { if (typeof GM_getValue === 'function') return GM_getValue(key, def); } catch (e) {}
        return def;
    }
    function gmSet(key, value) {
        try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (e) {}
    }

    // Reaches into page context (via unsafeWindow) and patches L.Map.initialize
    // so every map created from this point on registers itself onto its
    // container. Idempotent. Once patched, getLeafletMap() can read the map
    // off the .leaflet-container DOM element.
    //
    // If a map already exists when we patch, we won't capture it via this
    // hook — getLeafletMap() also tries a couple of fallback access patterns
    // for that case.
    function patchLeafletMap() {
        if (leafletPatched) return true;
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { return false; }
        if (!L || !L.Map || !L.Map.prototype) return false;
        try {
            // Patch MULTIPLE prototype methods so we capture the map reference
            // for already-created maps too — not just freshly-constructed ones.
            // Diagnosed 2026-05-20: in stuck-state recovery, Percepto's map was
            // already initialized before our `initialize` patch took effect, and
            // the map instance was unreachable from the DOM (likely held in a
            // WeakMap / closure). Hooking commonly-called methods like
            // `getPane`, `addLayer`, `invalidateSize` etc. means the next time
            // Percepto does ANY map operation, we capture `this` and stash it
            // on the container as `__aim_map__`.
            const methodsToHook = ['initialize', 'getPane', 'addLayer', 'invalidateSize', 'setView', 'panTo', '_animateZoom'];
            methodsToHook.forEach(method => {
                if (typeof L.Map.prototype[method] !== 'function') return;
                const orig = L.Map.prototype[method];
                L.Map.prototype[method] = function(...args) {
                    try {
                        if (this && this._container && !this._container.__aim_map__) {
                            this._container.__aim_map__ = this;
                        }
                    } catch (e) {}
                    return orig.apply(this, args);
                };
            });
            leafletPatched = true;
            console.log(`${TAG} patched L.Map prototype methods (${methodsToHook.length} hooks)`);
            return true;
        } catch (e) {
            console.warn(`${TAG} L.Map patch failed:`, e);
            return false;
        }
    }

    // Returns the Leaflet map instance or null. Tries (in order):
    //   1. Cached ref (validated still in DOM)
    //   2. Container .__aim_map__ from our prototype patch
    //   3. Container _leaflet_map (set by some Leaflet wrappers)
    //   4. Walks own properties of the container for one with the FULL map API
    //   5. Walks ALL .leaflet-container nodes (covers iframe / multi-map cases)
    //
    // The walk requires multiple methods to avoid latching onto a stripped
    // Leaflet helper that has e.g. latLngToLayerPoint but not distance().
    function looksLikeLeafletMap(v) {
        return v && typeof v === 'object'
            && typeof v.latLngToLayerPoint === 'function'
            && typeof v.latLngToContainerPoint === 'function'
            && typeof v.layerPointToLatLng === 'function'
            && typeof v.distance === 'function'
            && typeof v.getContainer === 'function';
    }

    function getLeafletMap() {
        if (leafletMapRef && leafletMapRef._container && document.body.contains(leafletMapRef._container)) {
            return leafletMapRef;
        }
        leafletMapRef = null;
        const containers = document.querySelectorAll('.leaflet-container');
        for (const container of containers) {
            const candidates = [container.__aim_map__, container._leaflet_map, container._leaflet];
            for (const c of candidates) {
                if (looksLikeLeafletMap(c)) { leafletMapRef = c; return c; }
            }
            // Enumerable property iteration (covers most cases)
            for (const k in container) {
                try {
                    const v = container[k];
                    if (looksLikeLeafletMap(v)) {
                        console.log(`${TAG} captured Leaflet map via container.${k}`);
                        leafletMapRef = v; return v;
                    }
                } catch (e) {}
            }
            // Non-enumerable property iteration (fallback — diagnosed
            // 2026-05-20 stuck state had no enumerable map-like prop)
            try {
                for (const k of Object.getOwnPropertyNames(container)) {
                    try {
                        const v = container[k];
                        if (looksLikeLeafletMap(v)) {
                            console.log(`${TAG} captured Leaflet map via non-enumerable container.${k}`);
                            leafletMapRef = v; return v;
                        }
                    } catch (e) {}
                }
            } catch (e) {}
        }
        // v34.121 — Data View (legacy Angular app): the map is NEVER on the
        // container's props there; it lives on $rootScope.current_map.
        // Guarded on a container existing in THIS document so the SS top
        // frame (Angular shell, but map in iframe → no container here)
        // can't latch onto a stale reference.
        try {
            // unsafeWindow, not window — page globals aren't guaranteed to be
            // visible through the sandbox proxy (same rule as unsafeWindow.L).
            const w = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
            const ng = w.angular;
            if (ng && containers.length && typeof ng.element === 'function') {
                const scope = ng.element(containers[0]).scope();
                const root = scope && scope.$root;
                if (root && looksLikeLeafletMap(root.current_map)) {
                    console.log(`${TAG} captured Leaflet map via angular $rootScope.current_map (Data View)`);
                    leafletMapRef = root.current_map;
                    return leafletMapRef;
                }
            }
        } catch (e) { /* not an angular-managed page — fall through */ }
        return null;
    }

    // Fetches the KML for the current site (or a passed-in siteID) using
    // GM_xmlhttpRequest with the user's PAT. Result is parsed and stored
    // in kmlFeatures[siteID]; if successful, schedules a runUpdate so the
    // new shielding renders without waiting for the next mutation.
    //
    // Caching: parsed features are persisted via GM storage so subsequent
    // page loads start from cache. The network fetch still runs in the
    // background and refreshes the cache on success.
    // Fetches every KML type (distro/trans/route) for a site (parallel requests).
    // No-op for any type already loaded, in flight, or known-missing — unless
    // `force` is true (used after a token change or manual refresh).
    function fetchKMLForSite(siteID, force) {
        if (!siteID) return;
        KML_TYPES.forEach(type => fetchOneKML(siteID, type, force));
    }

    function fetchOneKML(siteID, type, force) {
        const key = kmlKey(siteID, type);
        if (kmlFetching.has(key)) return;
        if (kmlMissing.has(key) && !force) return;
        if (kmlFeatures[key] && !force) return;

        // Try cache first so we render immediately while the network fetch runs.
        // v34.53: removed the CDN_FRESHNESS_WINDOW_MS skip — no longer
        // needed now that we fetch via api.github.com (always fresh,
        // not cached at the GitHub CDN). Always do the network fetch
        // so coworkers' changes propagate as soon as they happen.
        if (!kmlFeatures[key]) {
            const cached = gmGet(KML_CACHE_PREFIX + gmEnvKey(key), null);
            if (cached && Array.isArray(cached.features)) {
                kmlFeatures[key] = cached.features;
                if (cached.path) kmlResolvedPath[key] = cached.path;
                console.log(`${TAG} KML ${key} loaded from cache (${cached.features.length} features, path: ${cached.path || '?'})`);
            }
        }

        // In-memory cache from TOKEN_VALUE broadcast, falling back to our own
        // GM storage (per-script — only useful if we wrote it ourselves).
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) {
            if (!warnedNoToken) {
                warnedNoToken = true;
                console.warn(`${TAG} no GitHub token cached yet — waiting for TOKEN_VALUE from control panel (will auto-retry when it arrives)`);
                if (controlChannel) controlChannel.postMessage({ type: 'REQUEST_TOKEN' });
            }
            return;
        }
        warnedNoToken = false;
        if (typeof GM_xmlhttpRequest !== 'function') {
            console.warn(`${TAG} GM_xmlhttpRequest unavailable — script grants may need re-approval after update`);
            return;
        }

        kmlFetching.add(key);

        // Multi-candidate filename fallback. GitHub raw URLs are case-
        // sensitive and we accept either .kml or .kmz. Try lowercase first
        // (matches the 1595/1597 convention) and capitalize-first as a
        // forgiveness layer; .kml before .kmz since plain XML is cheaper
        // than unzipping. First successful 200 wins; resolved filename is
        // tracked in kmlResolvedPath[key] so commits/splits hit the same
        // file the fetch resolved.
        const cap = type.charAt(0).toUpperCase() + type.slice(1);
        const base = kmlSiteBase(siteID);   // env-aware: QA = qa-<id> unless qa-prod-kmls
        const candidates = [
            { name: `${base}-${type}.kml`, ext: 'kml' },
            { name: `${base}-${cap}.kml`, ext: 'kml' },
            { name: `${base}-${type}.kmz`, ext: 'kmz' },
            { name: `${base}-${cap}.kmz`, ext: 'kmz' },
        ];

        // v34.53: fetch via api.github.com Contents endpoint instead of
        // raw.githubusercontent.com. The raw CDN has a ~5min cache that
        // ignored cache-buster query strings, causing stale content to
        // overwrite local cache after a commit. api.github.com returns
        // fresh content every time. Rate limit: 5000/hr per PAT —
        // realistic team usage is ~200-300/day, no concern.
        //
        // Response is JSON: { content: base64string, encoding: 'base64',
        // sha, size, ... }. We decode .content to get the raw bytes,
        // then either parse XML (for .kml) or feed to JSZip (for .kmz).
        const tryFetch = (i) => {
            if (i >= candidates.length) {
                kmlFetching.delete(key);
                kmlMissing.add(key);
                console.log(`${TAG} no ${type} KML for site ${siteID} — none of: ${candidates.map(c => c.name).join(', ')}`);
                return;
            }
            const c = candidates[i];
            const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(c.name)}?ref=${KMLS_BRANCH}`;
            const opts = {
                method: 'GET',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                },
                timeout: 15000,
                onload: (resp) => {
                    if (resp.status === 200) {
                        let json;
                        try { json = JSON.parse(resp.responseText); }
                        catch (e) {
                            kmlFetching.delete(key);
                            console.error(`${TAG} ${type} KML parse-JSON failed for ${c.name}:`, e);
                            return;
                        }
                        const b64 = (json && json.content) ? String(json.content).replace(/\s/g, '') : '';
                        if (!b64) {
                            kmlFetching.delete(key);
                            console.warn(`${TAG} ${type} KML response missing .content for ${c.name}`);
                            return;
                        }
                        kmlResolvedPath[key] = c.name;
                        if (c.ext === 'kmz') {
                            // Decode base64 → ArrayBuffer for JSZip.
                            let bin;
                            try { bin = atob(b64); }
                            catch (e) {
                                kmlFetching.delete(key);
                                console.error(`${TAG} KMZ atob failed for ${c.name}:`, e);
                                return;
                            }
                            const buf = new Uint8Array(bin.length);
                            for (let j = 0; j < bin.length; j++) buf[j] = bin.charCodeAt(j);
                            parseKMZAndStore(buf.buffer, key, siteID, type, c.name);
                        } else {
                            kmlFetching.delete(key);
                            let xmlText;
                            try {
                                // Decode base64 → UTF-8 text. atob gives a binary
                                // string; TextDecoder converts to proper UTF-8.
                                const bin = atob(b64);
                                const buf = new Uint8Array(bin.length);
                                for (let j = 0; j < bin.length; j++) buf[j] = bin.charCodeAt(j);
                                xmlText = new TextDecoder('utf-8').decode(buf);
                            } catch (e) {
                                console.error(`${TAG} KML atob/decode failed for ${c.name}:`, e);
                                return;
                            }
                            try {
                                const features = parseKML(xmlText);
                                kmlFeatures[key] = features;
                                gmSet(KML_CACHE_PREFIX + gmEnvKey(key), { features, at: Date.now(), path: c.name });
                                console.log(`${TAG} ${type} KML for site ${siteID} loaded (${features.length} features, source: ${c.name})`);
                                // v34.54: drop any stale commitOps entries from GM
                                // storage whose pmIdx no longer references a real
                                // line. Prevents the next commit from silently
                                // no-op'ing on a stale mark from a previous session.
                                const pruned = pruneStaleOps(siteID, type);
                                if (pruned.dropped > 0) {
                                    showKMLToast(`Dropped ${pruned.dropped} stale pending ${type} mark${pruned.dropped === 1 ? '' : 's'} on load (line${pruned.dropped === 1 ? '' : 's'} no longer exist${pruned.dropped === 1 ? 's' : ''}).`, 6000);
                                }
                                if (isActive) runUpdate();
                            } catch (e) {
                                console.error(`${TAG} KML parse failed for ${key}:`, e);
                            }
                        }
                    } else if (resp.status === 404) {
                        // Quiet on intermediate 404s; only log the final one.
                        tryFetch(i + 1);
                    } else if (resp.status === 401 || resp.status === 403) {
                        kmlFetching.delete(key);
                        console.warn(`${TAG} ${type} KML fetch denied (${resp.status}) — check your PAT in AIM Controls`);
                    } else {
                        kmlFetching.delete(key);
                        console.warn(`${TAG} ${type} KML fetch HTTP ${resp.status} (candidate ${c.name})`);
                    }
                },
                onerror: () => {
                    kmlFetching.delete(key);
                    console.warn(`${TAG} ${type} KML fetch network error (candidate ${c.name})`);
                },
                ontimeout: () => {
                    kmlFetching.delete(key);
                    console.warn(`${TAG} ${type} KML fetch timed out (candidate ${c.name})`);
                },
            };
            console.log(`${TAG} fetching ${type} KML for site ${siteID} — trying ${c.name} via api.github.com`);
            try {
                GM_xmlhttpRequest(opts);
            } catch (e) {
                kmlFetching.delete(key);
                console.error(`${TAG} ${type} KML fetch threw on ${c.name}:`, e);
            }
        };

        tryFetch(0);
    }

    // Parses an in-memory KMZ ArrayBuffer (ZIP containing .kml + optional
    // resource files) using JSZip. Picks doc.kml when present, else the
    // first .kml entry. Result flows through parseKML() like a plain
    // .kml fetch.
    function parseKMZAndStore(arrayBuffer, key, siteID, type, sourceName) {
        const Z = (typeof JSZip !== 'undefined') ? JSZip
            : (typeof unsafeWindow !== 'undefined' && unsafeWindow.JSZip) ? unsafeWindow.JSZip
            : (typeof window !== 'undefined' && window.JSZip) ? window.JSZip
            : null;
        if (!Z) {
            kmlFetching.delete(key);
            console.error(`${TAG} JSZip not loaded — cannot parse KMZ ${sourceName}. Reload the page; if the issue persists, check Tampermonkey grants on this script.`);
            return;
        }
        Z.loadAsync(arrayBuffer).then(zip => {
            const kmlEntries = Object.values(zip.files).filter(f => /\.kml$/i.test(f.name) && !f.dir);
            if (!kmlEntries.length) {
                throw new Error('KMZ contains no .kml file');
            }
            const doc = kmlEntries.find(f => /(^|\/)doc\.kml$/i.test(f.name)) || kmlEntries[0];
            return doc.async('string').then(text => {
                const features = parseKML(text);
                kmlFeatures[key] = features;
                gmSet(KML_CACHE_PREFIX + gmEnvKey(key), { features, at: Date.now(), path: sourceName });
                console.log(`${TAG} ${type} KMZ for site ${siteID} loaded (${features.length} features, source: ${sourceName}, entry: ${doc.name})`);
                kmlFetching.delete(key);
                if (isActive) runUpdate();
            });
        }).catch(e => {
            kmlFetching.delete(key);
            console.error(`${TAG} KMZ unzip/parse failed for ${sourceName}:`, e);
        });
    }

    // KML parser. Walks every <Placemark> and extracts either a LineString
    // or a Polygon (outerBoundaryIs/LinearRing). Coordinates are KML-format
    // "lng,lat[,alt] lng,lat[,alt] …" — note lng comes first.
    //
    // Each feature carries `pmIdx` (the placemark's 0-based position in the
    // file) and `visible` (from <visibility>, KML defaults to 1). These let
    // E1 hide/show actions reference the right placemark when committing
    // back to GitHub. A single placemark with MultiGeometry can produce
    // multiple features that share the same pmIdx — hide acts on ALL of
    // them, which is the intended behavior.
    //
    // Returns: [{ type: 'line'|'polygon', coords: [{lat, lng}, ...], pmIdx, visible }, ...]
    function parseKML(xmlText) {
        const out = [];
        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (doc.querySelector('parsererror')) {
            throw new Error('KML XML parse error');
        }
        const parseCoords = (text) => {
            const pts = [];
            if (!text) return pts;
            text.trim().split(/\s+/).forEach(triplet => {
                const parts = triplet.split(',');
                if (parts.length < 2) return;
                const lng = parseFloat(parts[0]);
                const lat = parseFloat(parts[1]);
                if (isFinite(lat) && isFinite(lng)) pts.push({ lat, lng });
            });
            return pts;
        };
        const placemarks = doc.querySelectorAll('Placemark');
        placemarks.forEach((pm, pmIdx) => {
            // KML spec: <visibility> default is 1. Only "0" hides.
            // :scope avoids matching nested <visibility> inside a Style.
            let visible = true;
            const visEl = pm.querySelector(':scope > visibility');
            if (visEl && visEl.textContent.trim() === '0') visible = false;
            // v34.128: carry the placemark <name> so consumers (Route
            // Converter) can name created entities after the route.
            let name = '';
            const nameEl = pm.querySelector(':scope > name');
            if (nameEl) name = (nameEl.textContent || '').trim();
            pm.querySelectorAll('LineString > coordinates').forEach(c => {
                const coords = parseCoords(c.textContent);
                if (coords.length >= 2) out.push({ type: 'line', coords, pmIdx, visible, name });
            });
            pm.querySelectorAll('Polygon > outerBoundaryIs > LinearRing > coordinates').forEach(c => {
                const coords = parseCoords(c.textContent);
                if (coords.length >= 3) out.push({ type: 'polygon', coords, pmIdx, visible, name });
            });
        });
        return out;
    }

    // ============================================================
    // KML EDITING (E1 — hide/show)
    //
    // Pending changes are persisted per-site, per-type in GM storage so a
    // refresh doesn't lose mid-session edits. Format: object keyed by
    // placemark index, value is the DESIRED final visibility (boolean).
    // An entry only exists when desired ≠ file state — if the user toggles
    // a line back to its file state, the entry is deleted, NOT set to its
    // current visibility.
    //
    //   { "5": false, "12": true }
    //     ^ placemark 5 should end up hidden in the committed file
    //                      ^ placemark 12 should end up visible
    //
    // Commit flow (per type):
    //   1. GET /repos/.../contents/<siteID>-<type>.kml via Contents API
    //      — returns content (base64) + sha
    //   2. Parse XML, walk placemarks, apply each pending entry
    //      (insert <visibility>0/1</visibility> as child of Placemark)
    //   3. PUT with { message, content (base64), sha }
    //      — GitHub returns 409 if sha is stale (someone else pushed first)
    //   4. On 200: clear pending for that type + force-refetch
    //   5. On 409: leave pending intact, warn user
    // ============================================================

    function pendingKey(siteID, type) {
        return `${KML_PENDING_PREFIX}${envSiteKey(siteID)}-${type}`;
    }

    function getPending(siteID, type) {
        if (!siteID) return {};
        const v = gmGet(pendingKey(siteID, type), null);
        return (v && typeof v === 'object') ? v : {};
    }

    function setPending(siteID, type, obj) {
        if (!siteID) return;
        gmSet(pendingKey(siteID, type), obj || {});
    }

    function pendingCount(siteID, type) {
        return Object.keys(getPending(siteID, type)).length;
    }

    // Combine the file's stored visibility with any pending override. Used
    // by the renderer to decide visible vs ghost-render vs skip, and by the
    // right-click menu to know which action label to show ("Hide" vs "Unhide").
    function effectiveVisible(siteID, type, pmIdx, fileVisible) {
        const p = getPending(siteID, type);
        const key = String(pmIdx);
        return Object.prototype.hasOwnProperty.call(p, key) ? !!p[key] : !!fileVisible;
    }

    // User chose Hide/Unhide on a placemark. Update pending so the desired
    // state matches what the user just asked for; clear the pending entry
    // if that state matches the file's stored visibility (no-op edit).
    function setDesiredVisibility(siteID, type, pmIdx, fileVisible, desiredVisible) {
        const p = getPending(siteID, type);
        const key = String(pmIdx);
        if (!!desiredVisible === !!fileVisible) {
            delete p[key];
        } else {
            p[key] = !!desiredVisible;
        }
        setPending(siteID, type, p);
    }

    // "Clear all my hides for this site" button handler. Resets local
    // pending state for one category to empty + re-renders so any
    // hidden lines come back. Local-only — no GitHub roundtrip.
    function clearLocalHides(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const before = pendingCount(siteID, type);
        if (before === 0) {
            showKMLToast(`No local ${type} hides to clear.`, 2500);
            return;
        }
        setPending(siteID, type, {});
        showKMLToast(`Cleared ${before} local ${type} hide${before === 1 ? '' : 's'}.`, 3500);
        if (isActive) runUpdate();
    }

    // "Unhide all file-hidden lines" — durable workaround for broken KML
    // exports (e.g. site 1598-distro.kml shipped with <visibility>0</>
    // on every placemark, a Google Earth export artifact). Walks the
    // parsed features for one category, finds every placemark with
    // file-visibility=false, sets a pending override = true so they
    // render. Local-only (no GitHub roundtrip) — matches the existing
    // hide/show pattern. Idempotent: re-running does nothing if there
    // are no file-hidden lines left to flip.
    function unhideAllFileHidden(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const key = `${siteID}|${type}`;
        const features = kmlFeatures[key];
        if (!features || features.length === 0) {
            showKMLToast(`No ${type} KML loaded yet.`, 3000);
            return;
        }
        // Collect unique placemark indices where the file says visible=false.
        // Multiple features can share a pmIdx (a MultiGeometry placemark);
        // we only need one entry per pmIdx in pending.
        const fileHiddenIdx = new Set();
        features.forEach(f => {
            if (f.visible === false && f.pmIdx != null) fileHiddenIdx.add(f.pmIdx);
        });
        if (fileHiddenIdx.size === 0) {
            showKMLToast(`No file-hidden ${type} lines on this site.`, 3000);
            return;
        }
        const p = getPending(siteID, type);
        let flipped = 0;
        fileHiddenIdx.forEach(pmIdx => {
            const k = String(pmIdx);
            // If already overridden to visible, leave it. Otherwise set to true.
            if (p[k] !== true) {
                p[k] = true;
                flipped++;
            }
        });
        setPending(siteID, type, p);
        showKMLToast(`Unhid ${flipped} file-hidden ${type} line${flipped === 1 ? '' : 's'} (local override).`, 4000);
        if (isActive) runUpdate();
    }

    // ============================================================
    // Commit-bound ops state (E2 delete, E3 modify, E4 add)
    //
    // SEPARATE store from getPending() — those are LOCAL HIDES,
    // never commit. The schema here is richer because each op has
    // its own payload:
    //
    //   {
    //     ops:   { <pmIdx>: { op:'delete' }
    //              <pmIdx>: { op:'modify', coords:[[lng,lat,alt?],...] } },
    //     added: [ { name, coords:[[lng,lat,alt?],...] }, ... ]
    //   }
    //
    // Lines marked here are NOT hidden from the user — they render
    // with op-specific visual treatment (red strikethrough for
    // delete, yellow for modify, green for added) so the user can
    // see what they're about to commit.
    // ============================================================
    function commitOpsKey(siteID, type) {
        return `${KML_COMMIT_OPS_PREFIX}${envSiteKey(siteID)}-${type}`;
    }

    function emptyCommitOps() { return { ops: {}, added: [] }; }

    function getCommitOps(siteID, type) {
        if (!siteID) return emptyCommitOps();
        const v = gmGet(commitOpsKey(siteID, type), null);
        if (!v || typeof v !== 'object') return emptyCommitOps();
        return {
            ops: (v.ops && typeof v.ops === 'object') ? v.ops : {},
            added: Array.isArray(v.added) ? v.added : [],
        };
    }

    function setCommitOps(siteID, type, obj) {
        if (!siteID) return;
        gmSet(commitOpsKey(siteID, type), obj || emptyCommitOps());
        // Notify Power Line Editor so its dirty-count badge stays current.
        // Wrapped in try/catch because broadcastPowerLineStatus is hoisted
        // but the channel may not be set up yet during very early calls.
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    function commitOpsCount(siteID, type) {
        const co = getCommitOps(siteID, type);
        return Object.keys(co.ops).length + co.added.length;
    }

    function summarizeCommitOps(co) {
        const deleteCount = Object.values(co.ops).filter(o => o.op === 'delete').length;
        const modifyCount = Object.values(co.ops).filter(o => o.op === 'modify').length;
        const addCount = co.added.length;
        const parts = [];
        if (deleteCount) parts.push(`${deleteCount} delete${deleteCount === 1 ? '' : 's'}`);
        if (modifyCount) parts.push(`${modifyCount} modif${modifyCount === 1 ? 'ication' : 'ications'}`);
        if (addCount) parts.push(`${addCount} new line${addCount === 1 ? '' : 's'}`);
        return { parts, text: parts.join(' · '), total: deleteCount + modifyCount + addCount };
    }

    function getOpForPlacemark(siteID, type, pmIdx) {
        const co = getCommitOps(siteID, type);
        return co.ops[String(pmIdx)] || null;
    }

    // Returns the coords array the renderer + commit pipeline should use
    // for a given placemark. Priority order:
    //   1. Active vertex-edit session (live drag → instant feedback)
    //   2. Previously-saved modify op (still pending commit)
    //   3. Original file coords (default)
    // Output is always [{lat,lng}, ...] (Leaflet-friendly internal format).
    function effectiveCoordsForFeature(siteID, type, pmIdx, originalCoords) {
        if (vertexEditState && vertexEditState.type === type && vertexEditState.pmIdx === pmIdx) {
            return vertexEditState.currentCoords;
        }
        const op = getOpForPlacemark(siteID, type, pmIdx);
        if (op && op.op === 'modify' && Array.isArray(op.coords)) {
            return op.coords.map(c => ({ lat: c[1], lng: c[0] }));
        }
        return originalCoords;
    }

    // ============================================================
    // Vertex edit session state (E3)
    //
    // Only one line can be vertex-edited at a time across both types.
    // Active shape:
    //   { type, pmIdx,
    //     originalCoords: [{lat,lng}, ...],   // snapshot at entry
    //     currentCoords:  [{lat,lng}, ...],   // mutated by drag
    //     handles:        [L.Marker, ...],    // one per vertex
    //     toolbarEl:      HTMLDivElement }    // floating Save/Discard
    // ============================================================
    let vertexEditState = null;

    // ============================================================
    // Draw new line session state (E4)
    //
    // Click-to-add-vertex mode. Only one drawing session at a time.
    // Active shape:
    //   { type,
    //     coords: [[lng,lat], ...],           // KML order — append on click
    //     clickHandler, escHandler,           // for cleanup on exit
    //     toolbarEl: HTMLDivElement }
    // ============================================================
    let drawingState = null;

    // ============================================================
    // Snap-to-vertex (Phase 3b, v34.63)
    //
    // While dragging a vertex (in vertex-edit) or clicking to place a
    // vertex (in draw mode), if the candidate position is within
    // SNAP_TOLERANCE_PX of an EXISTING power-line vertex (any type,
    // file or pending-add, EXCEPT the line being edited / drawn),
    // override to that vertex's exact coord and show a yellow ring
    // marker at the snap target so the user knows it's locked in.
    //
    // Cleared on dragend / click / exit / explicit clearSnapIndicator.
    // ============================================================
    const SNAP_TOLERANCE_PX = 10;
    let snapIndicator = null;

    // ============================================================
    // REAL flight-path vertices (v34.130) — snap targets for ROUTE
    // draw/edit. A route path is a future FP: starting or ending it
    // EXACTLY on an existing FP vertex is what lets the Route
    // Converter connect/extend that flight path. Fetched from
    // Percepto's own /map_objects/ endpoint (cookie auth, origin-
    // relative so QA stays on QA), cached per site with a 60 s TTL
    // so freshly saved FPs show up on the next draw session.
    // ============================================================
    let realFpVerts = { siteID: null, verts: [], ffzRings: [], fetchedAt: 0, loading: false };
    function ensureRealFpVerts(siteID) {
        if (!siteID) return;
        if (realFpVerts.siteID === siteID
            && (realFpVerts.loading || (Date.now() - realFpVerts.fetchedAt) < 60000)) return;
        realFpVerts = {
            siteID,
            verts: realFpVerts.siteID === siteID ? realFpVerts.verts : [],
            ffzRings: realFpVerts.siteID === siteID ? realFpVerts.ffzRings : [],
            fetchedAt: 0, loading: true,
        };
        fetch(`/map_objects/?getPoiMapObjectsAsList=true&site_id=${encodeURIComponent(siteID)}`, { credentials: 'same-origin' })
            .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
            .then(data => {
                if (!Array.isArray(data)) throw new Error('response not an array');
                const verts = [];
                const seen = new Set();
                // v34.133: also collect real FFZ rings — the true FP↔FFZ
                // relationship is an FP endpoint ON an FFZ EDGE, so route
                // drawing snaps to those edges too.
                const ffzRings = [];
                data.forEach(e => {
                    if (!e) return;
                    if (e.type === 15 && Array.isArray(e.arcs)) {
                        e.arcs.forEach(a => {
                            [a && a.point_a, a && a.point_b].forEach(p => {
                                if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return;
                                const k = `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
                                if (seen.has(k)) return;
                                seen.add(k);
                                verts.push({ lat: p.lat, lng: p.lng });
                            });
                        });
                    } else if (e.type === 16 && Array.isArray(e.coords) && e.coords.length >= 3) {
                        ffzRings.push(e.coords
                            .filter(c => c && Number.isFinite(c.lat) && Number.isFinite(c.lng))
                            .map(c => ({ lat: c.lat, lng: c.lng })));
                    }
                });
                realFpVerts = { siteID, verts, ffzRings, fetchedAt: Date.now(), loading: false };
                console.log(`${TAG} loaded ${verts.length} real FP vertices + ${ffzRings.length} FFZ rings for route snapping (site ${siteID})`);
            })
            .catch(e => {
                realFpVerts.loading = false;
                console.warn(`${TAG} real FP/FFZ fetch failed (route snap will use KML lines only):`, e);
            });
    }

    function clearSnapIndicator() {
        if (!snapIndicator) return;
        try { snapIndicator.remove(); } catch (e) {}
        snapIndicator = null;
    }

    function showSnapIndicator(map, latlng) {
        if (!map || !latlng) return;
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { return; }
        if (!L || typeof L.marker !== 'function' || typeof L.divIcon !== 'function') return;
        clearSnapIndicator();
        // v34.65: darker, more saturated purple (#9333ea, Tailwind
        // purple-600) for stronger contrast against satellite + cyan
        // handles. Double-layered glow uses the lighter tint for visibility.
        const icon = L.divIcon({
            html: '<div style="width:28px;height:28px;border-radius:50%;border:3px solid #9333ea;background:rgba(147,51,234,0.32);box-shadow:0 0 12px rgba(192,132,252,0.95),0 0 22px rgba(147,51,234,0.65);box-sizing:border-box;pointer-events:none"></div>',
            className: 'aim-snap-indicator',
            iconSize: [34, 34],
            iconAnchor: [17, 17],
        });
        try {
            snapIndicator = L.marker([latlng.lat, latlng.lng], { icon, interactive: false, zIndexOffset: 2000, keyboard: false });
            snapIndicator.addTo(map);
        } catch (e) {}
    }

    // Find the nearest snap target within SNAP_TOLERANCE_PX of srcLatLng.
    // Considers BOTH vertices and points along segments (perpendicular
    // foot, clamped to segment). Returns {lat,lng} or null. Vertex hits
    // win ties because the segment test excludes endpoints (t in (0,1)).
    //
    // excludeKey selects the "self" to skip:
    //   'file:<type>:<pmIdx>'    → currently-editing this file line, skip
    //   'added:<type>:<addedIdx>'→ currently-editing this pending-add line, skip
    //   'draw'                   → currently drawing a NEW line, skip its own coords
    //   null                     → no exclusion (rare)
    function findSnapCandidate(srcLatLng, excludeKey) {
        const map = getLeafletMap();
        if (!map || typeof map.latLngToContainerPoint !== 'function') return null;
        const siteID = getCurrentSiteID();
        if (!siteID) return null;
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { return null; }
        if (!L || typeof L.latLng !== 'function') return null;

        let srcPx;
        try { srcPx = map.latLngToContainerPoint(L.latLng(srcLatLng.lat, srcLatLng.lng)); }
        catch (e) { return null; }

        let best = null;
        let bestDist = SNAP_TOLERANCE_PX + 0.0001;

        // v34.131: while drawing/editing a ROUTE, snap to VERTICES ONLY —
        // no mid-segment feet. A route is a future FP, and FP connections
        // happen at exact shared waypoints; a mid-segment snap looks
        // connected but isn't.
        const activeType = drawingState ? drawingState.type
            : (vertexEditState ? vertexEditState.type : null);
        const segSnapAllowed = activeType !== 'route';

        const testVertex = (lat, lng) => {
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
            try {
                const px = map.latLngToContainerPoint(L.latLng(lat, lng));
                const d = Math.hypot(px.x - srcPx.x, px.y - srcPx.y);
                if (d < bestDist) { bestDist = d; best = { lat, lng }; }
            } catch (e) {}
        };

        // v34.66: also test point-to-segment (perpendicular foot,
        // clamped to (0,1)). Endpoints (t=0 / t=1) excluded because
        // they're vertices and testVertex already covers them — keeps
        // vertex snaps winning over segment snaps near endpoints.
        // v34.133: `force` bypasses the route vertex-only rule — used for
        // POLYGON edges (FFZ rings + route polygons), where a mid-edge
        // landing IS the real FP↔FFZ connection. Lines stay vertex-only
        // in route context.
        const testSegment = (lat1, lng1, lat2, lng2, force) => {
            if (!segSnapAllowed && !force) return;
            if (!Number.isFinite(lat1) || !Number.isFinite(lng1)) return;
            if (!Number.isFinite(lat2) || !Number.isFinite(lng2)) return;
            try {
                const pa = map.latLngToContainerPoint(L.latLng(lat1, lng1));
                const pb = map.latLngToContainerPoint(L.latLng(lat2, lng2));
                const dx = pb.x - pa.x, dy = pb.y - pa.y;
                const len2 = dx * dx + dy * dy;
                if (len2 < 1e-6) return; // degenerate — covered by vertex test
                const t = ((srcPx.x - pa.x) * dx + (srcPx.y - pa.y) * dy) / len2;
                if (t <= 0 || t >= 1) return; // foot outside segment
                const fx = pa.x + t * dx, fy = pa.y + t * dy;
                const d = Math.hypot(fx - srcPx.x, fy - srcPx.y);
                if (d < bestDist) {
                    bestDist = d;
                    const ll = map.containerPointToLatLng([fx, fy]);
                    best = { lat: ll.lat, lng: ll.lng };
                }
            } catch (e) {}
        };

        // Walk a line's coords once: hit every vertex AND every segment.
        const testLine = (coords) => {
            if (!Array.isArray(coords) || coords.length === 0) return;
            for (let i = 0; i < coords.length; i++) {
                const c = coords[i];
                const lat = Array.isArray(c) ? c[1] : (c && c.lat);
                const lng = Array.isArray(c) ? c[0] : (c && c.lng);
                testVertex(lat, lng);
                if (i < coords.length - 1) {
                    const n = coords[i + 1];
                    const nlat = Array.isArray(n) ? n[1] : (n && n.lat);
                    const nlng = Array.isArray(n) ? n[0] : (n && n.lng);
                    testSegment(lat, lng, nlat, nlng);
                }
            }
        };

        KML_TYPES.forEach((type) => {
            // v34.132: while drawing/editing a ROUTE, power-line KMLs
            // (distro/trans) are NOT snap sources — a route is a future
            // FP and should connect to FP vertices / other routes, not
            // latch onto power-line geometry it merely runs alongside.
            if (activeType === 'route' && type !== 'route') return;
            // File lines — use effective (post-modify) coords so snap
            // matches what's actually rendered.
            const features = kmlFeatures[kmlKey(siteID, type)] || [];
            features.forEach((f) => {
                if (!f) return;
                if (excludeKey === `file:${type}:${f.pmIdx}`) return;
                // Skip features marked for deletion — they're being
                // removed; snapping to them creates orphaned references.
                const co0 = getCommitOps(siteID, type);
                const op0 = co0.ops && co0.ops[String(f.pmIdx)];
                if (op0 && op0.op === 'delete') return;
                // v34.133: POLYGON edges are snap targets in route context —
                // a proposed FFZ's edge is a legit FP landing site.
                if (f.type === 'polygon') {
                    if (activeType !== 'route') return;
                    const ring = effectiveCoordsForFeature(siteID, type, f.pmIdx, f.coords);
                    for (let ri = 0; ri < ring.length; ri++) {
                        const a = ring[ri], b = ring[(ri + 1) % ring.length];
                        if (!a || !b) continue;
                        testSegment(a.lat, a.lng, b.lat, b.lng, true);
                    }
                    return;
                }
                if (f.type !== 'line') return;
                testLine(effectiveCoordsForFeature(siteID, type, f.pmIdx, f.coords));
            });
            // Pending-add (green) features.
            const co = getCommitOps(siteID, type);
            (co.added || []).forEach((added, i) => {
                if (excludeKey === `added:${type}:${i}`) return;
                if (!added || !Array.isArray(added.coords)) return;
                if (added.shape === 'polygon') {
                    if (activeType !== 'route') return;
                    const ring = added.coords.map(c => ({ lat: c[1], lng: c[0] }));
                    for (let ri = 0; ri < ring.length; ri++) {
                        const a = ring[ri], b = ring[(ri + 1) % ring.length];
                        testSegment(a.lat, a.lng, b.lat, b.lng, true);
                    }
                    return;
                }
                testLine(added.coords);
            });
        });

        // In-progress draw line — its own coords are skipped if we're
        // the one drawing (excludeKey === 'draw').
        if (drawingState && excludeKey !== 'draw') {
            testLine(drawingState.coords);
        }

        // v34.130: REAL Percepto FP vertices — only while drawing/editing
        // a ROUTE (a route path is a future FP; landing exactly on an
        // existing FP vertex lets the Route Converter connect/extend that
        // FP). (activeType computed at the top.)
        // v34.133: plus real FFZ EDGES — mid-edge is the true FP↔FFZ
        // connection (corners are technically legal but not used).
        if (activeType === 'route' && realFpVerts.siteID === siteID) {
            realFpVerts.verts.forEach(v => testVertex(v.lat, v.lng));
            (realFpVerts.ffzRings || []).forEach(ring => {
                for (let ri = 0; ri < ring.length; ri++) {
                    const a = ring[ri], b = ring[(ri + 1) % ring.length];
                    testSegment(a.lat, a.lng, b.lat, b.lng, true);
                }
            });
        }

        return best;
    }

    function markPlacemarkForDelete(siteID, type, pmIdx) {
        const co = getCommitOps(siteID, type);
        co.ops[String(pmIdx)] = { op: 'delete' };
        setCommitOps(siteID, type, co);
    }

    function unmarkPlacemarkOp(siteID, type, pmIdx) {
        const co = getCommitOps(siteID, type);
        delete co.ops[String(pmIdx)];
        setCommitOps(siteID, type, co);
    }

    // ============================================================
    // CONVERT (distro ↔ trans) + MERGE (combine segments)
    //
    // Both reduce to the existing commit-ops model — no new commit-pipeline
    // code is needed (applyCommitOpsToKML already does modify → delete →
    // append-added):
    //   convert = delete op on the source type + an `added` line on the
    //             OTHER type (cross-file; the strip's ✓ commits both because
    //             each type's dirty count > 0; a missing target KML is
    //             create-on-save'd by commitPendingOps).
    //   merge   = N delete ops + 1 `added` line, all within ONE type.
    //
    // parseKML keeps only lat/lng (drops per-vertex altitude), so both emit
    // 2D [[lng,lat],…] lines — consistent with how draw mode + modify ops
    // already store coords.
    // ============================================================
    // NOTE: convert is a distro↔trans concept (PLE's ⇄ flow only ever sends
    // those two). 'route' has no convert target — if route conversion is
    // ever wanted, convertLine needs an explicit toType, not this helper.
    function otherType(type) { return type === 'distro' ? 'trans' : 'distro'; }

    // Effective (post-modify) coords for a FILE line as KML-order
    // [[lng,lat],…]. null if the pmIdx has no line feature (polygon, or a
    // stale index after the file changed underneath us).
    function lineCoordsKmlOrder(siteID, type, pmIdx) {
        const features = kmlFeatures[kmlKey(siteID, type)] || [];
        const f = features.find(ff => ff && ff.type === 'line' && ff.pmIdx === pmIdx);
        if (!f) return null;
        const eff = effectiveCoordsForFeature(siteID, type, pmIdx, f.coords);
        if (!Array.isArray(eff) || eff.length < 2) return null;
        return eff.map(c => [c.lng, c.lat]);
    }

    // ref = { pmIdx } for a file line, or { addedIdx } for a pending-add line.
    function convertLine(fromType, ref) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const toType = otherType(fromType);

        // Pending-add (green) line → just move the entry between the two
        // added arrays; it never existed on disk so no delete op is needed.
        if (ref && Number.isFinite(ref.addedIdx)) {
            // Tear down any active edit on this added line first — the splice
            // shifts indices and a stale vertexEditState would point wrong.
            if (vertexEditState && vertexEditState.isAdded && vertexEditState.type === fromType) {
                exitVertexEdit({ save: false, silent: true });
            }
            const coFrom = getCommitOps(siteID, fromType);
            const item = coFrom.added && coFrom.added[ref.addedIdx];
            if (!item) { showKMLToast(`Pending ${fromType} line not found — may have changed.`, 4000); return; }
            coFrom.added.splice(ref.addedIdx, 1);
            setCommitOps(siteID, fromType, coFrom);
            const coTo = getCommitOps(siteID, toType);
            coTo.added.push({ name: item.name, coords: item.coords });
            setCommitOps(siteID, toType, coTo);
            showKMLToast(`Converted pending line "${item.name || '(unnamed)'}" ${fromType} → ${toType}. Commit both with ✓.`, 5500);
            if (isActive) runUpdate();
            try { broadcastPowerLineStatus(); } catch (e) {}
            return;
        }

        // File line → delete on source, add (same geometry) on target.
        const pmIdx = ref && ref.pmIdx;
        if (!Number.isFinite(pmIdx)) return;
        const coords = lineCoordsKmlOrder(siteID, fromType, pmIdx);
        if (!coords) { showKMLToast(`Couldn't read ${fromType} line #${pmIdx} geometry — convert aborted.`, 5000); return; }
        markPlacemarkForDelete(siteID, fromType, pmIdx);
        const coTo = getCommitOps(siteID, toType);
        const name = `Converted from ${fromType} #${pmIdx} (${new Date().toISOString().substring(0, 10)})`;
        coTo.added.push({ name, coords });
        setCommitOps(siteID, toType, coTo);
        const extra = kmlExistenceState(siteID, toType) === 'missing'
            ? ` (a ${toType} KML will be created on commit)` : '';
        showKMLToast(`Converting ${fromType} #${pmIdx} → ${toType}${extra}. Commit both with ✓.`, 6000);
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    // --- Merge selection state (session-only, single type, file lines only) ---
    // { type:'distro'|'trans', pms:[pmIdx,…] }
    let mergeSelection = null;

    function isMergeSelected(type, pmIdx) {
        return !!(mergeSelection && mergeSelection.type === type && mergeSelection.pms.indexOf(pmIdx) !== -1);
    }

    function clearMergeSelection(opts) {
        if (!mergeSelection) return;
        mergeSelection = null;
        if (!(opts && opts.silent) && isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    function toggleMergeSelect(type, pmIdx) {
        const siteID = getCurrentSiteID();
        if (!siteID) return;
        if (!Number.isFinite(pmIdx)) return;
        // Can't merge across types — they live in separate files.
        if (mergeSelection && mergeSelection.type !== type) {
            showKMLToast(`Merge works within ONE type. Finish or clear the ${mergeSelection.type} selection first.`, 5000);
            return;
        }
        // A line already marked for deletion can't be a merge source.
        const op = getOpForPlacemark(siteID, type, pmIdx);
        if (op && op.op === 'delete') {
            showKMLToast(`${type} #${pmIdx} is marked for deletion — unmark it before merging.`, 5000);
            return;
        }
        if (!mergeSelection) mergeSelection = { type, pms: [] };
        const i = mergeSelection.pms.indexOf(pmIdx);
        if (i === -1) mergeSelection.pms.push(pmIdx);
        else mergeSelection.pms.splice(i, 1);
        if (mergeSelection.pms.length === 0) mergeSelection = null;
        const n = mergeSelection ? mergeSelection.pms.length : 0;
        showKMLToast(
            n >= 2 ? `${n} ${type} lines selected — click ⛓✓ in the strip to merge.`
            : (n === 1 ? `1 ${type} line selected — pick at least one more connected line.` : 'Merge selection cleared.'),
            3000
        );
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    // Two [lng,lat] points within ~1 m? Snapped/split-shared endpoints are
    // byte-identical; this tolerance only forgives floating dust.
    function llClose(a, b) {
        const dLat = (a[1] - b[1]) * 111320;
        const dLng = (a[0] - b[0]) * 111320 * Math.cos(a[1] * Math.PI / 180);
        return (dLat * dLat + dLng * dLng) < 1.0; // < 1 m
    }

    // Chain segments end-to-end into one ordered polyline. Returns the merged
    // [[lng,lat],…] or null if they don't form ONE connected path (gap or
    // branch leaves a segment unattached). Reverses segments as needed and
    // dedupes the shared vertex at each join.
    function chainSegments(segs) {
        if (!segs.length) return null;
        const used = new Array(segs.length).fill(false);
        let chain = segs[0].slice();
        used[0] = true;
        let remaining = segs.length - 1;
        let progress = true;
        while (remaining > 0 && progress) {
            progress = false;
            for (let i = 0; i < segs.length; i++) {
                if (used[i]) continue;
                const s = segs[i];
                const sHead = s[0], sTail = s[s.length - 1];
                const cHead = chain[0], cTail = chain[chain.length - 1];
                if (llClose(cTail, sHead)) chain = chain.concat(s.slice(1));
                else if (llClose(cTail, sTail)) chain = chain.concat(s.slice().reverse().slice(1));
                else if (llClose(cHead, sTail)) chain = s.slice(0, -1).concat(chain);
                else if (llClose(cHead, sHead)) chain = s.slice().reverse().slice(0, -1).concat(chain);
                else continue;
                used[i] = true;
                remaining--;
                progress = true;
            }
        }
        return remaining === 0 ? chain : null;
    }

    function performMerge() {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        if (!mergeSelection || mergeSelection.pms.length < 2) {
            showKMLToast('Select at least two connected lines first.', 3500);
            return;
        }
        const type = mergeSelection.type;
        const pms = mergeSelection.pms.slice();
        const segs = [];
        for (let j = 0; j < pms.length; j++) {
            const c = lineCoordsKmlOrder(siteID, type, pms[j]);
            if (!c) { showKMLToast(`Couldn't read ${type} line #${pms[j]} — merge aborted.`, 5000); return; }
            segs.push(c);
        }
        const merged = chainSegments(segs);
        if (!merged) {
            showKMLToast(`These ${pms.length} ${type} lines don't connect end-to-end into a single line (gap or branch). Select only segments that join.`, 8000);
            return;
        }
        // Tear down any vertex edit on this type before queuing deletes.
        if (vertexEditState && vertexEditState.type === type) exitVertexEdit({ save: false, silent: true });
        const co = getCommitOps(siteID, type);
        pms.forEach(pmIdx => { co.ops[String(pmIdx)] = { op: 'delete' }; });
        const name = `Merged ${type} line (${pms.length} segments, ${new Date().toISOString().substring(0, 10)})`;
        co.added.push({ name, coords: merged });
        setCommitOps(siteID, type, co);
        clearMergeSelection({ silent: true });
        showKMLToast(`Merged ${pms.length} ${type} lines into one (${merged.length} vertices). Commit with ✓.`, 6000);
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    function clearAllCommitOps(siteID, type) {
        setCommitOps(siteID, type, emptyCommitOps());
    }

    // After ANY successful commit/split PUT, refresh local state from
    // the xmlText we just sent — NOT from a refetch.
    //
    // Why: fetchKMLForSite() pulls via raw.githubusercontent.com, which
    // has a 5-min CDN cache. Two commits in quick succession would see
    // the second refetch return the FIRST commit's content (cached),
    // so the user's second change appears to revert until the cache
    // expires. Diagnosed 2026-05-21 from a vertex-edit double-commit
    // round trip — line snapped back to the first-edit position.
    //
    // We already have the authoritative bytes (GitHub accepted them),
    // so parse them here. Other tabs / users still get the cached
    // version until edge TTL expires — that's a Percepto-wide limit
    // we can't fix from a userscript.
    function applyCommittedXmlToLocalState(siteID, type, xmlText) {
        const k = kmlKey(siteID, type);
        const beforeCount = (kmlFeatures[k] || []).length;
        try {
            const features = parseKML(xmlText);
            kmlFeatures[k] = features;
            const path = kmlResolvedPath[k] || `${kmlSiteBase(siteID)}-${type}.kml`;
            gmSet(KML_CACHE_PREFIX + gmEnvKey(k), { features, at: Date.now(), path });
            kmlMissing.delete(k);
            console.log(`${TAG} applyCommittedXmlToLocalState[${k}]: features ${beforeCount} → ${features.length}`);
            return true;
        } catch (e) {
            // Shouldn't happen — we just built this XML ourselves. Fall
            // back to forced refetch (CDN-stale risk accepted) so the
            // render at least gets SOMETHING.
            console.warn(`${TAG} post-commit local parse failed; falling back to refetch:`, e);
            delete kmlFeatures[k];
            gmSet(KML_CACHE_PREFIX + gmEnvKey(k), null);
            kmlMissing.delete(k);
            fetchKMLForSite(siteID, true);
            return false;
        }
    }

    function discardCommitOps(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const count = commitOpsCount(siteID, type);
        if (count === 0) {
            showKMLToast(`No pending ${type} commits to discard.`, 2500);
            return;
        }
        if (!confirm(`Discard ${count} pending ${type} commit${count === 1 ? '' : 's'}?\n\nNothing will be sent to GitHub.`)) return;
        // v34.56: if there's an active vertex edit OR draw mode on this
        // type, tear it down before clearing ops. Otherwise the floating
        // Save/Discard toolbar + the cyan handles would be left stranded
        // pointing at a line that no longer exists (especially bad for
        // added lines — the line itself is in commitOps.added and
        // disappears when we clear it).
        if (vertexEditState && vertexEditState.type === type) {
            exitVertexEdit({ save: false, silent: true });
        }
        if (drawingState && drawingState.type === type) {
            exitDrawMode({ silent: true });
        }
        clearAllCommitOps(siteID, type);
        showKMLToast(`Discarded ${count} pending ${type} commit${count === 1 ? '' : 's'}.`, 3500);
        if (isActive) runUpdate();
    }

    // --- KML edit UI: right-click context menu + toast ---
    const KML_CTX_MENU_ID = 'aim-kml-ctx-menu';
    const KML_TOAST_ID = 'aim-kml-toast';
    // Outside-click listener for the open menu. Tracked module-level so
    // closeKMLContextMenu always cleans it up (otherwise it'd leak across
    // open/close cycles). Set by showKMLContextMenu after a setTimeout(0)
    // to avoid catching the SAME contextmenu's mousedown.
    let kmlMenuOutsideListener = null;

    function closeKMLContextMenu() {
        const m = document.getElementById(KML_CTX_MENU_ID);
        if (m) m.remove();
        if (kmlMenuOutsideListener) {
            document.removeEventListener('mousedown', kmlMenuOutsideListener, true);
            kmlMenuOutsideListener = null;
        }
    }

    function showKMLContextMenu(x, y, type, pmIdx, isCurrentlyVisible, fileVisible) {
        closeKMLContextMenu();
        const siteID = getCurrentSiteID();
        if (!siteID) return;
        const menu = document.createElement('div');
        menu.id = KML_CTX_MENU_ID;
        menu.style.cssText = `
            position:fixed;left:${x}px;top:${y}px;z-index:99999;
            background:#1f2228;border:1px solid rgba(20,210,220,0.5);border-radius:6px;
            box-shadow:0 4px 16px rgba(0,0,0,0.5);
            padding:4px 0;min-width:180px;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;
            color:#e6e6e6;
        `;
        const header = document.createElement('div');
        header.style.cssText = 'padding:4px 12px;color:#7adfe6;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:2px';
        header.textContent = `${kmlTypeLabel(type)} · line #${pmIdx}`;
        menu.appendChild(header);

        const action = document.createElement('button');
        action.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 12px;background:transparent;border:none;color:#e6e6e6;cursor:pointer;font:inherit';
        action.onmouseenter = () => { action.style.background = 'rgba(20,210,220,0.15)'; };
        action.onmouseleave = () => { action.style.background = 'transparent'; };
        action.textContent = isCurrentlyVisible ? '🚫  Hide line (local only)' : '👁  Unhide line (local only)';
        action.onclick = (e) => {
            e.stopPropagation();
            const desired = !isCurrentlyVisible;
            setDesiredVisibility(siteID, type, pmIdx, fileVisible, desired);
            const count = pendingCount(siteID, type);
            showKMLToast(
                `${desired ? 'Unhid' : 'Hid'} ${type} line #${pmIdx}. ${count} hide${count === 1 ? '' : 's'} on this site.`,
                3500
            );
            closeKMLContextMenu();
            if (isActive) runUpdate();
        };
        menu.appendChild(action);

        // Separator before commit-bound actions so the user sees the
        // visual break between local (cheap) and commit (canonical) ops.
        const sep = document.createElement('div');
        sep.style.cssText = 'height:1px;background:rgba(255,255,255,0.08);margin:4px 0';
        menu.appendChild(sep);

        const opNow = getOpForPlacemark(siteID, type, pmIdx);
        const isMarkedDelete = opNow && opNow.op === 'delete';
        const isMarkedModify = opNow && opNow.op === 'modify';

        // Delete row — always shown. v34.65: previously hidden when
        // a modify op was pending ("revert first, then delete"), but
        // that left users stuck if they wanted to abandon their edits
        // AND delete the line. Now Mark for Deletion is always reachable;
        // when a modify is pending the action discards it and replaces
        // with the delete op (mutual exclusion is preserved — one op
        // per placemark — but the user gets there in one click).
        const deleteAction = document.createElement('button');
        deleteAction.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 12px;background:transparent;border:none;color:#ff8585;cursor:pointer;font:inherit';
        deleteAction.onmouseenter = () => { deleteAction.style.background = 'rgba(255,80,80,0.18)'; };
        deleteAction.onmouseleave = () => { deleteAction.style.background = 'transparent'; };
        if (isMarkedDelete) {
            deleteAction.textContent = '↩  Unmark for deletion';
            deleteAction.onclick = (e) => {
                e.stopPropagation();
                unmarkPlacemarkOp(siteID, type, pmIdx);
                const count = commitOpsCount(siteID, type);
                showKMLToast(`Unmarked ${type} line #${pmIdx}. ${count} pending commit${count === 1 ? '' : 's'}.`, 3500);
                closeKMLContextMenu();
                if (isActive) runUpdate();
            };
        } else if (isMarkedModify) {
            deleteAction.textContent = '🗑  Mark for deletion (discards pending edits)';
            deleteAction.onclick = (e) => {
                e.stopPropagation();
                markPlacemarkForDelete(siteID, type, pmIdx);
                const count = commitOpsCount(siteID, type);
                showKMLToast(`Marked ${type} line #${pmIdx} for deletion — your pending vertex edits were discarded. ${count} pending commit${count === 1 ? '' : 's'}.`, 6000);
                closeKMLContextMenu();
                if (isActive) runUpdate();
            };
        } else {
            deleteAction.textContent = '🗑  Mark for deletion (commits to GitHub)';
            deleteAction.onclick = (e) => {
                e.stopPropagation();
                markPlacemarkForDelete(siteID, type, pmIdx);
                const count = commitOpsCount(siteID, type);
                showKMLToast(`Marked ${type} line #${pmIdx} for deletion. ${count} pending commit${count === 1 ? '' : 's'} — review and commit from the panel.`, 5000);
                closeKMLContextMenu();
                if (isActive) runUpdate();
            };
        }
        menu.appendChild(deleteAction);

        // Vertex-edit row — hidden when marked for deletion (no point
        // editing what we're deleting). When a modify is already saved,
        // show both "Edit again" and "Revert" options.
        if (!isMarkedDelete) {
            const editVertAction = document.createElement('button');
            editVertAction.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 12px;background:transparent;border:none;color:#ffd96b;cursor:pointer;font:inherit';
            editVertAction.onmouseenter = () => { editVertAction.style.background = 'rgba(255,217,107,0.18)'; };
            editVertAction.onmouseleave = () => { editVertAction.style.background = 'transparent'; };
            editVertAction.textContent = isMarkedModify
                ? '✏️  Edit vertices again'
                : '✏️  Edit vertices (commits to GitHub)';
            editVertAction.onclick = (e) => {
                e.stopPropagation();
                closeKMLContextMenu();
                enterVertexEdit(type, pmIdx);
            };
            menu.appendChild(editVertAction);

            if (isMarkedModify) {
                const revertAction = document.createElement('button');
                revertAction.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 12px;background:transparent;border:none;color:#ffd96b;cursor:pointer;font:inherit';
                revertAction.onmouseenter = () => { revertAction.style.background = 'rgba(255,217,107,0.18)'; };
                revertAction.onmouseleave = () => { revertAction.style.background = 'transparent'; };
                revertAction.textContent = '↩  Revert vertex edits';
                revertAction.onclick = (e) => {
                    e.stopPropagation();
                    unmarkPlacemarkOp(siteID, type, pmIdx);
                    const count = commitOpsCount(siteID, type);
                    showKMLToast(`Reverted ${type} #${pmIdx} vertex edits. ${count} pending commit${count === 1 ? '' : 's'}.`, 3500);
                    closeKMLContextMenu();
                    if (isActive) runUpdate();
                };
                menu.appendChild(revertAction);
            }
        }

        document.body.appendChild(menu);
        // Reposition if off-screen to the right or bottom.
        const r = menu.getBoundingClientRect();
        if (r.right > window.innerWidth) menu.style.left = `${window.innerWidth - r.width - 4}px`;
        if (r.bottom > window.innerHeight) menu.style.top = `${window.innerHeight - r.height - 4}px`;

        // Close on outside click — registered on next tick so the same right
        // click that opened the menu doesn't also close it. Skip the close
        // when the mousedown lands INSIDE the menu (was the v34.23 bug:
        // mousedown on the action button fired in capture phase BEFORE the
        // button's click event, removing the menu and never letting the
        // click run, so action.onclick never logged).
        setTimeout(() => {
            kmlMenuOutsideListener = (e) => {
                if (menu.contains(e.target)) return;
                closeKMLContextMenu();
            };
            document.addEventListener('mousedown', kmlMenuOutsideListener, true);
        }, 0);
    }

    function showKMLToast(text, durationMs) {
        const existing = document.getElementById(KML_TOAST_ID);
        if (existing) existing.remove();
        const toast = document.createElement('div');
        toast.id = KML_TOAST_ID;
        toast.textContent = text;
        // v34.62: bottom:170px (was 80px) so the toast clears the draw
        // and vertex-edit toolbars (both at bottom:100px, ~55px tall).
        // Previously the toast stacked directly behind/over them on enter.
        toast.style.cssText = `
            position:fixed;bottom:170px;left:50%;transform:translateX(-50%);
            background:rgba(15,18,22,0.95);color:#e6e6e6;
            padding:10px 18px;border-radius:6px;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;
            z-index:99999;border:1px solid rgba(20,210,220,0.5);
            pointer-events:none;max-width:80vw;text-align:center;
            box-shadow:0 4px 16px rgba(0,0,0,0.5);
        `;
        document.body.appendChild(toast);
        setTimeout(() => { try { toast.remove(); } catch (e) {} }, durationMs || 3000);
    }

    // Single delegated contextmenu handler on window (capture phase so Leaflet
    // doesn't swallow it first). Filters for our tagged SVG paths; bails when
    // the matching type's edit-mode toggle is OFF so right-clicks on KML
    // lines still go through to Leaflet's normal behavior when not editing.
    function installKMLEditHandlers() {
        window.addEventListener('contextmenu', (e) => {
            // Skip synthetic events (e.isTrusted=false). The Altitude and
            // Ruler scripts dispatch synthetic 'contextmenu' as part of
            // Pin & Clean cleanup — those are meant for Leaflet's vertex
            // delete handler, not for us. Without this guard, dropping a
            // pin over a KML line in edit mode would pop the hide/delete
            // menu unexpectedly.
            if (!e.isTrusted) return;
            const t = e.target;
            if (!t || typeof t.getAttribute !== 'function') return;
            const path = (typeof t.closest === 'function') ? t.closest('path[data-kml-type]') : null;
            if (!path) return;
            const type = path.getAttribute('data-kml-type');
            if (!type) return;
            // v34.132: pending-add (green) lines bypass the edit-mode gate —
            // they've been ALWAYS-clickable since v34.59 precisely because
            // they're transient user-drawn lines, but the gate here still
            // dropped the right-click and let Chrome's native menu appear.
            const addedIdxStr = path.getAttribute('data-kml-added-idx');
            if (addedIdxStr === null && toggleState[`${type}.edit-mode`] !== true) return;
            const siteID = getCurrentSiteID();
            if (!siteID) return;
            if (addedIdxStr !== null) {
                const addedIdx = parseInt(addedIdxStr, 10);
                if (isNaN(addedIdx)) return;
                e.preventDefault();
                e.stopPropagation();
                showAddedLineContextMenu(e.clientX, e.clientY, type, addedIdx);
                return;
            }
            const pmIdx = parseInt(path.getAttribute('data-kml-pm-idx'), 10);
            if (isNaN(pmIdx)) return;
            e.preventDefault();
            e.stopPropagation();
            const features = kmlFeatures[kmlKey(siteID, type)] || [];
            const f = features.find(ff => ff.pmIdx === pmIdx);
            if (!f) return;
            const cur = effectiveVisible(siteID, type, pmIdx, f.visible);
            showKMLContextMenu(e.clientX, e.clientY, type, pmIdx, cur, f.visible);
        }, true);
    }

    // --- Commit pending changes to GitHub via Contents API ---
    //
    // RESERVED FOR FUTURE PHASES (E2 delete, E3 vertex edit, E4 add line).
    // E1 (current) intentionally does NOT commit hide/show to GitHub —
    // local hides are a per-user view filter, the KML stays canonical
    // ~100% of real-world infrastructure. The pipeline below
    // (commitKMLChanges → applyPendingToKML → putKMLToGitHub) is the
    // exact write-back plumbing E2/E3/E4 will use for actual KML data
    // changes, so it stays in place. No UI path reaches it in v34.26+.
    function commitKMLChanges(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded — open a site first.', 3000); return; }
        const pending = getPending(siteID, type);
        const count = Object.keys(pending).length;
        if (count === 0) {
            showKMLToast(`No pending ${type} changes.`, 2500);
            return;
        }
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) {
            showKMLToast('No GitHub token — set one in AIM Controls first.', 4500);
            return;
        }
        if (typeof GM_xmlhttpRequest !== 'function') {
            showKMLToast('Tampermonkey grants need re-approval — open the script in Tampermonkey.', 6000);
            return;
        }
        showKMLToast(`Committing ${count} ${type} change${count === 1 ? '' : 's'}…`, 8000);
        const path = kmlResolvedPath[kmlKey(siteID, type)] || `${kmlSiteBase(siteID)}-${type}.kml`;
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}?ref=${KMLS_BRANCH}`;
        try {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                },
                timeout: 15000,
                onload: (resp) => {
                    if (resp.status !== 200) {
                        if (resp.status === 401 || resp.status === 403) {
                            showKMLToast('GitHub denied read access — check your PAT scope.', 6000);
                        } else if (resp.status === 404) {
                            showKMLToast(`File ${path} not found on GitHub.`, 5000);
                        } else {
                            showKMLToast(`Commit GET failed: HTTP ${resp.status}.`, 5000);
                        }
                        console.warn(`${TAG} commit GET HTTP ${resp.status}:`, (resp.responseText || '').substring(0, 400));
                        return;
                    }
                    let json;
                    try { json = JSON.parse(resp.responseText); }
                    catch (e) {
                        showKMLToast('Commit failed: unexpected GitHub response.', 5000);
                        console.error(`${TAG} commit GET JSON parse failed:`, e);
                        return;
                    }
                    const sha = json && json.sha;
                    const b64 = (json && json.content) ? String(json.content).replace(/\s/g, '') : '';
                    if (!sha || !b64) {
                        showKMLToast('Commit failed: missing sha/content from GitHub.', 5000);
                        return;
                    }
                    let xmlText;
                    try { xmlText = atob(b64); }
                    catch (e) {
                        showKMLToast('Commit failed: cannot decode GitHub content.', 5000);
                        console.error(`${TAG} atob failed:`, e);
                        return;
                    }
                    let mutated;
                    try { mutated = applyPendingToKML(xmlText, pending); }
                    catch (e) {
                        showKMLToast(`Commit failed: ${e.message || 'XML mutation error'}.`, 6000);
                        console.error(`${TAG} applyPendingToKML failed:`, e);
                        return;
                    }
                    putKMLToGitHub(siteID, type, mutated, sha, count, pending, token);
                },
                onerror: () => showKMLToast('Commit failed: network error.', 5000),
                ontimeout: () => showKMLToast('Commit failed: timed out.', 5000),
            });
        } catch (e) {
            showKMLToast(`Commit threw: ${e.message}.`, 5000);
            console.error(`${TAG} commit GET threw:`, e);
        }
    }

    // Mutate the KML XML so each pending placemark gets the desired
    // <visibility> child. Inserts a new <visibility> if absent; updates
    // the existing one otherwise. Re-serializes and returns the string.
    function applyPendingToKML(xmlText, pending) {
        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (doc.querySelector('parsererror')) throw new Error('XML parse error');
        const placemarks = doc.querySelectorAll('Placemark');
        const NS = 'http://www.opengis.net/kml/2.2';
        Object.keys(pending).forEach(key => {
            const idx = parseInt(key, 10);
            if (isNaN(idx) || idx < 0 || idx >= placemarks.length) return;
            const pm = placemarks[idx];
            const desired = !!pending[key];
            let visEl = pm.querySelector(':scope > visibility');
            if (!visEl) {
                visEl = doc.createElementNS(NS, 'visibility');
                pm.insertBefore(visEl, pm.firstChild);
            }
            visEl.textContent = desired ? '1' : '0';
        });
        return new XMLSerializer().serializeToString(doc);
    }

    function putKMLToGitHub(siteID, type, xmlText, sha, count, pendingSnapshot, token) {
        const path = kmlResolvedPath[kmlKey(siteID, type)] || `${kmlSiteBase(siteID)}-${type}.kml`;
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}`;
        // btoa needs binary string; encode UTF-8 first so non-ASCII names
        // (rare in current KMLs but legal in the spec) round-trip cleanly.
        let contentB64;
        try {
            const utf8 = new TextEncoder().encode(xmlText);
            let bin = '';
            for (let i = 0; i < utf8.length; i++) bin += String.fromCharCode(utf8[i]);
            contentB64 = btoa(bin);
        } catch (e) {
            showKMLToast('Commit failed: cannot encode XML.', 5000);
            console.error(`${TAG} btoa failed:`, e);
            return;
        }
        const numHidden = Object.values(pendingSnapshot).filter(v => v === false).length;
        const numShown = count - numHidden;
        const parts = [];
        if (numHidden) parts.push(`hide ${numHidden}`);
        if (numShown) parts.push(`unhide ${numShown}`);
        const message = `[AIM site ${siteID}] ${type}: ${parts.join(' · ')}`;
        try {
            GM_xmlhttpRequest({
                method: 'PUT',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                },
                data: JSON.stringify({ message, content: contentB64, sha, branch: KMLS_BRANCH }),
                timeout: 20000,
                onload: (resp) => {
                    if (resp.status === 200 || resp.status === 201) {
                        setPending(siteID, type, {});
                        showKMLToast(`✓ Committed ${count} ${type} change${count === 1 ? '' : 's'}.`, 4000);
                        applyCommittedXmlToLocalState(siteID, type, xmlText);
                        if (isActive) runUpdate();
                    } else if (resp.status === 409) {
                        showKMLToast('Conflict: file changed on GitHub since you opened it. Your pending changes are kept — refresh the page and try Commit again.', 9000);
                    } else if (resp.status === 401 || resp.status === 403) {
                        showKMLToast('GitHub denied write — your PAT needs contents:write scope on aim-userscripts-data.', 9000);
                    } else if (resp.status === 422) {
                        showKMLToast('GitHub rejected the write (422 — branch protection?). See console.', 6000);
                        console.warn(`${TAG} commit PUT 422:`, (resp.responseText || '').substring(0, 600));
                    } else {
                        showKMLToast(`Commit failed: HTTP ${resp.status}.`, 5000);
                        console.warn(`${TAG} commit PUT HTTP ${resp.status}:`, (resp.responseText || '').substring(0, 600));
                    }
                },
                onerror: () => showKMLToast('Commit failed: network error during PUT.', 5000),
                ontimeout: () => showKMLToast('Commit failed: PUT timed out.', 5000),
            });
        } catch (e) {
            showKMLToast(`Commit PUT threw: ${e.message}.`, 5000);
            console.error(`${TAG} commit PUT threw:`, e);
        }
    }

    // One-time per file: walks every placemark and splits any LineString
    // with 3+ vertices (= 2+ segments) into N-1 single-segment placemarks,
    // each preserving the parent's name + styleUrl. Single-segment lines
    // pass through unchanged. After this, every right-click acts on a
    // single segment instead of a half-mile of placemark.
    //
    // Refuses to run if pending hide/unhide changes exist for this type —
    // those reference the OLD pmIdx values and would silently apply to
    // different placemarks after the split. User must commit or clear
    // pending first.
    //
    // Single commit message: "[AIM site <id>] <type>: split N placemarks into M segments".
    function splitMultiSegmentPlacemarks(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded — open a site first.', 3000); return; }
        if (kmlWritesBlocked()) return;
        const pCount = pendingCount(siteID, type);
        if (pCount > 0) {
            showKMLToast(`Refusing to split: ${pCount} pending ${type} hide${pCount === 1 ? '' : 's'}. Clear them first (the split would shift placemark indices).`, 9000);
            return;
        }
        const cCount = commitOpsCount(siteID, type);
        if (cCount > 0) {
            showKMLToast(`Refusing to split: ${cCount} pending ${type} commit${cCount === 1 ? '' : 's'}. Commit or discard them first (the split would shift placemark indices).`, 9000);
            return;
        }
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) { showKMLToast('No GitHub token — set one in AIM Controls first.', 4500); return; }
        if (typeof GM_xmlhttpRequest !== 'function') {
            showKMLToast('Tampermonkey grants need re-approval — open the script in Tampermonkey.', 6000);
            return;
        }
        // Resolved path comes from the multi-candidate fetcher — guarantees
        // we hit the same file the user is currently viewing. Fall back to
        // lowercase .kml (the convention) if nothing's been resolved yet
        // (rare: user clicked Split before KML loaded).
        const path = kmlResolvedPath[kmlKey(siteID, type)] || `${kmlSiteBase(siteID)}-${type}.kml`;
        if (/\.kmz$/i.test(path)) {
            showKMLToast(`Split doesn't support .kmz yet (current file is ${path}). Convert to .kml first via Google Earth, push the .kml, then retry.`, 9000);
            return;
        }
        if (!confirm(`Split all multi-segment ${type} lines in site ${siteID} into single-segment placemarks?\n\nThis is a one-time, repo-wide change to ${path}. File size will grow ~3-4× but every right-click after this will act on a single segment instead of a whole multi-vertex line.\n\nProceed?`)) {
            return;
        }
        showKMLToast(`Reading ${type} KML…`, 8000);
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}?ref=${KMLS_BRANCH}`;
        try {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                },
                timeout: 15000,
                onload: (resp) => {
                    if (resp.status !== 200) {
                        showKMLToast(`Split GET failed: HTTP ${resp.status}.`, 5000);
                        console.warn(`${TAG} split GET HTTP ${resp.status}:`, (resp.responseText || '').substring(0, 400));
                        return;
                    }
                    let json;
                    try { json = JSON.parse(resp.responseText); }
                    catch (e) { showKMLToast('Split failed: bad GitHub response.', 5000); return; }
                    const sha = json && json.sha;
                    const b64 = (json && json.content) ? String(json.content).replace(/\s/g, '') : '';
                    if (!sha || !b64) { showKMLToast('Split failed: missing sha/content.', 5000); return; }
                    let xmlText;
                    try { xmlText = atob(b64); } catch (e) { showKMLToast('Split failed: decode error.', 5000); return; }
                    let result;
                    try { result = doSplitKML(xmlText); }
                    catch (e) {
                        showKMLToast(`Split failed: ${e.message}.`, 6000);
                        console.error(`${TAG} doSplitKML failed:`, e);
                        return;
                    }
                    if (result.splitCount === 0) {
                        showKMLToast(`No multi-segment ${type} lines to split — file is already segment-level.`, 5000);
                        return;
                    }
                    showKMLToast(`Splitting ${result.splitCount} placemark${result.splitCount === 1 ? '' : 's'} → ${result.newCount} segments…`, 8000);
                    const message = `[AIM site ${siteID}] ${type}: split ${result.splitCount} placemark${result.splitCount === 1 ? '' : 's'} into ${result.newCount} segments`;
                    putSplitToGitHub(siteID, type, result.xml, sha, message, token, result);
                },
                onerror: () => showKMLToast('Split failed: network error during GET.', 5000),
                ontimeout: () => showKMLToast('Split failed: GET timed out.', 5000),
            });
        } catch (e) {
            showKMLToast(`Split GET threw: ${e.message}.`, 5000);
            console.error(`${TAG} split GET threw:`, e);
        }
    }

    // Walks the KML, finds every Placemark with a LineString of N ≥ 3
    // coordinates, replaces it with N-1 sibling Placemarks (each a 2-vertex
    // LineString). Preserves the original's <name>, <styleUrl>, and
    // <visibility>. Returns { xml, splitCount, newCount } where splitCount
    // is the number of original placemarks split and newCount is the total
    // number of new placemarks created (sum of N-1 across all splits).
    //
    // Single-segment LineStrings, Polygons, and anything else pass through
    // unchanged.
    function doSplitKML(xmlText) {
        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (doc.querySelector('parsererror')) throw new Error('XML parse error');
        const NS = 'http://www.opengis.net/kml/2.2';
        const placemarks = Array.from(doc.querySelectorAll('Placemark'));
        let splitCount = 0;
        let newCount = 0;
        placemarks.forEach(pm => {
            // Only act on placemarks whose geometry is a single LineString
            // with 3+ coords. MultiGeometry, Polygons, single-segment lines
            // are left alone.
            const lineStrings = pm.querySelectorAll(':scope > LineString');
            if (lineStrings.length !== 1) return;
            // Also bail if MultiGeometry is present (mixed structures get
            // skipped — user can convert manually if needed).
            if (pm.querySelector(':scope > MultiGeometry')) return;
            const coordEl = lineStrings[0].querySelector(':scope > coordinates');
            if (!coordEl) return;
            const triplets = (coordEl.textContent || '').trim().split(/\s+/).filter(Boolean);
            if (triplets.length < 3) return; // already a single segment
            // Source attributes we want to clone onto each new placemark.
            const nameEl = pm.querySelector(':scope > name');
            const styleUrlEl = pm.querySelector(':scope > styleUrl');
            const visEl = pm.querySelector(':scope > visibility');
            const nameText = nameEl ? nameEl.textContent : 'Untitled Path';
            const styleUrlText = styleUrlEl ? styleUrlEl.textContent : '';
            const visText = visEl ? visEl.textContent : '';
            const parent = pm.parentNode;
            const nextSibling = pm.nextSibling;
            // Build N-1 new placemarks just BEFORE removing the original,
            // so insertion order matches the original's position in <Document>.
            const created = [];
            for (let i = 0; i < triplets.length - 1; i++) {
                const np = doc.createElementNS(NS, 'Placemark');
                // <name> "Original name (seg 1/4)" so the split is traceable.
                const nm = doc.createElementNS(NS, 'name');
                nm.textContent = `${nameText} (seg ${i + 1}/${triplets.length - 1})`;
                np.appendChild(nm);
                if (styleUrlText) {
                    const su = doc.createElementNS(NS, 'styleUrl');
                    su.textContent = styleUrlText;
                    np.appendChild(su);
                }
                if (visText) {
                    const v = doc.createElementNS(NS, 'visibility');
                    v.textContent = visText;
                    np.appendChild(v);
                }
                const ls = doc.createElementNS(NS, 'LineString');
                const tess = doc.createElementNS(NS, 'tessellate');
                tess.textContent = '1';
                ls.appendChild(tess);
                const cd = doc.createElementNS(NS, 'coordinates');
                cd.textContent = `${triplets[i]} ${triplets[i + 1]}`;
                ls.appendChild(cd);
                np.appendChild(ls);
                created.push(np);
            }
            // Insert all new placemarks where the original was.
            created.forEach(np => parent.insertBefore(np, nextSibling));
            parent.removeChild(pm);
            splitCount++;
            newCount += created.length;
        });
        return { xml: new XMLSerializer().serializeToString(doc), splitCount, newCount };
    }

    function putSplitToGitHub(siteID, type, xmlText, sha, message, token, result) {
        const path = kmlResolvedPath[kmlKey(siteID, type)] || `${kmlSiteBase(siteID)}-${type}.kml`;
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}`;
        let contentB64;
        try {
            const utf8 = new TextEncoder().encode(xmlText);
            let bin = '';
            for (let i = 0; i < utf8.length; i++) bin += String.fromCharCode(utf8[i]);
            contentB64 = btoa(bin);
        } catch (e) {
            showKMLToast('Split failed: cannot encode XML.', 5000);
            return;
        }
        try {
            GM_xmlhttpRequest({
                method: 'PUT',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                },
                data: JSON.stringify({ message, content: contentB64, sha, branch: KMLS_BRANCH }),
                timeout: 30000,
                onload: (resp) => {
                    if (resp.status === 200 || resp.status === 201) {
                        showKMLToast(`✓ Split ${result.splitCount} ${type} placemark${result.splitCount === 1 ? '' : 's'} into ${result.newCount} segments.`, 6000);
                        // Split shifts every placemark's pmIdx — clear any
                        // stale local hides since stored indices would now
                        // reference different placemarks.
                        setPending(siteID, type, {});
                        applyCommittedXmlToLocalState(siteID, type, xmlText);
                        if (isActive) runUpdate();
                    } else if (resp.status === 409) {
                        showKMLToast('Split conflict: file changed on GitHub since GET. Refresh and try again.', 9000);
                    } else if (resp.status === 401 || resp.status === 403) {
                        showKMLToast('GitHub denied write — your PAT needs contents:write scope.', 9000);
                    } else {
                        showKMLToast(`Split failed: HTTP ${resp.status}.`, 5000);
                        console.warn(`${TAG} split PUT HTTP ${resp.status}:`, (resp.responseText || '').substring(0, 600));
                    }
                },
                onerror: () => showKMLToast('Split failed: network error during PUT.', 5000),
                ontimeout: () => showKMLToast('Split failed: PUT timed out.', 5000),
            });
        } catch (e) {
            showKMLToast(`Split PUT threw: ${e.message}.`, 5000);
            console.error(`${TAG} split PUT threw:`, e);
        }
    }

    // ============================================================
    // Commit-bound ops → GitHub (E2 delete, E3 modify, E4 add)
    //
    // commitPendingOps(type)
    //   GET current KML from GitHub (for the SHA optimistic lock) →
    //   applyCommitOpsToKML(xml, ops) mutates the DOM →
    //   putCommitOpsToGitHub(...) PUTs the mutated content back →
    //   on success: clear commit-ops, clear local-hides (indices
    //   shifted), force-refetch + re-render.
    //
    // Confirmation: a confirm() up front summarizing the batch so the
    // user knows what's about to be committed canonically.
    // ============================================================
    // v34.49: cache of {sha, xmlText} from the most recent successful PUT
    // per (siteID|type). Lets back-to-back commits skip the GET round-trip
    // entirely AND avoid the api.github.com stale-SHA window that was
    // throwing 409 Conflict on the user's "add → commit → delete → add
    // → commit" sequence. On 409 from a cached-SHA PUT, the cache is
    // invalidated and the user retries (which goes through the full
    // GET → PUT path again).
    const committedKmlCache = {};

    // v34.54: prune stale ops with pmIdx out of range for the current
    // file. commitOps persists across sessions in GM storage; if user
    // marked a line for delete in session A, then another commit (by
    // them or a coworker) reduced the placemark count below that pmIdx,
    // session B's commit attempt would silently no-op (out-of-bounds
    // skip in applyCommitOpsToKML). Validate up front + drop stale,
    // tell the user what happened.
    function pruneStaleOps(siteID, type) {
        const co = getCommitOps(siteID, type);
        const features = kmlFeatures[kmlKey(siteID, type)];
        if (!features) return { dropped: 0 }; // can't validate without features
        // Highest valid pmIdx is the largest pmIdx present in features
        // (NOT features.length-1, because a Placemark with no LineString /
        // Polygon contributes no feature even though it occupies an index).
        let maxPmIdx = -1;
        features.forEach(f => { if (typeof f.pmIdx === 'number' && f.pmIdx > maxPmIdx) maxPmIdx = f.pmIdx; });
        let dropped = 0;
        Object.keys(co.ops).forEach(k => {
            const idx = parseInt(k, 10);
            if (isNaN(idx) || idx > maxPmIdx) {
                console.warn(`${TAG} dropping stale pending op for ${type} pmIdx=${k} (max valid=${maxPmIdx})`);
                delete co.ops[k];
                dropped++;
            }
        });
        if (dropped > 0) setCommitOps(siteID, type, co);
        return { dropped, maxPmIdx };
    }

    // --- Seed trans KML from HIFLD (v34.88) ---
    // Fetches the federal HIFLD Electric_Power_Transmission_Lines geometry
    // for the CURRENT MAP VIEW and stages each line as a pending "added"
    // op on the trans category — the exact same pending-adds pipeline the
    // draw tool uses, so lines render as pending, are vertex-editable
    // before commit, and go to GitHub via the normal "Commit pending
    // changes" button (which also self-creates the KML on 404 for new
    // sites). HIFLD covers TRANSMISSION (typically 69 kV+), not local
    // distribution — it seeds trans.kml only.
    const HIFLD_LINES_URL = 'https://services1.arcgis.com/Hp6G80Pky0om7QvQ/arcgis/rest/services/Electric_Power_Transmission_Lines/FeatureServer/0';
    const HIFLD_SEED_MAX_LINES = 300;   // sanity cap per seed action
    function seedTransLinesFromHIFLD() {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded — open a site first.', 3000); return; }
        const map = getLeafletMap();
        if (!map || typeof map.getBounds !== 'function') { showKMLToast('Map not ready — try again in a moment.', 3000); return; }
        if (typeof GM_xmlhttpRequest !== 'function') {
            showKMLToast('Tampermonkey grants need re-approval — open the script in Tampermonkey.', 6000);
            return;
        }
        let b;
        try { b = map.getBounds().pad(0.25); } catch (e) { showKMLToast('Could not read map bounds.', 3000); return; }
        const existingCount = (kmlFeatures[kmlKey(siteID, 'trans')] || []).length;
        const co0 = getCommitOps(siteID, 'trans');
        const warn = [
            `Seed transmission lines from HIFLD federal data for the CURRENT MAP VIEW?`,
            ``,
            `They are staged as PENDING adds (dashed) — review/edit, then use "Commit pending changes" to write ${siteID}-trans.kml.`,
        ];
        if (existingCount) warn.splice(2, 0, `⚠ This site already has ${existingCount} trans line(s) — seeding may create DUPLICATES of lines you already drew.`);
        if (co0.added && co0.added.length) warn.splice(2, 0, `⚠ ${co0.added.length} pending add(s) already staged — seeding adds on top of them.`);
        if (!confirm(warn.join('\n'))) return;
        showKMLToast('Fetching HIFLD transmission lines for this view…', 8000);
        const params = new URLSearchParams({
            f: 'json',
            geometry: `${b.getWest()},${b.getSouth()},${b.getEast()},${b.getNorth()}`,
            geometryType: 'esriGeometryEnvelope', inSR: '4326',
            spatialRel: 'esriSpatialRelIntersects',
            outFields: 'OBJECTID_1,VOLTAGE,VOLT_CLASS,OWNER',
            returnGeometry: 'true', outSR: '4326',
        });
        GM_xmlhttpRequest({
            method: 'GET',
            url: `${HIFLD_LINES_URL}/query?${params.toString()}`,
            timeout: 30000,
            onload: (resp) => {
                if (resp.status !== 200) { showKMLToast(`HIFLD fetch failed: HTTP ${resp.status}.`, 6000); return; }
                let json;
                try { json = JSON.parse(resp.responseText); } catch (e) { showKMLToast('HIFLD fetch failed: bad JSON.', 5000); return; }
                if (json.error) { showKMLToast(`HIFLD fetch failed: ${json.error.message || 'ArcGIS error'}.`, 6000); return; }
                const feats = json.features || [];
                if (!feats.length) { showKMLToast('HIFLD has no transmission lines in this view.', 5000); return; }
                const co = getCommitOps(siteID, 'trans');
                let staged = 0, skippedCap = 0;
                // Envelope-intersect returns WHOLE line features — a line
                // clipping the corner of the view arrives with its entire
                // multi-mile geometry (v34.110 fix: user's seeded KML had
                // lines running way off the site). Clip every path to the
                // seed area before staging; a clipped-out middle splits the
                // line into -a/-b pieces.
                const seedEnv = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
                feats.forEach(f => {
                    const a = f.attributes || {};
                    const volt = (a.VOLTAGE != null && Number(a.VOLTAGE) > 0) ? `${Number(a.VOLTAGE)}kV` : (a.VOLT_CLASS || 'kV?');
                    // KML-legal-ish name; owner trimmed so placemark names stay readable.
                    const owner = String(a.OWNER || '').trim().replace(/[<>&"]/g, '').substring(0, 30);
                    ((f.geometry && f.geometry.paths) || []).forEach((pth, pi) => {
                        if (!Array.isArray(pth) || pth.length < 2) return;
                        // rrcClipPathToEnv works in [lat,lng]; convert, clip, convert back.
                        const pieces = rrcClipPathToEnv(pth.map(xy => [xy[1], xy[0]]), seedEnv);
                        pieces.forEach((piece, qi) => {
                            if (piece.length < 2) return;
                            if (staged >= HIFLD_SEED_MAX_LINES) { skippedCap++; return; }
                            co.added.push({
                                name: `HIFLD ${volt}${owner ? ` ${owner}` : ''} #${a.OBJECTID_1 != null ? a.OBJECTID_1 : '?'}${pi ? `-${pi + 1}` : ''}${pieces.length > 1 ? `-${String.fromCharCode(97 + qi)}` : ''}`,
                                coords: piece.map(ll => [ll[1], ll[0]]),   // back to KML [lng,lat]
                            });
                            staged++;
                        });
                    });
                });
                if (!staged) { showKMLToast('HIFLD returned lines but none had usable geometry.', 5000); return; }
                setCommitOps(siteID, 'trans', co);
                console.log(`${TAG} HIFLD seed: staged ${staged} line(s) as pending trans adds${skippedCap ? ` (${skippedCap} over the ${HIFLD_SEED_MAX_LINES}-line cap skipped — zoom in and seed again)` : ''}`);
                showKMLToast(`Staged ${staged} HIFLD line(s) as pending trans adds${skippedCap ? ` (${skippedCap} skipped — over cap, zoom in for the rest)` : ''}. Review on the map, then "Commit pending changes".`, 9000);
                if (isActive) runUpdate();
                try { broadcastPowerLineStatus(); } catch (e) {}
            },
            onerror: () => showKMLToast('HIFLD fetch failed: network error.', 5000),
            ontimeout: () => showKMLToast('HIFLD fetch failed: timed out.', 5000),
        });
    }

    function commitPendingOps(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded — open a site first.', 3000); return; }
        if (kmlWritesBlocked()) return;

        // v34.54: prune stale ops first.
        const pruned = pruneStaleOps(siteID, type);
        if (pruned.dropped > 0) {
            showKMLToast(`Dropped ${pruned.dropped} stale pending ${type} mark${pruned.dropped === 1 ? '' : 's'} (line${pruned.dropped === 1 ? '' : 's'} no longer exist${pruned.dropped === 1 ? 's' : ''} — file changed since marked). Mark again to retry.`, 8000);
        }

        const co = getCommitOps(siteID, type);
        const summary = summarizeCommitOps(co);
        if (summary.total === 0) {
            showKMLToast(`No pending ${type} commits.`, 2500);
            return;
        }
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) {
            showKMLToast('No GitHub token — set one in AIM Controls first.', 4500);
            return;
        }
        if (typeof GM_xmlhttpRequest !== 'function') {
            showKMLToast('Tampermonkey grants need re-approval — open the script in Tampermonkey.', 6000);
            return;
        }
        if (!confirm(`Commit ${summary.text} to GitHub?\n\nThis updates the canonical ${type} KML for ALL coworkers. Continue?`)) {
            return;
        }
        showKMLToast(`Committing ${summary.text}…`, 8000);
        const k = kmlKey(siteID, type);

        // Cache-fast path: if we have a recent {sha, xmlText} from this
        // session's prior commit, skip the GET. Mutates the cached XML
        // directly with the new ops, then PUTs with the cached SHA.
        const cached = committedKmlCache[k];
        if (cached && cached.sha && cached.xmlText) {
            let mutated;
            try { mutated = applyCommitOpsToKML(cached.xmlText, co); }
            catch (e) {
                showKMLToast(`Commit failed: ${e.message || 'XML mutation error'}.`, 6000);
                console.error(`${TAG} applyCommitOpsToKML failed (cached path):`, e);
                return;
            }
            console.log(`${TAG} commit-ops fast path: using cached SHA ${cached.sha.substring(0, 7)} (no GET)`);
            putCommitOpsToGitHub(siteID, type, mutated, cached.sha, token, summary.text);
            return;
        }

        // Slow path: GET fresh from GitHub.
        const path = kmlResolvedPath[k] || `${kmlSiteBase(siteID)}-${type}.kml`;
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}?ref=${KMLS_BRANCH}`;
        try {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                    // Defense in depth against any intermediate cache returning
                    // a stale GET response — though api.github.com generally
                    // honors these without help.
                    'Cache-Control': 'no-cache',
                    'Pragma': 'no-cache',
                },
                timeout: 15000,
                onload: (resp) => {
                    if (resp.status !== 200) {
                        if (resp.status === 401 || resp.status === 403) {
                            showKMLToast('GitHub denied read access — check your PAT scope.', 6000);
                        } else if (resp.status === 404) {
                            // File doesn't exist yet. If we're only ADDING
                            // lines (no delete/modify against existing
                            // placemarks), this is the "drew on a site with
                            // no KML" case — create the file from a blank
                            // skeleton WITH the drawn lines, PUT with NO sha.
                            // v34.69: makes Save self-heal instead of dead-
                            // ending at 404 (covers a pending line drawn
                            // before the file existed, or a declined/failed
                            // create-on-draw prompt).
                            if (co.added && co.added.length) {
                                try {
                                    const skeleton = buildEmptyKML(siteID, type);
                                    const mutated = applyCommitOpsToKML(skeleton, co);
                                    kmlMissing.delete(k);
                                    console.log(`${TAG} commit-ops: ${path} missing → creating it with ${co.added.length} drawn line(s)`);
                                    // sha undefined → JSON.stringify omits it → GitHub creates the file.
                                    putCommitOpsToGitHub(siteID, type, mutated, undefined, token, summary.text);
                                } catch (e) {
                                    showKMLToast(`Create-on-save failed: ${e.message || 'XML error'}.`, 6000);
                                    console.error(`${TAG} commit-ops create-on-404 failed:`, e);
                                }
                                return;
                            }
                            showKMLToast(`File ${path} not found on GitHub.`, 5000);
                        } else {
                            showKMLToast(`Commit GET failed: HTTP ${resp.status}.`, 5000);
                        }
                        console.warn(`${TAG} commit-ops GET HTTP ${resp.status}:`, (resp.responseText || '').substring(0, 400));
                        return;
                    }
                    let json;
                    try { json = JSON.parse(resp.responseText); }
                    catch (e) {
                        showKMLToast('Commit failed: unexpected GitHub response.', 5000);
                        console.error(`${TAG} commit-ops GET JSON parse failed:`, e);
                        return;
                    }
                    const sha = json && json.sha;
                    const b64 = (json && json.content) ? String(json.content).replace(/\s/g, '') : '';
                    if (!sha || !b64) {
                        showKMLToast('Commit failed: missing sha/content from GitHub.', 5000);
                        return;
                    }
                    let xmlText;
                    try { xmlText = atob(b64); }
                    catch (e) {
                        showKMLToast('Commit failed: cannot decode GitHub content.', 5000);
                        console.error(`${TAG} commit-ops atob failed:`, e);
                        return;
                    }
                    let mutated;
                    try { mutated = applyCommitOpsToKML(xmlText, co); }
                    catch (e) {
                        showKMLToast(`Commit failed: ${e.message || 'XML mutation error'}.`, 6000);
                        console.error(`${TAG} applyCommitOpsToKML failed:`, e);
                        return;
                    }
                    putCommitOpsToGitHub(siteID, type, mutated, sha, token, summary.text);
                },
                onerror: () => showKMLToast('Commit failed: network error.', 5000),
                ontimeout: () => showKMLToast('Commit failed: timed out.', 5000),
            });
        } catch (e) {
            showKMLToast(`Commit threw: ${e.message}.`, 5000);
            console.error(`${TAG} commit-ops GET threw:`, e);
        }
    }

    // Mutates the DOM:
    //   delete ops → removes the Placemark at pmIdx
    //   modify ops → replaces the LineString coordinates (E3, future)
    //   added items → appends new Placemark to the first Document/Folder (E4, future)
    //
    // Delete ordering: sort descending by index so removing one does
    // NOT shift the indices of the remaining deletes still to apply.
    function applyCommitOpsToKML(xmlText, co) {
        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (doc.querySelector('parsererror')) throw new Error('XML parse error');
        const placemarks = Array.from(doc.querySelectorAll('Placemark'));
        const beforeCount = placemarks.length;
        const beforeLen = xmlText.length;
        console.log(`${TAG} applyCommitOpsToKML: ${beforeCount} placemarks, ${beforeLen} chars, ops=`, JSON.parse(JSON.stringify(co)));

        // 1. Apply modify ops first (before deletes shift the indices).
        Object.keys(co.ops).forEach(key => {
            const op = co.ops[key];
            if (op.op !== 'modify') return;
            const idx = parseInt(key, 10);
            if (isNaN(idx) || idx < 0 || idx >= placemarks.length) return;
            const pm = placemarks[idx];
            const coordsEl = pm.querySelector('LineString > coordinates');
            if (!coordsEl) {
                console.warn(`${TAG} modify pmIdx=${idx}: no LineString>coordinates found, skipping`);
                return;
            }
            const text = (op.coords || []).map(c => {
                const lng = Number(c[0]), lat = Number(c[1]);
                const alt = (c[2] !== undefined && c[2] !== null) ? Number(c[2]) : null;
                return alt !== null ? `${lng},${lat},${alt}` : `${lng},${lat}`;
            }).join(' ');
            coordsEl.textContent = text;
            console.log(`${TAG} modify pmIdx=${idx}: ${op.coords.length} verts written`);
        });

        // 2. Apply delete ops, descending order so live placemarks
        //    array indices stay valid for the remaining deletes.
        const deleteIdxs = Object.keys(co.ops)
            .filter(k => co.ops[k].op === 'delete')
            .map(k => parseInt(k, 10))
            .filter(n => !isNaN(n) && n >= 0 && n < placemarks.length)
            .sort((a, b) => b - a);
        const droppedIdxs = Object.keys(co.ops)
            .filter(k => co.ops[k].op === 'delete')
            .map(k => parseInt(k, 10))
            .filter(n => isNaN(n) || n < 0 || n >= placemarks.length);
        if (droppedIdxs.length > 0) {
            console.warn(`${TAG} delete: ${droppedIdxs.length} pmIdx values out of bounds (max=${placemarks.length - 1}):`, droppedIdxs);
        }
        let removed = 0;
        deleteIdxs.forEach(idx => {
            const pm = placemarks[idx];
            if (pm && pm.parentNode) {
                pm.parentNode.removeChild(pm);
                removed++;
                console.log(`${TAG} delete pmIdx=${idx}: removed (parent=${pm.parentNode && pm.parentNode.nodeName})`);
            } else {
                console.warn(`${TAG} delete pmIdx=${idx}: SKIPPED (pm=${!!pm}, hasParent=${!!(pm && pm.parentNode)})`);
            }
        });
        if (removed !== deleteIdxs.length) {
            console.warn(`${TAG} delete: requested ${deleteIdxs.length} removals, actually removed ${removed}`);
        }

        // 3. Apply added placemarks — append into the first Document
        //    (or Folder, or root kml element if no container).
        if (co.added && co.added.length) {
            const NS = 'http://www.opengis.net/kml/2.2';
            const container = doc.querySelector('Document') || doc.querySelector('Folder') || doc.documentElement;
            co.added.forEach(item => {
                if (!item || !Array.isArray(item.coords) || item.coords.length < 2) return;
                const isPoly = item.shape === 'polygon';
                if (isPoly && item.coords.length < 3) {
                    console.warn(`${TAG} added polygon "${item.name || '(unnamed)'}" has <3 vertices — skipping`);
                    return;
                }
                const pm = doc.createElementNS(NS, 'Placemark');
                if (item.name) {
                    const nameEl = doc.createElementNS(NS, 'name');
                    nameEl.textContent = String(item.name);
                    pm.appendChild(nameEl);
                }
                // KML LinearRings must close (first coord repeated last);
                // draw mode stores the open ring, so close it here.
                const coordList = item.coords.slice();
                if (isPoly) {
                    const first = coordList[0], last = coordList[coordList.length - 1];
                    if (Number(first[0]) !== Number(last[0]) || Number(first[1]) !== Number(last[1])) {
                        coordList.push(first);
                    }
                }
                const coordsEl = doc.createElementNS(NS, 'coordinates');
                coordsEl.textContent = coordList.map(c => {
                    const lng = Number(c[0]), lat = Number(c[1]);
                    const alt = (c[2] !== undefined && c[2] !== null) ? Number(c[2]) : null;
                    return alt !== null ? `${lng},${lat},${alt}` : `${lng},${lat}`;
                }).join(' ');
                if (isPoly) {
                    const poly = doc.createElementNS(NS, 'Polygon');
                    const outer = doc.createElementNS(NS, 'outerBoundaryIs');
                    const ring = doc.createElementNS(NS, 'LinearRing');
                    ring.appendChild(coordsEl);
                    outer.appendChild(ring);
                    poly.appendChild(outer);
                    pm.appendChild(poly);
                } else {
                    const ls = doc.createElementNS(NS, 'LineString');
                    ls.appendChild(coordsEl);
                    pm.appendChild(ls);
                }
                container.appendChild(pm);
            });
        }

        const out = new XMLSerializer().serializeToString(doc);
        const afterCount = (out.match(/<Placemark[\s>]/g) || []).length;
        console.log(`${TAG} applyCommitOpsToKML: serialized ${out.length} chars, ${afterCount} Placemarks (was ${beforeCount}, delta ${afterCount - beforeCount})`);
        return out;
    }

    function putCommitOpsToGitHub(siteID, type, xmlText, sha, token, summaryText) {
        const path = kmlResolvedPath[kmlKey(siteID, type)] || `${kmlSiteBase(siteID)}-${type}.kml`;
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}`;
        let contentB64;
        try {
            const utf8 = new TextEncoder().encode(xmlText);
            let bin = '';
            for (let i = 0; i < utf8.length; i++) bin += String.fromCharCode(utf8[i]);
            contentB64 = btoa(bin);
        } catch (e) {
            showKMLToast('Commit failed: cannot encode XML.', 5000);
            console.error(`${TAG} commit-ops btoa failed:`, e);
            return;
        }
        const message = `[AIM site ${siteID}] ${type}: ${summaryText}`;
        try {
            GM_xmlhttpRequest({
                method: 'PUT',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                },
                data: JSON.stringify({ message, content: contentB64, sha, branch: KMLS_BRANCH }),
                timeout: 20000,
                onload: (resp) => {
                    if (resp.status === 200 || resp.status === 201) {
                        clearAllCommitOps(siteID, type);
                        // After a structural change (delete/add), placemark
                        // indices shift — any stored local hides on this
                        // type now reference different lines. Safer to
                        // clear them than to silently mis-hide.
                        const hideCount = pendingCount(siteID, type);
                        if (hideCount > 0) {
                            setPending(siteID, type, {});
                            showKMLToast(`✓ Committed ${summaryText}. ${hideCount} local hide${hideCount === 1 ? '' : 's'} cleared (line indices shifted).`, 6000);
                        } else {
                            showKMLToast(`✓ Committed ${summaryText}.`, 4000);
                        }
                        applyCommittedXmlToLocalState(siteID, type, xmlText);
                        // v34.49: cache the new SHA + xmlText so the next
                        // commit can skip GET entirely. The PUT response
                        // includes content.sha (the post-write SHA).
                        try {
                            const respJson = JSON.parse(resp.responseText);
                            const newSha = respJson && respJson.content && respJson.content.sha;
                            if (newSha) {
                                committedKmlCache[kmlKey(siteID, type)] = { sha: newSha, xmlText };
                                console.log(`${TAG} commit-ops cached new SHA ${newSha.substring(0, 7)} for ${type}`);
                            }
                        } catch (e) {
                            console.warn(`${TAG} commit-ops: could not parse PUT response for SHA cache:`, e);
                        }
                        // v34.51: fire runUpdate immediately AND a second
                        // one after 250ms. The render uses a debounced
                        // MutationObserver — a single runUpdate sometimes
                        // gets coalesced with Leaflet's own SVG updates
                        // and the wipe-rebuild misses the stale deleted
                        // path. A second pass guarantees the user-visible
                        // state catches up to kmlFeatures.
                        if (isActive) {
                            console.log(`${TAG} commit-ops: firing runUpdate (isActive=${isActive})`);
                            runUpdate();
                            setTimeout(() => {
                                console.log(`${TAG} commit-ops: firing safety-net runUpdate`);
                                if (isActive) runUpdate();
                            }, 250);
                        } else {
                            console.warn(`${TAG} commit-ops: NOT firing runUpdate, isActive=false`);
                        }
                    } else if (resp.status === 409) {
                        // v34.49: cached SHA may be stale (someone else committed
                        // OR rare api.github.com eventual-consistency window).
                        // Invalidate so next retry does a fresh GET.
                        delete committedKmlCache[kmlKey(siteID, type)];
                        showKMLToast('Conflict: file changed on GitHub since you opened it. Your pending changes are kept — try Commit again (cache cleared, next attempt will re-fetch).', 9000);
                    } else if (resp.status === 401 || resp.status === 403) {
                        showKMLToast('GitHub denied write — your PAT needs contents:write scope on aim-userscripts-data.', 9000);
                    } else if (resp.status === 422) {
                        showKMLToast('GitHub rejected the write (422 — branch protection?). See console.', 6000);
                        console.warn(`${TAG} commit-ops PUT 422:`, (resp.responseText || '').substring(0, 600));
                    } else {
                        showKMLToast(`Commit failed: HTTP ${resp.status}.`, 5000);
                        console.warn(`${TAG} commit-ops PUT HTTP ${resp.status}:`, (resp.responseText || '').substring(0, 600));
                    }
                },
                onerror: () => showKMLToast('Commit failed: network error during PUT.', 5000),
                ontimeout: () => showKMLToast('Commit failed: PUT timed out.', 5000),
            });
        } catch (e) {
            showKMLToast(`Commit PUT threw: ${e.message}.`, 5000);
            console.error(`${TAG} commit-ops PUT threw:`, e);
        }
    }

    // ============================================================
    // E3 — Vertex edit (in-map drag handles for individual vertices)
    //
    // Entry: enterVertexEdit(type, pmIdx) — drops L.Marker handles on
    // each vertex of the chosen line, plus a floating Save/Discard
    // toolbar. The line renders YELLOW (modify visual) for as long
    // as it has a pending modify op.
    //
    // Drag → vertexEditState.currentCoords[i] updates → runUpdate
    // re-projects via effectiveCoordsForFeature so the line follows
    // the handles in real time.
    //
    // Save → writes { op:'modify', coords:[[lng,lat],...] } into the
    // commit-ops store. The next "Commit pending changes" click on
    // the panel batches it with any other ops and PUTs to GitHub.
    //
    // Only one line at a time can be in vertex-edit; entering a new
    // session auto-discards any in-progress one (without saving).
    // ============================================================

    // v34.57: shared vertex-handle helpers used by both enterVertexEdit
    // and enterAddedVertexEdit, plus the in-place add/delete vertex paths.
    //
    // Two kinds of handles:
    //   Real (cyan filled, 12x12): one per vertex in currentCoords.
    //     Drag → updates that vertex. M2 (right-click) → deletes vertex.
    //   Midpoint ghost (dim cyan, 9x9): one between each pair of adjacent
    //     vertices. Click → inserts a new real vertex at the midpoint
    //     position; user can then drag it where they want.
    //
    // rebuildVertexHandles wipes both arrays and rebuilds from
    // currentCoords. Called from enter*, vertex-delete, midpoint-click.
    // rebuildMidpointPositions just repositions existing midpoint markers
    // (cheaper) — used after a real-handle drag so midpoints follow.
    function updateVertexEditToolbarLabel() {
        if (!vertexEditState || !vertexEditState.toolbarEl) return;
        const label = vertexEditState.toolbarEl.querySelector('span');
        if (!label) return;
        label.textContent = vertexEditState.isAdded
            ? `Editing new ${vertexEditState.type} line "${vertexEditState.addedName}" · ${vertexEditState.currentCoords.length} vertices`
            : `Editing ${vertexEditState.type} #${vertexEditState.pmIdx} · ${vertexEditState.currentCoords.length} vertices`;
    }

    function rebuildMidpointPositions() {
        if (!vertexEditState || !vertexEditState.midhandles) return;
        vertexEditState.midhandles.forEach((marker, i) => {
            const a = vertexEditState.currentCoords[i];
            const b = vertexEditState.currentCoords[i + 1];
            if (!a || !b) return;
            try { marker.setLatLng([(a.lat + b.lat) / 2, (a.lng + b.lng) / 2]); } catch (e) {}
        });
    }

    function rebuildVertexHandles() {
        if (!vertexEditState) return;
        const map = getLeafletMap();
        if (!map) return;
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { return; }
        if (!L || typeof L.marker !== 'function' || typeof L.divIcon !== 'function') return;

        // Wipe current handles
        (vertexEditState.handles || []).forEach(h => { try { h.remove(); } catch (e) {} });
        (vertexEditState.midhandles || []).forEach(h => { try { h.remove(); } catch (e) {} });
        vertexEditState.handles = [];
        vertexEditState.midhandles = [];

        const realIcon = L.divIcon({
            html: '<div style="width:12px;height:12px;border-radius:50%;background:#14d2dc;border:2px solid #fff;box-shadow:0 0 4px rgba(0,0,0,0.6);cursor:move"></div>',
            className: 'aim-vertex-handle',
            iconSize: [16, 16],
            iconAnchor: [8, 8],
        });
        const ghostIcon = L.divIcon({
            html: '<div style="width:9px;height:9px;border-radius:50%;background:rgba(20,210,220,0.45);border:1.5px solid rgba(255,255,255,0.65);cursor:copy" title="Click to add a vertex here"></div>',
            className: 'aim-vertex-midhandle',
            iconSize: [13, 13],
            iconAnchor: [6.5, 6.5],
        });

        // Real handles — one per vertex.
        vertexEditState.currentCoords.forEach((coord) => {
            const marker = L.marker([coord.lat, coord.lng], { icon: realIcon, draggable: true, zIndexOffset: 1000 });
            marker.addTo(map);
            marker.on('drag', (e) => {
                if (!vertexEditState) return;
                const curIdx = vertexEditState.handles.indexOf(e.target);
                if (curIdx < 0) return;
                const ll = e.target.getLatLng();
                let lat = ll.lat, lng = ll.lng;
                // v34.63 Phase 3b: snap to nearby other-line vertex.
                // Self-line excluded so a vertex can't snap to a different
                // vertex of the same line being edited.
                const excludeKey = vertexEditState.isAdded
                    ? `added:${vertexEditState.type}:${vertexEditState.addedIdx}`
                    : `file:${vertexEditState.type}:${vertexEditState.pmIdx}`;
                const snap = findSnapCandidate({ lat, lng }, excludeKey);
                const map = getLeafletMap();
                if (snap) {
                    lat = snap.lat; lng = snap.lng;
                    try { e.target.setLatLng([lat, lng]); } catch (err) {}
                    if (map) showSnapIndicator(map, snap);
                } else {
                    clearSnapIndicator();
                }
                vertexEditState.currentCoords[curIdx] = { lat, lng };
                // v34.60: reposition midpoints DURING drag, not just on
                // dragend. Otherwise the adjacent ghost handles appear
                // "stuck" at the old midpoints and snap into place when
                // you drop the vertex. Just setLatLng per midhandle —
                // no marker recreation, cheap enough for 60fps drag.
                rebuildMidpointPositions();
                if (isActive) runUpdate();
            });
            marker.on('dragend', () => { clearSnapIndicator(); });
            marker.on('contextmenu', () => {
                if (!vertexEditState) return;
                if (vertexEditState.currentCoords.length <= 2) {
                    showKMLToast('Cannot delete vertex — a line needs at least 2 vertices. Discard the whole line instead.', 5000);
                    return;
                }
                const curIdx = vertexEditState.handles.indexOf(marker);
                if (curIdx < 0) return;
                vertexEditState.currentCoords.splice(curIdx, 1);
                rebuildVertexHandles();
                showKMLToast(`Vertex deleted — ${vertexEditState.currentCoords.length} left.`, 3500);
                updateVertexEditToolbarLabel();
                if (isActive) runUpdate();
            });
            // v34.61 Phase 3a: Ctrl+click a handle → branch a new line
            // starting at this vertex. Saves any current edits to the
            // parent line first, then enters draw mode seeded at the
            // vertex's current position. Same kmlType as parent (user
            // can change later if needed — usually they're branching
            // distro-from-distro or trans-from-trans).
            marker.on('click', (e) => {
                if (!vertexEditState) return;
                const oe = e && e.originalEvent;
                if (!oe || !oe.ctrlKey) return;
                const curIdx = vertexEditState.handles.indexOf(e.target);
                if (curIdx < 0) return;
                const src = vertexEditState.currentCoords[curIdx];
                if (!src || !Number.isFinite(src.lat) || !Number.isFinite(src.lng)) return;
                const seedCoord = { lat: src.lat, lng: src.lng };
                const parentType = vertexEditState.type;
                try { if (L.DomEvent) L.DomEvent.stop(oe); } catch (err) {}
                // Save current line's edits before branching out so the
                // user doesn't lose any drag/insert work they did.
                exitVertexEdit({ save: true, silent: true });
                enterDrawMode(parentType, seedCoord);
                showKMLToast(`Branching new ${parentType} line from vertex ${curIdx + 1}. Click to add vertices, then ✓ Save.`, 5000);
            });
            vertexEditState.handles.push(marker);
        });

        // Ghost midpoint handles — one between each pair of adjacent vertices.
        for (let i = 0; i < vertexEditState.currentCoords.length - 1; i++) {
            const a = vertexEditState.currentCoords[i];
            const b = vertexEditState.currentCoords[i + 1];
            const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
            const marker = L.marker([mid.lat, mid.lng], { icon: ghostIcon, zIndexOffset: 800 });
            marker.addTo(map);
            marker.on('click', () => {
                if (!vertexEditState) return;
                const curIdx = vertexEditState.midhandles.indexOf(marker);
                if (curIdx < 0) return;
                const a2 = vertexEditState.currentCoords[curIdx];
                const b2 = vertexEditState.currentCoords[curIdx + 1];
                if (!a2 || !b2) return;
                // Insert new vertex at the midpoint of segment (curIdx, curIdx+1)
                // → goes into currentCoords at position (curIdx + 1).
                const newVert = { lat: (a2.lat + b2.lat) / 2, lng: (a2.lng + b2.lng) / 2 };
                vertexEditState.currentCoords.splice(curIdx + 1, 0, newVert);
                rebuildVertexHandles();
                showKMLToast(`Vertex inserted — ${vertexEditState.currentCoords.length} now. Drag the new cyan handle to position.`, 4500);
                updateVertexEditToolbarLabel();
                if (isActive) runUpdate();
            });
            vertexEditState.midhandles.push(marker);
        }
    }

    function enterVertexEdit(type, pmIdx) {
        if (vertexEditState) exitVertexEdit({ save: false, silent: true });
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const features = kmlFeatures[kmlKey(siteID, type)];
        if (!features) { showKMLToast('KML not loaded yet — try again in a moment.', 3500); return; }
        const feature = features.find(f => f.pmIdx === pmIdx && f.type === 'line');
        if (!feature) {
            showKMLToast('Vertex edit is only supported on line features.', 4000);
            return;
        }
        const map = getLeafletMap();
        if (!map) { showKMLToast('Map not ready — try again in a moment.', 3000); return; }
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { L = null; }
        if (!L || typeof L.marker !== 'function' || typeof L.divIcon !== 'function') {
            showKMLToast('Leaflet not available — cannot add drag handles.', 4000);
            return;
        }
        // v34.130: route edits snap to REAL FP vertices — warm the cache.
        if (type === 'route') ensureRealFpVerts(siteID);
        // Use already-modified coords as the starting point if a modify op
        // exists, so re-edit picks up where the user left off (not a reset
        // to original).
        const startCoords = effectiveCoordsForFeature(siteID, type, pmIdx, feature.coords);
        vertexEditState = {
            type, pmIdx,
            originalCoords: feature.coords.map(c => ({ lat: c.lat, lng: c.lng })),
            currentCoords: startCoords.map(c => ({ lat: c.lat, lng: c.lng })),
            handles: [],
            toolbarEl: null,
        };
        // v34.57: delegate handle creation to rebuildVertexHandles
        // (shared with enterAddedVertexEdit + add/delete-vertex paths).
        // Builds both real cyan handles AND ghost midpoint handles.
        vertexEditState.handles = [];
        vertexEditState.midhandles = [];
        rebuildVertexHandles();
        buildVertexEditToolbar();
        showKMLToast(`Editing ${type} line #${pmIdx} — drag handles · click a dim midpoint to add vertex · M2 a handle to delete · Ctrl+click a handle to branch a new line · Save/Discard from toolbar.`, 7500);
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    // E4.1 (v34.47) — Vertex edit for a saved-but-uncommitted "green" line
    // that lives in commitOps.added (not in the original KML). Same UX as
    // enterVertexEdit, but reads coords from co.added[addedIdx] and writes
    // them back there on Save (not into co.ops as a modify).
    //
    // Live-drag feedback: when this is active, the render loop pulls coords
    // from vertexEditState.currentCoords instead of co.added[addedIdx].coords
    // (see the `co.added.forEach` block in shieldingFeaturePointsInSVG —
    // it checks vertexEditState.isAdded before reading from the array).
    function enterAddedVertexEdit(type, addedIdx) {
        if (vertexEditState) exitVertexEdit({ save: false, silent: true });
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const co = getCommitOps(siteID, type);
        const added = co.added && co.added[addedIdx];
        if (!added || !Array.isArray(added.coords) || added.coords.length < 2) {
            showKMLToast('Pending-add line not found or invalid.', 4000);
            return;
        }
        const map = getLeafletMap();
        if (!map) { showKMLToast('Map not ready — try again in a moment.', 3000); return; }
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { L = null; }
        if (!L || typeof L.marker !== 'function' || typeof L.divIcon !== 'function') {
            showKMLToast('Leaflet not available — cannot add drag handles.', 4000);
            return;
        }
        // v34.130: route edits snap to REAL FP vertices — warm the cache.
        if (type === 'route') ensureRealFpVerts(siteID);
        // co.added stores [[lng,lat],...] (KML order). Convert to {lat,lng}
        // for the handle math (same shape file lines use).
        const startCoords = added.coords.map(c => ({ lat: c[1], lng: c[0] }));
        vertexEditState = {
            type,
            addedIdx,
            isAdded: true,
            addedName: added.name || '(unnamed)',
            originalCoords: startCoords.map(c => ({ lat: c.lat, lng: c.lng })),
            currentCoords: startCoords.map(c => ({ lat: c.lat, lng: c.lng })),
            handles: [],
            toolbarEl: null,
        };
        // v34.57: delegate handle creation to rebuildVertexHandles.
        vertexEditState.handles = [];
        vertexEditState.midhandles = [];
        rebuildVertexHandles();
        buildVertexEditToolbar();
        showKMLToast(`Editing new ${type} line "${vertexEditState.addedName}" — drag handles · click a dim midpoint to add vertex · M2 a handle to delete · Ctrl+click a handle to branch a new line · Save/Discard.`, 7500);
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    function buildVertexEditToolbar() {
        if (!vertexEditState) return;
        const tb = document.createElement('div');
        tb.id = 'aim-vertex-edit-toolbar';
        tb.style.cssText = `
            position:fixed;bottom:100px;left:50%;transform:translateX(-50%);
            background:#1f2228;border:2px solid #14d2dc;border-radius:8px;
            padding:10px 16px;z-index:99999;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;
            color:#e6e6e6;display:flex;align-items:center;gap:12px;
            box-shadow:0 4px 16px rgba(0,0,0,0.5);
        `;
        const label = document.createElement('span');
        // v34.47: handle pending-add lines too. They have addedIdx
        // (and isAdded) instead of pmIdx — show "new <type> '<name>'".
        label.textContent = vertexEditState.isAdded
            ? `Editing new ${vertexEditState.type} line "${vertexEditState.addedName}" · ${vertexEditState.currentCoords.length} vertices`
            : `Editing ${vertexEditState.type} #${vertexEditState.pmIdx} · ${vertexEditState.currentCoords.length} vertices`;
        label.style.cssText = 'color:#7adfe6;font-weight:600';
        tb.appendChild(label);
        const saveBtn = document.createElement('button');
        saveBtn.textContent = '✓ Save edits';
        saveBtn.style.cssText = 'padding:7px 14px;background:#5fff5f;color:#000;border:none;border-radius:4px;cursor:pointer;font:inherit;font-weight:700';
        saveBtn.onclick = () => exitVertexEdit({ save: true });
        tb.appendChild(saveBtn);
        const discardBtn = document.createElement('button');
        discardBtn.textContent = '✗ Discard';
        discardBtn.style.cssText = 'padding:7px 14px;background:#3a3f48;color:#e6e6e6;border:none;border-radius:4px;cursor:pointer;font:inherit';
        discardBtn.onclick = () => exitVertexEdit({ save: false });
        tb.appendChild(discardBtn);
        document.body.appendChild(tb);
        vertexEditState.toolbarEl = tb;
    }

    function exitVertexEdit(opts) {
        if (!vertexEditState) return;
        const save = !!(opts && opts.save);
        const silent = !!(opts && opts.silent);
        const { type, pmIdx, addedIdx, isAdded, addedName,
                currentCoords, originalCoords, handles, midhandles, toolbarEl } = vertexEditState;
        if (save) {
            // Skip writing a no-op modify if nothing actually moved (within
            // tolerance — float drift from drag-end serialization shouldn't
            // create a phantom commit).
            const changed = currentCoords.length !== originalCoords.length ||
                            currentCoords.some((c, i) =>
                                Math.abs(c.lat - originalCoords[i].lat) > 1e-9 ||
                                Math.abs(c.lng - originalCoords[i].lng) > 1e-9);
            if (changed) {
                const siteID = getCurrentSiteID();
                const co = getCommitOps(siteID, type);
                if (isAdded) {
                    // v34.47: pending-add line edit → write coords back to
                    // co.added[addedIdx]. The line stays in co.added (still
                    // green/pending). Commit pushes the new coords to GitHub.
                    if (co.added && co.added[addedIdx]) {
                        co.added[addedIdx].coords = currentCoords.map(c => [c.lng, c.lat]);
                        setCommitOps(siteID, type, co);
                    }
                    const count = commitOpsCount(siteID, type);
                    if (!silent) showKMLToast(`Saved vertex edits to new ${type} line "${addedName}". ${count} pending commit${count === 1 ? '' : 's'} — commit from the panel.`, 5500);
                } else {
                    // v34.65: don't blow away a pending delete op with a
                    // modify. Previously this silently overwrote co.ops[pmIdx]
                    // so a "Mark for deletion" set during the same vertex
                    // edit session would vanish when the user hit Save.
                    const existingOp = co.ops[String(pmIdx)];
                    if (existingOp && existingOp.op === 'delete') {
                        if (!silent) showKMLToast(`${type} #${pmIdx} is marked for deletion — vertex edits discarded. Unmark deletion first if you want to keep edits.`, 6500);
                    } else {
                        co.ops[String(pmIdx)] = {
                            op: 'modify',
                            coords: currentCoords.map(c => [c.lng, c.lat]),
                        };
                        setCommitOps(siteID, type, co);
                        const count = commitOpsCount(siteID, type);
                        if (!silent) showKMLToast(`Saved vertex edits to ${type} #${pmIdx}. ${count} pending commit${count === 1 ? '' : 's'} — commit from the panel.`, 5500);
                    }
                }
            } else {
                if (!silent) showKMLToast(`No vertex changes to save.`, 2500);
            }
        } else {
            if (!silent) showKMLToast(`Discarded vertex edits.`, 3000);
        }
        handles.forEach(h => { try { h.remove(); } catch (e) {} });
        // v34.57: also remove ghost midpoint handles
        (midhandles || []).forEach(h => { try { h.remove(); } catch (e) {} });
        if (toolbarEl) { try { toolbarEl.remove(); } catch (e) {} }
        vertexEditState = null;
        clearSnapIndicator();
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    // ============================================================
    // E4 — Draw new line (click-to-add-vertex mode)
    //
    // Entry: enterDrawMode(type) — attaches Leaflet click handler to
    // the map; each click appends [lng,lat] to drawingState.coords.
    // Floating toolbar shows running vertex count + Save/Undo/Cancel.
    // Esc cancels.
    //
    // Save → opens a name input modal → on confirm, appends
    //   { name, coords:[[lng,lat],...] } to commitOps.added.
    // The next "Commit pending changes" batches it with any other ops.
    //
    // Drawing-in-progress line renders dashed-green (preview).
    // Saved-but-pending added lines render solid green.
    // Only one drawing session at a time across both types.
    // ============================================================
    // ============================================================
    // Live draw preview (v34.130) — a rubber-band segment from the last
    // placed vertex to the cursor, wearing the same piggybacked FP/FFZ
    // buffers as the committed geometry, so the corridor is visible
    // BEFORE the click lands. Updated straight from mousemove (a handful
    // of tiny paths — no full runUpdate, which costs 50–150 ms on dense
    // sites and would turn the draw cursor to sludge). The paths carry
    // CUSTOM_BUFFER_ATTR so the normal wipe/rebuild removes them; the
    // next mousemove repaints.
    // ============================================================
    // v34.131 REWRITE: the live preview now lives in its OWN SVG overlay
    // appended to `.leaflet-container` — a SIBLING of `.leaflet-map-pane`,
    // which is what the MutationObserver watches. v34.130 inserted the
    // preview into the observed overlay-pane SVG, so every mousemove fired
    // the observer → debounced wipe/rebuild every 300 ms → the whole
    // drawing blinked in and out. Container-pixel coordinates, no CTM math.
    const DRAW_LIVE_SVG_ID = 'aim-draw-live-svg';
    function clearDrawLivePreview() {
        const el = document.getElementById(DRAW_LIVE_SVG_ID);
        if (el) { try { el.remove(); } catch (e) {} }
    }
    function updateDrawLivePreview() {
        if (!drawingState || !drawingState.cursor || !drawingState.coords.length) { clearDrawLivePreview(); return; }
        const map = getLeafletMap();
        if (!map || typeof map.latLngToContainerPoint !== 'function') return;
        const container = map.getContainer ? map.getContainer() : document.querySelector('.leaflet-container');
        if (!container) return;
        let svg = document.getElementById(DRAW_LIVE_SVG_ID);
        if (!svg || svg.parentNode !== container) {
            clearDrawLivePreview();
            svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.id = DRAW_LIVE_SVG_ID;
            // z-index 640: above the overlay pane (400) and markers (600),
            // below tooltips (650) / popups (700).
            svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:640';
            container.appendChild(svg);
        }
        const last = drawingState.coords[drawingState.coords.length - 1];
        let pA, pB;
        try {
            pA = map.latLngToContainerPoint([last[1], last[0]]);
            pB = map.latLngToContainerPoint([drawingState.cursor.lat, drawingState.cursor.lng]);
        } catch (e) { return; }
        if (!pA || !pB) return;
        const d = `M ${pA.x} ${pA.y} L ${pB.x} ${pB.y}`;
        let pxPerFt = 0;
        // /1000 baseline: latLngToLayerPoint rounds, ftToPx(map,1) is 0.
        try { pxPerFt = ftToPx(map, 1000) / 1000; } catch (e) {}
        const numTog = (key, fb) => { const v = Number(toggleState[key]); return isNaN(v) ? fb : v; };
        const parts = [];
        const mk = (stroke, opacity, width, dash) => {
            parts.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${width}"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-linejoin="round" stroke-linecap="round"/>`);
        };
        const type = drawingState.type;
        // Build bottom-up: outer band, inner band, then the dashed line.
        if (toggleState[`${type}.buffer`] === true && pxPerFt > 0) {
            if (drawingState.shape === 'polygon') {
                if (toggleState['ffz.buffer'] !== false) {
                    mk(toggleState['ffz.color'] || '#5fff5f', numTog('ffz.opacity', 0.4), 2 * numTog('ffz.distance', 15) * pxPerFt);
                }
            } else {
                if (toggleState['fp.65ft-band'] !== false) {
                    mk(toggleState['fp.65ft-color'] || toggleState['fp.color'] || '#1ca0de', numTog('fp.65ft-opacity', 0.225), 2 * numTog('fp.65ft-distance', 65) * pxPerFt);
                }
                if (toggleState['fp.buffer'] !== false) {
                    mk(toggleState['fp.color'] || '#1ca0de', numTog('fp.opacity', 0.5), 2 * numTog('fp.distance', 40) * pxPerFt);
                }
            }
        }
        mk('#5fff5f', 0.85, Number(toggleState[`${type}.thickness`]) || 4, '6 4');
        svg.innerHTML = parts.join('');
    }

    // v34.126: optional `shape` param — 'polygon' draws a closed ring
    // (needs ≥3 vertices, commits as a KML Polygon); anything else draws
    // a line as before.
    function enterDrawMode(type, seedCoord, shape) {
        if (drawingState) exitDrawMode({ silent: true });
        if (vertexEditState) exitVertexEdit({ save: false, silent: true });
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded.', 3000); return; }
        const map = getLeafletMap();
        if (!map || typeof map.on !== 'function') { showKMLToast('Map not ready.', 3000); return; }
        drawingState = { type, shape: shape === 'polygon' ? 'polygon' : 'line', coords: [], cursor: null, clickHandler: null, escHandler: null, toolbarEl: null, seeded: false };
        // v34.130: route draws snap to REAL FP vertices — warm the cache
        // now so the first hover already shows the purple snap ring.
        if (type === 'route') ensureRealFpVerts(siteID);
        // v34.61 Phase 3a: branch-from-vertex. If a seedCoord is provided,
        // push it as the first vertex of the new line so the line starts
        // attached to the source vertex. drawingState.seeded marks the
        // branch flavor for the toolbar label.
        if (seedCoord && Number.isFinite(seedCoord.lat) && Number.isFinite(seedCoord.lng)) {
            drawingState.coords.push([seedCoord.lng, seedCoord.lat]);
            drawingState.seeded = true;
        }
        const addDrawVertex = (ll) => {
            if (!drawingState || !ll) return;
            let lat = ll.lat, lng = ll.lng;
            // v34.63 Phase 3b: snap click placement to nearby vertex.
            // Excludes our own in-progress draw line.
            const snap = findSnapCandidate({ lat, lng }, 'draw');
            if (snap) { lat = snap.lat; lng = snap.lng; }
            clearSnapIndicator();
            drawingState.coords.push([lng, lat]);
            updateDrawToolbar();
            if (isActive) runUpdate();
        };
        // v34.131 REWRITE: clicks are captured at the DOM level (capture
        // phase on the map container), NOT via map.on('click'). Percepto's
        // interactive layers (native FPs, entity polygons) swallow map
        // clicks — which made it impossible to place a vertex ON an
        // existing FP vertex: the purple snap ring showed, but the click
        // never reached Leaflet's map handler. Capture-phase beats them
        // all; we stopPropagation so Percepto doesn't ALSO react (e.g.
        // select the FP you're snapping to) while drawing.
        const drawContainer = map.getContainer ? map.getContainer() : null;
        const onDomDown = (ev) => {
            if (!drawingState || ev.button !== 0) return;
            drawingState._downPt = { x: ev.clientX, y: ev.clientY };
        };
        const onDomClick = (ev) => {
            if (!drawingState || ev.button !== 0) return;
            if (ev.target && typeof ev.target.closest === 'function'
                && ev.target.closest('.leaflet-control-container')) return; // zoom buttons etc.
            // A click that ended a drag-pan isn't a vertex placement.
            const dp = drawingState._downPt;
            if (dp && (Math.abs(ev.clientX - dp.x) > 5 || Math.abs(ev.clientY - dp.y) > 5)) return;
            ev.preventDefault();
            ev.stopPropagation();
            let ll = null;
            try { ll = map.mouseEventToLatLng(ev); } catch (e) {}
            if (!ll) {
                try {
                    const cp = map.mouseEventToContainerPoint(ev);
                    ll = map.containerPointToLatLng(cp);
                } catch (e) {}
            }
            addDrawVertex(ll);
        };
        // Also eat dblclick so Leaflet's double-click zoom can't fire from
        // rapid vertex placement.
        const onDomDbl = (ev) => {
            if (!drawingState) return;
            ev.preventDefault();
            ev.stopPropagation();
        };
        if (drawContainer) {
            drawContainer.addEventListener('mousedown', onDomDown, true);
            drawContainer.addEventListener('click', onDomClick, true);
            drawContainer.addEventListener('dblclick', onDomDbl, true);
        }
        drawingState.domDownHandler = onDomDown;
        drawingState.domClickHandler = onDomClick;
        drawingState.domDblHandler = onDomDbl;
        drawingState.domContainer = drawContainer;
        // v34.63 Phase 3b: live snap-preview during draw — show the
        // yellow ring under the cursor when within tolerance so the
        // user knows their next click will snap.
        const onMove = (e) => {
            if (!drawingState) return;
            const ll = e.latlng;
            if (!ll) return;
            const snap = findSnapCandidate({ lat: ll.lat, lng: ll.lng }, 'draw');
            const m = getLeafletMap();
            if (snap && m) showSnapIndicator(m, snap);
            else clearSnapIndicator();
            // v34.130: rubber-band preview with live buffers — track the
            // (post-snap) cursor and repaint the preview segment.
            drawingState.cursor = snap ? { lat: snap.lat, lng: snap.lng } : { lat: ll.lat, lng: ll.lng };
            updateDrawLivePreview();
        };
        try { map.on('mousemove', onMove); } catch (e) {}
        drawingState.moveHandler = onMove;
        // v34.132: repaint the rubber band while the MAP moves (WASD nav /
        // drag-pan) — container-pixel anchors go stale during a pan until
        // the next mousemove, so the preview looked unanchored from the
        // last vertex mid-pan.
        const onMapMove = () => { if (drawingState) updateDrawLivePreview(); };
        try { map.on('move', onMapMove); } catch (e) {}
        drawingState.mapMoveHandler = onMapMove;
        const onEsc = (e) => { if (e.key === 'Escape') exitDrawMode({ silent: false }); };
        window.addEventListener('keydown', onEsc, true);
        drawingState.escHandler = onEsc;
        // Crosshair cursor so it's obvious clicks are being captured
        const container = map.getContainer ? map.getContainer() : null;
        if (container) container.style.cursor = 'crosshair';
        buildDrawToolbar();
        if (drawingState.seeded && isActive) runUpdate();
        // v34.46: removed the showKMLToast announcement — the floating
        // green draw-toolbar (with vertex count + Save/Undo/Cancel) is
        // already on-screen and tells the user the same thing without
        // covering the map. User feedback: "I like the green one better".
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    function buildDrawToolbar() {
        if (!drawingState) return;
        const tb = document.createElement('div');
        tb.id = 'aim-draw-toolbar';
        tb.style.cssText = `
            position:fixed;bottom:100px;left:50%;transform:translateX(-50%);
            background:#1f2228;border:2px solid #5fff5f;border-radius:8px;
            padding:10px 16px;z-index:99999;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;
            color:#e6e6e6;display:flex;align-items:center;gap:12px;
            box-shadow:0 4px 16px rgba(0,0,0,0.5);
        `;
        const label = document.createElement('span');
        label.id = 'aim-draw-label';
        const initN = drawingState.coords.length;
        const shapeWord = drawingState.shape === 'polygon' ? 'polygon' : 'line';
        const minV = drawingState.shape === 'polygon' ? 3 : 2;
        label.textContent = drawingState.seeded
            ? `Branching new ${drawingState.type} ${shapeWord} · ${initN} vertex${initN === 1 ? '' : 'es'}${initN < minV ? ` (need ≥${minV} — click to add)` : ''}`
            : `Drawing ${drawingState.type} ${shapeWord} · 0 vertices (need ≥${minV})`;
        label.style.cssText = 'color:#5fff5f;font-weight:600';
        tb.appendChild(label);
        const saveBtn = document.createElement('button');
        saveBtn.textContent = '✓ Save';
        saveBtn.setAttribute('data-role', 'save');
        saveBtn.style.cssText = 'padding:7px 14px;background:#5fff5f;color:#000;border:none;border-radius:4px;cursor:pointer;font:inherit;font-weight:700;opacity:0.4';
        saveBtn.disabled = true;
        saveBtn.onclick = () => finishDrawing();
        tb.appendChild(saveBtn);
        const undoBtn = document.createElement('button');
        undoBtn.textContent = '↶ Undo vertex';
        undoBtn.style.cssText = 'padding:7px 14px;background:#3a3f48;color:#e6e6e6;border:none;border-radius:4px;cursor:pointer;font:inherit';
        undoBtn.onclick = () => {
            if (!drawingState || drawingState.coords.length === 0) return;
            drawingState.coords.pop();
            updateDrawToolbar();
            if (isActive) runUpdate();
        };
        tb.appendChild(undoBtn);
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = '✗ Cancel';
        cancelBtn.style.cssText = 'padding:7px 14px;background:#3a3f48;color:#e6e6e6;border:none;border-radius:4px;cursor:pointer;font:inherit';
        cancelBtn.onclick = () => exitDrawMode({ silent: false });
        tb.appendChild(cancelBtn);
        document.body.appendChild(tb);
        drawingState.toolbarEl = tb;
    }

    function updateDrawToolbar() {
        if (!drawingState || !drawingState.toolbarEl) return;
        const n = drawingState.coords.length;
        const shapeWord = drawingState.shape === 'polygon' ? 'polygon' : 'line';
        const minV = drawingState.shape === 'polygon' ? 3 : 2;
        const label = drawingState.toolbarEl.querySelector('#aim-draw-label');
        if (label) {
            const verb = drawingState.seeded ? 'Branching new' : 'Drawing';
            label.textContent = `${verb} ${drawingState.type} ${shapeWord} · ${n} vertex${n === 1 ? '' : 'es'}${n < minV ? ` (need ≥${minV})` : ''}`;
        }
        const saveBtn = drawingState.toolbarEl.querySelector('button[data-role="save"]');
        if (saveBtn) {
            saveBtn.disabled = n < minV;
            saveBtn.style.opacity = saveBtn.disabled ? '0.4' : '1';
            saveBtn.style.cursor = saveBtn.disabled ? 'not-allowed' : 'pointer';
        }
    }

    function finishDrawing() {
        if (!drawingState) return;
        const isPoly = drawingState.shape === 'polygon';
        if (drawingState.coords.length < (isPoly ? 3 : 2)) return;
        const type = drawingState.type;
        const coords = drawingState.coords.slice();
        const shapeWord = isPoly ? 'polygon' : 'line';
        showNameInputModal(type, (name) => {
            if (name === null) return; // user cancelled the name modal
            const siteID = getCurrentSiteID();
            if (!siteID) { showKMLToast('No site loaded — drawing discarded.', 4000); exitDrawMode({ silent: true }); return; }
            const co = getCommitOps(siteID, type);
            const finalName = (name && name.trim()) || `New ${type} ${shapeWord} (added ${new Date().toISOString().substring(0, 10)})`;
            // `shape` only stored for polygons — line items keep the legacy
            // shape-less form so older pending entries stay compatible.
            const item = { name: finalName, coords };
            if (isPoly) item.shape = 'polygon';
            co.added.push(item);
            setCommitOps(siteID, type, co);
            const count = commitOpsCount(siteID, type);
            showKMLToast(`Added new ${type} ${shapeWord} "${finalName}". ${count} pending commit${count === 1 ? '' : 's'} — commit from the panel.`, 6000);
            exitDrawMode({ silent: true });
        }, shapeWord);
    }

    function exitDrawMode(opts) {
        if (!drawingState) return;
        const silent = !!(opts && opts.silent);
        const { moveHandler, mapMoveHandler, escHandler, toolbarEl, domContainer, domDownHandler, domClickHandler, domDblHandler } = drawingState;
        const map = getLeafletMap();
        if (domContainer) {
            try { domContainer.removeEventListener('mousedown', domDownHandler, true); } catch (e) {}
            try { domContainer.removeEventListener('click', domClickHandler, true); } catch (e) {}
            try { domContainer.removeEventListener('dblclick', domDblHandler, true); } catch (e) {}
        }
        if (map && moveHandler) { try { map.off('mousemove', moveHandler); } catch (e) {} }
        if (map && mapMoveHandler) { try { map.off('move', mapMoveHandler); } catch (e) {} }
        if (escHandler) { try { window.removeEventListener('keydown', escHandler, true); } catch (e) {} }
        if (toolbarEl) { try { toolbarEl.remove(); } catch (e) {} }
        const container = map && map.getContainer ? map.getContainer() : null;
        if (container) container.style.cursor = '';
        if (!silent) showKMLToast('Drawing cancelled.', 2500);
        drawingState = null;
        clearSnapIndicator();
        clearDrawLivePreview();
        if (isActive) runUpdate();
        try { broadcastPowerLineStatus(); } catch (e) {}
    }

    // Small modal for naming a newly-drawn line. Optional input;
    // callback receives the entered string (possibly empty, never
    // trimmed) on Save, or null on Cancel. Enter saves, Esc cancels.
    function showNameInputModal(type, callback, shapeWord) {
        const existing = document.getElementById('aim-name-modal');
        if (existing) existing.remove();
        const backdrop = document.createElement('div');
        backdrop.id = 'aim-name-modal';
        backdrop.style.cssText = `
            position:fixed;inset:0;background:rgba(0,0,0,0.55);
            z-index:99999;display:flex;align-items:center;justify-content:center;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
        `;
        const box = document.createElement('div');
        box.style.cssText = `
            background:#1f2228;border:2px solid #14d2dc;border-radius:8px;
            padding:22px;min-width:360px;max-width:80vw;color:#e6e6e6;
            box-shadow:0 8px 28px rgba(0,0,0,0.6);
        `;
        const title = document.createElement('div');
        title.textContent = `Name for the new ${type} ${shapeWord || 'line'} (optional):`;
        title.style.cssText = 'margin-bottom:10px;color:#7adfe6;font-size:13px;text-transform:uppercase;letter-spacing:0.5px';
        box.appendChild(title);
        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = `e.g. Mainline 3940 spur`;
        input.style.cssText = 'width:100%;box-sizing:border-box;padding:9px 10px;background:#0f1216;border:1px solid #3a3f48;border-radius:4px;color:#e6e6e6;font:inherit;font-size:14px;margin-bottom:16px';
        box.appendChild(input);
        const helper = document.createElement('div');
        helper.style.cssText = 'font-size:11px;color:#888;margin-bottom:14px';
        helper.textContent = 'Leave blank to auto-name. Enter to save, Esc to cancel.';
        box.appendChild(helper);
        const btns = document.createElement('div');
        btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = 'Cancel';
        cancelBtn.style.cssText = 'padding:8px 16px;background:#3a3f48;color:#e6e6e6;border:none;border-radius:4px;cursor:pointer;font:inherit';
        cancelBtn.onclick = () => { try { backdrop.remove(); } catch (e) {} callback(null); };
        btns.appendChild(cancelBtn);
        const saveBtn = document.createElement('button');
        saveBtn.textContent = `Save ${shapeWord || 'line'}`;
        saveBtn.style.cssText = 'padding:8px 16px;background:#5fff5f;color:#000;border:none;border-radius:4px;cursor:pointer;font:inherit;font-weight:700';
        saveBtn.onclick = () => { const v = input.value; try { backdrop.remove(); } catch (e) {} callback(v); };
        btns.appendChild(saveBtn);
        box.appendChild(btns);
        backdrop.appendChild(box);
        document.body.appendChild(backdrop);
        setTimeout(() => { try { input.focus(); } catch (e) {} }, 0);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
            else if (e.key === 'Escape') { e.preventDefault(); cancelBtn.click(); }
        });
    }

    // Right-click on a pending-add line — only option is Discard
    // (no hide/delete/modify since the line doesn't exist on disk yet).
    function showAddedLineContextMenu(x, y, type, addedIdx) {
        closeKMLContextMenu();
        const siteID = getCurrentSiteID();
        if (!siteID) return;
        const co = getCommitOps(siteID, type);
        const item = co.added[addedIdx];
        if (!item) return;
        const menu = document.createElement('div');
        menu.id = KML_CTX_MENU_ID;
        menu.style.cssText = `
            position:fixed;left:${x}px;top:${y}px;z-index:99999;
            background:#1f2228;border:1px solid rgba(95,255,95,0.5);border-radius:6px;
            box-shadow:0 4px 16px rgba(0,0,0,0.5);
            padding:4px 0;min-width:200px;
            font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;
            color:#e6e6e6;
        `;
        const header = document.createElement('div');
        header.style.cssText = 'padding:4px 12px;color:#5fff5f;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:2px';
        header.textContent = `NEW ${kmlTypeLabel(type)} (pending)`;
        menu.appendChild(header);
        const nameLine = document.createElement('div');
        nameLine.style.cssText = 'padding:4px 12px;color:#9ad;font-size:11px;border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:2px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        nameLine.textContent = item.name || '(no name)';
        menu.appendChild(nameLine);
        // v34.131: vertex edit for pending-add lines straight from this
        // menu. It existed (enterAddedVertexEdit, v34.47) but was only
        // reachable through the Power Line Editor's M1 flow — which
        // ignores routes entirely, leaving green route lines uneditable.
        const editAction = document.createElement('button');
        editAction.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 12px;background:transparent;border:none;color:#ffd96b;cursor:pointer;font:inherit';
        editAction.onmouseenter = () => { editAction.style.background = 'rgba(255,217,107,0.18)'; };
        editAction.onmouseleave = () => { editAction.style.background = 'transparent'; };
        editAction.textContent = '✏️  Edit vertices (drag ends · click midpoints to add)';
        editAction.onclick = (e) => {
            e.stopPropagation();
            closeKMLContextMenu();
            enterAddedVertexEdit(type, addedIdx);
        };
        menu.appendChild(editAction);
        const discardAction = document.createElement('button');
        discardAction.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 12px;background:transparent;border:none;color:#ff8585;cursor:pointer;font:inherit';
        discardAction.onmouseenter = () => { discardAction.style.background = 'rgba(255,80,80,0.18)'; };
        discardAction.onmouseleave = () => { discardAction.style.background = 'transparent'; };
        discardAction.textContent = '🗑  Discard this new line';
        discardAction.onclick = (e) => {
            e.stopPropagation();
            const co2 = getCommitOps(siteID, type);
            co2.added.splice(addedIdx, 1);
            setCommitOps(siteID, type, co2);
            const count = commitOpsCount(siteID, type);
            showKMLToast(`Discarded new ${type} line. ${count} pending commit${count === 1 ? '' : 's'}.`, 3500);
            closeKMLContextMenu();
            if (isActive) runUpdate();
        };
        menu.appendChild(discardAction);
        document.body.appendChild(menu);
        const r = menu.getBoundingClientRect();
        if (r.right > window.innerWidth) menu.style.left = `${window.innerWidth - r.width - 4}px`;
        if (r.bottom > window.innerHeight) menu.style.top = `${window.innerHeight - r.height - 4}px`;
        setTimeout(() => {
            kmlMenuOutsideListener = (e) => {
                if (menu.contains(e.target)) return;
                closeKMLContextMenu();
            };
            document.addEventListener('mousedown', kmlMenuOutsideListener, true);
        }, 0);
    }

    // Converts the current site's KML features into SVG-user-space point
    // arrays using the Leaflet map's projection. Returns [] if the map
    // isn't available yet (the next runUpdate will retry).
    // Cached per-tick by callers if they need it twice.
    function shieldingFeaturePointsInSVG(type) {
        const siteID = getCurrentSiteID();
        if (!siteID) return [];
        const features = kmlFeatures[kmlKey(siteID, type)] || [];
        const co = getCommitOps(siteID, type);
        const hasDrawing = drawingState && drawingState.type === type && drawingState.coords.length >= 2;
        // Bail only if there's truly nothing to render — file empty AND
        // no pending-add lines AND no drawing in progress.
        if (!features.length && !co.added.length && !hasDrawing) return [];
        const map = getLeafletMap();
        if (!map || typeof map.latLngToContainerPoint !== 'function') return [];
        const container = map.getContainer ? map.getContainer() : document.querySelector('.leaflet-container');
        if (!container) return [];
        const svg = document.querySelector('.leaflet-overlay-pane svg');
        if (!svg) return [];
        let ctm;
        try { ctm = svg.getScreenCTM(); } catch (e) { return []; }
        if (!ctm) return [];
        const inv = ctm.inverse();
        const cRect = container.getBoundingClientRect();
        const projectCoords = (coordsArr) => {
            // latLngToContainerPoint = pixel offset from the map container's
            // top-left, accounting for all current pan/zoom. Add container's
            // screen position, then invert SVG CTM to land in SVG user space.
            const pts = [];
            for (let i = 0; i < coordsArr.length; i++) {
                const c = coordsArr[i];
                let cp;
                try { cp = map.latLngToContainerPoint([c.lat, c.lng]); } catch (e) { continue; }
                if (!cp) continue;
                const svgPt = svg.createSVGPoint();
                svgPt.x = cRect.left + cp.x;
                svgPt.y = cRect.top + cp.y;
                const p = svgPt.matrixTransform(inv);
                pts.push({ x: p.x, y: p.y });
            }
            return pts;
        };
        const out = [];
        // 1. File features (with effective coords from active edit / saved modify)
        features.forEach(f => {
            const coords = effectiveCoordsForFeature(siteID, type, f.pmIdx, f.coords);
            const pts = projectCoords(coords);
            if (pts.length >= 2) out.push({
                type: f.type, points: pts,
                pmIdx: f.pmIdx, visible: f.visible,
            });
        });
        // 2. Pending-add lines from commitOps.added. v34.47: if THIS
        // added line is currently in vertex edit, pull coords from
        // vertexEditState.currentCoords for live-drag visual feedback.
        co.added.forEach((added, addedIdx) => {
            if (!Array.isArray(added.coords) || added.coords.length < 2) return;
            let coords;
            if (vertexEditState && vertexEditState.isAdded &&
                vertexEditState.type === type && vertexEditState.addedIdx === addedIdx) {
                coords = vertexEditState.currentCoords;
            } else {
                coords = added.coords.map(c => ({ lat: c[1], lng: c[0] }));
            }
            const pts = projectCoords(coords);
            if (pts.length >= 2) out.push({
                type: 'line', points: pts,
                addedIdx, visible: true,
                shape: added.shape === 'polygon' ? 'polygon' : 'line',
            });
        });
        // 3. Drawing in progress (preview)
        if (hasDrawing) {
            const coords = drawingState.coords.map(c => ({ lat: c[1], lng: c[0] }));
            const pts = projectCoords(coords);
            if (pts.length >= 2) out.push({
                type: 'line', points: pts,
                drawing: true, visible: true,
                shape: drawingState.shape === 'polygon' ? 'polygon' : 'line',
            });
        }
        return out;
    }

    // Leaflet creates the overlay-pane <svg> LAZILY — only when the first
    // vector layer (Path/Polyline/Polygon) is added to the map. On a site
    // with zero native Percepto entities (a brand-new site that's just
    // ortho + power lines, e.g. 1591) Percepto adds no vector layer, so
    // Leaflet never builds the SVG and our KML shielding has nowhere to
    // draw — every renderShielding() bails at the `if (!svg) return`.
    // (Diagnosed 2026-06-08: KML loaded 827 features but rendered nothing
    // until the user dropped an FFZ, which created the SVG.) Fix: force
    // Leaflet to make its SVG renderer ourselves. L.svg().addTo(map) builds
    // the <svg><g></g> structure synchronously and keeps its transform /
    // viewBox synced on zoom/pan, so the existing getScreenCTM +
    // latLngToContainerPoint projection keeps working unchanged.
    function ensureOverlaySvg() {
        if (document.querySelector('.leaflet-overlay-pane svg')) return true;
        const map = getLeafletMap();
        if (!map) return false;
        let L;
        try { L = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window).L; } catch (e) { L = null; }
        if (!L || typeof L.svg !== 'function') return false;
        try {
            L.svg().addTo(map);
            console.log(`${TAG} created overlay-pane SVG renderer (site has no native vector layers yet)`);
        } catch (e) {
            console.error(`${TAG} failed to force overlay-pane SVG:`, e);
            return false;
        }
        return !!document.querySelector('.leaflet-overlay-pane svg');
    }

    function renderShielding() {
        const siteID = getCurrentSiteID();
        if (!siteID) return;
        // Lazy-fetch if any type isn't loaded yet.
        const needsFetch = KML_TYPES.some(t => {
            const k = kmlKey(siteID, t);
            return !kmlFeatures[k] && !kmlFetching.has(k) && !kmlMissing.has(k);
        });
        if (needsFetch) fetchKMLForSite(siteID);
        // If we have features to draw but Leaflet hasn't made the overlay
        // SVG (entity-less site), make it ourselves before querying for it.
        const haveFeatures = KML_TYPES.some(t => (kmlFeatures[kmlKey(siteID, t)] || []).length > 0);
        if (haveFeatures) ensureOverlaySvg();
        const svg = document.querySelector('.leaflet-overlay-pane svg');
        if (!svg) return;
        const g = svg.querySelector('g');
        if (!g) return;
        // Render in KML_TYPES order — distro, then trans (paints on top,
        // matching its more-dangerous status), then proposed routes on top
        // of both (they're what the user is actively planning).
        KML_TYPES.forEach(type => renderShieldingType(type, g));
    }

    function renderShieldingType(type, g) {
        if (!toggleState[`${type}.show`] || !toggleState[`${type}.outline`]) return;
        const feats = shieldingFeaturePointsInSVG(type);
        if (!feats.length) return;
        const defaults = type === 'trans'
            ? { color: '#ff3030', opacity: 0.9, thickness: 4 }
            : (type === 'route'
                ? { color: '#ff9100', opacity: 0.9, thickness: 4 }
                : { color: '#ffd700', opacity: 0.9, thickness: 3 });
        const stroke = toggleState[`${type}.color`] || defaults.color;
        const opacity = Number(toggleState[`${type}.opacity`]);
        const opStr = String(isNaN(opacity) ? defaults.opacity : opacity);
        const thickness = Number(toggleState[`${type}.thickness`]) || defaults.thickness;
        // v34.126: polygon fill (route category exposes the controls; the
        // logic is type-generic so other categories inherit it if their
        // KMLs ever ship polygons). Fill only paints on polygon features
        // in their normal visible state — hidden ghosts and delete-marked
        // shapes stay outline-only so their dash state reads clearly.
        const fillOn = toggleState[`${type}.fill`] === true;
        const fillOpN = Number(toggleState[`${type}.fill-opacity`]);
        const fillOpacity = isNaN(fillOpN) ? 0.25 : fillOpN;
        // v34.129 (was a standalone 200 ft halo in v34.127): buffers now
        // PIGGYBACK the real categories' settings — a route PATH is a
        // future Flight Path, so it wears the FP 40 ft + 65 ft bands
        // (fp.distance/color/opacity + fp.65ft-*, honoring fp.buffer and
        // fp.65ft-band); a route POLYGON is a future FFZ, so it wears the
        // FFZ buffer (ffz.distance/color/opacity, honoring ffz.buffer).
        // One route toggle enables the treatment; every size/color/opacity
        // follows the FP/FFZ cards so a proposed route previews exactly
        // like the real entity it becomes. Widths are METRIC (ft → px at
        // current zoom via ftToPx) so they scale with zoom like native
        // buffers.
        const bufferOn = toggleState[`${type}.buffer`] === true;
        let pxPerFt = 0;
        if (bufferOn) {
            const bmap = getLeafletMap();
            // v34.131 FIX: Leaflet's latLngToLayerPoint ROUNDS to integer
            // pixels, so ftToPx(map, 1) returned 0 at normal zooms and every
            // band width computed to 0 (invisible buffers). Measure a big
            // baseline and divide instead.
            if (bmap) { try { pxPerFt = ftToPx(bmap, 1000) / 1000; } catch (e) { pxPerFt = 0; } }
        }
        const numTog = (key, fb) => { const v = Number(toggleState[key]); return isNaN(v) ? fb : v; };
        const mkBand = (d, ft, color, opacity) => {
            if (!(pxPerFt > 0) || !(ft > 0)) return;
            const b = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            b.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
            b.setAttribute('data-buffer-kind', `kml-${type}-halo`);
            b.setAttribute('d', d);
            b.setAttribute('fill', 'none');
            b.setAttribute('stroke', color);
            b.setAttribute('stroke-opacity', String(opacity));
            // ×2: distance is per SIDE, stroke-width spans both sides.
            b.setAttribute('stroke-width', String(2 * ft * pxPerFt));
            b.setAttribute('stroke-linejoin', 'round');
            b.setAttribute('stroke-linecap', 'round');
            b.setAttribute('pointer-events', 'none');
            // Inserted at g.firstChild AFTER the feature path (and after any
            // previous band), so stacking ends up outer-band < inner-band
            // < line — same darker-inner / lighter-outer read as real FPs.
            if (g.firstChild) g.insertBefore(b, g.firstChild);
            else g.appendChild(b);
        };
        const addBufferHalo = (d, isPolygonFeature) => {
            if (!bufferOn) return;
            if (isPolygonFeature) {
                if (toggleState['ffz.buffer'] === false) return;
                mkBand(d, numTog('ffz.distance', 15), toggleState['ffz.color'] || '#5fff5f', numTog('ffz.opacity', 0.4));
            } else {
                if (toggleState['fp.buffer'] !== false) {
                    mkBand(d, numTog('fp.distance', 40), toggleState['fp.color'] || '#1ca0de', numTog('fp.opacity', 0.5));
                }
                if (toggleState['fp.65ft-band'] !== false) {
                    mkBand(d, numTog('fp.65ft-distance', 65),
                        toggleState['fp.65ft-color'] || toggleState['fp.color'] || '#1ca0de',
                        numTog('fp.65ft-opacity', 0.225));
                }
            }
        };
        // E1 editing state — only relevant when at least one of edit-mode
        // or show-hidden is on. pointer-events stays 'none' otherwise so
        // Leaflet's own interaction (drag-pan over an empty area) isn't
        // intercepted by our overlay paths.
        const editMode = toggleState[`${type}.edit-mode`] === true;
        const showHidden = toggleState[`${type}.show-hidden`] === true;
        const siteID = getCurrentSiteID();
        feats.forEach(f => {
            // E4: pending-add lines and drawing-in-progress preview render
            // ahead of all the file-feature visual logic (no pmIdx, no hide
            // check). Always visible.
            if (f.addedIdx !== undefined || f.drawing) {
                // v34.126: pending/preview polygons render closed, with a
                // translucent green fill so the drawn area reads as an area.
                const isPendingPoly = f.shape === 'polygon';
                const d = pointsToPathD(f.points, isPendingPoly);
                if (!d) return;
                const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                p.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
                p.setAttribute('data-buffer-kind', `kml-${type}`);
                p.setAttribute('data-kml-type', type);
                p.setAttribute('d', d);
                if (isPendingPoly && f.points.length >= 3) {
                    p.setAttribute('fill', '#5fff5f');
                    p.setAttribute('fill-opacity', '0.15');
                    p.setAttribute('fill-rule', 'evenodd');
                } else {
                    p.setAttribute('fill', 'none');
                }
                p.setAttribute('stroke', '#5fff5f');
                p.setAttribute('stroke-linejoin', 'round');
                p.setAttribute('stroke-linecap', 'round');
                if (f.addedIdx !== undefined) {
                    // Saved pending-add → solid green, slightly thicker
                    p.setAttribute('data-kml-added-idx', String(f.addedIdx));
                    p.setAttribute('stroke-opacity', '0.95');
                    p.setAttribute('stroke-width', String(thickness + 1));
                    // v34.59: ALWAYS clickable — these are transient user-
                    // drawn lines that haven't been committed yet. There's
                    // no scenario where the user wants them un-interactive
                    // (M1 = edit vertices, M2 = discard menu). Previously
                    // gated on editMode but green lines silently lost
                    // clickability in some setups even with edit mode on
                    // (yellow lines worked from the same render — root
                    // cause unclear, this is the brute-force fix).
                    p.setAttribute('class', 'leaflet-interactive');
                    p.setAttribute('pointer-events', 'visibleStroke');
                } else {
                    // Drawing-in-progress preview → dashed green, no right-click
                    p.setAttribute('stroke-opacity', '0.85');
                    p.setAttribute('stroke-width', String(thickness));
                    p.setAttribute('stroke-dasharray', '6 4');
                    p.setAttribute('pointer-events', 'none');
                }
                if (g.firstChild) g.insertBefore(p, g.firstChild);
                else g.appendChild(p);
                // Buffers on pending/preview too — positioning against the
                // real FP/FFZ corridor BEFORE committing is the whole point
                // (the line itself stays green to read as pending).
                addBufferHalo(d, isPendingPoly);
                return;
            }
            const isVis = effectiveVisible(siteID, type, f.pmIdx, f.visible);
            const commitOp = getOpForPlacemark(siteID, type, f.pmIdx);
            // Marked-for-commit lines ALWAYS render (even if user has them
            // locally hidden) — otherwise they'd commit a delete on something
            // they can't see, which is dangerous. Override hide for them.
            if (!isVis && !showHidden && !commitOp) return;
            const d = pointsToPathD(f.points, f.type === 'polygon');
            if (!d) return;
            const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            p.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
            p.setAttribute('data-buffer-kind', `kml-${type}`);
            p.setAttribute('data-kml-type', type);
            p.setAttribute('data-kml-pm-idx', String(f.pmIdx));
            p.setAttribute('d', d);
            p.setAttribute('fill', 'none');
            if (commitOp && commitOp.op === 'delete') {
                // Marked for deletion → red, thicker, dashed strikethrough.
                // Distinct from local-hide (gray dash) so the user can
                // tell at a glance which is which.
                p.setAttribute('stroke', '#ff3838');
                p.setAttribute('stroke-opacity', '0.95');
                p.setAttribute('stroke-width', String(thickness + 2));
                p.setAttribute('stroke-dasharray', '10 4');
            } else if (commitOp && commitOp.op === 'modify') {
                // Modified vertices → yellow/amber, slightly thicker, solid.
                // Distinct from delete (red dashed) and hide (gray dashed).
                p.setAttribute('stroke', '#ffd96b');
                p.setAttribute('stroke-opacity', '0.95');
                p.setAttribute('stroke-width', String(thickness + 1));
            } else if (!isVis) {
                // Ghost-render: dashed in the user's hidden-color over the
                // line's true placement. Width matches normal thickness so
                // the right-click hit-target is identical to a visible
                // line. Default color is gray; user can tweak per-category.
                const hiddenColor = toggleState[`${type}.hidden-color`] || '#888888';
                p.setAttribute('stroke', hiddenColor);
                p.setAttribute('stroke-opacity', '0.7');
                p.setAttribute('stroke-width', String(thickness));
                p.setAttribute('stroke-dasharray', '6 6');
            } else {
                p.setAttribute('stroke', stroke);
                p.setAttribute('stroke-opacity', opStr);
                p.setAttribute('stroke-width', String(thickness));
                if (f.type === 'polygon' && fillOn) {
                    p.setAttribute('fill', stroke);
                    p.setAttribute('fill-opacity', String(fillOpacity));
                    p.setAttribute('fill-rule', 'evenodd');
                }
            }
            // Merge selection wins over every other state — bright magenta,
            // thick, solid — so the user can see exactly which lines will be
            // stitched together when they hit ⛓✓.
            if (isMergeSelected(type, f.pmIdx)) {
                p.setAttribute('stroke', '#ff5cf0');
                p.setAttribute('stroke-opacity', '1');
                p.setAttribute('stroke-width', String(thickness + 3));
                p.removeAttribute('stroke-dasharray');
            }
            p.setAttribute('stroke-linejoin', 'round');
            p.setAttribute('stroke-linecap', 'round');
            // Leaflet sets `pointer-events: none` on the overlay-pane SVG by
            // default. Its own interactive paths use the `leaflet-interactive`
            // class which has a CSS rule `pointer-events: visibleStroke` —
            // overriding the parent's none. Without this class our paths
            // inherit none and right-clicks fall through to Leaflet's own
            // canvas/path under us. Only add it when in edit mode so we
            // don't intercept Leaflet's drag-pan otherwise.
            if (editMode) {
                p.setAttribute('class', 'leaflet-interactive');
                p.setAttribute('pointer-events', 'visibleStroke');
            } else {
                p.setAttribute('pointer-events', 'none');
            }
            // Insert at the start of the group so shielding renders UNDER
            // the FFZ/FP/asset outlines.
            if (g.firstChild) g.insertBefore(p, g.firstChild);
            else g.appendChild(p);
            // Buffers for visible features (incl. modify-marked — the user
            // is actively positioning those). Hidden ghosts and delete-
            // marked stay bare so their dash state reads clearly.
            if (isVis && !(commitOp && commitOp.op === 'delete')) {
                addBufferHalo(d, f.type === 'polygon');
            }
        });
    }

    function pointsToPathD(pts, closed) {
        if (!pts || !pts.length) return '';
        let d = `M ${pts[0].x} ${pts[0].y}`;
        for (let i = 1; i < pts.length; i++) d += ` L ${pts[i].x} ${pts[i].y}`;
        if (closed) d += ' Z';
        return d;
    }

    // Squared distance from point (px,py) to line segment (ax,ay)→(bx,by).
    // Squared because we compare against a squared threshold — saves a sqrt
    // per call, and the inner validator loop runs millions of times on big
    // missions. Standard "project onto segment, clamp to endpoints" formula.
    function pointToSegmentDist2(px, py, ax, ay, bx, by) {
        const abx = bx - ax, aby = by - ay;
        const abLen2 = abx * abx + aby * aby;
        if (abLen2 === 0) {
            const dx = px - ax, dy = py - ay;
            return dx * dx + dy * dy;
        }
        let t = ((px - ax) * abx + (py - ay) * aby) / abLen2;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const cx = ax + t * abx, cy = ay + t * aby;
        const dx = px - cx, dy = py - cy;
        return dx * dx + dy * dy;
    }

    // ============================================================
    // COVERAGE VALIDATOR — on-demand check that every flight path
    // segment and FFZ perimeter point has shielding (distro OR trans
    // KML) within the FAA-required distance (default 200ft).
    //
    // Algorithm:
    //   1. Walk every FFZ outline + FP main line, sampling along each
    //   2. For each sample, find min distance (haversine, via Leaflet
    //      map.distance) to ANY shielding point
    //   3. Group contiguous failing samples into "gaps"
    //   4. Drop a numbered red pin at the midpoint of each gap
    //
    // Results are stored as lat/lng so they persist across zoom/pan
    // and the regular wipe & rebuild cycle (renderValidatorPins is
    // called on every runUpdate tick and re-projects).
    // ============================================================
    async function runCoverageValidator() {
        const map = getLeafletMap();
        if (!map) {
            // Diagnose: did the prototype patch run? Are there .leaflet-container
            // nodes at all? This message is the next thing we follow when it fires.
            const containers = document.querySelectorAll('.leaflet-container');
            console.warn(`${TAG} validator: Leaflet map not accessible (patched=${leafletPatched}, .leaflet-container count=${containers.length})`);
            validatorState.lastRun = { error: 'Leaflet map not accessible — see console for diagnostics', at: Date.now() };
            return;
        }
        const siteID = getCurrentSiteID();
        if (!siteID) {
            validatorState.lastRun = { error: 'No site ID in URL', at: Date.now() };
            return;
        }

        // Build shielding as LINE SEGMENTS in layer-point space (not just
        // vertices). v32.2 measured distance vertex-to-vertex which falsely
        // flagged spots that are right next to a power line but far from
        // either endpoint of the line — e.g. anywhere along the middle of
        // a 1000ft segment that's drawn as just two endpoints in the KML.
        const segments = buildShieldingSegments(siteID, map);
        if (!segments.length) {
            console.warn(`${TAG} validator: no shielding loaded for site ${siteID}`);
            validatorState.lastRun = { error: 'No shielding KMLs loaded for this site', at: Date.now() };
            runUpdate();
            return;
        }

        const thresholdFt = Number(toggleState['validator.distance']) || 200;
        const thresholdPx = ftToPx(map, thresholdFt);
        const t2 = thresholdPx * thresholdPx;

        // v34.84: build the FFZ/FP outlines from /map_objects DATA (type 16 =
        // FFZ, type 15 = flight path) instead of reading the rendered Leaflet
        // SVG path. Leaflet clips its SVG paths to the viewport + a small
        // padding margin, so the old DOM approach only traced what was on
        // screen — it silently required "zoom out until the whole site fits"
        // and cut the red trace at the viewport edge. Data-driven sampling is
        // zoom-independent and pixel-exact. It also keys on OBJECT TYPE, not
        // stroke color / dash / opacity, so recolored FPs and dashed
        // (not-yet-validated) FPs are still checked. DOM path stays as a
        // fallback if the fetch fails.
        // FFZ-only / FP-only / both — lets the user validate FFZ shielding
        // without the parallel flight-path traces cluttering the map (and vice
        // versa). The two run near-parallel, so same-colored red traces on both
        // read as one mis-drawn outline; scoping the check keeps it legible.
        const scope = toggleState['validator.check-scope'] || 'both';

        const startTime = Date.now();
        let outlines = null;
        try {
            outlines = await fetchValidatorOutlines(siteID, scope);
        } catch (err) {
            console.warn(`${TAG} validator: outline fetch failed for site ${siteID}, falling back to on-screen SVG:`, err);
        }
        // User may have navigated to another site while the fetch was in flight.
        if (getCurrentSiteID() !== siteID) return;

        const scopeLabel = scope === 'ffz' ? 'FFZs' : (scope === 'fp' ? 'flight paths' : 'FFZs + flight paths');
        let gaps;
        let source;
        if (outlines) {
            // Fetch succeeded (even if scope yielded zero outlines — e.g. FP-only
            // on a site with no FPs — that's a legitimate "nothing to flag", not
            // a reason to fall back to the viewport-clipped DOM path).
            gaps = collectGapsFromOutlines(outlines, map, segments, t2);
            source = `data (${outlines.length} ${scopeLabel} outline${outlines.length === 1 ? '' : 's'})`;
        } else {
            // Fallback ONLY when the fetch itself failed: sample the rendered SVG
            // paths (viewport-clipped, needs the whole site on screen). Respect
            // the scope by picking the matching selector.
            let sel;
            if (scope === 'ffz') sel = SOLID_GREEN_SELECTOR;
            else if (scope === 'fp') sel = BLUE_FLIGHT_PATH_SELECTOR;
            else sel = `${SOLID_GREEN_SELECTOR}, ${BLUE_FLIGHT_PATH_SELECTOR}`;
            const targetEls = document.querySelectorAll(sel);
            console.warn(`${TAG} validator: using on-screen SVG fallback for ${scopeLabel} (zoom out so the whole site is visible)`);
            if (!targetEls.length) {
                console.warn(`${TAG} validator: no ${scopeLabel} to check`);
                validatorState.lastRun = { error: `No ${scopeLabel} on this map`, at: Date.now() };
                runUpdate();
                return;
            }
            gaps = collectGapsFromDomPaths(targetEls, segments, t2);
            source = `on-screen SVG (fallback, ${scopeLabel})`;
        }

        // For each gap: store ALL failing samples as lat/lng (used for the
        // red highlight that traces the failing portion of the outline) plus
        // a midpoint for the numbered pin.
        const results = gaps.map((g, i) => {
            const segsLL = g.samples.map(s => {
                const ll = map.layerPointToLatLng({ x: s.x, y: s.y });
                return { lat: ll.lat, lng: ll.lng };
            });
            const mid = segsLL[Math.floor(segsLL.length / 2)];
            return {
                kind: 'gap',
                number: i + 1,
                midLat: mid.lat,
                midLng: mid.lng,
                segments: segsLL,
                dismissed: false,
            };
        });

        // Replace ONLY the FFZ/FP gap pins; leave Asset Shielding Check pins
        // (kind:'asset') untouched so the two tests stay independent.
        validatorState.results = results.concat(validatorState.results.filter(r => r.kind === 'asset'));
        validatorState.lastRun = {
            count: results.length,
            at: Date.now(),
            durationMs: Date.now() - startTime,
        };
        saveValidatorResults();
        if (results.length === 0) {
            console.log(`${TAG} validator: ✓ no coverage gaps found via ${source} (${validatorState.lastRun.durationMs}ms)`);
        } else {
            console.warn(`${TAG} validator: found ${results.length} coverage gap(s) via ${source} in ${validatorState.lastRun.durationMs}ms — click a pin to dismiss after visual confirmation`);
        }
        runUpdate();
    }

    // Sample the FFZ/FP outlines (lat/lng, from /map_objects data) against the
    // shielding segments and return contiguous failing runs as gaps. Each
    // outline is projected to layer-point space at the map's CURRENT state and
    // sampled every ~3px along its edges — same resolution and same
    // point-to-segment math as the old rendered-path approach, minus the
    // viewport clipping. Closed FFZ rings include their closing edge.
    function collectGapsFromOutlines(outlines, map, segments, t2) {
        const STEP_PX = 3;
        const gaps = [];
        outlines.forEach(o => {
            const lps = [];
            for (let i = 0; i < o.pts.length; i++) {
                const p = o.pts[i];
                try { lps.push(map.latLngToLayerPoint([p.lat, p.lng])); } catch (e) {}
            }
            if (o.closed && lps.length) lps.push(lps[0]); // close the ring
            if (lps.length < 2) return;

            // Walk edges, sampling along each; skip the shared vertex between
            // consecutive edges so joints aren't sampled twice.
            let currentGap = null;
            const flush = () => { if (currentGap) { gaps.push(currentGap); currentGap = null; } };
            const test = (x, y) => {
                for (let j = 0; j < segments.length; j++) {
                    const s = segments[j];
                    if (pointToSegmentDist2(x, y, s.ax, s.ay, s.bx, s.by) <= t2) return false; // covered
                }
                return true; // failing
            };
            for (let i = 0; i < lps.length - 1; i++) {
                const a = lps[i], b = lps[i + 1];
                const len = Math.hypot(b.x - a.x, b.y - a.y);
                const n = Math.max(1, Math.round(len / STEP_PX));
                const startK = (i === 0) ? 0 : 1; // first edge samples its start vertex
                for (let k = startK; k <= n; k++) {
                    const t = k / n;
                    const x = a.x + (b.x - a.x) * t;
                    const y = a.y + (b.y - a.y) * t;
                    if (test(x, y)) {
                        if (!currentGap) currentGap = { samples: [] };
                        currentGap.samples.push({ x, y });
                    } else {
                        flush();
                    }
                }
            }
            flush();
        });
        return gaps;
    }

    // Fallback sampler: read the rendered Leaflet SVG paths directly. Only sees
    // what's currently drawn (viewport-clipped), so it needs the whole site on
    // screen — kept purely as a safety net if the /map_objects fetch fails.
    function collectGapsFromDomPaths(targetEls, segments, t2) {
        const gaps = [];
        targetEls.forEach(el => {
            const total = el.getTotalLength();
            if (!total) return;
            const sampleCount = Math.min(2000, Math.max(50, Math.round(total / 3)));
            let currentGap = null;
            for (let i = 0; i <= sampleCount; i++) {
                const t = total * i / sampleCount;
                let sp;
                try { sp = el.getPointAtLength(t); } catch (e) { continue; }
                let isFailing = true;
                for (let j = 0; j < segments.length; j++) {
                    const seg = segments[j];
                    if (pointToSegmentDist2(sp.x, sp.y, seg.ax, seg.ay, seg.bx, seg.by) <= t2) {
                        isFailing = false; break;
                    }
                }
                if (isFailing) {
                    if (!currentGap) currentGap = { samples: [] };
                    currentGap.samples.push({ x: sp.x, y: sp.y });
                } else if (currentGap) {
                    gaps.push(currentGap);
                    currentGap = null;
                }
            }
            if (currentGap) gaps.push(currentGap);
        });
        return gaps;
    }

    // Fetch FFZ (type 16) + flight-path (type 15) outlines from /map_objects as
    // lat/lng point sequences. Keyed on OBJECT TYPE, not rendered color/dash —
    // so recolored and not-yet-validated (dashed) flight paths are still found.
    // FFZ → closed polygon ring. FP → arcs chained into polylines by shared
    // endpoint (branch-safe; each straight arc becomes an edge). Cookie auth.
    function fetchValidatorOutlines(siteID, scope) {
        const wantFFZ = scope !== 'fp';
        const wantFP = scope !== 'ffz';
        return fetch(MAP_OBJECTS_URL + encodeURIComponent(siteID), { credentials: 'include' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => {
                const list = Array.isArray(data) ? data : ((data && data.results) || []);
                const outlines = [];
                list.forEach(e => {
                    if (!e) return;
                    if (e.type === 16 && wantFFZ) {
                        // FFZ / freezone — polygon ring.
                        const raw = Array.isArray(e.coords) ? e.coords
                                  : (Array.isArray(e.points) ? e.points : []);
                        const pts = raw.filter(c => c && typeof c.lat === 'number' && typeof c.lng === 'number');
                        if (pts.length >= 3) outlines.push({ kind: 'ffz', name: e.name, pts, closed: true });
                    } else if (e.type === 15 && wantFP) {
                        // Flight path — arcs are straight point_a→point_b edges.
                        const arcs = Array.isArray(e.arcs) ? e.arcs : [];
                        if (arcs.length) {
                            chainArcsToPolylines(arcs).forEach(pts => {
                                if (pts.length >= 2) outlines.push({ kind: 'fp', name: e.name, pts, closed: false });
                            });
                        } else {
                            const raw = Array.isArray(e.coords) ? e.coords : [];
                            const pts = raw.filter(c => c && typeof c.lat === 'number' && typeof c.lng === 'number');
                            if (pts.length >= 2) outlines.push({ kind: 'fp', name: e.name, pts, closed: false });
                        }
                    }
                });
                return outlines;
            });
    }

    // Chain flight-path arcs into polylines by shared endpoint. A linear path
    // becomes one polyline; a branching path splits into several (each branch
    // walked once). Every arc is covered exactly once regardless of order.
    function chainArcsToPolylines(arcs) {
        const key = p => `${p.lat.toFixed(7)},${p.lng.toFixed(7)}`;
        const edges = arcs
            .filter(a => a && a.point_a && a.point_b
                && typeof a.point_a.lat === 'number' && typeof a.point_b.lat === 'number')
            .map(a => ({ a: a.point_a, b: a.point_b, used: false }));
        const byKey = new Map();
        edges.forEach((e, i) => {
            for (const p of [e.a, e.b]) {
                const k = key(p);
                if (!byKey.has(k)) byKey.set(k, []);
                byKey.get(k).push(i);
            }
        });
        const polylines = [];
        for (let i = 0; i < edges.length; i++) {
            if (edges[i].used) continue;
            edges[i].used = true;
            const pts = [edges[i].a, edges[i].b];
            // Extend from the tail.
            let grew = true;
            while (grew) {
                grew = false;
                const tail = pts[pts.length - 1];
                const cand = (byKey.get(key(tail)) || []).find(j => !edges[j].used);
                if (cand != null) {
                    const ne = edges[cand]; ne.used = true;
                    pts.push(key(ne.a) === key(tail) ? ne.b : ne.a);
                    grew = true;
                }
            }
            // Extend from the head.
            grew = true;
            while (grew) {
                grew = false;
                const head = pts[0];
                const cand = (byKey.get(key(head)) || []).find(j => !edges[j].used);
                if (cand != null) {
                    const ne = edges[cand]; ne.used = true;
                    pts.unshift(key(ne.a) === key(head) ? ne.b : ne.a);
                    grew = true;
                }
            }
            polylines.push(pts);
        }
        return polylines;
    }

    function clearCoverageValidator() {
        const before = validatorState.results.length;
        // Clear gap pins only — keep Asset Shielding Check pins (kind:'asset').
        validatorState.results = validatorState.results.filter(r => r.kind === 'asset');
        validatorState.lastRun = null;
        saveValidatorResults();
        console.log(`${TAG} validator: cleared ${before - validatorState.results.length} pin(s)`);
        runUpdate();
    }

    // ----- Shared shielding/geometry helpers (used by both Coverage Validator
    // and Asset Shielding Check) -----

    // Power-line KMLs as LINE SEGMENTS in layer-point space. Measuring against
    // segments (not just vertices) is what stopped the validator from falsely
    // flagging points near the MIDDLE of a long two-vertex segment (v32.2 bug).
    function buildShieldingSegments(siteID, map) {
        const segments = []; // [{ ax, ay, bx, by }] — layer-point coords
        // SHIELDING_TYPES, not KML_TYPES: proposed routes must never count
        // as shielding — they don't exist in the real world yet.
        SHIELDING_TYPES.forEach(t => {
            const feats = kmlFeatures[kmlKey(siteID, t)] || [];
            feats.forEach(f => {
                const lps = [];
                for (let i = 0; i < f.coords.length; i++) {
                    try { lps.push(map.latLngToLayerPoint([f.coords[i].lat, f.coords[i].lng])); } catch (e) {}
                }
                for (let i = 0; i < lps.length - 1; i++) {
                    segments.push({ ax: lps[i].x, ay: lps[i].y, bx: lps[i+1].x, by: lps[i+1].y });
                }
                // KML LinearRing repeats its first point as the last, so the
                // loop above naturally closes the ring — no extra segment.
            });
        });
        return segments;
    }

    // Feet → layer-point pixels at the map's current center. Web Mercator scale
    // varies with latitude, but within one site the variation is negligible.
    function ftToPx(map, ft) {
        const centerLL = map.getCenter();
        const latPerFt = 1 / 362776; // 1 deg lat ≈ 362,776 ft
        const lpA = map.latLngToLayerPoint(centerLL);
        const lpB = map.latLngToLayerPoint({ lat: centerLL.lat + ft * latPerFt, lng: centerLL.lng });
        return Math.hypot(lpB.x - lpA.x, lpB.y - lpA.y);
    }

    // Fetch every asset (type 3) with its name + polygon centroid. Independent
    // of the "color assets by state" feature so the Asset Shielding Check works
    // whether or not that toggle is on. Cookie auth, same endpoint.
    function fetchAssetCentroids(siteID) {
        return fetch(MAP_OBJECTS_URL + encodeURIComponent(siteID), { credentials: 'include' })
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(data => {
                const list = Array.isArray(data) ? data : ((data && data.results) || []);
                const out = [];
                list.forEach(e => {
                    if (!e || e.type !== 3) return;
                    const raw = Array.isArray(e.coords) ? e.coords
                              : (Array.isArray(e.points) ? e.points : []);
                    const pts = raw.filter(c => c && typeof c.lat === 'number' && typeof c.lng === 'number');
                    if (pts.length < 3) return;
                    let sLat = 0, sLng = 0;
                    pts.forEach(p => { sLat += p.lat; sLng += p.lng; });
                    // Already-Unshielded per Percepto's own data: the is_unshielded
                    // flag OR "...- Unshielded" in the subtype string (poi_type_str).
                    const sub = (e.custom && e.custom.poi_type_str) ? String(e.custom.poi_type_str) : '';
                    out.push({
                        name: e.name || (e.custom && e.custom.name) || `asset ${e.id}`,
                        cLat: sLat / pts.length,
                        cLng: sLng / pts.length,
                        alreadyUnshielded: !!e.is_unshielded || /unshielded/i.test(sub),
                    });
                });
                return out;
            });
    }

    // Asset Shielding Check: an asset is "shielded" if its centroid sits within
    // (power-line radius + asset radius) ft of any power-line KML — default
    // 200 + 200 = 400 ft. Assets beyond that are flagged Unshielded so we know
    // which ones the SS Generator must build FFZs on. Power-line KMLs are the
    // only shielding source. Fully independent of the FFZ/FP Coverage Validator.
    async function runAssetCoverageValidator() {
        const map = getLeafletMap();
        if (!map) {
            const containers = document.querySelectorAll('.leaflet-container');
            console.warn(`${TAG} asset-validator: Leaflet map not accessible (patched=${leafletPatched}, .leaflet-container count=${containers.length})`);
            assetValidatorLastRun = { error: 'Leaflet map not accessible — see console for diagnostics', at: Date.now() };
            return;
        }
        const siteID = getCurrentSiteID();
        if (!siteID) {
            assetValidatorLastRun = { error: 'No site ID in URL', at: Date.now() };
            return;
        }

        const segments = buildShieldingSegments(siteID, map);
        if (!segments.length) {
            console.warn(`${TAG} asset-validator: no shielding loaded for site ${siteID}`);
            assetValidatorLastRun = { error: 'No power-line KMLs loaded for this site', at: Date.now() };
            runUpdate();
            return;
        }

        let assets;
        try {
            assets = await fetchAssetCentroids(siteID);
        } catch (err) {
            console.warn(`${TAG} asset-validator: asset fetch failed for site ${siteID}:`, err);
            assetValidatorLastRun = { error: 'Asset fetch failed — see console', at: Date.now() };
            return;
        }
        // The user may have navigated away while the fetch was in flight.
        if (getCurrentSiteID() !== siteID) return;
        if (!assets.length) {
            console.warn(`${TAG} asset-validator: no assets found on site ${siteID}`);
            assetValidatorLastRun = { error: 'No assets found on this site', at: Date.now() };
            runUpdate();
            return;
        }

        const plRadiusFt = Number(toggleState['asset-validator.powerline-radius']);
        const assetRadiusFt = Number(toggleState['asset-validator.asset-radius']);
        const thresholdFt = (isFinite(plRadiusFt) ? plRadiusFt : 200)
                          + (isFinite(assetRadiusFt) ? assetRadiusFt : 200);
        const thresholdPx = ftToPx(map, thresholdFt);
        const t2 = thresholdPx * thresholdPx;
        const ftPerPx = thresholdPx > 0 ? thresholdFt / thresholdPx : 0;

        // Skip assets Percepto already marks Unshielded (no point re-flagging
        // what we already know) — on by default, toggleable in the panel.
        const skipUnshielded = toggleState['asset-validator.skip-unshielded'] !== false;

        const startTime = Date.now();
        const unshielded = [];
        let skipped = 0;
        const allDistances = []; // every asset's nearest-line distance, for calibration
        assets.forEach(a => {
            let lp;
            try { lp = map.latLngToLayerPoint([a.cLat, a.cLng]); } catch (e) { return; }
            let best2 = Infinity;
            for (let j = 0; j < segments.length; j++) {
                const s = segments[j];
                const d2 = pointToSegmentDist2(lp.x, lp.y, s.ax, s.ay, s.bx, s.by);
                if (d2 < best2) best2 = d2;
            }
            const distFt = Math.round(Math.sqrt(best2) * ftPerPx);
            const skip = skipUnshielded && a.alreadyUnshielded;
            if (skip) skipped++;
            allDistances.push({ name: a.name, distFt, skip, far: best2 > t2 });
            if (!skip && best2 > t2) unshielded.push({ a, distFt });
        });

        // Full distance spread (farthest first) so the threshold can be tuned
        // when a run flags nothing — "all shielded" alone hides whether 400ft
        // was generous (everything sits at 50ft) or tight (farthest is 390ft).
        // Mark assets skipped for being already-Unshielded with a ⊘.
        allDistances.sort((x, y) => y.distFt - x.distFt);
        console.log(`${TAG} asset-validator: nearest-power-line distance for all ${allDistances.length} assets (farthest first, threshold ${thresholdFt}ft, ${segments.length} line segs${skipped ? `, ${skipped} skipped as already-Unshielded` : ''}):`);
        allDistances.forEach(d => console.log(`${TAG} asset-validator:   ${d.skip ? '⊘' : (d.far ? '✗' : '✓')} ${d.distFt}ft  ${d.name}${d.skip ? '  (already Unshielded)' : ''}`));

        // Asset pin numbers live in a separate range (1000+) so they never
        // collide with gap pins (1..N); label shows a clean 1..M sequence.
        const ASSET_NUM_BASE = 1000;
        const assetResults = unshielded.map((u, i) => ({
            kind: 'asset',
            number: ASSET_NUM_BASE + i + 1,
            label: String(i + 1),
            midLat: u.a.cLat,
            midLng: u.a.cLng,
            assetName: u.a.name,
            distFt: u.distFt,
            thresholdFt,
            dismissed: false,
        }));

        // Replace ONLY asset pins; leave FFZ/FP gap pins untouched.
        validatorState.results = validatorState.results.filter(r => r.kind !== 'asset').concat(assetResults);
        assetValidatorLastRun = {
            count: assetResults.length,
            total: assets.length,
            skipped,
            at: Date.now(),
            durationMs: Date.now() - startTime,
        };
        saveValidatorResults();
        const skipNote = skipped ? ` (${skipped} skipped as already-Unshielded)` : '';
        if (assetResults.length === 0) {
            console.log(`${TAG} asset-validator: ✓ all ${assets.length - skipped} checked assets shielded (centroid within ${thresholdFt}ft of a power line)${skipNote} (${assetValidatorLastRun.durationMs}ms)`);
        } else {
            console.warn(`${TAG} asset-validator: ${assetResults.length}/${assets.length - skipped} checked assets UNSHIELDED (centroid >${thresholdFt}ft from any power line)${skipNote} in ${assetValidatorLastRun.durationMs}ms`);
            assetResults.forEach(r => console.warn(`${TAG} asset-validator:   • ${r.assetName} — nearest power line ${r.distFt}ft`));
        }
        runUpdate();
    }

    function clearAssetCoverageValidator() {
        const before = validatorState.results.length;
        validatorState.results = validatorState.results.filter(r => r.kind !== 'asset');
        assetValidatorLastRun = null;
        saveValidatorResults();
        console.log(`${TAG} asset-validator: cleared ${before - validatorState.results.length} pin(s)`);
        runUpdate();
    }

    // Single document-level click delegate that handles ALL validator pin
    // clicks regardless of how often the SVG gets wiped & rebuilt. The pin
    // element re-creation cycle was making per-element listeners unreliable
    // (a click landing on a brand-new pin between rebuilds sometimes didn't
    // fire, suspected Leaflet's own capture handling). Delegating to a
    // stable parent (document, capture phase) is bullet-proof.
    let validatorDelegateInstalled = false;
    function installValidatorClickDelegate() {
        if (validatorDelegateInstalled) return;
        validatorDelegateInstalled = true;
        // Use both `click` and `pointerdown` so we don't lose dismissals
        // when Leaflet's own click/drag detection eats one but not the
        // other. Pointerdown fires earlier in the lifecycle and isn't
        // affected by Leaflet's "did the mouse move between down and up?"
        // drag-detection logic. Debounce so one physical click that
        // arrives via both paths only acts once.
        let lastDismissAt = 0;
        const handle = (e) => {
            const t = e.target;
            if (!t || !t.getAttribute) return;
            const attr = t.getAttribute('data-validator-number');
            if (attr == null) return;
            const num = parseInt(attr, 10);
            if (isNaN(num)) return;
            const now = Date.now();
            if (now - lastDismissAt < 300) return;
            lastDismissAt = now;
            e.stopPropagation();
            e.preventDefault();
            console.log(`${TAG} validator: pin ${num} hit via ${e.type}`);
            dismissValidatorPin(num);
        };
        document.addEventListener('click', handle, true);
        document.addEventListener('pointerdown', handle, true);
    }

    function dismissValidatorPin(number) {
        const r = validatorState.results.find(x => x.number === number);
        if (!r) {
            console.warn(`${TAG} validator: pin ${number} not in results (have: ${validatorState.results.map(x => x.number).join(',') || 'none'})`);
            return;
        }
        r.dismissed = !r.dismissed;
        saveValidatorResults();
        const total = validatorState.results.length;
        const remaining = validatorState.results.filter(x => !x.dismissed).length;
        console.log(`${TAG} validator: pin ${number} ${r.dismissed ? 'dismissed' : 'restored'} (${remaining}/${total} remaining)`);
        runUpdate();
    }

    // Persistence: store per-site so each Percepto site keeps its own
    // results. Reloads and site navigation both restore on demand.
    function saveValidatorResults() {
        const sid = getCurrentSiteID();
        if (!sid) return;
        gmSet(VALIDATOR_CACHE_PREFIX + sid, validatorState.results);
    }
    function loadValidatorResults() {
        const sid = getCurrentSiteID();
        if (!sid) { validatorState.results = []; return; }
        const saved = gmGet(VALIDATOR_CACHE_PREFIX + sid, null);
        validatorState.results = Array.isArray(saved) ? saved : [];
        if (validatorState.results.length) {
            console.log(`${TAG} validator: restored ${validatorState.results.length} pin(s) for site ${sid} from cache`);
        }
    }

    // True if a #rgb / #rrggbb color is light enough that black text reads
    // better than white on it (per-channel luminance > ~0.6). Used to keep the
    // asset pin number legible for any user-picked color.
    function isLightColor(hex) {
        if (typeof hex !== 'string') return false;
        let h = hex.replace('#', '');
        if (h.length === 3) h = h.split('').map(c => c + c).join('');
        if (h.length !== 6) return false;
        const r = parseInt(h.slice(0, 2), 16) / 255;
        const g = parseInt(h.slice(2, 4), 16) / 255;
        const b = parseInt(h.slice(4, 6), 16) / 255;
        return (0.299 * r + 0.587 * g + 0.114 * b) > 0.6;
    }

    function renderValidatorPins() {
        // Either test's master being on is enough to draw — each result is
        // filtered per-kind inside the loop by its own show toggle.
        if (!toggleState['validator.show'] && !toggleState['asset-validator.show']) return;
        if (!validatorState.results.length) return;
        const map = getLeafletMap();
        if (!map || typeof map.latLngToContainerPoint !== 'function') return;
        const container = map.getContainer ? map.getContainer() : document.querySelector('.leaflet-container');
        if (!container) return;
        const svg = document.querySelector('.leaflet-overlay-pane svg');
        if (!svg) return;
        const g = svg.querySelector('g');
        if (!g) return;
        let ctm;
        try { ctm = svg.getScreenCTM(); } catch (e) { return; }
        if (!ctm) return;
        const inv = ctm.inverse();
        const cRect = container.getBoundingClientRect();

        const latLngToSVG = (lat, lng) => {
            const cp = map.latLngToContainerPoint([lat, lng]);
            const sp = svg.createSVGPoint();
            sp.x = cRect.left + cp.x;
            sp.y = cRect.top + cp.y;
            return sp.matrixTransform(inv);
        };

        const gapThresholdFt = Number(toggleState['validator.distance']) || 200;

        validatorState.results.forEach(r => {
            // Per-kind: asset pins (orange, centroid + stored threshold) vs
            // FFZ/FP gap pins (red, outline + the live validator.distance).
            const isAsset = r.kind === 'asset';
            if (isAsset && !toggleState['asset-validator.show']) return;
            if (!isAsset && !toggleState['validator.show']) return;
            const showDismissed = isAsset
                ? !!toggleState['asset-validator.show-dismissed']
                : !!toggleState['validator.show-dismissed'];
            if (r.dismissed && !showDismissed) return;

            const thresholdFt = isAsset ? (Number(r.thresholdFt) || 400) : gapThresholdFt;
            const latOffsetDeg = thresholdFt / 362776;
            // Asset pin/ring color is user-controllable (defaults to a high-
            // contrast magenta that reads on both tan pads and dark imagery).
            const assetColor = toggleState['asset-validator.pin-color'] || '#ff1493';
            const ringColor = isAsset ? assetColor : '#ff0033';
            const pinFill = isAsset ? assetColor : '#cc0029';
            // Asset pins use a dark outline (not white) for contrast on light
            // pads, and run a bit larger so the number stays legible.
            const pinStroke = isAsset ? '#111111' : '#ffffff';
            const pinLabel = (r.label != null) ? String(r.label) : String(r.number);

            const c = latLngToSVG(r.midLat, r.midLng);
            const c2 = latLngToSVG(r.midLat + latOffsetDeg, r.midLng);
            const radiusUnits = Math.hypot(c2.x - c.x, c2.y - c.y);
            const pinR = Math.max(isAsset ? 13 : 8, radiusUnits * (isAsset ? 0.10 : 0.07));

            // Active pins get the full visual (red highlight + coverage
            // circle). Dismissed pins (only shown when showDismissed=true)
            // get just a small gray marker so the user can see what they've
            // already cleared and click to un-dismiss.
            if (!r.dismissed) {
                // 1. Red polyline tracing the actual unshielded portion of
                //    the FFZ/FP outline — built from the failing samples.
                if (r.segments && r.segments.length >= 2) {
                    const pts = r.segments.map(s => latLngToSVG(s.lat, s.lng));
                    const d = pointsToPathD(pts, false);
                    const hl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                    hl.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
                    hl.setAttribute('data-buffer-kind', 'validator-highlight');
                    hl.setAttribute('d', d);
                    hl.setAttribute('fill', 'none');
                    hl.setAttribute('stroke', ringColor);
                    hl.setAttribute('stroke-opacity', '0.85');
                    hl.setAttribute('stroke-width', String(Math.max(4, pinR * 0.7)));
                    hl.setAttribute('stroke-linecap', 'round');
                    hl.setAttribute('stroke-linejoin', 'round');
                    hl.setAttribute('pointer-events', 'none');
                    g.appendChild(hl);
                }

                // 2. Coverage circle (translucent, dashed border) — radius is
                //    the gap threshold (200ft) for gaps, or the asset shielding
                //    threshold (centroid radius, default 400ft) for assets.
                const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                circle.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
                circle.setAttribute('data-buffer-kind', 'validator-coverage');
                circle.setAttribute('cx', String(c.x));
                circle.setAttribute('cy', String(c.y));
                circle.setAttribute('r', String(radiusUnits));
                circle.setAttribute('fill', ringColor);
                circle.setAttribute('fill-opacity', isAsset ? '0.10' : '0.08');
                circle.setAttribute('stroke', ringColor);
                circle.setAttribute('stroke-opacity', isAsset ? '0.85' : '0.45');
                circle.setAttribute('stroke-width', String(Math.max(isAsset ? 2 : 1, radiusUnits * (isAsset ? 0.022 : 0.015))));
                circle.setAttribute('stroke-dasharray', `${radiusUnits * 0.04} ${radiusUnits * 0.04}`);
                circle.setAttribute('pointer-events', 'none');
                g.appendChild(circle);
            }

            // 3. Pin marker (always rendered when shown). Clickable to
            //    dismiss / un-dismiss. Coverage circle is pass-through so
            //    map interactions in that area still work.
            const pin = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            pin.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
            pin.setAttribute('data-buffer-kind', 'validator-pin');
            pin.setAttribute('data-validator-number', String(r.number));
            pin.setAttribute('cx', String(c.x));
            pin.setAttribute('cy', String(c.y));
            pin.setAttribute('r', String(pinR));
            if (r.dismissed) {
                pin.setAttribute('fill', '#666');
                pin.setAttribute('fill-opacity', '0.55');
                pin.setAttribute('stroke', '#aaa');
                pin.setAttribute('stroke-opacity', '0.8');
            } else {
                pin.setAttribute('fill', pinFill);
                pin.setAttribute('stroke', pinStroke);
                pin.setAttribute('stroke-opacity', '1');
            }
            pin.setAttribute('stroke-width', String(Math.max(1.5, pinR * (isAsset ? 0.28 : 0.2))));
            // Set pointer-events both as SVG attribute AND as inline CSS so
            // nothing — neither Leaflet's class-based pointer-events styling
            // nor a stylesheet — can override the hit area. Click/dismiss
            // is handled by document-level delegate (installValidatorClickDelegate).
            pin.setAttribute('pointer-events', 'all');
            pin.style.pointerEvents = 'all';
            pin.style.cursor = 'pointer';
            g.appendChild(pin);

            // 4. Number text (pointer-events none so clicks go to the pin)
            const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            text.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
            text.setAttribute('data-buffer-kind', 'validator-num');
            text.setAttribute('x', String(c.x));
            text.setAttribute('y', String(c.y));
            text.setAttribute('text-anchor', 'middle');
            text.setAttribute('dominant-baseline', 'central');
            // Number stays legible on any user-picked fill: black on light
            // pins, white on dark ones (asset pins only — gap pins are fixed).
            const numFill = r.dismissed ? '#ddd'
                : (isAsset ? (isLightColor(pinFill) ? '#111111' : '#ffffff') : '#ffffff');
            text.setAttribute('fill', numFill);
            text.setAttribute('fill-opacity', r.dismissed ? '0.7' : '1');
            text.setAttribute('font-size', String(pinR * 1.25));
            text.setAttribute('font-weight', 'bold');
            text.setAttribute('font-family', 'sans-serif');
            text.setAttribute('pointer-events', 'none');
            text.textContent = pinLabel;
            g.appendChild(text);
        });
    }

    // --- Violation detection ---
    // Samples each FFZ / FP path and each asset path, BBox-prunes pairs that
    // can't possibly be within threshold, then min-distance scans survivors.
    // Drops a red SVG circle at the closest point on the asset for each
    // (source, asset) pair that violates. Requires asset.show on — the dot
    // sits visually on/near the asset and is meaningless without it.
    //
    // Known limitation: distance is outline-to-outline. If an FFZ fully
    // contains a small asset and the outlines are >threshold apart, the
    // asset won't be flagged. In practice mis-drawn FFZs around assets
    // are still close enough to flag; revisit if this gets reported.
    function renderViolations(globalBaseWidth, lineThickness, standardRatio) {
        if (!toggleState['asset.show']) return;
        const ffzOn = toggleState['ffz.show'] && toggleState['ffz.violations'];
        const fpOn = toggleState['fp.show'] && toggleState['fp.violations'];
        if (!ffzOn && !fpOn) return;
        const svg = document.querySelector('.leaflet-overlay-pane svg');
        if (!svg) return;
        const g = svg.querySelector('g');
        if (!g) return;
        const assetEls = [...document.querySelectorAll(WHITE_ASSET_SELECTOR)].filter(el => !isOpenWhiteLine(el));
        if (!assetEls.length) return;

        const baseW = globalBaseWidth || (lineThickness * standardRatio);
        // ftToOneSide: ft → user units for a point-to-point distance (NOT a
        // band width). Buffer code uses 2 × ft × baseW / 31.5 because that's
        // the total band straddling the line; here we want the half-distance.
        const ftToOneSide = (ft) => ft * baseW / 31.5;
        const SAMPLES = 60;

        const assetSamples = [];
        assetEls.forEach(el => {
            const pts = samplePath(el, SAMPLES);
            if (pts.length) assetSamples.push({ el, points: pts, bbox: bboxOf(pts) });
        });
        if (!assetSamples.length) return;

        const dotR = Math.max(3, baseW * 0.45);
        if (ffzOn) {
            const t = ftToOneSide(Number(toggleState['ffz.violation-distance']) || 15);
            document.querySelectorAll(SOLID_GREEN_SELECTOR).forEach(src => {
                checkAndMark(src, assetSamples, t, dotR, g);
            });
        }
        if (fpOn) {
            const t = ftToOneSide(Number(toggleState['fp.violation-distance']) || 15);
            document.querySelectorAll(BLUE_FLIGHT_PATH_SELECTOR).forEach(src => {
                checkAndMark(src, assetSamples, t, dotR, g);
            });
        }
        // Note: there used to be a 'kml.violations' check here (assets within
        // Xft of shielding). That was the wrong semantic — the FAA rule is the
        // opposite: flight paths must STAY WITHIN 200ft of shielding. That's
        // now the Coverage Validator feature (separate category, on-demand).
    }

    function checkAndMarkPoints(srcPts, assetSamples, threshold, dotR, g) {
        if (!srcPts || !srcPts.length) return;
        const srcBBox = bboxOf(srcPts);
        const t2 = threshold * threshold;
        for (let a = 0; a < assetSamples.length; a++) {
            const { points: aPts, bbox: aBBox } = assetSamples[a];
            if (!bboxesOverlap(srcBBox, aBBox, threshold)) continue;
            let minD2 = Infinity, hit = null;
            for (let i = 0; i < srcPts.length; i++) {
                const sp = srcPts[i];
                for (let j = 0; j < aPts.length; j++) {
                    const dx = sp.x - aPts[j].x;
                    const dy = sp.y - aPts[j].y;
                    const d2 = dx * dx + dy * dy;
                    if (d2 < minD2) { minD2 = d2; hit = aPts[j]; }
                }
            }
            if (minD2 < t2 && hit) placeViolationDot(g, hit.x, hit.y, dotR);
        }
    }

    function samplePath(pathEl, count) {
        const out = [];
        try {
            const total = pathEl.getTotalLength();
            if (!total) return out;
            for (let i = 0; i <= count; i++) {
                const p = pathEl.getPointAtLength(total * i / count);
                out.push({ x: p.x, y: p.y });
            }
        } catch (e) { /* path not measurable (e.g. detached) */ }
        return out;
    }

    function bboxOf(pts) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
        }
        return { minX, minY, maxX, maxY };
    }

    function bboxesOverlap(a, b, pad) {
        return !(a.maxX + pad < b.minX || b.maxX + pad < a.minX ||
                 a.maxY + pad < b.minY || b.maxY + pad < a.minY);
    }

    function checkAndMark(src, assetSamples, threshold, dotR, g) {
        const srcPts = samplePath(src, 60);
        if (!srcPts.length) return;
        const srcBBox = bboxOf(srcPts);
        const t2 = threshold * threshold;
        for (let a = 0; a < assetSamples.length; a++) {
            const { points: aPts, bbox: aBBox } = assetSamples[a];
            if (!bboxesOverlap(srcBBox, aBBox, threshold)) continue;
            let minD2 = Infinity, hit = null;
            for (let i = 0; i < srcPts.length; i++) {
                const sp = srcPts[i];
                for (let j = 0; j < aPts.length; j++) {
                    const dx = sp.x - aPts[j].x;
                    const dy = sp.y - aPts[j].y;
                    const d2 = dx * dx + dy * dy;
                    if (d2 < minD2) { minD2 = d2; hit = aPts[j]; }
                }
            }
            if (minD2 < t2 && hit) {
                placeViolationDot(g, hit.x, hit.y, dotR);
            }
        }
    }

    function placeViolationDot(g, x, y, r) {
        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
        dot.setAttribute('data-buffer-kind', 'violation');
        dot.setAttribute('cx', String(x));
        dot.setAttribute('cy', String(y));
        dot.setAttribute('r', String(r));
        dot.setAttribute('fill', '#ff0033');
        dot.setAttribute('fill-opacity', '0.9');
        dot.setAttribute('stroke', '#ffffff');
        dot.setAttribute('stroke-width', String(Math.max(1, r * 0.25)));
        dot.setAttribute('stroke-opacity', '0.95');
        dot.setAttribute('pointer-events', 'none');
        g.appendChild(dot);
    }

    function renderAltitudeShields(globalBaseWidth, lineThickness, standardRatio) {
        // Both the category master AND the shield sub-toggle must be on.
        if (!toggleState['altitude.show']) return;
        if (!toggleState['altitude.shield']) return;
        const svg = document.querySelector('.leaflet-overlay-pane svg');
        if (!svg) return;
        const g = svg.querySelector('g');
        if (!g) return;
        // Markers are <img>s with file names like altitude-shadow-*.svg or
        // altitude-marker-*.svg — both put up by the Absolute Altitude tool.
        const markers = document.querySelectorAll('img.leaflet-marker-icon[src*="altitude"]');
        if (!markers.length) return;
        let ctm;
        try { ctm = svg.getScreenCTM(); } catch (e) { return; }
        if (!ctm) return;
        const inv = ctm.inverse();

        // Shield radius is a REAL-WORLD distance (200 ft × the 'Shielding
        // distance' multiplier) and must stay that ground size at every zoom.
        // The old approach scaled the radius off baseWidth in SVG user units —
        // but 1 user unit = a different ground distance at every zoom level, so
        // the circle ballooned when zoomed out and shrank when zoomed in
        // (~60ft zoomed in, ~400ft zoomed out instead of a fixed 200ft).
        //
        // EXACT approach (self-calibrating, no hardcoded Mercator constant):
        // for each marker we ask Leaflet directly how many METERS one screen
        // pixel covers AT THAT MARKER — measure the ground distance between two
        // adjacent container points via map.distance() (great-circle, the same
        // engine the Ruler uses). Then radiusPx = groundRadius / metersPerPx,
        // converted to SVG user units via the inverse screen CTM scale. This
        // removes every approximation: real latitude, real projection, real
        // pixel scale. Falls back to the empirical user-unit calc only if the
        // Leaflet map isn't reachable.
        const altMult = Number(toggleState['altitude.distance']) || 1.0;
        const radiusM = 200 * 0.3048 * altMult;            // exact ground radius, meters
        const ctmScale = Math.abs(inv.a) || 1;             // screen px → SVG user units
        const _map = getLeafletMap();
        const _L = (typeof unsafeWindow !== 'undefined' && unsafeWindow.L) ? unsafeWindow.L : (window.L || null);
        const _mapContainer = (_map && typeof _map.getContainer === 'function') ? _map.getContainer() : null;
        const _cRect = _mapContainer ? _mapContainer.getBoundingClientRect() : null;
        const canProject = !!(_map && _L && _cRect && typeof _map.containerPointToLatLng === 'function' && typeof _map.distance === 'function');
        // Fallback radius (map unreachable) — old empirical user-unit scaling.
        const fallbackRadius = (globalBaseWidth || (lineThickness * standardRatio)) * (200 / 31.5) * altMult;
        const fillColor = toggleState['altitude.color'] || '#8a2be2';
        const fillOpacity = Number(toggleState['altitude.opacity']);
        const opacity = isNaN(fillOpacity) ? 0.15 : fillOpacity;
        // Stroke is a touch more opaque so the edge stays visible even at low
        // fill values; capped at 1.
        const strokeOpacity = Math.min(opacity * 2.5, 1);
        let loggedExact = false; // one console readout per render so it's verifiable

        markers.forEach(marker => {
            const rect = marker.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            // Pin tip is the bottom-center of the icon — that's where the GPS
            // coord lives. Use it as the circle center to avoid offset.
            const pt = svg.createSVGPoint();
            pt.x = rect.left + rect.width / 2;
            pt.y = rect.bottom;
            const p = pt.matrixTransform(inv);

            // Per-marker EXACT radius via Leaflet's own projection + distance.
            let radius = fallbackRadius;
            if (canProject) {
                try {
                    const cx = pt.x - _cRect.left;   // marker tip in container (CSS) px
                    const cy = pt.y - _cRect.top;
                    const ll0 = _map.containerPointToLatLng(_L.point(cx, cy));
                    const ll1 = _map.containerPointToLatLng(_L.point(cx + 1, cy));
                    const mPerPx = _map.distance(ll0, ll1); // ground meters per 1 CSS px, here
                    if (mPerPx > 0) {
                        radius = (radiusM / mPerPx) * ctmScale;
                        if (!loggedExact) {
                            loggedExact = true;
                            const groundFt = (radiusM / 0.3048);
                            console.log(`${TAG} altitude shield: target r=${groundFt.toFixed(1)} ft (${radiusM.toFixed(2)} m) · ${mPerPx.toFixed(4)} m/px · drawn r=${radius.toFixed(1)} user units (zoom ${_map.getZoom ? _map.getZoom() : '?'})`);
                        }
                    }
                } catch (e) { /* fall back to empirical radius */ }
            }

            const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            circle.setAttribute(CUSTOM_BUFFER_ATTR, 'true');
            circle.setAttribute('data-buffer-kind', 'altitude-shield');
            circle.setAttribute('cx', String(p.x));
            circle.setAttribute('cy', String(p.y));
            circle.setAttribute('r', String(radius));
            circle.setAttribute('fill', fillColor);
            circle.setAttribute('fill-opacity', String(opacity));
            circle.setAttribute('stroke', fillColor);
            circle.setAttribute('stroke-opacity', String(strokeOpacity));
            circle.setAttribute('stroke-width', '2');
            circle.setAttribute('pointer-events', 'none');
            g.insertBefore(circle, g.firstChild);
        });
    }

    function enhanceAltitudePopups() {
        // The Absolute Altitude tool renders popups with .map-tools__altitude.
        // the host app's DOM may wrap the altitude/coords text in spans we don't
        // know about, so don't try to surgically replace text nodes — extract
        // the values via regex over the full text, then rebuild the popup's
        // inner DOM from scratch with our two copy-to-clipboard links.
        // Marked with data-aim-enhanced to avoid re-processing every tick.
        document.querySelectorAll('.map-tools__altitude:not([data-aim-enhanced])').forEach(popup => {
            const fullText = popup.textContent || '';
            const altMatch = fullText.match(/([\d.]+)\s*ft/);
            const coordMatch = fullText.match(/(-?\d+\.\d{3,}),\s*(-?\d+\.\d{3,})/);
            if (!altMatch && !coordMatch) return;
            popup.setAttribute('data-aim-enhanced', 'true');

            // Preserve the GPS marker icon if present, then wipe and rebuild.
            const iconClone = popup.querySelector('img') ? popup.querySelector('img').cloneNode(true) : null;
            popup.innerHTML = '';

            if (altMatch) {
                const rounded = Math.round(parseFloat(altMatch[1]));
                const altLabel = document.createElement('span');
                altLabel.className = 'map-tools__altitude__label';
                altLabel.textContent = 'Altitude:';
                popup.appendChild(altLabel);
                popup.appendChild(document.createTextNode(' '));
                popup.appendChild(makeCopyLink(rounded + ' ft', String(rounded), 'Click to copy altitude'));
            }
            if (coordMatch) {
                const coordsText = coordMatch[1] + ', ' + coordMatch[2];
                const coordsDiv = document.createElement('div');
                coordsDiv.className = 'map-tools__altitude__coords';
                if (iconClone) coordsDiv.appendChild(iconClone);
                coordsDiv.appendChild(makeCopyLink(coordsText, coordsText, 'Click to copy GPS coordinates'));
                popup.appendChild(coordsDiv);
            }
        });
    }

    function makeCopyLink(displayText, copyText, title) {
        const link = document.createElement('a');
        link.textContent = displayText;
        link.href = '#';
        link.title = title;
        link.style.cssText = 'color:inherit;text-decoration:underline;cursor:pointer';
        link.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(copyText).then(() => flashCopyFeedback(link));
                } else {
                    const ta = document.createElement('textarea');
                    ta.value = copyText;
                    ta.style.cssText = 'position:fixed;opacity:0';
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    ta.remove();
                    flashCopyFeedback(link);
                }
            } catch (err) { console.warn(`${TAG} copy failed`, err); }
        });
        return link;
    }

    function flashCopyFeedback(link) {
        const original = link.textContent;
        link.textContent = '✓ copied';
        setTimeout(() => { link.textContent = original; }, 900);
    }

    function cleanup() {
        console.log(`${TAG} Cleaning up visuals...`);
        document.querySelectorAll(`[${CUSTOM_BUFFER_ATTR}="true"]`).forEach(el => el.remove());
        // Restore everything we may have hidden via Hide Native Distractions.
        document.querySelectorAll(ORIGINAL_BLUE_BUFFER_SELECTOR).forEach(el => el.style.display = '');
        document.querySelectorAll(BLACK_DASHED_FP_SELECTOR).forEach(el => el.style.display = '');
        document.querySelectorAll(BLACK_DASHED_FFZ_SELECTOR).forEach(el => el.style.display = '');
        document.querySelectorAll(GREEN_BUFFER_SELECTOR).forEach(el => el.style.display = '');
        // Restore any line widths we forced (now also covers white assets).
        document.querySelectorAll(`${SOLID_GREEN_SELECTOR}, ${BLUE_FLIGHT_PATH_SELECTOR}, ${WHITE_ASSET_SELECTOR}`).forEach(el => {
            const orig = parseFloat(el.getAttribute('data-original-width'));
            if (!isNaN(orig)) el.setAttribute('stroke-width', String(orig));
        });
        // Restore asset fill-opacity + fill color we may have set.
        document.querySelectorAll(WHITE_ASSET_SELECTOR).forEach(el => {
            el.style.fillOpacity = '';
            el.style.fill = '';
        });
        // Restore line stroke colors / opacities we overrode via inline style.
        document.querySelectorAll(`${SOLID_GREEN_SELECTOR}, ${BLUE_FLIGHT_PATH_SELECTOR}, ${WHITE_ASSET_SELECTOR}`).forEach(el => {
            el.style.stroke = '';
            el.style.strokeOpacity = '';
        });
        // Remove the FP vertex CSS override so Percepto's native styling returns.
        const vStyle = document.getElementById(FP_VERTEX_STYLE_ID);
        if (vStyle) vStyle.remove();
        // Clear any inline `display: none` we forced on vertex dots so
        // Percepto's natives become visible again when the styler deactivates.
        document.querySelectorAll('.map-marker__flight-path-vertex').forEach(d => {
            d.style.removeProperty('display');
        });
        // Restore the satellite base tile layer if we hid it.
        restoreMapBackground();
        // Restore ortho brightness + native zoom if we changed them.
        restoreOrthoSettings();
        // Re-add any ortho COG layers we removed for the full hide.
        restoreOrthoVisibility();
        // Remove the FAA chart overlay so deactivating the styler never
        // strands a chart layer we can no longer manage.
        removeFaaChartLayer();
        // Basemap override off + our replacement layer out (HERE restores
        // via restoreMapBackground above).
        basemapOverrideActive = false;
        removeBasemapLayer();
        // Terrain overlay out.
        removeTerrainLayer();
        // Same for the vector airspace boundaries.
        removeAirspaceVectors();
        // And the crop-cover overlay.
        removeCropLayer();
        // And the RRC wells/pipelines overlay.
        removeRrcLayers();
        // And the fleet KML layers.
        removeFleetKml();
        removeHazards();
        // And the FCC cell coverage hexes + legend + hover badge.
        removeCellCoverage();
        // Land-owner click mode + outlines.
        parcelsDisarm();
        parcelsClear();
        // TX boundary rings.
        removeTxBoundaries();
    }

    // 50ms quiet-after-last-mutation, 300ms hard cap. Tuning history:
    // 500 → 150 (snappier edits, more CPU) → 300 (heavier sites were
    // spending too much time rebuilding overlays during zoom/pan storms;
    // 300ms cap halves the rebuild frequency during continuous mutation
    // with imperceptible UX cost — combined with the hash-based skip
    // check in runUpdate it materially reduces CPU on dense sites).
    const debouncedUpdate = debounce(runUpdate, UPDATE_DELAY_MS, 300);
    const observerConfig = { attributes: true, childList: true, subtree: true, attributeFilter: ['d', 'stroke', 'stroke-width', 'class'] };

    let mapPaneWaitTimer = null;

    // v34.40 — auto-kick safety net for the "stuck after refresh" bug
    // documented in project-stuck-after-refresh memory. After ACTIVATED,
    // schedule a one-shot check; if Leaflet tile layers haven't rendered
    // by the time it fires, auto-fire the Kick that the user would
    // otherwise have to trigger via Shift+K. One auto-kick per page load
    // to prevent infinite loops if the kick itself doesn't recover.
    let stuckCheckTimer = null;
    let autoKickFiredThisLoad = false;
    const STUCK_CHECK_DELAY_MS = 4000;

    function detectStuckRender() {
        if (!isActive) return false;
        // Map ref still null after activation → very likely stuck
        const map = getLeafletMap();
        if (!map) return true;
        // Leaflet tile pane should have at least one layer by now
        const tilePane = document.querySelector('.leaflet-tile-pane');
        if (!tilePane) return true;
        const layers = tilePane.querySelectorAll('.leaflet-layer');
        if (layers.length === 0) return true;
        // Bonus signal: if we have KML features loaded for this site AND
        // the relevant category is configured to render, we should see
        // at least one of our SVG paths. Absence = render loop broken.
        const sid = getCurrentSiteID();
        if (sid) {
            const expectingRender = KML_TYPES.some(t => {
                const feats = kmlFeatures[kmlKey(sid, t)];
                if (!feats || feats.length === 0) return false;
                return toggleState[`${t}.show`] !== false
                    && toggleState[`${t}.outline`] !== false;
            });
            if (expectingRender) {
                const overlays = document.querySelectorAll('path[data-buffer-kind^="kml-"]');
                if (overlays.length === 0) return true;
            }
        }
        return false;
    }

    function scheduleStuckCheckAfterActivation() {
        // Only one auto-kick per page load. If user manually Shift+K's
        // after we've fired, that's fine — but we don't keep trying.
        if (autoKickFiredThisLoad) return;
        if (stuckCheckTimer) { clearTimeout(stuckCheckTimer); stuckCheckTimer = null; }
        stuckCheckTimer = setTimeout(() => {
            stuckCheckTimer = null;
            if (!isActive || autoKickFiredThisLoad) return;
            if (!detectStuckRender()) return;
            autoKickFiredThisLoad = true;
            console.warn(`${TAG} 🦵 auto-kick — stuck render detected ${STUCK_CHECK_DELAY_MS}ms post-activation (no tile layers / no overlays despite features loaded)`);
            performKick('auto: stuck render detected');
        }, STUCK_CHECK_DELAY_MS);
    }

    // Shared Kick implementation — used by Shift+K hotkey AND by the
    // v34.40 auto-kick safety net. Extracted from the old inline hotkey
    // handler so both paths use the exact same recovery sequence.
    function performKick(reason) {
        const wasActive = isActive || toggleState.master !== false;
        console.log(`${TAG} 🦵 Kick — forcing re-init (wasActive=${wasActive}, reason: ${reason})`);
        setActiveState(false);
        leafletMapRef = null;
        observerTarget = null;
        warmupRunsRemaining = 10;
        if (!wasActive) return;
        setTimeout(() => {
            console.log(`${TAG} 🦵 Kick — re-activating + nudging Leaflet to capture map ref`);
            setActiveState(true);
            // Dispatch resize so Leaflet's _onResize fires invalidateSize
            // on every existing map → our patched method captures the map ref.
            try { window.dispatchEvent(new Event('resize')); } catch (e) {}
            // After the capture, force tile layers to redraw. v34.18 testing
            // showed map ref captures fine but ortho tiles don't render
            // until user manually zooms — Leaflet's tile pipeline needs an
            // explicit redraw() to re-fetch/re-render.
            setTimeout(() => {
                const map = getLeafletMap();
                if (!map || typeof map.eachLayer !== 'function') return;
                try { map.invalidateSize(); } catch (e) {}
                let redrawn = 0;
                map.eachLayer(layer => {
                    if (layer && typeof layer.redraw === 'function' && layer._url) {
                        try { layer.redraw(); redrawn++; } catch (e) {}
                    }
                });
                console.log(`${TAG} 🦵 Kick — forced redraw on ${redrawn} tile layer(s)`);
                // Also force-refresh the cached asset state/equipment data —
                // users reach for Shift+K after editing an asset and expect
                // its color/visibility to update. (IFRAME owns the fetch.)
                if (CONTEXT === 'IFRAME') {
                    const sid = getCurrentSiteID();
                    if (sid) fetchAssetStates(sid, true);
                }
                runUpdate();
            }, 200);
        }, 100);
    }

    function setActiveState(newState) {
        if (isActive === newState) return;
        isActive = newState;
        if (isActive) {
            // Try to grab the Leaflet map's prototype now so any future maps
            // register themselves. Existing maps fall through to fallback
            // detection in getLeafletMap().
            patchLeafletMap();
            attachObserverWhenReady();
            // Kick off the KML fetch for whatever site we're currently on.
            // No-op if no site ID, no token, or already cached.
            const sid = getCurrentSiteID();
            if (sid) fetchKMLForSite(sid);
        } else {
            console.log(`${TAG} 🔴 DEACTIVATED`);
            if (mapPaneWaitTimer) { clearTimeout(mapPaneWaitTimer); mapPaneWaitTimer = null; }
            if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
            if (observer) { observer.disconnect(); observer = null; }
            if (stuckCheckTimer) { clearTimeout(stuckCheckTimer); stuckCheckTimer = null; }
            observerTarget = null;
            cleanup();
        }
    }

    // On reload, the styler activates before the host app's React has mounted the
    // map. If we attach the observer to document.body fallback, later mutations
    // sometimes don't fire reliably for the map-pane subtree — so the user
    // ends up having to tinker with toggles to force a fresh runUpdate.
    // Instead: poll until .leaflet-map-pane exists, THEN attach the observer
    // and run the first update. Cheap (every 200ms, max 30s).
    function attachObserverWhenReady(attempt = 0) {
        if (!isActive) return; // deactivated while waiting
        const container = document.querySelector('.leaflet-map-pane')
            || document.querySelector('.leaflet-overlay-pane');
        if (!container) {
            // TOP frame caps at 5 attempts (1s) because Percepto's Leaflet
            // map is always in the IFRAME — TOP retrying for 30s is just
            // noise. IFRAME keeps the full 30s budget because its first-load
            // can take ~7s on some pages. v34.121: EXCEPT on Data View,
            // where the map genuinely lives in TOP — full budget there.
            const cap = (CONTEXT === 'TOP' && !isDataViewRoute()) ? 5 : 150;
            if (attempt > cap) {
                if (CONTEXT === 'TOP') {
                    console.log(`${TAG} no map-pane in TOP frame after ${cap} tries — that's expected; map lives in iframe.`);
                } else {
                    console.warn(`${TAG} gave up waiting for .leaflet-map-pane after 30s`);
                }
                return;
            }
            mapPaneWaitTimer = setTimeout(() => attachObserverWhenReady(attempt + 1), 200);
            return;
        }
        mapPaneWaitTimer = null;
        if (observer) observer.disconnect();
        console.log(`${TAG} 🟢 ACTIVATED (map-pane found on attempt ${attempt + 1})`);
        // v34.40: arm the stuck-render auto-kick safety net (one-shot per
        // page load). Detects the "stuck after refresh" symptom — tile
        // layers/overlays not rendering despite activation — and silently
        // recovers via a single auto-Kick. See detectStuckRender() above.
        scheduleStuckCheckAfterActivation();
        observerTarget = container;
        observer = new MutationObserver((recs) => {
            perfTally(recs);
            let relevant = false;
            for (let i = 0; i < recs.length; i++) { if (!isNoiseMutation(recs[i])) { relevant = true; break; } }
            if (!relevant) { _perf.ignored++; return; }
            if (mapMoving) return;        // v34.184: finishMove() rebuilds once the map is at rest
            _perfFromObserver = true; debouncedUpdate();
        });
        observer.observe(container, observerConfig);
        bindMovePause();
        // v34.122 — Data View zoom fix: on DV, Leaflet only rewrites ITS OWN
        // layers' attributes on zoom/pan — no SS-style mutation storm reaches
        // our observer, so our injected SVG sat stale in a shifted coordinate
        // space until the 3s heartbeat. We own the map instance on DV, so bind
        // its own events as the redraw trigger. Guarded per-map instance so
        // observer re-attaches never stack duplicate listeners.
        if (CONTEXT === 'TOP' && isDataViewRoute()) {
            const dvMap = getLeafletMap();
            if (dvMap && !dvMap.__aimStylerZoomHook) {
                dvMap.__aimStylerZoomHook = true;
                let dvRedrawTimer = null;
                const dvRedraw = () => {
                    if (!isActive) return;
                    if (dvRedrawTimer) clearTimeout(dvRedrawTimer);
                    dvRedrawTimer = setTimeout(() => { dvRedrawTimer = null; runUpdate(); }, 120);
                };
                try {
                    dvMap.on('zoomend moveend viewreset', dvRedraw);
                    console.log(`${TAG} DV zoom/move redraw hook bound to map`);
                } catch (e) { console.warn(`${TAG} DV zoom hook failed:`, e); }
            } else if (!dvMap) {
                console.warn(`${TAG} DV: map-pane found but map instance not captured yet — zoom hook deferred to next attach`);
            }
        }
        // First-render watchdog: after attach, run runUpdate up to N times
        // unconditionally (bypass hash check) so we recover from the case
        // where the very first runUpdate fires before Leaflet's overlay-pane
        // SVG is mounted. Without this, the first run produces ourN=0,
        // lastUpdateHash captures that state, and every subsequent heartbeat
        // matches the hash and skips — leaving overlays absent indefinitely.
        // Symptom that motivated this: laptop sleep + regular page refresh
        // produced exactly this stuck state. 10 ticks × 3s = 30s warmup.
        warmupRunsRemaining = 10;
        runUpdate();
        // Heartbeat: re-run periodically so buffers catch up even if the
        // MutationObserver misses a relevant change (the host app's React can
        // re-mount subtrees in patterns that don't reliably bubble childList
        // events to our observer target). 3s is the safety-net cadence —
        // most "missed" changes self-correct via the next user interaction's
        // mutation, so a slower heartbeat is fine. Combined with the
        // hash-based no-op check in runUpdate, idle CPU cost is negligible.
        if (heartbeatInterval) clearInterval(heartbeatInterval);
        heartbeatInterval = setInterval(() => {
            if (!isActive) {
                clearInterval(heartbeatInterval);
                heartbeatInterval = null;
                return;
            }
            // Defense-in-depth: if Percepto's React detached the node our
            // observer was attached to, we wouldn't have received any
            // mutation events for the new subtree. Force a runUpdate so its
            // built-in self-heal re-attaches the observer (and re-renders).
            // This bypasses the hash check below.
            if (observerTarget && !document.body.contains(observerTarget)) {
                runUpdate();
                return;
            }
            // Warmup: bypass hash check until we've run at least N times
            // post-activation, so a too-early first render that produced
            // ourN=0 doesn't lock us into a stuck state.
            if (warmupRunsRemaining > 0) {
                warmupRunsRemaining--;
                runUpdate();
                return;
            }
            // Hash-based no-op: if relevant inputs (line counts, zoom,
            // KML feature counts, toggles, validator results, OUR overlay
            // count) match the last render, skip the wipe+rebuild. Mutation
            // observer catches actual changes; heartbeat is just the safety net.
            if (computeUpdateHash() === lastUpdateHash) return;
            runUpdate();
        }, 3000);
    }

    function toggleStyler() {
        const newState = !isActive;
        setActiveState(newState);
        stateChannel.postMessage({ action: "TOGGLE", state: newState });
    }

    function installListener() {
        window.addEventListener('keydown', function(e) {
            // Defer to the control panel's hotkey router once it's announced
            // itself — prevents Shift+O double-firing (control panel toggles,
            // then our own listener toggles again, net no change).
            if (controlPanelDetected) return;
            var el = e.target;
            if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
                el.isContentEditable || el.closest('.ant-input') || el.closest('.ant-select') ||
                el.getAttribute('role') === 'textbox') return;

            if (e.shiftKey && (e.code === TRIGGER_KEY_CODE || e.key === 'O' || e.key === 'o')) {
                e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
                toggleStyler();
            }
        }, true);
    }

    // Asset lockdown via CSS pointer-events.
    //
    // v34.29 and earlier used a capture-phase event handler that called
    // stopImmediatePropagation on mousedown/click of asset paths. Two bugs:
    //   - Map pan didn't work over assets (mousedown was killed, so Leaflet
    //     never started the pan drag).
    //   - Pin-drop tools couldn't fire INSIDE assets (the host app's click
    //     handler on the map container never received the event — we'd
    //     stopped propagation).
    //
    // The new approach: inject a CSS rule that sets `pointer-events: none`
    // on white asset paths when body has the `aim-asset-locked` class.
    // Clicks pass through to the map underneath, so pan + pin-drop work.
    // The asset's own Leaflet click handler doesn't fire because no events
    // reach the element at all. Shift held temporarily removes the body
    // class (re-enables events) so the user can still click the asset to
    // interact with it.
    //
    // Tradeoff: hover events also don't fire while locked → tooltips don't
    // appear → Copy Asset Name (Shift+Ctrl+Q) doesn't see a tooltip unless
    // the user moves the cursor across the asset while Shift is held.
    // Acceptable for E1; document in CHANGELOG.
    const ASSET_LOCK_STYLE_ID = 'aim-asset-lock-css';
    const ASSET_LOCK_CSS = `
        body.aim-asset-locked path.leaflet-interactive[stroke="#ffffff"] {
            pointer-events: none !important;
        }
    `;
    const ASSET_LOCK_BODY_CLASS = 'aim-asset-locked';
    let shiftIsHeld = false;

    function ensureAssetLockStyle() {
        if (document.getElementById(ASSET_LOCK_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = ASSET_LOCK_STYLE_ID;
        style.textContent = ASSET_LOCK_CSS;
        (document.head || document.documentElement).appendChild(style);
    }

    function applyAssetLockClass() {
        if (!document.body) return;
        const locked = toggleState['asset.locked'] === true && !shiftIsHeld;
        document.body.classList.toggle(ASSET_LOCK_BODY_CLASS, locked);
    }

    function installAssetLockHandler() {
        if (window.aimAssetLockInstalled) return;
        window.aimAssetLockInstalled = true;
        ensureAssetLockStyle();
        // Track Shift modifier — when held, lift the lock so the user can
        // click through to the asset for interaction. Capture phase so we
        // catch it regardless of focus target. Re-applies the class on
        // every transition.
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Shift' && !shiftIsHeld) {
                shiftIsHeld = true;
                applyAssetLockClass();
            }
        }, true);
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Shift' && shiftIsHeld) {
                shiftIsHeld = false;
                applyAssetLockClass();
            }
        }, true);
        // If focus leaves the window mid-shift, we may miss the keyup and
        // be stuck in shift-held state. Reset on blur as a safety net.
        window.addEventListener('blur', () => {
            if (shiftIsHeld) {
                shiftIsHeld = false;
                applyAssetLockClass();
            }
        }, true);
        applyAssetLockClass();
    }

    function setupControlPanel() {
        try {
            controlChannel = new BroadcastChannel(CONTROL_CHANNEL_NAME);
        } catch (e) {
            console.warn(`${TAG} control channel unavailable:`, e);
            return;
        }
        controlChannel.onmessage = (ev) => {
            controlPanelDetected = true;
            const msg = ev.data || {};
            if (msg.type === 'REQUEST_REGISTRATIONS') {
                registerWithControlPanel();
            } else if (msg.type === 'SET_TOGGLE' && msg.scriptId === SCRIPT_ID) {
                const newVal = msg.value !== undefined ? msg.value : msg.enabled;
                const prev = toggleState[msg.toggleId];
                // IDEMPOTENT no-op for duplicate broadcasts. Control Panel
                // runs in both TOP and IFRAME, and re-broadcasts every
                // toggle's value to a script on each REGISTER — so each
                // SET_TOGGLE typically arrives 2-4×. Without this guard,
                // every duplicate ran the special-case logic below (e.g.
                // applyAssetLockClass), wrote toggleState, and could
                // cascade through Map Styler ↔ Perf Shield broadcasts.
                // See [[feedback-set-toggle-handlers-must-be-idempotent]].
                if (newVal === prev) return;
                toggleState[msg.toggleId] = newVal;
                // Keep Fast FP Draw's piggybacked preview bands live-synced.
                if (msg.toggleId.indexOf('fp.') === 0) broadcastFpBufferSettings();
                // E1 auto-on coupling: when edit-mode for a KML type flips
                // ON, auto-flip show-hidden ON too so the user can see what
                // they've hidden (otherwise they'd flip a line invisible
                // and have nothing to right-click for "Unhide"). We don't
                // auto-flip OFF when edit-mode leaves — the user might want
                // to keep ghosting on while not actively editing.
                if ((msg.toggleId === 'distro.edit-mode' || msg.toggleId === 'trans.edit-mode' || msg.toggleId === 'route.edit-mode')
                    && newVal === true && prev !== true) {
                    const type = msg.toggleId.split('.')[0];
                    const hiddenKey = `${type}.show-hidden`;
                    if (toggleState[hiddenKey] !== true) {
                        toggleState[hiddenKey] = true;
                        // Echo back so the panel checkbox + GM storage update.
                        controlChannel.postMessage({
                            type: 'SET_TOGGLE', scriptId: SCRIPT_ID,
                            toggleId: hiddenKey, value: true, enabled: true,
                        });
                    }
                }
                // Asset lock toggled — apply/remove the body class immediately
                // so the user sees the pointer-events effect without waiting
                // for the next runUpdate or interaction.
                if (msg.toggleId === 'asset.locked') {
                    applyAssetLockClass();
                }
                // QA prod-KML source flipped — the filename base changed, so
                // drop everything loaded and refetch under the new names.
                if (msg.toggleId === 'qa-prod-kmls') {
                    kmlMissing.clear();
                    const sid = getCurrentSiteID();
                    if (sid) {
                        KML_TYPES.forEach(t => { delete kmlFeatures[kmlKey(sid, t)]; });
                        fetchKMLForSite(sid, true);
                    }
                    showKMLToast(newVal
                        ? 'QA now reads PROD\'s power-line KMLs (write paths locked).'
                        : 'QA back on its own qa-* KML files.', 5000);
                }
                // Color-by-state flipped on → kick off the entity fetch now so
                // the styling appears without waiting for another interaction.
                // (Tags are re-matched every runUpdate, so no clearing needed on
                // flip-off; the runUpdate below repaints with coloring removed.)
                if (msg.toggleId === 'asset.by-state' && newVal) {
                    const sid = getCurrentSiteID();
                    if (sid) fetchAssetStates(sid, true);
                }
                if (msg.toggleId === 'master') {
                    // Only log when the value actually transitions. The Control
                    // Panel re-broadcasts SET_TOGGLE on every REGISTER from any
                    // script — with several scripts × TOP+IFRAME contexts, that's
                    // dozens of redundant arrivals per page load. setActiveState
                    // is idempotent so calling it repeatedly is fine; we just
                    // don't want to log every one.
                    if (!!newVal !== !!prev) {
                        console.log(`${TAG} SET_TOGGLE master=${!!newVal}`);
                    }
                    setActiveState(!!newVal);
                } else if (isActive && prev !== newVal) {
                    scheduleToggleUpdate();
                }
            } else if (msg.type === 'SET_TOGGLE' && msg.scriptId === HZ_SCRIPT_ID) {
                handleHazardToggle(msg);   // v34.154: 🚧 Hazard Layer card (own scriptId)
            } else if (msg.type === 'TRIGGER_ACTION' && msg.scriptId === HZ_SCRIPT_ID && rendersInThisFrame()) {
                if (msg.tabId ? msg.tabId !== aimTabId() : document.hidden) return;   // tab-local (cross-tab rule)
                if (typeof document.hasFocus === 'function' && !document.hasFocus()) return;
                handleHazardAction(msg.actionId);
            } else if (msg.type === 'REFETCH_KMLS') {
                // Control panel just stored a new token (or the user clicked
                // refresh). Drop missing-cache entries for all types and
                // re-fetch for the current site.
                kmlMissing.clear();
                const sid = getCurrentSiteID();
                if (sid) {
                    KML_TYPES.forEach(t => { delete kmlFeatures[kmlKey(sid, t)]; });
                    fetchKMLForSite(sid, true);
                }
                fkFeatures = {}; fkFailed.clear(); fkKey = ''; fkListRepo(true);   // v34.140: fleet layers too
                hzReload();   // v34.154: hazards file too
            } else if (msg.type === 'TOKEN_VALUE') {
                // Control panel handed us the PAT (either on our REQUEST_TOKEN,
                // or proactively after the user saved a new one). Cache in
                // memory and kick off a fetch if we don't have data yet.
                const prev = cachedToken;
                cachedToken = msg.token || '';
                if (cachedToken && cachedToken !== prev) {
                    const sid = getCurrentSiteID();
                    if (sid) fetchKMLForSite(sid, true);
                    fkListRepo(false);   // v34.140: list the fleet layers once the PAT is known
                    if (isActive) applyHazards();   // v34.154: hazards file waits on the PAT too
                }
            } else if (msg.type === 'TRIGGER_ACTION' && msg.scriptId === SCRIPT_ID && rendersInThisFrame()) {
                // Cross-tab guard: BroadcastChannel delivers to EVERY open tab — only
                // the tab that pressed/clicked may act (tabId from CP v1.43+; visibility
                // fallback under an older CP).
                if (msg.tabId ? msg.tabId !== aimTabId() : document.hidden) return;
                // Button-type controls in the panel broadcast this when clicked.
                // Two gates here:
                //   1. rendersInThisFrame() — the IFRAME on Site Setup, or TOP on
                //      Data View (v34.121). A non-rendering frame running actions
                //      at best wastes CPU and at worst (split) fires confirm() +
                //      GitHub PUT twice.
                //   2. document.hasFocus() — BroadcastChannel delivers to EVERY
                //      open AIM tab in the same origin, not just the one the
                //      user clicked in. Without this gate, clicking Split on
                //      site 1597 in Tab A would fire confirm()/run on Tab B's
                //      open site 1599 too. Only the focused tab handles the
                //      action; all other tabs silently ignore.
                if (!document.hasFocus()) {
                    console.log(`${TAG} TRIGGER_ACTION ${msg.actionId} arrived but tab is not focused — ignoring (cross-tab broadcast).`);
                    return;
                }
                // v34.121 — Data View is VIEW-ONLY: overlays, basemaps, and
                // local view prefs work; anything that edits KML data, draws,
                // or validates against Site Setup entities stays SS-only.
                // Blocked loudly (toast), never silently.
                if (CONTEXT === 'TOP') {
                    const DV_SAFE_ACTIONS = [
                        'clear-hides-distro', 'clear-hides-trans', 'clear-hides-route',
                        'unhide-file-distro', 'unhide-file-trans', 'unhide-file-route',
                        'basemap-set-custom',
                        'parcels-arm', 'parcels-clear',
                        'rrc-scout-view', 'rrc-scout-clear', 'rrc-recon',
                        // 🎨 Asset styles are a view preference — DV renders
                        // asset boxes too (DV_ASSET_SELECTOR), so the editor
                        // and data refresh work there.
                        'asset-styles-editor', 'refresh-asset-data',
                        'fleetkml-refresh',   // v34.140: view-only overlay
                        'cell-refresh',       // v34.143: view-only overlay
                        'cell-towers-key',    // v34.146: stores a key, view-only
                        'cell-towers-kml',    // v34.147: download only
                    ];
                    if (!DV_SAFE_ACTIONS.includes(msg.actionId)) {
                        showKMLToast('That tool is Site-Setup-only — Data View is view-only.', 4000);
                        console.log(`${TAG} TRIGGER_ACTION ${msg.actionId} blocked on Data View (view-only)`);
                        return;
                    }
                }
                if (msg.actionId === 'run-validator') runCoverageValidator();
                else if (msg.actionId === 'clear-validator') clearCoverageValidator();
                else if (msg.actionId === 'run-asset-validator') runAssetCoverageValidator();
                else if (msg.actionId === 'clear-asset-validator') clearAssetCoverageValidator();
                else if (msg.actionId === 'clear-hides-distro') clearLocalHides('distro');
                else if (msg.actionId === 'clear-hides-trans') clearLocalHides('trans');
                else if (msg.actionId === 'clear-hides-route') clearLocalHides('route');
                else if (msg.actionId === 'unhide-file-distro') unhideAllFileHidden('distro');
                else if (msg.actionId === 'unhide-file-trans') unhideAllFileHidden('trans');
                else if (msg.actionId === 'unhide-file-route') unhideAllFileHidden('route');
                else if (msg.actionId === 'split-distro') splitMultiSegmentPlacemarks('distro');
                else if (msg.actionId === 'split-trans') splitMultiSegmentPlacemarks('trans');
                else if (msg.actionId === 'split-route') splitMultiSegmentPlacemarks('route');
                else if (msg.actionId === 'commit-distro') commitPendingOps('distro');
                else if (msg.actionId === 'commit-trans') commitPendingOps('trans');
                else if (msg.actionId === 'commit-route') commitPendingOps('route');
                else if (msg.actionId === 'discard-commits-distro') discardCommitOps('distro');
                else if (msg.actionId === 'discard-commits-trans') discardCommitOps('trans');
                else if (msg.actionId === 'discard-commits-route') discardCommitOps('route');
                else if (msg.actionId === 'add-new-distro') enterDrawMode('distro');
                else if (msg.actionId === 'add-new-trans') enterDrawMode('trans');
                else if (msg.actionId === 'add-new-route') enterDrawMode('route');
                else if (msg.actionId === 'add-new-route-polygon') enterDrawMode('route', null, 'polygon');
                else if (msg.actionId === 'seed-hifld-trans') seedTransLinesFromHIFLD();
                else if (msg.actionId === 'rrc-recon') runRrcRecon();
                else if (msg.actionId === 'rrc-scout-view') {
                    const sid2 = getCurrentSiteID();
                    const map2 = getLeafletMap();
                    if (!sid2 || !map2 || typeof map2.getBounds !== 'function') { showKMLToast('Map not ready.', 3000); return; }
                    if (toggleState['rrc.show'] !== true) { showKMLToast('Turn ON the Oil & Gas (Texas RRC) overlay first.', 5000); return; }
                    try {
                        const b2 = map2.getBounds();
                        _rrcScoutEnv = { sid: sid2, stamp: ++_rrcScoutStamp, env: [b2.getWest(), b2.getSouth(), b2.getEast(), b2.getNorth()] };
                        showKMLToast('🔭 Scouting this view — fetching wells/pipelines for the visible area…', 5000);
                        applyRrcLayers();
                    } catch (e) { showKMLToast('Could not read map bounds.', 3000); }
                }
                else if (msg.actionId === 'basemap-set-custom') basemapSetCustomUrl();
                else if (msg.actionId === 'parcels-arm') parcelsToggleArm();
                else if (msg.actionId === 'parcels-clear') { parcelsClear(); showKMLToast('Parcel outlines cleared.', 3000); }
                else if (msg.actionId === 'rrc-scout-clear') {
                    _rrcScoutEnv = null;
                    showKMLToast('Back to site-area wells only.', 3500);
                    applyRrcLayers();
                }
                else if (msg.actionId === 'fleetkml-refresh') {
                    fkFeatures = {}; fkFailed.clear(); fkKey = '';
                    showKMLToast('Re-listing fleet KML layers from GitHub…', 2500);
                    fkListRepo(true);
                }
                else if (msg.actionId === 'cell-refresh') cellRefresh();
                else if (msg.actionId === 'cell-towers-key') towerSetKeyAction();
                else if (msg.actionId === 'cell-towers-kml') towersToKml();
                else if (msg.actionId === 'cell-towers-gm') towersToGmRequest();
                else if (msg.actionId === 'refresh-asset-data') {
                    const sid = getCurrentSiteID();
                    if (sid) { console.log(`${TAG} asset-state: manual refresh requested`); fetchAssetStates(sid, true); }
                }
                else if (msg.actionId === 'asset-styles-editor') {
                    openAssetStylesPanel();
                }
            } else if (msg.type === 'PERF_TOGGLE') {
                // Driven by AIM Performance Shield. Mirror its state, then
                // apply IMMEDIATELY — independent of the styler master. These
                // are performance levers and must work even when the user has
                // the Outlines master OFF (which is exactly the case that made
                // them look broken: they used to gate on `if (isActive)
                // runUpdate()`, so a styler-off page silently ignored them).
                // applyPerfMapSettings() calls the underlying appliers, which
                // are idempotent and handle both the ON and OFF (restore)
                // branches, so we don't need the old `else restore…` calls.
                if (msg.key === 'hide-satellite') {
                    const next = !!msg.value;
                    if (next !== perfHideSatellite) { perfHideSatellite = next; applyPerfMapSettings(); }
                } else if (msg.key === 'ortho-lowres') {
                    const next = !!msg.value;
                    if (next !== perfOrthoLowRes) { perfOrthoLowRes = next; applyPerfMapSettings(); }
                } else if (msg.key === 'ortho-lowres-zoom') {
                    const n = Number(msg.value);
                    if (!isNaN(n) && n !== perfOrthoLowResZoom) { perfOrthoLowResZoom = n; applyPerfMapSettings(); }
                } else if (msg.key === 'hide-ortho') {
                    const next = !!msg.value;
                    if (next !== perfHideOrtho) { perfHideOrtho = next; applyPerfMapSettings(); }
                }
            } else if (msg.type === 'HOTKEY_FIRED' && msg.scriptId === SCRIPT_ID) {
                // Cross-tab guard: BroadcastChannel delivers to EVERY open tab — only
                // the tab that pressed/clicked may act (tabId from CP v1.43+; visibility
                // fallback under an older CP).
                if (msg.tabId ? msg.tabId !== aimTabId() : document.hidden) return;
                // Same cross-tab gate as TRIGGER_ACTION: hotkeys pressed in
                // one AIM tab shouldn't toggle styler / kick / etc. in every
                // other open AIM tab. Only the focused tab handles the key.
                if (!document.hasFocus()) {
                    return;
                }
                if (msg.hotkeyId === 'toggle-master') {
                    const next = !isActive;
                    toggleState.master = next;
                    setActiveState(next);
                    // Persist via control panel so the toggle reflects too.
                    controlChannel.postMessage({
                        type: 'SET_TOGGLE', scriptId: SCRIPT_ID, toggleId: 'master', enabled: next,
                    });
                    // Note: control panel will echo this back to us, but our
                    // SET_TOGGLE handler is idempotent.
                } else if (msg.hotkeyId === 'kick-styler') {
                    // Recovery hotkey for the "stuck after refresh" state.
                    // Background:
                    // - v34.17 cleared cached state + re-activated. In stuck
                    //   state the Leaflet map instance is unreachable from the
                    //   DOM (held in a WeakMap/closure) and our `initialize`
                    //   patch can't capture already-created maps.
                    // - v34.18 expanded patchLeafletMap to hook MULTIPLE
                    //   prototype methods (getPane, addLayer, invalidateSize…)
                    //   so any map operation captures `this` onto the container.
                    //   Kick dispatches a synthetic window resize → Leaflet's
                    //   _onResize calls invalidateSize → our patch captures.
                    // - v34.40 extracted the recovery sequence into performKick()
                    //   so the new auto-kick safety net can use the same code path.
                    performKick('manual via Shift+K');
                }
            }
        };
    }

    function registerWithControlPanel() {
        if (!controlChannel) return;
        controlChannel.postMessage({
            type: 'REGISTER',
            scriptId: SCRIPT_ID,
            name: 'Outlines',
            description: 'Horizontal safety buffers (FFZs, assets, flight paths)',
            version: SCRIPT_VERSION,
            frame: FRAME_ID,
            toggles: buildRegistrationToggles(),
            hotkeys: HOTKEYS,
        });
        // v34.154: 🚧 Hazard Layer — its own card (scriptId aim-hazards) so every
        // hazard control sits in one "Hazard Layer" section of the panel.
        controlChannel.postMessage({
            type: 'REGISTER', scriptId: HZ_SCRIPT_ID, name: 'Hazard Layer',
            description: 'Third-party pads, permits, rigs, frac crews, buildings and plugged wells around the site (Enverus + Ortho Scanner, data repo hazards/). Overlay only — never creates entities.',
            version: SCRIPT_VERSION, frame: FRAME_ID, group: 'Hazard Layer', scope: 'site-setup', priority: 10,
            toggles: buildHazardToggles(), hotkeys: [],
        });
        if (CONTEXT === 'IFRAME' && _rrcOperators.length) {
            try {
                stateChannel.postMessage({
                    action: 'RRC_OPERATORS', siteID: getCurrentSiteID(), operators: _rrcOperators,
                });
            } catch (e) {}
        }
        // Also ask for the PAT — the control panel responds with TOKEN_VALUE
        // if it has one. (The panel also auto-sends on REGISTER, but asking
        // explicitly covers the case where this script loaded first.)
        controlChannel.postMessage({ type: 'REQUEST_TOKEN' });
        // Ask Perf Shield to replay its current state — covers the case where
        // this script loaded after Perf Shield broadcast initial values.
        controlChannel.postMessage({ type: 'REQUEST_PERF_SETTINGS' });
    }

    setupControlPanel();
    registerWithControlPanel();
    fkListRepo(false);   // v34.140: no-op until the PAT arrives (TOKEN_VALUE re-tries)
    installListener();
    installAssetLockHandler();
    installKMLEditHandlers();
    // Power Line Editor bridge — the editor lives in its own script
    // (AIM_Power_Line_Editor.user.js) and owns the floating toolbar +
    // M1 click detection. All the actual edit + commit code stays here
    // (it's tightly coupled with rendering + commit pipeline). The
    // editor drives us via these messages; we push status updates so
    // its dirty-count badge stays in sync.
    //
    //   editor → styler:
    //     ENTER_VERTEX_EDIT { kmlType, pmIdx }
    //     ENTER_DRAW_MODE   { kmlType }
    //     EXIT_VERTEX_EDIT  { save?: bool }     // explicit exit
    //     COMMIT_KML        { kmlType }
    //     DISCARD_OPS       { kmlType }
    //     REQUEST_STATUS
    //   styler → editor:
    //     STATUS { siteID, distroCount, transCount,
    //              vertexEditActive, drawModeActive,
    //              vertexEditType?, vertexEditPmIdx? }
    //
    // Status is broadcast on REQUEST_STATUS and on any state change
    // (setCommitOps, enterVertexEdit, exitVertexEdit, enterDrawMode,
    // exitDrawMode, commit success/failure).
    //
    // TDZ NOTE: `let powerLineEditorChannel` is declared HERE (before
    // setupPowerLineEditorBridge() is called), not below. Function
    // declarations hoist but `let` does NOT — without this ordering,
    // the BroadcastChannel assignment inside the bridge fn hits TDZ.
    // Same pattern as feedback_perf_shield_tdz_pattern memory.
    let powerLineEditorChannel = null;
    setupKmlDataResponder();
    setupPowerLineEditorBridge();
    function broadcastPowerLineStatus() {
        if (!powerLineEditorChannel) return;
        const siteID = getCurrentSiteID();
        powerLineEditorChannel.postMessage({
            type: 'STATUS',
            siteID,
            distroCount: siteID ? commitOpsCount(siteID, 'distro') : 0,
            transCount: siteID ? commitOpsCount(siteID, 'trans') : 0,
            // v34.126: PLE (v0.18) ignores this — informational for now.
            routeCount: siteID ? commitOpsCount(siteID, 'route') : 0,
            vertexEditActive: !!vertexEditState,
            vertexEditType: vertexEditState ? vertexEditState.type : null,
            vertexEditPmIdx: vertexEditState ? vertexEditState.pmIdx : null,
            drawModeActive: !!drawingState,
            drawModeType: drawingState ? drawingState.type : null,
            mergeSelCount: mergeSelection ? mergeSelection.pms.length : 0,
            mergeSelType: mergeSelection ? mergeSelection.type : null,
        });
    }
    // Reports whether the canonical KML for this site+type exists in the
    // repo, based on state we already loaded at site nav (no network call):
    //   'exists'  — features are loaded (file present, even if it has 0 lines)
    //   'missing' — every filename candidate 404'd (kmlMissing set)
    //   'unknown' — not fetched / settled yet (in flight or never tried)
    function kmlExistenceState(siteID, type) {
        const key = kmlKey(siteID, type);
        if (Array.isArray(kmlFeatures[key])) return 'exists';
        if (kmlMissing.has(key)) return 'missing';
        return 'unknown';
    }

    // Guards in-flight create so a double-press of +D/+T doesn't PUT twice.
    const kmlCreating = new Set();

    // Builds a minimal, valid skeleton KML for a brand-new power-line layer.
    // Empty <Document> — applyCommitOpsToKML appends drawn <Placemark>s
    // straight into it, so no commit-path change is needed. The <Style> is
    // cosmetic (only seen if the file is opened in Google Earth; our render
    // uses the per-category toggle colors and ignores styleUrl).
    function buildEmptyKML(siteID, type) {
        const label = type === 'route' ? 'Proposed Routes'
            : `${kmlTypeLabel(type)} Power Lines`;
        const styleId = type === 'trans' ? 'rline' : (type === 'route' ? 'oline' : 'yline');
        // KML colors are aabbggrr: trans red, route bright orange (#ff9100), distro yellow.
        const color = type === 'trans' ? 'ff3030ff' : (type === 'route' ? 'ff0091ff' : 'ff00ffff');
        return `<?xml version='1.0' encoding='utf-8'?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>Site ${siteID} - ${label}</name>
    <Style id="${styleId}">
      <LineStyle>
        <color>${color}</color>
        <width>6.0</width>
      </LineStyle>
    </Style>
  </Document>
</kml>
`;
    }

    // Creates an empty KML in the data repo (Contents API PUT with NO sha —
    // that's how GitHub creates a new file). On success, seeds local state
    // as if the file had loaded empty and runs onReady (used to enter draw
    // mode). Lives here in Map Styler because it owns the token + commit
    // infra; PLE only sends the ENTER_DRAW_MODE that triggers it.
    function createEmptyKML(siteID, type, onReady) {
        const key = kmlKey(siteID, type);
        if (kmlCreating.has(key)) { showKMLToast(`Already creating the ${type} KML…`, 3000); return; }
        const token = cachedToken || gmGet(TOKEN_KEY, '');
        if (!token) { showKMLToast('No GitHub token — set one in AIM Controls first.', 4500); return; }
        if (typeof GM_xmlhttpRequest !== 'function') {
            showKMLToast('Tampermonkey grants need re-approval — open the script in Tampermonkey.', 6000);
            return;
        }
        if (kmlWritesBlocked()) return;
        const path = `${kmlSiteBase(siteID)}-${type}.kml`;
        const url = `${GITHUB_API_BASE}/repos/${KMLS_REPO}/contents/${encodeURIComponent(path)}`;
        const xmlText = buildEmptyKML(siteID, type);
        let contentB64;
        try {
            const utf8 = new TextEncoder().encode(xmlText);
            let bin = '';
            for (let i = 0; i < utf8.length; i++) bin += String.fromCharCode(utf8[i]);
            contentB64 = btoa(bin);
        } catch (e) {
            showKMLToast('Create failed: cannot encode XML.', 5000);
            console.error(`${TAG} createEmptyKML btoa failed:`, e);
            return;
        }
        kmlCreating.add(key);
        showKMLToast(`Creating empty ${type} KML (${path})…`, 8000);
        try {
            GM_xmlhttpRequest({
                method: 'PUT',
                url,
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Accept': 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                },
                // No `sha` → create. branch pins it to main.
                data: JSON.stringify({ message: `[AIM site ${siteID}] ${type}: create empty power-line KML`, content: contentB64, branch: KMLS_BRANCH }),
                timeout: 20000,
                onload: (resp) => {
                    kmlCreating.delete(key);
                    if (resp.status === 200 || resp.status === 201) {
                        // Seed local state so the rest of the pipeline treats
                        // the file as loaded-and-empty.
                        kmlFeatures[key] = [];
                        kmlResolvedPath[key] = path;
                        kmlMissing.delete(key);
                        gmSet(KML_CACHE_PREFIX + gmEnvKey(key), { features: [], at: Date.now(), path });
                        // Cache the new SHA so the first real commit can skip
                        // the GET (same fast-path the commit code uses).
                        try {
                            const respJson = JSON.parse(resp.responseText);
                            const newSha = respJson && respJson.content && respJson.content.sha;
                            if (newSha) committedKmlCache[key] = { sha: newSha, xmlText };
                        } catch (e) { /* non-fatal — commit will GET the sha */ }
                        showKMLToast(`✓ Created empty ${type} KML for site ${siteID}. Draw your lines, then click ✓ to commit.`, 6000);
                        console.log(`${TAG} created empty ${type} KML at ${path} (HTTP ${resp.status})`);
                        if (isActive) runUpdate();
                        try { broadcastPowerLineStatus(); } catch (e2) {}
                        if (typeof onReady === 'function') { try { onReady(); } catch (e3) { console.warn(`${TAG} createEmptyKML onReady threw:`, e3); } }
                    } else if (resp.status === 422) {
                        // 422 = file already exists. Someone created it (or a
                        // race). Treat as success-ish: clear missing + refetch.
                        kmlMissing.delete(key);
                        delete kmlFeatures[key];
                        showKMLToast(`A ${type} KML already exists now — reloading it.`, 5000);
                        fetchKMLForSite(siteID, true);
                    } else if (resp.status === 401 || resp.status === 403) {
                        showKMLToast(`Create denied (${resp.status}) — your PAT may lack write access to the data repo.`, 7000);
                        console.warn(`${TAG} createEmptyKML denied ${resp.status}`);
                    } else {
                        showKMLToast(`Create failed (HTTP ${resp.status}).`, 6000);
                        console.warn(`${TAG} createEmptyKML HTTP ${resp.status}: ${resp.responseText && resp.responseText.slice(0, 200)}`);
                    }
                },
                onerror: () => {
                    kmlCreating.delete(key);
                    showKMLToast(`Create failed: network error.`, 5000);
                    console.warn(`${TAG} createEmptyKML network error`);
                },
                ontimeout: () => {
                    kmlCreating.delete(key);
                    showKMLToast(`Create timed out — check your connection and try again.`, 5000);
                    console.warn(`${TAG} createEmptyKML timed out`);
                },
            });
        } catch (e) {
            kmlCreating.delete(key);
            showKMLToast('Create failed to start.', 4000);
            console.error(`${TAG} createEmptyKML threw:`, e);
        }
    }

    // Called when +D/+T asks to draw. If the canonical KML doesn't exist
    // yet, warn the user (so they can upload a real one first) and offer to
    // create a blank file to draw into. Returns true if draw mode was
    // entered (or scheduled to enter after create); false if we blocked it.
    function enterDrawModeChecked(type, seedCoord) {
        const siteID = getCurrentSiteID();
        if (!siteID) { showKMLToast('No site loaded — open a site first.', 3000); return false; }
        const state = kmlExistenceState(siteID, type);
        if (state === 'exists') { enterDrawMode(type, seedCoord); return true; }
        if (state === 'unknown') {
            // Not settled yet — kick a fetch and ask the user to retry in a
            // moment rather than guessing wrong about existence.
            fetchKMLForSite(siteID, true);
            showKMLToast(`Still checking the repo for a ${type} KML — press +${type === 'trans' ? 'T' : 'D'} again in a second.`, 4000);
            return false;
        }
        // state === 'missing' → prompt.
        const label = type === 'trans' ? 'transmission' : 'distribution';
        const ok = confirm(
            `No ${label} power-line KML exists for this site yet (${siteID}-${type}.kml).\n\n` +
            `If you already have power lines for this area, upload the KML to the data repo first, then reopen the site.\n\n` +
            `Click OK to create a new EMPTY ${label} KML now and start drawing.\n` +
            `Click Cancel to stop.`
        );
        if (!ok) { showKMLToast(`No ${label} KML created. Upload one, then reopen the site.`, 5000); return false; }
        createEmptyKML(siteID, type, () => enterDrawMode(type, seedCoord));
        return true;
    }

    function setupPowerLineEditorBridge() {
        try { powerLineEditorChannel = new BroadcastChannel('AIM_POWER_LINE_EDIT'); }
        catch (e) { console.warn(`${TAG} PLE channel unavailable:`, e); return; }
        powerLineEditorChannel.onmessage = (ev) => {
            const m = ev.data || {};
            if (m.type === 'REQUEST_STATUS') { broadcastPowerLineStatus(); return; }
            // Only the frame that actually has the Leaflet map should act
            // on commands. v34.48 fix: `isActive` is NOT a sufficient
            // gate — TOP frame auto-activates via the 1.5s safety timer
            // even though it has no map-pane. The real gate is
            // `getLeafletMap()` returning non-null — only true in iframe.
            if (!isActive) {
                if (m.type !== 'STATUS') console.log(`${TAG} PLE bridge: dropping ${m.type} (isActive=false)`);
                return;
            }
            if (!getLeafletMap()) {
                if (m.type !== 'STATUS') console.log(`${TAG} PLE bridge: dropping ${m.type} (no Leaflet map — likely TOP frame)`);
                return;
            }
            if (m.type !== 'STATUS') console.log(`${TAG} PLE bridge: handling ${m.type}`, m);
            try {
                if (m.type === 'ENTER_VERTEX_EDIT' && m.kmlType) {
                    // v34.47: addedIdx for pending-add (green) lines,
                    // pmIdx for file lines. Mutually exclusive.
                    if (Number.isFinite(m.addedIdx)) {
                        enterAddedVertexEdit(m.kmlType, m.addedIdx);
                    } else if (Number.isFinite(m.pmIdx)) {
                        enterVertexEdit(m.kmlType, m.pmIdx);
                    }
                } else if (m.type === 'EXIT_VERTEX_EDIT') {
                    exitVertexEdit({ save: !!m.save });
                } else if (m.type === 'ENTER_DRAW_MODE' && m.kmlType) {
                    // v34.61: optional seedCoord {lat,lng} for branching
                    // (Phase 3a). When present, draw mode pre-seeds
                    // vertex 0 at that coord so the new line starts
                    // attached to the source vertex.
                    // v34.68: gate on KML existence. If no canonical KML for
                    // this site+type, warn + offer to create a blank one to
                    // draw into (so committing drawn lines doesn't later 404).
                    enterDrawModeChecked(m.kmlType, m.seedCoord || null);
                } else if (m.type === 'CONVERT_LINE' && m.kmlType) {
                    // Convert one line to the OTHER power-line type. File line
                    // (pmIdx) → delete on source + added on target. Pending-add
                    // line (addedIdx) → move between added arrays.
                    convertLine(m.kmlType, Number.isFinite(m.addedIdx)
                        ? { addedIdx: m.addedIdx } : { pmIdx: m.pmIdx });
                } else if (m.type === 'TOGGLE_MERGE_SELECT' && m.kmlType && Number.isFinite(m.pmIdx)) {
                    toggleMergeSelect(m.kmlType, m.pmIdx);
                } else if (m.type === 'PERFORM_MERGE') {
                    performMerge();
                } else if (m.type === 'CLEAR_MERGE_SELECTION') {
                    clearMergeSelection();
                } else if (m.type === 'COMMIT_KML' && m.kmlType) {
                    // v34.46: was commitKMLChanges (legacy hide-only path);
                    // commitPendingOps is the ops-aware fn that handles
                    // modify/delete/added. Was silently saying "no pending
                    // changes" for newly-added lines.
                    // A commit may shift pmIdx (structural delete/add), so any
                    // lingering merge selection on this type is now ambiguous —
                    // clear it so highlights can't point at the wrong line.
                    if (mergeSelection && mergeSelection.type === m.kmlType) clearMergeSelection({ silent: true });
                    commitPendingOps(m.kmlType);
                } else if (m.type === 'DISCARD_OPS' && m.kmlType) {
                    discardCommitOps(m.kmlType);
                } else if (m.type === 'DISCARD_ADDED_LINE' && m.kmlType && Number.isFinite(m.addedIdx)) {
                    // v34.64: PLE delete-mode + click on a green pending-add
                    // line. Discard outright (splice from co.added) — there's
                    // no "mark for deletion" stage for pending-adds.
                    //
                    // CRITICAL: exit ANY active added-line vertex edit first
                    // because the splice shifts subsequent indices and a
                    // stale vertexEditState.addedIdx would point to the
                    // wrong line on the next interaction.
                    const siteID = getCurrentSiteID();
                    if (siteID) {
                        if (vertexEditState && vertexEditState.isAdded) {
                            exitVertexEdit({ save: false, silent: true });
                        }
                        const co = getCommitOps(siteID, m.kmlType);
                        const target = co.added && co.added[m.addedIdx];
                        if (target) {
                            const name = target.name || '(unnamed)';
                            co.added.splice(m.addedIdx, 1);
                            setCommitOps(siteID, m.kmlType, co);
                            const count = commitOpsCount(siteID, m.kmlType);
                            showKMLToast(`Discarded pending ${m.kmlType} line "${name}". ${count} pending commit${count === 1 ? '' : 's'}.`, 4500);
                            if (isActive) runUpdate();
                            try { broadcastPowerLineStatus(); } catch (e2) {}
                        } else {
                            showKMLToast(`Pending ${m.kmlType} line at index ${m.addedIdx} not found — may have already been discarded.`, 4000);
                        }
                    }
                } else if (m.type === 'MARK_LINE_FOR_DELETE' && m.kmlType && Number.isFinite(m.pmIdx)) {
                    // v34.55: PLE's delete-line-mode → M1 on a power
                    // line dispatches this instead of ENTER_VERTEX_EDIT.
                    // Calls the existing markPlacemarkForDelete which
                    // queues an op + flips render to red dashed.
                    const siteID = getCurrentSiteID();
                    if (siteID) {
                        markPlacemarkForDelete(siteID, m.kmlType, m.pmIdx);
                        const count = commitOpsCount(siteID, m.kmlType);
                        showKMLToast(`Marked ${m.kmlType} #${m.pmIdx} for deletion. ${count} pending — click ✓ in the strip to commit.`, 4500);
                        if (isActive) runUpdate();
                        try { broadcastPowerLineStatus(); } catch (e2) {}
                    }
                }
            } catch (e) {
                console.warn(`${TAG} PLE command failed (${m.type}):`, e);
            }
        };
    }

    // KML data sharing — other AIM scripts (Asset Inspector's Site Setup
    // Analyzer) need access to the parsed KML features we've already
    // loaded. Rather than have each script re-fetch from GitHub, expose
    // the in-memory data on a dedicated channel.
    //   REQUEST_KML_FEATURES { siteID }
    //     → KML_FEATURES_RESPONSE { siteID, distro: [feat,…], trans: [feat,…] }
    // Both sides early-out if siteID mismatches their current site, so a
    // request fired before a site nav doesn't pollute the response.
    function setupKmlDataResponder() {
        let chan;
        try { chan = new BroadcastChannel('AIM_KML_DATA'); }
        catch (e) { console.warn(`${TAG} KML data channel unavailable:`, e); return; }
        chan.onmessage = (ev) => {
            const m = ev.data || {};
            // v34.128: the Asset Inspector's Route Converter reports which
            // route placemarks became real FFZs/FPs — mark them for delete
            // in the route KML and run the normal commit prompt. Same
            // frame/focus gating as TRIGGER_ACTION (BroadcastChannel
            // reaches every tab; only the focused rendering frame acts).
            if (m.type === 'MARK_ROUTES_CONVERTED') {
                if (!rendersInThisFrame() || !document.hasFocus()) return;
                const sid = getCurrentSiteID();
                if (!sid || String(sid) !== String(m.siteID)) return;
                const idxs = Array.isArray(m.pmIdxs) ? m.pmIdxs.filter(n => Number.isFinite(n)) : [];
                if (!idxs.length) return;
                idxs.forEach(i => markPlacemarkForDelete(sid, 'route', i));
                showKMLToast(`${idxs.length} converted route${idxs.length === 1 ? '' : 's'} marked for deletion from the route KML — confirm the commit to finish.`, 6000);
                if (isActive) runUpdate();
                // Slight delay so the toast paints before the confirm() blocks.
                setTimeout(() => { try { commitPendingOps('route'); } catch (e) { console.error(`${TAG} route-converted commit failed:`, e); } }, 400);
                return;
            }
            if (m.type !== 'REQUEST_KML_FEATURES') return;
            const reqSite = m.siteID;
            if (!reqSite) return;
            // Only respond if we have data for the requested site —
            // avoids the asker getting empty arrays from another tab on
            // a different site.
            const distro = kmlFeatures[`${reqSite}|distro`] || [];
            const trans = kmlFeatures[`${reqSite}|trans`] || [];
            const route = kmlFeatures[`${reqSite}|route`] || [];
            if (distro.length === 0 && trans.length === 0 && route.length === 0) return;
            chan.postMessage({
                type: 'KML_FEATURES_RESPONSE',
                siteID: reqSite,
                distro,
                trans,
                route,
                fromVersion: SCRIPT_VERSION,
            });
        };
    }

    // Safety net: if no SET_TOGGLE for `master` arrives shortly after
    // registration, auto-activate. Symptom this prevents: when the Control
    // Panel's GM storage gets wiped (browsing-data clear, etc.) the panel
    // sometimes doesn't echo SET_TOGGLE for the master and the styler stays
    // dormant — KMLs load but nothing renders, satellite stays visible.
    // Only fires if the user hasn't explicitly turned master off (we'd see
    // that as toggleState.master === false from an arrived SET_TOGGLE).
    setTimeout(() => {
        if (!isActive && toggleState.master !== false) {
            console.log(`${TAG} master SET_TOGGLE not received within 1.5s — auto-activating (schema default)`);
            setActiveState(true);
        }
    }, 1500);

    // Detect site navigation (the host app is a hash-routed SPA — the styler
    // stays loaded across site changes, so we have to spot the hash change
    // ourselves and re-fetch the appropriate KML and reload validator pins).
    let lastSiteID = getCurrentSiteID();
    let lastWasDataView = CONTEXT === 'TOP' && isDataViewRoute();
    // v34.181 (#357): follow the open mission / preset focus field.
    setInterval(() => assetFocusTick(false), 1000);
    window.addEventListener('hashchange', () => {
        const sid = getCurrentSiteID();
        // v34.121 — also react to route flips between Data View and other
        // routes on the SAME site: in TOP, the map pane only exists on the
        // data_view route, so the observer must (re-)attach when we arrive
        // there (the site-unchanged early-return used to swallow this).
        const dvNow = CONTEXT === 'TOP' && isDataViewRoute();
        const dvFlipped = dvNow !== lastWasDataView;
        lastWasDataView = dvNow;
        if (sid === lastSiteID && !dvFlipped) return;
        if (sid === lastSiteID && dvFlipped) {
            if (isActive && dvNow) {
                console.log(`${TAG} route changed to data_view — attaching observer to TOP map`);
                if (observer) { observer.disconnect(); observer = null; }
                observerTarget = null;
                attachObserverWhenReady();
                if (sid) fetchKMLForSite(sid);
            }
            return;
        }
        lastSiteID = sid;
        // Any in-progress vertex edit OR draw mode belongs to the
        // previous site — bail out silently so handles/clicks don't
        // linger and accidentally save against the wrong KML on the
        // new site.
        if (vertexEditState) exitVertexEdit({ save: false, silent: true });
        if (drawingState) exitDrawMode({ silent: true });
        // Merge selection holds pmIdx values for the OLD site — drop it.
        if (mergeSelection) clearMergeSelection({ silent: true });
        // v34.49: invalidate the SHA cache — it's keyed by siteID|type,
        // so technically it's safe to keep, but better to drop on site
        // nav so a stale entry can never apply to the wrong site.
        Object.keys(committedKmlCache).forEach(k => { delete committedKmlCache[k]; });
        loadValidatorResults();
        removeFleetKml();   // v34.140: never show the old site's clipped layers while the new bounds load
        removeCellCoverage(); cellResetForSite();   // v34.143: same for the FCC hexes
        if (isActive && sid) {
            console.log(`${TAG} site changed to ${sid} — fetching KML`);
            fetchKMLForSite(sid);
            runUpdate();
        }
    });

    // Restore any previously-saved validator pins for the current site so
    // they appear immediately when the styler activates.
    loadValidatorResults();
    // Wire up the click-to-dismiss handler once, against document.
    installValidatorClickDelegate();

    if (isActive) setActiveState(true);

})();