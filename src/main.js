const { Plugin, MarkdownView, Notice } = require('obsidian');
const { around } = require('monkey-around');
const EmbedManager = require('./embed-manager');
const CommandInterceptor = require('./command-interceptor');
const ReadingModeController = require('./reading-mode');
const LinkUpdater = require('./link-updater');
const InlineEmbeds = require('./inline-embeds');
const SourceModel = require('./source-model');
const SyncEmbedsSettingTab = require('./settings');
const { promoteTitles } = require('./promote-titles');

const DEFAULT_SETTINGS = {
    embedHeight: 'auto',
    maxEmbedHeight: 'none',
    defaultWidth: '400px',
    collapsePropertiesByDefault: true,
    showInlineTitle: true,
    renderAsCallout: false,
    defaultCollapse: false,
    defaultBox: true,
    defaultSeamless: true,
    defaultBlockIds: false,
    defaultMarker: '',
    defaultMarkerIndent: 0,
    defaultSyncEmbed: false,
    enableCommandInterception: true,
    gapBetweenEmbeds: '16px',
    lazyLoadThreshold: '100px',
    lazyEditors: 'inline',          // 'inline' | 'all' | 'off' — see PreviewEmbeds
    showFocusHighlight: true,
    showHeaderHints: true,           // NEW: Header hints (enforcement is always on)
    hideLinkedMentions: true,
    openSyncNotesInReadingMode: false,
    updateLinksOnRename: true,
    debugMode: false
};

