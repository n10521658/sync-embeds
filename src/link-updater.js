const { TFolder, TFile, Notice } = require('obsidian');
const { LINK_PATTERN, isSyncLinkInner, optionsOfInner } = require('./sync-links');

// Renames arrive one event per affected file, and a folder rename can produce a
// burst of them. Coalesce a burst into a single vault pass.
const FLUSH_DELAY = 100;

/**
 * Obsidian rewrites `[[links]]` on rename by walking the metadata cache, and the
 * cache does not index links inside fenced code blocks. Sync embeds live inside
 * ```sync fences, so nothing updates them — this does.
 *
 * The rewrite is purely textual: by the time the rename event fires, the old path
 * no longer resolves, so links are matched against the old path itself rather
 * than re-resolved through the cache.
 */
class LinkUpdater {
    constructor(plugin) {
        this.plugin = plugin;
        this.pending = [];
        this.flushTimer = null;
        this.flushing = null;
    }

    register() {
        // Registering inside onLayoutReady keeps startup quiet, matching the
        // guidance for vault events generally.
        this.plugin.app.workspace.onLayoutReady(() => {
            this.plugin.registerEvent(
                this.plugin.app.vault.on('rename', (file, oldPath) => this.queue(file, oldPath))
            );
        });
        this.plugin.register(() => {
            if (this.flushTimer) window.clearTimeout(this.flushTimer);
            this.flushTimer = null;
            this.pending = [];
        });
    }

    queue(file, oldPath) {
        if (this.plugin.settings.updateLinksOnRename === false) return;
        if (!file || !oldPath || file.path === oldPath) return;

        const isFolder = file instanceof TFolder;
        // Only markdown files can be the target of a sync embed.
        if (!isFolder && file.extension !== 'md') return;

        this.pending.push({ oldPath, newPath: file.path, isFolder });

        if (this.flushTimer) window.clearTimeout(this.flushTimer);
        this.flushTimer = window.setTimeout(() => {
            this.flushTimer = null;
            this.flush();
        }, FLUSH_DELAY);
    }

    async flush() {
        // Serialize passes so two bursts can't interleave writes to one file.
        this.flushing = Promise.resolve(this.flushing).then(() => this.runFlush());
        return this.flushing;
    }

    async runFlush() {
        const renames = this.pending;
        this.pending = [];
        if (renames.length === 0) return;

        let filesTouched = 0;
        let linksUpdated = 0;

        for (const file of this.plugin.app.vault.getMarkdownFiles()) {
            let content;
            try {
                content = await this.plugin.app.vault.cachedRead(file);
            } catch (error) {
                this.plugin.log('Could not read for link update:', file.path, error);
                continue;
            }

            // Cheap bail-out: no fenced sync block and no managed inline sync link.
            if (!this.mayContainManagedInlineLink(content)
                && !/(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*sync[ \t]*(\n|$)/i.test(content)) continue;

            const preview = this.rewriteContent(content, renames, file.path);
            if (preview.count === 0) continue;

            try {
                let written = 0;
                await this.plugin.app.vault.process(file, (data) => {
                    // Re-run against the data process hands us: the note may have
                    // changed between the cachedRead above and this write.
                    const result = this.rewriteContent(data, renames, file.path);
                    written = result.count;
                    return result.content;
                });
                if (written > 0) {
                    filesTouched++;
                    linksUpdated += written;
                }
            } catch (error) {
                console.error('Sync Embeds: Failed to update sync links in', file.path, error);
            }
        }

        const canvas = await this.updateCanvases(renames);
        filesTouched += canvas.files;
        linksUpdated += canvas.links;

        if (linksUpdated > 0) {
            this.plugin.log(`Updated ${linksUpdated} sync embed link(s) across ${filesTouched} note(s)`);
            new Notice(
                `Sync Embeds: updated ${linksUpdated} link${linksUpdated === 1 ? '' : 's'} ` +
                `in ${filesTouched} note${filesTouched === 1 ? '' : 's'}`
            );
        }
    }

    /**
     * Rewrite every embed inside every ```sync block of a note.
     * Returns the new content and how many links changed.
     */
    rewriteContent(content, renames, sourcePath) {
        const lines = content.split('\n');
        let count = 0;
        let fence = null;

        for (let i = 0; i < lines.length; i++) {
            const fenceMatch = lines[i].match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);

            if (fence) {
                const isClose = fenceMatch
                    && fenceMatch[1][0] === fence.char
                    && fenceMatch[1].length >= fence.length
                    && fenceMatch[2].trim() === '';
                if (isClose) {
                    fence = null;
                } else if (fence.isSync) {
                    const rewritten = this.rewriteLine(lines[i], renames, sourcePath);
                    if (rewritten.line !== lines[i]) {
                        lines[i] = rewritten.line;
                        count += rewritten.count;
                    }
                }
                continue;
            }

            if (fenceMatch) {
                fence = {
                    char: fenceMatch[1][0],
                    length: fenceMatch[1].length,
                    isSync: fenceMatch[2].trim().toLowerCase() === 'sync'
                };
                continue;
            }

            // Outside any fence: inline [[link{sync-embed:true}]] links. Obsidian
            // can't update these itself — the options make the link unresolvable.
            const inline = this.rewriteInlineLine(lines[i], renames, sourcePath);
            if (inline.line !== lines[i]) {
                lines[i] = inline.line;
                count += inline.count;
            }
        }

        return { content: count > 0 ? lines.join('\n') : content, count };
    }

