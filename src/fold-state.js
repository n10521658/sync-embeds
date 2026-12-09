/**
 * Per-embed heading fold state.
 *
 * Obsidian remembers which headings are folded in one slot per file: a MarkdownView
 * calls `view.onMarkdownFold()` on every fold change and on unload, which does
 * `app.foldManager.save(file, mode.getFoldInfo())`.
 *
 * Every sync embed is its own MarkdownView over the source file, so all of them —
 * plus the real tab for that note — share that single slot. Fold a heading in one
 * embed and the next view to unload writes its own (unfolded) state over the top, so
 * the fold "works but doesn't stick". Two sync blocks pointing at the same note in one
 * host note is enough to reproduce it.
 *
 * The fix is to give each embed instance its own slot and stop it writing the shared
 * one. That also stops embeds clobbering the fold state of the source note's real tab.
 */

// app.saveLocalStorage/loadLocalStorage are already scoped per vault, so the prefix
// only has to avoid Obsidian's own keys. Notably it must NOT start with "note-fold-":
// foldManager.cleanup() deletes every key under that prefix whose remainder doesn't
// resolve to a real vault file, which is exactly what these synthetic keys look like.
const FOLD_KEY_PREFIX = 'sync-embeds-fold-';

class FoldState {
    constructor(plugin) {
        this.plugin = plugin;
    }

    /**
     * A stable id for one embed instance within its host note.
     *
     * `ordinal` distinguishes repeats of the same link in the same note; the raw link
     * text keeps two different lines that resolve to the same target apart, and the
     * resolved target keeps a dynamic link ({{date}}) from carrying yesterday's folds
     * into today's note.
     */
    keyFor(sourcePath, target, rawLine, ordinal) {
        return `${sourcePath}::${target}::${rawLine}::${ordinal}`;
    }

    /**
     * Assign each embed line in a sync block its occurrence index among identical
     * lines across the whole host note.
     *
     * Counting from the note's text rather than from what has been rendered keeps the
     * ids stable: embeds load lazily and out of order, so anything derived from load
     * order or from the DOM would hand the same embed a different id run to run.
     *
     * `selfInfo` is ctx.getSectionInfo() for the sync block — it carries the full note
     * text plus this block's line range. Without it every embed falls back to 0, which
     * only costs repeated links their independence.
     */
    assignOrdinals(embedLines, selfInfo) {
        const seen = new Map();

        if (selfInfo) {
            const lines = selfInfo.text.split('\n');
            let inSyncBlock = false;

            for (let i = 0; i < Math.min(selfInfo.lineStart, lines.length); i++) {
                const line = lines[i].trim();
                if (!inSyncBlock) {
                    if (/^`{3,}sync$/.test(line)) inSyncBlock = true;
                    continue;
                }
                if (/^`{3,}$/.test(line)) {
                    inSyncBlock = false;
                    continue;
                }
                if (!line.startsWith('![[')) continue;
                seen.set(line, (seen.get(line) || 0) + 1);
            }
        }

        return embedLines.map((line) => {
            const ordinal = seen.get(line) || 0;
            seen.set(line, ordinal + 1);
            return ordinal;
        });
    }

    /**
     * Point one embed's view at its own fold slot, and restore what it had last time.
     * Call once the view exists, before the section viewport is measured, so the
     * measurement sees the folds already applied.
     */
    attach(embedData) {
        const { view, component, foldKey } = embedData;
        if (!foldKey || !view?.currentMode) return;

        const app = this.plugin.app;
        const storageKey = FOLD_KEY_PREFIX + foldKey;

        // Shadowing the prototype method on the instance is enough: Obsidian looks it
        // up as `this.onMarkdownFold()` both on fold changes and on unload.
        view.onMarkdownFold = () => {
            // Anything not driven by our own restore is the user folding by hand.
            // Obsidian debounces this callback, so the restore window is a short span
            // of time rather than a flag held across the applyFoldInfo call.
            if (Date.now() > (embedData.foldRestoreUntil || 0)) embedData.foldTouchedByUser = true;
            const info = view.currentMode?.getFoldInfo?.() || null;
            // Match foldManager's own convention: no folds means no stored entry.
            app.saveLocalStorage(storageKey, info && info.folds.length ? info : null);
        };
        component.register(() => {
            delete view.onMarkdownFold;
        });

        const stored = app.loadLocalStorage(storageKey);
        // With nothing stored the view keeps the folds Obsidian applied from the source
        // note's own state during openFile, which is a reasonable starting point.
        if (!stored || !Array.isArray(stored.folds) || !stored.folds.length) return;

        // applyFoldInfo is a no-op when the note has gained or lost lines since, so a
        // stale entry can't fold the wrong headings — it just falls back to no folds.
        this.applyWhenReady(embedData, stored);
    }

    /**
     * applyFoldInfo resolves each stored range against CodeMirror's syntax tree, which
     * is parsed incrementally — immediately after openFile the headings deeper in a long
     * note may not be foldable yet, and those ranges are silently dropped. Retry briefly
     * until every stored fold has taken, and give up the moment the user folds anything
     * themselves so a retry can't undo their own action.
     */
    applyWhenReady(embedData, stored) {
        const { view, component } = embedData;
        let ticks = 0;

        const attempt = () => {
            const mode = view.currentMode;
            if (!mode || embedData.foldTouchedByUser) return true;
            // Compare the ranges, not how many there are: openFile has already applied
            // the source note's own folds, which can happen to be the same count as ours
            // while folding completely different headings.
            if (this.hasAllFolds(mode.getFoldInfo?.(), stored)) return true;

            embedData.foldRestoreUntil = Date.now() + 500;
            mode.applyFoldInfo(stored);
            return this.hasAllFolds(mode.getFoldInfo?.(), stored);
        };

        if (attempt()) return;

        const intervalId = window.setInterval(() => {
            if (attempt() || ++ticks >= 20) window.clearInterval(intervalId);
        }, 50);
        component?.register(() => window.clearInterval(intervalId));
    }

    /**
     * Whether every fold in `wanted` is currently applied. Deliberately tolerant of
     * extras: collapsing the properties block adds a {from:0,to:0} entry of its own,
     * and treating that as a mismatch would keep the restore loop re-applying (and
     * re-expanding the properties) for its whole retry window.
     */
    hasAllFolds(current, wanted) {
        const applied = new Set((current?.folds || []).map(({ from, to }) => `${from}-${to}`));
        return (wanted?.folds || []).every(({ from, to }) => applied.has(`${from}-${to}`));
    }
}

module.exports = FoldState;
