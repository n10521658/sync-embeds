const { Component, WorkspaceLeaf, MarkdownView, setIcon, editorInfoField } = require('obsidian');
const { EditorView } = require('@codemirror/view');
const ViewportController = require('./viewport-controller');
const DynamicPaths = require('./dynamic-paths');
const FoldState = require('./fold-state');
const PreviewEmbeds = require('./preview-embeds');
const { findSyncLinks, normalizeLinkInner, toEmbedLine, toCssLength } = require('./sync-links');

// How deep sync embeds may nest inside one another before we stop.
const MAX_EMBED_DEPTH = 4;
// Budget per animation frame for starting embeds that just became visible.
const FRAME_BUDGET_MS = 8;

class EmbedManager {
    constructor(plugin) {
        this.plugin = plugin;
        this.embedRegistry = new WeakMap();
        this.activeEmbeds = new Set();
        this.viewportController = new ViewportController(plugin);
        this.dynamicPaths = new DynamicPaths(plugin);
        this.foldState = new FoldState(plugin);
        this.previews = new PreviewEmbeds(this);
        // One IntersectionObserver per rootMargin, shared by every embed.
        this.observers = new Map();
        this.visibilityCallbacks = new WeakMap();
        this.jobs = [];
        this.jobsScheduled = false;
    }

    /**
     * Resolves once `el` comes within lazyLoadThreshold of the viewport. Elements that
     * are display:none (e.g. lines an embedded editor hides outside its section) never
     * resolve, so they cost nothing. Unobserved when `lifecycle` unloads.
     */
    whenVisible(el, lifecycle) {
        return new Promise((resolve) => {
            const observer = this.getObserver();
            this.visibilityCallbacks.set(el, resolve);
            observer.observe(el);
            lifecycle?.register(() => {
                observer.unobserve(el);
                this.visibilityCallbacks.delete(el);
            });
        });
    }

