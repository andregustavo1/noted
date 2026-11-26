// Three-way merge of a note's lines, for two devices that changed the same note from the same starting version
// (base): what each side changed is kept, so a box ticked on the phone and another ticked on the desktop both stay
// ticked. Where both sides changed the same stretch of lines, it's settled line by line (resolve), and a line both
// changed is merged inside (mergeChars): a box ticked on one side and a word added on the other both stay. Only where
// both changed the same part of a line does mine (the edit being saved now) win it. Lines both sides added at the
// same spot are all kept (theirs first).

// The hunks that turn a into b, as { from, to, lines }: a[from..to) is replaced by lines (an insertion when
// from === to). Longest common subsequence over the lines between the common head and tail.
const diff = (a, b) => {
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
    const n = x.length, m = y.length;
    // lcs[i][j]: common lines of x[i..] and y[j..]
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    const hunks = [];
    let i = 0, j = 0, open = null;
    const close = () => { if (open) { hunks.push(open); open = null; } };
    while (i < n || j < m) {
        if (i < n && j < m && x[i] === y[j]) { close(); i++; j++; continue; }
        open ??= { from: head + i, to: head + i, lines: [] };
        if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) { open.lines.push(y[j]); j++; }
        else { i++; open.to = head + i; }
    }
    close();
    return hunks;
};

// base[from..to) with one side's hunks (all inside that range) applied.
const apply = (base, from, to, hunks) => {
    const out = [];
    let pos = from;
    for (const h of hunks) { out.push(...base.slice(pos, h.from), ...h.lines); pos = h.to; }
    out.push(...base.slice(pos, to));
    return out;
};

// Three-way merge inside one line, for when both sides changed the same line: the same as for lines, over its
// characters. Changes to different parts of the line both stay (a box ticked on one device and a word added on the
// other), a change both made counts once, and text both added at the same spot is kept, theirs first. Null where the
// two changed the same characters differently (the caller lets mine win the line), and for a merge that would leave
// an HTML tag of the styled text (<b>, </i>...) broken.
const mergeChars = (base, mine, theirs) => {
    if (mine === theirs || theirs === base) return mine;
    if (mine === base) return theirs;
    const b = [...base], m = [...mine], t = [...theirs];
    if (b.length * Math.max(m.length, t.length) > 250000) return null; // a huge paragraph: not worth the table
    const tagged = [
        ...diff(b, m).map((h) => ({ ...h, side: "mine" })),
        ...diff(b, t).map((h) => ({ ...h, side: "theirs" })),
    ].sort((x, y) => x.from - y.from || x.to - y.to);
    const groups = [];
    for (const h of tagged) {
        const g = groups.at(-1);
        if (g && (h.from < g.to || h.from === g.from)) { g.hunks.push(h); g.to = Math.max(g.to, h.to); }
        else groups.push({ from: h.from, to: h.to, hunks: [h] });
    }
    const out = [];
    let pos = 0;
    for (const g of groups) {
        out.push(...b.slice(pos, g.from));
        const mh = g.hunks.filter((h) => h.side === "mine"), th = g.hunks.filter((h) => h.side === "theirs");
        if (!th.length) out.push(...apply(b, g.from, g.to, mh));
        else if (!mh.length) out.push(...apply(b, g.from, g.to, th));
        else if (mh.length === th.length && mh.every((h, k) => same(h, th[k]))) out.push(...apply(b, g.from, g.to, mh));
        else if (g.hunks.every((h) => h.from === h.to)) out.push(...th.flatMap((h) => h.lines), ...mh.flatMap((h) => h.lines));
        else return null;
        pos = g.to;
    }
    out.push(...b.slice(pos));
    const text = out.join("");
    if ((text.match(/</g) ?? []).length !== (text.match(/<\/?[a-z]+>/g) ?? []).length) return null;
    return text;
};

