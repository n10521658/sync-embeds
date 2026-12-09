const { Component, MarkdownRenderer, editorInfoField, editorLivePreviewField } = require('obsidian');
const { StateField, StateEffect, Prec } = require('@codemirror/state');
const { Decoration, EditorView, WidgetType } = require('@codemirror/view');
const { syntaxTree } = require('@codemirror/language');
const {
    findSyncLinks,
    findOptOutEmbeds,
    isSyncLinkInner,
    optionsOfInner,
    stripOptionsFromInner,
    normalizeLinkInner,
    isEmbeddableMarkdownTarget,
    occurrencesBefore
} = require('./sync-links');

const refreshSyncLinksEffect = StateEffect.define();

/**
 * Inline sync links (see sync-links.js) outside ```sync blocks:
 *
 * - Reading view (and anything else rendered through MarkdownRenderer — canvas text
 *   nodes, hover previews, Advanced Canvas' markdown edge labels): a post-processor
 *   swaps the link/embed element Obsidian produced for a sync embed.
 * - Live Preview: a CodeMirror field replaces the link text with a widget holding a
 *   sync embed. Putting the cursor on the link shows its source again so it can be
 *   edited, like any other embed.
 */
class InlineEmbeds {
    constructor(plugin) {
        this.plugin = plugin;
    }

    register() {
        const plugin = this.plugin;
        plugin.registerMarkdownPostProcessor((el, ctx) => this.postProcess(el, ctx));
        plugin.registerEditorExtension(Prec.highest(this.createLivePreviewField()));
    }

    refreshLivePreview() {
        this.plugin.app?.workspace?.iterateAllLeaves?.((leaf) => {
            const cm = leaf.view?.editor?.cm;
            if (cm?.dispatch) {
                cm.dispatch({ effects: refreshSyncLinksEffect.of(null) });
            }
        });
    }

    // ---------- reading view ----------

    /**
     * The link body (`Note#H|Alias{...}`) behind an element Obsidian rendered for a
     * wikilink, or null when it is not an inline sync link.
     *
     * Obsidian splits `[[Note|Alias{opts}]]` into target `Note` and alias
     * `Alias{opts}`, and `[[Note{opts}]]` keeps the options on the target, so both
     * halves are checked.
     */
    innerOf(el) {
        let target;
        let alias;
        if (el.matches('.internal-embed')) {
            target = el.getAttribute('src') || '';
            alias = el.getAttribute('alt') || '';
        } else {
            target = el.getAttribute('data-href') || el.getAttribute('href') || '';
            alias = el.textContent || '';
        }
        if (isSyncLinkInner(target)) return normalizeLinkInner(target);
        if (alias && alias !== target && isSyncLinkInner(alias)) {
            return normalizeLinkInner(`${target.replace(/\\$/, '')}|${alias}`);
        }
        return null;
    }

    buildDefaultEmbedInner(el) {
        const target = (el.getAttribute('src') || '').replace(/\\$/, '');
        const alias = el.getAttribute('alt') || '';
        if (!target) return null;
        if (!alias) return normalizeLinkInner(target);
        const hasOptionsOnAlias = /\{[^{}\[\]\n]*\}$/.test(alias.trim());
        if (hasOptionsOnAlias || (alias !== target && alias !== target.replace('#', ' > '))) {
            return normalizeLinkInner(`${target}|${alias}`);
        }
        return normalizeLinkInner(target);
    }

