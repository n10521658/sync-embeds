
<div align="center">

# ✨ Sync Embeds for Obsidian

### The missing Notion-style synced block for Obsidian.

[![Obsidian Plugin](https://img.shields.io/badge/Available_in-Community_Store-7A367A?style=for-the-badge&logo=obsidian)](#installation)
[![GitHub release (latest by date)](https://img.shields.io/github/v/release/uthvah/sync-embeds?style=for-the-badge)](https://github.com/uthvah/sync-embeds/releases/latest)
[![MIT License](https://img.shields.io/github/license/uthvah/sync-embeds?style=for-the-badge)](https://github.com/uthvah/sync-embeds/blob/main/LICENSE)

</div>

---

**Sync Embeds** transforms standard Obsidian transclusions into live, editable, two-way synced blocks. Edit any note (or specific header section) directly from where you embed it, without ever needing to open the source file.

Trusted by over 15,000 users, it's designed to feel seamless, stable, and completely native to the Obsidian experience.

https://github.com/user-attachments/assets/68d20937-b4a0-4790-9aa8-34f670e42893

> *Edit any embed, anywhere, and have it instantly save to the original note.*

---

## Core Features

- 🔄 **Live "Two-Way Syncing"** — Edit an embed and see the changes reflected in the source note instantly. No "saving," no lag, no context switching.
- ⌨️ **Full Keyboard Shortcut Support** — The #1 limitation of native embeds is solved. Use all your familiar hotkeys for checkboxes (`Ctrl/Cmd+L`), formatting (`Ctrl/Cmd+B/I`), lists, and headers, directly within an embed.
- 🎯 **Section & Header Embeds** — Isolate and edit just a single section from a note using the standard `![[My Note#My Header]]` syntax. Perfect for managing active tasks from a central dashboard.
- 🧩 **Block Embeds** — Target a single block with `![[My Note#^blockid]]`. Works with paragraphs, list items (children included), tables, callouts and code blocks.
- 🪞 **Same-Note Embeds** — Surface a section or block of the *current* note elsewhere in it with `![[#My Header]]` or `![[#^blockid]]`, with recursion guarded automatically.
- 🚀 **Dynamic Patterns (For Daily Notes)** — Create embeds that automatically update based on dates or note titles (e.g., `{{date}}`). 
- 🎨 **Smart Header Management** — Section embeds intelligently enforce header hierarchy to prevent your markdown structure from breaking.
- 🎭 **Custom Display Names** — Show friendly aliases instead of raw file paths for cleaner, more readable page elements.
- 🔗 **Rename-Safe Links** — Rename or move a note and your sync embeds follow it, just like ordinary links.

---

## How it Works

Instead of just rendering a read-only preview, Sync Embeds creates a hidden, fully functional editor pane for the source note. It then seamlessly "re-parents" the visual part of that editor directly into your current document. 

This means you are interacting with a *real* editor instance. When editing a specific section, an intelligent viewport system restricts editing to only the target header while maintaining full synchronization with the source file.

---

## Installation

### From Community Plugins (Recommended)

Sync Embeds is officially available in the Obsidian Community Store!

1. Open Obsidian **Settings** → **Community Plugins**.
2. Click **Browse** and search for `Sync Embeds`.
3. Click **Install**, then **Enable**.

### Manual Installation (GitHub)
1. Go to the [latest release](https://github.com/uthvah/sync-embeds/releases/latest).
2. Download `main.js`, `manifest.json`, and `styles.css`.
3. In your Obsidian vault, navigate to `.obsidian/plugins/`.
4. Create a new folder named `sync-embeds` and paste the downloaded files inside.
5. Restart Obsidian, then enable the plugin under **Settings** → **Community plugins**.

---

## Usage

Using Sync Embeds is simple. Wrap your standard embed syntax inside a `sync` code block.

### Basic Synced Block

````markdown
```sync
![[My Note To Edit]]
```
````

### Inline Sync Links (no code block)

Any wikilink anywhere in a note becomes a sync embed when its options include `sync-embed:true` —
no ```` ```sync ```` block needed. It works in reading view, live preview (put the cursor on the
link to edit its source), canvas cards and markdown-rendered canvas edge labels. All the options
below apply.

```markdown
![[My Note To Edit{sync-embed:true}]]
Some text [[Project Alpha#Active Tasks|Tasks{sync-embed:true,title:false}]] more text
```

### Canvas Edge Labels — `{width:n,height:m}`

Inside a canvas edge label (rendered as markdown, e.g. by Advanced Canvas' markdown edge labels),
`width` and `height` size the embed's box; bare numbers are pixels and the box scrolls when the
content is larger (default width 400px, height fits the content):

```markdown
![[Usages#Shared values|Shared values{sync-embed:true,width:640,height:360}]]
```

Clicks, scrolling and typing inside the embed stay in the embed (they don't select the edge or
start label editing); Ctrl/Cmd+wheel still zooms the canvas. Edit the label text itself via the
edge's right-click menu ▸ Edit label.

### Embed a Specific Section

Isolate and edit a specific header:

````markdown
```sync
![[Project Alpha#Active Tasks]]
```
````

### Dynamic Patterns (Automations)

Create embeds that automatically adapt to the current context. Perfect for templating!

````markdown
```sync
![[Daily/{{date:YYYY-MM-DD}}|Today's Note]]
![[Tasks#{{date-7d:YYYY-MM-DD}}|Last Week's Tasks]]
![[Projects/{{title}}#Notes|Project Notes]]
```
````

**Available dynamic variables:**
- `{{date:FORMAT}}` — Current date (e.g., `YYYY-MM-DD`, `DD MMM YYYY`)
- `{{date±Xu:FORMAT}}` — Date offsets: `d` (days), `w` (weeks), `m` (months), `y` (years)
- `{{time:FORMAT}}` — Current time (e.g., `HH:mm`, `hh:mm A`)
- `{{title}}` — Current note's title

### Custom Options

Configure vault-wide defaults for every option under **Settings → Sync Embeds → Default Embed Flags**. Out of the box, `seamless` defaults to `true` and `block-ids` defaults to `false`; any option written inside curly braces before the closing `]]` overrides the configured default for that embed — with or without an alias:

````markdown
```sync
![[Long Note|Compact View{height:300px}]]
![[Reference|Full Height{maxHeight:none,title:false}]]
![[Note#Header{seamless:false,marker:1.}]]
```
````

**Available options:**
- `sync-embed` — `true` turns a wikilink outside a sync block into a sync embed; when enabled as the default in settings, standard `![[Note]]` markdown embeds render as live sync embeds unless overridden with `sync-embed:false`
- `height` — Set fixed height (e.g., `400px`, `60vh`; a bare number is pixels)
- `width` — Canvas edge labels only: width of the embed's box (a bare number is pixels)
- `maxHeight` — Set maximum height before scrolling
- `title` — Show/hide title (`true` or `false`)
- `callout` — Force callout style with a sticky, foldable header (`true` or `false`)
- `collapse` — Start collapsed (requires callout style; `true` or `false`)
- `box` — `false` drops the bounding box but keeps the padding (`true` or `false`)
- `seamless` — `true` (default) dissolves the block entirely: no box, no padding, no vertical offset, so the embedded text sits in the note as if it were typed there. Also hides the title unless you pass `title:true` or set "Show title" to "Always show". Pass `seamless:false` to restore the container.
- `marker` — Restyle an embedded list item's bullet (see below; pass `marker:true` to keep the source marker when a default marker is set)
- `marker-indent` — Re-nest the embed's list lines by a whole number of list levels (`1`, `-1`, `0`)
- `block-ids` — Show or hide trailing `^blockid` tags in the embed (`false` by default; pass `block-ids:true` to reveal them)
- `readingMode` — `true` opens the host note in reading mode, returning to live preview when you leave it. If embeds in the same note disagree, `true` wins over `false`. Notes without this option follow the "Open notes in reading mode" setting.

`box` and `seamless` restyle the sync block as a whole, so they only take effect when every embed in the block sets them (either explicitly or via defaults).

### Seamless Blocks

Make an embed indistinguishable from the surrounding note:

````markdown
```sync
![[Project Alpha#Active Tasks{seamless:true}]]
```
````

### List Markers

When you embed a single list item by block reference, `marker` controls what stands in for its bullet — handy for weaving an embedded item into a list in the host note:

````markdown
```sync
![[Tasks#^step-one{seamless:true,marker:1.}]]
![[Tasks#^step-two{seamless:true,marker:-}]]
![[Tasks#^step-three{seamless:true,marker:false}]]
```
````

- `marker:1.` (or any other text) — replaces the bullet with that literal text, styled like a native list number
- `marker:-` (or `*`, `+`, `bullet`) — replaces it with a normal bullet
- `marker:false` (or `none`) — strips the bullet entirely

> *Marker options restyle every list line in the embed, so they suit single-item block embeds rather than sections containing whole lists.*

### Marker Indent

`marker-indent` shifts every list line in the embed by a whole number of list levels, so an item
lifted out of a deeply nested list can sit flush with the host note's list:

````markdown
```sync
![[Tasks#^nested-item{seamless:true,marker-indent:-1}]]
![[Tasks#^top-item{seamless:true,marker-indent:1}]]
```
````

- `marker-indent:-1` moves the markers one level out, `marker-indent:1` one level in
- The top level is the floor — lines already there stay put, so an over-negative value simply
  flattens the list rather than pulling text off the edge
- An embed with no list markers in it is left alone

### Hiding Block IDs

A block embed carries the `^blockid` that tags it in the source. By default, block IDs are hidden (`block-ids:false`). To show or hide them per embed:

````markdown
```sync
![[Tasks#^step-one{block-ids:false}]]
![[Tasks#^step-two{block-ids:true}]]
```
````

The id is only hidden, never removed — the source note keeps it, so the block reference still
resolves. Change the vault-wide default under **Settings → Sync Embeds → Default Embed Flags**.

---

## Renaming & Moving Notes

Obsidian's built-in link updating skips anything inside a code block, so a `sync` block would
normally be left pointing at a note that no longer exists — and it can't resolve an inline
`[[Note{sync-embed:true}]]` link at all. Sync Embeds handles this itself: rename
or move a note (or a whole folder) and every embed link inside every `sync` block, plus every inline
sync link in notes and in canvases (edge labels and text cards), is rewritten to
match, preserving the section, block reference, alias, and options exactly as you wrote them.

- Shorthand links (`![[Note]]`) stay shorthand, unless the new name collides with another note — then
  the full path is used so the embed still resolves to the right file.
- Full-path links (`![[Folder/Note]]`) are rewritten to the new path.
- Dynamic patterns (`![[Daily/{{date:YYYY-MM-DD}}]]`) are left alone; they resolve at render time.
- A link that still resolves to some other note of the same name is left alone rather than redirected.

Turn this off with **Settings → Sync Embeds → Behavior → Update links on rename**.

---

## Use Cases & Inspiration

### 1. The Daily Note Dashboard
Keep your daily note clean while managing recurring items:
````markdown
```sync
![[Daily/{{date:YYYY-MM-DD}}|📅 Today]]
![[Daily/{{date-1d:YYYY-MM-DD}}|Yesterday]]
![[Master Tasks#{{date:YYYY-MM-DD}}|Today's Tasks]]
```
````

### 2. The Project Overview
View and edit different parts of a large project from a single pane:
````markdown
```sync
![[Projects/{{title}}#Overview|Summary{height:300px}]]
![[Projects/{{title}}#Tasks|Active Tasks]]
![[Projects/{{title}}#Notes|Latest Notes]]
```
````

---

## Contributing & Feedback

This plugin was built with and for the community. If you find a bug, have a feature idea, or want to contribute, please feel free to open an issue or submit a pull request!

- **Issues & Bug Reports:** [GitHub Issues](https://github.com/uthvah/sync-embeds/issues)
- **Feature Requests:** [GitHub Discussions](https://github.com/uthvah/sync-embeds/discussions)

---

<div align="center">

### Support Development

Sync Embeds is provided entirely for free. If this plugin has improved your workflow or saved you time, consider supporting its continued development! 

<a href="https://ko-fi.com/uthvah" target="_blank"><img src="https://cdn.ko-fi.com/cdn/kofi3.png?v=3" alt="Buy Me A Coffee" height="35" width="130"></a>

**Leave a ⭐ on the repository, if you like!!**

</div>
