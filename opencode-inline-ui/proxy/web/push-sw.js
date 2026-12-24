// Phone notifications for OpenCode Web, sent by the Inline UI proxy (`src/push.rs`).
// Its scope is /_inline-ui/push/, so it never sees the app's own requests or caches.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))

const windows = () => self.clients.matchAll({ type: "window", includeUncontrolled: true })

self.addEventListener("push", (event) => {
  let note = null
  try {
    note = event.data?.json()
  } catch {
    // Not ours
  }
  if (!note || typeof note.session !== "string") return
  event.waitUntil(
    (async () => {
      // Already looking at OpenCode: the app shows it
      const open = await windows()
      if (open.some((c) => c.visibilityState === "visible" && c.focused)) return
      await self.registration.showNotification(String(note.title || "OpenCode"), {
        body: String(note.body || ""),
        tag: note.session,
        renotify: true,
        icon: "/icons/icon-192.png",
        data: { session: note.session },
        requireInteraction: note.urgent === true,
      })
    })(),
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const session = event.notification.data?.session
  if (typeof session !== "string") return
  event.waitUntil(
    (async () => {
      const [client] = await windows()
      if (client) {
        client.postMessage({ type: "ocx-open-session", session })
        await client.focus()
        return
      }
      await self.clients.openWindow(`/?session=${encodeURIComponent(session)}`)
    })(),
  )
})
