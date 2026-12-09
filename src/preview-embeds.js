const { Component, MarkdownRenderer, Keymap, setIcon } = require('obsidian');
const { toCssLength } = require('./sync-links');

// How long an editor may sit unfocused before it is turned back into a preview.
const DEMOTE_DELAY_MS = 1500;
// Debounce for refreshing previews after their source note changes.
const REFRESH_DELAY_MS = 150;
// Previews whose element has been out of the document this long stop being tracked.
const DETACHED_GRACE_MS = 60000;

/**
 * Preview-first sync embeds.
 *
 * A full editor per embed (a WorkspaceLeaf + MarkdownView over the whole source note)
 * is by far the most expensive thing this plugin does: a note with 100+ embeds in a
 * table would build 100+ editors, each parsing and rendering the entire source note.
 *
 * Instead, an embed first renders a static markdown preview of just its section. The
 * real editor is created only when the user clicks into (or tabs to) the preview, and
 * is turned back into a preview shortly after focus leaves it. So a page costs N cheap
 * renders plus about one editor.
 *
 * Previews stay live: one debounced listener per source note re-renders the previews
 * whose slice of the note actually changed.
 */
class PreviewEmbeds {
    constructor(manager) {
        this.manager = manager;
        this.plugin = manager.plugin;
        // file path → Set<state>
        this.byPath = new Map();
        this.refreshTimers = new Map();
    }

    register() {
        const { app } = this.plugin;
        this.plugin.registerEvent(app.workspace.on('editor-change', (_editor, info) => {
            const path = info?.file?.path;
            if (path) this.scheduleRefresh(path);
        }));
        this.plugin.registerEvent(app.vault.on('modify', (file) => this.scheduleRefresh(file.path)));
        this.plugin.registerEvent(app.vault.on('rename', (file, oldPath) => {
            const states = this.byPath.get(oldPath);
            if (!states) return;
            this.byPath.delete(oldPath);
            this.byPath.set(file.path, states);
        }));
    }

    cleanup() {
        this.refreshTimers.forEach(timer => window.clearTimeout(timer));
        this.refreshTimers.clear();
        this.byPath.clear();
    }

    track(state) {
        const path = state.file.path;
        let set = this.byPath.get(path);
        if (!set) this.byPath.set(path, set = new Set());
        set.add(state);
    }

    untrack(state) {
        const set = this.byPath.get(state.file.path);
        if (!set) return;
        set.delete(state);
        if (set.size === 0) this.byPath.delete(state.file.path);
    }

    scheduleRefresh(path) {
        if (!this.byPath.has(path)) return;
        const existing = this.refreshTimers.get(path);
        if (existing) window.clearTimeout(existing);
        this.refreshTimers.set(path, window.setTimeout(() => {
            this.refreshTimers.delete(path);
            this.refresh(path);
        }, REFRESH_DELAY_MS));
    }

    refresh(path) {
        const set = this.byPath.get(path);
        if (!set) return;
        const now = Date.now();
        for (const state of [...set]) {
            if (!state.embedContainer.isConnected) {
                state.detachedSince = state.detachedSince || now;
                if (now - state.detachedSince > DETACHED_GRACE_MS) this.untrack(state);
                continue;
            }
            state.detachedSince = 0;
            if (state.mode === 'preview') {
                this.renderPreview(state).catch(error => console.error('Sync Embeds: preview refresh failed', error));
            }
        }
    }

