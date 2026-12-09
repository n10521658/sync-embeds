const { MarkdownView } = require('obsidian');
const { findSyncLinks, normalizeLinkInner } = require('./sync-links');

/**
 * One shared view of each source note's text, its section boundaries and the sync
 * links it contains, so that N embeds pointing into the same note cost one read and
 * one parse instead of N.
 *
 * Text comes from an open editor of the note when there is one (it is newer than the
 * disk copy and needs no I/O), otherwise from `vault.cachedRead`. Everything derived
 * from a text is cached against that exact text and thrown away when it changes.
 */
class SourceModel {
    constructor(plugin) {
        this.plugin = plugin;
        // CodeMirror Text → its string, so a doc is only flattened once per version.
        this.docText = new WeakMap();
        // path → { mtime, text } for notes read from disk.
        this.diskCache = new Map();
        // path → { text, lines, bounds: Map(target → bounds) }
        this.parsed = new Map();
        // Small LRU of text → link index (see linkIndex).
        this.linkIndexes = new Map();
    }

    clear() {
        this.diskCache.clear();
        this.parsed.clear();
        this.linkIndexes.clear();
    }

    textOfDoc(doc) {
        let text = this.docText.get(doc);
        if (text === undefined) {
            text = doc.toString();
            this.docText.set(doc, text);
        }
        return text;
    }

    /** The CodeMirror doc of a real (non-embedded) editor showing `file`, if any. */
    liveDoc(file) {
        let doc = null;
        this.plugin.app.workspace.iterateAllLeaves((leaf) => {
            if (doc) return;
            const view = leaf.view;
            if (!(view instanceof MarkdownView) || view.file !== file) return;
            // Only a view in editing mode keeps its CodeMirror doc current.
            if (view.getMode?.() !== 'source') return;
            const cm = view.editor?.cm;
            if (cm?.state?.doc) doc = cm.state.doc;
        });
        return doc;
    }

    /** Current text of `file` (open editor first, then disk). */
    async getText(file) {
        const doc = this.liveDoc(file);
        if (doc) return this.textOfDoc(doc);

        const mtime = file.stat?.mtime ?? 0;
        const cached = this.diskCache.get(file.path);
        if (cached && cached.mtime === mtime) return cached.text;

        const text = await this.plugin.app.vault.cachedRead(file);
        this.diskCache.set(file.path, { mtime, text });
        return text;
    }

    entryFor(key, text) {
        let entry = this.parsed.get(key);
        if (!entry || entry.text !== text) {
            entry = { text, lines: null, bounds: new Map() };
            this.parsed.set(key, entry);
        }
        return entry;
    }

    linesOf(key, text) {
        const entry = this.entryFor(key, text);
        if (!entry.lines) entry.lines = text.split('\n');
        return entry.lines;
    }

    /**
     * Section/block bounds of `target` in `text` (see ViewportController.findTargetBounds),
     * memoised per (key, text, target). `key` is usually the file path.
     */
    bounds(key, text, target) {
        const entry = this.entryFor(key, text);
        let result = entry.bounds.get(target);
        if (!result) {
            result = this.plugin.embedManager.viewportController.findTargetBounds(text, target);
            entry.bounds.set(target, result);
        }
        return result;
    }

    /**
     * The markdown a preview of `target` shows: the editable region of a section or
     * block, or the whole note minus its frontmatter.
     */
    slice(key, text, target) {
        const lines = this.linesOf(key, text);
        // Offset in `text` of the first character of `markdown`.
        const offsetOfLine = (line) => {
            let offset = 0;
            for (let i = 0; i < line && i < lines.length; i++) offset += lines[i].length + 1;
            return offset;
        };
        if (!target) {
            let start = 0;
            if (lines[0] === '---') {
                const end = lines.indexOf('---', 1);
                if (end !== -1) start = end + 1;
            }
            const raw = lines.slice(start).join('\n');
            const lead = raw.length - raw.trimStart().length;
            return { found: true, markdown: raw.trim(), base: offsetOfLine(start) + lead };
        }
        const b = this.bounds(key, text, target);
        if (!b.found) return { found: false, markdown: '', base: 0 };
        const start = Math.max(0, b.startLine + 1);
        return {
            found: true,
            markdown: lines.slice(start, Math.max(0, b.endLine)).join('\n').replace(/\s+$/, ''),
            base: offsetOfLine(start)
        };
    }

    /**
     * Every inline sync link in `text` with its line number, computed once per text.
     * Used to work out each embed's ordinal without re-scanning the note per embed.
     */
    linkIndex(text, sourcePath) {
        const defaultSyncEmbed = this.plugin.settings.defaultSyncEmbed === true;
        // Keyed by the text itself: V8 caches a string's hash, so repeat lookups with
        // the same (cached) string are cheap.
        const cached = this.linkIndexes.get(text);
        if (cached && cached.sourcePath === sourcePath && cached.defaultSyncEmbed === defaultSyncEmbed) {
            this.linkIndexes.delete(text);
            this.linkIndexes.set(text, cached);
            return cached;
        }

        const links = findSyncLinks(text, {
            defaultSyncEmbed,
            app: this.plugin.app,
            sourcePath
        }).map(link => ({ from: link.from, inner: normalizeLinkInner(link.inner) }));

        // Offsets of each line start, to turn a line number into an offset.
        const lineStarts = [0];
        for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
            lineStarts.push(i + 1);
        }

        const index = { links, lineStarts, sourcePath, defaultSyncEmbed };
        this.linkIndexes.delete(text);
        this.linkIndexes.set(text, index);
        while (this.linkIndexes.size > 8) {
            this.linkIndexes.delete(this.linkIndexes.keys().next().value);
        }
        return index;
    }

    /** How many sync links to `normalizedInner` start before line `line` (0-based). */
    countBeforeLine(text, sourcePath, normalizedInner, line) {
        const { links, lineStarts } = this.linkIndex(text, sourcePath);
        const offset = line >= lineStarts.length ? text.length + 1 : lineStarts[Math.max(0, line)];
        let count = 0;
        for (const link of links) {
            if (link.from >= offset) break;
            if (link.inner === normalizedInner) count++;
        }
        return count;
    }
}

module.exports = SourceModel;
