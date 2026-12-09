const { PluginSettingTab, Setting, Notice } = require('obsidian');
const { toCssLength } = require('./sync-links');

class SyncEmbedsSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
        this.customFields = new Set();
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        containerEl.createEl('h2', { text: 'Sync Embeds Settings' });

        // === DEFAULT EMBED FLAGS SECTION ===
        containerEl.createEl('h3', { text: 'Default Embed Flags' });
        containerEl.createEl('p', {
            cls: 'sync-settings-section-desc',
            text: 'Default values applied when an embed omits a {flag:value} option. Any per-embed option still overrides these defaults.'
        });

        // 1. seamless
        new Setting(containerEl)
            .setName('Seamless (seamless)')
            .setDesc('Default for {seamless}: dissolve the embed container so embedded text sits inline with the host note. Override with {seamless:false}.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.defaultSeamless === true)
                .onChange(async (value) => {
                    this.plugin.settings.defaultSeamless = value;
                    await this.plugin.saveSettings();
                }));

        // 2. block-ids
        new Setting(containerEl)
            .setName('Show block IDs (block-ids)')
            .setDesc('Default for {block-ids}: show trailing ^blockid markers inside embeds. Turn off to hide them by default; override with {block-ids:true}.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.defaultBlockIds !== false)
                .onChange(async (value) => {
                    this.plugin.settings.defaultBlockIds = value;
                    await this.plugin.saveSettings();
                }));

        // 3. box
        new Setting(containerEl)
            .setName('Show bounding box (box)')
            .setDesc('Default for {box}: show the outer container border and padding when seamless is off. Override with {box:false}.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.defaultBox !== false)
                .onChange(async (value) => {
                    this.plugin.settings.defaultBox = value;
                    await this.plugin.saveSettings();
                }));

        // 4. title
        new Setting(containerEl)
            .setName('Show title (title)')
            .setDesc('Default for {title}: display the note/section title header on embeds (not applicable when seamless hides titles unless set to always).')
            .addDropdown(dropdown => {
                const raw = this.plugin.settings.showInlineTitle;
                const current = raw === 'always' ? 'always' : (raw === false ? 'false' : 'auto');
                dropdown
                    .addOption('auto', 'Show (hidden when seamless)')
                    .addOption('always', 'Always show (including seamless)')
                    .addOption('false', 'Hide')
                    .setValue(current)
                    .onChange(async (value) => {
                        this.plugin.settings.showInlineTitle = value === 'always'
                            ? 'always'
                            : (value === 'false' ? false : true);
                        await this.plugin.saveSettings();
                    });
            });

        // 5. callout
        new Setting(containerEl)
            .setName('Render as callout (callout)')
            .setDesc('Default for {callout}: render embeds as foldable callout cards with sticky headers.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.renderAsCallout === true)
                .onChange(async (value) => {
                    this.plugin.settings.renderAsCallout = value;
                    await this.plugin.saveSettings();
                }));

        // 6. collapse
        new Setting(containerEl)
            .setName('Start collapsed (collapse)')
            .setDesc('Default for {collapse}: start embeds folded when callout style is active.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.defaultCollapse === true)
                .onChange(async (value) => {
                    this.plugin.settings.defaultCollapse = value;
                    await this.plugin.saveSettings();
                }));

        // 7. height
        this.addCssPresetSetting({
            containerEl,
            key: 'embedHeight',
            name: 'Embed height (height)',
            desc: 'Default for {height}: fixed height for embeds.',
            presets: [
                ['auto', 'Auto (fit content)'],
                ['300px', 'Compact (300px)'],
                ['500px', 'Normal (500px)'],
                ['700px', 'Large (700px)'],
            ],
            allowKeywords: ['auto'],
            customName: 'Custom height',
            customDesc: 'Enter a CSS height or bare pixel number (e.g., 450px, 450, 60vh)',
            placeholder: 'e.g., 450px, 60vh'
        });

        // 8. maxHeight
        this.addCssPresetSetting({
            containerEl,
            key: 'maxEmbedHeight',
            name: 'Maximum height (maxHeight)',
            desc: 'Default for {maxHeight}: maximum height before scrolling.',
            presets: [
                ['none', 'None (no limit)'],
                ['400px', 'Compact (400px)'],
                ['600px', 'Normal (600px)'],
                ['80vh', 'Large (80vh)'],
            ],
            allowKeywords: ['none'],
            customName: 'Custom maximum height',
            customDesc: 'Enter a CSS height or bare pixel number (e.g., 550px, 550, 70vh)',
            placeholder: 'e.g., 550px, 70vh'
        });

        // 9. width
        this.addCssPresetSetting({
            containerEl,
            key: 'defaultWidth',
            name: 'Canvas edge label width (width)',
            desc: 'Default for {width}: box width for embeds inside markdown canvas edge labels.',
            presets: [
                ['400px', 'Default (400px)'],
                ['300px', 'Compact (300px)'],
                ['500px', 'Wide (500px)'],
                ['640px', 'Extra wide (640px)'],
            ],
            allowKeywords: [],
            customName: 'Custom canvas edge label width',
            customDesc: 'Enter a CSS width or bare pixel number (e.g., 450px, 450, 30rem)',
            placeholder: 'e.g., 450px, 30rem'
        });

        // 10. marker
        this.addMarkerDefaultSetting(containerEl);

        // 11. marker-indent
        new Setting(containerEl)
            .setName('List marker indent (marker-indent)')
            .setDesc('Default for {marker-indent}: shift embedded list lines by N levels (e.g., -1, 0, 1).')
            .addText(text => {
                text
                    .setPlaceholder('0 (e.g., -1, 1)')
                    .setValue(String(this.plugin.settings.defaultMarkerIndent ?? 0))
                    .onChange(async (value) => {
                        const trimmed = value.trim();
                        if (/^[+-]?\d+$/.test(trimmed)) {
                            text.inputEl.removeClass('sync-setting-invalid');
                            this.plugin.settings.defaultMarkerIndent = parseInt(trimmed, 10);
                            await this.plugin.saveSettings();
                        } else {
                            text.inputEl.addClass('sync-setting-invalid');
                        }
                    });

                text.inputEl.addEventListener('blur', async () => {
                    const trimmed = text.getValue().trim();
                    if (trimmed === '') {
                        text.setValue('0');
                        text.inputEl.removeClass('sync-setting-invalid');
                        if (this.plugin.settings.defaultMarkerIndent !== 0) {
                            this.plugin.settings.defaultMarkerIndent = 0;
                            await this.plugin.saveSettings();
                        }
                    } else if (!/^[+-]?\d+$/.test(trimmed)) {
                        text.inputEl.addClass('sync-setting-invalid');
                        new Notice('Invalid marker indent. Enter a whole number like 0, 1, or -1.');
                    }
                });
            });

        // 12. readingMode
        new Setting(containerEl)
            .setName('Open notes in reading mode (readingMode)')
            .setDesc('Default for {readingMode}: open notes containing sync embeds in reading mode, returning to live preview when you leave. Per-embed {readingMode:true/false} overrides this.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.openSyncNotesInReadingMode === true)
                .onChange(async (value) => {
                    this.plugin.settings.openSyncNotesInReadingMode = value;
                    await this.plugin.saveSettings();
                }));

        // 13. sync-embed
        new Setting(containerEl)
            .setName('Sync markdown embeds inline (sync-embed)')
            .setDesc('Default for {sync-embed}: render standard ![[Note]] embeds outside sync blocks as live sync embeds. Override per link with {sync-embed:false}.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.defaultSyncEmbed === true)
                .onChange(async (value) => {
                    this.plugin.settings.defaultSyncEmbed = value;
                    await this.plugin.saveSettings();
                }));

        // === APPEARANCE SECTION ===
        containerEl.createEl('h3', { text: 'Appearance' });

        // Gap presets + custom
        this.addCssPresetSetting({
            containerEl,
            key: 'gapBetweenEmbeds',
            name: 'Gap between embeds',
            desc: 'Spacing between multiple embeds in a sync block',
            presets: [
                ['8px', 'Compact (8px)'],
                ['16px', 'Normal (16px)'],
                ['24px', 'Spacious (24px)'],
            ],
            allowKeywords: [],
            customName: 'Custom gap',
            customDesc: 'Enter a custom gap or bare pixel number (e.g., 20px, 20, 1.5rem)',
            placeholder: 'e.g., 20px, 1.5rem'
        });

        new Setting(containerEl)
            .setName('Show focus highlight')
            .setDesc('Highlight the focused embed with an outline')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.showFocusHighlight)
                .onChange(async (value) => {
                    this.plugin.settings.showFocusHighlight = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Hide linked mentions')
            .setDesc('Hide the linked mentions panel that appears at the bottom of embedded notes')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.hideLinkedMentions)
                .onChange(async (value) => {
                    this.plugin.settings.hideLinkedMentions = value;
                    await this.plugin.saveSettings();
                }));

        // === BEHAVIOR SECTION ===
        containerEl.createEl('h3', { text: 'Behavior' });

        new Setting(containerEl)
            .setName('Collapse properties by default')
            .setDesc('Hide frontmatter/properties in embeds by default')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.collapsePropertiesByDefault)
                .onChange(async (value) => {
                    this.plugin.settings.collapsePropertiesByDefault = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Update links on rename')
            .setDesc('Rewrite embed links inside sync blocks when a note or folder is renamed or moved. Obsidian does not do this on its own, because links inside code blocks are not indexed.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.updateLinksOnRename !== false)
                .onChange(async (value) => {
                    this.plugin.settings.updateLinksOnRename = value;
                    await this.plugin.saveSettings();
                }));

        // === HEADER MANAGEMENT SECTION ===
        containerEl.createEl('h3', { text: 'Header Management' });

        new Setting(containerEl)
            .setName('Show header hints')
            .setDesc('Display helpful notices when header creation is blocked in section embeds')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.showHeaderHints)
                .onChange(async (value) => {
                    this.plugin.settings.showHeaderHints = value;
                    await this.plugin.saveSettings();
                }));

        // === PERFORMANCE SECTION ===
        containerEl.createEl('h3', { text: 'Performance' });

        new Setting(containerEl)
            .setName('Lazy loading threshold')
            .setDesc('Start loading embeds this distance before they become visible')
            .addDropdown(dropdown => dropdown
                .addOption('0px', 'On screen (0px)')
                .addOption('100px', 'Just before (100px)')
                .addOption('200px', 'Well before (200px)')
                .addOption('500px', 'Early (500px)')
                .setValue(this.plugin.settings.lazyLoadThreshold)
                .onChange(async (value) => {
                    this.plugin.settings.lazyLoadThreshold = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Load editors on click')
            .setDesc('Show embeds as lightweight previews and only create the full editor when you click into one. Much faster for notes with many embeds, such as embeds in table cells. "Inline links only" applies this to inline [[...{sync-embed:true}]] links; ```sync blocks keep loading their editors right away.')
            .addDropdown(dropdown => dropdown
                .addOption('inline', 'Inline links only (default)')
                .addOption('all', 'All embeds')
                .addOption('off', 'Never (always load editors)')
                .setValue(this.plugin.settings.lazyEditors || 'inline')
                .onChange(async (value) => {
                    this.plugin.settings.lazyEditors = value;
                    await this.plugin.saveSettings();
                }));

        // === ADVANCED SECTION ===
        containerEl.createEl('h3', { text: 'Advanced' });

        new Setting(containerEl)
            .setName('Enable command interception')
            .setDesc('Allow keyboard shortcuts (Ctrl+B, Ctrl+I, etc.) to work in embeds. Requires restart.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableCommandInterception)
                .onChange(async (value) => {
                    this.plugin.settings.enableCommandInterception = value;
                    await this.plugin.saveSettings();
                    new Notice('Please restart Obsidian for this change to take effect');
                }));

        // Debug mode
        new Setting(containerEl)
            .setName('Debug mode')
            .setDesc('Enable detailed console logging for troubleshooting')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.debugMode || false)
                .onChange(async (value) => {
                    this.plugin.settings.debugMode = value;
                    await this.plugin.saveSettings();
                }));

        // === HELP SECTION ===
        containerEl.createEl('h3', { text: 'Help & Documentation' });

        const helpDiv = containerEl.createDiv('sync-embeds-help');
        helpDiv.innerHTML = `
            <p><strong>Basic Usage:</strong></p>
            <ul>
                <li><code>![[Note Name]]</code> - Embed entire note</li>
                <li><code>![[Note Name#Section]]</code> - Embed specific section</li>
                <li><code>![[Note Name#^blockid]]</code> - Embed a specific block</li>
                <li><code>![[Note Name|Custom Title]]</code> - Display with custom title</li>
                <li><code>![[Note Name#Section|Custom Title]]</code> - Section with custom title</li>
            </ul>

            <p><strong>Embedding From the Same Note:</strong></p>
            <ul>
                <li><code>![[#Section]]</code> - Embed a section of the current note</li>
                <li><code>![[#^blockid]]</code> - Embed a block of the current note</li>
            </ul>
            <p><em>Note: A note can only embed itself by section or block, and only when the
            sync block is outside the target. Embedding a whole note into itself, or a section
            that contains the sync block, is refused to prevent infinite recursion.</em></p>

            <p><strong>Block References:</strong></p>
            <ul>
                <li>A block is a paragraph, list item, table, callout or code block tagged with <code>^blockid</code></li>
                <li>Obsidian creates these for you when you copy a block link (right click a block → Copy block link)</li>
                <li>A tagged list item brings its nested children along with it</li>
                <li>Header hierarchy enforcement does not apply inside block embeds</li>
            </ul>

            <p><strong>Per-Embed Custom Options:</strong></p>
            <p><em>Defaults for all flags can be configured under <strong>Default Embed Flags</strong> above. Any option inside <code>{...}</code> overrides the default for that embed.</em></p>
            <ul>
                <li><code>![[Note|Alias{height:500px}]]</code> - Custom height for this embed</li>
                <li><code>![[Note|Alias{maxHeight:600px}]]</code> - Custom max height</li>
                <li><code>![[Note|Alias{title:false}]]</code> - Show or hide title for this embed (<code>true</code> / <code>false</code>)</li>
                <li><code>![[Note|Alias{collapse:true}]]</code> - Start embed in collapsed state (requires callout style)</li>
                <li><code>![[Note|Alias{callout:true}]]</code> - Render as callout for this embed (<code>true</code> / <code>false</code>)</li>
                <li><code>![[Note|Alias{height:400px,title:false}]]</code> - Multiple options</li>
                <li><code>![[Note{box:false}]]</code> - Show or drop the bounding box while keeping padding (<code>true</code> / <code>false</code>)</li>
                <li><code>![[Note{readingMode:true}]]</code> - Open the host note in reading mode;
                    it returns to live preview when you leave. If embeds disagree,
                    <code>true</code> wins over <code>false</code></li>
                <li><code>![[Note#Header{seamless:true}]]</code> - Dissolve the block entirely, so the
                    embedded text sits in the note as if it were typed there (defaults to
                    <code>true</code>; use <code>seamless:false</code> to show the container, and
                    <code>title:true</code> to show a title while seamless)</li>
                <li><code>![[Note{sync-embed:true}]]</code> / <code>![[Note{sync-embed:false}]]</code> - Force inline sync rendering on or off outside a sync block</li>
            </ul>
            <p><em>Note: Options go inside curly braces before the closing ]]. An alias is optional —
            <code>![[Note#Header{seamless:true,marker:1.}]]</code> works too. <code>box</code> and
            <code>seamless</code> restyle the whole sync block, so they only apply when every embed
            in the block sets them.</em></p>

            <p><strong>List Marker Options (for block embeds of a list item):</strong></p>
            <ul>
                <li><code>![[Note#^blockid{marker:1.}]]</code> - Replace the item's bullet with the literal text <code>1.</code></li>
                <li><code>![[Note#^blockid{marker:-}]]</code> - Replace it with a normal bullet</li>
                <li><code>![[Note#^blockid{marker:false}]]</code> - Strip the bullet entirely</li>
                <li><code>![[Note#^blockid{marker:true}]]</code> - Keep the source marker (overrides a default marker setting)</li>
                <li><code>![[Note#^blockid{marker-indent:-1}]]</code> - Re-nest every list line one
                    level out; <code>marker-indent:1</code> nests them one level in. Lines already at
                    the top level stay there, so an over-negative value just flattens the list. Does
                    nothing on an embed with no list markers in it</li>
                <li><code>![[Note#^blockid{block-ids:true}]]</code> / <code>{block-ids:false}</code> - Show or hide the trailing
                    <code>^blockid</code> tags in the embed (hidden by default)</li>
            </ul>
            <p><em>Note: marker options restyle every list line in the embed, so they suit
            single-item block embeds rather than sections containing whole lists.</em></p>

            <p><strong>Dynamic Patterns:</strong></p>
            <ul>
                <li><code>![[Daily/{{date:YYYY-MM-DD}}|Today]]</code> - Current date with display name</li>
                <li><code>![[Tasks#{{date:YYYY-MM-DD}}|Today's Tasks]]</code> - Dynamic section</li>
                <li><code>{{date-7d:YYYY-MM-DD}}</code> - 7 days ago</li>
                <li><code>{{date+1w:YYYY-MM-DD}}</code> - 1 week from now</li>
                <li><code>{{date+2m:YYYY-MM-DD}}</code> - 2 months from now</li>
                <li><code>{{time:HH:mm}}</code> - Current time</li>
                <li><code>{{title}}</code> - Current note's title</li>
            </ul>
            
            <p><strong>Header Management:</strong></p>
            <ul>
                <li>Use <code>Alt+2</code> through <code>Alt+6</code> to insert headers (H2-H6)</li>
                <li>In heading section embeds, only sub-headers are allowed (e.g., if section is H2, only H3-H6 work)</li>
                <li>Typing <code>#</code> at line start is blocked in section embeds to prevent hierarchy violations</li>
                <li>Press the same hotkey again on a header to remove formatting</li>
                <li>Press a different hotkey to change header level</li>
                <li>Whole-note embeds allow H1-H6 freely</li>
                <li>These hotkeys can be customized in Obsidian's Hotkeys settings</li>
            </ul>
            
            <p><strong>Date Format Examples:</strong></p>
            <ul>
                <li><code>YYYY-MM-DD</code> - 2024-03-15</li>
                <li><code>YYYY/MM/DD</code> - 2024/03/15</li>
                <li><code>DD MMM YYYY</code> - 15 Mar 2024</li>
                <li><code>dddd, MMMM Do YYYY</code> - Friday, March 15th 2024</li>
            </ul>
            
            <p><strong>Complete Example:</strong></p>
            <pre><code>\`\`\`sync
![[Daily Notes/{{date:YYYY-MM-DD}}|Today's Note]]
![[Daily Notes/{{date-1d:YYYY-MM-DD}}|Yesterday]]
![[Tasks#Inbox|My Tasks{height:300px}]]
![[Projects/{{title}}#Notes|Project Notes{title:false}]]
\`\`\`</code></pre>
            
            <p><strong>Tips:</strong></p>
            <ul>
                <li>Use aliases (text after <code>|</code>) with dynamic patterns for better display</li>
                <li>Per-embed options override global settings: <code>{height:400px,title:false}</code></li>
                <li>Use <code>collapse:true</code> to hide embed content by default (requires callout style)</li>
                <li>Section embeds are fully editable and changes sync immediately</li>
                <li>Press Tab/Shift+Tab to navigate between embeds</li>
                <li>Keyboard shortcuts work inside embeds when command interception is enabled</li>
                <li>Use lazy loading for better performance with many embeds</li>
                <li>Multiple embeds of the same note/section are allowed</li>
                <li>Header hierarchy enforcement maintains document structure in section embeds</li>
            </ul>
            
            <p><em>Note: Dynamic patterns are cached for 1 second to improve performance.</em></p>
        `;

        // Reset to defaults button
        containerEl.createEl('h3', { text: 'Reset' });
        new Setting(containerEl)
            .setName('Reset to defaults')
            .setDesc('Reset all settings to their default values')
            .addButton(button => button
                .setButtonText('Reset')
                .setWarning()
                .onClick(async () => {
                    if (confirm('Are you sure you want to reset all settings to defaults?')) {
                        Object.assign(this.plugin.settings, { ...this.plugin.DEFAULT_SETTINGS });
                        this.customFields.clear();
                        await this.plugin.saveSettings();
                        this.display();
                        new Notice('Settings reset to defaults');
                    }
                }));
    }

    addCssPresetSetting({
        containerEl,
        key,
        name,
        desc,
        presets,
        allowKeywords = [],
        customName,
        customDesc,
        placeholder
    }) {
        const rawValue = this.plugin.settings[key];
        const presetValues = presets.map(([value]) => value);
        const isCustom = this.customFields.has(key) || !presetValues.includes(rawValue);

        new Setting(containerEl)
            .setName(name)
            .setDesc(desc)
            .addDropdown(dropdown => {
                for (const [value, label] of presets) {
                    dropdown.addOption(value, label);
                }
                dropdown.addOption('custom', 'Custom');
                dropdown
                    .setValue(isCustom ? 'custom' : rawValue)
                    .onChange(async (value) => {
                        if (value !== 'custom') {
                            this.customFields.delete(key);
                            this.plugin.settings[key] = value;
                            await this.plugin.saveSettings();
                        } else {
                            this.customFields.add(key);
                        }
                        this.display();
                    });
            });

        if (isCustom) {
            new Setting(containerEl)
                .setName(customName)
                .setDesc(customDesc)
                .addText(text => {
                    text
                        .setPlaceholder(placeholder)
                        .setValue(String(rawValue ?? ''))
                        .onChange(async (value) => {
                            const normalized = this.normalizeCssValue(value, allowKeywords);
                            const valid = normalized !== null;
                            text.inputEl.toggleClass('sync-setting-invalid', !valid);
                            if (valid) {
                                this.plugin.settings[key] = normalized;
                                await this.plugin.saveSettings();
                            }
                        });

                    text.inputEl.addEventListener('blur', () => {
                        const raw = text.getValue();
                        const normalized = this.normalizeCssValue(raw, allowKeywords);
                        if (normalized === null) {
                            text.inputEl.addClass('sync-setting-invalid');
                            const keywordHint = allowKeywords.length > 0
                                ? `, or ${allowKeywords.map(k => `"${k}"`).join('/')}`
                                : '';
                            new Notice(`Invalid CSS value. Use units like px, em, rem, vh, vw, %, a bare pixel number${keywordHint}.`);
                        } else {
                            text.inputEl.removeClass('sync-setting-invalid');
                            if (normalized !== raw.trim()) {
                                text.setValue(normalized);
                            }
                        }
                    });
                });
        }
    }

    addMarkerDefaultSetting(containerEl) {
        const raw = this.plugin.settings.defaultMarker;
        const normalized = raw === false
            ? 'none'
            : (raw === true || raw === undefined ? '' : String(raw));
        const presetValues = ['', 'none', '-'];
        const isCustom = this.customFields.has('defaultMarker') || !presetValues.includes(normalized);

        new Setting(containerEl)
            .setName('List marker (marker)')
            .setDesc('Default for {marker}: control how list item bullets/numbers display in embeds. Override with {marker:true} to keep source markers.')
            .addDropdown(dropdown => dropdown
                .addOption('', 'Keep source marker')
                .addOption('none', 'Hide marker')
                .addOption('-', 'Standard bullet')
                .addOption('custom', 'Custom text')
                .setValue(isCustom ? 'custom' : normalized)
                .onChange(async (value) => {
                    if (value !== 'custom') {
                        this.customFields.delete('defaultMarker');
                        this.plugin.settings.defaultMarker = value;
                        await this.plugin.saveSettings();
                    } else {
                        this.customFields.add('defaultMarker');
                        if (presetValues.includes(normalized)) {
                            this.plugin.settings.defaultMarker = '';
                            await this.plugin.saveSettings();
                        }
                    }
                    this.display();
                }));

        if (isCustom) {
            new Setting(containerEl)
                .setName('Custom list marker text')
                .setDesc('Literal marker text to display before list items (e.g., 1., *, •). Leave blank to keep source markers.')
                .addText(text => text
                    .setPlaceholder('e.g., 1., *, •')
                    .setValue(presetValues.includes(normalized) ? '' : normalized)
                    .onChange(async (value) => {
                        this.plugin.settings.defaultMarker = value.trim();
                        await this.plugin.saveSettings();
                    }));
        }
    }

    normalizeCssValue(value, allowKeywords = []) {
        if (value === undefined || value === null) return null;
        const trimmed = String(value).trim();
        if (!trimmed) return null;
        if (allowKeywords.includes(trimmed)) return trimmed;
        if (/^\d+(\.\d+)?$/.test(trimmed)) return toCssLength(trimmed);
        if (/^\d+(\.\d+)?(px|em|rem|vh|vw|%)$/.test(trimmed)) return trimmed;
        return null;
    }

    validateCSSValue(value) {
        return this.normalizeCssValue(value, ['auto', 'none']) !== null;
    }
}

module.exports = SyncEmbedsSettingTab;