// How much of a base line a side's version of it kept (common start and end), 0..1: at half or more it counts as the
// same line edited, below that as the line replaced by another.
// Counted as the characters both have in the same order (a box ticked and a word added still keep most of the line);
// for very long lines, just the common start and end, with the box's state ignored.
// The line's prefix (indent, alignment, list marker; lines.js) is left out: two tasks share "- [ ] " and nothing else.
const MARKER = /^\t*(?:<[crj]> )?(?:- \[[ xX]\] |- |\d+\. |#{1,3} )?/;
const kept = (base, side) => {
    if (base === side) return 1;
    const b = base.replace(MARKER, ""), s = side.replace(MARKER, "");
    if (!b.length) return s.length ? 0 : 1;
    if (b.length * s.length > 40000) {
        const [x, y] = [b, s].map((v) => v.replace(/\[[ xX]\]/, "[ ]"));
        let p = 0;
        while (p < x.length && p < y.length && x[p] === y[p]) p++;
        let q = 0;
        while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
        return (p + q) / x.length;
    }
    let row = new Uint16Array(s.length + 1);
    for (let i = 1; i <= b.length; i++) {
        const next = new Uint16Array(s.length + 1);
        for (let j = 1; j <= s.length; j++) next[j] = b[i - 1] === s[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
        row = next;
    }
    return row[s.length] / b.length;
};
// One side's lines for a stretch of base lines, lined up with them: for each base line its version (or null when that
// side removed it), and the lines that side added before each base line (adds[i]; adds[n] after the last).
const align = (b, s) => {
    const n = b.length, m = s.length;
    const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    const sim = (i, j) => { const k = kept(b[i], s[j]); return k >= 0.5 ? 1 + k : 0; };
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
        const pair = sim(i, j);
        score[i][j] = Math.max(score[i + 1][j], score[i][j + 1], pair ? pair + score[i + 1][j + 1] : 0);
    }
    const versions = Array(n).fill(null), adds = Array.from({ length: n + 1 }, () => []);
    let i = 0, j = 0;
    while (i < n && j < m) {
        const pair = sim(i, j);
        if (pair && score[i][j] === pair + score[i + 1][j + 1]) { versions[i++] = s[j++]; }
        else if (score[i][j] === score[i + 1][j]) i++;
        else adds[i].push(s[j++]);
    }
    while (j < m) adds[n].push(s[j++]);
    return { versions, adds };
};
// Both sides changed the same stretch of base lines: settled line by line. A line both kept is merged inside
// (mergeChars, mine winning where they overlap); one removed on a side and left as it was on the other goes; removed
// on one and edited on the other, mine decides. Lines added at the same spot are all kept (theirs first), once when
// both added the same.
const resolve = (b, mineLines, theirsLines) => {
    const mine = align(b, mineLines), theirs = align(b, theirsLines);
    const out = [];
    // The same task added on both sides, maybe ticked on one (the same line typed into two copies of the note), is
    // one task, as mine has it.
    const task = (line) => line.replace(/^(\t*(?:<[crj]> )?- )\[[ xX]\] /, "$1[ ] ");
    const adds = (k) => {
        const m = mine.adds[k];
        out.push(...theirs.adds[k].filter((line) => !m.some((own) => task(own) === task(line))), ...m);
    };
    b.forEach((line, k) => {
        adds(k);
        const m = mine.versions[k], t = theirs.versions[k];
        if (m !== null && t !== null) out.push(mergeChars(line, m, t) ?? m);
        // Removed by mine: gone, even if theirs edited it. Removed by theirs: gone, unless mine edited it.
        else if (m !== null && m !== line) out.push(m);
    });
    adds(b.length);
    return out;
};

const same = (a, b) => a.from === b.from && a.to === b.to && a.lines.join("\n") === b.lines.join("\n");

export const mergeLines = (baseText, mineText, theirsText) => {
    if (mineText === theirsText || theirsText === baseText) return mineText;
    if (mineText === baseText) return theirsText;
    const base = baseText.split("\n");
    const tagged = [
        ...diff(base, mineText.split("\n")).map((h) => ({ ...h, side: "mine" })),
        ...diff(base, theirsText.split("\n")).map((h) => ({ ...h, side: "theirs" })),
    ].sort((a, b) => a.from - b.from || a.to - b.to);
    // Hunks that touch the same base lines (or insert at the same spot) are settled together.
    const groups = [];
    for (const h of tagged) {
        const g = groups.at(-1);
        if (g && (h.from < g.to || h.from === g.from)) { g.hunks.push(h); g.to = Math.max(g.to, h.to); }
        else groups.push({ from: h.from, to: h.to, hunks: [h] });
    }
    const out = [];
    let pos = 0;
    for (const g of groups) {
        out.push(...base.slice(pos, g.from));
        const mine = g.hunks.filter((h) => h.side === "mine"), theirs = g.hunks.filter((h) => h.side === "theirs");
        if (!theirs.length) out.push(...apply(base, g.from, g.to, mine));
        else if (!mine.length) out.push(...apply(base, g.from, g.to, theirs));
        else if (mine.length === theirs.length && mine.every((h, k) => same(h, theirs[k]))) out.push(...apply(base, g.from, g.to, mine));
        else out.push(...resolve(base.slice(g.from, g.to), apply(base, g.from, g.to, mine), apply(base, g.from, g.to, theirs)));
        pos = g.to;
    }
    out.push(...base.slice(pos));
    return out.join("\n");
};