    rewriteLine(line, renames, sourcePath) {
        let count = 0;
        const rewritten = line.replace(/!\[\[([^\[\]]+)\]\]/g, (full, inner) => {
            const updated = this.rewriteInner(inner, renames, sourcePath);
            if (updated === null) return full;
            count++;
            return `![[${updated}]]`;
        });

        return { line: rewritten, count };
    }

    mayContainManagedInlineLink(text) {
        if (typeof text !== 'string') return false;
        if (text.includes('sync-embed')) return true;
        return this.plugin.settings.defaultSyncEmbed === true && text.includes('}]]');
    }

    shouldRewriteInlineLink(bang, inner) {
        if (isSyncLinkInner(inner)) return true;
        return (
            this.plugin.settings.defaultSyncEmbed === true &&
            bang === '!' &&
            optionsOfInner(inner)['sync-embed'] !== false
        );
    }

    /** Rewrite the inline sync links (`[[…{sync-embed:true}]]`, with or without `!`) of a line. */
    rewriteInlineLine(line, renames, sourcePath) {
        if (!this.mayContainManagedInlineLink(line)) return { line, count: 0 };
        let count = 0;
        const pattern = new RegExp(LINK_PATTERN.source, 'g');
        const rewritten = line.replace(pattern, (full, bang, inner) => {
            if (!this.shouldRewriteInlineLink(bang, inner)) return full;
            const updated = this.rewriteInner(inner, renames, sourcePath);
            if (updated === null) return full;
            count++;
            return `${bang}[[${updated}]]`;
        });
        return { line: rewritten, count };
    }

    /**
     * Inline sync links can also sit in canvases — edge labels and text cards (an
     * edge label pointing at a usages note, say). Open canvases are updated through
     * their live view so its next save can't write the old text back.
     */
    async updateCanvases(renames) {
        const app = this.plugin.app;
        const result = { files: 0, links: 0 };

        const rewriteData = (data, sourcePath) => {
            let links = 0;
            const fix = (text) => {
                if (typeof text !== 'string' || !text.includes('[[')) return text;
                const r = this.rewriteContent(text, renames, sourcePath);
                links += r.count;
                return r.content;
            };
            for (const node of data.nodes || []) if (node.type === 'text') node.text = fix(node.text);
            for (const edge of data.edges || []) if (edge.label) edge.label = fix(edge.label);
            return links;
        };

        const openCanvases = new Map();
        app.workspace.iterateAllLeaves((leaf) => {
            const canvas = leaf.view?.canvas;
            const path = leaf.view?.file?.path;
            if (canvas && path && !openCanvases.has(path)) openCanvases.set(path, canvas);
        });

        for (const file of app.vault.getFiles()) {
            if (!(file instanceof TFile) || file.extension !== 'canvas') continue;
            try {
                const live = openCanvases.get(file.path);
                if (live) {
                    const data = live.getData();
                    if (!this.mayContainManagedInlineLink(JSON.stringify(data))) continue;
                    const links = rewriteData(data, file.path);
                    if (links === 0) continue;
                    live.setData(data);
                    live.requestSave();
                    result.files++;
                    result.links += links;
                    continue;
                }

                const content = await app.vault.cachedRead(file);
                if (!this.mayContainManagedInlineLink(content)) continue;
                let links = 0;
                await app.vault.process(file, (text) => {
                    const data = JSON.parse(text);
                    links = rewriteData(data, file.path);
                    return links > 0 ? JSON.stringify(data, null, '\t') : text;
                });
                if (links > 0) {
                    result.files++;
                    result.links += links;
                }
            } catch (error) {
                console.error('Sync Embeds: Failed to update sync links in canvas', file.path, error);
            }
        }
        return result;
    }

