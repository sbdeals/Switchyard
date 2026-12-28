"use client";

export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#0a0a0f", color: "#ededf2", fontFamily: "system-ui, sans-serif" }}>
        <main style={{ maxWidth: 480, margin: "96px auto", padding: 24 }}>
          <h1>Something went wrong</h1>
          <p>Switchyard couldn&apos;t load. Please try again.</p>
          {error.digest && <p style={{ overflowWrap: "anywhere" }}>Error reference: <code>{error.digest}</code></p>}
          <button type="button" onClick={() => retry()}>Try again</button>
          {" "}
          {/* A full navigation can recover even when the root layout failed. */}
          <a href="/agent" style={{ color: "#a06bff" }}>Back to Switchyard</a>
        </main>
      </body>
    </html>
  );
}
