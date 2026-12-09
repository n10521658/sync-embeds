const { Component, WorkspaceLeaf, MarkdownView, setIcon } = require('obsidian');
const ViewportController = require('./viewport-controller');
const DynamicPaths = require('./dynamic-paths');
const FoldState = require('./fold-state');
const { toEmbedLine, toCssLength } = require('./sync-links');

// How deep sync embeds may nest inside one another before we stop.
const MAX_EMBED_DEPTH = 4;

class EmbedManager {
    constructor(plugin) {
        this.plugin = plugin;
        this.embedRegistry = new WeakMap();
        this.activeEmbeds = new Set();
        this.viewportController = new ViewportController(plugin);
        this.dynamicPaths = new DynamicPaths(plugin);
        this.foldState = new FoldState(plugin);
    }

    cleanup() {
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
        syncContainer.style.setProperty('--sync-embed-height', this.plugin.settings.embedHeight);
        syncContainer.style.setProperty('--sync-max-height', this.plugin.settings.maxEmbedHeight);
        syncContainer.style.setProperty('--sync-gap', this.plugin.settings.gapBetweenEmbeds);
        return syncContainer;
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

        const rawLine = toEmbedLine(inner);
        const parsed = this.parseEmbedOptions(rawLine);
        const options = parsed.options;

        const edgeLabel = host.closest('.canvas-path-label');
        if (edgeLabel) {
            host.addClass('sync-edge-host');
            edgeLabel.addClass('sync-edge-label');
            const width = toCssLength(options.width) || '400px';
            const height = toCssLength(options.height);
            host.style.width = width;
            if (height) host.style.height = height;
            // Advanced Canvas' markdown labels cap their own box with these.
            edgeLabel.style.setProperty('--ac-markdown-label-max-width', width);
            edgeLabel.style.setProperty('--ac-markdown-label-max-height', height || 'none');
            // The box itself is sized here, so the embed inside must not apply them again.
            delete options.width;
            delete options.height;
            this.isolateFromCanvas(host);
        }

        const syncContainer = this.createSyncContainer(host);
        syncContainer.addClass('sync-inline');
        if (options.seamless === true) syncContainer.addClass('sync-seamless');
        else if (options.box === false) syncContainer.addClass('sync-no-box');

        await this.processEmbed(parsed, syncContainer, ctx, false, selfInfo, this.readEmbedChain(host), {
            rawLine,
            ordinal
        });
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

        const parsedEmbeds = embedLines.map(line => this.parseEmbedOptions(line));

        // {seamless:true} and {box:false} strip chrome from the block as a whole, so
        // they only take effect when every embed in the block asks for it — one embed
        // cannot remove a border it shares with its siblings.
        if (parsedEmbeds.every(({ options }) => options.seamless === true)) {
            syncContainer.addClass('sync-seamless');
        } else if (parsedEmbeds.every(({ options }) => options.box === false)) {
            syncContainer.addClass('sync-no-box');
        }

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
                ordinal: ordinals[i]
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

        const bounds = this.viewportController.findTargetBounds(selfInfo.text, section);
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
            const { line: cleanedLine, options } = parsedEmbed;
            const match = cleanedLine.match(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/);
            if (!match) return;

            let linkText = match[1];
            let displayAlias = match[2]?.trim();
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

            const renderAsCallout = options.callout !== undefined ? options.callout : this.plugin.settings.renderAsCallout;
            if (renderAsCallout) embedContainer.addClass('is-callout-style');

            const observer = new IntersectionObserver((entries) => {
                entries.forEach(entry => {
                    if (entry.isIntersecting) {
                        observer.disconnect();
                        requestAnimationFrame(() => {
                            this.loadEmbed(embedContainer, file, section, displayAlias, ctx, placeholder, options, [...chain, embedKey], foldKey);
                        });
                    }
                });
            }, {
                rootMargin: this.plugin.settings.lazyLoadThreshold,
                threshold: 0.01 
            });

            observer.observe(embedContainer);

        } catch (error) {
            console.error('Sync Embeds: Error processing embed:', error);
            this.renderError(container, `Error loading: ${error.message}`, addGap);
        }
    }

    async loadEmbed(embedContainer, file, section, alias, ctx, placeholder, customOptions = {}, chain = [], foldKey = null) {
        try {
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
                customOptions,
                sourcePath: ctx.sourcePath,
                foldKey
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
            const height = toCssLength(customOptions.height);
            const maxHeight = toCssLength(customOptions.maxHeight);
            if (height) embedContainer.style.setProperty('--sync-embed-height', height);
            if (maxHeight) embedContainer.style.setProperty('--sync-max-height', maxHeight);
            if (customOptions.collapse === true) embedContainer.addClass('is-collapsed');

            const renderAsCallout = customOptions.callout !== undefined ? customOptions.callout : this.plugin.settings.renderAsCallout;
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
            }

            // UNIFIED HEADER/TITLE LOGIC
            // A seamless embed is meant to read as if the text were typed into the host
            // note, so it defaults to no title — {title:true} still forces one back on.
            const defaultTitle = customOptions.seamless === true ? false : this.plugin.settings.showInlineTitle;
            const userWantsTitle = customOptions.title !== undefined ? customOptions.title : defaultTitle;
            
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
            ctx.addChild(component);

            // Only measurable now that the editor is on the page and has a font.
            if (embedContainer.hasClass('sync-marker-text')) {
                this.measureMarkerText(embedData, `${customOptions.marker} `);
            }

            // The section viewport CSS was measured while this editor was still detached,
            // so CodeMirror had only rendered the top of the document. Now that the view
            // is on the page and CM can lay out every line, re-measure — otherwise any
            // section below the initial render window stays hidden (renders blank).
            if (section && embedData.viewportActive) {
                this.viewportController.remeasureViewport(embedData);
            }

        } catch (error) {
            console.error('Sync Embeds: Error loading embed:', error);
            placeholder.setText(`Error: ${error.message}`);
            placeholder.addClass('sync-embed-error');
        }
    }

    setupHeaderUI(embedData, displayTitle, renderAsCallout, isSection) {
        const { view, file, section, containerEl } = embedData;

        requestAnimationFrame(() => {
            setTimeout(() => {
                // Completely kill the native title to prevent duplication
                const titleEl = view.containerEl.querySelector('.inline-title');
                if (titleEl) titleEl.style.display = 'none';

                const viewContent = view.containerEl.querySelector('.view-content');
                if (!viewContent) return;
                if (view.containerEl.querySelector('.sync-embed-header')) return; // Prevent dupes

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