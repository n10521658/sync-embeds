/**
 * "Promote embed titles to headings".
 *
 * A `{seamless:true,title:true}` embed asks the plugin to render the note's title
 * as embed chrome — which reads fine, but the title is invisible to outlines,
 * folding and search because it only exists in the DOM. This rewrites those
 * embeds so the title is a real heading in the host note instead:
 *
 *     ```sync                              # Wikilink
 *     ![[Wikilink{seamless:true,           ```sync
 *                 title:true}]]      -->   ![[Wikilink{seamless:true,title:false}]]
 *     ```                                  ```
 *
 * `title:false` (rather than dropping the option) is deliberate: without it a
 * non-seamless embed would fall back to the `showInlineTitle` setting and render
 * the title a second time under the new heading.
 */

// An opening fence for a sync block: ``` or ~~~ (3+), info string exactly `sync`.
const FENCE_OPEN = /^(\s*)(`{3,}|~{3,})[ \t]*sync[ \t]*$/;

const EMBED_LINE = /^!\[\[([^\]]+)\]\]$/;

/**
 * Does this embed line carry both {seamless:true} and {title:true}?
 * Mirrors EmbedManager.parseEmbedOptions' brace syntax.
 */
function isTitledSeamless(line) {
    const optionsMatch = line.match(/\{([^}]+)\}\]\]$/);
    if (!optionsMatch) return false;

    let seamless = false;
    let title = false;
    for (const pair of optionsMatch[1].split(',')) {
        const separator = pair.indexOf(':');
        if (separator === -1) continue;
        const key = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        if (key === 'seamless' && value === 'true') seamless = true;
        if (key === 'title' && value === 'true') title = true;
    }
    return seamless && title;
}

/** Flip only the `title:true` pair, leaving every other option untouched. */
function disableTitleOption(line) {
    return line.replace(/\{([^}]+)\}\]\]$/, (whole, body) => {
        const rewritten = body
            .split(',')
            .map((pair) => {
                const separator = pair.indexOf(':');
                if (separator === -1) return pair;
                if (pair.slice(0, separator).trim() !== 'title') return pair;
                return pair.slice(0, separator + 1) + pair.slice(separator + 1).replace('true', 'false');
            })
            .join(',');
        return `{${rewritten}}]]`;
    });
}

/**
 * The heading text for an embed line — the same string the rendered header would
 * have shown (see EmbedManager: alias wins, then `Note > Section`, then basename).
 */
function headingTextFor(line, app, sourcePath) {
    const inner = line.replace(/\{[^}]+\}\]\]$/, ']]').match(/!\[\[([^\]|]+?)(?:\\?\|([^\]]*))?\]\]/);
    if (!inner) return null;

    const alias = inner[2]?.replace(/\\\|/g, '|').trim();
    if (alias) return alias;

    const linkPath = inner[1].split('|')[0].trim();
    const notePath = linkPath.split('#')[0] || sourcePath;
    const section = linkPath.includes('#') ? linkPath.substring(linkPath.indexOf('#') + 1) : null;

    // Unresolved links (including dynamic {{date:...}} paths, which are only
    // resolvable at render time) fall back to the literal link text.
    const file = app.metadataCache.getFirstLinkpathDest(notePath, sourcePath);
    const base = file ? file.basename : notePath.split('/').pop();

    return section ? `${base} > ${section}` : base;
}

/**
 * Rewrite every qualifying embed in `content`.
 *
 * A sync block holding several embeds is split: each promoted embed gets its own
 * heading and its own fence, and any embeds that did not qualify stay together in
 * a fence of their own, in their original order.
 *
 * @returns {{ content: string, count: number }}
 */
function promoteTitles(content, app, sourcePath) {
    const lines = content.split('\n');
    const out = [];
    let count = 0;

    for (let i = 0; i < lines.length; i++) {
        const open = lines[i].match(FENCE_OPEN);
        if (!open) {
            out.push(lines[i]);
            continue;
        }

        const [, indent, marker] = open;
        const closer = new RegExp(`^\\s*${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`);

        // Collect the fence body; bail out unchanged if it is never closed.
        const body = [];
        let end = -1;
        for (let j = i + 1; j < lines.length; j++) {
            if (closer.test(lines[j])) { end = j; break; }
            body.push(lines[j]);
        }
        if (end === -1) {
            out.push(lines[i]);
            continue;
        }

        const promotable = body.filter((line) => {
            const trimmed = line.trim();
            return EMBED_LINE.test(trimmed) && isTitledSeamless(trimmed);
        });

        if (promotable.length === 0) {
            out.push(...lines.slice(i, end + 1));
            i = end;
            continue;
        }

        const kept = [];
        const flushKept = () => {
            if (kept.length === 0) return;
            out.push(`${indent}${marker}sync`, ...kept, `${indent}${marker}`);
            kept.length = 0;
        };

        for (const line of body) {
            const trimmed = line.trim();
            if (!(EMBED_LINE.test(trimmed) && isTitledSeamless(trimmed))) {
                kept.push(line);
                continue;
            }

            flushKept();
            const heading = headingTextFor(trimmed, app, sourcePath);
            const leading = line.slice(0, line.length - line.trimStart().length);
            out.push(`${indent}# ${heading}`);
            out.push(`${indent}${marker}sync`, `${leading}${disableTitleOption(trimmed)}`, `${indent}${marker}`);
            count++;
        }
        flushKept();

        i = end;
    }

    return { content: out.join('\n'), count };
}

module.exports = { promoteTitles };