    /**
     * Show `file#section` as a preview inside `embedContainer`, replacing `placeholder`.
     */
    async mount({ embedContainer, file, section, alias, ctx, placeholder, options, chain, foldKey, meta, lifecycle }) {
        const state = {
            embedContainer,
            file,
            section,
            alias,
            ctx,
            options,
            chain,
            foldKey,
            meta,
            lifecycle,
            mode: 'preview',
            token: 0,
            previewEl: null,
            renderComponent: null,
            lastMarkdown: null,
            editorComponent: null,
            editorData: null,
            demoteTimer: null,
            detachedSince: 0
        };

        lifecycle.register(() => {
            this.untrack(state);
            if (state.demoteTimer) window.clearTimeout(state.demoteTimer);
            state.renderComponent?.unload();
            state.mode = 'dead';
        });

        embedContainer.addClass('sync-embed-preview-mode');
        this.applySizing(state);
        this.setupHeader(state);
        this.bindContainerFocus(state);

        const previewEl = this.createPreviewEl(state);
        state.previewEl = previewEl;

        const found = await this.renderPreview(state, true);
        if (state.mode === 'dead') return;
        if (found === false) {
            placeholder.remove();
            embedContainer.removeClass('sync-embed-loading');
            const label = section && section.startsWith('^') ? 'Block' : 'Section';
            this.manager.renderError(embedContainer, `${label} not found: ${section}`, false);
            // Keep watching: the section may appear once the note is edited.
        } else {
            placeholder.replaceWith(previewEl);
            embedContainer.removeClass('sync-embed-loading');
        }
        this.track(state);
    }

    createPreviewEl(state) {
        const previewEl = createDiv('sync-embed-preview markdown-rendered');
        previewEl.tabIndex = 0;
        // Previews run post-processors, so nested sync links must see the chain to
        // stop recursion just like they would inside an embedded editor.
        previewEl.dataset.syncEmbedChain = JSON.stringify(state.chain);

        previewEl.addEventListener('click', (event) => {
            const link = event.target.closest?.('a');
            if (!link) return;
            if (link.matches('.internal-link')) {
                event.preventDefault();
                event.stopPropagation();
                const href = link.getAttribute('data-href') || link.getAttribute('href');
                if (href) {
                    this.plugin.app.workspace.openLinkText(href, state.file.path, Keymap.isModEvent(event));
                }
            }
            // External links and tags keep their default behaviour.
        });

        previewEl.addEventListener('mouseover', (event) => {
            const link = event.target.closest?.('a.internal-link');
            if (!link) return;
            this.plugin.app.workspace.trigger('hover-link', {
                event,
                source: 'preview',
                hoverParent: state.lifecycle,
                targetEl: link,
                linktext: link.getAttribute('data-href') || link.getAttribute('href'),
                sourcePath: state.file.path
            });
        });

        previewEl.addEventListener('mousedown', (event) => {
            if (event.button !== 0) return;
            const target = event.target;
            // Links navigate; embeds nested in the preview handle themselves.
            if (target.closest?.('a')) return;
            const nested = target.closest?.('.sync-container');
            if (nested && previewEl.contains(nested)) return;
            event.preventDefault();
            this.promote(state, { x: event.clientX, y: event.clientY });
        });

        previewEl.addEventListener('focus', () => {
            if (state.mode === 'preview') this.promote(state, null);
        });

        return previewEl;
    }

    /**
     * Re-render the preview if its slice of the source changed. Returns false when the
     * target section/block does not exist.
     */
    async renderPreview(state, initial = false) {
        const token = ++state.token;
        const text = await this.plugin.sourceModel.getText(state.file);
        if (token !== state.token || state.mode === 'dead') return null;
        if (!initial && state.mode !== 'preview') return null;

        const slice = this.plugin.sourceModel.slice(state.file.path, text, state.section);
        if (!slice.found) return false;
        if (slice.markdown === state.lastMarkdown && state.previewEl.hasChildNodes()) return true;

        await this.renderInto(state, slice.markdown);
        return true;
    }

    async renderInto(state, markdown) {
        const fresh = createDiv();
        const component = new Component();
        component.load();
        state.lifecycle.addChild(component);

        try {
            await MarkdownRenderer.render(this.plugin.app, markdown || '', fresh, state.file.path, component);
        } catch (error) {
            console.error('Sync Embeds: preview render failed', error);
        }
        if (state.mode === 'dead') {
            component.unload();
            return;
        }

        const previous = state.renderComponent;
        state.renderComponent = component;
        state.lastMarkdown = markdown;
        state.previewEl.replaceChildren(...Array.from(fresh.childNodes));
        state.previewEl.toggleClass('is-empty', !markdown);
        if (previous) state.lifecycle.removeChild(previous);
    }