    getObserver() {
        const margin = this.plugin.settings.lazyLoadThreshold || '100px';
        let observer = this.observers.get(margin);
        if (!observer) {
            observer = new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue;
                    observer.unobserve(entry.target);
                    const resolve = this.visibilityCallbacks.get(entry.target);
                    this.visibilityCallbacks.delete(entry.target);
                    if (resolve) this.enqueue(resolve);
                }
            }, { rootMargin: margin, threshold: 0 });
            this.observers.set(margin, observer);
        }
        return observer;
    }

    /** Run `job` soon, spreading bursts (a table scrolling into view) across frames. */
    enqueue(job) {
        this.jobs.push(job);
        if (this.jobsScheduled) return;
        this.jobsScheduled = true;
        const drain = () => {
            const start = performance.now();
            while (this.jobs.length && performance.now() - start < FRAME_BUDGET_MS) {
                const next = this.jobs.shift();
                try { next(); } catch (error) { console.error('Sync Embeds: job failed', error); }
            }
            if (this.jobs.length) {
                requestAnimationFrame(drain);
            } else {
                this.jobsScheduled = false;
            }
        };
        requestAnimationFrame(drain);
    }

    /** Whether this embed starts as a lightweight preview (see PreviewEmbeds). */
    usesPreview(identity, options = {}) {
        const mode = this.plugin.settings.lazyEditors || 'inline';
        if (mode === 'off') return false;
        if (mode === 'inline' && !identity.inline) return false;
        // These options restyle the embedded editor's own DOM (list markers, the
        // callout/title header), which a static preview can't reproduce faithfully,
        // so such embeds keep loading a real editor.
        if (options.callout === true || options.title === true) return false;
        if (options.marker !== undefined && options.marker !== true) return false;
        if (/^[+-]?\d+$/.test(String(options['marker-indent'] ?? '').trim())
            && parseInt(options['marker-indent'], 10) !== 0) return false;
        return true;
    }

    cleanup() {
        this.observers.forEach(observer => observer.disconnect());
        this.observers.clear();
        this.jobs = [];
        this.previews.cleanup();
        this.activeEmbeds.forEach(embedData => {
            if (embedData.component) embedData.component.unload();
            if (embedData.leaf) embedData.leaf.detach();
        });
        this.activeEmbeds.clear();
        if (this.dynamicPaths) this.dynamicPaths.cleanup();
    }

    getEmbedFromElement(element) {
        if (!element) return null;
        let current = element;
        while (current && current !== document.body) {
            if (current.classList && current.classList.contains('sync-embed')) {
                const embedData = this.embedRegistry.get(current);
                if (embedData) return embedData;
            }
            current = current.parentElement;
        }
        return null;
    }

    createSyncContainer(el) {
        const syncContainer = el.createDiv('sync-container');
        syncContainer.style.setProperty('--sync-embed-height', toCssLength(this.plugin.settings.embedHeight) || 'auto');
        syncContainer.style.setProperty('--sync-max-height', toCssLength(this.plugin.settings.maxEmbedHeight) || 'none');
        syncContainer.style.setProperty('--sync-gap', toCssLength(this.plugin.settings.gapBetweenEmbeds) || '16px');
        return syncContainer;
    }

    /**
     * Merge per-embed options from `{key:value}` with plugin defaults.
     * Explicit per-embed options always win; `parseEmbedOptions` stays raw so callers
     * like ReadingModeController can distinguish an explicit `{readingMode:false}`
     * from an omitted option.
     */
    resolveEmbedOptions(rawOptions = {}) {
        const s = this.plugin.settings || {};
        const resolved = { ...rawOptions };

        if (resolved.height === undefined && s.embedHeight !== undefined) {
            resolved.height = s.embedHeight;
        }
        if (resolved.maxHeight === undefined && s.maxEmbedHeight !== undefined) {
            resolved.maxHeight = s.maxEmbedHeight;
        }
        if (resolved.width === undefined && s.defaultWidth !== undefined) {
            resolved.width = s.defaultWidth;
        }
        if (resolved.callout === undefined) {
            resolved.callout = s.renderAsCallout === true;
        }
        if (resolved.collapse === undefined) {
            resolved.collapse = s.defaultCollapse === true;
        }
        if (resolved.box === undefined) {
            resolved.box = s.defaultBox !== false;
        }
        if (resolved.seamless === undefined) {
            resolved.seamless = s.defaultSeamless === true;
        }
        if (resolved['block-ids'] === undefined) {
            resolved['block-ids'] = s.defaultBlockIds !== false;
        }
        if (
            rawOptions.marker === undefined &&
            s.defaultMarker !== '' &&
            s.defaultMarker !== undefined &&
            s.defaultMarker !== true
        ) {
            resolved.marker = s.defaultMarker;
        }
        if (
            rawOptions['marker-indent'] === undefined &&
            s.defaultMarkerIndent !== 0 &&
            s.defaultMarkerIndent !== undefined &&
            s.defaultMarkerIndent !== '' &&
            parseInt(s.defaultMarkerIndent, 10) !== 0
        ) {
            resolved['marker-indent'] = s.defaultMarkerIndent;
        }

        if (rawOptions.title === undefined) {
            if (resolved.seamless === true) {
                resolved.title = s.showInlineTitle === 'always';
            } else {
                resolved.title = s.showInlineTitle !== false;
            }
        } else {
            resolved.title = rawOptions.title === true;
        }

        return resolved;
    }

    applyEdgeLabelSizing(host, edgeLabel, options) {
        const width = toCssLength(options.width) || '400px';
        const height = toCssLength(options.height);
        host.style.width = width;
        // Advanced Canvas' markdown labels cap their own box with these.
        edgeLabel.style.setProperty('--ac-markdown-label-max-width', width);
        if (height && height !== 'auto') {
            host.style.height = height;
            edgeLabel.style.setProperty('--ac-markdown-label-max-height', height);
        } else {
            host.style.height = '';
            edgeLabel.style.setProperty('--ac-markdown-label-max-height', 'none');
        }
    }

    applyContainerStyleClasses(syncContainer, resolvedOptionsList) {
        syncContainer.removeClass('sync-seamless', 'sync-no-box');
        if (!resolvedOptionsList || resolvedOptionsList.length === 0) return;

        // {seamless:true} and {box:false} strip chrome from the block as a whole, so
        // they only take effect when every embed in the block asks for it — one embed
        // cannot remove a border it shares with its siblings.
        if (resolvedOptionsList.every(options => options.seamless === true)) {
            syncContainer.addClass('sync-seamless');
        } else if (resolvedOptionsList.every(options => options.box === false)) {
            syncContainer.addClass('sync-no-box');
        }
    }

    /**
     * Render one inline sync link — `![[Note{sync-embed:true}]]` written anywhere in a
     * note rather than inside a ```sync block — into `host`.
     *
     * `host` must end up in the document: the nesting chain and the canvas edge label
     * context are both read off its ancestors, so rendering waits until it is attached.
     *
     * Inside a canvas edge label, {width:n,height:m} size the embed's box (bare numbers
     * are pixels); the box scrolls when the content is larger.
     */
    async renderInlineEmbed(inner, host, ctx, { selfInfo = null, ordinal = 0 } = {}) {
        for (let frames = 0; !host.isConnected; frames++) {
            if (frames > 120) return; // never attached (rendered off-screen and dropped)
            await new Promise(resolve => requestAnimationFrame(resolve));
        }

        // Everything below (table context, ordinals, the embed itself) is only worth
        // doing for an embed the user can see. Hidden copies, e.g. the table inside an
        // embedded editor's hidden lines, stop here and cost nothing.
        const lifecycle = new Component();
        lifecycle.load();
        ctx?.addChild?.(lifecycle);
        await this.whenVisible(host, lifecycle);
        if (!host.isConnected || !lifecycle._loaded) return;

        const normalizedInner = normalizeLinkInner(inner);
        host.dataset.syncInner = normalizedInner;

        const rawLine = toEmbedLine(normalizedInner);
        const parsed = this.parseEmbedOptions(rawLine);
        const rawOptions = parsed.options;
        const options = this.resolveEmbedOptions(rawOptions);

        let effectiveCtx = ctx;
        let effectiveSelfInfo = selfInfo;
        let effectiveOrdinal = ordinal;

        const edgeLabel = host.closest('.canvas-path-label');
        if (edgeLabel) {
            host.addClass('sync-edge-host');
            edgeLabel.addClass('sync-edge-label');
            this.applyEdgeLabelSizing(host, edgeLabel, options);
            this.isolateFromCanvas(host);
        }

        const tableWidget = host.closest('.cm-table-widget');
        const tableCell = host.closest('td, th');
        if (tableCell) {
            host.addClass('sync-table-host');
            if (!edgeLabel && rawOptions.width !== undefined) {
                const width = toCssLength(options.width);
                if (width) host.style.width = width;
            }
        }
        if (tableWidget) {
            const tableCtx = await this.resolveTableWidgetContext(tableWidget, host, normalizedInner, effectiveCtx);
            if (!host.isConnected) return;
            if (tableCtx?.selfInfo) effectiveSelfInfo = tableCtx.selfInfo;
            if (typeof tableCtx?.ordinal === 'number') effectiveOrdinal = tableCtx.ordinal;
            if (!effectiveCtx?.sourcePath && tableCtx?.sourcePath) {
                const origCtx = effectiveCtx;
                effectiveCtx = {
                    sourcePath: tableCtx.sourcePath,
                    addChild: (c) => origCtx?.addChild?.(c),
                    getSectionInfo: (el) => origCtx?.getSectionInfo?.(el) ?? null
                };
            }
            this.isolateFromTable(host);
        }

        const syncContainer = this.createSyncContainer(host);
        syncContainer.addClass('sync-inline');
        if (edgeLabel) {
            // The box itself is sized on the host, so the embed inside must not double-apply embedHeight.
            syncContainer.style.setProperty('--sync-embed-height', 'auto');
        }
        syncContainer._syncRawEmbedOptions = [rawOptions];
        this.applyContainerStyleClasses(syncContainer, [options]);

        await this.processEmbed(
            { line: parsed.line, options, rawOptions },
            syncContainer,
            effectiveCtx,
            false,
            effectiveSelfInfo,
            this.readEmbedChain(host),
            {
                rawLine,
                ordinal: effectiveOrdinal,
                isEdgeLabel: Boolean(edgeLabel),
                isTableCell: Boolean(tableCell),
                host,
                edgeLabel,
                syncContainer,
                lifecycle,
                inline: true,
                visible: true
            }
        );
    }

    isTableDelimiterLine(text) {
        const stripped = String(text || '').replace(/^(?:\s*>\s*)+/, '').trim();
        if (!stripped.includes('-')) return false;
        return /^\|?(?:\s*:?-+:?\s*\|)+\s*(?::?-+:?\s*)?$/.test(stripped)
            || /^\|\s*:?-+:?\s*\|?$/.test(stripped);
    }

    tableLineRangeAt(doc, pos) {
        const clampedPos = Math.max(0, Math.min(pos, doc.length));
        let line = doc.lineAt(clampedPos).number - 1;
        const lastLine = doc.lines - 1;
        const lineText = (idx) => (idx >= 0 && idx <= lastLine ? doc.line(idx + 1).text : '');

        const isCandidateTableRow = (idx) => {
            if (idx < 0 || idx > lastLine) return false;
            const text = lineText(idx).replace(/^(?:\s*>\s*)+/, '').trim();
            if (!text || !text.includes('|')) return false;
            if (/^#{1,6}\s/.test(text)) return false;
            if (/^(`{3,}|~{3,})/.test(text)) return false;
            return true;
        };

        if (!isCandidateTableRow(line)) {
            if (isCandidateTableRow(line + 1)) {
                line = line + 1;
            } else if (isCandidateTableRow(line - 1)) {
                line = line - 1;
            } else {
                return null;
            }
        }

        let lineStart = line;
        // Stop walking up at the header row right above the delimiter line so a
        // preceding pipe-containing line (e.g. a wikilink alias with no blank gap)
        // is never absorbed into the table range.
        if (!this.isTableDelimiterLine(lineText(lineStart + 1))) {
            let probe = lineStart;
            let foundHeader = false;
            while (probe > 0 && isCandidateTableRow(probe - 1)) {
                probe--;
                if (this.isTableDelimiterLine(lineText(probe + 1))) {
                    lineStart = probe;
                    foundHeader = true;
                    break;
                }
            }
            if (!foundHeader) {
                lineStart = probe;
            }
        }

        let lineEnd = line;
        while (lineEnd < lastLine && isCandidateTableRow(lineEnd + 1)) {
            lineEnd++;
        }

        return { lineStart, lineEnd };
    }

    async resolveTableWidgetContext(tableWidget, host, normalizedInner, ctx) {
        const outerEditorEl = tableWidget.closest('.cm-editor');
        const outerView = outerEditorEl ? EditorView.findFromDOM(outerEditorEl) : null;
        if (!outerView) return null;

        let tableRange = null;
        for (let attempt = 0; attempt < 10; attempt++) {
            if (!tableWidget.isConnected) return null;
            try {
                const pos = outerView.posAtDOM(tableWidget, 0);
                tableRange = this.tableLineRangeAt(outerView.state.doc, pos);
                if (tableRange) break;
            } catch {
                // Table widget not laid out by CodeMirror yet.
            }
            await new Promise(resolve => requestAnimationFrame(resolve));
        }
        if (!tableRange) return null;

        const outerText = this.plugin.sourceModel.textOfDoc(outerView.state.doc);
        const sourcePath = ctx?.sourcePath
            || outerView.state.field(editorInfoField, false)?.file?.path
            || '';
        const selfInfo = {
            text: outerText,
            lineStart: tableRange.lineStart,
            lineEnd: tableRange.lineEnd
        };

        let ordinal = 0;
        const model = this.plugin.sourceModel;
        const tr = host.closest('tr');
        const tableEl = tableWidget.querySelector('table');
        const rows = tableEl
            ? Array.from(tableEl.querySelectorAll('tr')).filter(row => row.closest('table') === tableEl)
            : [];
        const rowIdx = tr ? rows.indexOf(tr) : -1;

        if (rowIdx >= 0) {
            const sourceRowLine = rowIdx === 0
                ? tableRange.lineStart
                : Math.min(tableRange.lineStart + 1 + rowIdx, tableRange.lineEnd);
            ordinal = model.countBeforeLine(outerText, sourcePath, normalizedInner, sourceRowLine);

            for (const el of tr.querySelectorAll('.sync-inline-host')) {
                if (el === host) break;
                if (el.closest('tr') !== tr) continue;
                const nestedEmbed = el.closest('.sync-embed');
                if (nestedEmbed && tr.contains(nestedEmbed)) continue;
                if (el.dataset?.syncInner === normalizedInner) ordinal++;
            }
        } else {
            ordinal = model.countBeforeLine(outerText, sourcePath, normalizedInner, tableRange.lineStart);
        }

        return { selfInfo, ordinal, sourcePath };
    }

    /**
     * A Live Preview table widget switches cells or collapses back to raw markdown on
     * clicks and editing/navigation keys. Keep interactions inside a rendered `.sync-embed`
     * from reaching `.cm-table-widget` while leaving error boxes, cell padding, and
     * Ctrl/Cmd/Alt shortcuts unobstructed.
     */
    isolateFromTable(host) {
        const insideEmbed = (event) => Boolean(event.target?.closest?.('.sync-embed'));

        for (const type of ['click', 'dblclick', 'pointerdown', 'mousedown', 'contextmenu']) {
            host.addEventListener(type, (event) => {
                if (insideEmbed(event)) event.stopPropagation();
            });
        }
        for (const type of ['keydown', 'keyup', 'keypress']) {
            host.addEventListener(type, (event) => {
                if (insideEmbed(event) && !(event.ctrlKey || event.metaKey || event.altKey)) {
                    event.stopPropagation();
                }
            });
        }
        for (const type of ['beforeinput', 'input', 'paste', 'cut']) {
            host.addEventListener(type, (event) => {
                if (insideEmbed(event)) event.stopPropagation();
            });
        }
    }

    /**
     * A canvas edge label selects its edge (or enters label editing) on click, and the
     * canvas pans/zooms on pointer and wheel events. Keep all of that out of an embed
     * living inside a label so its editor can be used normally. Ctrl/Cmd+wheel still
     * reaches the canvas, so zooming over a label keeps working.
     */
    isolateFromCanvas(host) {
        for (const type of ['click', 'dblclick', 'pointerdown', 'mousedown', 'contextmenu']) {
            host.addEventListener(type, (event) => event.stopPropagation());
        }
        host.addEventListener('wheel', (event) => {
            if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
        }, { passive: true });
    }

    async processSyncBlock(source, el, ctx) {
        el.empty();
        const syncContainer = this.createSyncContainer(el);

        const embedLines = source.split('\n')
            .map(line => line.trim())
            .filter(line => line.startsWith('![[') && line.endsWith(']]'));

        if (embedLines.length === 0) {
            syncContainer.createDiv('sync-empty').setText('No embeds found in sync block');
            return;
        }

        const parsedEmbeds = embedLines.map(line => {
            const { line: cleanedLine, options: rawOptions } = this.parseEmbedOptions(line);
            return {
                line: cleanedLine,
                rawOptions,
                options: this.resolveEmbedOptions(rawOptions)
            };
        });

        syncContainer._syncRawEmbedOptions = parsedEmbeds.map(p => p.rawOptions);
        this.applyContainerStyleClasses(syncContainer, parsedEmbeds.map(p => p.options));

        const estimatedHeight = embedLines.length * 200;
        syncContainer.style.minHeight = `${estimatedHeight}px`;

        // Where this sync block itself sits in its own note, so a same-note embed can
        // tell whether it would be transcluding the block that renders it.
        const selfInfo = ctx.getSectionInfo ? ctx.getSectionInfo(el) : null;
        // Which embeds we are already nested inside, to stop cycles across notes.
        const chain = this.readEmbedChain(el);

        // Which repeat of its own link each embed is, so two sync blocks pointing at the
        // same note keep separate fold state instead of overwriting each other's.
        const ordinals = this.foldState.assignOrdinals(embedLines, selfInfo);

        for (let i = 0; i < parsedEmbeds.length; i++) {
            await this.processEmbed(parsedEmbeds[i], syncContainer, ctx, i > 0, selfInfo, chain, {
                rawLine: embedLines[i],
                ordinal: ordinals[i],
                syncContainer
            });
        }

        setTimeout(() => { syncContainer.style.minHeight = ''; }, 100);
    }

    parseEmbedOptions(line) {
        const optionsMatch = line.match(/\{([^}]+)\}\]\]$/);
        const options = {};
        if (optionsMatch) {
            const pairs = optionsMatch[1].split(',');
            pairs.forEach(pair => {
                // Split on the FIRST colon only: values are free text and may contain
                // their own, e.g. {marker:1.} or a time format.
                const separator = pair.indexOf(':');
                if (separator === -1) return;

                const key = pair.slice(0, separator).trim();
                const value = pair.slice(separator + 1).trim();
                if (!key) return;

                if (value === 'true') options[key] = true;
                else if (value === 'false') options[key] = false;
                else options[key] = value;
            });
            line = line.replace(/\{[^}]+\}\]\]$/, ']]');
        }
        return { line, options };
    }

    /**
     * Turn an option value into a CSS string literal for a `content:` property.
     */
    cssStringLiteral(value) {
        return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    }

    /**
     * {marker:...} restyles the list bullet/number of an embedded list item — useful
     * when a block embed of one item should read as part of a list in the host note.
     *
     *   {marker:false} / {marker:none}  strip the marker, put nothing back
     *   {marker:-} / {marker:bullet}    replace it with a native-looking dot
     *   {marker:1.} (any other text)    replace it with that literal text
     *
     * Every replacement also hides the source marker, otherwise the original and the
     * replacement both render.
     *
     * {marker-indent:±N} re-nests every list line in the embed by N whole list
     * levels, floored at the top level.
     *
     * {block-ids:false} hides the trailing ^blockid of every block in the embed.
     */
    applyMarkerOptions(embedContainer, options) {
        const marker = options.marker;

        if (marker !== undefined && marker !== true) {
            if (marker === false || marker === 'none') {
                embedContainer.addClass('sync-hide-marker');
            } else if (marker === 'bullet' || ['-', '*', '+'].includes(marker)) {
                embedContainer.addClass('sync-hide-marker', 'sync-marker-bullet');
            } else {
                embedContainer.addClass('sync-hide-marker', 'sync-marker-text');
                // The trailing space reproduces the gap baked into a literal "1. ".
                embedContainer.style.setProperty(
                    '--sync-marker-text',
                    this.cssStringLiteral(`${marker} `)
                );
            }
        }

        // {marker-indent:1} / {marker-indent:-1} re-nest the list lines by whole
        // levels. The floor at the top level is applied per line in CSS, since how
        // far a line may move out depends on how deep it already sits.
        const markerIndent = options['marker-indent'];
        if (/^[+-]?\d+$/.test(String(markerIndent).trim())) {
            const levels = parseInt(markerIndent, 10);
            if (levels !== 0) {
                embedContainer.addClass('sync-marker-indent');
                embedContainer.style.setProperty('--sync-marker-shift', String(levels));
            }
        }

        // {block-ids:false} hides the ^blockid tags the embedded blocks carry.
        if (options['block-ids'] === false) {
            embedContainer.addClass('sync-hide-block-ids');
        }
    }

    clearMarkerOptions(embedContainer) {
        embedContainer.removeClass(
            'sync-hide-marker',
            'sync-marker-bullet',
            'sync-marker-text',
            'sync-marker-indent',
            'sync-hide-block-ids'
        );
        embedContainer.style.removeProperty('--sync-marker-text');
        embedContainer.style.removeProperty('--sync-marker-text-width');
        embedContainer.style.removeProperty('--sync-marker-shift');
    }

    /**
     * Measure the width of a {marker:...} text replacement and publish it as
     * --sync-marker-text-width.
     *
     * The replacement is drawn by a pseudo-element, so its width can't be read back
     * from the DOM — but the hanging-indent rule in styles.css needs it to know where
     * the wrapped lines of the item should sit. Measure the same string in the
     * editor's own font instead, using a probe parked outside .cm-content so
     * CodeMirror's DOM observer never sees it.
     */
    measureMarkerText(embedData, text, attempts = 0) {
        const { view, containerEl } = embedData;
        if (!containerEl?.isConnected || !view?.containerEl) return;

        // Measure in the font of a line that actually carries a marker — the first
        // .cm-line in the embed is as likely to be a heading, whose larger font would
        // measure the replacement several pixels too wide.
        const line = view.containerEl.querySelector('.HyperMD-list-line:has(.cm-formatting-list)')
            || view.containerEl.querySelector('.cm-content');
        if (!line) {
            if (attempts < 10) requestAnimationFrame(() => this.measureMarkerText(embedData, text, attempts + 1));
            return;
        }

        const lineStyle = window.getComputedStyle(line);
        const probe = view.containerEl.createSpan();
        probe.textContent = text;
        Object.assign(probe.style, {
            position: 'absolute',
            visibility: 'hidden',
            whiteSpace: 'pre',
            fontVariantNumeric: 'tabular-nums',
            fontFamily: lineStyle.fontFamily,
            fontSize: lineStyle.fontSize,
            fontWeight: lineStyle.fontWeight,
            fontStyle: lineStyle.fontStyle,
            letterSpacing: lineStyle.letterSpacing,
        });

        const width = probe.getBoundingClientRect().width;
        probe.remove();

        // A width of 0 means the embed hadn't been laid out yet — try again next frame.
        if (width > 0) {
            containerEl.style.setProperty('--sync-marker-text-width', `${width}px`);
        } else if (attempts < 10) {
            requestAnimationFrame(() => this.measureMarkerText(embedData, text, attempts + 1));
        }
    }

    /**
     * The list of `path#target` keys of the embeds this element is rendered inside.
     * The chain is stamped onto each embedded view's container, which is an ancestor
     * of anything that view renders — including a nested sync block.
     */
    readEmbedChain(el) {
        const host = el.closest?.('[data-sync-embed-chain]');
        if (!host) return [];
        try {
            return JSON.parse(host.dataset.syncEmbedChain) || [];
        } catch {
            return [];
        }
    }

    /**
     * Embedding a note into itself is only safe when the embed targets a section or
     * block that does not contain the sync block doing the embedding. Returns an
     * error message when the embed must be refused, or null when it is allowed.
     */
    checkSameNoteEmbed(section, selfInfo) {
        if (!section) {
            return 'Cannot embed a note inside itself. Link to a section or block instead.';
        }

        if (!selfInfo) {
            // Without knowing where this sync block sits we cannot rule out a cycle.
            return 'Cannot create a recursive embed of the same note.';
        }

        const bounds = this.plugin.sourceModel.bounds('self', selfInfo.text, section);
        if (!bounds.found) {
            return `${section.startsWith('^') ? 'Block' : 'Section'} not found: ${section}`;
        }

        // The editable region is startLine + 1 .. endLine - 1.
        const overlaps = selfInfo.lineEnd >= bounds.startLine + 1 && selfInfo.lineStart <= bounds.endLine - 1;
        if (overlaps) {
            return 'Cannot create a recursive embed: this sync block is inside the target section.';
        }

        return null;
    }

    async processEmbed(parsedEmbed, container, ctx, addGap, selfInfo = null, chain = [], identity = {}) {
        try {
            const { line: cleanedLine } = parsedEmbed;
            const rawOptions = parsedEmbed.rawOptions ?? parsedEmbed.options ?? {};
            const options = parsedEmbed.rawOptions ? parsedEmbed.options : this.resolveEmbedOptions(rawOptions);
            const match = cleanedLine.match(/!\[\[([^\]|]+?)(?:\\?\|([^\]]*))?\]\]/);
            if (!match) return;

            let linkText = match[1];
            let displayAlias = match[2]?.replace(/\\\|/g, '|').trim();
            const hasDynamicPattern = /\{\{(date|time|title)/.test(linkText);

            if (hasDynamicPattern) {
                const cacheKey = `${linkText}-${ctx.sourcePath}`;
                const cached = this.dynamicPaths.pathCache.get(cacheKey);
                const now = Date.now();
                let resolvedText;
                
                if (cached && (now - cached.timestamp < 1000)) {
                    resolvedText = cached.value;
                } else {
                    resolvedText = this.dynamicPaths.resolve(linkText, ctx);
                    this.dynamicPaths.pathCache.set(cacheKey, { value: resolvedText, timestamp: now });
                }

                if (!displayAlias) displayAlias = linkText;
                linkText = resolvedText;
            }

            const linkPath = linkText.split('|')[0].trim();
            let notePath = linkPath.split('#')[0];
            const section = linkPath.includes('#') ? linkPath.substring(linkPath.indexOf('#') + 1) : null;

            if (!notePath) notePath = ctx.sourcePath;

            const file = this.plugin.app.metadataCache.getFirstLinkpathDest(notePath, ctx.sourcePath);
            if (!file) {
                this.renderError(container, `Note not found: ${notePath}`, addGap);
                return;
            }

            const embedKey = `${file.path}#${section || ''}`;

            if (chain.includes(embedKey)) {
                this.renderError(container, 'Cannot create a recursive embed: this embed is already open further up.', addGap);
                return;
            }

            if (chain.length >= MAX_EMBED_DEPTH) {
                this.renderError(container, `Embed nesting limit reached (${MAX_EMBED_DEPTH}).`, addGap);
                return;
            }

            if (file.path === ctx.sourcePath) {
                const reason = this.checkSameNoteEmbed(section, selfInfo);
                if (reason) {
                    this.renderError(container, reason, addGap);
                    return;
                }
            }

            const foldKey = this.foldState.keyFor(
                ctx.sourcePath,
                embedKey,
                identity.rawLine ?? cleanedLine,
                identity.ordinal ?? 0
            );

            const embedContainer = container.createDiv('sync-embed');
            if (addGap) embedContainer.addClass('sync-embed-gap');
            embedContainer.addClass('sync-embed-loading');
            if (options.seamless === true) embedContainer.addClass('sync-seamless');
            this.applyMarkerOptions(embedContainer, options);

            if (Object.keys(options).length > 0) {
                embedContainer.dataset.customOptions = JSON.stringify(options);
            }

            const placeholderText = displayAlias || `${file.basename}${section ? '#' + section : ''}`;
            const placeholder = embedContainer.createDiv('sync-embed-placeholder');
            placeholder.setText(`Loading ${placeholderText}...`);

            const renderAsCallout = options.callout === true;
            if (renderAsCallout) embedContainer.addClass('is-callout-style');

            const embedMeta = {
                rawOptions,
                isEdgeLabel: Boolean(identity.isEdgeLabel),
                isTableCell: Boolean(identity.isTableCell),
                host: identity.host || null,
                edgeLabel: identity.edgeLabel || null,
                syncContainer: identity.syncContainer || container
            };

            // Everything this embed creates later (preview, editor, observers) hangs off
            // one component, so it is torn down together however the embed goes away.
            let lifecycle = identity.lifecycle;
            if (!lifecycle) {
                lifecycle = new Component();
                lifecycle.load();
                ctx?.addChild?.(lifecycle);
            }
            embedMeta.lifecycle = lifecycle;

            // Not awaited: a ```sync block creates all its embeds up front, and each one
            // loads on its own once it scrolls into view.
            this.startEmbed(identity, embedContainer, lifecycle, () => this.mountEmbed(
                identity, embedContainer, file, section, displayAlias, ctx, placeholder,
                options, [...chain, embedKey], foldKey, embedMeta, lifecycle
            ));

        } catch (error) {
            console.error('Sync Embeds: Error processing embed:', error);
            this.renderError(container, `Error loading: ${error.message}`, addGap);
        }
    }

    async startEmbed(identity, embedContainer, lifecycle, mount) {
        try {
            if (!identity.visible) {
                await this.whenVisible(embedContainer, lifecycle);
            }
            if (!lifecycle._loaded) return;
            await mount();
        } catch (error) {
            console.error('Sync Embeds: Error loading embed:', error);
        }
    }

    async mountEmbed(identity, embedContainer, file, section, displayAlias, ctx, placeholder, options, fullChain, foldKey, embedMeta, lifecycle) {
        if (this.usesPreview(identity, options)) {
            await this.previews.mount({
                embedContainer,
                file,
                section,
                alias: displayAlias,
                ctx,
                placeholder,
                options,
                chain: fullChain,
                foldKey,
                meta: { ...embedMeta, lifecycle: null },
                lifecycle
            });
        } else {
            await this.loadEmbed(
                embedContainer, file, section, displayAlias, ctx, placeholder,
                options, fullChain, foldKey, embedMeta
            );
        }
    }

    async loadEmbed(embedContainer, file, section, alias, ctx, placeholder, customOptions = {}, chain = [], foldKey = null, meta = {}) {
        try {
            const rawOptions = meta.rawOptions || {};
            const resolvedOptions = meta.rawOptions ? this.resolveEmbedOptions(rawOptions) : customOptions;

            // Keep container styling in sync if settings changed while this lazy embed waited to intersect.
            embedContainer.toggleClass('sync-seamless', resolvedOptions.seamless === true);
            this.clearMarkerOptions(embedContainer);
            this.applyMarkerOptions(embedContainer, resolvedOptions);
            embedContainer.toggleClass('is-callout-style', resolvedOptions.callout === true);
            if (Object.keys(resolvedOptions).length > 0) {
                embedContainer.dataset.customOptions = JSON.stringify(resolvedOptions);
            } else {
                delete embedContainer.dataset.customOptions;
            }

            const component = new Component();
            const leaf = new WorkspaceLeaf(this.plugin.app);
            component.load();

            const embedData = {
                containerEl: embedContainer,
                file,
                section,
                alias,
                component,
                leaf,
                customOptions: resolvedOptions,
                rawOptions,
                isEdgeLabel: Boolean(meta.isEdgeLabel),
                isTableCell: Boolean(meta.isTableCell),
                host: meta.host || null,
                edgeLabel: meta.edgeLabel || null,
                syncContainer: meta.syncContainer || null,
                sourcePath: ctx.sourcePath,
                foldKey,
                caret: meta.caret || null
            };

            // Tie the leaf to the embed's lifecycle right away, so an embed torn down
            // while its editor is still loading (fast scrolling) doesn't leak the leaf.
            const owner = meta.lifecycle || null;
            if (owner) owner.addChild(component);
            const abandoned = () => !embedContainer.isConnected || (owner && !owner._loaded);
            const abandon = () => {
                const ownerAlive = owner && owner._loaded;
                if (ownerAlive) owner.removeChild(component);
                else component.unload();
                leaf.detach();
                // Reading view detaches sections and re-attaches the same DOM later;
                // load again once this embed is visible instead of staying on
                // "Loading…" for good. Promotions (meta.caret) are not retried.
                if (ownerAlive && !meta.caret) {
                    this.whenVisible(embedContainer, owner).then(() => {
                        if (owner._loaded && placeholder.isConnected) {
                            this.loadEmbed(embedContainer, file, section, alias, ctx, placeholder,
                                customOptions, chain, foldKey, meta);
                        }
                    });
                }
                return null;
            };

            component.addChild(new (class extends Component {
                constructor(manager, data) {
                    super();
                    this.manager = manager;
                    this.embedData = data;
                }
                async onunload() {
                    this.manager.activeEmbeds.delete(this.embedData);
                    if (this.manager.plugin.currentFocusedEmbed?.containerEl === this.embedData.containerEl) {
                        this.manager.plugin.currentFocusedEmbed = null;
                    }
                    if (this.embedData.leaf) this.embedData.leaf.detach();
                }
            })(this, embedData));

            // Stamp the chain on the leaf BEFORE opening the file: the view renders its
            // content — including any nested sync blocks — during openFile, and those
            // need to be able to see which embeds they are already inside.
            const chainJSON = JSON.stringify(chain);
            if (leaf.containerEl) leaf.containerEl.dataset.syncEmbedChain = chainJSON;

            await leaf.openFile(file, { state: { mode: 'source' } });
            if (abandoned()) return abandon();
            const view = leaf.view;

            if (!(view instanceof MarkdownView)) {
                this.renderError(embedContainer.parentElement, 'Failed to load a markdown view.', false);
                leaf.detach();
                return;
            }

            embedData.view = view;
            embedData.editor = view.editor;

            // Before the section viewport is measured: restoring folds changes which
            // lines CodeMirror renders, and the viewport rule is measured against those.
            this.foldState.attach(embedData);

            // Re-stamp on the view itself, since it gets re-parented out of the leaf
            // and into the page below.
            view.containerEl.dataset.syncEmbedChain = chainJSON;

            this.embedRegistry.set(embedContainer, embedData);
            this.activeEmbeds.add(embedData);

            // Bare numbers are pixels: {height:300} = {height:300px}.
            if (!embedData.isEdgeLabel && rawOptions.height !== undefined) {
                const height = toCssLength(resolvedOptions.height);
                if (height) embedContainer.style.setProperty('--sync-embed-height', height);
            }
            if (rawOptions.maxHeight !== undefined) {
                const maxHeight = toCssLength(resolvedOptions.maxHeight);
                if (maxHeight) embedContainer.style.setProperty('--sync-max-height', maxHeight);
            }

            const renderAsCallout = resolvedOptions.callout === true;
            if (resolvedOptions.collapse === true && renderAsCallout) {
                embedContainer.addClass('is-collapsed');
            }

            const headerTitle = alias || (section ? `${file.basename} > ${section}` : file.basename);

            if (section) {
                const content = view.editor.getValue();
                const sectionInfo = this.viewportController.findTargetBounds(content, section);

                if (!sectionInfo.found) {
                    embedContainer.empty();
                    embedContainer.removeClass('sync-embed-loading');
                    embedContainer.style.height = 'auto';
                    embedContainer.style.minHeight = '0';
                    const label = section.startsWith('^') ? 'Block' : 'Section';
                    this.renderError(embedContainer, `${label} not found: ${section}`, false);
                    leaf.detach();
                    return;
                }

                await this.viewportController.setupSectionViewport(embedData);
                if (abandoned()) return abandon();
            }

            // UNIFIED HEADER/TITLE LOGIC
            const userWantsTitle = resolvedOptions.title === true;
            
            // Callouts ALWAYS generate a header (for folding). Normal embeds respect settings.
            if (renderAsCallout || userWantsTitle) {
                this.setupHeaderUI(embedData, headerTitle, renderAsCallout, !!section);
            }

            // PROPERTIES LOGIC
            if (section) {
                this.hideProperties(embedData); // Sections shouldn't have properties
            } else if (this.plugin.settings.collapsePropertiesByDefault) {
                this.setupPropertiesCollapse(embedData); // Whole notes conditionally collapse natively
            }

            placeholder.replaceWith(view.containerEl);
            embedContainer.removeClass('sync-embed-loading');
            if (!owner) ctx.addChild(component);

            // Only measurable now that the editor is on the page and has a font.
            if (embedContainer.hasClass('sync-marker-text') && resolvedOptions.marker) {
                this.measureMarkerText(embedData, `${resolvedOptions.marker} `);
            }

            // The section viewport CSS was measured while this editor was still detached,
            // so CodeMirror had only rendered the top of the document. Now that the view
            // is on the page and CM can lay out every line, re-measure — otherwise any
            // section below the initial render window stays hidden (renders blank).
            if (section && embedData.viewportActive) {
                this.viewportController.remeasureViewport(embedData);
            }

            if (embedData.caret && !section) {
                this.viewportController.placeCaret(embedData);
            }

            return embedData;
        } catch (error) {
            console.error('Sync Embeds: Error loading embed:', error);
            placeholder.setText(`Error: ${error.message}`);
            placeholder.addClass('sync-embed-error');
            return null;
        }
    }

    getOwnHeaderElements(embedData) {
        const viewEl = embedData.view?.containerEl;
        if (!viewEl) return [];
        const headers = [];
        for (const child of Array.from(viewEl.children)) {
            if (child.classList?.contains('sync-embed-header')) headers.push(child);
        }
        const viewContent = viewEl.querySelector(':scope > .view-content') || viewEl.querySelector('.view-content');
        if (viewContent) {
            for (const child of Array.from(viewContent.children)) {
                if (child.classList?.contains('sync-embed-header')) headers.push(child);
            }
        }
        return headers;
    }

    removeOwnHeaderUI(embedData) {
        embedData._headerGen = (embedData._headerGen || 0) + 1;
        for (const el of this.getOwnHeaderElements(embedData)) {
            el.remove();
        }
    }

    setupHeaderUI(embedData, displayTitle, renderAsCallout, isSection) {
        const { view, file, section, containerEl } = embedData;
        const gen = (embedData._headerGen || 0) + 1;
        embedData._headerGen = gen;

        requestAnimationFrame(() => {
            setTimeout(() => {
                if (embedData._headerGen !== gen || !containerEl?.isConnected) return;

                // Completely kill the native title to prevent duplication
                const titleEl = view.containerEl.querySelector('.inline-title');
                if (titleEl) titleEl.style.display = 'none';

                const viewContent = view.containerEl.querySelector(':scope > .view-content')
                    || view.containerEl.querySelector('.view-content');
                if (!viewContent) return;
                if (this.getOwnHeaderElements(embedData).length > 0) return; // Prevent dupes

                const headerUI = document.createElement('div');
                headerUI.className = 'sync-embed-header';

                if (renderAsCallout) {
                    headerUI.classList.add('is-sticky');
                    
                    const foldBtn = headerUI.createDiv('sync-embed-fold');
                    setIcon(foldBtn, 'chevron-down');
                    
                    const linkPath = section ? `${file.path}#${section}` : file.path;
                    headerUI.createEl('a', {
                        cls: 'internal-link',
                        text: displayTitle,
                        attr: { 'href': linkPath, 'data-href': linkPath }
                    });

                    headerUI.addEventListener('click', (e) => {
                        if (e.target.closest('a')) return;
                        e.stopPropagation();
                        e.preventDefault();
                        containerEl.classList.toggle('is-collapsed');
                    });
                    
                    // Callout headers sit ABOVE the content to stick perfectly
                    view.containerEl.insertBefore(headerUI, viewContent);
                } else {
                    // Standard inline alias header sits inside the content
                    headerUI.textContent = displayTitle;
                    viewContent.insertBefore(headerUI, viewContent.firstChild);
                }
            }, 100);
        });
    }

    refreshAllEmbeds() {
        const s = this.plugin.settings;

        if (typeof document !== 'undefined') {
            document.querySelectorAll('.sync-container').forEach(container => {
                const isEdgeHost = Boolean(container.closest('.sync-edge-host'));
                container.style.setProperty(
                    '--sync-embed-height',
                    isEdgeHost ? 'auto' : (toCssLength(s.embedHeight) || 'auto')
                );
                container.style.setProperty('--sync-max-height', toCssLength(s.maxEmbedHeight) || 'none');
                container.style.setProperty('--sync-gap', toCssLength(s.gapBetweenEmbeds) || '16px');

                if (Array.isArray(container._syncRawEmbedOptions)) {
                    const resolvedList = container._syncRawEmbedOptions.map(raw => this.resolveEmbedOptions(raw));
                    this.applyContainerStyleClasses(container, resolvedList);
                }
            });
        }

        for (const embedData of this.activeEmbeds) {
            const rawOptions = embedData.rawOptions || {};
            const prev = embedData.customOptions || {};
            const next = this.resolveEmbedOptions(rawOptions);
            embedData.customOptions = next;

            const { containerEl, file, section, alias } = embedData;
            if (!containerEl) continue;

            if (Object.keys(next).length > 0) {
                containerEl.dataset.customOptions = JSON.stringify(next);
            } else {
                delete containerEl.dataset.customOptions;
            }

            if (embedData.isTableCell && embedData.host && !embedData.isEdgeLabel) {
                embedData.host.style.width = rawOptions.width !== undefined
                    ? (toCssLength(next.width) || '')
                    : '';
            }
            if (embedData.isEdgeLabel && embedData.host && embedData.edgeLabel) {
                this.applyEdgeLabelSizing(embedData.host, embedData.edgeLabel, next);
            } else if (!embedData.isEdgeLabel && rawOptions.height !== undefined) {
                const height = toCssLength(next.height);
                if (height) containerEl.style.setProperty('--sync-embed-height', height);
            } else {
                containerEl.style.removeProperty('--sync-embed-height');
            }

            if (rawOptions.maxHeight !== undefined) {
                const maxHeight = toCssLength(next.maxHeight);
                if (maxHeight) containerEl.style.setProperty('--sync-max-height', maxHeight);
            } else {
                containerEl.style.removeProperty('--sync-max-height');
            }

            containerEl.toggleClass('sync-seamless', next.seamless === true);

            this.clearMarkerOptions(containerEl);
            this.applyMarkerOptions(containerEl, next);
            if (containerEl.hasClass('sync-marker-text') && next.marker) {
                this.measureMarkerText(embedData, `${next.marker} `);
            }

            const prevCallout = prev.callout === true;
            const nextCallout = next.callout === true;
            containerEl.toggleClass('is-callout-style', nextCallout);

            if (!nextCallout) {
                containerEl.removeClass('is-collapsed');
            } else if (
                prevCallout !== nextCallout ||
                (rawOptions.collapse === undefined && prev.collapse !== next.collapse)
            ) {
                containerEl.toggleClass('is-collapsed', next.collapse === true);
            }

            const prevTitle = prev.title === true;
            const nextTitle = next.title === true;
            const prevHasHeader = prevCallout || prevTitle;
            const nextHasHeader = nextCallout || nextTitle;

            if (prevCallout !== nextCallout || prevHasHeader !== nextHasHeader) {
                this.removeOwnHeaderUI(embedData);
                if (nextHasHeader) {
                    const headerTitle = alias || (section ? `${file.basename} > ${section}` : file.basename);
                    this.setupHeaderUI(embedData, headerTitle, nextCallout, !!section);
                }
            }
        }
    }

    hideProperties(embedData) {
        const { view } = embedData;
        requestAnimationFrame(() => {
            setTimeout(() => {
                const propertiesEl = view.containerEl.querySelector('.metadata-container');
                if (propertiesEl) {
                    propertiesEl.style.display = 'none';
                }
            }, 50);
        });
    }

    setupPropertiesCollapse(embedData) {
        const { view } = embedData;
        requestAnimationFrame(() => {
            setTimeout(() => {
                const propertiesEl = view.containerEl.querySelector('.metadata-container');
                if (!propertiesEl) return;

                // Fire a real click event on the heading so Obsidian natively updates its internal state
                const heading = propertiesEl.querySelector('.metadata-properties-heading');
                if (heading && !propertiesEl.classList.contains('is-collapsed')) {
                    heading.click(); 
                }
            }, 100);
        });
    }

    renderError(container, message, addGap) {
        const errorDiv = container.createDiv('sync-embed-error');
        if (addGap) errorDiv.addClass('sync-embed-gap');
        errorDiv.setText(message);
    }
}

module.exports = EmbedManager;