    postProcess(el, ctx) {
        const candidates = el.querySelectorAll('.internal-embed, a.internal-link');
        if (candidates.length === 0) return;

        const defaultSyncEmbed = this.plugin.settings.defaultSyncEmbed === true;
        let sectionInfo = null;
        let sectionInfoRead = false;
        const seenHere = new Map();

        for (const candidate of candidates) {
            // Embeds already turned into sync embeds, or anything inside one (those
            // belong to the embedded editor, not to this render pass).
            if (candidate.closest('.sync-container, .sync-inline-host, .sync-embed-optout')) continue;

            const isEmbedEl = candidate.matches('.internal-embed');
            if (isEmbedEl) {
                const target = candidate.getAttribute('src') || '';
                const alias = candidate.getAttribute('alt') || '';
                const targetOptOut = optionsOfInner(target)['sync-embed'] === false;
                const aliasOptOut = alias && alias !== target && optionsOfInner(alias)['sync-embed'] === false;

                if (targetOptOut || aliasOptOut) {
                    if (targetOptOut) {
                        const cleanInner = stripOptionsFromInner(target);
                        const wrapper = createDiv('sync-embed-optout');
                        const comp = new Component();
                        comp.load();
                        ctx.addChild(comp);
                        candidate.replaceWith(wrapper);
                        MarkdownRenderer.render(
                            this.plugin.app,
                            `![[${cleanInner}]]`,
                            wrapper,
                            ctx.sourcePath,
                            comp
                        ).catch(error => console.error('Sync Embeds: opt-out embed failed', error));
                    }
                    continue;
                }
            }

            let inner = this.innerOf(candidate);
            if (
                !inner &&
                defaultSyncEmbed &&
                isEmbedEl &&
                !candidate.matches('.media-embed, .image-embed, .audio-embed, .video-embed, .pdf-embed, .canvas-embed')
            ) {
                const candidateInner = this.buildDefaultEmbedInner(candidate);
                if (candidateInner && isEmbeddableMarkdownTarget(candidateInner, this.plugin.app, ctx.sourcePath)) {
                    inner = candidateInner;
                }
            }

            if (!inner) continue;

            if (!sectionInfoRead) {
                sectionInfoRead = true;
                sectionInfo = ctx.getSectionInfo ? ctx.getSectionInfo(el) : null;
            }

            const effectiveSectionInfo = sectionInfo || (ctx.getSectionInfo ? ctx.getSectionInfo(candidate) : null);

            const host = createDiv('sync-inline-host');
            candidate.replaceWith(host);

            // Which repeat of this exact link in the note this one is, for fold state.
            const normalizedInner = normalizeLinkInner(inner);
            const repeat = seenHere.get(normalizedInner) || 0;
            seenHere.set(normalizedInner, repeat + 1);
            let ordinal = repeat;
            if (effectiveSectionInfo) {
                ordinal += this.plugin.sourceModel.countBeforeLine(
                    effectiveSectionInfo.text,
                    ctx.sourcePath,
                    normalizedInner,
                    effectiveSectionInfo.lineStart
                );
            }

            this.plugin.embedManager.renderInlineEmbed(inner, host, ctx, {
                selfInfo: effectiveSectionInfo,
                ordinal
            }).catch(error => console.error('Sync Embeds: inline embed failed', error));
        }
    }

    // ---------- live preview ----------

    createLivePreviewField() {
        const manager = this;

        const isLivePreview = (state) => state.field(editorLivePreviewField, false) === true;

        // findSyncLinks over the whole note, cached per text: the field rebuilds on
        // every selection change, which must not re-scan an unchanged document.
        let lastText = null;
        let lastKey = null;
        let lastLinks = null;
        let lastOptOuts = null;

        const build = (state) => {
            if (!isLivePreview(state)) return Decoration.none;
            const text = manager.plugin.sourceModel.textOfDoc(state.doc);
            if (!text.includes('[[')) return Decoration.none;

            const defaultSyncEmbed = manager.plugin.settings.defaultSyncEmbed === true;
            const sourcePath = state.field(editorInfoField, false)?.file?.path
                || manager.plugin.app?.workspace?.getActiveFile?.()?.path
                || '';
            const key = `${defaultSyncEmbed}|${sourcePath}`;
            if (text !== lastText || key !== lastKey) {
                lastText = text;
                lastKey = key;
                lastLinks = findSyncLinks(text, {
                    defaultSyncEmbed,
                    app: manager.plugin.app,
                    sourcePath
                });
                lastOptOuts = (defaultSyncEmbed || text.includes('sync-embed'))
                    ? findOptOutEmbeds(text)
                    : [];
            }
            const links = lastLinks;
            const optOuts = lastOptOuts;
            if (links.length === 0 && optOuts.length === 0) return Decoration.none;

            const tree = syntaxTree(state);
            const ranges = [];

            const placeDecoration = (from, to, widget) => {
                // Links inside code (```sync blocks included — they render
                // themselves) or inline code are plain text.
                const nodeName = tree.resolveInner(from, 1).name || '';
                if (/code|math|comment/i.test(nodeName)) return;
                // The cursor touching the link shows its source, so it can be edited.
                if (state.selection.ranges.some(r => r.from <= to && r.to >= from)) return;

                // A link alone on its line becomes a block widget over the whole line.
                // Obsidian draws its own (block) embed widget for a lone `![[...]]`
                // line, and only a block replacement takes that line over.
                const line = state.doc.lineAt(from);
                const alone = line.to >= to
                    && line.text.slice(0, from - line.from).trim() === ''
                    && line.text.slice(to - line.from).trim() === '';
                if (alone) {
                    ranges.push(Decoration.replace({ widget, block: true }).range(line.from, line.to));
                } else {
                    ranges.push(Decoration.replace({ widget }).range(from, to));
                }
            };

            for (const link of links) {
                placeDecoration(
                    link.from,
                    link.to,
                    new SyncLinkWidget(manager.plugin, link.inner, sourcePath, link.raw)
                );
            }
            for (const link of optOuts) {
                placeDecoration(
                    link.from,
                    link.to,
                    new SyncOptOutWidget(manager.plugin, link.cleanInner, sourcePath)
                );
            }
            return Decoration.set(ranges, true);
        };

        return StateField.define({
            create: build,
            update(value, tr) {
                const modeChanged = isLivePreview(tr.startState) !== isLivePreview(tr.state);
                const refreshed = tr.effects.some(e => e.is(refreshSyncLinksEffect));
                if (tr.docChanged || tr.selection || modeChanged || refreshed) return build(tr.state);
                return value;
            },
            provide: field => EditorView.decorations.from(field)
        });
    }
}

