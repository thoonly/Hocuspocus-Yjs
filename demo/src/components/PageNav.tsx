/** Menu for switching between the demo's pages. Keeps the current demo user. No SDK dependency. */
const PAGES = [
  { id: "sdk", label: "SDK demo", href: "/" },
  { id: "canvas", label: "Whiteboard", href: "/canvas.html" },
  { id: "example", label: "provider-react example", href: "/example.html" },
] as const;

export type PageId = (typeof PAGES)[number]["id"];

export function PageNav({ current, user }: { current: PageId; user: string }) {
  return (
    <nav className="page-nav" aria-label="Demo pages">
      {PAGES.map((p) =>
        p.id === current ? (
          <span key={p.id} className="page-btn active" aria-current="page">
            {p.label}
          </span>
        ) : (
          <a key={p.id} className="page-btn" href={`${p.href}?user=${encodeURIComponent(user)}`}>
            {p.label}
          </a>
        ),
      )}
    </nav>
  );
}