module.exports = class SyncEmbedPlugin extends Plugin {
    constructor(app, manifest) {
        super(app, manifest);
        this.settings = { ...DEFAULT_SETTINGS };
        this.DEFAULT_SETTINGS = DEFAULT_SETTINGS; // Expose for settings tab
        this.embedManager = null;
        this.commandInterceptor = null;
        this.readingMode = null;
        this.linkUpdater = null;
        this.inlineEmbeds = null;
        this.currentFocusedEmbed = null;
        this.uninstallers = [];
        this._rerenderTimer = null;
        this._lastDefaultSyncEmbed = false;
        this._lastReadingModeDefault = false;
    }

    async onload() {
        await this.loadSettings();
        
        // Initialize managers
        this.sourceModel = new SourceModel(this);
        this.embedManager = new EmbedManager(this);
        this.embedManager.previews.register();
        this.commandInterceptor = new CommandInterceptor(this);
        this.readingMode = new ReadingModeController(this);
        this.readingMode.register();
        // Links inside ```sync fences are invisible to Obsidian's own rename
        // handling, so keep them pointing at the right note ourselves.
        this.linkUpdater = new LinkUpdater(this);
        this.linkUpdater.register();

        // Setup command interception with monkey-around
        if (this.settings.enableCommandInterception) {
            this.setupCommandInterception();
        }

        // Register command to insert sync blocks
        this.addCommand({
            id: 'insert-synced-embed',
            name: 'Insert synced embed',
            editorCallback: (editor, view) => {
                const selection = editor.getSelection();
                const noteName = selection || 'Note Name';
                const textToInsert = `\`\`\`sync\n![[${noteName}]]\n\`\`\``;
                editor.replaceSelection(textToInsert);
            }
        });

        this.addCommand({
            id: 'insert-inline-synced-embed',
            name: 'Insert inline synced embed',
            editorCallback: (editor) => {
                const noteName = editor.getSelection() || 'Note Name';
                editor.replaceSelection(`![[${noteName}{sync-embed:true}]]`);
            }
        });

        // Register command to insert sync block with multiple embeds
        this.addCommand({
            id: 'insert-multi-synced-embed',
            name: 'Insert sync block with multiple embeds',
            editorCallback: (editor, view) => {
                const textToInsert = `\`\`\`sync\n![[Note 1]]\n![[Note 2]]\n\`\`\``;
                editor.replaceSelection(textToInsert);
            }
        });

        // Register command to insert dynamic date embed
        this.addCommand({
            id: 'insert-dynamic-date-embed',
            name: 'Insert dynamic date embed (today)',
            editorCallback: (editor, view) => {
                const textToInsert = `\`\`\`sync\n![[Daily/{{date:YYYY-MM-DD}}|Today]]\n\`\`\``;
                editor.replaceSelection(textToInsert);
            }
        });

        // Turn {seamless:true,title:true} embeds into a real heading + a
        // {title:false} embed, document-wide.
        this.addCommand({
            id: 'promote-embed-titles-to-headings',
            name: 'Promote seamless embed titles to headings',
            editorCallback: (editor, view) => {
                const sourcePath = view?.file?.path ?? '';
                const { content, count } = promoteTitles(editor.getValue(), this.app, sourcePath);

                if (count === 0) {
                    new Notice('No {seamless:true,title:true} embeds found');
                    return;
                }

                const cursor = editor.getCursor();
                editor.setValue(content);
                editor.setCursor(editor.offsetToPos(
                    Math.min(editor.posToOffset(cursor), content.length)
                ));
                new Notice(`Promoted ${count} embed title${count === 1 ? '' : 's'} to headings`);
            }
        });

        // NEW: Register header commands
        this.registerHeaderCommands();

        // Register command to toggle fold state of every heading touched by the selection
        this.addCommand({
            id: 'toggle-fold-selected-headings',
            name: 'Toggle fold for selected headings',
            editorCallback: (editor, view) => {
                this.toggleFoldSelectedHeadings(editor, view);
            }
        });

        // Register markdown code block processor
        this.registerMarkdownCodeBlockProcessor('sync', (source, el, ctx) => {
            this.embedManager.processSyncBlock(source, el, ctx);
        });

        // Inline sync links: any [[link{sync-embed:true}]] outside a ```sync block
        // (reading view, live preview, canvas cards and markdown edge labels).
        this.inlineEmbeds = new InlineEmbeds(this);
        this.inlineEmbeds.register();

        // Global focus tracking
        this.registerDomEvent(document, 'focusin', this.trackFocus.bind(this));
        this.registerDomEvent(document, 'focusout', this.trackFocusLoss.bind(this));

        // Add settings tab
        this.addSettingTab(new SyncEmbedsSettingTab(this.app, this));
        
        // Apply focus highlight setting
        this.updateFocusHighlight();
        this.updateLinkedMentions();
        
        // Log successful load
        this.log('Sync Embeds plugin loaded successfully');
    }

    onunload() {
        this.log('Unloading Sync Embeds plugin');

        if (this._rerenderTimer) {
            clearTimeout(this._rerenderTimer);
            this._rerenderTimer = null;
        }
        
        // Clean up command interception
        this.uninstallers.forEach(uninstall => uninstall());
        this.uninstallers = [];
        
        // Clean up managers
        if (this.embedManager) {
            this.embedManager.cleanup();
        }
        this.sourceModel?.clear();
        
        if (this.readingMode) {
            this.readingMode.cleanup();
        }
        
        this.currentFocusedEmbed = null;
    }

    registerHeaderCommands() {
        const headerLevels = [
            { level: 2, name: 'Heading 2', key: '2' },
            { level: 3, name: 'Heading 3', key: '3' },
            { level: 4, name: 'Heading 4', key: '4' },
            { level: 5, name: 'Heading 5', key: '5' },
            { level: 6, name: 'Heading 6', key: '6' },
        ];
        
        headerLevels.forEach(({ level, name, key }) => {
            this.addCommand({
                id: `insert-header-${level}`,
                name: `Toggle ${name}`,
                editorCallback: (editor, view) => {
                    // Check if we're in a sync embed
                    const focusedEmbed = this.getFocusedEmbed();
                    
                    if (focusedEmbed) {
                        // Use our custom handler
                        const handler = this.commandInterceptor.insertHeaderCommand(level);
                        return handler(focusedEmbed);
                    }
                    
                    // Fall back to normal behavior for non-embed editing
                    this.commandInterceptor.insertHeader({ editor }, level);
                },
                hotkeys: [
                    {
                        modifiers: ['Alt'],
                        key: key
                    }
                ]
            });
        });
        
        this.log('Registered header commands with default hotkeys (Alt+2-6)');
    }

    // Toggle fold on every heading line the current selection touches. With no
    // selection (a plain cursor), this is just the line the cursor is on.
    //
    // This edits the fold list directly rather than driving editor.exec('toggleFold')
    // per line: that command acts on whatever fold (if any) currently contains the
    // cursor, so folding an ancestor heading first hides its descendants and makes
    // the command land inside the ancestor's own fold instead of the descendant's —
    // silently undoing it. Computing each heading's own range and flipping its
    // membership in the fold list sidesteps that ambiguity entirely.
    toggleFoldSelectedHeadings(editor, view) {
        const mode = view?.currentMode;
        if (!mode?.getFoldInfo || !mode?.applyFoldInfo) return false;

        const from = editor.getCursor('from');
        const to = editor.getCursor('to');

        const headingLines = [];
        for (let line = from.line; line <= to.line; line++) {
            if (/^\s*#{1,6}\s/.test(editor.getLine(line))) headingLines.push(line);
        }
        if (!headingLines.length) return false;

        const info = mode.getFoldInfo() || { folds: [], lines: editor.lineCount() };
        const folds = info.folds.slice();

        for (const line of headingLines) {
            const idx = folds.findIndex((f) => f.from === line);
            if (idx >= 0) {
                folds.splice(idx, 1);
            } else {
                folds.push(this.headingFoldRange(editor, line));
            }
        }

        mode.applyFoldInfo({ folds, lines: editor.lineCount() });
        editor.setSelection(from, to);
        return true;
    }

    // A level-N heading's fold covers its own line through the line before the
    // next heading of level <= N (or the end of the document).
    headingFoldRange(editor, line) {
        const level = editor.getLine(line).match(/^\s*(#{1,6})\s/)[1].length;
        const lastLine = editor.lastLine();

        for (let l = line + 1; l <= lastLine; l++) {
            const match = editor.getLine(l).match(/^\s*(#{1,6})\s/);
            if (match && match[1].length <= level) return { from: line, to: l - 1 };
        }
        return { from: line, to: lastLine };
    }

    setupCommandInterception() {
        try {
            // Patch executeCommand to intercept ALL commands for focused embeds
            const executeCommandUninstall = around(this.app.commands, {
                executeCommand: (old) => {
                    const plugin = this;
                    return function(command, ...args) {
                        const focusedEmbed = plugin.getFocusedEmbed();
                        
                        // If embed is focused, check if we should intercept
                        if (focusedEmbed) {
                            // Check for our header commands first
                            const headerMatch = command.id.match(/^sync-embeds:insert-header-(\d+)$/);
                            if (headerMatch) {
                                const level = parseInt(headerMatch[1]);
                                plugin.log(`Intercepting header command: ${command.id}`);
                                const handler = plugin.commandInterceptor.insertHeaderCommand(level);
                                return handler(focusedEmbed);
                            }
                            
                            // Check if we have a custom handler
                            if (plugin.commandInterceptor.hasHandler(command.id)) {
                                plugin.log(`Intercepting command: ${command.id}`);
                                return plugin.commandInterceptor.handle(command.id, focusedEmbed, ...args);
                            }
                            
                            // For commands we don't handle, let them execute on the embed's editor
                            // This ensures ALL hotkeys work, including custom user-defined ones
                            plugin.log(`Passing through command to embed: ${command.id}`);
                            
                            // Check if command has a callback that expects an editor
                            if (command.editorCallback && focusedEmbed.editor) {
                                try {
                                    return command.editorCallback(focusedEmbed.editor, focusedEmbed.view);
                                } catch (error) {
                                    plugin.log(`Error executing command ${command.id} on embed:`, error);
                                    // Fall through to normal execution
                                }
                            }
                        }
                        
                        return old.call(this, command, ...args);
                    };
                }
            });
            this.uninstallers.push(executeCommandUninstall);

            // Patch getActiveViewOfType to return embed view when focused
            const getActiveViewUninstall = around(this.app.workspace, {
                getActiveViewOfType: (old) => {
                    const plugin = this;
                    return function(type) {
                        const focusedEmbed = plugin.getFocusedEmbed();
                        if (focusedEmbed && focusedEmbed.view instanceof type) {
                            plugin.log(`Returning embed view for type: ${type.name}`);
                            return focusedEmbed.view;
                        }
                        return old.call(this, type);
                    };
                }
            });
            this.uninstallers.push(getActiveViewUninstall);
            
            // Patch workspace.activeLeaf getter to return the focused embed's leaf.
            // `around` only supports method wrapping, not property descriptors, so we
            // use Object.defineProperty directly here.
            const workspace = this.app.workspace;
            const origLeafDesc = Object.getOwnPropertyDescriptor(workspace, 'activeLeaf')
                || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(workspace), 'activeLeaf');
            if (origLeafDesc) {
                const plugin = this;
                const isAccessor = !!(origLeafDesc.get || origLeafDesc.set);
                // In current Obsidian `activeLeaf` is a plain writable data property on the
                // workspace instance, not an accessor. A property descriptor may not carry
                // both an accessor (get/set) and a data slot (value/writable), so we can't
                // spread the original and bolt a getter on — that throws "Invalid property
                // descriptor. Cannot both specify accessors and a value or writable
                // attribute". Build a clean accessor instead, and when we're replacing a
                // data property, back it with a local so Obsidian's own
                // `workspace.activeLeaf = leaf` writes still take effect.
                let backingValue = isAccessor ? undefined : origLeafDesc.value;
                Object.defineProperty(workspace, 'activeLeaf', {
                    configurable: true,
                    enumerable: origLeafDesc.enumerable,
                    get() {
                        const focusedEmbed = plugin.getFocusedEmbed();
                        if (focusedEmbed && focusedEmbed.leaf) {
                            plugin.log('Returning embed leaf as active leaf');
                            return focusedEmbed.leaf;
                        }
                        if (isAccessor) return origLeafDesc.get ? origLeafDesc.get.call(this) : undefined;
                        return backingValue;
                    },
                    set(value) {
                        if (isAccessor) {
                            if (origLeafDesc.set) origLeafDesc.set.call(this, value);
                        } else {
                            backingValue = value;
                        }
                    }
                });
                this.uninstallers.push(() => {
                    if (isAccessor) {
                        Object.defineProperty(workspace, 'activeLeaf', origLeafDesc);
                    } else {
                        Object.defineProperty(workspace, 'activeLeaf', { ...origLeafDesc, value: backingValue });
                    }
                });
            }
            
            this.log('Command interception setup complete');
        } catch (error) {
            console.error('Sync Embeds: Failed to setup command interception:', error);
        }
    }

    // Focus tracking
    trackFocus(event) {
        const embed = this.embedManager.getEmbedFromElement(event.target);
        if (embed) {
            this.currentFocusedEmbed = embed;
            this.log('Focus changed to embed:', embed.file?.basename);
        }
    }

    trackFocusLoss(event) {
        const embed = this.embedManager.getEmbedFromElement(event.relatedTarget);
        if (!embed) {
            this.log('Focus lost from embed');
            this.currentFocusedEmbed = null;
        }
    }

    getFocusedEmbed() {
        return this.currentFocusedEmbed;
    }

    // Settings management
    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        this._lastDefaultSyncEmbed = this.settings.defaultSyncEmbed === true;
        this._lastReadingModeDefault = this.settings.openSyncNotesInReadingMode === true;
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.refreshAllEmbeds();
        this.updateFocusHighlight();
        this.updateLinkedMentions();

        const nextSyncEmbed = this.settings.defaultSyncEmbed === true;
        if (nextSyncEmbed !== this._lastDefaultSyncEmbed) {
            this._lastDefaultSyncEmbed = nextSyncEmbed;
            this.inlineEmbeds?.refreshLivePreview();
            this.schedulePreviewRerender();
        }

        const nextReadingMode = this.settings.openSyncNotesInReadingMode === true;
        if (nextReadingMode !== this._lastReadingModeDefault) {
            this._lastReadingModeDefault = nextReadingMode;
            this.readingMode?.reconcile();
        }
    }

    schedulePreviewRerender() {
        if (this._rerenderTimer) clearTimeout(this._rerenderTimer);
        this._rerenderTimer = setTimeout(() => {
            this._rerenderTimer = null;
            this.app?.workspace?.iterateAllLeaves?.((leaf) => {
                const view = leaf.view;
                if (view instanceof MarkdownView && view.getMode?.() === 'preview') {
                    view.previewMode?.rerender(true);
                }
            });
        }, 250);
    }

    updateFocusHighlight() {
        if (this.settings.showFocusHighlight) {
            document.body.removeClass('sync-embeds-no-focus-highlight');
        } else {
            document.body.addClass('sync-embeds-no-focus-highlight');
        }
    }

    updateLinkedMentions() {
        if (this.settings.hideLinkedMentions) {
            document.body.addClass('sync-embeds-hide-linked-mentions');
        } else {
            document.body.removeClass('sync-embeds-hide-linked-mentions');
        }
    }

    refreshAllEmbeds() {
        this.embedManager?.refreshAllEmbeds();
        this.log('Refreshed all embeds with new settings');
    }

    // Debug logging
    log(...args) {
        if (this.settings.debugMode) {
            console.log('[Sync Embeds]', ...args);
        }
    }
};