const { MarkdownView } = require('obsidian');
const { findSyncLinks, optionsOfInner } = require('./sync-links');

/**
 * Opens notes that contain sync embeds in reading mode, and puts the leaf back
 * into live preview when the user navigates away.
 *
 * Controlled per embed with {readingMode:true} / {readingMode:false}. When embeds
 * in the same note disagree, true wins. Notes with no explicit option fall back to
 * the global `openSyncNotesInReadingMode` setting.
 */
class ReadingModeController {
    constructor(plugin) {
        this.plugin = plugin;
        // Leaves we switched into reading mode, so we can switch them back out.
        this.forcedLeaves = new Set();
    }

    register() {
        const workspace = this.plugin.app.workspace;
        this.plugin.registerEvent(workspace.on('file-open', () => this.reconcile()));
        this.plugin.registerEvent(workspace.on('active-leaf-change', () => this.reconcile()));
    }

    cleanup() {
        this.forcedLeaves.forEach(leaf => this.restoreLivePreview(leaf));
        this.forcedLeaves.clear();
    }

    async reconcile() {
        const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
        const activeLeaf = view?.leaf ?? null;

        // Leaves we forced that are no longer focused go back to live preview.
        for (const leaf of [...this.forcedLeaves]) {
            if (leaf !== activeLeaf) {
                this.forcedLeaves.delete(leaf);
                await this.restoreLivePreview(leaf);
            }
        }

        if (!view || !activeLeaf || !view.file) return;

        if (await this.noteWantsReadingMode(view.file)) {
            if (view.getMode() !== 'preview') {
                this.plugin.log('Opening note in reading mode:', view.file.path);
                await this.setMode(activeLeaf, 'preview');
            }
            this.forcedLeaves.add(activeLeaf);
        } else if (this.forcedLeaves.has(activeLeaf)) {
            // Navigated within the same leaf to a note that doesn't want reading mode.
            this.forcedLeaves.delete(activeLeaf);
            await this.restoreLivePreview(activeLeaf);
        }
    }

    /**
     * Scans a note's sync blocks for readingMode options.
     *   true      — an embed explicitly asks for reading mode (wins any conflict)
     *   false     — embeds explicitly opt out
     *   undefined — no embed sets readingMode; caller falls back to the global setting
     */
    getReadingModePreference(content, sourcePath = '') {
        let anyTrue = false;
        let anyFalse = false;
        let inSyncBlock = false;
        const defaultSyncEmbed = this.plugin.settings.defaultSyncEmbed === true;

        for (const rawLine of content.split('\n')) {
            const line = rawLine.trim();
            if (!inSyncBlock) {
                if (/^`{3,}sync$/.test(line)) {
                    inSyncBlock = true;
                    continue;
                }
                // Inline [[link{sync-embed:true,readingMode:...}]] (or default markdown embeds) outside a block.
                for (const link of findSyncLinks(line, {
                    defaultSyncEmbed,
                    app: this.plugin.app,
                    sourcePath
                })) {
                    const value = optionsOfInner(link.inner).readingMode;
                    if (value === true) anyTrue = true;
                    else if (value === false) anyFalse = true;
                }
                continue;
            }
            if (/^`{3,}$/.test(line)) {
                inSyncBlock = false;
                continue;
            }
            if (!line.startsWith('![[')) continue;

            const { options } = this.plugin.embedManager.parseEmbedOptions(line);
            if (options.readingMode === true) anyTrue = true;
            else if (options.readingMode === false) anyFalse = true;
        }

        if (anyTrue) return true;
        if (anyFalse) return false;
        return undefined;
    }

    async noteWantsReadingMode(file) {
        const content = await this.plugin.app.vault.cachedRead(file);
        const preference = this.getReadingModePreference(content, file.path);
        if (preference !== undefined) return preference;
        return this.plugin.settings.openSyncNotesInReadingMode === true;
    }

    async setMode(leaf, mode) {
        try {
            const viewState = leaf.getViewState();
            await leaf.setViewState({
                ...viewState,
                // source:false keeps 'source' mode in live preview rather than raw markdown
                state: { ...viewState.state, mode, source: false }
            });
        } catch (error) {
            this.plugin.log('Failed to set view mode:', error);
        }
    }

    async restoreLivePreview(leaf) {
        const view = leaf.view;
        if (!(view instanceof MarkdownView)) return;
        // The user already switched modes themselves — respect that.
        if (view.getMode() !== 'preview') return;
        this.plugin.log('Restoring live preview for:', view.file?.path);
        await this.setMode(leaf, 'source');
    }
}

module.exports = ReadingModeController;
