/**
 * Inline sync links — any wikilink, anywhere in a note, whose trailing {options}
 * carry `sync-embed:true`:
 *
 *     ![[Note{sync-embed:true}]]
 *     [[Note#Heading|Alias{sync-embed:true,height:300px}]]
 *
 * renders as a sync embed, exactly as if it were written inside a ```sync block.
 * The option syntax is the one EmbedManager.parseEmbedOptions reads.
 */

// [[...]] / ![[...]] whose body ends in a {...} option group. Whether that group
// actually says sync-embed:true is checked separately (isSyncLinkInner), so the
// pattern stays simple. The body may contain dynamic patterns ({{date:...}}).
const LINK_PATTERN = /(!?)\[\[([^\[\]\n]*\{[^{}\[\]\n]*\}\s*)\]\]/g;
const ANY_LINK_PATTERN = /(!?)\[\[([^\[\]\n]+)\]\]/g;

/** Parse a `{a:b,c:d}` body the same way EmbedManager.parseEmbedOptions does. */
function parseOptionBody(body) {
    const options = {};
    for (const pair of body.split(',')) {
        const separator = pair.indexOf(':');
        if (separator === -1) continue;
        const key = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        if (!key) continue;
        if (value === 'true') options[key] = true;
        else if (value === 'false') options[key] = false;
        else options[key] = value;
    }
    return options;
}

/** Options of a link body (`Note#H|Alias{a:b}`), or {} when it has none. */
function optionsOfInner(inner) {
    const match = String(inner).trim().match(/\{([^}]+)\}$/);
    return match ? parseOptionBody(match[1]) : {};
}

function isSyncLinkInner(inner) {
    return optionsOfInner(inner)['sync-embed'] === true;
}

/** Normalize table-escaped alias pipes (`\|` → `|`) in a wikilink body. */
function normalizeLinkInner(inner) {
    return String(inner).trim().replace(/\\\|/g, '|');
}

/** Strip a trailing `{key:value,...}` group from a link body, preserving `{{date:...}}`. */
function stripOptionsFromInner(inner) {
    return String(inner).trim().replace(/\{[^{}\[\]\n]*\}\s*$/, '').trim();
}

/** Split a link body into target note path, optional section/block, alias, and dynamic flag. */
function extractLinkTarget(inner) {
    const stripped = normalizeLinkInner(stripOptionsFromInner(inner));
    const pipeIndex = stripped.indexOf('|');
    const rawTarget = (pipeIndex === -1 ? stripped : stripped.slice(0, pipeIndex)).trim();
    const alias = pipeIndex === -1 ? null : (stripped.slice(pipeIndex + 1).trim() || null);
    const hasDynamicPattern = /\{\{(date|time|title)/.test(rawTarget);
    const hashIndex = rawTarget.indexOf('#');
    const notePath = (hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex)).trim();
    const section = hashIndex === -1 ? null : (rawTarget.slice(hashIndex + 1).trim() || null);
    return { notePath, section, alias, hasDynamicPattern };
}

/**
 * Return true when an embed body targets a markdown note (or dynamic/same-note target)
 * that Sync Embeds can host, excluding attachments, canvases, missing notes, and Excalidraw.
 */
function isEmbeddableMarkdownTarget(inner, app, sourcePath = '') {
    const { notePath, hasDynamicPattern } = extractLinkTarget(inner);
    if (hasDynamicPattern) return true;
    if (!notePath) return Boolean(sourcePath && sourcePath.endsWith('.md'));
    if (!app?.metadataCache) return false;

    const file = app.metadataCache.getFirstLinkpathDest(notePath, sourcePath || '');
    if (!file || file.extension !== 'md') return false;
    if (file.name.toLowerCase().endsWith('.excalidraw.md')) return false;
    if (app.metadataCache.getFileCache(file)?.frontmatter?.['excalidraw-plugin']) return false;
    return true;
}

/**
 * Every inline sync link in `text`, in document order.
 * @returns {{ from: number, to: number, raw: string, inner: string, isEmbed: boolean }[]}
 */
function findSyncLinks(text, { defaultSyncEmbed = false, app = null, sourcePath = '' } = {}) {
    const out = [];
    if (!text || !text.includes('[[')) return out;

    if (!defaultSyncEmbed) {
        if (!text.includes('sync-embed')) return out;
        LINK_PATTERN.lastIndex = 0;
        let match;
        while ((match = LINK_PATTERN.exec(text)) !== null) {
            if (!isSyncLinkInner(match[2])) continue;
            out.push({
                from: match.index,
                to: match.index + match[0].length,
                raw: match[0],
                inner: match[2].trim(),
                isEmbed: match[1] === '!'
            });
        }
        return out;
    }

    ANY_LINK_PATTERN.lastIndex = 0;
    let match;
    while ((match = ANY_LINK_PATTERN.exec(text)) !== null) {
        const isEmbed = match[1] === '!';
        const inner = match[2].trim();
        const explicit = optionsOfInner(inner)['sync-embed'];

        if (explicit === false) continue;
        if (explicit !== true) {
            if (!isEmbed) continue;
            if (app && !isEmbeddableMarkdownTarget(inner, app, sourcePath)) continue;
        }

        out.push({
            from: match.index,
            to: match.index + match[0].length,
            raw: match[0],
            inner,
            isEmbed
        });
    }
    return out;
}

/**
 * Embedded links (`![[...]]`) that explicitly opt out of inline syncing via `{sync-embed:false}`.
 * @returns {{ from: number, to: number, raw: string, inner: string, cleanInner: string }[]}
 */
function findOptOutEmbeds(text) {
    const out = [];
    if (!text || !text.includes('sync-embed')) return out;
    LINK_PATTERN.lastIndex = 0;
    let match;
    while ((match = LINK_PATTERN.exec(text)) !== null) {
        if (match[1] !== '!') continue;
        const inner = match[2].trim();
        if (optionsOfInner(inner)['sync-embed'] !== false) continue;
        out.push({
            from: match.index,
            to: match.index + match[0].length,
            raw: match[0],
            inner,
            cleanInner: normalizeLinkInner(stripOptionsFromInner(inner))
        });
    }
    return out;
}

/** The ```sync line form of a link body — what EmbedManager.processEmbed expects. */
function toEmbedLine(inner) {
    return `![[${normalizeLinkInner(inner)}]]`;
}

/**
 * How many times `raw` occurs in `text` before offset `before` — the ordinal that
 * keeps repeated identical links' fold state apart (see FoldState.keyFor).
 */
function occurrencesBefore(text, raw, before) {
    let count = 0;
    let index = text.indexOf(raw);
    while (index !== -1 && index < before) {
        count++;
        index = text.indexOf(raw, index + raw.length);
    }
    return count;
}

/** `400` → `400px`; any other CSS length passes through. */
function toCssLength(value) {
    if (value === undefined || value === null || value === true || value === false) return null;
    const text = String(value).trim();
    if (!text) return null;
    return /^\d+(\.\d+)?$/.test(text) ? `${text}px` : text;
}

module.exports = {
    LINK_PATTERN,
    ANY_LINK_PATTERN,
    findSyncLinks,
    findOptOutEmbeds,
    isSyncLinkInner,
    optionsOfInner,
    parseOptionBody,
    stripOptionsFromInner,
    normalizeLinkInner,
    extractLinkTarget,
    isEmbeddableMarkdownTarget,
    toEmbedLine,
    occurrencesBefore,
    toCssLength
};