    /**
     * {height}/{maxHeight} as the editor path applies them. An auto-sized preview never
     * scrolls itself, which also stops sub-pixel rounding from showing a scrollbar.
     */
    applySizing(state) {
        const { embedContainer, options, meta } = state;
        const rawOptions = meta?.rawOptions || {};
        const settings = this.plugin.settings;
        let height = 'auto';
        let maxHeight = toCssLength(settings.maxEmbedHeight) || 'none';
        if (!meta?.isEdgeLabel) {
            height = toCssLength(rawOptions.height !== undefined ? options.height : settings.embedHeight) || 'auto';
            if (rawOptions.height !== undefined) embedContainer.style.setProperty('--sync-embed-height', height);
        }
        if (rawOptions.maxHeight !== undefined) {
            maxHeight = toCssLength(options.maxHeight) || 'none';
            embedContainer.style.setProperty('--sync-max-height', maxHeight);
        }
        embedContainer.toggleClass('sync-auto-size', height === 'auto' && maxHeight === 'none');
    }

    setupHeader(state) {
        const { embedContainer, options, file, section, alias } = state;
        const renderAsCallout = options.callout === true;
        if (!renderAsCallout && options.title !== true) return;

        const title = alias || (section ? `${file.basename} > ${section}` : file.basename);
        const header = createDiv('sync-embed-header sync-embed-preview-header');
        if (renderAsCallout) {
            header.addClass('is-sticky');
            const foldBtn = header.createDiv('sync-embed-fold');
            setIcon(foldBtn, 'chevron-down');
            const linkPath = section ? `${file.path}#${section}` : file.path;
            const a = header.createEl('a', {
                cls: 'internal-link',
                text: title,
                attr: { href: linkPath, 'data-href': linkPath }
            });
            a.addEventListener('click', (event) => {
                event.preventDefault();
                this.plugin.app.workspace.openLinkText(linkPath, state.ctx.sourcePath || '', Keymap.isModEvent(event));
            });
            header.addEventListener('click', (event) => {
                if (event.target.closest('a')) return;
                event.preventDefault();
                event.stopPropagation();
                embedContainer.classList.toggle('is-collapsed');
            });
            if (options.collapse === true) embedContainer.addClass('is-collapsed');
        } else {
            header.textContent = title;
        }
        embedContainer.prepend(header);
        state.previewHeader = header;
    }

    bindContainerFocus(state) {
        const { embedContainer } = state;
        const onFocusIn = () => this.cancelDemote(state);
        const onFocusOut = (event) => {
            if (state.mode !== 'editor') return;
            if (event.relatedTarget && embedContainer.contains(event.relatedTarget)) return;
            this.scheduleDemote(state);
        };
        embedContainer.addEventListener('focusin', onFocusIn);
        embedContainer.addEventListener('focusout', onFocusOut);
        state.lifecycle.register(() => {
            embedContainer.removeEventListener('focusin', onFocusIn);
            embedContainer.removeEventListener('focusout', onFocusOut);
        });
    }

