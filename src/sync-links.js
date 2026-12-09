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

/**
 * Every inline sync link in `text`, in document order.
 * @returns {{ from: number, to: number, raw: string, inner: string, isEmbed: boolean }[]}
 */
function findSyncLinks(text) {
    const out = [];
    if (!text || !text.includes('sync-embed')) return out;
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

/** The ```sync line form of a link body — what EmbedManager.processEmbed expects. */
function toEmbedLine(inner) {
    return `![[${String(inner).trim()}]]`;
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
    findSyncLinks,
    isSyncLinkInner,
    optionsOfInner,
    parseOptionBody,
    toEmbedLine,
    occurrencesBefore,
    toCssLength
};