    /**
     * The new body of one link (`path#section|alias{options}`) after the renames,
     * or null when it does not change.
     */
    rewriteInner(inner, renames, sourcePath) {
        // A dynamic pattern ({{date}}, {{title}}) resolves at render time, so
        // there is no fixed path to rewrite.
        if (inner.includes('{{')) return null;

        // Everything the link may carry after the path — #section, |alias,
        // {options} — is left untouched.
        let cut = inner.length;
        for (const char of ['#', '|', '{']) {
            const index = inner.indexOf(char);
            if (index !== -1 && index < cut) cut = index;
        }
        if (cut > 0 && inner[cut] === '|' && inner[cut - 1] === '\\') {
            cut--;
        }

        const rawPath = inner.slice(0, cut);
        const rest = inner.slice(cut);
        const trimmed = rawPath.trim();
        if (!trimmed) return null; // ![[#Header]] — same-note embed.

        const leading = rawPath.slice(0, rawPath.length - rawPath.trimStart().length);
        const trailing = rawPath.slice(rawPath.trimEnd().length);

        const updated = this.resolveNewPath(trimmed, renames, sourcePath);
        if (!updated || updated === trimmed) return null;

        return `${leading}${updated}${trailing}${rest}`;
    }

    /**
     * The link text a sync embed should now use, or null when this link did not
     * point at anything that was renamed.
     */
    resolveNewPath(linkPath, renames, sourcePath) {
        let current = linkPath;
        let changed = false;

        // Apply renames in order: a file can be renamed twice within one burst.
        for (const rename of renames) {
            const next = rename.isFolder
                ? this.applyFolderRename(current, rename)
                : this.applyFileRename(current, rename, sourcePath);
            if (next !== null) {
                current = next;
                changed = true;
            }
        }

        return changed ? current : null;
    }

    applyFolderRename(linkPath, { oldPath, newPath }) {
        const lower = linkPath.toLowerCase();
        const oldLower = oldPath.toLowerCase();

        // Links written as a bare basename don't name the folder, so they survive
        // a folder rename untouched.
        if (lower === oldLower) return newPath;
        if (lower.startsWith(oldLower + '/')) return newPath + linkPath.slice(oldPath.length);
        return null;
    }

    applyFileRename(linkPath, { oldPath, newPath }, sourcePath) {
        const extension = this.extensionOf(linkPath);
        const bare = extension ? linkPath.slice(0, -extension.length) : linkPath;
        const oldBare = this.stripExtension(oldPath);
        const newBare = this.stripExtension(newPath);
        const newExtension = this.extensionOf(newPath);

        const lower = bare.toLowerCase();
        const oldLower = oldBare.toLowerCase();
        const oldName = this.basename(oldBare);

        const suffix = extension ? newExtension : '';

        // Full (or partial) path link: `Folder/Note`, `Note.md`, `a/b/Note`.
        if (lower === oldLower || oldLower.endsWith('/' + lower)) {
            // A shorthand that happens to be unique is handled below; anything with
            // a separator is a path and is rewritten as the new full path.
            if (bare.includes('/')) return newBare + suffix;
        }

        // Shorthand link: just the file name.
        if (!bare.includes('/') && lower === oldName.toLowerCase()) {
            // Another note of the same name may still answer this shorthand, in
            // which case the link is not broken and is not ours to redirect.
            const stillResolves = this.plugin.app.metadataCache.getFirstLinkpathDest(bare, sourcePath || '');
            if (stillResolves && stillResolves.path !== newPath) return null;

            const newName = this.basename(newBare);
            // Keep the shorthand only while it still resolves to this exact file;
            // otherwise a same-named note elsewhere would win.
            const resolved = this.plugin.app.metadataCache.getFirstLinkpathDest(newName, sourcePath || '');
            return (resolved && resolved.path === newPath ? newName : newBare) + suffix;
        }

        if (lower === oldLower) return newBare + suffix;

        return null;
    }

    extensionOf(path) {
        const match = path.match(/\.[^./\\]+$/);
        return match ? match[0] : '';
    }

    stripExtension(path) {
        return path.replace(/\.md$/i, '');
    }

    basename(path) {
        const index = path.lastIndexOf('/');
        return index === -1 ? path : path.slice(index + 1);
    }
}

module.exports = LinkUpdater;
