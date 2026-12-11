import "./globals.css";
import type { Metadata } from "next";
import ReconnectGuard from "../components/ReconnectGuard";

export const metadata: Metadata = {
  title: "Practice Machine by SHY",
  description: "Karaoke practice machine — stems, lyrics & chords",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){
  function send(kind, msg){
    try { fetch('/client-log', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ kind: kind, msg: String(msg).slice(0, 500), url: location.href, ts: new Date().toISOString() }) }).catch(function(){}); } catch(e) {}
  }
  window.addEventListener('error', function(e){ send('error', (e.message||'') + ' @' + (e.filename||'').split('/').pop() + ':' + e.lineno + ':' + e.colno); });
  window.addEventListener('unhandledrejection', function(e){ send('rejection', e.reason && e.reason.message ? e.reason.message : String(e.reason)); });
})();`,
          }}
        />
        {children}
        <ReconnectGuard />
      </body>
    </html>
  );
}