class SyncLinkWidget extends WidgetType {
    constructor(plugin, inner, sourcePath, raw) {
        super();
        this.plugin = plugin;
        this.inner = inner;
        this.sourcePath = sourcePath;
        this.raw = raw;
    }

    eq(other) {
        // Same link in the same note → keep the live embed instead of reloading it.
        return other.inner === this.inner && other.sourcePath === this.sourcePath;
    }

    toDOM(view) {
        const host = createDiv('sync-inline-host');
        const component = new Component();
        component.load();
        host.syncInlineComponent = component;

        const ctx = {
            sourcePath: this.sourcePath,
            addChild: (child) => component.addChild(child),
            getSectionInfo: () => null
        };

        // Where the link sits is only known once CodeMirror has placed the widget.
        requestAnimationFrame(() => {
            let selfInfo = null;
            let ordinal = 0;
            const inTableWidget = Boolean(host.closest('.cm-table-widget') || view.dom?.closest?.('.cm-table-widget'));
            if (!inTableWidget) {
                try {
                    const pos = view.posAtDOM(host);
                    const text = this.plugin.sourceModel.textOfDoc(view.state.doc);
                    const line = view.state.doc.lineAt(pos);
                    selfInfo = { text, lineStart: line.number - 1, lineEnd: line.number - 1 };
                    ordinal = occurrencesBefore(text, this.raw, pos);
                } catch {
                    // Not placed (yet) — same-note embeds will be refused, nothing else changes.
                }
            }
            this.plugin.embedManager.renderInlineEmbed(this.inner, host, ctx, { selfInfo, ordinal })
                .catch(error => console.error('Sync Embeds: inline embed failed', error));
        });

        return host;
    }

    destroy(dom) {
        dom.syncInlineComponent?.unload();
        dom.syncInlineComponent = null;
    }

    ignoreEvent() {
        // Events inside the embed belong to the embedded editor, not the host one.
        return true;
    }
}

class SyncOptOutWidget extends WidgetType {
    constructor(plugin, cleanInner, sourcePath) {
        super();
        this.plugin = plugin;
        this.cleanInner = cleanInner;
        this.sourcePath = sourcePath;
    }

    eq(other) {
        return other instanceof SyncOptOutWidget
            && other.cleanInner === this.cleanInner
            && other.sourcePath === this.sourcePath;
    }

    toDOM() {
        const wrapper = createDiv('sync-embed-optout');
        const component = new Component();
        component.load();
        wrapper.syncOptOutComponent = component;
        MarkdownRenderer.render(
            this.plugin.app,
            `![[${this.cleanInner}]]`,
            wrapper,
            this.sourcePath,
            component
        ).catch(error => console.error('Sync Embeds: opt-out embed failed', error));
        return wrapper;
    }

    destroy(dom) {
        dom.syncOptOutComponent?.unload();
        dom.syncOptOutComponent = null;
    }
}

module.exports = InlineEmbeds;
