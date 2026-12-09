const { Component, editorInfoField, editorLivePreviewField } = require('obsidian');
const { StateField, Prec } = require('@codemirror/state');
const { Decoration, EditorView, WidgetType } = require('@codemirror/view');
const { syntaxTree } = require('@codemirror/language');
const { findSyncLinks, isSyncLinkInner, occurrencesBefore } = require('./sync-links');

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
        if (isSyncLinkInner(target)) return target;
        if (alias && alias !== target && isSyncLinkInner(alias)) return `${target}|${alias}`;
        return null;
    }

    postProcess(el, ctx) {
        const candidates = el.querySelectorAll('.internal-embed, a.internal-link');
        if (candidates.length === 0) return;

        let sectionInfo = null;
        let sectionInfoRead = false;
        const seenHere = new Map();

        for (const candidate of candidates) {
            // Embeds already turned into sync embeds, or anything inside one (those
            // belong to the embedded editor, not to this render pass).
            if (candidate.closest('.sync-container, .sync-inline-host')) continue;
            const inner = this.innerOf(candidate);
            if (!inner) continue;

            if (!sectionInfoRead) {
                sectionInfoRead = true;
                sectionInfo = ctx.getSectionInfo ? ctx.getSectionInfo(el) : null;
            }

            const host = createDiv('sync-inline-host');
            candidate.replaceWith(host);

            // Which repeat of this exact link in the note this one is, for fold state.
            const repeat = seenHere.get(inner) || 0;
            seenHere.set(inner, repeat + 1);
            let ordinal = repeat;
            if (sectionInfo) {
                const lines = sectionInfo.text.split('\n');
                const before = lines.slice(0, sectionInfo.lineStart).join('\n');
                ordinal += findSyncLinks(before).filter(link => link.inner === inner).length;
            }

            this.plugin.embedManager.renderInlineEmbed(inner, host, ctx, {
                selfInfo: sectionInfo,
                ordinal
            }).catch(error => console.error('Sync Embeds: inline embed failed', error));
        }
    }

    // ---------- live preview ----------

    createLivePreviewField() {
        const manager = this;

        const isLivePreview = (state) => state.field(editorLivePreviewField, false) === true;

        const build = (state) => {
            if (!isLivePreview(state)) return Decoration.none;
            const text = state.doc.toString();
            const links = findSyncLinks(text);
            if (links.length === 0) return Decoration.none;

            const sourcePath = state.field(editorInfoField, false)?.file?.path ?? '';
            const tree = syntaxTree(state);
            const ranges = [];

            for (const link of links) {
                // Links inside code (```sync blocks included — they render
                // themselves) or inline code are plain text.
                const nodeName = tree.resolveInner(link.from, 1).name || '';
                if (/code|math|comment/i.test(nodeName)) continue;
                // The cursor touching the link shows its source, so it can be edited.
                if (state.selection.ranges.some(r => r.from <= link.to && r.to >= link.from)) continue;

                const widget = new SyncLinkWidget(manager.plugin, link.inner, sourcePath, link.raw);
                // A link alone on its line becomes a block widget over the whole line.
                // Obsidian draws its own (block) embed widget for a lone `![[...]]`
                // line, and only a block replacement takes that line over.
                const line = state.doc.lineAt(link.from);
                const alone = line.to >= link.to
                    && line.text.slice(0, link.from - line.from).trim() === ''
                    && line.text.slice(link.to - line.from).trim() === '';
                if (alone) {
                    ranges.push(Decoration.replace({ widget, block: true }).range(line.from, line.to));
                } else {
                    ranges.push(Decoration.replace({ widget }).range(link.from, link.to));
                }
            }
            return Decoration.set(ranges, true);
        };

        return StateField.define({
            create: build,
            update(value, tr) {
                const modeChanged = isLivePreview(tr.startState) !== isLivePreview(tr.state);
                if (tr.docChanged || tr.selection || modeChanged) return build(tr.state);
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
            try {
                const pos = view.posAtDOM(host);
                const text = view.state.doc.toString();
                const line = view.state.doc.lineAt(pos);
                selfInfo = { text, lineStart: line.number - 1, lineEnd: line.number - 1 };
                ordinal = occurrencesBefore(text, this.raw, pos);
            } catch {
                // Not placed (yet) — same-note embeds will be refused, nothing else changes.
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

module.exports = InlineEmbeds;
