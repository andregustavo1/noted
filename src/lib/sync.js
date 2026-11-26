import { supabase } from "./supabase";
import { deleteNote, fetchNote, updateNote, updateNoteIf, upsertNote } from "./notes";
import { mergeLines } from "./merge";
import { createCategory, deleteCategory, renameCategory } from "./categories";
import { saveSettings } from "./settings";
import { readQueue, rebaseOp, removeOp, writeQueue } from "./queue";

// Sends the queued changes (queue.js) to Supabase.

// A failure the connection explains: the op stays queued and goes out again later. Anything else (the row is
// gone, a duplicate category name) is final: the op is dropped and reported.
// A 401 counts as the connection's: supabase-js refreshes an expired token by itself on the next request.
export const isNetworkError = (error) =>
    !navigator.onLine ||
    error?.name === "TypeError" ||
    error?.name === "AuthRetryableFetchError" ||
    /^(TypeError|FetchError|AbortError)/.test(error?.message ?? "") ||
    error?.status === 0 ||
    [401, 408, 429, 502, 503, 504].includes(error?.status) ||
    error?.code === "PGRST301";

// The newest version of each note this device has had from the server (its updated_at, which the server's trigger
// moves on every text change). An older copy turning up later is stale: above all the realtime echo of this device's
// own earlier save, which can arrive after a later save was already confirmed (a slow socket on the phone). Taking
// it put the editor back to that older text for a few seconds, undoing what was typed since, and anything typed in
// that window was merged against the wrong version.
const newest = new Map();
// updated_at as microseconds since the epoch. PostgREST and realtime spell timestamps a little differently
// ("T" or space, "+00:00" or "+00", 3 or 6 decimals), and Date.parse drops anything past milliseconds.
const stamp = (value) => {
    const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d(?::?\d\d)?)?$/.exec(value ?? "");
    if (!m) return NaN;
    const zone = !m[4] || m[4] === "Z" ? "Z" : m[4].length === 3 ? `${m[4]}:00` : m[4].replace(/^([+-]\d\d)(\d\d)$/, "$1:$2");
    return Date.parse(`${m[1]}T${m[2]}${zone}`) * 1000 + Number((m[3] ?? "").padEnd(6, "0").slice(0, 6));
};
// Records a row the server sent (a save's answer, a fetch, a realtime event).
export const noteSeen = (row) => {
    const t = stamp(row?.updated_at);
    if (row?.id && t > (newest.get(row.id) ?? -Infinity)) newest.set(row.id, t);
};
// A row older than a version of the same note already had from the server. Unknown or unreadable stamps aren't stale.
export const isStale = (row) => stamp(row?.updated_at) < (newest.get(row?.id) ?? -Infinity);

// A note's text saved over the version it was based on (op.base: the note as this device last had it from the server,
// before the change). If another device saved in between, the server's version is fetched and the lines merged
// (merge.js): each side's changes are kept instead of this device's copy replacing the whole note. Retried a few
// times against a busy note, then saved plainly. Ops queued before this existed have no base and save plainly.
const saveMerged = async (id, fields, base) => {
    for (let attempt = 0; attempt < 3; attempt++) {
        const row = await updateNoteIf(id, fields, base.updated_at);
        if (row) return row;
        const server = await fetchNote(id);
        if (!server) return null; // deleted on another device
        noteSeen(server);
        fields = { ...fields };
        if (fields.content !== undefined) fields.content = mergeLines(base.content, fields.content, server.content);
        // A title only this device changed is kept; one only the other changed is taken.
        if (fields.title !== undefined && fields.title === base.title) fields.title = server.title;
        base = server;
    }
    return updateNote(id, fields);
};

const send = (op) => {
    switch (op.type) {
        case "note": {
            // Timestamps are the server's (its trigger moves updated_at on content changes); the device only mirrors them.
            // eslint-disable-next-line no-unused-vars
            const { created_at, updated_at, id, ...fields } = op.changes;
            if (op.create) return upsertNote({ id: op.id, ...fields });
            const text = fields.content !== undefined || fields.title !== undefined;
            return text && op.base ? saveMerged(op.id, fields, op.base) : updateNote(op.id, fields);
        }
        case "deleteNote":
            return deleteNote(op.id);
        case "createCategory":
            return createCategory(op.category);
        case "renameCategory":
            return renameCategory(op.id, op.from, op.to);
        case "deleteCategory":
            return deleteCategory(op.id, op.name);
        case "settings":
            return saveSettings(op.settings);
        default:
            return Promise.resolve(null);
    }
};

// Ops sent in the last minute, so a fetch that was already in flight when one landed can still lay it over its
// (older) result.
const recent = [];
const remember = (userId, op) => {
    const cutoff = Date.now() - 60000;
    while (recent.length && recent[0].at < cutoff) recent.shift();
    recent.push({ userId, op, at: Date.now() });
};
export const flushedSince = (userId, time) => recent.filter((r) => r.userId === userId && r.at >= time).map((r) => r.op);

// One pass over the queue, each op sent once, in order, stopping at the first network failure. Resolves with the
// server rows of the notes it saved (only where nothing newer is queued for them), the ops it dropped, how many
// are still queued and whether the network cut the pass short.
export const flush = async (userId) => {
    const saved = [], dropped = [];
    const remaining = () => readQueue(userId).length;
    if (!remaining()) return { saved, dropped, remaining: 0, offline: false };
    if (!navigator.onLine) return { saved, dropped, remaining: remaining(), offline: true };
    // Without a session (offline with an expired token) requests would go out as the anonymous role and fail for
    // the wrong reason; with another account's session this queue isn't ours to send.
    const { data } = await supabase.auth.getSession();
    if (data.session?.user?.id !== userId) return { saved, dropped, remaining: remaining(), offline: true };
    for (const op of readQueue(userId)) {
        try {
            const result = await send(op);
            let queue = removeOp(readQueue(userId), op);
            if (op.type === "note" && result) {
                noteSeen(result);
                queue = rebaseOp(queue, op, result, mergeLines);
            }
            writeQueue(userId, queue);
            remember(userId, op);
            if (op.type === "note" && result) {
                // The note as it now stands: the saved row, with whatever is still queued for it laid over.
                const still = queue.find((q) => q.type === "note" && q.id === op.id);
                if (!still) saved.push(result);
                // The server's answer has another device's lines merged in (saveMerged): show them under what's queued.
                else if (op.changes.content !== undefined && result.content !== op.changes.content) saved.push({ ...result, ...still.changes });
            }
        } catch (error) {
            console.error(error);
            if (isNetworkError(error)) return { saved, dropped, remaining: remaining(), offline: true };
            dropped.push({ op, error });
            writeQueue(userId, removeOp(readQueue(userId), op));
        }
    }
    return { saved, dropped, remaining: remaining(), offline: false };
};
