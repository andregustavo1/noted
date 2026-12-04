import { supabase, unwrap } from "./supabase";
import { t } from "./i18n";
import { parseLine } from "./lines";
import { plain } from "./richtext";

// Task reminders arrive as Web Push (supabase/functions/send-reminders). iOS only offers it to the home-screen app,
// and it needs the service worker, which only production builds register (main.jsx).
const KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY;

const registration = async () => ("serviceWorker" in navigator ? navigator.serviceWorker.getRegistration() : undefined);

export const pushSupported = () => "PushManager" in window && "Notification" in window && Boolean(KEY);

// true when this device will get reminders.
export const pushEnabled = async () =>
    pushSupported() && Notification.permission === "granted" && Boolean(await (await registration())?.pushManager.getSubscription());

const toBytes = (base64url) => Uint8Array.from(atob(base64url.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// Call straight from a tap: iOS only shows the permission prompt for one. false when permission was refused.
export const enablePush = async () => {
    if ((await Notification.requestPermission()) !== "granted") return false;
    const reg = await registration();
    if (!reg) throw new Error(t("Notificações só funcionam no app instalado (versão publicada)."));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(KEY) });
    const { endpoint, keys } = sub.toJSON();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    unwrap(await supabase.from("push_subscriptions").upsert({ endpoint, p256dh: keys.p256dh, auth: keys.auth, tz }));
    return true;
};

export const disablePush = async () => {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (!sub) return;
    unwrap(await supabase.from("push_subscriptions").delete().eq("endpoint", sub.endpoint));
    await sub.unsubscribe();
};

// A task's text as the push carries it (schema.sql strips the tags, send-reminders sends it as task), spaces evened out
// on both sides so a nbsp typed in the editor still matches.
const taskText = (text) => text.replace(/\s+/g, " ").trim();

// Closes the reminder notifications whose task is no longer waiting: ticked, rescheduled (a repeating one ticked moves
// to its next date) or removed. Runs on every change to the notes, so ticking in the app clears it within a save, and
// a tick on another device clears it once this one gets the change. A notification for a note this device doesn't
// have yet is left alone.
export const closeTickedReminders = async (notes) => {
    const reg = await registration();
    if (!reg?.getNotifications) return;
    for (const shown of await reg.getNotifications()) {
        const { note: id, at, task } = shown.data ?? {};
        if (at === undefined) continue; // sent before notifications carried their task
        const note = notes.find((n) => n.id === id);
        if (!note) continue;
        const waiting = note.content.split("\n").some((raw) => {
            const line = parseLine(raw);
            return line.remind && !line.done && new Date(line.remind.at).getTime() === at
                && (taskText(plain(line.text)) || "Lembrete") === taskText(task);
        });
        if (!waiting) shown.close();
    }
};
