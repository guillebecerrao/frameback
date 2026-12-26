/**
 * BL-167 (trial): the bare player of a live round. The phone only plays the HLS stream (Safari plays it natively). It
 * polls the round's fingerprint and, when the manifest changes, reloads the stream at the same moment. No inline script
 * (the CSP forbids it): the script is served at /live/app.js.
 */
export const LIVE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Frameback live (trial)</title>
<style>
html,body{margin:0;background:#000;color:#ccc;font:13px -apple-system,system-ui,sans-serif}
video{display:block;width:100%;max-height:85vh;background:#000}
#s{padding:8px 12px;white-space:pre-wrap}
#c{display:none;align-items:center;gap:8px;padding:6px 12px}
#band{position:relative;flex:1;height:10px;background:#222;border-radius:3px}
#band i{position:absolute;top:0;bottom:0;min-width:3px;border-radius:2px;background:#f2b84b}
#band i.g{background:#b58cf5}
#n{font:600 13px -apple-system,system-ui,sans-serif;padding:8px 12px;border-radius:16px;border:1px solid #444;background:#1b1f2a;color:#eee}
</style></head><body>
<video id="v" controls playsinline preload="auto"></video>
<div id="c"><div id="band"></div><button id="n">Next change</button></div>
<div id="s">Loading…</div>
<script src="/live/app.js"></script>
</body></html>`;

export const LIVE_SCRIPT = `(() => {
  const v = document.getElementById("v");
  const s = document.getElementById("s");
  const dir = new URLSearchParams(location.search).get("dir") || "";
  let viewer = sessionStorage.getItem("fb-live-viewer");
  if (!/^[a-f0-9]{16}$/.test(viewer || "")) {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    viewer = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    sessionStorage.setItem("fb-live-viewer", viewer);
  }
  let fp = null;
  const info = { dir, rounds: 0, changedAt: null };
  window.__live = info;
  const show = (r, extra) => {
    s.textContent = (r ? "Live version " + r.fp.slice(0, 8) + " · " + r.duration.toFixed(1) + " s · " + r.size.join("×") + " @ " + r.fps + " fps" : "") +
      (extra ? "\\n" + extra : "") + (r && r.warnings.length ? "\\n" + r.warnings.slice(0, 5).join("\\n") : "");
  };
  let load = async () => {
    const res = await fetch("/api/live?dir=" + encodeURIComponent(dir), { cache: "no-store" });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) return show(null, (r.error || res.status) + (r.problems ? "\\n" + r.problems.join("\\n") : ""));
    if (r.fp === fp) return;
    const at = v.currentTime || 0;
    const playing = !v.paused;
    fp = r.fp;
    info.rounds++;
    info.fp = r.fp;
    if (info.rounds > 1) info.changedAt = Date.now();
    v.src = r.playlist.replace("VIEWER", viewer);
    if (at > 0) v.addEventListener("loadedmetadata", () => { v.currentTime = Math.min(at, r.duration - 0.1); if (playing) v.play().catch(() => {}); }, { once: true });
    show(r, info.rounds > 1 ? "New live version loaded" : "");
  };
  // BL-168: what changed since the previous round folder: a band and "Next change"
  let spans = [];
  const band = document.getElementById("band");
  const changes = async () => {
    const res = await fetch("/api/live/changes?dir=" + encodeURIComponent(dir), { cache: "no-store" });
    const r = await res.json().catch(() => ({}));
    spans = res.ok && Array.isArray(r.spans) ? r.spans : [];
    info.changes = spans.length;
    const total = r.after || 0;
    band.replaceChildren(...spans.map((x) => {
      const i = document.createElement("i");
      i.className = x.kinds.length === 1 && x.kinds[0] === "graphic" ? "g" : "";
      i.style.left = (x.start / total) * 100 + "%";
      i.style.width = ((x.end - x.start) / total) * 100 + "%";
      i.title = x.notes.join(", ");
      return i;
    }));
    document.getElementById("c").style.display = spans.length ? "flex" : "none";
    document.getElementById("n").textContent = "Next change (" + spans.length + ")";
  };
  document.getElementById("n").addEventListener("click", () => {
    const t = v.currentTime || 0;
    const s = spans.find((x) => x.start > t + 0.05) || spans[0];
    if (s) v.currentTime = s.start;
  });
  const loadRound = load;
  load = async () => { const before = fp; await loadRound(); if (fp !== before) await changes().catch(() => {}); };
  load().catch((e) => show(null, String(e)));
  setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 3000);
})();
`;