    /** Swap the preview for a real editor, placing the caret near `coords`. */
    async promote(state, coords) {
        if (state.mode !== 'preview') return;
        state.mode = 'loading';
        const token = ++state.token;
        state.previewEl.addClass('is-promoting');

        // Other promoted embeds lose their editor as soon as this one is wanted.
        for (const set of this.byPath.values()) {
            for (const other of set) {
                if (other !== state && other.mode === 'editor' && !other.embedContainer.contains(document.activeElement)) {
                    this.demote(other);
                }
            }
        }

        const editorComponent = new Component();
        state.lifecycle.addChild(editorComponent);
        state.editorComponent = editorComponent;

        const editorCtx = {
            sourcePath: state.ctx.sourcePath,
            addChild: (child) => editorComponent.addChild(child),
            getSectionInfo: () => null
        };

        // The header (if any) is drawn by the editor's own header logic once promoted.
        state.previewHeader?.remove();

        let embedData = null;
        try {
            embedData = await this.manager.loadEmbed(
                state.embedContainer,
                state.file,
                state.section,
                state.alias,
                editorCtx,
                state.previewEl,
                state.options,
                state.chain,
                state.foldKey,
                { ...state.meta, caret: coords || { focusOnly: true } }
            );
        } catch (error) {
            console.error('Sync Embeds: promoting preview failed', error);
        }

        if (token !== state.token || state.mode === 'dead' || !embedData) {
            if (state.mode !== 'dead') state.lifecycle.removeChild(editorComponent);
            state.editorComponent = null;
            if (state.mode !== 'dead') {
                state.mode = 'preview';
                state.previewEl.removeClass('is-promoting');
                if (!state.previewEl.parentElement) state.embedContainer.appendChild(state.previewEl);
                if (state.previewHeader && !state.previewHeader.isConnected) state.embedContainer.prepend(state.previewHeader);
            }
            return;
        }

        state.previewEl.removeClass('is-promoting');
        state.editorData = embedData;
        state.mode = 'editor';

        // If focus never arrived (e.g. the click was cancelled), don't keep the editor.
        window.setTimeout(() => {
            if (state.mode === 'editor' && !state.embedContainer.contains(document.activeElement)) {
                this.scheduleDemote(state);
            }
        }, 1000);
    }

    cancelDemote(state) {
        if (state.demoteTimer) {
            window.clearTimeout(state.demoteTimer);
            state.demoteTimer = null;
        }
    }

    scheduleDemote(state, delay = DEMOTE_DELAY_MS) {
        this.cancelDemote(state);
        state.demoteTimer = window.setTimeout(() => {
            state.demoteTimer = null;
            this.tryDemote(state);
        }, delay);
    }

    tryDemote(state) {
        if (state.mode !== 'editor') return;
        if (state.embedContainer.isConnected) {
            if (state.embedContainer.contains(document.activeElement)) return;
            // Something opened from the embed (menu, modal, suggester) or an IME
            // composition is in progress — try again later.
            const busy = document.querySelector('.menu, .modal-container, .suggestion-container')
                || state.editorData?.editor?.cm?.composing;
            if (busy) {
                this.scheduleDemote(state);
                return;
            }
        }
        this.demote(state);
    }

    async demote(state) {
        if (state.mode !== 'editor') return;
        state.mode = 'demoting';
        this.cancelDemote(state);
        const { editorData, editorComponent } = state;
        const view = editorData?.view;

        try {
            await view?.save?.();
        } catch (error) {
            console.error('Sync Embeds: saving embed before closing its editor failed', error);
        }
        if (state.mode === 'dead') return;

        // Render the preview from the editor's own text so it matches what was just typed.
        const doc = editorData?.editor?.cm?.state?.doc;
        if (doc) {
            const text = this.plugin.sourceModel.textOfDoc(doc);
            const slice = this.plugin.sourceModel.slice(state.file.path, text, state.section);
            if (slice.found && slice.markdown !== state.lastMarkdown) {
                await this.renderInto(state, slice.markdown);
                if (state.mode === 'dead') return;
            }
        }

        // The user may have clicked back in while we were saving.
        if (state.embedContainer.contains(document.activeElement) && state.embedContainer.isConnected) {
            state.mode = 'editor';
            return;
        }

        const viewEl = view?.containerEl;
        if (viewEl && viewEl.parentElement) {
            viewEl.replaceWith(state.previewEl);
        } else if (!state.previewEl.isConnected) {
            state.embedContainer.appendChild(state.previewEl);
        }
        if (state.previewHeader) state.embedContainer.prepend(state.previewHeader);

        if (editorComponent) state.lifecycle.removeChild(editorComponent);
        state.editorComponent = null;
        state.editorData = null;
        state.mode = 'preview';
        state.lastMarkdown = state.lastMarkdown ?? null;
        // Catch up with anything that changed while the editor was up.
        this.renderPreview(state).catch(() => {});
    }
}

module.exports = PreviewEmbeds;
