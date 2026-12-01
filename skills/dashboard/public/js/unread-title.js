// The tab title counts this machine's unread Mine conversations: "(3) Zylos Dashboard", or the plain
// title when none are unread. The number is the server's Mine summary, the one the App shows on this
// machine's row (Howard, Dashboard 2026-11-28). A failed read keeps the last title.
export function createUnreadTitle({ document, fetch, url }) {
  const base = document.title;
  let reading = false, again = false;
  async function read() {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return;
    const count = (await response.json())?.summary?.unread_conversations;
    if (!Number.isSafeInteger(count) || count < 0) return;
    document.title = count > 0 ? `(${count}) ${base}` : base;
  }
  // One read at a time; changes during a read are covered by one more read after it.
  return function refresh() {
    if (reading) { again = true; return; }
    reading = true;
    read().catch(() => {}).finally(() => {
      reading = false;
      if (again) { again = false; refresh(); }
    });
  };
}
